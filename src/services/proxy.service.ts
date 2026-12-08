import { logger } from "../logger";
import {
  DISGUISED_SEGMENT_REGEX,
  hasDisguisedMediaSegments,
  isFmp4Segment,
  isMpegTsStream,
  unwrapChunkAsync,
} from "../utils/cvUnwrap";
import {
  createReaderPassthroughStream,
  DEFAULT_USER_AGENT,
  fetchWith403Fallback,
  readPeekChunks,
  smartFetch,
  unwrapProxyUrl,
} from "../utils/http";
import { type InFlightEntry, runCoalesced } from "../utils/inFlight";
import { proxyChunkUrl, rewriteM3u8Playlist } from "../utils/m3u8";
import { isSubdlSubtitleUrl } from "../utils/subdl";
import {
  applyVttTimestampMap,
  decodeSubtitleBuffer,
  isWyzieSubtitleUrl,
  sliceVttSegment,
  srtToVtt,
} from "../utils/subtitles";
import { cookieStore } from "./cookieStore.service";
import { scraperService } from "./scraper.service";
import { videoScraperService } from "./videoScraper.service";

// Bounded in-memory caches of CDN hostnames that reject third-party Referer / Origin.
const MAX_STRIP_HOSTS = 500;
export const stripRefererHosts = new Set<string>();
export const stripOriginHosts = new Set<string>();

const MAX_UNWRAP_BYTES = 25 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;
const UNWRAPPED_CACHE_TTL_MS = 15_000;
const UNWRAPPED_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const UNWRAPPED_CACHE_MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const SENSITIVE_LOG_PARAM_RE = /^(?:api[_-]?key|key|tok|token|sig|signature|auth)$/i;

interface UnwrappedCacheEntry {
  bytes: Uint8Array;
  contentType: string;
  cacheControl: string | null;
  expiresAt: number;
}

export class UnwrappedChunkCache {
  private entries = new Map<string, UnwrappedCacheEntry>();
  private totalBytes = 0;
  private cleanupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly maxBytes: number = UNWRAPPED_CACHE_MAX_BYTES,
    private readonly ttlMs: number = UNWRAPPED_CACHE_TTL_MS,
    private readonly maxEntryBytes: number = UNWRAPPED_CACHE_MAX_ENTRY_BYTES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get currentBytes(): number {
    return this.totalBytes;
  }

  private cancelCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private scheduleCleanup(now: number = Date.now()): void {
    if (this.entries.size === 0) {
      this.cancelCleanupTimer();
      return;
    }
    if (this.cleanupTimer) return;

    let earliestExpiresAt = Infinity;
    for (const v of this.entries.values()) {
      if (v.expiresAt < earliestExpiresAt) {
        earliestExpiresAt = v.expiresAt;
      }
    }
    // Wait until the earliest entry actually expires (clamped to ttlMs so custom fake
    // timestamps in unit tests don't collapse into immediate background runs).
    const rawWait = Number.isFinite(earliestExpiresAt) ? earliestExpiresAt - now : this.ttlMs;
    const delayMs = Math.max(25, Math.min(this.ttlMs + 50, Math.max(0, rawWait) + 50));

    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = null;
      this.pruneExpired();
      this.scheduleCleanup();
    }, delayMs);
    if (typeof (this.cleanupTimer as NodeJS.Timeout).unref === "function") {
      (this.cleanupTimer as NodeJS.Timeout).unref();
    }
  }

  pruneExpired(now: number = Date.now()): number {
    let evicted = 0;
    for (const [k, v] of this.entries) {
      if (now > v.expiresAt) {
        this.entries.delete(k);
        this.totalBytes -= v.bytes.byteLength;
        evicted++;
      }
    }
    if (this.totalBytes < 0 || this.entries.size === 0) {
      this.totalBytes = 0;
    }
    if (this.entries.size === 0) {
      this.cancelCleanupTimer();
    }
    return evicted;
  }

  get(key: string, now: number = Date.now()): UnwrappedCacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now > entry.expiresAt) {
      this.entries.delete(key);
      this.totalBytes -= entry.bytes.byteLength;
      if (this.entries.size === 0) {
        this.totalBytes = 0;
        this.cancelCleanupTimer();
      }
      return undefined;
    }
    // Refresh LRU recency
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(
    key: string,
    value: { bytes: Uint8Array; contentType: string; cacheControl: string | null },
    now: number = Date.now(),
  ): void {
    // Detach oversized backing ArrayBuffer (e.g. PNG buffer with trailing padding or RGBA->RGB)
    const bytes =
      value.bytes.buffer.byteLength > value.bytes.byteLength * 1.25
        ? value.bytes.slice()
        : value.bytes;

    if (bytes.byteLength === 0 || bytes.byteLength > this.maxEntryBytes) {
      return;
    }

    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.totalBytes -= existing.bytes.byteLength;
    }

    // Pass 1: evict all expired entries first before sacrificing fresh LRU entries
    this.pruneExpired(now);

    // Pass 2: evict oldest LRU entries until the new entry fits within byte budget
    while (this.totalBytes + bytes.byteLength > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes -= oldest.bytes.byteLength;
      }
    }

    if (this.totalBytes + bytes.byteLength > this.maxBytes) {
      return;
    }

    this.entries.set(key, {
      bytes,
      contentType: value.contentType,
      cacheControl: value.cacheControl,
      expiresAt: now + this.ttlMs,
    });
    this.totalBytes += bytes.byteLength;
    this.scheduleCleanup(now);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
    this.cancelCleanupTimer();
  }

  destroy(): void {
    this.clear();
  }
}

