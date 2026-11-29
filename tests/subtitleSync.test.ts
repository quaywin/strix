import { describe, expect, it } from "bun:test";
import { secondsToVttTimestamp } from "../src/utils/subtitles";
import {
  alignSpeechActivity,
  alignSubtitleCues,
  applyVttTimeTransform,
  extractCueTimings,
  verifySpeechAlignment,
  type SpeechCluster,
} from "../src/utils/subtitleSync";

/** Builds a minimal WebVTT document from [start, end] cue pairs. */
function vtt(cues: Array<[number, number]>): string {
  const blocks = cues.map(
    ([s, e], i) => `${i + 1}\n${secondsToVttTimestamp(s)} --> ${secondsToVttTimestamp(e)}\nCue ${i + 1}`,
  );
  return `WEBVTT\n\n${blocks.join("\n\n")}\n`;
}

/** Seeded PRNG (mulberry32) so jitter tests are deterministic. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Evenly spaced cue onsets across [from, to]. */
function evenOnsets(from: number, to: number, count: number): number[] {
  const step = (to - from) / count;
  return Array.from({ length: count }, (_, i) => from + i * step);
}

/**
 * Cue onsets with random uneven gaps — real dialogue rhythm. Perfectly even
 * spacing is quasi-periodic, which makes every seed one cue-period apart an
 * equally valid alignment (undetectable by timing alone).
 */
function dialogueOnsets(from: number, to: number, count: number, seed: number): number[] {
  const rand = rng(seed);
  const total = to - from;
  const weights = Array.from({ length: count }, () => 0.15 + rand() * 1.7);
  const wSum = weights.reduce((a, b) => a + b, 0);
  let t = from;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(t);
    t += ((weights[i] ?? 1) / wSum) * total;
  }
  return out;
}

describe("extractCueTimings", () => {
  it("parses HH:MM:SS.mmm and MM:SS.mmm cue lines", () => {
    const doc = [
      "WEBVTT",
      "",
      "00:00:01.500 --> 00:00:03.000",
      "Hello",
      "",
      "01:02.250 --> 01:04.750",
      "World",
    ].join("\n");
    expect(extractCueTimings(doc)).toEqual([
      { start: 1.5, end: 3.0 },
      { start: 62.25, end: 64.75 },
    ]);
  });

  it("ignores NOTE, STYLE, X-TIMESTAMP-MAP and cue text", () => {
    const doc = [
      "WEBVTT",
      "X-TIMESTAMP-MAP:LOCAL:00:00:00.000,MPEGTS:900000",
      "NOTE this is a comment with --> arrow",
      "STYLE ::cue { color: red }",
      "",
      "00:00:05.000 --> 00:00:06.000",
      "text mentioning --> timestamps 00:00:09.000",
    ].join("\n");
    expect(extractCueTimings(doc)).toEqual([{ start: 5, end: 6 }]);
  });

  it("drops cues with end <= start and sorts ascending", () => {
    const doc = [
      "WEBVTT",
      "",
      "00:00:10.000 --> 00:00:10.000",
      "degenerate",
      "",
      "00:00:20.000 --> 00:00:22.000",
      "later",
      "",
      "00:00:05.000 --> 00:00:07.000",
      "earlier",
    ].join("\n");
    expect(extractCueTimings(doc)).toEqual([
      { start: 5, end: 7 },
      { start: 20, end: 22 },
    ]);
  });
});

