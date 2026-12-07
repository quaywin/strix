import fs from "node:fs";
import path from "node:path";
import { CONFIG, TIMEOUTS } from "../config";
import { logger } from "../logger";
import { extractFirstMpegTsPts, unwrapChunkAsync } from "./cvUnwrap";
import {
  decryptAes128Cbc,
  deriveHlsAesIv,
  parseMediaPlaylistSegments,
  selectAudioPlaylistCandidate,
  type HlsSegmentEntry,
} from "./hlsMedia";
import { smartFetch, withTimeoutSignal } from "./http";
import { parseRemuxSegmentUrl } from "./mediaRemux";
import { Semaphore } from "./semaphore";
import type { SpeechCluster, SpeechInterval } from "./subtitleSync";

const SILERO_MODEL_URL =
  "https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad.onnx";
const SAMPLE_RATE = 16000;
const MAX_FFMPEG_PCM_BYTES = 4 * 1024 * 1024; // 65s of 16kHz float32 mono
const MAX_SEGMENT_FETCH_BYTES = 8 * 1024 * 1024;
const MODEL_RETRY_COOLDOWN_MS = 15 * 60 * 1000;

let ffmpegUnavailable = false;
let sileroUnavailable = false;
let sileroVadInstance: any | null = null;
let sileroInitPromise: Promise<any | null> | null = null;
let modelDownloadPromise: Promise<string | null> | null = null;
let modelDownloadFailedUntil = 0;

const vadRunSemaphore = new Semaphore(1);
let audioJobSemaphore: Semaphore | null = null;
let audioJobSemLimit = 0;

function getAudioJobSemaphore(): Semaphore {
  const limit = CONFIG.SUBTITLE_AUDIO_SYNC_MAX_CONCURRENT;
  if (!audioJobSemaphore || audioJobSemLimit !== limit) {
    audioJobSemaphore = new Semaphore(limit);
    audioJobSemLimit = limit;
  }
  return audioJobSemaphore;
}

/**
 * Scores a subtitle window by alternating speech/silence rhythm rather than raw
 * cue count so MCC avoids wall-to-wall monologues (>80% speech) and silent gaps.
 */
export function scoreDialogueWindow(
  cues: Array<{ start: number; end: number }>,
  winStart: number,
  winEnd: number,
): number {
  const span = winEnd - winStart;
  if (span <= 0 || cues.length === 0) return 0;

  let coveredSec = 0;
  let mergedStart = -1;
  let mergedEnd = -1;
  let transitions = 0;
  let lastEnd = -1;

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i]!;
    if (c.end <= winStart) continue;
    if (c.start >= winEnd) break;

    const s = Math.max(winStart, c.start);
    const e = Math.min(winEnd, c.end);
    if (e <= s) continue;

    if (lastEnd < 0 || s - lastEnd >= 0.35) {
      transitions++;
    }
    lastEnd = Math.max(lastEnd, e);

    if (mergedStart < 0) {
      mergedStart = s;
      mergedEnd = e;
    } else if (s <= mergedEnd) {
      mergedEnd = Math.max(mergedEnd, e);
    } else {
      coveredSec += mergedEnd - mergedStart;
      mergedStart = s;
      mergedEnd = e;
    }
  }
  if (mergedStart >= 0) {
    coveredSec += mergedEnd - mergedStart;
  }
  if (transitions === 0 || coveredSec <= 0) return 0;

  const duty = coveredSec / span;
  let score = transitions * Math.max(0.2, 1 - Math.abs(duty - 0.48) * 1.4);
  if (duty > 0.78) {
    score *= 0.25;
  } else if (duty < 0.12) {
    score *= 0.2;
  }
  return score;
}

const CLUSTER_BUDGETS = {
  audioVerify: { targetSec: 24, maxSec: 32, maxClusterSegs: 7, maxTotalSegs: 14 },
  audioFull: { targetSec: 28, maxSec: 36, maxClusterSegs: 8, maxTotalSegs: 40 },
  muxedVerify: { targetSec: 20, maxSec: 28, maxClusterSegs: 4, maxTotalSegs: 8 },
  muxedFull: { targetSec: 22, maxSec: 30, maxClusterSegs: 5, maxTotalSegs: 22 },
} as const;