export type CoalescedChunkOutcome =
  | {
      kind: "bytes";
      status: number;
      bytes: Uint8Array;
      contentType: string;
      cacheControl: string | null;
      contentRange?: string | null;
      acceptRanges?: string | null;
    }
  | {
      kind: "error";
      status: number;
      contentType: string | null;
      bodyBytes: Uint8Array;
    }
  | {
      kind: "playlist";
      text: string;
      cacheControl: string | null;
    }
  | {
      kind: "stream";
      status: number;
      headers: Headers;
      stream: ReadableStream<Uint8Array> | null;
      claimed: boolean;
      cleanup?: () => void;
    };

const unwrappedChunkCache = new UnwrappedChunkCache();
const inFlightUnwraps = new Map<string, InFlightEntry<CoalescedChunkOutcome>>();

export function clearUnwrappedChunkCache(): void {
  unwrappedChunkCache.clear();
}

function rememberHost(set: Set<string>, host: string): void {
  if (!host) return;
  if (!set.has(host) && set.size >= MAX_STRIP_HOSTS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(host);
}

/** Masks common API/token query parameters before writing a URL to logs. */
export function sanitizeUrlForLog(rawUrl: string, maxLen: number = 90): string {
  try {
    const parsed = new URL(rawUrl);
    for (const [k] of parsed.searchParams) {
      if (SENSITIVE_LOG_PARAM_RE.test(k)) {
        parsed.searchParams.set(k, "***");
      }
    }
    return parsed.toString().slice(0, maxLen);
  } catch {
    return rawUrl
      .replace(/([?&](?:api[_-]?key|key|tok|token|sig|signature|auth)=)[^&]*/gi, "$1***")
      .slice(0, maxLen);
  }
}

export function resolveMpegtsParam(
  rawMpegts: string | undefined,
  referer: string | undefined,
): number | undefined {
  if (rawMpegts !== undefined && /^\d+$/.test(rawMpegts)) {
    const parsed = Number(rawMpegts);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0x1ffffffff) {
      return parsed;
    }
  }
  return videoScraperService.getFirstPts(referer);
}

function sniffPlayableContentType(
  headBuf: Uint8Array,
  streamDone: boolean,
  isAudioMedia?: boolean,
): string | null {
  if (
    isMpegTsStream(headBuf, 0) ||
    (streamDone &&
      headBuf.length >= 4 &&
      headBuf.length < 188 &&
      headBuf[0] === 0x47)
  ) {
    return "video/mp2t";
  }
  if (isFmp4Segment(headBuf)) {
    return isAudioMedia ? "audio/mp4" : "video/mp4";
  }
  const isEbml =
    headBuf.length >= 4 &&
    headBuf[0] === 0x1a &&
    headBuf[1] === 0x45 &&
    headBuf[2] === 0xdf &&
    headBuf[3] === 0xa3;
  if (isEbml) {
    return "video/webm";
  }
  return null;
}

function isDisguisedOrGenericContentType(ct: string | null): boolean {
  if (!ct) return true;
  return /^(?:image\/|text\/|application\/octet-stream|binary\/octet-stream)/i.test(
    ct.trim(),
  );
}

async function readCappedErrorBody(
  upstream: Response,
  maxBytes: number = MAX_ERROR_BODY_BYTES,
): Promise<Uint8Array> {
  if (!upstream.body) return new Uint8Array(0);
  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const remaining = maxBytes - total;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    combined.set(c, pos);
    pos += c.byteLength;
  }
  return combined;
}

async function readPlaylistCandidate(
  upstream: Response,
  maxBytes: number = MAX_PLAYLIST_BYTES,
): Promise<
  | { kind: "passthrough"; stream: ReadableStream<Uint8Array> | null }
  | { kind: "buffered"; rawBytes: Uint8Array }
> {
  const cl = Number(upstream.headers.get("Content-Length") || 0);
  if (cl > maxBytes || !upstream.body) {
    return cl > maxBytes
      ? { kind: "passthrough", stream: upstream.body }
      : { kind: "buffered", rawBytes: new Uint8Array(0) };
  }

  const reader = upstream.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let drainDone = false;
  while (total <= maxBytes) {
    const { value, done } = await reader.read();
    if (done) {
      drainDone = true;
      break;
    }
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  if (total > maxBytes) {
    return {
      kind: "passthrough",
      stream: createReaderPassthroughStream(chunks, reader, drainDone),
    };
  }
  const combined = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    combined.set(c, pos);
    pos += c.byteLength;
  }
  return { kind: "buffered", rawBytes: combined };
}