describe("alignSubtitleCues", () => {
  const baseCues = dialogueOnsets(30, 7000, 120, 99).map(
    (t) => [t, t + 2] as [number, number],
  );

  it("recovers a pure constant offset", () => {
    const ref = vtt(baseCues);
    // Target track plays 3.2s LATE → target_t = ref_t + 3.2 → offset ≈ -3.2.
    const target = vtt(baseCues.map(([s, e]) => [s + 3.2, e + 3.2]));
    const result = alignSubtitleCues(ref, target);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.transform.scale).toBeCloseTo(1, 3);
    expect(result.transform.offset).toBeCloseTo(-3.2, 1);
    expect(result.transform.score).toBeGreaterThan(0.9);
  });

  it("recovers fps drift (24 vs 23.976) over a 2h timeline", () => {
    const ref = vtt(baseCues);
    // Target authored for 24.000fps release, video runs at 23.976 → drift.
    const ratio = 24 / 23.976;
    const target = vtt(baseCues.map(([s, e]) => [s * ratio, e * ratio]));
    const result = alignSubtitleCues(ref, target);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.transform.scale).toBeCloseTo(23.976 / 24, 3);
    expect(result.transform.offset).toBeCloseTo(0, 0);
    // End-of-movie residual: the last TARGET cue sits at 7000 × ratio; after
    // the transform it must land within 1s of its reference partner at 7000s.
    const lastTarget = 7000 * ratio;
    const mapped = lastTarget * result.transform.scale + result.transform.offset;
    expect(Math.abs(mapped - 7000)).toBeLessThan(1);
  });

  it("recovers combined offset + scale (PAL speedup on shifted cut)", () => {
    const longCues = dialogueOnsets(30, 1800, 90, 5).map(
      (t) => [t, t + 2] as [number, number],
    );
    const ref = vtt(longCues);
    const scale = 25 / 23.976;
    const offset = 5;
    const target = vtt(
      longCues.map(([s, e]) => [s * scale + offset, e * scale + offset]),
    );
    const result = alignSubtitleCues(ref, target);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.transform.scale).toBeCloseTo(1 / scale, 3);
    expect(result.transform.offset).toBeCloseTo(-offset / scale, 0);
  });

  it("recovers the PAL reciprocal direction (target slower than ref)", () => {
    const longCues = dialogueOnsets(30, 1800, 90, 6).map(
      (t) => [t, t + 2] as [number, number],
    );
    const ref = vtt(longCues);
    const scale = 23.976 / 25;
    const target = vtt(longCues.map(([s, e]) => [s * scale, e * scale]));
    const result = alignSubtitleCues(ref, target);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.transform.scale).toBeCloseTo(1 / scale, 3);
  });

  it("survives ±150ms per-cue jitter", () => {
    const rand = rng(42);
    const jittered = baseCues.map(([s, e]) => {
      const j = (rand() - 0.5) * 0.3; // ±150ms
      return [s + 3.2 + j, e + 3.2 + j] as [number, number];
    });
    const ref = vtt(baseCues);
    const target = vtt(jittered);
    const result = alignSubtitleCues(ref, target);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.transform.offset).toBeCloseTo(-3.2, 1);
  });

  it("rejects structurally unrelated cues", () => {
    const rand = rng(7);
    const randomCues = Array.from({ length: 120 }, (_, i) => {
      const s = 30 + rand() * 6900 + i; // keep onsets increasing but unaligned
      return [s, s + 2] as [number, number];
    });
    const result = alignSubtitleCues(vtt(baseCues), vtt(randomCues));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(["low_confidence", "no_alignment_candidate"]).toContain(result.reason);
  });

  it("rejects an already-in-sync track", () => {
    const result = alignSubtitleCues(vtt(baseCues), vtt(baseCues));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(["already_synced", "not_better_than_identity"]).toContain(result.reason);
  });

  it("rejects when either side has too few cues", () => {
    const few = evenOnsets(30, 600, 8).map((t) => [t, t + 2] as [number, number]);
    const shifted = few.map(([s, e]) => [s + 5, e + 5] as [number, number]);
    expect(alignSubtitleCues(vtt(few), vtt(shifted)).ok).toBe(false);
    expect(alignSubtitleCues(vtt(baseCues), vtt(few)).ok).toBe(false);
  });

  it("rejects intro-only overlap (insufficient spread)", () => {
    // Dense intro present on BOTH sides (matching up to a shift); everything
    // after 90s is unrelated noise. The only true overlap spans ~70s, under
    // the spread gate — aligning on just the intro is how a recap/credits
    // structure fools a naive matcher.
    const rand = rng(13);
    const refIntro = evenOnsets(20, 90, 40);
    const refTail = evenOnsets(120, 7000, 90);
    const ref = vtt([
      ...refIntro.map((t) => [t, t + 1.5] as [number, number]),
      ...refTail.map((t) => [t, t + 2] as [number, number]),
    ]);
    const targetIntro = refIntro.map((t) => [t + 3.2, t + 4.7] as [number, number]);
    const targetTail: Array<[number, number]> = [];
    let t = 200;
    while (t < 6800) {
      const j = (rand() - 0.5) * 6;
      targetTail.push([t + j, t + j + 2]);
      t += 60 + rand() * 6;
    }
    const target = vtt([...targetIntro, ...targetTail]);
    const result = alignSubtitleCues(ref, target);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(["insufficient_spread", "low_confidence", "not_better_than_identity"]).toContain(
      result.reason,
    );
  });

  it("reports matched/total/identityScore in the transform", () => {
    const target = vtt(baseCues.map(([s, e]) => [s + 3.2, e + 3.2]));
    const result = alignSubtitleCues(vtt(baseCues), target);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.transform.matched).toBeGreaterThan(0);
    expect(result.transform.total).toBe(baseCues.length);
    expect(result.transform.identityScore).toBeLessThan(result.transform.score);
  });
});