/**
 * Selects the longest contiguous sequence of non-empty downloaded segments
 * inside a cluster so PTS/time anchoring never shifts across a failed middle/head fetch.
 */
export function selectContiguousClusterRun(
  cluster: HlsSegmentEntry[],
  parts: Array<Uint8Array | null>,
): { startIndex: number; parts: Uint8Array[] } | null {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;

  for (let i = 0; i < cluster.length; i++) {
    const p = parts[i];
    if (p && p.byteLength > 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  if (bestStart < 0 || bestLen === 0) return null;
  const outParts: Uint8Array[] = [];
  for (let i = bestStart; i < bestStart + bestLen; i++) {
    outParts.push(parts[i]!);
  }
  return { startIndex: bestStart, parts: outParts };
}

/**
 * Selects dialogue-rich contiguous segment clusters distributed across the
 * main movie body (explicitly skipping opening intro and end credits).
 */
export function selectAudioSampleClusters(
  segments: HlsSegmentEntry[],
  guideCues: Array<{ start: number; end: number }>,
  mode: "verify" | "full",
  opts?: {
    isAudioOnly?: boolean;
    skipRanges?: Array<{ start: number; end: number }>;
  },
): HlsSegmentEntry[][] {
  if (segments.length === 0) return [];

  const last = segments[segments.length - 1]!;
  const totalDuration = last.startTime + last.duration;
  if (totalDuration <= 0) return [];

  const isAudioOnly = Boolean(opts?.isAudioOnly);
  const budget = isAudioOnly
    ? mode === "verify"
      ? CLUSTER_BUDGETS.audioVerify
      : CLUSTER_BUDGETS.audioFull
    : mode === "verify"
      ? CLUSTER_BUDGETS.muxedVerify
      : CLUSTER_BUDGETS.muxedFull;

  const sortedCues = guideCues
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const minTime =
    totalDuration >= 600
      ? Math.max(45, Math.min(totalDuration * 0.06, 300))
      : totalDuration >= 120
        ? totalDuration * 0.08
        : 0;
  const maxTime = totalDuration >= 120 ? totalDuration * 0.88 : totalDuration;
  const bodySpan = Math.max(20, maxTime - minTime);

  const buildClusterAt = (
    startIdx: number,
    targetSec: number,
    maxSegs: number,
    maxSec: number,
  ): HlsSegmentEntry[] => {
    const out: HlsSegmentEntry[] = [];
    let dur = 0;
    const baseKeyUri = segments[startIdx]?.key?.uri;
    const baseMapUrl = segments[startIdx]?.mapUrl;
    for (let i = startIdx; i < segments.length && out.length < maxSegs; i++) {
      const s = segments[i]!;
      if (out.length >= 2) {
        if (dur >= targetSec || dur + s.duration > maxSec) break;
        if (s.key?.uri !== baseKeyUri || s.mapUrl !== baseMapUrl) break;
      }
      out.push(s);
      dur += s.duration;
      if (dur >= maxSec && out.length >= 2) break;
    }
    return out;
  };

  const zones: Array<{ from: number; to: number }> =
    mode === "verify"
      ? [
          { from: minTime, to: Math.max(minTime + 20, totalDuration * 0.35) },
          {
            from: Math.min(maxTime - 20, totalDuration * 0.55),
            to: maxTime,
          },
        ]
      : Array.from({ length: 5 }, (_, k) => ({
          from: minTime + (k * bodySpan) / 5,
          to: minTime + ((k + 1) * bodySpan) / 5,
        }));

  const skipRanges = opts?.skipRanges || [];
  const usedIndices = new Set<number>();
  if (mode === "full" && skipRanges.length > 0) {
    for (let i = 0; i < segments.length; i++) {
      const segStart = segments[i]!.startTime;
      const segEnd = segStart + segments[i]!.duration;
      if (skipRanges.some((r) => segEnd > r.start && segStart < r.end)) {
        usedIndices.add(i);
      }
    }
  }

  const clusters: HlsSegmentEntry[][] = [];
  let totalPickedSegs = 0;

  for (let zoneIdx = 0; zoneIdx < zones.length; zoneIdx++) {
    const zone = zones[zoneIdx]!;
    if (totalPickedSegs >= budget.maxTotalSegs) break;
    if (mode === "full" && skipRanges.length > 0) {
      const coveredByExisting = skipRanges.some((r) => {
        const mid = (r.start + r.end) * 0.5;
        return mid >= zone.from - 30 && mid <= zone.to + 30;
      });
      if (coveredByExisting) continue;
    }
    const candidates: number[] = [];
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i]!;
      if (usedIndices.has(i)) continue;
      if (s.startTime >= zone.from && s.startTime <= zone.to - 10) {
        candidates.push(i);
      }
    }
    if (candidates.length === 0) {
      // Fallback to nearest unused segment near zone midpoint
      const mid = (zone.from + zone.to) * 0.5;
      let bestI = -1;
      let bestDist = Infinity;
      for (let i = 0; i < segments.length; i++) {
        if (usedIndices.has(i)) continue;
        const dist = Math.abs(segments[i]!.startTime - mid);
        if (dist < bestDist && segments[i]!.startTime >= minTime * 0.5) {
          bestDist = dist;
          bestI = i;
        }
      }
      if (bestI >= 0) candidates.push(bestI);
    }
    if (candidates.length === 0) continue;

    let bestStartIdx = candidates[0]!;
    let bestScore = -1;
    for (const idx of candidates) {
      const t0 = segments[idx]!.startTime;
      const score =
        mode === "verify"
          ? scoreDialogueWindow(sortedCues, t0, t0 + budget.targetSec)
          : scoreDialogueWindow(
              sortedCues,
              Math.max(0, t0 - 15),
              t0 + budget.targetSec + 15,
            );
      // Slight bias away from boundaries when tied
      const zoneMid = (zone.from + zone.to) * 0.5;
      const centerBonus = Math.max(0, 1 - Math.abs(t0 - zoneMid) / bodySpan);
      const total = score + centerBonus * 0.1;
      if (total > bestScore) {
        bestScore = total;
        bestStartIdx = idx;
      }
    }

    const remainingBudget = budget.maxTotalSegs - totalPickedSegs;
    const remainingZones = zones.length - zoneIdx;
    const fairShare = Math.max(2, Math.floor(remainingBudget / remainingZones));
    const maxClusterSegs = Math.min(budget.maxClusterSegs, fairShare, remainingBudget);
    const cluster = buildClusterAt(
      bestStartIdx,
      budget.targetSec,
      maxClusterSegs,
      budget.maxSec,
    );
    if (cluster.length === 0) continue;

    // Ensure no overlap with previously claimed indices
    const cleanCluster: HlsSegmentEntry[] = [];
    for (let k = 0; k < cluster.length; k++) {
      const segIdx = bestStartIdx + k;
      if (usedIndices.has(segIdx)) break;
      usedIndices.add(segIdx);
      cleanCluster.push(cluster[k]!);
    }
    if (cleanCluster.length > 0) {
      clusters.push(cleanCluster);
      totalPickedSegs += cleanCluster.length;
    }
  }

  return clusters;
}