async function readUpstreamForUnwrap(
  upstream: Response,
  maxBytes: number,
  signal?: AbortSignal,
  isAudioMedia?: boolean,
): Promise<
  | { kind: "passthrough"; stream: ReadableStream<Uint8Array>; contentType?: string }
  | { kind: "buffered"; rawBytes: Uint8Array }
> {
  if (!upstream.body) {
    return { kind: "buffered", rawBytes: new Uint8Array(await upstream.arrayBuffer()) };
  }

  const reader = upstream.body.getReader();
  let handedOffToPassthrough = false;
  const onAbort = () => {
    if (!handedOffToPassthrough) {
      reader.cancel().catch(() => {});
    }
  };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      throw signal.reason || new DOMException("The operation was aborted", "AbortError");
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const {
      chunks: peekChunks,
      headBuf,
      totalBytes: peekBytes,
      done: streamDone,
    } = await readPeekChunks(reader, 376);

    if (peekBytes === 0) {
      return { kind: "buffered", rawBytes: new Uint8Array(0) };
    }

    const sniffed = sniffPlayableContentType(headBuf, streamDone, isAudioMedia);
    if (sniffed) {
      handedOffToPassthrough = true;
      return {
        kind: "passthrough",
        stream: createReaderPassthroughStream(peekChunks, reader, streamDone),
        contentType: sniffed,
      };
    }

    if (streamDone) {
      return { kind: "buffered", rawBytes: headBuf };
    }

    const chunks: Uint8Array[] = [...peekChunks];
    let totalBytes = peekBytes;
    let drainDone = false;
    while (totalBytes <= maxBytes) {
      const { value, done } = await reader.read();
      if (done) {
        drainDone = true;
        break;
      }
      if (value && value.byteLength > 0) {
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    }

    if (totalBytes > maxBytes) {
      handedOffToPassthrough = true;
      return {
        kind: "passthrough",
        stream: createReaderPassthroughStream(chunks, reader, drainDone),
      };
    }

    const combined = new Uint8Array(totalBytes);
    let pos = 0;
    for (const c of chunks) {
      combined.set(c, pos);
      pos += c.byteLength;
    }
    return { kind: "buffered", rawBytes: combined };
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function resolveDefaultContentType(
  upstreamContentType: string | null,
  chunkUrl: string,
  sniffedContentType?: string,
  isAudioMedia?: boolean,
): string {
  if (/\.(vtt|webvtt)(\?|%|$)/i.test(chunkUrl)) {
    if (upstreamContentType && /text\/vtt/i.test(upstreamContentType)) {
      return upstreamContentType;
    }
    return "text/vtt; charset=utf-8";
  }
  if (/\.srt(\?|%|$)/i.test(chunkUrl)) {
    if (upstreamContentType && /(?:subrip|text\/)/i.test(upstreamContentType)) {
      return upstreamContentType;
    }
    return "application/x-subrip; charset=utf-8";
  }
  if (
    isAudioMedia &&
    upstreamContentType &&
    /^video\/mp4/i.test(upstreamContentType.trim())
  ) {
    return "audio/mp4";
  }
  if (
    sniffedContentType &&
    (isDisguisedOrGenericContentType(upstreamContentType) ||
      (isAudioMedia && sniffedContentType === "audio/mp4"))
  ) {
    return sniffedContentType;
  }
  if (isAudioMedia && isDisguisedOrGenericContentType(upstreamContentType)) {
    if (/\.(m4s|mp4|m4a)(\?|%|$)/i.test(chunkUrl)) {
      return "audio/mp4";
    }
    if (/\.aac(\?|%|$)/i.test(chunkUrl)) {
      return "audio/aac";
    }
  }
  if (upstreamContentType) return upstreamContentType;
  return chunkUrl.includes(".key") || chunkUrl.includes("/key")
    ? "application/octet-stream"
    : "video/mp2t";
}

function detectUnwrappedContentType(
  finalBytes: Uint8Array,
  rawBytes: Uint8Array,
  isAudioMedia?: boolean,
): string | null {
  if (finalBytes === rawBytes) return null;
  if (isMpegTsStream(finalBytes, 0) || finalBytes[0] === 0x47) {
    return "video/mp2t";
  }
  if (isFmp4Segment(finalBytes)) {
    return isAudioMedia ? "audio/mp4" : "video/mp4";
  }
  return null;
}

function buildPassthroughHeaders(
  upstream: Response,
  chunkUrl: string,
  sniffedContentType?: string,
  isAudioMedia?: boolean,
): Headers {
  const resHeaders = new Headers();
  resHeaders.set(
    "Content-Type",
    resolveDefaultContentType(
      upstream.headers.get("Content-Type"),
      chunkUrl,
      sniffedContentType,
      isAudioMedia,
    ),
  );
  const contentRange = upstream.headers.get("Content-Range");
  if (contentRange) resHeaders.set("Content-Range", contentRange);
  const acceptRanges = upstream.headers.get("Accept-Ranges");
  if (acceptRanges) resHeaders.set("Accept-Ranges", acceptRanges);
  const contentLength = upstream.headers.get("Content-Length");
  if (contentLength) resHeaders.set("Content-Length", contentLength);
  const cacheControl = upstream.headers.get("Cache-Control");
  if (cacheControl) resHeaders.set("Cache-Control", cacheControl);
  return resHeaders;
}

function attachStreamAutoCleanup(
  outcome: Extract<CoalescedChunkOutcome, { kind: "stream" }>,
  signal: AbortSignal,
): Extract<CoalescedChunkOutcome, { kind: "stream" }> {
  const cancelUnclaimed = () => {
    if (!outcome.claimed && outcome.stream) {
      const s = outcome.stream;
      outcome.stream = null;
      s.cancel().catch(() => {});
    }
    clearTimeout(timer);
    signal.removeEventListener("abort", cancelUnclaimed);
  };
  // Macrotask ensures awaiting subscribers resume and claim before auto-cleanup fires.
  const timer = setTimeout(cancelUnclaimed, 0);
  signal.addEventListener("abort", cancelUnclaimed, { once: true });
  outcome.cleanup = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancelUnclaimed);
  };
  return outcome;
}

