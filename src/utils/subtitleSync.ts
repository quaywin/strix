import {
  parseCueTimingLine,
  secondsToVttTimestamp,
} from "./subtitles";

/**
 * Cue-timing alignment between two WebVTT documents of the same title.
 * Used to auto-calibrate external subtitle tracks (Wyzie SRTs, which are
 * synced to an arbitrary release of the movie) against a subtitle rendition
 * embedded in the same HLS master as the video — the embedded track is muxed
 * with the stream, so it is in sync by construction.
 *
 * The two tracks are in different languages by design (the external track
 * fills exactly the languages the source lacks), so alignment runs on cue
 * ONSET TIMES only: dialogue rhythm is language-independent. The result is a
 * linear map ref = scale * target + offset that fixes both constant offsets
 * (different cuts / head trims) and progressive drift (fps mismatches such as
 * 23.976↔24.000, which accumulate to seconds over a feature film).
 *
 * Pure functions — no network, no CONFIG. The service layer passes the one
 * env-tunable knob (search window) and owns the confidence gates' logging.
 */

export interface PiecewiseSegment {
  startTarget: number;
  endTarget: number;
  scale: number;
  offset: number;
}

export interface SpeechInterval {
  start: number;
  end: number;
}

export interface SpeechCluster {
  windowStart: number;
  windowEnd: number;
  segments: SpeechInterval[];
}

export interface AudioVerifyResult {
  status: "verified" | "mismatch" | "inconclusive";
  identityMcc: number;
  bestMcc: number;
  bestOffset: number;
  bestScale: number;
}

export interface SubtitleSyncTransform {
  /** ref = scale * target + offset — maps target (external) time into video time. */
  scale: number;
  offset: number;
  /** Fraction of TARGET cues matched after the final fit (0..1). */
  score: number;
  /** Inlier pair count after outlier rejection. */
  matched: number;
  /** Total target cues considered. */
  total: number;
  /** Same score computed at scale=1, offset=0 — the "already in sync" baseline. */
  identityScore: number;
  /** Optional local segment overrides when intro/mid-movie cuts shift non-linearly. */
  segments?: PiecewiseSegment[];
}

export type AlignmentFailureReason =
  | "not_enough_cues"
  | "no_alignment_candidate"
  | "insufficient_spread"
  | "low_confidence"
  | "not_better_than_identity"
  | "already_synced";

export type AlignmentResult =
  | { ok: true; transform: SubtitleSyncTransform }
  | { ok: false; reason: AlignmentFailureReason };

export interface AlignOptions {
  /** Coarse search window in seconds, each direction. Everything else is
   * tuned via the module constants below (deliberately not configurable —
   * the gates' relationship to each other is what makes no-harm hold). */
  windowSec?: number;
  /** True when refVtt is a sparse subset sampled from a long HLS rendition. */
  sparseRef?: boolean;
  /** Optional pre-extracted reference cue onset times (avoids re-parsing refVtt across siblings). */
  refOnsets?: number[];
}

// --- Tuning constants (documented WHY, not WHAT) ---------------------------

const COARSE_BIN_S = 1;
const COARSE_WINDOW_S = 120;
// Generous enough to absorb cross-language cue-segmentation jitter
// (translations merge/split dialogue lines), tight enough — vs the 1s coarse
// bins — that accidental matches stay rare.
const MATCH_TOLERANCE_S = 0.75;
// Forced-only renditions and stub tracks (a handful of cues) fall out here.
const MIN_CUES = 25;
const MIN_MATCHES = 10;
// A real sync between two tracks of the same title matches at least a third
// of the cues; coincidence matches stay well under that.
const MIN_SCORE = 0.3;
const MIN_SCORE_SPARSE = 0.45;
// The single most important gate: an already-in-sync track must be left
// alone, so a candidate fit has to clearly beat doing nothing.
const MIN_IMPROVEMENT = 0.1;
const MIN_IMPROVEMENT_SPARSE = 0.15;
// Offsets under a quarter second are imperceptible; don't touch the track.
const NEGLIGIBLE_OFFSET_S = 0.25;
const NEGLIGIBLE_SCALE_DELTA = 0.0005;
// Admits every plausible fps pair incl. PAL↔NTSC (1.25 / 0.8); rejects
// nonsense fits from degenerate match sets.
const SCALE_CLAMP: [number, number] = [0.8, 1.3];
const OUTLIER_ROUNDS = 3;
// Matched pairs must span the movie, not just the intro — cross-release
// chapter/music structures otherwise produce convincing-looking local fits.
const MIN_SPREAD_S = 120;

// Seed scales from the fps pairs that actually occur between releases.
// 23.976 is exact (24000/1001 ≈ 23.97602 — the delta is far below the fit's
// resolution). The coarse stage evaluates all of them; the free linear fit
// refines from there, so an unlisted ratio between two close seeds is still
// recoverable.
const SCALE_CANDIDATES = [
  1.0,
  24 / 23.976, 23.976 / 24, // ±0.1% NTSC tick — the sneaky ~7s-per-2h drift
  25 / 23.976, 23.976 / 25, // PAL speedup on a 23.976 master (1.0427 / 0.9590)
  25 / 24, 24 / 25,
  29.97 / 25, 25 / 29.97, // PAL↔NTSC
  29.97 / 23.976, 23.976 / 29.97, // 1.25 / 0.8
];

// --- Cue extraction ---------------------------------------------------------

/**
 * Parses cue start/end times (seconds) out of a WebVTT document. Only lines
 * carrying a cue-timing arrow can match, so NOTE/STYLE/REGION blocks,
 * X-TIMESTAMP-MAP headers and cue text are structurally excluded. Cues with
 * end <= start are dropped; output is sorted by start ascending.
 */