async function runFfmpegPcmDecode(
  inputArgs: string[],
  stdinBytes: Uint8Array | null,
  signal?: AbortSignal,
): Promise<Float32Array | null> {
  if (ffmpegUnavailable) return null;
  if (signal?.aborted) return null;

  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const abortHandler = () => {
    try {
      proc?.kill();
    } catch {}
  };

  try {
    proc = Bun.spawn(
      [
        CONFIG.FFMPEG_PATH,
        "-hide_banner",
        "-loglevel",
        "error",
        ...inputArgs,
        "-vn",
        "-sn",
        "-dn",
        "-ac",
        "1",
        "-ar",
        String(SAMPLE_RATE),
        "-f",
        "f32le",
        "pipe:1",
      ],
      {
        stdin: stdinBytes ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "ignore",
      },
    );
  } catch (err: any) {
    if (err?.code === "ENOENT" || /ENOENT|not found/i.test(String(err))) {
      ffmpegUnavailable = true;
      logger.warn(
        `ffmpeg binary not found (${CONFIG.FFMPEG_PATH}); disabling Audio-VAD sync`,
        "AudioVad",
      );
    }
    return null;
  }

  if (signal) {
    signal.addEventListener("abort", abortHandler, { once: true });
  }
  timeoutId = setTimeout(() => {
    timedOut = true;
    try {
      proc?.kill();
    } catch {}
  }, TIMEOUTS.AUDIO_VAD.FFMPEG_DECODE_MS);

  try {
    const chunks: Uint8Array[] = [];
    let total = 0;

    const writeStdin = async () => {
      if (!stdinBytes || !proc?.stdin || typeof proc.stdin === "number") return;
      try {
        proc.stdin.write(stdinBytes);
        proc.stdin.end();
      } catch {}
    };

    const readStdout = async () => {
      const stdoutStream = proc?.stdout;
      if (!stdoutStream || typeof stdoutStream === "number") return;
      const reader = stdoutStream.getReader();
      try {
        while (total < MAX_FFMPEG_PCM_BYTES) {
          const { value, done } = await reader.read();
          if (done || !value || value.byteLength === 0) break;
          const remaining = MAX_FFMPEG_PCM_BYTES - total;
          const slice =
            value.byteLength > remaining ? value.subarray(0, remaining) : value;
          chunks.push(slice);
          total += slice.byteLength;
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    };

    await Promise.all([writeStdin(), readStdout()]);

    const exitCode = await proc.exited;
    if (timedOut || signal?.aborted) return null;
    if (exitCode !== 0 && total === 0) return null;

    const alignedLen = total - (total % 4);
    if (alignedLen < 4) return null;

    const aligned = new Uint8Array(alignedLen);
    let offset = 0;
    for (const chunk of chunks) {
      const take = Math.min(chunk.byteLength, alignedLen - offset);
      if (take <= 0) break;
      aligned.set(chunk.subarray(0, take), offset);
      offset += take;
    }

    return new Float32Array(aligned.buffer, 0, alignedLen / 4);
  } catch {
    return null;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (signal) signal.removeEventListener("abort", abortHandler);
    try {
      proc?.kill();
    } catch {}
  }
}

/**
 * Decodes MPEG-TS/fMP4 bytes into 16 kHz mono Float32 PCM using ffmpeg `-vn`.
 * Returns null gracefully if ffmpeg is missing or decoding fails.
 */
export async function decodeAudioToPcm16k(
  mediaBytes: Uint8Array,
  signal?: AbortSignal,
): Promise<Float32Array | null> {
  if (mediaBytes.byteLength === 0) return null;
  return runFfmpegPcmDecode(["-i", "pipe:0"], mediaBytes, signal);
}

async function decodeRemoteAudioRangeToPcm16k(
  sourceUrl: string,
  headers: Record<string, string>,
  startSec: number,
  durationSec: number,
  signal?: AbortSignal,
): Promise<Float32Array | null> {
  const args: string[] = [];
  if (/^https?:\/\//i.test(sourceUrl)) {
    const headerLines: string[] = [];
    for (const [k, v] of Object.entries(headers)) {
      if (!v) continue;
      headerLines.push(`${k.replace(/[\r\n]+/g, " ")}: ${v.replace(/[\r\n]+/g, " ")}`);
    }
    if (headerLines.length > 0) {
      args.push("-headers", `${headerLines.join("\r\n")}\r\n`);
    }
  }
  if (startSec > 0.001) {
    args.push("-ss", startSec.toFixed(6));
  }
  args.push("-i", sourceUrl, "-t", Math.max(1, durationSec).toFixed(6));
  return runFfmpegPcmDecode(args, null, signal);
}

function biquadVoiceBandpass(samples: Float32Array): Float32Array {
  // Simple 1st-order highpass (~250Hz) + 1st-order lowpass (~3400Hz) at 16kHz
  const out = new Float32Array(samples.length);
  const rcHp = 1 / (2 * Math.PI * 250);
  const dt = 1 / SAMPLE_RATE;
  const alphaHp = rcHp / (rcHp + dt);
  const rcLp = 1 / (2 * Math.PI * 3400);
  const alphaLp = dt / (rcLp + dt);

  let prevX = 0;
  let prevHp = 0;
  let prevLp = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i]!;
    const hp = alphaHp * (prevHp + x - prevX);
    prevX = x;
    prevHp = hp;
    const lp = prevLp + alphaLp * (hp - prevLp);
    prevLp = lp;
    out[i] = lp;
  }
  return out;
}

