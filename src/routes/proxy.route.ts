import { CONFIG } from "../config";
import { logger } from "../logger";
import { scraperService } from "../services/scraper.service";
import { videoScraperService } from "../services/videoScraper.service";
import {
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
import { proxyChunkUrl, rewriteM3u8Playlist } from "../utils/m3u8";
import { isWyzieSubtitleUrl } from "../utils/subtitles";
import { rejectInvalidUrl } from "./helpers";

// Bounded in-memory caches of CDN hostnames that reject third-party Referer / Origin.
const MAX_STRIP_HOSTS = 500;
export const stripRefererHosts = new Set<string>();
export const stripOriginHosts = new Set<string>();

function rememberHost(set: Set<string>, host: string): void {
  if (!host) return;
  if (!set.has(host) && set.size >= MAX_STRIP_HOSTS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(host);
}

export const proxySubHandler = async (
  query: {
    url?: string;
    referer?: string;
    ua?: string;
    duration?: string;
    playlist?: string;
  },
  request: Request,
): Promise<Response> => {
  const subUrl = query.url;
  if (!subUrl) {
    return new Response(JSON.stringify({ error: "Missing 'url' parameter" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const invalidSubRes = rejectInvalidUrl(subUrl);
  if (invalidSubRes) return invalidSubRes;

  const referer = query.referer;
  const userAgent =
    query.ua || request.headers.get("user-agent") || DEFAULT_USER_AGENT;
  const pathname = new URL(request.url).pathname;
  const wantPlaylist =
    query.playlist === "1" || pathname.endsWith("subs.m3u8");

  try {
    if (wantPlaylist) {
      const origin = getRequestOrigin(request);
      const inner = new URLSearchParams({ url: subUrl });
      if (referer) inner.set("referer", referer);
      const segmentUrl = `${origin}/proxy-sub/caption.vtt?${inner
        .toString()
        .replace(/\./g, "%2E")}`;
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
      const extInf =
        Number.isFinite(duration) && duration > 0 ? duration : 86400;
      const playlist = [
        "#EXTM3U",
        "#EXT-X-VERSION:6",
        "#EXT-X-PLAYLIST-TYPE:VOD",
        `#EXT-X-TARGETDURATION:${Math.ceil(extInf)}`,
        "#EXT-X-MEDIA-SEQUENCE:0",
        `#EXTINF:${extInf.toFixed(3)},`,
        segmentUrl,
        "#EXT-X-ENDLIST",
      ].join("\n");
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

    let vttOut = vtt;
    if (vttOut.startsWith("WEBVTT")) {
      if (!vttOut.includes("X-TIMESTAMP-MAP")) {
        vttOut = vttOut.replace(
          /^WEBVTT/,
          "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0",
        );
      } else {
        vttOut = vttOut.replace(
          /^X-TIMESTAMP-MAP[:=]\s*LOCAL:(?:0|00:00:00(?:\.000)?),\s*MPEGTS:(\d+)/m,
          "X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:$1",
        );
      }
    }

    const cacheMaxAge =
      videoScraperService.hasSubtitleSync(subUrl) || !isWyzieSubtitleUrl(subUrl)
        ? 21600
        : 120;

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
      return new Response(null, { status: 499 });
    }
    return new Response(
      JSON.stringify({ error: e.message || "Failed to load subtitle" }),
      {
        status: 502,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
};

export const proxyChunkHandler = async (
  query: {
    url?: string;
    referer?: string;
    origin?: string;
    ua?: string;
    source?: string;
    unwrap?: string;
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
    const isKey =
      chunkUrl.includes(".key") ||
      chunkUrl.includes("/key") ||
      chunkUrl.includes("encryption.key");

    const unwrapped = unwrapProxyUrl(chunkUrl);
    let fetchUrl = chunkUrl;
    let fetchHeaders = new Headers(headers);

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
      signal: chunkSignal,
      headers: fetchHeaders,
      range,
    });

    if (upstream.status === 403 && fetchHeaders.has("referer")) {
      const fallbackHeaders = new Headers(fetchHeaders);
      fallbackHeaders.delete("referer");
      const retryUpstream = await smartFetch(fetchUrl, {
        signal: chunkSignal,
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
        signal: chunkSignal,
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
        signal: chunkSignal,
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
        query.source &&
        (upstream.status === 401 ||
          upstream.status === 403 ||
          upstream.status === 404)
      ) {
        const invalidated = scraperService.invalidateCache(
          query.source,
          Date.now() - 15_000,
        );
        if (invalidated) {
          logger.warn(
            `Chunk authentication failed (HTTP ${upstream.status}). Invalidating stale cache for source: ${query.source}`,
            "ProxyChunk",
          );
        }
      }
    }

    const resHeaders = new Headers();
    let contentType = upstream.headers.get("Content-Type");
    const upstreamContentType = (
      upstream.headers.get("Content-Type") || ""
    ).toLowerCase();
    const isKnownMediaExt = /\.(ts|m4s|mp4|webm|mkv)($|\?)/i.test(chunkUrl);
    const isKnownMediaMime =
      upstreamContentType.startsWith("video/") ||
      upstreamContentType.startsWith("audio/");
    const isStandardMedia = isKnownMediaExt || isKnownMediaMime;

    let bodyData: BodyInit | null = upstream.body;

    const isPlaylistCandidate =
      chunkUrl.includes(".m3u8") ||
      upstreamContentType.includes("mpegurl") ||
      upstreamContentType.includes("application/x-mpegurl");

    if (
      isPlaylistCandidate &&
      upstream.status >= 200 &&
      upstream.status < 300
    ) {
      const rawBuffer = await upstream.arrayBuffer();
      const rawBytes = new Uint8Array(rawBuffer);
      const isExtm3u =
        rawBytes.length >= 7 &&
        rawBytes[0] === 0x23 &&
        rawBytes[1] === 0x45 &&
        rawBytes[2] === 0x58 &&
        rawBytes[3] === 0x54 &&
        rawBytes[4] === 0x4d &&
        rawBytes[5] === 0x33 &&
        rawBytes[6] === 0x55;

      if (isExtm3u) {
        const text = new TextDecoder().decode(rawBytes);
        const isDisguised = hasDisguisedMediaSegments(text);
        const requestOrigin = getRequestOrigin(request);
        const rewritten = rewriteM3u8Playlist(text, chunkUrl, {
          proxySegmentUrl: (targetUrl) => {
            const params = new URLSearchParams({ url: targetUrl });
            if (query.referer) params.set("referer", query.referer);
            if (query.origin) params.set("origin", query.origin);
            if (query.ua) params.set("ua", query.ua);
            if (query.source) params.set("source", query.source);
            if (isDisguised || query.unwrap === "1" || query.unwrap === "true") {
              params.set("unwrap", "1");
            }
            return proxyChunkUrl(requestOrigin, targetUrl, params.toString());
          },
        });

        resHeaders.set("Content-Type", "application/vnd.apple.mpegurl");
        resHeaders.delete("Content-Length");
        const cacheControl = upstream.headers.get("Cache-Control");
        if (cacheControl) resHeaders.set("Cache-Control", cacheControl);
        return new Response(rewritten, {
          status: 200,
          headers: resHeaders,
        });
      }

      bodyData = rawBytes as BodyInit;
    }

    const isKeyOrPlaylist =
      chunkUrl.includes(".key") ||
      chunkUrl.includes("/key") ||
      chunkUrl.includes(".m3u8");
    const wantExplicitUnwrap = query.unwrap === "1" || query.unwrap === "true";
    const MAX_UNWRAP_BYTES = 25 * 1024 * 1024;
    const upstreamLen = Number(upstream.headers.get("Content-Length") || 0);
    const tooLargeForUnwrap = upstreamLen > MAX_UNWRAP_BYTES;

    const shouldInspectForUnwrap =
      !isKeyOrPlaylist &&
      !tooLargeForUnwrap &&
      upstream.status >= 200 &&
      upstream.status < 300 &&
      (wantExplicitUnwrap || !isStandardMedia);

    if (shouldInspectForUnwrap) {
      let rawBytes: Uint8Array | null = null;

      if (bodyData instanceof Uint8Array) {
        rawBytes = bodyData;
      } else if (!wantExplicitUnwrap && upstream.body) {
        // Peek at least 376 bytes (2 MPEG-TS packets) or until EOF so fragmented
        // TCP chunks still reliably identify MPEG-TS / fMP4 / WebM streams.
        const reader = upstream.body.getReader();
        const {
          chunks: peekChunks,
          headBuf,
          totalBytes: peekBytes,
          done: streamDone,
        } = await readPeekChunks(reader, 376);

        if (peekBytes === 0) {
          rawBytes = new Uint8Array(0);
        } else {
          const isEbml =
            headBuf.length >= 4 &&
            headBuf[0] === 0x1a &&
            headBuf[1] === 0x45 &&
            headBuf[2] === 0xdf &&
            headBuf[3] === 0xa3;
          const isAlreadyStandardStream =
            isMpegTsStream(headBuf, 0) ||
            (streamDone &&
              headBuf.length >= 4 &&
              headBuf.length < 188 &&
              headBuf[0] === 0x47) ||
            isFmp4Segment(headBuf) ||
            isEbml;

          if (isAlreadyStandardStream) {
            bodyData = createReaderPassthroughStream(
              peekChunks,
              reader,
              streamDone,
            );
          } else if (streamDone) {
            rawBytes = headBuf;
          } else {
            const chunks: Uint8Array[] = [...peekChunks];
            let totalBytes = peekBytes;
            let drainDone = false;
            while (totalBytes <= MAX_UNWRAP_BYTES) {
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
            if (totalBytes > MAX_UNWRAP_BYTES) {
              bodyData = createReaderPassthroughStream(chunks, reader, drainDone);
            } else {
              const combined = new Uint8Array(totalBytes);
              let pos = 0;
              for (const c of chunks) {
                combined.set(c, pos);
                pos += c.byteLength;
              }
              rawBytes = combined;
            }
          }
        }
      } else {
        rawBytes = new Uint8Array(await upstream.arrayBuffer());
      }

      if (rawBytes !== null) {
        const finalBytes = await unwrapChunkAsync(rawBytes);
        if (finalBytes !== rawBytes && finalBytes[0] === 0x47) {
          contentType = "video/mp2t";
          resHeaders.set("Content-Type", contentType);
          resHeaders.set("Content-Length", finalBytes.byteLength.toString());
          const cacheControl = upstream.headers.get("Cache-Control");
          if (cacheControl) resHeaders.set("Cache-Control", cacheControl);
          return new Response(finalBytes as BodyInit, {
            status: 200,
            headers: resHeaders,
          });
        }
        bodyData = rawBytes as BodyInit;
      }
    }

    if (!contentType) {
      contentType =
        chunkUrl.includes(".key") || chunkUrl.includes("/key")
          ? "application/octet-stream"
          : "video/mp2t";
    }
    resHeaders.set("Content-Type", contentType);

    const contentRange = upstream.headers.get("Content-Range");
    if (contentRange) resHeaders.set("Content-Range", contentRange);
    const acceptRanges = upstream.headers.get("Accept-Ranges");
    if (acceptRanges) resHeaders.set("Accept-Ranges", acceptRanges);
    const contentLength = upstream.headers.get("Content-Length");
    if (contentLength) resHeaders.set("Content-Length", contentLength);
    const cacheControl = upstream.headers.get("Cache-Control");
    if (cacheControl) resHeaders.set("Cache-Control", cacheControl);

    return new Response(bodyData, {
      status: upstream.status,
      headers: resHeaders,
    });
  } catch (e) {
    const error = e as Error;
    if (request.signal.aborted || error.name === "AbortError") {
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
