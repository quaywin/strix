import { CONFIG } from "../config";
import { logger } from "../logger";
import { scraperService } from "../services/scraper.service";
import { videoScraperService } from "../services/videoScraper.service";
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
  getRequestOrigin,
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
import { rejectInvalidUrl } from "./helpers";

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

interface UnwrappedCacheEntry {
  bytes: Uint8Array;
  contentType: string;
  cacheControl: string | null;
  expiresAt: number;
}

export class UnwrappedChunkCache {
  private entries = new Map<string, UnwrappedCacheEntry>();
  private totalBytes = 0;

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

  get(key: string, now: number = Date.now()): UnwrappedCacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now > entry.expiresAt) {
      this.entries.delete(key);
      this.totalBytes -= entry.bytes.byteLength;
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
    for (const [k, v] of this.entries) {
      if (now > v.expiresAt) {
        this.entries.delete(k);
        this.totalBytes -= v.bytes.byteLength;
      }
    }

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
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

type CoalescedChunkOutcome =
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

const SENSITIVE_LOG_PARAM_RE = /^(?:api[_-]?key|key|tok|token|sig|signature|auth)$/i;

/** Masks common API/token query parameters before writing a URL to logs. */
function sanitizeUrlForLog(rawUrl: string, maxLen: number = 90): string {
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

export const proxySubHandler = async (
  query: {
    url?: string;
    referer?: string;
    ua?: string;
    duration?: string;
    playlist?: string;
    segmented?: string;
    mpegts?: string;
    start?: string;
    end?: string;
  },
  request: Request,
): Promise<Response> => {
  const startedAt = Date.now();
  const reqUa = (request.headers.get("user-agent") || "").slice(0, 60);
  const reqRange = request.headers.get("range") || "";
  const subUrl = query.url;
  if (!subUrl) {
    logger.warn(`ProxySub 400 missing url (ua=${reqUa})`, "ProxySub");
    return new Response(JSON.stringify({ error: "Missing 'url' parameter" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const safeSubUrl = sanitizeUrlForLog(subUrl);
  const invalidSubRes = rejectInvalidUrl(subUrl);
  if (invalidSubRes) {
    logger.warn(`ProxySub 400 invalid url (ua=${reqUa}) for: ${safeSubUrl}`, "ProxySub");
    return invalidSubRes;
  }

  const referer = query.referer;
  const userAgent =
    query.ua || request.headers.get("user-agent") || DEFAULT_USER_AGENT;
  const pathname = new URL(request.url).pathname;
  const wantPlaylist =
    query.playlist === "1" || pathname.endsWith("subs.m3u8");

  let resolvedMpegts: number | undefined;
  if (query.mpegts !== undefined && /^\d+$/.test(query.mpegts)) {
    const parsedMpegts = Number(query.mpegts);
    if (
      Number.isSafeInteger(parsedMpegts) &&
      parsedMpegts >= 0 &&
      parsedMpegts <= 0x1ffffffff
    ) {
      resolvedMpegts = parsedMpegts;
    }
  }
  if (resolvedMpegts === undefined) {
    resolvedMpegts = videoScraperService.getFirstPts(referer);
  }

  try {
    if (wantPlaylist) {
      const SUB_SEGMENT_SEC = 60;
      const FALLBACK_SUB_DURATION_SEC = 14400;
      const MAX_SUB_DURATION_SEC = 86400;

      const origin = getRequestOrigin(request);
      let duration = Number(query.duration);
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
      if (query.ua) baseParams.set("ua", query.ua);
      if (resolvedMpegts !== undefined) {
        baseParams.set("mpegts", String(resolvedMpegts));
      }
      const baseQuery = baseParams.toString().replace(/\./g, "%2E");

      const wantSegmented = query.segmented === "1" || query.segmented === "true";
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
        // segments (e.g. silent pre-dialogue intros) from causing VLCKit/iSTB
        // to deactivate the WebVTT track or churn the demuxer every minute.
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
      logger.info(
        `ProxySub playlist 200 (${playlist.length}B, dur=${totalDuration}s, mpegts=${resolvedMpegts ?? 0}, ${Date.now() - startedAt}ms, ua=${reqUa}) for: ${safeSubUrl}`,
        "ProxySub",
      );
      return new Response(playlist, {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.apple.mpegurl",
          "Cache-Control": "public, max-age=21600",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        },
      });
    }

    const vtt = await videoScraperService.getSubtitle(
      subUrl,
      referer,
      userAgent,
      request.signal,
    );

    let vttOut: string;
    if (query.start !== undefined) {
      const startSec = Number(query.start);
      const endSec = query.end !== undefined ? Number(query.end) : undefined;
      if (Number.isFinite(startSec) && startSec >= 0) {
        vttOut = sliceVttSegment(
          vtt,
          startSec,
          endSec !== undefined && Number.isFinite(endSec) ? endSec : undefined,
          { ensureTimestampMap: true, mpegts: resolvedMpegts },
        );
      } else {
        vttOut = applyVttTimestampMap(vtt, resolvedMpegts);
      }
    } else {
      vttOut = applyVttTimestampMap(vtt, resolvedMpegts);
    }

    const needsShortCacheUntilSynced =
      isWyzieSubtitleUrl(subUrl) ||
      isSubdlSubtitleUrl(subUrl) ||
      videoScraperService.isCalibrationPending(subUrl, referer);
    const cacheMaxAge =
      videoScraperService.hasSubtitleSync(subUrl, referer) ||
      !needsShortCacheUntilSynced
        ? 21600
        : 120;

    logger.info(
      `ProxySub vtt 200 (${vttOut.length}B, mpegts=${resolvedMpegts ?? 0}, range=${reqRange || "none"}, ${Date.now() - startedAt}ms, ua=${reqUa}) for: ${safeSubUrl}`,
      "ProxySub",
    );
    return new Response(vttOut, {
      status: 200,
      headers: {
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": `public, max-age=${cacheMaxAge}`,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      },
    });
  } catch (e: any) {
    if (request.signal?.aborted || e.name === "AbortError") {
      logger.warn(
        `ProxySub 499 (${Date.now() - startedAt}ms, ua=${reqUa}, err=aborted) for: ${safeSubUrl}`,
        "ProxySub",
      );
      return new Response(null, { status: 499 });
    }
    logger.warn(
      `ProxySub 502 (${Date.now() - startedAt}ms, ua=${reqUa}, err=${e?.message || "unknown"}) for: ${safeSubUrl}`,
      "ProxySub",
    );
    return new Response(
      JSON.stringify({ error: e.message || "Failed to load subtitle" }),
      {
        status: 502,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
};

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

/**
 * Reads an error response body up to `maxBytes` so large upstream error pages cannot spike RAM.
 */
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

/**
 * Reads a playlist candidate up to `maxBytes`; switches to passthrough if oversized
 * so mislabeled large binary files never allocate unbounded buffers.
 */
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

/**
 * Peeks 376 bytes from upstream; streams zero-buffer if the payload is already
 * playable (TS/fMP4/WebM) or exceeds `maxBytes`, otherwise buffers for unwrapping.
 */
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

function buildRewrittenPlaylistResponse(
  text: string,
  chunkUrl: string,
  cacheControl: string | null,
  query: {
    referer?: string;
    origin?: string;
    ua?: string;
    source?: string;
    unwrap?: string;
    media?: string;
  },
  request: Request,
): Response {
  const isDisguised = hasDisguisedMediaSegments(text);
  const isFmp4 = /#EXT-X-MAP:/i.test(text);
  const isSubPlaylist = query.media === "sub";
  const requestOrigin = getRequestOrigin(request);
  const rewritten = rewriteM3u8Playlist(text, chunkUrl, {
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

  const resHeaders = new Headers();
  resHeaders.set("Content-Type", "application/vnd.apple.mpegurl");
  if (cacheControl) resHeaders.set("Cache-Control", cacheControl);
  return new Response(rewritten, {
    status: 200,
    headers: resHeaders,
  });
}

async function fetchUpstreamChunk(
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

  let upstream = await smartFetch(fetchUrl, {
    signal,
    headers: fetchHeaders,
    range,
  });

  if (upstream.status === 403 && fetchHeaders.has("referer")) {
    const fallbackHeaders = new Headers(fetchHeaders);
    fallbackHeaders.delete("referer");
    const retryUpstream = await smartFetch(fetchUrl, {
      signal,
      headers: fallbackHeaders,
      range,
    });
    if (retryUpstream.ok) {
      upstream.body?.cancel().catch(() => {});
      upstream = retryUpstream;
      rememberHost(stripRefererHosts, new URL(fetchUrl).hostname.toLowerCase());
    } else {
      retryUpstream.body?.cancel().catch(() => {});
    }
  }

  if (upstream.status === 403 && fetchHeaders.has("origin")) {
    const fallbackHeaders = new Headers(fetchHeaders);
    fallbackHeaders.delete("origin");
    fallbackHeaders.delete("referer");
    const retryUpstream = await smartFetch(fetchUrl, {
      signal,
      headers: fallbackHeaders,
      range,
    });
    if (retryUpstream.ok) {
      upstream.body?.cancel().catch(() => {});
      upstream = retryUpstream;
      const host = new URL(fetchUrl).hostname.toLowerCase();
      rememberHost(stripOriginHosts, host);
      if (fetchHeaders.has("referer")) {
        rememberHost(stripRefererHosts, host);
      }
    } else {
      retryUpstream.body?.cancel().catch(() => {});
    }
  }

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

async function processUpstreamChunk(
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

function outcomeToResponse(
  outcome: CoalescedChunkOutcome,
  ctx: {
    chunkUrl: string;
    query: {
      referer?: string;
      origin?: string;
      ua?: string;
      source?: string;
      unwrap?: string;
      media?: string;
    };
    request: Request;
  },
): Response | null {
  if (outcome.kind === "bytes") {
    const resHeaders = new Headers();
    resHeaders.set("Content-Type", outcome.contentType);
    resHeaders.set("Content-Length", outcome.bytes.byteLength.toString());
    if (outcome.contentRange) resHeaders.set("Content-Range", outcome.contentRange);
    if (outcome.acceptRanges) resHeaders.set("Accept-Ranges", outcome.acceptRanges);
    if (outcome.cacheControl) resHeaders.set("Cache-Control", outcome.cacheControl);
    return new Response(outcome.bytes as BodyInit, {
      status: outcome.status,
      headers: resHeaders,
    });
  }

  if (outcome.kind === "error") {
    const resHeaders = new Headers();
    if (outcome.contentType) resHeaders.set("Content-Type", outcome.contentType);
    resHeaders.set("Content-Length", outcome.bodyBytes.byteLength.toString());
    return new Response(outcome.bodyBytes as BodyInit, {
      status: outcome.status,
      headers: resHeaders,
    });
  }

  if (outcome.kind === "playlist") {
    return buildRewrittenPlaylistResponse(
      outcome.text,
      ctx.chunkUrl,
      outcome.cacheControl,
      ctx.query,
      ctx.request,
    );
  }

  if (outcome.claimed) {
    return null;
  }
  outcome.claimed = true;
  outcome.cleanup?.();
  return new Response(outcome.stream, {
    status: outcome.status,
    headers: outcome.headers,
  });
}

export const proxyChunkHandler = async (
  query: {
    url?: string;
    referer?: string;
    origin?: string;
    ua?: string;
    source?: string;
    unwrap?: string;
    media?: string;
  },
  request: Request,
): Promise<Response> => {
  const chunkUrl = query.url;
  if (!chunkUrl) {
    return new Response(JSON.stringify({ error: "Missing 'url' parameter" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const invalidChunkRes = rejectInvalidUrl(chunkUrl);
  if (invalidChunkRes) return invalidChunkRes;

  let chunkHostname = "";
  try {
    chunkHostname = new URL(chunkUrl).hostname.toLowerCase();
  } catch (_) {}

  const headers = new Headers();
  if (query.referer && (!chunkHostname || !stripRefererHosts.has(chunkHostname))) {
    headers.set("referer", query.referer);
  }
  if (query.origin && (!chunkHostname || !stripOriginHosts.has(chunkHostname))) {
    headers.set("origin", query.origin);
  }
  if (query.source) {
    const cachedCookie = scraperService.getCachedCookie(query.source, chunkUrl);
    if (cachedCookie) {
      headers.set("cookie", cachedCookie);
    }
  }
  const userAgent =
    query.ua || request.headers.get("user-agent") || DEFAULT_USER_AGENT;
  headers.set("user-agent", userAgent);

  const range = request.headers.get("range");
  if (range) {
    headers.set("range", range);
  }

  const chunkTimeout = AbortSignal.timeout(CONFIG.PROXY_UPSTREAM_TIMEOUT_MS);
  const chunkSignal = request.signal
    ? AbortSignal.any([request.signal, chunkTimeout])
    : chunkTimeout;

  try {
    const isAudioMedia = query.media === "audio";
    const isSubMedia = query.media === "sub";
    const resolvedMpegts = isSubMedia
      ? videoScraperService.getFirstPts(query.source || query.referer)
      : undefined;
    const isKey =
      chunkUrl.includes(".key") ||
      chunkUrl.includes("/key") ||
      chunkUrl.includes("encryption.key");
    const isKeyOrPlaylist = isKey || isM3u8Pathname(chunkUrl);
    const isSubtitleChunk =
      isSubMedia || /\.(vtt|webvtt|srt)(\?|%|$)/i.test(chunkUrl);
    const wantExplicitUnwrap = query.unwrap === "1" || query.unwrap === "true";
    const unwrapped = unwrapProxyUrl(chunkUrl);
    const isKnownMediaExt = /\.(ts|m4s|mp4|webm|mkv)($|\?)/i.test(chunkUrl);

    const canCoalesce =
      !range &&
      !isKeyOrPlaylist &&
      !isSubtitleChunk &&
      (wantExplicitUnwrap || DISGUISED_SEGMENT_REGEX.test(chunkUrl));

    if (canCoalesce) {
      const cacheKey = `${chunkUrl}|r=${headers.get("referer") || ""}|o=${headers.get("origin") || ""}|c=${headers.get("cookie") || ""}|u=${wantExplicitUnwrap ? "1" : "0"}|m=${query.media || ""}`;
      const cached = unwrappedChunkCache.get(cacheKey);
      if (cached) {
        const resHeaders = new Headers();
        resHeaders.set("Content-Type", cached.contentType);
        resHeaders.set("Content-Length", cached.bytes.byteLength.toString());
        if (cached.cacheControl) resHeaders.set("Cache-Control", cached.cacheControl);
        return new Response(cached.bytes as BodyInit, {
          status: 200,
          headers: resHeaders,
        });
      }

      const outcome = await runCoalesced<CoalescedChunkOutcome>(
        inFlightUnwraps,
        cacheKey,
        async (sharedSignal) => {
          const upstream = await fetchUpstreamChunk(
            { chunkUrl, headers, range, source: query.source, isKey, unwrapped },
            sharedSignal,
          );
          return processUpstreamChunk(upstream, {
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
        chunkSignal,
      );

      const coalescedRes = outcomeToResponse(outcome, { chunkUrl, query, request });
      if (coalescedRes) return coalescedRes;
      // If another caller already claimed a pass-through stream, fall through to a direct fetch
    }

    const upstream = await fetchUpstreamChunk(
      { chunkUrl, headers, range, source: query.source, isKey, unwrapped },
      chunkSignal,
    );
    const outcome = await processUpstreamChunk(upstream, {
      chunkUrl,
      isKey,
      isKeyOrPlaylist,
      isKnownMediaExt,
      wantExplicitUnwrap,
      isAudioMedia,
      isSubMedia,
      resolvedMpegts,
      signal: chunkSignal,
    });
    const directRes = outcomeToResponse(outcome, { chunkUrl, query, request });
    return directRes!;
  } catch (e) {
    const error = e as Error;
    if (request.signal.aborted) {
      return new Response(JSON.stringify({ error: "Client cancelled request" }), {
        status: 499,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (chunkTimeout.aborted || error.name === "TimeoutError") {
      return new Response(JSON.stringify({ error: "Upstream timeout" }), {
        status: 504,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (error.name === "AbortError") {
      return new Response(JSON.stringify({ error: "Client cancelled request" }), {
        status: 499,
        headers: { "Content-Type": "application/json" },
      });
    }
    logger.error(
      `Proxy-chunk failed for ${chunkUrl}: ${error.message}`,
      "ProxyChunk",
    );
    return new Response(JSON.stringify({ error: error.message }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }
};