/**
 * Pure bandpass-energy VAD fallback used when Silero ONNX model/runtime is absent.
 */
export function detectSpeechEnergyFallback(
  pcm16k: Float32Array,
  windowStartSec: number,
): SpeechInterval[] {
  const frameSize = 512; // 32ms @ 16kHz
  if (pcm16k.length < frameSize) return [];

  const filtered = biquadVoiceBandpass(pcm16k);
  const numFrames = Math.floor(filtered.length / frameSize);
  const energies = new Float32Array(numFrames);

  for (let f = 0; f < numFrames; f++) {
    let sumSq = 0;
    const base = f * frameSize;
    for (let i = 0; i < frameSize; i++) {
      const v = filtered[base + i]!;
      sumSq += v * v;
    }
    energies[f] = Math.sqrt(sumSq / frameSize);
  }

  const sorted = Array.from(energies).sort((a, b) => a - b);
  const noiseFloor = sorted[Math.floor(sorted.length * 0.25)] ?? 0;
  const peak = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  if (peak < 0.002) return [];

  const threshold = Math.max(noiseFloor * 2.8, peak * 0.14, 0.004);
  const frameDur = frameSize / SAMPLE_RATE;
  const hangoverFrames = Math.ceil(0.25 / frameDur);

  const intervals: SpeechInterval[] = [];
  let active = false;
  let startFrame = 0;
  let silenceCount = 0;

  for (let f = 0; f < numFrames; f++) {
    if (energies[f]! >= threshold) {
      if (!active) {
        active = true;
        startFrame = f;
      }
      silenceCount = 0;
    } else if (active) {
      silenceCount++;
      if (silenceCount >= hangoverFrames) {
        const endFrame = f - silenceCount + 1;
        if ((endFrame - startFrame) * frameDur >= 0.2) {
          intervals.push({
            start: windowStartSec + startFrame * frameDur,
            end: windowStartSec + endFrame * frameDur,
          });
        }
        active = false;
        silenceCount = 0;
      }
    }
  }

  if (active) {
    const endFrame = numFrames;
    if ((endFrame - startFrame) * frameDur >= 0.2) {
      intervals.push({
        start: windowStartSec + startFrame * frameDur,
        end: windowStartSec + endFrame * frameDur,
      });
    }
  }

  return intervals;
}

