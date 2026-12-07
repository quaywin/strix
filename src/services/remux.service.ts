import { CONFIG, TIMEOUTS } from "../config";
import { logger } from "../logger";
import { DEFAULT_USER_AGENT } from "../utils/http";
import { runCoalesced, type InFlightEntry } from "../utils/inFlight";
import type { RemuxProxyMeta } from "../utils/mediaRemux";
import { Semaphore } from "../utils/semaphore";
import { cookieStore } from "./cookieStore.service";
import {
  stripOriginHosts,
  stripRefererHosts,
  UnwrappedChunkCache,
} from "./proxy.service";

const MAX_REMUX_SEGMENT_BYTES = 32 * 1024 * 1024;
const REMUX_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const REMUX_CACHE_MAX_ENTRY_BYTES = 24 * 1024 * 1024;

function sanitizeHeaderValue(val: string): string {
  return val.replace(/[\r\n]+/g, " ").trim();
}

function buildFfmpegHeaderBlock(meta: RemuxProxyMeta): string {
  let host = "";
  try {
    host = new URL(meta.u).hostname.toLowerCase();
  } catch {}

  const lines: string[] = [];
  const ua = sanitizeHeaderValue(meta.ua || DEFAULT_USER_AGENT);
  lines.push(`User-Agent: ${ua}`);

  if (meta.r && (!host || !stripRefererHosts.has(host))) {
    lines.push(`Referer: ${sanitizeHeaderValue(meta.r)}`);
  }
  if (meta.o && (!host || !stripOriginHosts.has(host))) {
    lines.push(`Origin: ${sanitizeHeaderValue(meta.o)}`);
  }
  if (meta.s) {
    const cookie = cookieStore.get(meta.s, meta.u);
    if (cookie) {
      lines.push(`Cookie: ${sanitizeHeaderValue(cookie)}`);
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * On-demand ffmpeg segment remuxer for MP4 and MKV VOD streams.
 * Produces short-lived MPEG-TS segments via HTTP Range seeking without
 * buffering whole files to disk or transcoding video frames.
 */
export class RemuxService {
  private segmentCache = new UnwrappedChunkCache(
    REMUX_CACHE_MAX_BYTES,
    TIMEOUTS.REMUX.CACHE_TTL_MS,
    REMUX_CACHE_MAX_ENTRY_BYTES,
  );
  private inFlightRemuxes = new Map<string, InFlightEntry<Uint8Array>>();
  private semaphore: Semaphore | null = null;
  private semaphoreLimit = 0;

  private getSemaphore(): Semaphore {
    const limit = CONFIG.REMUX_MAX_CONCURRENT;
    if (!this.semaphore || this.semaphoreLimit !== limit) {
      this.semaphore = new Semaphore(limit);
      this.semaphoreLimit = limit;
    }
    return this.semaphore;
  }

  clearCache(): void {
    this.segmentCache.clear();
  }

  private buildCacheKey(
    meta: RemuxProxyMeta,
    index: number,
    startSec: number,
    endSec: number,
  ): string {
    return `${meta.u}|i=${index}|s=${startSec.toFixed(4)}|e=${endSec.toFixed(4)}|ca=${meta.ca ? 1 : 0}`;
  }

  getCachedSegment(opts: {
    meta: RemuxProxyMeta;
    index: number;
    startSec: number;
    endSec: number;
  }): Uint8Array | undefined {
    const cacheKey = this.buildCacheKey(opts.meta, opts.index, opts.startSec, opts.endSec);
    return this.segmentCache.get(cacheKey)?.bytes;
  }

  async getRemuxedSegment(opts: {
    meta: RemuxProxyMeta;
    index: number;
    startSec: number;
    endSec: number;
    signal?: AbortSignal;
  }): Promise<Uint8Array> {
    const { meta, index, startSec, endSec, signal } = opts;
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted", "AbortError");
    }

    const cacheKey = this.buildCacheKey(meta, index, startSec, endSec);
    const cached = this.segmentCache.get(cacheKey);
    if (cached) {
      return cached.bytes;
    }

    return runCoalesced(
      this.inFlightRemuxes,
      cacheKey,
      (sharedSignal) =>
        this.getSemaphore().run(
          () => this.runFfmpegRemuxSegment(meta, startSec, endSec, cacheKey, sharedSignal),
          sharedSignal,
        ),
      signal,
    );
  }

  private async runFfmpegRemuxSegment(
    meta: RemuxProxyMeta,
    startSec: number,
    endSec: number,
    cacheKey: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted", "AbortError");
    }

    // Nudge non-zero input seek by +50ms (~1 frame at 24fps) so container edit-list /
    // audio pre-skip offsets (notably MKV Opus/AC3) never land on the earlier GOP.
    const seekNudge = Math.min(0.05, Math.max(0.005, (endSec - startSec) * 0.25));
    const seekSec = startSec <= 0.001 ? 0 : startSec + seekNudge;
    const effectiveEndSec = Math.max(seekSec + 0.05, endSec);
    const isHttp = /^https?:\/\//i.test(meta.u);
    const args: string[] = [
      CONFIG.FFMPEG_PATH,
      "-hide_banner",
      "-loglevel",
      "error",
    ];
    if (isHttp) {
      args.push("-headers", buildFfmpegHeaderBlock(meta));
    }
    if (seekSec > 0) {
      args.push("-ss", seekSec.toFixed(6));
    }
    args.push(
      "-i",
      meta.u,
      "-to",
      effectiveEndSec.toFixed(6),
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c:v",
      "copy",
      "-bsf:v",
      meta.vc === "hevc" ? "hevc_mp4toannexb" : "h264_mp4toannexb",
    );
    if (meta.ca) {
      args.push("-c:a", "copy");
    } else {
      args.push("-c:a", "aac", "-b:a", "160k", "-ac", "2");
    }
    // Preserve original container PTS across segments (-copyts + -mpegts_copyts 1)
    // so HLS players can seek cleanly across segment boundaries without PTS resets.
    args.push(
      "-copyts",
      "-mpegts_copyts",
      "1",
      "-muxdelay",
      "0",
      "-f",
      "mpegts",
      "pipe:1",
    );

    const proc = Bun.spawn(args, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    let sizeExceeded = false;
    const killProc = () => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    };

    const onAbort = () => killProc();
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const timeoutId = setTimeout(() => {
      timedOut = true;
      killProc();
    }, TIMEOUTS.REMUX.SEGMENT_MS);

    try {
      const stdoutChunks: Uint8Array[] = [];
      let totalBytes = 0;

      const readStdout = async () => {
        const reader = proc.stdout.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              totalBytes += value.byteLength;
              if (totalBytes > MAX_REMUX_SEGMENT_BYTES) {
                sizeExceeded = true;
                await reader.cancel().catch(() => {});
                killProc();
                break;
              }
              stdoutChunks.push(value);
            }
          }
        } finally {
          reader.releaseLock();
        }
      };

      const readStderr = async () => {
        try {
          return await new Response(proc.stderr).text();
        } catch {
          return "";
        }
      };

      const [, stderrText, exitCode] = await Promise.all([
        readStdout(),
        readStderr(),
        proc.exited,
      ]);

      if (signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      if (timedOut) {
        throw new Error(`ffmpeg remux timed out after ${TIMEOUTS.REMUX.SEGMENT_MS}ms`);
      }
      if (sizeExceeded) {
        throw new Error(`Remuxed segment exceeded ${Math.round(MAX_REMUX_SEGMENT_BYTES / 1024 / 1024)}MB cap`);
      }
      if (exitCode !== 0 || totalBytes === 0) {
        const detail = stderrText.trim().slice(0, 200);
        throw new Error(
          `ffmpeg remux failed (code=${exitCode}${detail ? `: ${detail}` : ""})`,
        );
      }

      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const c of stdoutChunks) {
        combined.set(c, offset);
        offset += c.byteLength;
      }
      // Drop references to individual pipe chunks immediately so GC can reclaim them.
      stdoutChunks.length = 0;

      this.segmentCache.set(cacheKey, {
        bytes: combined,
        contentType: "video/mp2t",
        cacheControl: null,
      });
      return combined;
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        logger.warn(
          `Remux segment error [${startSec.toFixed(2)}s-${endSec.toFixed(2)}s] for ${meta.u.slice(0, 100)}: ${err instanceof Error ? err.message : err}`,
          "RemuxService",
        );
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      killProc();
    }
  }
}

export const remuxService = new RemuxService();