export function extractCueTimings(vtt: string): Array<{ start: number; end: number }> {
  const cues: Array<{ start: number; end: number }> = [];
  let isSorted = true;
  let prevStart = -Infinity;
  let startIdx = 0;

  while (startIdx <= vtt.length) {
    const nlIdx = vtt.indexOf("\n", startIdx);
    const line = nlIdx === -1 ? vtt.slice(startIdx) : vtt.slice(startIdx, nlIdx);
    startIdx = nlIdx === -1 ? vtt.length + 1 : nlIdx + 1;

    const timing = parseCueTimingLine(line);
    if (!timing || timing.end <= timing.start) continue;
    if (timing.start < prevStart) {
      isSorted = false;
    }
    prevStart = timing.start;
    cues.push({ start: timing.start, end: timing.end });
  }

  if (!isSorted) {
    cues.sort((a, b) => a.start - b.start);
  }
  return cues;
}

// --- Alignment --------------------------------------------------------------

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Index of the closest element to `needle` in a sorted array. */
function nearestIndex(sorted: number[], needle: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < needle) lo = mid;
    else hi = mid;
  }
  const a = sorted[lo]!;
  const b = sorted[hi]!;
  return Math.abs(a - needle) <= Math.abs(b - needle) ? lo : hi;
}

function targetMatchCount(
  refOnsets: number[],
  targetOnsets: number[],
  scale: number,
  offset: number,
  tolerance: number,
): number {
  if (targetOnsets.length === 0) return 0;
  let matched = 0;
  for (const t of targetOnsets) {
    const transformed = t * scale + offset;
    const idx = nearestIndex(refOnsets, transformed);
    if (Math.abs(refOnsets[idx]! - transformed) <= tolerance) matched++;
  }
  return matched;
}

/**
 * Counts how many transformed target onsets land within tolerance of a ref
 * onset (greedy nearest-neighbor, one ref onset can serve multiple targets —
 * translations legitimately collapse several cues into one).
 */
function matchFraction(
  refOnsets: number[],
  targetOnsets: number[],
  scale: number,
  offset: number,
  tolerance: number,
): number {
  if (targetOnsets.length === 0) return 0;
  return (
    targetMatchCount(refOnsets, targetOnsets, scale, offset, tolerance) /
    targetOnsets.length
  );
}

/**
 * Counts how many sparse reference onsets have a matching transformed target
 * onset within tolerance — used when refVtt only sampled a fraction of segments.
 */
function refMatchCount(
  refOnsets: number[],
  targetOnsets: number[],
  scale: number,
  offset: number,
  tolerance: number,
): number {
  if (refOnsets.length === 0 || targetOnsets.length === 0) return 0;
  let matched = 0;
  for (const r of refOnsets) {
    const invR = (r - offset) / scale;
    const idx = nearestIndex(targetOnsets, invR);
    if (Math.abs(targetOnsets[idx]! * scale + offset - r) <= tolerance) {
      matched++;
    }
  }
  return matched;
}

/**
 * Robust linear fit ref ≈ scale * target + offset from matched cue pairs.
 * Seeded offset-only (median of residuals under the seed scale), then free
 * least-squares with iterative MAD outlier rejection. The final offset is the
 * MEDIAN of residuals (not the LS intercept) so one bad pair cannot drag it.
 */
function fitPairs(
  pairs: Array<{ t: number; r: number }>,
  seedScale: number,
  tolerance: number,
): { scale: number; offset: number; inliers: Array<{ t: number; r: number }> } {
  let working = pairs;

  // Offset-only robust start around the seed scale.
  const seedDeltas = working.map((p) => p.r - seedScale * p.t);
  const seedMed = median(seedDeltas);
  working = working.filter(
    (_, i) => Math.abs(seedDeltas[i]! - seedMed) <= tolerance,
  );
  if (working.length < 4) {
    return { scale: seedScale, offset: seedMed, inliers: working };
  }

  const leastSquares = (set: Array<{ t: number; r: number }>) => {
    const n = set.length;
    const meanT = set.reduce((s, p) => s + p.t, 0) / n;
    const meanR = set.reduce((s, p) => s + p.r, 0) / n;
    let cov = 0;
    let varT = 0;
    for (const p of set) {
      cov += (p.t - meanT) * (p.r - meanR);
      varT += (p.t - meanT) ** 2;
    }
    if (varT < 1e-6) return null; // matches bunched at one timestamp
    const scale = cov / varT;
    return { scale, offset: meanR - scale * meanT };
  };

  let fit = leastSquares(working) ?? {
    scale: seedScale,
    offset: median(working.map((p) => p.r - seedScale * p.t)),
  };

  for (let round = 0; round < OUTLIER_ROUNDS; round++) {
    const residuals = working.map((p) => p.r - (fit.scale * p.t + fit.offset));
    const m = median(residuals);
    const mad = median(residuals.map((e) => Math.abs(e - m)));
    const limit = Math.max(3 * mad, 0.5);
    const kept = working.filter((_, i) => Math.abs(residuals[i]! - m) <= limit);
    if (kept.length === working.length || kept.length < 4) break;
    working = kept;
    fit = leastSquares(working) ?? fit;
  }

  let { scale } = fit;
  scale = Math.min(SCALE_CLAMP[1], Math.max(SCALE_CLAMP[0], scale));
  if (Math.abs(scale - 1) < NEGLIGIBLE_SCALE_DELTA) scale = 1.0;
  const offset = median(working.map((p) => p.r - scale * p.t));
  return { scale, offset, inliers: working };
}

/**
 * Aligns a target VTT (external track, possibly shifted/scaled for a
 * different release) against a reference VTT (embedded rendition, in sync).
 * Returns the linear transform mapping target time into video time, or a
 * rejection reason — every gate falling through to "leave the track alone".
 */