async function ensureSileroVadModel(): Promise<string | null> {
  const candidates = [
    CONFIG.SILERO_VAD_MODEL_PATH,
    path.join(CONFIG.USER_DATA_DIR, "silero_vad.onnx"),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }

  const isTest =
    process.env.NODE_ENV === "test" ||
    typeof (globalThis as any).describe === "function";
  if (isTest) return null;
  if (Date.now() < modelDownloadFailedUntil) return null;

  if (modelDownloadPromise) return modelDownloadPromise;
  modelDownloadPromise = (async () => {
    const dest = path.join(CONFIG.USER_DATA_DIR, "silero_vad.onnx");
    const tmp = `${dest}.tmp`;
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const res = await fetch(SILERO_MODEL_URL, {
        signal: AbortSignal.timeout(TIMEOUTS.AUDIO_VAD.MODEL_DOWNLOAD_MS),
      });
      if (!res.ok) {
        modelDownloadFailedUntil = Date.now() + MODEL_RETRY_COOLDOWN_MS;
        logger.warn(
          `Silero VAD model download failed (HTTP ${res.status}); cooling down 15m`,
          "AudioVad",
        );
        return null;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength < 500_000) {
        modelDownloadFailedUntil = Date.now() + MODEL_RETRY_COOLDOWN_MS;
        logger.warn(
          `Silero VAD model download returned invalid payload (${bytes.byteLength}B); cooling down 15m`,
          "AudioVad",
        );
        return null;
      }
      fs.writeFileSync(tmp, bytes);
      fs.renameSync(tmp, dest);
      modelDownloadFailedUntil = 0;
      logger.info(`Downloaded Silero VAD model to ${dest}`, "AudioVad");
      return dest;
    } catch (err) {
      modelDownloadFailedUntil = Date.now() + MODEL_RETRY_COOLDOWN_MS;
      logger.warn(
        `Silero VAD model download error (${err instanceof Error ? err.message : err}); cooling down 15m`,
        "AudioVad",
      );
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {}
      return null;
    } finally {
      modelDownloadPromise = null;
    }
  })();

  return modelDownloadPromise;
}