describe("applyVttTimeTransform", () => {
  it("round-trips: apply (s,o) then (1/s, -o/s) recovers original times", () => {
    const cues: Array<[number, number]> = evenOnsets(10, 3000, 40).map(
      (t) => [t, t + 1.5] as [number, number],
    );
    const original = extractCueTimings(vtt(cues));
    const s = 25 / 23.976;
    const o = 7.5;
    const once = applyVttTimeTransform(vtt(cues), s, o);
    const back = applyVttTimeTransform(once, 1 / s, -o / s);
    const recovered = extractCueTimings(back);
    expect(recovered).toHaveLength(original.length);
    for (let i = 0; i < original.length; i++) {
      expect(recovered[i]!.start).toBeCloseTo(original[i]!.start, 2);
      expect(recovered[i]!.end).toBeCloseTo(original[i]!.end, 2);
    }
  });

  it("preserves cue text, tags, settings, NOTE and X-TIMESTAMP-MAP", () => {
    const doc = [
      "WEBVTT",
      "X-TIMESTAMP-MAP:LOCAL:00:00:00.000,MPEGTS:900000",
      "NOTE a block comment",
      "STYLE ::cue { color: red }",
      "",
      "intro",
      "00:00:10.000 --> 00:00:12.000 align:start line:0",
      "<i>Hello <b>world</b></i>",
      "second line",
      "",
      "00:00:20.000 --> 00:00:22.000",
      "Bye",
    ].join("\n");
    const out = applyVttTimeTransform(doc, 1, 2.5);
    expect(out).toContain("X-TIMESTAMP-MAP:LOCAL:00:00:00.000,MPEGTS:900000");
    expect(out).toContain("NOTE a block comment");
    expect(out).toContain("STYLE ::cue { color: red }");
    expect(out).toContain("intro");
    expect(out).toContain("align:start line:0");
    expect(out).toContain("<i>Hello <b>world</b></i>");
    expect(out).toContain("second line");
    expect(out).toContain("00:00:12.500 --> 00:00:14.500 align:start line:0");
    expect(out).toContain("00:00:22.500 --> 00:00:24.500");
  });

  it("clamps negative starts to 00:00:00.000 and drops collapsed cues", () => {
    const doc = [
      "WEBVTT",
      "",
      "id-1",
      "00:00:02.000 --> 00:00:04.000",
      "will collapse",
      "",
      "00:00:03.000 --> 00:00:08.000",
      "clamped start",
    ].join("\n");
    const out = applyVttTimeTransform(doc, 1, -5);
    // 2→4 lies entirely before the shift → both ends clamp to 0 → dropped.
    expect(out).not.toContain("will collapse");
    expect(out).not.toContain("id-1");
    // 3→8 straddles zero: start clamps to 00:00:00.000, end lands at 3s.
    expect(out).toContain("00:00:00.000 --> 00:00:03.000");
    expect(out).toContain("clamped start");
  });

  it("is idempotent at scale=1 offset=0", () => {
    const cues: Array<[number, number]> = evenOnsets(10, 1000, 30).map(
      (t) => [t, t + 2] as [number, number],
    );
    const doc = vtt(cues);
    const out = applyVttTimeTransform(doc, 1, 0);
    // Times must be unchanged (modulo MM:SS → HH:MM:SS normalization, which
    // the builder never emits).
    expect(extractCueTimings(out)).toEqual(extractCueTimings(doc));
    // All cue text survives.
    for (let i = 1; i <= cues.length; i++) {
      expect(out).toContain(`Cue ${i}`);
    }
  });

  it("passes through documents with no cue lines untouched", () => {
    const doc = "WEBVTT\n\nNOTE empty track\n";
    expect(applyVttTimeTransform(doc, 2, 5)).toBe(doc);
  });

  it("does not treat glued cue ids or mid-line arrows as cue lines", () => {
    // Malformed real-world shapes: a cue id glued to its timings, and cue
    // text containing a timestamp-with-arrow. Neither may be rewritten — an
    // unanchored match would corrupt the first ("…04.5001 ") and hallucinate
    // a cue out of the second.
    const doc = [
      "WEBVTT",
      "",
      "1 00:00:02.000 --> 00:00:04.000",
      "text with 00:00:09.000 --> 00:00:10.000 inside",
      "",
      "00:00:05.000 --> 00:00:07.000",
      "real cue",
    ].join("\n");
    expect(extractCueTimings(doc)).toEqual([{ start: 5, end: 7 }]);
    const out = applyVttTimeTransform(doc, 1, 1);
    expect(out).toContain("1 00:00:02.000 --> 00:00:04.000");
    expect(out).toContain("text with 00:00:09.000 --> 00:00:10.000 inside");
    expect(out).toContain("00:00:06.000 --> 00:00:08.000");
    expect(out).not.toContain("00:00:04.5001");
  });
});