export function alignSubtitleCues(
  refVtt: string,
  targetVtt: string,
  opts: AlignOptions = {},
): AlignmentResult {
  const windowSec = opts.windowSec ?? COARSE_WINDOW_S;

  const refOnsets =
    opts.refOnsets ?? extractCueTimings(refVtt).map((c) => c.start);
  const targetOnsets = extractCueTimings(targetVtt).map((c) => c.start);
  if (refOnsets.length < MIN_CUES || targetOnsets.length < MIN_CUES) {
    return { ok: false, reason: "not_enough_cues" };
  }
  const targetSpan = targetOnsets[targetOnsets.length - 1]! - targetOnsets[0]!;

  // Stage B — coarse onset-density cross-correlation per candidate scale.
  // Integer-second bins keep this at a few million int adds — milliseconds.
  const window = Math.max(1, Math.floor(windowSec));
  const maxRefBin = Math.floor(refOnsets[refOnsets.length - 1]!);
  const scoredOffsets = new Map<number, number>(); // offset -> peak hits
  const seedScaleAt = new Map<number, number>(); // offset -> scale that found it

  if (maxRefBin >= 0 && maxRefBin <= 86400) {
    const refBins = new Uint16Array(maxRefBin + 1);
    for (const r of refOnsets) {
      const b = Math.floor(r);
      if (b >= 0 && b <= maxRefBin) {
        refBins[b] = refBins[b]! + 1;
      }
    }
    const scaledBins = new Int32Array(targetOnsets.length);
    for (const scale of SCALE_CANDIDATES) {
      for (let i = 0; i < targetOnsets.length; i++) {
        scaledBins[i] = Math.floor(targetOnsets[i]! * scale);
      }
      let bestO = -window;
      let bestHits = -1;
      for (let o = -window; o <= window; o++) {
        let hits = 0;
        for (let i = 0; i < scaledBins.length; i++) {
          const idx = scaledBins[i]! + o;
          if (idx >= 0 && idx <= maxRefBin) {
            hits += refBins[idx]!;
          }
        }
        if (hits > bestHits) {
          bestHits = hits;
          bestO = o;
        }
      }
      if (bestHits > (scoredOffsets.get(bestO) ?? -1)) {
        scoredOffsets.set(bestO, bestHits);
        seedScaleAt.set(bestO, scale);
      }
    }
  } else {
    const refBins = new Map<number, number>();
    for (const r of refOnsets) {
      const b = Math.floor(r);
      refBins.set(b, (refBins.get(b) ?? 0) + 1);
    }
    for (const scale of SCALE_CANDIDATES) {
      const scaledBins = targetOnsets.map((t) => Math.floor(t * scale));
      const perOffset = new Array<number>(2 * window + 1).fill(0);
      for (let o = -window; o <= window; o++) {
        let hits = 0;
        for (const b of scaledBins) {
          const hit = refBins.get(b + o);
          if (hit) hits += hit;
        }
        perOffset[o + window] = hits;
      }
      let bestO = -window;
      let bestHits = -1;
      for (let i = 0; i < perOffset.length; i++) {
        if (perOffset[i]! > bestHits) {
          bestHits = perOffset[i]!;
          bestO = i - window;
        }
      }
      // Multiple scales legitimately converge on the same integer offset
      // (their coarse bins are identical); keep the strongest claimant so the
      // refinement stage sees each offset neighborhood once per scale family.
      if (bestHits > (scoredOffsets.get(bestO) ?? -1)) {
        scoredOffsets.set(bestO, bestHits);
        seedScaleAt.set(bestO, scale);
      }
    }
  }
  const offsets = [...scoredOffsets.keys()].sort(
    (a, b) => scoredOffsets.get(b)! - scoredOffsets.get(a)!,
  );
  // Always refine the identity neighborhood even if another scale won coarse —
  // a sub-second true offset may lose the integer-bin argmax to noise.
  const topOffsets = offsets.slice(0, 3);
  if (!topOffsets.includes(0)) topOffsets.push(0);

  // Stage C+D — nearest-neighbor refinement and robust fit per seed.
  const isSparseRef = Boolean(opts.sparseRef);
  const totalForScore = isSparseRef
    ? Math.min(refOnsets.length, targetOnsets.length)
    : targetOnsets.length;
  const countMatches = (scale: number, offset: number): number => {
    const tMatches = targetMatchCount(
      refOnsets,
      targetOnsets,
      scale,
      offset,
      MATCH_TOLERANCE_S,
    );
    if (!isSparseRef) return tMatches;
    const rMatches = refMatchCount(
      refOnsets,
      targetOnsets,
      scale,
      offset,
      MATCH_TOLERANCE_S,
    );
    return Math.min(rMatches, tMatches);
  };
  const identityScore = countMatches(1, 0) / totalForScore;
  const fits: Array<{
    scale: number;
    offset: number;
    score: number;
    matched: number;
    inlierSpan: number;
  }> = [];

  for (const o0 of topOffsets) {
    const s0 = seedScaleAt.get(o0) ?? 1.0;
    const pairs: Array<{ t: number; r: number }> = [];
    for (const t of targetOnsets) {
      const transformed = t * s0 + o0;
      const idx = nearestIndex(refOnsets, transformed);
      const r = refOnsets[idx]!;
      if (Math.abs(r - transformed) <= MATCH_TOLERANCE_S) pairs.push({ t, r });
    }
    if (pairs.length < MIN_MATCHES) continue;
    const fit = fitPairs(pairs, s0, MATCH_TOLERANCE_S);
    // Recount against the FIT (not the seed) — this is the score the gates see.
    const matched = countMatches(fit.scale, fit.offset);
    const score = matched / totalForScore;
    const inlierSpan = fit.inliers.length >= 2
      ? fit.inliers[fit.inliers.length - 1]!.t - fit.inliers[0]!.t
      : 0;
    fits.push({ scale: fit.scale, offset: fit.offset, score, matched, inlierSpan });
  }

  if (fits.length === 0) return { ok: false, reason: "no_alignment_candidate" };

  // Quasi-periodic cue spacing (long uniform dialogue stretches) makes seeds
  // exactly one cue-period apart score identically — every candidate is then a
  // mathematically valid alignment. Occam on the time axis: among fits within
  // a hair of the best score, the smallest shift wins.
  const bestScore = Math.max(...fits.map((f) => f.score));
  const contenders = fits.filter((f) => f.score >= bestScore - 1e-6);
  contenders.sort(
    (a, b) =>
      Math.abs(a.offset) - Math.abs(b.offset) || b.matched - a.matched,
  );
  const best = contenders[0]!;

  // Stage F — gates, each falling through to "serve unchanged".
  const minScore = isSparseRef ? MIN_SCORE_SPARSE : MIN_SCORE;
  const minImprovement = isSparseRef ? MIN_IMPROVEMENT_SPARSE : MIN_IMPROVEMENT;
  if (best.inlierSpan < Math.min(MIN_SPREAD_S, 0.1 * targetSpan)) {
    return { ok: false, reason: "insufficient_spread" };
  }
  if (best.score < minScore) return { ok: false, reason: "low_confidence" };
  if (best.score < identityScore + minImprovement) {
    if (!isSparseRef && identityScore >= 0.25 && identityScore < 0.78) {
      const idSegs = refinePiecewiseSegments(refOnsets, targetOnsets, 1.0, 0.0);
      if (idSegs) {
        const pwMatched = countPiecewiseMatches(
          refOnsets,
          targetOnsets,
          idSegs,
          MATCH_TOLERANCE_S,
        );
        const pwScore = pwMatched / totalForScore;
        if (pwScore >= minScore && pwScore >= identityScore + minImprovement) {
          return {
            ok: true,
            transform: {
              scale: 1.0,
              offset: 0.0,
              score: pwScore,
              matched: pwMatched,
              total: totalForScore,
              identityScore,
              segments: idSegs,
            },
          };
        }
      }
    }
    return { ok: false, reason: "not_better_than_identity" };
  }
  if (
    Math.abs(best.offset) < NEGLIGIBLE_OFFSET_S &&
    Math.abs(best.scale - 1) < NEGLIGIBLE_SCALE_DELTA
  ) {
    if (!isSparseRef && identityScore >= 0.25 && identityScore < 0.78) {
      const idSegs = refinePiecewiseSegments(refOnsets, targetOnsets, 1.0, 0.0);
      if (idSegs) {
        const pwMatched = countPiecewiseMatches(
          refOnsets,
          targetOnsets,
          idSegs,
          MATCH_TOLERANCE_S,
        );
        const pwScore = pwMatched / totalForScore;
        if (pwScore >= minScore && pwScore >= identityScore + minImprovement) {
          return {
            ok: true,
            transform: {
              scale: 1.0,
              offset: 0.0,
              score: pwScore,
              matched: pwMatched,
              total: totalForScore,
              identityScore,
              segments: idSegs,
            },
          };
        }
      }
    }
    return { ok: false, reason: "already_synced" };
  }

  const segments = !isSparseRef
    ? refinePiecewiseSegments(refOnsets, targetOnsets, best.scale, best.offset)
    : undefined;
  const finalMatched = segments
    ? Math.max(
        best.matched,
        countPiecewiseMatches(refOnsets, targetOnsets, segments, MATCH_TOLERANCE_S),
      )
    : best.matched;
  const finalScore = finalMatched / totalForScore;

  return {
    ok: true,
    transform: {
      scale: best.scale,
      offset: best.offset,
      score: finalScore,
      matched: finalMatched,
      total: totalForScore,
      identityScore,
      ...(segments ? { segments } : {}),
    },
  };
}