function isM3u8Pathname(rawUrl: string): boolean {
  let pathname = rawUrl.split(/[?#]/)[0] || rawUrl;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {}
  return /\.m3u8$/i.test(pathname);
}

function isExtm3uBuffer(buf: Uint8Array): boolean {
  return (
    buf.length >= 7 &&
    buf[0] === 0x23 &&
    buf[1] === 0x45 &&
    buf[2] === 0x58 &&
    buf[3] === 0x54 &&
    buf[4] === 0x4d &&
    buf[5] === 0x33 &&
    buf[6] === 0x55
  );
}

/**
 * Handles HLS subtitle playlist generation, subtitle VTT calibration/proxying,
 * and upstream chunk fetching/unwrapping/caching for proxy routes.
 */
export class ProxyService {
  buildSubtitlePlaylist(opts: {
    subUrl: string;
    origin: string;
    referer?: string;
    ua?: string;
    duration?: string;
    segmented?: string;
    resolvedMpegts?: number;
    lang?: string;
  }): { playlist: string; totalDuration: number } {
    const { subUrl, origin, referer, ua, segmented, resolvedMpegts, lang } = opts;
    const SUB_SEGMENT_SEC = 60;
    const FALLBACK_SUB_DURATION_SEC = 14400;
    const MAX_SUB_DURATION_SEC = 86400;

    let duration = Number(opts.duration);
    if (!Number.isFinite(duration) || duration <= 0) {
      const videoDur = videoScraperService.getDuration(referer);
      if (videoDur && videoDur > 0) {
        duration = videoDur;
      } else {
        const subDur = videoScraperService.getSubtitleDuration(subUrl);
        if (subDur && subDur > 0) {
          duration = subDur;
        }
      }
    }

    const totalDuration =
      Number.isFinite(duration) && duration > 0
        ? Math.min(duration, MAX_SUB_DURATION_SEC)
        : FALLBACK_SUB_DURATION_SEC;

    const baseParams = new URLSearchParams({ url: subUrl });
    if (referer) baseParams.set("referer", referer);
    if (ua) baseParams.set("ua", ua);
    if (lang && lang !== "und") baseParams.set("lang", lang);
    if (resolvedMpegts !== undefined) {
      baseParams.set("mpegts", String(resolvedMpegts));
    }
    const baseQuery = baseParams.toString().replace(/\./g, "%2E");

    const wantSegmented = segmented === "1" || segmented === "true";
    let targetDuration: number;
    const segmentLines: string[] = [];

    if (wantSegmented) {
      const segments: Array<{ start: number; dur: number; end?: number }> = [];
      let cursor = 0;
      while (cursor < totalDuration) {
        let segDur = Math.min(SUB_SEGMENT_SEC, totalDuration - cursor);
        const remainingAfter = totalDuration - (cursor + segDur);
        if (remainingAfter > 0 && remainingAfter < 1) {
          segDur = totalDuration - cursor;
        }
        const isLast = cursor + segDur >= totalDuration - 1e-6;
        segments.push({
          start: cursor,
          dur: segDur,
          end: isLast ? undefined : cursor + segDur,
        });
        cursor += segDur;
      }

      targetDuration = Math.max(
        1,
        Math.ceil(Math.max(...segments.map((s) => s.dur))),
      );

      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]!;
        const startStr = String(seg.start).replace(/\./g, "%2E");
        const endPart =
          seg.end !== undefined
            ? `&end=${String(seg.end).replace(/\./g, "%2E")}`
            : "";
        const segmentUrl = `${origin}/proxy-sub/seg-${i}.vtt?${baseQuery}&start=${startStr}${endPart}`;
        segmentLines.push(`#EXTINF:${seg.dur.toFixed(3)},`, segmentUrl);
      }
    } else {
      // Default single-segment VOD WebVTT playlist: prevents empty opening 60s
      // segments from causing VLCKit/iSTB to deactivate the WebVTT track.
      targetDuration = Math.max(1, Math.ceil(totalDuration));
      const segmentUrl = `${origin}/proxy-sub/caption.vtt?${baseQuery}`;
      segmentLines.push(`#EXTINF:${totalDuration.toFixed(3)},`, segmentUrl);
    }

    const playlist = [
      "#EXTM3U",
      "#EXT-X-VERSION:6",
      "#EXT-X-PLAYLIST-TYPE:VOD",
      `#EXT-X-TARGETDURATION:${targetDuration}`,
      "#EXT-X-MEDIA-SEQUENCE:0",
      ...segmentLines,
      "#EXT-X-ENDLIST",
    ].join("\n");

    return { playlist, totalDuration };
  }

  async getProxiedSubtitleVtt(opts: {
    subUrl: string;
    referer?: string;
    userAgent: string;
    start?: string;
    end?: string;
    resolvedMpegts?: number;
    signal?: AbortSignal;
    lang?: string;
  }): Promise<{ vttOut: string; cacheMaxAge: number }> {
    const { subUrl, referer, userAgent, start, end, resolvedMpegts, signal, lang } = opts;
    const startSec = start !== undefined ? Number(start) : NaN;
    const endSec = end !== undefined ? Number(end) : undefined;
    const validRange =
      Number.isFinite(startSec) && startSec >= 0
        ? {
            startSec,
            ...(endSec !== undefined && Number.isFinite(endSec) ? { endSec } : {}),
          }
        : undefined;

    const vtt = await videoScraperService.getSubtitle(
      subUrl,
      referer,
      userAgent,
      signal,
      lang,
      validRange,
    );

    let vttOut: string;
    if (validRange) {
      vttOut = sliceVttSegment(vtt, validRange.startSec, validRange.endSec, {
        ensureTimestampMap: true,
        mpegts: resolvedMpegts,
      });
      // Prevent players like VLCKit/iSTB from deactivating WebVTT tracks when opening seg-0 has no dialogue.
      if (validRange.startSec === 0 && !vttOut.includes("-->")) {
        vttOut = `${vttOut.trimEnd()}\n\n00:00:00.100 --> 00:00:01.000\n\u200B\n`;
      }
    } else {
      vttOut = applyVttTimestampMap(vtt, resolvedMpegts);
    }

    const needsShortCacheUntilSynced =
      isWyzieSubtitleUrl(subUrl) ||
      isSubdlSubtitleUrl(subUrl) ||
      videoScraperService.isRescuedExternal(subUrl) ||
      videoScraperService.isCalibrationPending(subUrl, referer);
    const isSegStillPartial =
      videoScraperService.isPartialSubtitle(subUrl) &&
      (validRange
        ? !videoScraperService.isSubtitleSegmentComplete(
            subUrl,
            validRange.startSec,
            validRange.endSec,
          )
        : true);
    const cacheMaxAge = isSegStillPartial
      ? 2
      : videoScraperService.hasSubtitleSync(subUrl, referer) ||
          !needsShortCacheUntilSynced
        ? 21600
        : 120;

    return { vttOut, cacheMaxAge };
  }

  buildChunkRequestHeaders(opts: {
    chunkUrl: string;
    referer?: string;
    origin?: string;
    ua?: string;
    source?: string;
    requestHeaders: Headers;
  }): Headers {
    let chunkHostname = "";
    try {
      chunkHostname = new URL(opts.chunkUrl).hostname.toLowerCase();
    } catch {}

    const headers = new Headers();
    if (opts.referer && (!chunkHostname || !stripRefererHosts.has(chunkHostname))) {
      headers.set("referer", opts.referer);
    }
    if (opts.origin && (!chunkHostname || !stripOriginHosts.has(chunkHostname))) {
      headers.set("origin", opts.origin);
    }
    if (opts.source) {
      const cachedCookie =
        cookieStore.get(opts.source, opts.chunkUrl) ??
        scraperService.getCachedCookie(opts.source, opts.chunkUrl);
      if (cachedCookie) {
        headers.set("cookie", cachedCookie);
      }
    }
    const userAgent =
      opts.ua || opts.requestHeaders.get("user-agent") || DEFAULT_USER_AGENT;
    headers.set("user-agent", userAgent);

    const range = opts.requestHeaders.get("range");
    if (range) {
      headers.set("range", range);
    }
    return headers;
  }

  buildRewrittenPlaylist(opts: {
    text: string;
    chunkUrl: string;
    requestOrigin: string;
    query: {
      referer?: string;
      origin?: string;
      ua?: string;
      source?: string;
      unwrap?: string;
      media?: string;
    };
  }): string {
    const { text, chunkUrl, requestOrigin, query } = opts;
    const isDisguised = hasDisguisedMediaSegments(text);
    const isFmp4 = /#EXT-X-MAP:/i.test(text);
    const isSubPlaylist = query.media === "sub";
    return rewriteM3u8Playlist(text, chunkUrl, {
      proxySegmentUrl: (targetUrl) => {
        const params = new URLSearchParams({ url: targetUrl });
        if (query.referer) params.set("referer", query.referer);
        if (query.origin) params.set("origin", query.origin);
        if (query.ua) params.set("ua", query.ua);
        if (query.source) params.set("source", query.source);
        if (query.media) params.set("media", query.media);
        const isVttTarget = isSubPlaylist || /\.(vtt|webvtt)(\?|%|$)/i.test(targetUrl);
        if (!isVttTarget && (isDisguised || query.unwrap === "1" || query.unwrap === "true")) {
          params.set("unwrap", "1");
        }
        return proxyChunkUrl(requestOrigin, targetUrl, params.toString(), {
          isFmp4,
          isSub: isSubPlaylist,
        });
      },
    });
  }

  private async fetchUpstreamChunk(
    params: {
      chunkUrl: string;
      headers: Headers;
      range: string | null;
      source?: string;
      isKey: boolean;
      unwrapped: ReturnType<typeof unwrapProxyUrl>;
    },
    signal: AbortSignal,
  ): Promise<Response> {
    const { chunkUrl, headers, range, source, isKey, unwrapped } = params;
    let fetchUrl = chunkUrl;
    const fetchHeaders = new Headers(headers);

    if (
      isKey &&
      unwrapped &&
      (chunkUrl.includes("ts-proxy") || chunkUrl.includes("workers.dev"))
    ) {
      fetchUrl = unwrapped.targetUrl;
      if (unwrapped.headers) {
        for (const [k, v] of Object.entries(unwrapped.headers)) {
          fetchHeaders.set(k, v);
        }
      }
    }

    let upstream = await fetchWith403Fallback(fetchUrl, {
      headers: fetchHeaders,
      range,
      signal,
      onStripReferer: (host) => rememberHost(stripRefererHosts, host),
      onStripOrigin: (host) => rememberHost(stripOriginHosts, host),
    });

    if (!upstream.ok && fetchUrl !== unwrapped?.targetUrl && unwrapped) {
      const directHeaders = new Headers(headers);
      if (unwrapped.headers) {
        for (const [k, v] of Object.entries(unwrapped.headers)) {
          directHeaders.set(k, v);
        }
      }
      const retryDirect = await smartFetch(unwrapped.targetUrl, {
        signal,
        headers: directHeaders,
        range,
      });
      if (retryDirect.ok) {
        upstream.body?.cancel().catch(() => {});
        upstream = retryDirect;
        logger.info(
          `Recovered via direct unwrap fetch (HTTP 200) for: ${unwrapped.targetUrl.slice(0, 100)}`,
          "ProxyChunk",
        );
      } else {
        retryDirect.body?.cancel().catch(() => {});
      }
    }

    if (!upstream.ok) {
      logger.warn(
        `Proxy-chunk upstream returned HTTP ${upstream.status} for ${chunkUrl}`,
        "ProxyChunk",
      );
      if (
        source &&
        (upstream.status === 401 ||
          upstream.status === 403 ||
          upstream.status === 404)
      ) {
        const invalidated = scraperService.invalidateCache(
          source,
          Date.now() - 15_000,
        );
        if (invalidated) {
          logger.warn(
            `Chunk authentication failed (HTTP ${upstream.status}). Invalidating stale cache for source: ${source}`,
            "ProxyChunk",
          );
        }
      }
    }

    return upstream;
  }

  private async processUpstreamChunk(
    upstream: Response,
    opts: {
      chunkUrl: string;
      isKey: boolean;
      isKeyOrPlaylist: boolean;
      isKnownMediaExt: boolean;
      wantExplicitUnwrap: boolean;
      isAudioMedia?: boolean;
      isSubMedia?: boolean;
      resolvedMpegts?: number;
      cacheKey?: string;
      signal: AbortSignal;
      autoCleanupUnclaimed?: boolean;
    },
  ): Promise<CoalescedChunkOutcome> {
    const {
      chunkUrl,
      isKey,
      isKeyOrPlaylist,
      isKnownMediaExt,
      wantExplicitUnwrap,
      isAudioMedia,
      isSubMedia,
      resolvedMpegts,
      cacheKey,
      signal,
      autoCleanupUnclaimed,
    } = opts;

    const makeStreamOutcome = (
      stream: ReadableStream<Uint8Array> | null,
      sniffedContentType?: string,
    ): CoalescedChunkOutcome => {
      const out: Extract<CoalescedChunkOutcome, { kind: "stream" }> = {
        kind: "stream",
        status: upstream.status,
        headers: buildPassthroughHeaders(
          upstream,
          chunkUrl,
          sniffedContentType,
          isAudioMedia,
        ),
        stream,
        claimed: false,
      };
      return autoCleanupUnclaimed ? attachStreamAutoCleanup(out, signal) : out;
    };

    if (!upstream.ok) {
      return {
        kind: "error",
        status: upstream.status,
        contentType: upstream.headers.get("Content-Type"),
        bodyBytes: await readCappedErrorBody(upstream),
      };
    }

    const upstreamCt = (upstream.headers.get("Content-Type") || "").toLowerCase();
    const isPlaylistCandidate =
      isM3u8Pathname(chunkUrl) ||
      upstreamCt.includes("mpegurl") ||
      upstreamCt.includes("application/x-mpegurl");

    let prebufferedBytes: Uint8Array | null = null;
    if (isPlaylistCandidate) {
      const playlistRes = await readPlaylistCandidate(upstream);
      if (playlistRes.kind === "passthrough") {
        return makeStreamOutcome(playlistRes.stream);
      }
      if (isExtm3uBuffer(playlistRes.rawBytes)) {
        return {
          kind: "playlist",
          text: new TextDecoder().decode(playlistRes.rawBytes),
          cacheControl: upstream.headers.get("Cache-Control"),
        };
      }
      prebufferedBytes = playlistRes.rawBytes;
    }

    if (isSubMedia) {
      let subBytes = prebufferedBytes;
      if (subBytes === null) {
        const subRes = await readPlaylistCandidate(upstream);
        if (subRes.kind === "passthrough") {
          return makeStreamOutcome(subRes.stream);
        }
        subBytes = subRes.rawBytes;
      }
      let subText = decodeSubtitleBuffer(subBytes).trimStart();
      if (/^<(?:!doctype|html)\b/i.test(subText)) {
        return {
          kind: "error",
          status: 502,
          contentType: "application/json",
          bodyBytes: new TextEncoder().encode(
            JSON.stringify({
              error: "Upstream returned HTML instead of subtitle segment",
            }),
          ),
        };
      }
      if (!/^WEBVTT/i.test(subText)) {
        subText = srtToVtt(subText);
      } else if (!subText.startsWith("WEBVTT")) {
        subText = `WEBVTT${subText.slice(6)}`;
      }
      const sepMatch = /\r?\n[ \t]*\r?\n/.exec(subText);
      const headerBlock = sepMatch ? subText.slice(0, sepMatch.index) : subText;
      const hasExistingMap = /^X-TIMESTAMP-MAP[:=]/im.test(headerBlock);
      const normalizedVtt = applyVttTimestampMap(
        subText,
        hasExistingMap ? undefined : resolvedMpegts,
      );
      return {
        kind: "bytes",
        status: upstream.status,
        bytes: new TextEncoder().encode(normalizedVtt),
        contentType: "text/vtt; charset=utf-8",
        cacheControl: upstream.headers.get("Cache-Control"),
      };
    }

    const isSubtitleChunk =
      /\.(vtt|webvtt|srt)(\?|%|$)/i.test(chunkUrl) || upstreamCt.includes("text/vtt");
    const upstreamLen = Number(upstream.headers.get("Content-Length") || 0);
    const isKnownMediaMime =
      upstreamCt.startsWith("video/") || upstreamCt.startsWith("audio/");
    const isStandardMedia = isKnownMediaExt || isKnownMediaMime;

    const shouldInspectForUnwrap =
      !isKey &&
      (!isKeyOrPlaylist || wantExplicitUnwrap) &&
      !isSubtitleChunk &&
      upstreamLen <= MAX_UNWRAP_BYTES &&
      (wantExplicitUnwrap || !isStandardMedia);

    if (!shouldInspectForUnwrap) {
      if (prebufferedBytes !== null) {
        return {
          kind: "bytes",
          status: upstream.status,
          bytes: prebufferedBytes,
          contentType: resolveDefaultContentType(
            upstream.headers.get("Content-Type"),
            chunkUrl,
            sniffPlayableContentType(prebufferedBytes, true, isAudioMedia) ??
              undefined,
            isAudioMedia,
          ),
          cacheControl: upstream.headers.get("Cache-Control"),
        };
      }
      return makeStreamOutcome(upstream.body);
    }

    let rawBytes: Uint8Array;
    if (prebufferedBytes !== null) {
      rawBytes = prebufferedBytes;
    } else {
      const peeked = await readUpstreamForUnwrap(
        upstream,
        MAX_UNWRAP_BYTES,
        signal,
        isAudioMedia,
      );
      if (peeked.kind === "passthrough") {
        return makeStreamOutcome(peeked.stream, peeked.contentType);
      }
      rawBytes = peeked.rawBytes;
    }

    const finalBytes = await unwrapChunkAsync(rawBytes);
    const unwrappedCt = detectUnwrappedContentType(
      finalBytes,
      rawBytes,
      isAudioMedia,
    );
    if (unwrappedCt) {
      if (cacheKey) {
        unwrappedChunkCache.set(cacheKey, {
          bytes: finalBytes,
          contentType: unwrappedCt,
          cacheControl: upstream.headers.get("Cache-Control"),
        });
      }
      return {
        kind: "bytes",
        status: 200,
        bytes: finalBytes,
        contentType: unwrappedCt,
        cacheControl: upstream.headers.get("Cache-Control"),
      };
    }

    if (
      rawBytes.byteLength > 0 &&
      (wantExplicitUnwrap ||
        DISGUISED_SEGMENT_REGEX.test(chunkUrl) ||
        upstreamCt.startsWith("image/"))
    ) {
      const headHex = Buffer.from(rawBytes.subarray(0, 16)).toString("hex");
      logger.warn(
        `Failed to unwrap disguised chunk (ct=${upstreamCt || "unknown"}, len=${rawBytes.byteLength}, head=${headHex}) for ${chunkUrl}`,
        "ProxyChunk",
      );
    }

    return {
      kind: "bytes",
      status: upstream.status,
      bytes: rawBytes,
      contentType: resolveDefaultContentType(
        upstream.headers.get("Content-Type"),
        chunkUrl,
        sniffPlayableContentType(rawBytes, true, isAudioMedia) ?? undefined,
        isAudioMedia,
      ),
      cacheControl: upstream.headers.get("Cache-Control"),
      contentRange: upstream.headers.get("Content-Range"),
      acceptRanges: upstream.headers.get("Accept-Ranges"),
    };
  }

  async resolveChunkOutcome(opts: {
    chunkUrl: string;
    headers: Headers;
    range: string | null;
    source?: string;
    unwrap?: string;
    media?: string;
    referer?: string;
    signal: AbortSignal;
  }): Promise<{
    outcome: CoalescedChunkOutcome;
    fromCache: boolean;
  }> {
    const { chunkUrl, headers, range, source, unwrap, media, referer, signal } = opts;
    const isAudioMedia = media === "audio";
    const isSubMedia = media === "sub";
    const resolvedMpegts = isSubMedia
      ? videoScraperService.getFirstPts(source || referer)
      : undefined;
    const isKey =
      chunkUrl.includes(".key") ||
      chunkUrl.includes("/key") ||
      chunkUrl.includes("encryption.key");
    const isKeyOrPlaylist = isKey || isM3u8Pathname(chunkUrl);
    const isSubtitleChunk =
      isSubMedia || /\.(vtt|webvtt|srt)(\?|%|$)/i.test(chunkUrl);
    const wantExplicitUnwrap = unwrap === "1" || unwrap === "true";
    const unwrapped = unwrapProxyUrl(chunkUrl);
    const isKnownMediaExt = /\.(ts|m4s|mp4|webm|mkv)($|\?)/i.test(chunkUrl);

    const canCoalesce =
      !range &&
      !isKeyOrPlaylist &&
      !isSubtitleChunk &&
      (wantExplicitUnwrap || DISGUISED_SEGMENT_REGEX.test(chunkUrl));

    if (canCoalesce) {
      const cacheKey = `${chunkUrl}|r=${headers.get("referer") || ""}|o=${headers.get("origin") || ""}|c=${headers.get("cookie") || ""}|u=${wantExplicitUnwrap ? "1" : "0"}|m=${media || ""}`;
      const cached = unwrappedChunkCache.get(cacheKey);
      if (cached) {
        return {
          fromCache: true,
          outcome: {
            kind: "bytes",
            status: 200,
            bytes: cached.bytes,
            contentType: cached.contentType,
            cacheControl: cached.cacheControl,
          },
        };
      }

      const outcome = await runCoalesced<CoalescedChunkOutcome>(
        inFlightUnwraps,
        cacheKey,
        async (sharedSignal) => {
          const upstream = await this.fetchUpstreamChunk(
            { chunkUrl, headers, range, source, isKey, unwrapped },
            sharedSignal,
          );
          return this.processUpstreamChunk(upstream, {
            chunkUrl,
            isKey,
            isKeyOrPlaylist,
            isKnownMediaExt,
            wantExplicitUnwrap,
            isAudioMedia,
            isSubMedia,
            resolvedMpegts,
            cacheKey,
            signal: sharedSignal,
            autoCleanupUnclaimed: true,
          });
        },
        signal,
      );

      // If another caller already claimed a pass-through stream, fall through to a direct fetch
      if (!(outcome.kind === "stream" && outcome.claimed)) {
        return { outcome, fromCache: false };
      }
    }

    const upstream = await this.fetchUpstreamChunk(
      { chunkUrl, headers, range, source, isKey, unwrapped },
      signal,
    );
    const outcome = await this.processUpstreamChunk(upstream, {
      chunkUrl,
      isKey,
      isKeyOrPlaylist,
      isKnownMediaExt,
      wantExplicitUnwrap,
      isAudioMedia,
      isSubMedia,
      resolvedMpegts,
      signal,
    });
    return { outcome, fromCache: false };
  }
}

export const proxyService = new ProxyService();