describe("alignSubtitleCues sparseRef mode", () => {
  it("calibrates 6% sampled HLS reference against full 1200-cue shifted+drifted target", () => {
    const fullMovieOnsets = dialogueOnsets(20, 7200, 1200, 101);
    // Keep only 6% of cues (evenly distributed windows across the 2h movie)
    const sparseRefCues = fullMovieOnsets
      .filter((_, idx) => idx % 17 === 0)
      .map((t) => [t, t + 2] as [number, number]);
    expect(sparseRefCues.length).toBeGreaterThan(60);

    const ratio = 24 / 23.976;
    const shift = 8.4;
    const targetCues = fullMovieOnsets.map(
      (t) => [t * ratio + shift, t * ratio + shift + 2] as [number, number],
    );

    // Without sparseRef: 6% overlap falls below target MIN_SCORE (0.3) and fails
    const denseAttempt = alignSubtitleCues(vtt(sparseRefCues), vtt(targetCues));
    expect(denseAttempt.ok).toBe(false);

    // With sparseRef: aligns against reference cues accurately
    const sparseAttempt = alignSubtitleCues(vtt(sparseRefCues), vtt(targetCues), {
      sparseRef: true,
    });
    expect(sparseAttempt.ok).toBe(true);
    if (!sparseAttempt.ok) return;
    expect(sparseAttempt.transform.score).toBeGreaterThan(0.75);
    expect(sparseAttempt.transform.scale).toBeCloseTo(23.976 / 24, 3);
    expect(sparseAttempt.transform.offset).toBeCloseTo(-shift / ratio, 0);

    // Still rejects already-synced sparse ref and unrelated sparse random ref
    const syncedSparse = vtt(sparseRefCues);
    const fullInSync = vtt(fullMovieOnsets.map((t) => [t, t + 2]));
    expect(alignSubtitleCues(syncedSparse, fullInSync, { sparseRef: true }).ok).toBe(false);

    const rand = rng(777);
    const randomFull = vtt(
      Array.from({ length: 1200 }, (_, i) => {
        const s = 10 + i * 6 + rand() * 3;
        return [s, s + 2] as [number, number];
      }),
    );
    expect(alignSubtitleCues(syncedSparse, randomFull, { sparseRef: true }).ok).toBe(false);
  });
});