// --- Piecewise local cut-shift refinement -----------------------------------

const PIECEWISE_WINDOW_S = 300;
const PIECEWISE_SEARCH_RADIUS_S = 45;

function findSegmentForTime(
  timeSec: number,
  segments: PiecewiseSegment[],
): PiecewiseSegment {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    if (timeSec >= s.startTarget && timeSec < s.endTarget) return s;
  }
  return segments[segments.length - 1]!;
}

function countPiecewiseMatches(
  refOnsets: number[],
  targetOnsets: number[],
  segments: PiecewiseSegment[],
  tolerance: number,
): number {
  let matched = 0;
  for (const t of targetOnsets) {
    const seg = findSegmentForTime(t, segments);
    const transformed = t * seg.scale + seg.offset;
    const idx = nearestIndex(refOnsets, transformed);
    if (Math.abs(refOnsets[idx]! - transformed) <= tolerance) matched++;
  }
  return matched;
}

function refinePiecewiseSegments(
  refOnsets: number[],
  targetOnsets: number[],
  globalScale: number,
  globalOffset: number,
): PiecewiseSegment[] | undefined {
  if (targetOnsets.length < 40 || refOnsets.length < 40) return undefined;

  const firstT = targetOnsets[0]!;
  const lastT = targetOnsets[targetOnsets.length - 1]!;
  if (lastT - firstT < PIECEWISE_WINDOW_S * 1.5) return undefined;

  const windows: Array<{ start: number; end: number; cues: number[] }> = [];
  let cursor = firstT;
  let cueIdx = 0;
  while (cursor <= lastT) {
    const end = cursor + PIECEWISE_WINDOW_S;
    const cues: number[] = [];
    while (cueIdx < targetOnsets.length && targetOnsets[cueIdx]! < end) {
      cues.push(targetOnsets[cueIdx]!);
      cueIdx++;
    }
    windows.push({ start: cursor, end, cues });
    cursor = end;
  }
  while (cueIdx < targetOnsets.length && windows.length > 0) {
    windows[windows.length - 1]!.cues.push(targetOnsets[cueIdx]!);
    cueIdx++;
  }

  // Merge tiny trailing window (<12 cues) into the previous window
  if (windows.length >= 2 && windows[windows.length - 1]!.cues.length < 12) {
    const tail = windows.pop()!;
    const prev = windows[windows.length - 1]!;
    prev.end = tail.end;
    prev.cues.push(...tail.cues);
  }
  if (windows.length < 2) return undefined;

  const resolvedOffsets: number[] = [];
  let anyOverridden = false;

  for (const win of windows) {
    if (win.cues.length < 8) {
      resolvedOffsets.push(globalOffset);
      continue;
    }

    const globalMatches = targetMatchCount(
      refOnsets,
      win.cues,
      globalScale,
      globalOffset,
      MATCH_TOLERANCE_S,
    );
    const globalFrac = globalMatches / win.cues.length;

    let bestCoarseDelta = 0;
    let bestCoarseHits = -1;
    for (
      let delta = -PIECEWISE_SEARCH_RADIUS_S;
      delta <= PIECEWISE_SEARCH_RADIUS_S;
      delta += 0.5
    ) {
      const hits = targetMatchCount(
        refOnsets,
        win.cues,
        globalScale,
        globalOffset + delta,
        MATCH_TOLERANCE_S,
      );
      if (hits > bestCoarseHits) {
        bestCoarseHits = hits;
        bestCoarseDelta = delta;
      }
    }

    const pairs: Array<{ t: number; residual: number }> = [];
    for (const t of win.cues) {
      const pred = globalScale * t + globalOffset + bestCoarseDelta;
      const idx = nearestIndex(refOnsets, pred);
      const r = refOnsets[idx]!;
      if (Math.abs(r - pred) <= MATCH_TOLERANCE_S) {
        pairs.push({ t, residual: r - (globalScale * t + globalOffset) });
      }
    }

    const localDelta = pairs.length > 0 ? median(pairs.map((p) => p.residual)) : 0;
    const candidateOffset = globalOffset + localDelta;
    const localMatches = targetMatchCount(
      refOnsets,
      win.cues,
      globalScale,
      candidateOffset,
      MATCH_TOLERANCE_S,
    );
    const localFrac = localMatches / win.cues.length;
    const minMatches = win.cues.length < 20 ? 8 : 10;

    if (
      Math.abs(localDelta) >= 0.6 &&
      localMatches >= minMatches &&
      localFrac >= 0.55 &&
      localFrac >= globalFrac + 0.2
    ) {
      resolvedOffsets.push(candidateOffset);
      anyOverridden = true;
    } else {
      resolvedOffsets.push(globalOffset);
    }
  }

  if (!anyOverridden) return undefined;

  const rawSegs: PiecewiseSegment[] = windows.map((w, i) => ({
    startTarget: i === 0 ? 0 : w.start,
    endTarget: i === windows.length - 1 ? Infinity : w.end,
    scale: globalScale,
    offset: resolvedOffsets[i]!,
  }));

  const merged: PiecewiseSegment[] = [];
  for (const seg of rawSegs) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(prev.offset - seg.offset) <= 0.4) {
      prev.endTarget = seg.endTarget;
    } else {
      merged.push({ ...seg });
    }
  }

  return merged.length >= 2 ? merged : undefined;
}