async function getSileroVadInstance(): Promise<any | null> {
  if (sileroUnavailable) return null;
  if (sileroVadInstance) return sileroVadInstance;
  if (sileroInitPromise) return sileroInitPromise;

  sileroInitPromise = (async () => {
    try {
      const modelPath = await ensureSileroVadModel();
      if (!modelPath) return null;
      const sherpa = await import("sherpa-onnx-node");
      const VadCtor = (sherpa as any).Vad ?? (sherpa as any).default?.Vad;
      if (!VadCtor) {
        sileroUnavailable = true;
        return null;
      }
      const vad = new VadCtor(
        {
          sileroVad: {
            model: modelPath,
            threshold: 0.45,
            minSilenceDuration: 0.25,
            minSpeechDuration: 0.2,
            windowSize: 512,
            maxSpeechDuration: 15.0,
          },
          sampleRate: SAMPLE_RATE,
          numThreads: 1,
          provider: "cpu",
          debug: false,
        },
        60,
      );
      sileroVadInstance = vad;
      return vad;
    } catch (err) {
      sileroUnavailable = true;
      logger.warn(
        `Silero VAD initialization failed (${err instanceof Error ? err.message : err}); using energy fallback`,
        "AudioVad",
      );
      return null;
    } finally {
      sileroInitPromise = null;
    }
  })();

  return sileroInitPromise;
}

/**
 * Runs Silero VAD v5 (via sherpa-onnx-node) on 16kHz PCM, transparently falling
 * back to adaptive bandpass energy VAD if the model or native runtime is absent.
 */
export async function detectSpeechSegments(
  pcm16k: Float32Array,
  windowStartSec: number,
): Promise<{ segments: SpeechInterval[]; engine: "silero-vad" | "energy-vad" }> {
  const vad = await getSileroVadInstance();
  if (!vad) {
    return {
      segments: detectSpeechEnergyFallback(pcm16k, windowStartSec),
      engine: "energy-vad",
    };
  }

  return vadRunSemaphore.run(async () => {
    try {
      const windowSize = 512;
      vad.reset();

      const segments: SpeechInterval[] = [];
      const drainSegments = () => {
        while (!vad.isEmpty()) {
          const seg = vad.front(false);
          vad.pop();
          if (seg && seg.samples && seg.samples.length > 0) {
            segments.push({
              start: windowStartSec + seg.start / SAMPLE_RATE,
              end: windowStartSec + (seg.start + seg.samples.length) / SAMPLE_RATE,
            });
          }
        }
      };

      for (let off = 0; off + windowSize <= pcm16k.length; off += windowSize) {
        vad.acceptWaveform(pcm16k.subarray(off, off + windowSize));
        drainSegments();
      }
      vad.flush();
      drainSegments();
      return { segments, engine: "silero-vad" as const };
    } catch {
      return {
        segments: detectSpeechEnergyFallback(pcm16k, windowStartSec),
        engine: "energy-vad" as const,
      };
    }
  });
}

