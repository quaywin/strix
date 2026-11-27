import { CONFIG } from "../config";
import { logger } from "../logger";
import { isM3u8StreamUrl } from "../scraper/ScraperEngine";
import { NoSourceFoundError, scraperService } from "../services/scraper.service";
import {
  createReaderPassthroughStream,
  getHeader,
  getRequestOrigin,
  readPeekChunks,
  smartFetch,
} from "../utils/http";
import { proxyChunkUrl, rewriteM3u8Playlist } from "../utils/m3u8";
import { hasDisguisedMediaSegments } from "../utils/cvUnwrap";
import { rejectInvalidUrl } from "./helpers";

export const handleScrapeStream = async (
  query: {
    url?: string;
    proxy?: string;
    sub?: string;
    format?: string;
    json?: string;
    proxy_segments?: string;
    proxy_all?: string;
    embed?: string;
    is_embed?: string;
    unwrap?: string;
  },
  request: Request,
): Promise<Response> => {
  const {
    url,
    proxy,
    sub,
    format,
    json,
    proxy_segments,
    proxy_all,
    embed,
    is_embed,
    unwrap,
  } = query;
  if (!url) {
    return new Response(JSON.stringify({ error: "Missing 'url' parameter" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const invalidUrlRes = rejectInvalidUrl(url);
  if (invalidUrlRes) return invalidUrlRes;

  const wantProxy = proxy === "1" || proxy === "true";
  const wantSub =
    sub === "1" ||
    sub === "true" ||
    (wantProxy && sub !== "0" && sub !== "false");
  const wantJson = format === "json" || json === "1" || json === "true";
  const wantProxySegments =
    proxy_segments === "1" ||
    proxy_segments === "true" ||
    proxy_all === "1" ||
    proxy_all === "true";
  const wantEmbed =
    embed === "1" ||
    embed === "true" ||
    is_embed === "1" ||
    is_embed === "true";

  const range = request.headers.get("range");
  try {
    if (wantJson) {
      const extracted = await scraperService.extractStream(
        url,
        wantSub,
        wantEmbed,
        request.signal,
      );
      return new Response(JSON.stringify(extracted), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (!wantProxy) {
      const { url: streamUrl } = await scraperService.extractStream(
        url,
        wantSub,
        wantEmbed,
        request.signal,
      );
      return Response.redirect(streamUrl, 302);
    }

    const proxyOnce = async (
      forceFresh: boolean = false,
    ): Promise<{
      response: Response;
      fromCache: boolean;
      extractedAt: number;
    }> => {
      const extracted = await scraperService.extractStream(
        url,
        wantSub,
        wantEmbed,
        request.signal,
        forceFresh,
      );
      const {
        url: streamUrl,
        headers: upstreamHeaders,
        body: cachedBody,
        fromCache = false,
        extractedAt = Date.now(),
      } = extracted;

      const requestHeaders = new Headers();
      if (upstreamHeaders) {
        for (const [key, value] of Object.entries(upstreamHeaders)) {
          requestHeaders.set(key, value);
        }
      }

      const isM3u8Url = isM3u8StreamUrl(streamUrl);
      const hasExtM3uBody = Boolean(cachedBody?.trim().startsWith("#EXTM3U"));
      const isKnownM3u8 = isM3u8Url || hasExtM3uBody;

      // Reuse freshly scraped #EXTM3U body directly (saves 1 round-trip & preserves single-use tokens)
      if (!fromCache && hasExtM3uBody && cachedBody) {
        const requestOrigin = getRequestOrigin(request);
        const upstreamReferer = getHeader(upstreamHeaders, "referer");
        const upstreamOrigin = getHeader(upstreamHeaders, "origin");
        const upstreamUserAgent = getHeader(upstreamHeaders, "user-agent");

        const isDisguised = hasDisguisedMediaSegments(cachedBody);
        const shouldProxySegments = wantProxySegments || isDisguised;

        const proxySegmentUrl = shouldProxySegments
          ? (absUrl: string) => {
              const params = new URLSearchParams();
              params.set("url", absUrl);
              params.set("source", url);
              if (upstreamReferer) params.set("referer", upstreamReferer);
              if (upstreamOrigin) params.set("origin", upstreamOrigin);
              if (upstreamUserAgent) params.set("ua", upstreamUserAgent);
              if (isDisguised || unwrap === "1" || unwrap === "true") {
                params.set("unwrap", "1");
              }
              return proxyChunkUrl(requestOrigin, absUrl, params.toString());
            }
          : undefined;

        const rewrittenBody = rewriteM3u8Playlist(cachedBody, streamUrl, {
          proxySegmentUrl,
        });

        return {
          response: new Response(rewrittenBody, {
            status: 200,
            headers: {
              "Content-Type": "application/vnd.apple.mpegurl",
              "Cache-Control": "no-cache, no-store, must-revalidate",
              Pragma: "no-cache",
              Expires: "0",
            },
          }),
          fromCache,
          extractedAt,
        };
      }

      if (isKnownM3u8) {
        requestHeaders.set("accept-encoding", "identity");
      } else if (range) {
        requestHeaders.set("range", range);
      }

      const timeoutSignal = AbortSignal.timeout(CONFIG.PROXY_UPSTREAM_TIMEOUT_MS);
      const upstreamSignal = request.signal
        ? AbortSignal.any([request.signal, timeoutSignal])
        : timeoutSignal;

      let upstream = await smartFetch(streamUrl, {
        signal: upstreamSignal,
        headers: requestHeaders,
        range: isKnownM3u8 ? null : range,
      });

      if (!upstream.ok) {
        let snippet = "";
        try {
          const bodyText = await upstream.text();
          snippet = bodyText.slice(0, 300);
        } catch (_) {}

        let isWarming =
          (upstream.status === 404 || upstream.status === 503) &&
          snippet.toLowerCase().includes("warming");

        let warmingRetries = 0;
        const MAX_WARMING_RETRIES = 2;
        while (
          isWarming &&
          warmingRetries < MAX_WARMING_RETRIES &&
          !request.signal.aborted
        ) {
          warmingRetries++;
          logger.info(
            `Upstream edge transcoder is warming (${streamUrl}), retrying in 1.5s (${warmingRetries}/${MAX_WARMING_RETRIES})...`,
            "App",
          );
          await Bun.sleep(1500);
          if (request.signal.aborted) break;

          const retryTimeoutSignal = AbortSignal.timeout(
            CONFIG.PROXY_UPSTREAM_TIMEOUT_MS,
          );
          const retrySignal = request.signal
            ? AbortSignal.any([request.signal, retryTimeoutSignal])
            : retryTimeoutSignal;
          const retryUpstream = await smartFetch(streamUrl, {
            signal: retrySignal,
            headers: requestHeaders,
            range: isKnownM3u8 ? null : range,
          });
          if (retryUpstream.ok) {
            upstream = retryUpstream;
            snippet = "";
            isWarming = false;
            break;
          } else {
            try {
              snippet = (await retryUpstream.text()).slice(0, 300);
            } catch (_) {
              snippet = "";
            }
            upstream = retryUpstream;
            isWarming =
              (upstream.status === 404 || upstream.status === 503) &&
              snippet.toLowerCase().includes("warming");
          }
        }

        if (!upstream.ok) {
          const isOffline =
            upstream.status === 404 ||
            upstream.status === 502 ||
            upstream.status === 503 ||
            upstream.status === 504;
          logger.warn(
            `Upstream fetch failed: HTTP ${upstream.status} for ${streamUrl}${snippet ? `. Response: ${snippet}` : ""}`,
            "App",
          );
          return {
            response: new Response(
              JSON.stringify({
                error: isOffline
                  ? `Upstream stream is offline or unavailable (HTTP ${upstream.status})`
                  : `Upstream returned ${upstream.status}`,
                upstreamStatus: upstream.status,
                upstreamSnippet: snippet || undefined,
              }),
              {
                status: isOffline ? 404 : 502,
                headers: { "Content-Type": "application/json" },
              },
            ),
            fromCache,
            extractedAt,
          };
        }
      }

      const headers = new Headers();
      const contentType = upstream.headers.get("Content-Type");
      if (contentType) headers.set("Content-Type", contentType);
      const contentRange = upstream.headers.get("Content-Range");
      if (contentRange) headers.set("Content-Range", contentRange);
      const acceptRanges = upstream.headers.get("Accept-Ranges");
      if (acceptRanges) headers.set("Accept-Ranges", acceptRanges);
      const contentLength = upstream.headers.get("Content-Length");
      if (contentLength) headers.set("Content-Length", contentLength);

      const MAX_STREAM_TEXT_BYTES = 8 * 1024 * 1024;
      const upstreamContentLength = Number(contentLength || 0);
      const isLargeBinary = upstreamContentLength > MAX_STREAM_TEXT_BYTES;

      const contentTypeLower = contentType?.toLowerCase() || "";
      const isMpegUrlType =
        contentTypeLower.includes("mpegurl") ||
        contentTypeLower.includes("m3u8");
      const isBinaryVideoType =
        !isMpegUrlType &&
        (contentTypeLower.startsWith("video/") ||
          contentTypeLower.startsWith("audio/") ||
          /\.(mp4|mkv|webm|ts|m4s)($|\?)/i.test(streamUrl));

      let isM3u8 =
        (isKnownM3u8 || isMpegUrlType) && !isBinaryVideoType && !isLargeBinary;
      let text: string | null = null;

      if (isM3u8) {
        try {
          text = await upstream.text();
          if (text.trim().startsWith("#EXTM3U")) {
            isM3u8 = true;
          }
        } catch (decompError) {
          logger.warn(
            `Decompression error on stream (${(decompError as Error).message}), retrying with identity encoding...`,
            "App",
          );
          requestHeaders.set("accept-encoding", "identity");
          requestHeaders.delete("range");
          const retryTimeoutSignal = AbortSignal.timeout(
            CONFIG.PROXY_UPSTREAM_TIMEOUT_MS,
          );
          const retrySignal = request.signal
            ? AbortSignal.any([request.signal, retryTimeoutSignal])
            : retryTimeoutSignal;
          upstream = await smartFetch(streamUrl, {
            signal: retrySignal,
            headers: requestHeaders,
            range: null,
          });
          text = await upstream.text();
          if (text.trim().startsWith("#EXTM3U")) {
            isM3u8 = true;
          }
        }
      } else if (!isBinaryVideoType && !isLargeBinary) {
        if (!upstream.body) {
          text = await upstream.text();
        } else {
          const reader = upstream.body.getReader();
          const {
            chunks: peekChunks,
            headBuf,
            totalBytes: peekBytes,
            done: streamDone,
          } = await readPeekChunks(reader, 512);

          if (peekBytes === 0) {
            text = "";
          } else {
            const headText = new TextDecoder()
              .decode(headBuf)
              .replace(/^\uFEFF/, "")
              .trimStart()
              .toLowerCase();
            const looksLikeText =
              headText.startsWith("#extm3u") ||
              headText.startsWith("<!doctype") ||
              headText.startsWith("<html") ||
              headText.startsWith("<meta");

            if (!looksLikeText) {
              // Binary stream (e.g. raw MPEG-TS or fMP4 with octet-stream/missing Content-Type):
              // stream directly without buffering into RAM to prevent OOM.
              return {
                response: new Response(
                  createReaderPassthroughStream(peekChunks, reader, streamDone),
                  {
                    status: upstream.status,
                    headers,
                  },
                ),
                fromCache,
                extractedAt,
              };
            }

            if (streamDone) {
              text = new TextDecoder().decode(headBuf);
            } else {
              const chunks: Uint8Array[] = [...peekChunks];
              let totalBytes = peekBytes;
              let drainDone = false;
              while (totalBytes <= MAX_STREAM_TEXT_BYTES) {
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
              if (totalBytes > MAX_STREAM_TEXT_BYTES) {
                return {
                  response: new Response(
                    createReaderPassthroughStream(chunks, reader, drainDone),
                    {
                      status: upstream.status,
                      headers,
                    },
                  ),
                  fromCache,
                  extractedAt,
                };
              }

              const combined = new Uint8Array(totalBytes);
              let pos = 0;
              for (const c of chunks) {
                combined.set(c, pos);
                pos += c.byteLength;
              }
              text = new TextDecoder().decode(combined);
            }
          }
        }
      }

      if (text !== null) {
        const trimmed = text.trim();
        isM3u8 = trimmed.startsWith("#EXTM3U");
      }

      if (
        !isM3u8 &&
        text !== null &&
        (text.trim().startsWith("<!DOCTYPE") ||
          text.trim().startsWith("<html") ||
          text.trim().startsWith("<meta"))
      ) {
        logger.warn(
          `Upstream returned HTML document instead of M3U8 stream for ${streamUrl}`,
          "App",
        );
        return {
          response: new Response(
            JSON.stringify({
              error: "Upstream returned HTML document instead of M3U8 stream",
              upstreamSnippet: text.slice(0, 300),
            }),
            {
              status: 502,
              headers: { "Content-Type": "application/json" },
            },
          ),
          fromCache,
          extractedAt,
        };
      }

      if (isM3u8 && text !== null) {
        const requestOrigin = getRequestOrigin(request);
        const upstreamReferer = getHeader(upstreamHeaders, "referer");
        const upstreamOrigin = getHeader(upstreamHeaders, "origin");
        const upstreamUserAgent = getHeader(upstreamHeaders, "user-agent");

        const isDisguised = hasDisguisedMediaSegments(text);
        const shouldProxySegments = wantProxySegments || isDisguised;

        const proxySegmentUrl = shouldProxySegments
          ? (absUrl: string) => {
              const params = new URLSearchParams();
              params.set("url", absUrl);
              params.set("source", url);
              if (upstreamReferer) {
                params.set("referer", upstreamReferer);
              }
              if (upstreamOrigin) {
                params.set("origin", upstreamOrigin);
              }
              if (upstreamUserAgent) {
                params.set("ua", upstreamUserAgent);
              }
              if (isDisguised || unwrap === "1" || unwrap === "true") {
                params.set("unwrap", "1");
              }
              return proxyChunkUrl(requestOrigin, absUrl, params.toString());
            }
          : undefined;

        const rewrittenBody = rewriteM3u8Playlist(text, streamUrl, {
          proxySegmentUrl,
        });

        headers.set("Content-Type", "application/vnd.apple.mpegurl");
        headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
        headers.set("Pragma", "no-cache");
        headers.set("Expires", "0");
        headers.delete("Content-Length");
        headers.delete("Content-Range");
        headers.delete("Content-Encoding");

        return {
          response: new Response(rewrittenBody, {
            status: 200,
            headers,
          }),
          fromCache,
          extractedAt,
        };
      }

      return {
        response: new Response(text !== null ? text : upstream.body, {
          status: upstream.status,
          headers,
        }),
        fromCache,
        extractedAt,
      };
    };

    let { response, fromCache, extractedAt } = await proxyOnce();

    if (!response.ok) {
      const isStaleEligible = fromCache && Date.now() - extractedAt >= 15_000;
      if (isStaleEligible) {
        logger.warn(
          `Proxy got upstream error (HTTP ${response.status}) on cached stream for ${url} (age: ${Math.round((Date.now() - extractedAt) / 1000)}s); retrying once with fresh scrape`,
          "App",
        );
        try {
          const retry = await proxyOnce(true);
          if (retry.response.ok) {
            scraperService.invalidateCache(url, extractedAt);
          }
          response = retry.response;
        } catch (e) {
          logger.warn(
            `Fresh scrape recovery attempt failed for ${url}: ${(e as Error).message}`,
            "App",
          );
        }
      }
    }
    return response;
  } catch (e) {
    const error = e as Error;
    const isAborted = request.signal.aborted || error.name === "AbortError";
    const status = isAborted
      ? 499
      : e instanceof NoSourceFoundError
        ? 404
        : error.name === "TimeoutError"
          ? 504
          : 500;
    return new Response(
      JSON.stringify({
        error: isAborted ? "Client cancelled request" : error.message,
      }),
      {
        status,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
};