// --- Speech-activity (Level 2 Audio-VAD) MCC alignment ----------------------

const SPEECH_BIN_S = 0.1;

function buildSubtitleSpeechMask(
  cues: Array<{ start: number; end: number }>,
  maxTimeSec: number,
): Uint8Array {
  const maskLen = Math.max(1, Math.ceil(maxTimeSec / SPEECH_BIN_S) + 2);
  const mask = new Uint8Array(maskLen);
  for (const cue of cues) {
    const b0 = Math.max(0, Math.floor(cue.start / SPEECH_BIN_S));
    const b1 = Math.min(maskLen - 1, Math.ceil(cue.end / SPEECH_BIN_S) - 1);
    for (let b = b0; b <= b1; b++) {
      mask[b] = 1;
    }
  }
  return mask;
}

interface RasterizedClusters {
  audioBins: Uint8Array;
  audioBinTimes: Float64Array;
  ranges: Array<{ startIdx: number; endIdx: number; midTime: number; speechBins: number; silenceBins: number }>;
  totalSpeechBins: number;
  totalSilenceBins: number;
}

function rasterizeClusters(clusters: SpeechCluster[]): RasterizedClusters {
  let totalBins = 0;
  for (const c of clusters) {
    const span = Math.max(0, c.windowEnd - c.windowStart);
    totalBins += Math.round(span / SPEECH_BIN_S);
  }
  const audioBins = new Uint8Array(totalBins);
  const audioBinTimes = new Float64Array(totalBins);
  const ranges: RasterizedClusters["ranges"] = [];

  let cursor = 0;
  let totalSpeechBins = 0;
  let totalSilenceBins = 0;

  for (const cluster of clusters) {
    const nBins = Math.max(
      0,
      Math.round((cluster.windowEnd - cluster.windowStart) / SPEECH_BIN_S),
    );
    const startIdx = cursor;
    let cSpeech = 0;
    let cSilence = 0;

    for (let b = 0; b < nBins; b++) {
      const binStart = cluster.windowStart + b * SPEECH_BIN_S;
      const binEnd = binStart + SPEECH_BIN_S;
      const binMid = binStart + SPEECH_BIN_S * 0.5;
      audioBinTimes[cursor] = binMid;

      let active = 0;
      for (let s = 0; s < cluster.segments.length; s++) {
        const iv = cluster.segments[s]!;
        if (iv.end > binStart && iv.start < binEnd) {
          active = 1;
          break;
        }
      }
      audioBins[cursor] = active;
      if (active === 1) cSpeech++;
      else cSilence++;
      cursor++;
    }

    totalSpeechBins += cSpeech;
    totalSilenceBins += cSilence;
    ranges.push({
      startIdx,
      endIdx: cursor,
      midTime: (cluster.windowStart + cluster.windowEnd) * 0.5,
      speechBins: cSpeech,
      silenceBins: cSilence,
    });
  }

  return {
    audioBins,
    audioBinTimes,
    ranges,
    totalSpeechBins,
    totalSilenceBins,
  };
}