describe("piecewise local cut-shift refinement", () => {
  it("corrects opening head shift, mid-movie +15s cut jump, half-synced jump, and leaves uniform linear tracks untouched", () => {
    const refOnsets = dialogueOnsets(25, 2200, 140, 202);
    const refDoc = vtt(refOnsets.map((t) => [t, t + 2]));

    // (d) Uniform linear track (+6.5s): no piecewise segments
    const uniformTarget = vtt(refOnsets.map((t) => [t + 6.5, t + 8.5]));
    const uniformRes = alignSubtitleCues(refDoc, uniformTarget);
    expect(uniformRes.ok).toBe(true);
    if (uniformRes.ok) {
      expect(uniformRes.transform.segments).toBeUndefined();
      expect(uniformRes.transform.offset).toBeCloseTo(-6.5, 1);
    }

    // (a) Opening shift: first ~4.5 min need -1.2s (ref = target - 1.2), rest need +10.4s (ref = target + 10.4)
    const openingShiftTarget = vtt(
      refOnsets.map((t) => {
        const shift = t < 290 ? t + 1.2 : t - 10.4;
        return [shift, shift + 2];
      }),
    );
    const openRes = alignSubtitleCues(refDoc, openingShiftTarget);
    expect(openRes.ok).toBe(true);
    if (!openRes.ok) return;
    expect(openRes.transform.offset).toBeCloseTo(10.4, 0);
    expect(openRes.transform.segments?.length).toBeGreaterThanOrEqual(2);
    const openApplied = applyVttTimeTransform(
      openingShiftTarget,
      openRes.transform.scale,
      openRes.transform.offset,
      openRes.transform.segments,
    );
    const openCues = extractCueTimings(openApplied);
    expect(openCues[0]!.start).toBeCloseTo(refOnsets[0]!, 0);
    expect(openCues[openCues.length - 1]!.start).toBeCloseTo(
      refOnsets[refOnsets.length - 1]!,
      0,
    );

    // (b) Mid-movie +15s cut jump after t=1000 (ref = target - 3 before 1000, ref = target + 12 after 1000)
    const midJumpTarget = vtt(
      refOnsets.map((t) => {
        const src = t < 1000 ? t + 3.0 : t - 12.0;
        return [src, src + 2];
      }),
    );
    const midRes = alignSubtitleCues(refDoc, midJumpTarget);
    expect(midRes.ok).toBe(true);
    if (!midRes.ok) return;
    expect(midRes.transform.segments?.length).toBeGreaterThanOrEqual(2);
    const midApplied = extractCueTimings(
      applyVttTimeTransform(
        midJumpTarget,
        midRes.transform.scale,
        midRes.transform.offset,
        midRes.transform.segments,
      ),
    );
    expect(midApplied[0]!.start).toBeCloseTo(refOnsets[0]!, 0);
    expect(midApplied[midApplied.length - 1]!.start).toBeCloseTo(
      refOnsets[refOnsets.length - 1]!,
      0,
    );

    // (c) First half already synced (0s), second half shifted (+12s jump -> ref = target + 12)
    const halfJumpTarget = vtt(
      refOnsets.map((t) => {
        const src = t < 1000 ? t : t - 12.0;
        return [src, src + 2];
      }),
    );
    const halfRes = alignSubtitleCues(refDoc, halfJumpTarget);
    expect(halfRes.ok).toBe(true);
    if (!halfRes.ok) return;
    expect(halfRes.transform.segments?.length).toBeGreaterThanOrEqual(2);
    const halfApplied = extractCueTimings(
      applyVttTimeTransform(
        halfJumpTarget,
        halfRes.transform.scale,
        halfRes.transform.offset,
        halfRes.transform.segments,
      ),
    );
    expect(halfApplied[0]!.start).toBeCloseTo(refOnsets[0]!, 0);
    expect(halfApplied[halfApplied.length - 1]!.start).toBeCloseTo(
      refOnsets[refOnsets.length - 1]!,
      0,
    );
  });
});

