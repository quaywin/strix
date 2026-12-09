import { CONFIG } from "../config";
import { logger } from "../logger";
import {
  clearUnwrappedChunkCache,
  type CoalescedChunkOutcome,
  proxyService,
  resolveMpegtsParam,
  sanitizeUrlForLog,
  stripOriginHosts,
  stripRefererHosts,
  UnwrappedChunkCache,
} from "../services/proxy.service";
import { remuxService } from "../services/remux.service";
import { decodeDashProxyMeta } from "../utils/dashToHls";
import { getRequestOrigin } from "../utils/http";
import { resolveUrlWithBaseParams } from "../utils/m3u8";
import { decodeRemuxProxyMeta } from "../utils/mediaRemux";
import { isLlmSubtitleUrl, parseLlmSubtitleUrl } from "../utils/llmSubtitle";
import { rejectInvalidUrl } from "./helpers";

export {
  clearUnwrappedChunkCache,
  stripOriginHosts,
  stripRefererHosts,
  UnwrappedChunkCache,
};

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
    lang?: string;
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
  const urlToValidate = isLlmSubtitleUrl(subUrl)
    ? parseLlmSubtitleUrl(subUrl)?.srcUrl || ""
    : subUrl;
  const invalidSubRes = rejectInvalidUrl(urlToValidate);
  if (invalidSubRes) {
    logger.warn(`ProxySub 400 invalid url (ua=${reqUa}) for: ${safeSubUrl}`, "ProxySub");
    return invalidSubRes;
  }

  const referer = query.referer;
  const userAgent =
    query.ua || request.headers.get("user-agent") || undefined;
  const pathname = new URL(request.url).pathname;
  const wantPlaylist =
    query.playlist === "1" || pathname.endsWith("subs.m3u8");
  const resolvedMpegts = resolveMpegtsParam(query.mpegts, referer);

  try {
    if (wantPlaylist) {
      const { playlist, totalDuration } = proxyService.buildSubtitlePlaylist({
        subUrl,
        origin: getRequestOrigin(request),
        referer,
        ua: query.ua,
        duration: query.duration,
        segmented: query.segmented,
        resolvedMpegts,
        lang: query.lang,
      });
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

    const { vttOut, cacheMaxAge } = await proxyService.getProxiedSubtitleVtt({
      subUrl,
      referer,
      userAgent: userAgent || "",
      start: query.start,
      end: query.end,
      resolvedMpegts,
      signal: request.signal,
      lang: query.lang,
    });

    const segTag =
      query.start !== undefined
        ? `, seg=${query.start}..${query.end ?? "end"}`
        : "";
    logger.info(
      `ProxySub vtt 200 (${vttOut.length}B${segTag}, mpegts=${resolvedMpegts ?? 0}, range=${reqRange || "none"}, ${Date.now() - startedAt}ms, ua=${reqUa}) for: ${safeSubUrl}`,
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
): Response {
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
    const rewritten = proxyService.buildRewrittenPlaylist({
      text: outcome.text,
      chunkUrl: ctx.chunkUrl,
      requestOrigin: getRequestOrigin(ctx.request),
      query: ctx.query,
    });
    const resHeaders = new Headers();
    resHeaders.set("Content-Type", "application/vnd.apple.mpegurl");
    if (outcome.cacheControl) resHeaders.set("Cache-Control", outcome.cacheControl);
    return new Response(rewritten, {
      status: 200,
      headers: resHeaders,
    });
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

  const headers = proxyService.buildChunkRequestHeaders({
    chunkUrl,
    referer: query.referer,
    origin: query.origin,
    ua: query.ua,
    source: query.source,
    requestHeaders: request.headers,
  });

  const chunkTimeout = AbortSignal.timeout(CONFIG.PROXY_UPSTREAM_TIMEOUT_MS);
  const chunkSignal = request.signal
    ? AbortSignal.any([request.signal, chunkTimeout])
    : chunkTimeout;

  try {
    const { outcome } = await proxyService.resolveChunkOutcome({
      chunkUrl,
      headers,
      range: request.headers.get("range"),
      source: query.source,
      unwrap: query.unwrap,
      media: query.media,
      referer: query.referer,
      signal: chunkSignal,
    });
    return outcomeToResponse(outcome, { chunkUrl, query, request });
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

export const proxyMpdSegHandler = async (
  metaToken: string,
  subPath: string,
  request: Request,
): Promise<Response> => {
  const meta = decodeDashProxyMeta(metaToken);
  if (!meta) {
    return new Response(JSON.stringify({ error: "Invalid DASH proxy token" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const invalidBase = rejectInvalidUrl(meta.b);
  if (invalidBase) return invalidBase;

  let targetUrl: string;
  try {
    const search = new URL(request.url).search;
    targetUrl = resolveUrlWithBaseParams(`${subPath || ""}${search}`, meta.b);
  } catch {
    return new Response(JSON.stringify({ error: "Invalid DASH segment path" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  return proxyChunkHandler(
    {
      url: targetUrl,
      referer: meta.r,
      origin: meta.o,
      source: meta.s,
      ua: meta.u,
    },
    request,
  );
};

export const proxyRemuxSegHandler = async (
  metaToken: string,
  query: { s?: string; e?: string; i?: string },
  request: Request,
): Promise<Response> => {
  const meta = decodeRemuxProxyMeta(metaToken);
  if (!meta) {
    return new Response(JSON.stringify({ error: "Invalid remux proxy token" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const invalidTarget = rejectInvalidUrl(meta.u);
  if (invalidTarget) return invalidTarget;

  const startSec = Number(query.s);
  const endSec = Number(query.e);
  const index = query.i !== undefined ? Number(query.i) : 0;
  if (
    !Number.isFinite(startSec) ||
    startSec < 0 ||
    !Number.isFinite(endSec) ||
    endSec <= startSec ||
    !Number.isInteger(index) ||
    index < 0
  ) {
    return new Response(JSON.stringify({ error: "Invalid remux segment range" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const remuxHeaders = {
    "Content-Type": "video/mp2t",
    "Cache-Control": "public, max-age=120",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  };

  if (request.method === "HEAD") {
    const cached = remuxService.getCachedSegment({ meta, index, startSec, endSec });
    return new Response(null, {
      status: 200,
      headers: {
        ...remuxHeaders,
        ...(cached ? { "Content-Length": cached.byteLength.toString() } : {}),
      },
    });
  }

  try {
    const bytes = await remuxService.getRemuxedSegment({
      meta,
      index,
      startSec,
      endSec,
      signal: request.signal,
    });
    return new Response(bytes as BodyInit, {
      status: 200,
      headers: {
        ...remuxHeaders,
        "Content-Length": bytes.byteLength.toString(),
      },
    });
  } catch (err: any) {
    if (request.signal?.aborted || err?.name === "AbortError") {
      return new Response(null, { status: 499 });
    }
    return new Response(
      JSON.stringify({ error: err?.message || "Failed to remux segment" }),
      {
        status: 502,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
};