function computeSpeechMccRange(
  audioBins: Uint8Array,
  audioBinTimes: Float64Array,
  startIdx: number,
  endIdx: number,
  subMask: Uint8Array,
  scale: number,
  offset: number,
  stride: number = 1,
): { mcc: number; tp: number } {
  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  const maskLen = subMask.length;
  const invBin = 1 / SPEECH_BIN_S;

  for (let i = startIdx; i < endIdx; i += stride) {
    const a = audioBins[i]!;
    const targetT = (audioBinTimes[i]! - offset) / scale;
    const subIdx = Math.floor(targetT * invBin);
    const p = subIdx >= 0 && subIdx < maskLen ? subMask[subIdx]! : 0;
    if (a === 1) {
      if (p === 1) tp++;
      else fn++;
    } else {
      if (p === 1) fp++;
      else tn++;
    }
  }

  const denom = Math.sqrt((tp + fp) * (tp + fn) * (tn + fp) * (tn + fn));
  return {
    mcc: denom > 0 ? (tp * tn - fp * fn) / denom : 0,
    tp,
  };
}

function scanBestMcc(
  raster: RasterizedClusters,
  subMask: Uint8Array,
  scales: number[],
  windowSec: number,
): {
  identityMcc: number;
  bestScale: number;
  bestOffset: number;
  bestMcc: number;
  bestTp: number;
} {
  const n = raster.audioBins.length;
  const coarseStride = n >= 400 ? 2 : 1;
  const identityMcc = computeSpeechMccRange(
    raster.audioBins,
    raster.audioBinTimes,
    0,
    n,
    subMask,
    1.0,
    0.0,
    1,
  ).mcc;

  const peaks: Array<{ scale: number; offset: number; mcc: number }> = [];
  for (const scale of scales) {
    let bestO = 0;
    let bestM = -2;
    for (let o = -windowSec; o <= windowSec; o += 0.4) {
      const m = computeSpeechMccRange(
        raster.audioBins,
        raster.audioBinTimes,
        0,
        n,
        subMask,
        scale,
        o,
        coarseStride,
      ).mcc;
      if (m > bestM) {
        bestM = m;
        bestO = o;
      }
    }
    peaks.push({ scale, offset: bestO, mcc: bestM });
  }

  peaks.sort((a, b) => b.mcc - a.mcc);
  const candidates = peaks.slice(0, 3);
  if (!candidates.some((c) => Math.abs(c.scale - 1.0) < 1e-6 && Math.abs(c.offset) < 0.45)) {
    candidates.push({ scale: 1.0, offset: 0.0, mcc: identityMcc });
  }

  let bestScale = 1.0;
  let bestOffset = 0.0;
  let bestMcc = identityMcc;
  let bestTp = 0;

  for (const seed of candidates) {
    for (let o = seed.offset - 2.5; o <= seed.offset + 2.5; o += 0.05) {
      const res = computeSpeechMccRange(
        raster.audioBins,
        raster.audioBinTimes,
        0,
        n,
        subMask,
        seed.scale,
        o,
        1,
      );
      if (res.mcc > bestMcc) {
        bestMcc = res.mcc;
        bestOffset = o;
        bestScale = seed.scale;
        bestTp = res.tp;
      }
    }
  }

  return { identityMcc, bestScale, bestOffset, bestMcc, bestTp };
}

const AUDIO_NORMAL_SCALES = [1.0, 24 / 23.976, 23.976 / 24];
const AUDIO_PAL_SCALES = [25 / 23.976, 23.976 / 25, 25 / 24, 24 / 25];
const AUDIO_SCALE_CLAMP: [number, number] = [0.95, 1.055];

function isAudioScalePlausible(
  scale: number,
  maxCueEnd: number,
  videoDuration?: number,
): boolean {
  if (!videoDuration || videoDuration <= 300) return true;
  if (maxCueEnd <= videoDuration * 0.55) return true;
  const scaledEnd = maxCueEnd * scale;
  return scaledEnd >= videoDuration * 0.78 && scaledEnd <= videoDuration * 1.12;
}

function scanAudioWithPalHysteresis(
  raster: RasterizedClusters,
  subMask: Uint8Array,
  windowSec: number,
  maxCueEnd: number,
  videoDuration?: number,
): {
  identityMcc: number;
  bestScale: number;
  bestOffset: number;
  bestMcc: number;
  bestTp: number;
} {
  const normalBest = scanBestMcc(raster, subMask, AUDIO_NORMAL_SCALES, windowSec);
  if (normalBest.bestMcc >= 0.6) {
    return normalBest;
  }
  const palBest = scanBestMcc(raster, subMask, AUDIO_PAL_SCALES, windowSec);

  if (
    palBest.bestMcc >= normalBest.bestMcc + 0.12 &&
    palBest.bestMcc >= 0.48 &&
    isAudioScalePlausible(palBest.bestScale, maxCueEnd, videoDuration)
  ) {
    return palBest;
  }
  return normalBest;
}