async function fetchBoundedBytes(
  url: string,
  headers: Record<string, string>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  const res = await smartFetch(url, {
    headers,
    signal: withTimeoutSignal(TIMEOUTS.AUDIO_VAD.SEGMENT_FETCH_MS, signal),
  });
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    return null;
  }
  const cl = Number(res.headers.get("content-length") || 0);
  if (cl > maxBytes) {
    res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) {
    const ab = await res.arrayBuffer();
    return ab.byteLength <= maxBytes ? new Uint8Array(ab) : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * End-to-end Level 2 speech-activity extractor for an HLS video stream:
 * picks the lowest-bandwidth audio stream, samples dialogue-guided clusters,
 * decrypts/unwraps segments, decodes audio with ffmpeg, and extracts Silero VAD speech windows.
 */
export async function extractAudioSpeechClusters(params: {
  videoUrl: string;
  videoBody?: string;
  videoHeaders?: Record<string, string>;
  firstPts?: number;
  unplayableVariantUrls?: Set<string>;
  getVariantBody?: (url: string) => string | undefined;
  guideCues: Array<{ start: number; end: number }>;
  mode: "verify" | "full";
  existingClusters?: SpeechCluster[];
  signal?: AbortSignal;
}): Promise<{
  clusters: SpeechCluster[];
  engine: "silero-vad" | "energy-vad";
  playlistIsAudioOnly: boolean;
  fetchedBytes: number;
} | null> {
  if (ffmpegUnavailable || !params.videoUrl) return null;

  return getAudioJobSemaphore().run(async () => {
    const headers = { ...(params.videoHeaders || {}) };
    let masterBody = params.videoBody;
    if (!masterBody) {
      const raw = await fetchBoundedBytes(
        params.videoUrl,
        headers,
        4 * 1024 * 1024,
        params.signal,
      ).catch(() => null);
      if (!raw) return null;
      masterBody = Buffer.from(raw).toString("utf8");
    }

    const candidate = selectAudioPlaylistCandidate(masterBody, params.videoUrl, {
      getVariantBody: params.getVariantBody,
      unplayableUrls: params.unplayableVariantUrls,
    });
    if (!candidate) return null;

    let mediaBody = candidate.body;
    if (!mediaBody) {
      const raw = await fetchBoundedBytes(
        candidate.url,
        headers,
        8 * 1024 * 1024,
        params.signal,
      ).catch(() => null);
      if (!raw) return null;
      mediaBody = Buffer.from(raw).toString("utf8");
    }

    const segments = parseMediaPlaylistSegments(mediaBody, candidate.url);
    const skipRanges = params.existingClusters?.map((c) => ({
      start: c.windowStart,
      end: c.windowEnd,
    }));
    const chosenClusters = selectAudioSampleClusters(
      segments,
      params.guideCues,
      params.mode,
      { isAudioOnly: candidate.isAudioOnly, skipRanges },
    );
    if (chosenClusters.length === 0) {
      if (params.existingClusters && params.existingClusters.length > 0) {
        return {
          clusters: params.existingClusters,
          engine: "silero-vad" as const,
          playlistIsAudioOnly: candidate.isAudioOnly,
          fetchedBytes: 0,
        };
      }
      return null;
    }

    const keyCache = new Map<string, Promise<Uint8Array | null>>();
    const mapCache = new Map<string, Promise<Uint8Array | null>>();
    let fetchedBytes = 0;

    const getKey = (keyUrl: string): Promise<Uint8Array | null> => {
      let p = keyCache.get(keyUrl);
      if (!p) {
        p = fetchBoundedBytes(keyUrl, headers, 64, params.signal)
          .then((b) => (b && b.length === 16 ? b : null))
          .catch(() => null);
        keyCache.set(keyUrl, p);
      }
      return p;
    };

    const getMap = (mapUrl: string): Promise<Uint8Array | null> => {
      let p = mapCache.get(mapUrl);
      if (!p) {
        p = fetchBoundedBytes(mapUrl, headers, 1024 * 1024, params.signal)
          .then((b) => {
            if (!b) return null;
            fetchedBytes += b.byteLength;
            return unwrapChunkAsync(b);
          })
          .catch(() => null);
        mapCache.set(mapUrl, p);
      }
      return p;
    };

    const segSem = new Semaphore(4);
    const resultClusters: SpeechCluster[] = [];
    let engineUsed: "silero-vad" | "energy-vad" = "silero-vad";

    await Promise.all(
      chosenClusters.map(async (cluster) => {
        const remuxSeg = cluster[0] ? parseRemuxSegmentUrl(cluster[0].url) : null;
        if (remuxSeg) {
          const anchorStart = cluster[0]!.startTime;
          const lastSeg = cluster[cluster.length - 1]!;
          const clusterDur = lastSeg.startTime + lastSeg.duration - anchorStart;
          const pcm = await segSem.run(
            () =>
              decodeRemoteAudioRangeToPcm16k(
                remuxSeg.sourceUrl,
                headers,
                anchorStart,
                clusterDur,
                params.signal,
              ),
            params.signal,
          );
          if (!pcm || pcm.length < SAMPLE_RATE) return;
          fetchedBytes += pcm.byteLength;
          const durSec = pcm.length / SAMPLE_RATE;
          const vadRes = await detectSpeechSegments(pcm, anchorStart);
          engineUsed = vadRes.engine;
          resultClusters.push({
            windowStart: anchorStart,
            windowEnd: anchorStart + durSec,
            segments: vadRes.segments,
          });
          return;
        }

        const segParts = await Promise.all(
          cluster.map((seg) =>
            segSem.run(async () => {
              const raw = await fetchBoundedBytes(
                seg.url,
                headers,
                MAX_SEGMENT_FETCH_BYTES,
                params.signal,
              ).catch(() => null);
              if (!raw) return null;
              fetchedBytes += raw.byteLength;

              let plain: Uint8Array = raw;
              if (seg.key?.method === "AES-128" && seg.key.uri) {
                const key = await getKey(seg.key.uri);
                if (!key) return null;
                const decrypted = decryptAes128Cbc(
                  plain,
                  key,
                  deriveHlsAesIv(seg.sequence, seg.key.iv),
                  false,
                );
                if (!decrypted) return null;
                plain = decrypted;
              }
              return unwrapChunkAsync(plain);
            }, params.signal),
          ),
        );

        const run = selectContiguousClusterRun(cluster, segParts);
        if (!run) return;

        let anchorStart = cluster[run.startIndex]!.startTime;
        if (
          params.firstPts !== undefined &&
          Number.isFinite(params.firstPts) &&
          params.firstPts >= 0
        ) {
          const segPts = extractFirstMpegTsPts(run.parts[0]!);
          if (segPts !== null) {
            const ptsSec =
              ((segPts - params.firstPts + 0x200000000) % 0x200000000) / 90000;
            if (Math.abs(ptsSec - anchorStart) <= 30) {
              anchorStart = ptsSec;
            }
          }
        }

        let initMapBytes: Uint8Array | null = null;
        const firstMapUrl = cluster[run.startIndex]?.mapUrl;
        if (firstMapUrl) {
          initMapBytes = await getMap(firstMapUrl);
        }

        const totalClusterBytes =
          (initMapBytes?.byteLength ?? 0) +
          run.parts.reduce((s, p) => s + p.byteLength, 0);
        const combined = new Uint8Array(totalClusterBytes);
        let pos = 0;
        if (initMapBytes) {
          combined.set(initMapBytes, pos);
          pos += initMapBytes.byteLength;
        }
        for (const part of run.parts) {
          combined.set(part, pos);
          pos += part.byteLength;
        }

        const pcm = await decodeAudioToPcm16k(combined, params.signal);
        if (!pcm || pcm.length < SAMPLE_RATE) return;

        const durSec = pcm.length / SAMPLE_RATE;
        const vadRes = await detectSpeechSegments(pcm, anchorStart);
        engineUsed = vadRes.engine;
        resultClusters.push({
          windowStart: anchorStart,
          windowEnd: anchorStart + durSec,
          segments: vadRes.segments,
        });
      }),
    );

    const mergedClusters = [...(params.existingClusters || []), ...resultClusters];
    if (mergedClusters.length === 0) return null;
    mergedClusters.sort((a, b) => a.windowStart - b.windowStart);
    return {
      clusters: mergedClusters,
      engine: engineUsed,
      playlistIsAudioOnly: candidate.isAudioOnly,
      fetchedBytes,
    };
  }, params.signal);
}