describe("Level 2 speech-activity MCC alignment & verifySpeechAlignment", () => {
  const movieOnsets = dialogueOnsets(60, 5400, 180, 303);
  const clusters: SpeechCluster[] = [400, 1200, 2400, 3600, 4600].map((w0) => ({
    windowStart: w0,
    windowEnd: w0 + 120,
    segments: movieOnsets
      .filter((t) => t + 2 > w0 && t < w0 + 120)
      .map((t) => ({
        start: Math.max(w0, t),
        end: Math.min(w0 + 120, t + 2),
      })),
  }));

  it("recovers constant offset (+10.4s) and FPS drift (23.976->24.000) from sparse speech clusters", () => {
    const shiftedVtt = vtt(movieOnsets.map((t) => [t - 10.4, t - 8.4]));
    const shiftRes = alignSpeechActivity(clusters, shiftedVtt, { windowSec: 180 });
    expect(shiftRes.ok).toBe(true);
    if (!shiftRes.ok) return;
    expect(shiftRes.transform.scale).toBeCloseTo(1.0, 2);
    expect(shiftRes.transform.offset).toBeCloseTo(10.4, 0);
    expect(shiftRes.transform.score).toBeGreaterThan(0.5);

    const fpsRatio = 23.976 / 24; // target is 23.976fps relative to 24fps audio (t_sub = t_audio * 0.999 + offset)
    const driftedVtt = vtt(
      movieOnsets.map((t) => [t * fpsRatio - 4.0, t * fpsRatio - 2.0]),
    );
    const driftRes = alignSpeechActivity(clusters, driftedVtt, { windowSec: 180 });
    expect(driftRes.ok).toBe(true);
    if (!driftRes.ok) return;
    expect(driftRes.transform.scale).toBeCloseTo(24 / 23.976, 3);
    expect(driftRes.transform.offset).toBeCloseTo(4.0, 0);
  });

  it("leaves already-synced tracks alone and rejects silent/random inputs", () => {
    const inSyncVtt = vtt(movieOnsets.map((t) => [t, t + 2]));
    const syncCheck = alignSpeechActivity(clusters, inSyncVtt);
    expect(syncCheck.ok).toBe(false);
    if (!syncCheck.ok) {
      expect(["already_synced", "not_better_than_identity"]).toContain(
        syncCheck.reason,
      );
    }

    const silentClusters: SpeechCluster[] = [
      { windowStart: 400, windowEnd: 460, segments: [] },
    ];
    expect(alignSpeechActivity(silentClusters, inSyncVtt).ok).toBe(false);

    const rand = rng(909);
    const randomVtt = vtt(
      Array.from({ length: 180 }, (_, i) => {
        const s = 40 + i * 29 + rand() * 5;
        return [s, s + 2] as [number, number];
      }),
    );
    expect(alignSpeechActivity(clusters, randomVtt).ok).toBe(false);
  });

  it("verifySpeechAlignment distinguishes matching ref vs 10s-mismatched ref vs silence", () => {
    const twoClusters = clusters.slice(0, 2);
    const matchedVtt = vtt(movieOnsets.map((t) => [t, t + 2]));
    const mismatchedVtt = vtt(movieOnsets.map((t) => [t + 10.0, t + 12.0]));

    const vOk = verifySpeechAlignment(twoClusters, matchedVtt);
    expect(vOk.status).toBe("verified");

    const vBad = verifySpeechAlignment(twoClusters, mismatchedVtt);
    expect(vBad.status).toBe("mismatch");
    expect(vBad.bestOffset).toBeCloseTo(-10.0, 0);

    const vSilent = verifySpeechAlignment(
      [{ windowStart: 400, windowEnd: 460, segments: [] }],
      matchedVtt,
    );
    expect(vSilent.status).toBe("inconclusive");
  });

  it("never picks 0.80/1.25 NTSC-29.97 scales, recovers 24/23.976 on 9392s movie, and guards PAL scales with hysteresis + videoDuration", () => {
    // Cinejoy scenario: 9392s 23.976fps movie vs 24fps Wyzie subs (ratio = 24/23.976 = 1.001001, offset ≈ 0s)
    // plus one noisy/music-heavy cluster
    const cineOnsets = dialogueOnsets(60, 9380, 260, 404);
    const fpsRatio24To23976 = 24 / 23.976; // 1.001001 (sub at t * (23.976/24) needs t * (24/23.976))
    const targetSub = vtt(
      cineOnsets.map((t) => [t / fpsRatio24To23976, t / fpsRatio24To23976 + 2]),
    );

    const cineClusters: SpeechCluster[] = [1650, 2350, 4680, 5820, 7030].map(
      (w0, idx) => ({
        windowStart: w0,
        windowEnd: w0 + 28,
        segments:
          idx === 1
            ? [
                // Cluster 1 saturated with non-dialogue noise + 1 gap
                { start: w0, end: w0 + 22 },
                { start: w0 + 25, end: w0 + 28 },
              ]
            : cineOnsets
                .filter((t) => t + 2 > w0 && t < w0 + 28)
                .map((t) => ({
                  start: Math.max(w0, t),
                  end: Math.min(w0 + 28, t + 2),
                })),
      }),
    );

    const res24 = alignSpeechActivity(cineClusters, targetSub, {
      windowSec: 180,
      videoDuration: 9392,
    });
    expect(res24.ok).toBe(true);
    if (!res24.ok) return;
    expect(res24.transform.scale).toBeGreaterThanOrEqual(0.95);
    expect(res24.transform.scale).toBeLessThanOrEqual(1.055);
    expect(res24.transform.scale).toBeCloseTo(fpsRatio24To23976, 3);
    expect(Math.abs(res24.transform.offset)).toBeLessThan(1.5);

    // Genuine PAL speedup (25/23.976 = 1.0427) across 5 clean clusters with matching videoDuration
    const palScale = 25 / 23.976;
    const palVideoDur = 5400;
    const palAudioOnsets = dialogueOnsets(60, 5300, 180, 505);
    const palSub = vtt(
      palAudioOnsets.map((t) => [t / palScale - 2.0, t / palScale]),
    );
    const palClusters: SpeechCluster[] = [400, 1200, 2400, 3600, 4600].map(
      (w0) => ({
        windowStart: w0,
        windowEnd: w0 + 120,
        segments: palAudioOnsets
          .filter((t) => t + 2 > w0 && t < w0 + 120)
          .map((t) => ({
            start: Math.max(w0, t),
            end: Math.min(w0 + 120, t + 2),
          })),
      }),
    );

    const palOk = alignSpeechActivity(palClusters, palSub, {
      windowSec: 180,
      videoDuration: palVideoDur,
    });
    expect(palOk.ok).toBe(true);
    if (palOk.ok) {
      expect(palOk.transform.scale).toBeCloseTo(palScale, 3);
    }

    // If videoDuration implies scaled subtitle ends far outside [0.78..1.12]*dur, reject bogus PAL scale
    const palContradicted = alignSpeechActivity(palClusters, palSub, {
      windowSec: 180,
      videoDuration: 3000, // maxCueEnd*1.0427 = ~5300 > 3000*1.12 -> PAL rejected!
    });
    if (palContradicted.ok) {
      expect(palContradicted.transform.scale).toBeLessThan(1.01);
    }
  });

  it("rescues shifted tracks with lingering reading-comfort tails while keeping already-synced and unrelated tracks untouched", () => {
    // Realistic conversational bursts (~1 line every 3.5s): 1.6s spoken audio,
    // while lingering subtitles extend up to 5.5s (clamped before next cue) -> ~85% duty wall of 1s.
    const tightOnsets = dialogueOnsets(60, 5400, 1500, 606);
    const tightClusters: SpeechCluster[] = [400, 1200, 2400, 3600, 4600].map(
      (w0) => ({
        windowStart: w0,
        windowEnd: w0 + 60,
        segments: tightOnsets
          .filter((t) => t + 1.6 > w0 && t < w0 + 60)
          .map((t) => ({
            start: Math.max(w0, t),
            end: Math.min(w0 + 60, t + 1.6),
          })),
      }),
    );

    // Subtitles shifted 14.4s early AND extended across pauses up to next cue
    const lingeringShiftedVtt = vtt(
      tightOnsets.map((t, idx) => {
        const nextT = tightOnsets[idx + 1] ?? t + 5.0;
        const end = Math.min(nextT - 0.05, t + 5.5);
        return [t - 14.4, end - 14.4] as [number, number];
      }),
    );
    const rescued = alignSpeechActivity(tightClusters, lingeringShiftedVtt, {
      windowSec: 180,
    });
    expect(rescued.ok).toBe(true);
    if (rescued.ok) {
      expect(Math.abs(rescued.transform.offset - 14.4)).toBeLessThan(0.8);
    }

    // Already-synced track with lingering tails must NOT be shifted
    const lingeringSyncedVtt = vtt(
      tightOnsets.map((t, idx) => {
        const nextT = tightOnsets[idx + 1] ?? t + 5.0;
        return [t, Math.min(nextT - 0.05, t + 5.5)] as [number, number];
      }),
    );
    const syncedCheck = alignSpeechActivity(tightClusters, lingeringSyncedVtt, {
      windowSec: 180,
    });
    expect(syncedCheck.ok).toBe(false);

    // Unrelated cues with lingering tails must still be rejected
    const rand = rng(808);
    const lingeringRandomVtt = vtt(
      Array.from({ length: 700 }, (_, i) => {
        const s = 40 + i * 7.5 + rand() * 3;
        return [s, s + 5.0] as [number, number];
      }),
    );
    expect(
      alignSpeechActivity(tightClusters, lingeringRandomVtt, { windowSec: 180 })
        .ok,
    ).toBe(false);
  });
});