const LINGERING_CUE_CAP_S = 2.2;

function runSpeechActivityPass(
  raster: RasterizedClusters,
  cues: Array<{ start: number; end: number }>,
  windowSec: number,
  maxClusterEnd: number,
  videoDuration?: number,
): AlignmentResult {
  const maxCueEnd = cues[cues.length - 1]!.end;
  const subMask = buildSubtitleSpeechMask(
    cues,
    Math.max(maxCueEnd, maxClusterEnd) + windowSec + 30,
  );

  const scan = scanAudioWithPalHysteresis(
    raster,
    subMask,
    windowSec,
    maxCueEnd,
    videoDuration,
  );
  let { bestScale, bestOffset, bestMcc, bestTp } = scan;
  const { identityMcc } = scan;

  // Multi-cluster linear refinement across speech-rich windows
  const clusterPoints: Array<{ t: number; r: number }> = [];
  for (const range of raster.ranges) {
    if (range.speechBins < 15 || range.silenceBins < 15) continue;
    let localBestO = bestOffset;
    let localBestM = -2;
    for (let o = bestOffset - 3.0; o <= bestOffset + 3.0; o += 0.05) {
      const m = computeSpeechMccRange(
        raster.audioBins,
        raster.audioBinTimes,
        range.startIdx,
        range.endIdx,
        subMask,
        bestScale,
        o,
      ).mcc;
      if (m > localBestM) {
        localBestM = m;
        localBestO = o;
      }
    }
    if (localBestM >= 0.25) {
      const targetMid = (range.midTime - localBestO) / bestScale;
      clusterPoints.push({ t: targetMid, r: range.midTime });
    }
  }

  if (clusterPoints.length >= 3) {
    const pointSpan =
      clusterPoints[clusterPoints.length - 1]!.r - clusterPoints[0]!.r;
    if (pointSpan >= MIN_SPREAD_S) {
      const linearFit = fitPairs(clusterPoints, bestScale, 2.0);
      const clampedScale = Math.min(
        AUDIO_SCALE_CLAMP[1],
        Math.max(AUDIO_SCALE_CLAMP[0], linearFit.scale),
      );
      const jumpedToPal =
        Math.abs(bestScale - 1) <= 0.01 && Math.abs(clampedScale - 1) > 0.01;
      if (isAudioScalePlausible(clampedScale, maxCueEnd, videoDuration)) {
        const fitEval = computeSpeechMccRange(
          raster.audioBins,
          raster.audioBinTimes,
          0,
          raster.audioBins.length,
          subMask,
          clampedScale,
          linearFit.offset,
        );
        const minAcceptMcc = jumpedToPal ? bestMcc + 0.1 : bestMcc - 0.01;
        if (fitEval.mcc >= minAcceptMcc) {
          bestScale = clampedScale;
          bestOffset = linearFit.offset;
          bestMcc = fitEval.mcc;
          bestTp = fitEval.tp;
        }
      }
    }
  }

  if (Math.abs(bestScale - 1) < NEGLIGIBLE_SCALE_DELTA) bestScale = 1.0;

  // Per-cluster support gate
  let validClusters = 0;
  let supportingClusters = 0;
  for (const range of raster.ranges) {
    if (range.speechBins < 15 || range.silenceBins < 15) continue;
    validClusters++;
    const cMcc = computeSpeechMccRange(
      raster.audioBins,
      raster.audioBinTimes,
      range.startIdx,
      range.endIdx,
      subMask,
      bestScale,
      bestOffset,
    ).mcc;
    if (cMcc >= 0.22) supportingClusters++;
  }

  const requiredClusters =
    validClusters >= 4 ? 3 : Math.min(2, validClusters);
  if (
    bestMcc < 0.35 ||
    (validClusters > 0 && supportingClusters < requiredClusters)
  ) {
    return { ok: false, reason: "low_confidence" };
  }
  if (bestMcc < identityMcc + 0.12) {
    return { ok: false, reason: "not_better_than_identity" };
  }
  if (
    Math.abs(bestOffset) < 0.35 &&
    Math.abs(bestScale - 1) < NEGLIGIBLE_SCALE_DELTA
  ) {
    return { ok: false, reason: "already_synced" };
  }

  return {
    ok: true,
    transform: {
      scale: bestScale,
      offset: bestOffset,
      score: bestMcc,
      matched: bestTp,
      total: raster.totalSpeechBins,
      identityScore: Math.max(0, identityMcc),
    },
  };
}

/**
 * Aligns a target WebVTT track directly against sampled audio speech-activity
 * clusters using Matthews Correlation Coefficient (MCC) across 100ms bins.
 */
export function alignSpeechActivity(
  clusters: SpeechCluster[],
  targetVtt: string,
  opts: { windowSec?: number; videoDuration?: number } = {},
): AlignmentResult {
  const cues = extractCueTimings(targetVtt);
  if (cues.length < MIN_CUES) {
    return { ok: false, reason: "not_enough_cues" };
  }

  const raster = rasterizeClusters(clusters);
  if (raster.totalSpeechBins < 60 || raster.totalSilenceBins < 60) {
    return { ok: false, reason: "not_enough_cues" };
  }

  const windowSec = Math.max(10, Math.floor(opts.windowSec ?? COARSE_WINDOW_S));
  const maxClusterEnd = Math.max(...clusters.map((c) => c.windowEnd));

  const primary = runSpeechActivityPass(
    raster,
    cues,
    windowSec,
    maxClusterEnd,
    opts.videoDuration,
  );
  if (primary.ok || primary.reason !== "low_confidence") {
    return primary;
  }

  // Fallback for subtitles with lingering reading-comfort tails (e.g. cues
  // extended across pauses): cap cue durations before retrying MCC.
  const longCueCount = cues.filter(
    (c) => c.end - c.start > LINGERING_CUE_CAP_S + 0.25,
  ).length;
  if (longCueCount < cues.length * 0.2) {
    return primary;
  }

  const trimmedCues = cues.map((c) => ({
    start: c.start,
    end: Math.min(c.end, c.start + LINGERING_CUE_CAP_S),
  }));
  const trimmed = runSpeechActivityPass(
    raster,
    trimmedCues,
    windowSec,
    maxClusterEnd,
    opts.videoDuration,
  );
  return trimmed.ok ? trimmed : primary;
}

/**
 * Verifies whether an external reference track (e.g. vdrk) matches the actual
 * video stream's speech activity, or came from a mismatched release cut.
 */
export function verifySpeechAlignment(
  clusters: SpeechCluster[],
  refVtt: string,
  opts: { windowSec?: number; videoDuration?: number } = {},
): AudioVerifyResult {
  const raster = rasterizeClusters(clusters);
  if (raster.totalSpeechBins < 40 || raster.totalSilenceBins < 40) {
    return {
      status: "inconclusive",
      identityMcc: 0,
      bestMcc: 0,
      bestOffset: 0,
      bestScale: 1,
    };
  }

  const cues = extractCueTimings(refVtt);
  if (cues.length < MIN_CUES) {
    return {
      status: "inconclusive",
      identityMcc: 0,
      bestMcc: 0,
      bestOffset: 0,
      bestScale: 1,
    };
  }

  const windowSec = Math.min(Math.max(10, Math.floor(opts.windowSec ?? 90)), 90);
  const maxCueEnd = cues[cues.length - 1]!.end;
  const maxClusterEnd = Math.max(...clusters.map((c) => c.windowEnd));
  const subMask = buildSubtitleSpeechMask(
    cues,
    Math.max(maxCueEnd, maxClusterEnd) + windowSec + 30,
  );

  const { identityMcc, bestScale, bestOffset, bestMcc } =
    scanAudioWithPalHysteresis(
      raster,
      subMask,
      windowSec,
      maxCueEnd,
      opts.videoDuration,
    );

  if (
    identityMcc >= 0.28 &&
    (bestMcc < identityMcc + 0.14 || Math.abs(bestOffset) <= 1.2)
  ) {
    return {
      status: "verified",
      identityMcc,
      bestMcc,
      bestOffset,
      bestScale,
    };
  }

  if (
    bestMcc >= 0.34 &&
    bestMcc >= identityMcc + 0.14 &&
    (Math.abs(bestOffset) > 1.2 || Math.abs(bestScale - 1) >= 0.003)
  ) {
    return {
      status: "mismatch",
      identityMcc,
      bestMcc,
      bestOffset,
      bestScale,
    };
  }

  return {
    status: "inconclusive",
    identityMcc,
    bestMcc,
    bestOffset,
    bestScale,
  };
}

// --- Transform applier ------------------------------------------------------

/**
 * Rewrites cue timing lines of a WebVTT document through the linear map
 * new = scale * old + offset (or piecewise segments when provided), preserving
 * every non-timing byte. Cues that collapse (end <= start after the shift)
 * are removed whole, including their optional cue-id line.
 */
export function applyVttTimeTransform(
  vtt: string,
  scale: number,
  offset: number,
  segments?: PiecewiseSegment[],
): string {
  const out: string[] = [];
  // Set while walking: the line just written was a bare cue id → the next
  // dropped timing line must take it with it.
  let pendingCueId: string | null = null;
  let droppingCue = false;
  const hasPiecewise = Boolean(segments && segments.length > 0);

  for (const line of vtt.split("\n")) {
    if (droppingCue) {
      // A cue body ends at the first blank line; text lines are discarded.
      if (line.trim() === "") {
        droppingCue = false;
        pendingCueId = null;
        out.push(line);
      }
      continue;
    }

    const timing = parseCueTimingLine(line);
    if (!timing) {
      pendingCueId =
        line.trim() !== "" &&
        !line.startsWith("NOTE") &&
        !line.startsWith("STYLE") &&
        !line.startsWith("REGION") &&
        !line.startsWith("WEBVTT")
          ? line
          : null;
      out.push(line);
      continue;
    }

    if (pendingCueId !== null) {
      out.pop(); // the cue id goes only if the cue is dropped
    }

    let segScale = scale;
    let segOffset = offset;
    if (hasPiecewise) {
      const seg = findSegmentForTime(timing.start, segments!);
      segScale = seg.scale;
      segOffset = seg.offset;
    }

    const rawEnd = segScale * timing.end + segOffset;
    if (rawEnd <= 0) {
      droppingCue = true;
      pendingCueId = null;
      continue;
    }

    const newStart = Math.max(0, segScale * timing.start + segOffset);
    const newEnd = hasPiecewise
      ? Math.max(0, newStart + (timing.end - timing.start) * segScale)
      : Math.max(0, rawEnd);
    if (newEnd <= newStart) {
      // Collapsed cue: drop it and everything up to the next blank line.
      // (The popped cue id, if any, is gone with it.)
      droppingCue = true;
      pendingCueId = null;
      continue;
    }

    if (pendingCueId !== null) out.push(pendingCueId);
    pendingCueId = null;
    out.push(
      `${secondsToVttTimestamp(newStart)} --> ${secondsToVttTimestamp(newEnd)}${timing.rest}`,
    );
  }

  return out.join("\n");
}
