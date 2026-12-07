import { logger } from "../logger";
import { cookieStore } from "../services/cookieStore.service";
import { videoScraperService } from "../services/videoScraper.service";
import { isDashMpdBody, rewriteMpdManifest } from "../utils/dashToHls";
import { getHeader, getRequestOrigin } from "../utils/http";
import { proxyChunkUrl } from "../utils/m3u8";
import { rejectInvalidUrl } from "./helpers";

function buildStreamHeaderParams(
  targetUrl: string,
  headers: Record<string, string>,
  fallbackReferer: string,
  sourceUrl?: string,
): URLSearchParams {
  const params = new URLSearchParams({ url: targetUrl });
  const ref = getHeader(headers, "referer") || fallbackReferer;
  const origin = getHeader(headers, "origin");
  const ua = getHeader(headers, "user-agent");
  if (ref) params.set("referer", ref);
  if (origin) params.set("origin", origin);
  if (ua) params.set("ua", ua);
  if (sourceUrl) params.set("source", sourceUrl);
  return params;
}

async function renderProxiedMpdResponse(opts: {
  mpdUrl: string;
  mpdXml?: string;
  requestOrigin: string;
  referer?: string;
  origin?: string;
  source?: string;
  ua?: string;
  signal?: AbortSignal;
}): Promise<Response> {
  const cookie = opts.source
    ? cookieStore.get(opts.source, opts.mpdUrl)
    : undefined;
  const rawMpd =
    opts.mpdXml && isDashMpdBody(opts.mpdXml)
      ? opts.mpdXml
      : await videoScraperService.fetchDashMpdText(
          opts.mpdUrl,
          {
            ...(opts.referer ? { referer: opts.referer } : {}),
            ...(opts.origin ? { origin: opts.origin } : {}),
            ...(opts.ua ? { "user-agent": opts.ua } : {}),
            ...(cookie ? { cookie } : {}),
          },
          opts.signal,
        );

  const rewritten = rewriteMpdManifest(rawMpd, opts.mpdUrl, {
    requestOrigin: opts.requestOrigin,
    referer: opts.referer,
    origin: opts.origin,
    source: opts.source,
    ua: opts.ua,
  });

  return new Response(rewritten, {
    status: 200,
    headers: {
      "Content-Type": "application/dash+xml",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    },
  });
}

export const handleScrapeVideo = async (
  query: {
    url?: string;
    fallback?: string;
    proxy?: string;
    format?: string;
    json?: string;
    embed?: string;
    is_embed?: string;
    server?: string;
    fresh?: string;
    refresh?: string;
  },
  request: Request,
): Promise<Response> => {
  const {
    url,
    fallback,
    proxy,
    format,
    json,
    embed,
    is_embed,
    server,
    fresh,
    refresh,
  } = query;
  if (!url) {
    return new Response(JSON.stringify({ error: "Missing 'url' parameter" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const invalidUrlRes = rejectInvalidUrl(url);
  if (invalidUrlRes) return invalidUrlRes;
  if (fallback) {
    const invalidFallbackRes = rejectInvalidUrl(fallback);
    if (invalidFallbackRes) return invalidFallbackRes;
  }

  const wantJson = format === "json" || json === "1" || json === "true";
  const wantProxy = proxy === "1" || proxy === "true";
  const wantEmbed =
    embed === "1" || embed === "true" || is_embed === "1" || is_embed === "true";
  const wantFresh =
    fresh === "1" || fresh === "true" || refresh === "1" || refresh === "true";
  const requestOrigin = getRequestOrigin(request);

  try {
    const { effectiveUrl, extracted } =
      await videoScraperService.resolveVideoWithFallback({
        url,
        fallback,
        requestOrigin,
        isEmbed: wantEmbed,
        forceFresh: wantFresh,
        server,
        signal: request.signal,
      });

    const isM3u8 =
      extracted.video.format === "m3u8" ||
      extracted.video.url.toLowerCase().includes(".m3u8") ||
      Boolean(extracted.video.body?.trim().startsWith("#EXTM3U"));

    const isMpd = extracted.video.format === "mpd";
    const fallbackParam = fallback
      ? `&fallback=${encodeURIComponent(fallback)}`
      : "";
    const serverParam = server ? `&server=${encodeURIComponent(server)}` : "";
    const masterUrl = isM3u8
      ? `${requestOrigin}/scrape-video/master.m3u8?url=${encodeURIComponent(effectiveUrl)}${fallbackParam}${wantEmbed ? "&embed=true" : ""}${serverParam}`
      : undefined;
    const mpdHeaderParams = isMpd
      ? buildStreamHeaderParams(
          extracted.video.url,
          extracted.video.headers,
          effectiveUrl,
          effectiveUrl,
        )
      : null;
    const directStreamUrl = (() => {
      if (isMpd) {
        return wantProxy && mpdHeaderParams
          ? `${requestOrigin}/proxy-mpd/manifest.mpd?${mpdHeaderParams.toString()}`
          : extracted.video.url;
      }
      if (!wantProxy) return extracted.video.url;
      if (
        isM3u8 &&
        (/\.(mpd|mp4|mkv)($|\?)/i.test(extracted.video.url) ||
          Boolean(extracted.video.body?.includes("__strix_"))) &&
        masterUrl
      ) {
        return masterUrl;
      }
      const params = buildStreamHeaderParams(
        extracted.video.url,
        extracted.video.headers,
        effectiveUrl,
      );
      return proxyChunkUrl(requestOrigin, extracted.video.url, params.toString());
    })();

    const reqUa = (request.headers.get("user-agent") || "").slice(0, 60);

    if (wantJson) {

      logger.info(
        `Served /scrape-video (json, subs=${extracted.subtitles.length}, cache=${Boolean(extracted.fromCache)}, ua=${reqUa}) for: ${effectiveUrl}`,
        "ScrapeVideo",
      );
      return new Response(
        JSON.stringify({
          format: isM3u8 ? "m3u8" : extracted.video.format,
          video: extracted.video,
          duration: extracted.duration,
          subtitles: extracted.subtitles,
          streamUrl: directStreamUrl,
          masterPlaylistUrl: masterUrl,
          extractedAt: extracted.extractedAt,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    if (!isM3u8 && isMpd) {
      logger.info(
        `Served /scrape-video (mpd-proxy, subs=${extracted.subtitles.length}, cache=${Boolean(extracted.fromCache)}, ua=${reqUa}) for: ${effectiveUrl}`,
        "ScrapeVideo",
      );
      return await renderProxiedMpdResponse({
        mpdUrl: extracted.video.url,
        mpdXml: extracted.video.body,
        requestOrigin,
        referer: getHeader(extracted.video.headers, "referer") || effectiveUrl,
        origin: getHeader(extracted.video.headers, "origin"),
        source: effectiveUrl,
        ua: getHeader(extracted.video.headers, "user-agent"),
        signal: request.signal,
      });
    }

    if (!isM3u8) {
      logger.info(
        `Served /scrape-video (redirect, subs=${extracted.subtitles.length}, cache=${Boolean(extracted.fromCache)}, ua=${reqUa}) for: ${effectiveUrl}`,
        "ScrapeVideo",
      );
      return Response.redirect(directStreamUrl, 302);
    }

    const playlistContent = extracted.masterPlaylist || "";
    logger.info(
      `Served /scrape-video (m3u8, subs=${extracted.subtitles.length}, cache=${Boolean(extracted.fromCache)}, ua=${reqUa}) for: ${effectiveUrl}`,
      "ScrapeVideo",
    );
    return new Response(playlistContent, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      },
    });
  } catch (err: any) {
    if (request.signal?.aborted || err.name === "AbortError") {
      return new Response(JSON.stringify({ error: "Client aborted request" }), {
        status: 499,
        headers: { "Content-Type": "application/json" },
      });
    }
    const isNotFound = err.message?.includes("No playable video source");
    return new Response(
      JSON.stringify({ error: err.message || "Failed to scrape video" }),
      {
        status: isNotFound ? 404 : 500,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
};

export const handlePlaylist = async (
  query: {
    url?: string;
    referer?: string;
    origin?: string;
    source?: string;
    ua?: string;
    media?: string;
  },
  request: Request,
): Promise<Response> => {
  const playlistUrl = query.url;
  if (!playlistUrl) {
    return new Response(JSON.stringify({ error: "Missing 'url' parameter" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const invalidPlaylistRes = rejectInvalidUrl(playlistUrl);
  if (invalidPlaylistRes) return invalidPlaylistRes;

  try {
    const rewritten = await videoScraperService.getProxiedPlaylist(
      playlistUrl,
      query.referer,
      getRequestOrigin(request),
      request.signal,
      query.origin,
      query.source,
      query.ua,
      query.media,
    );
    return new Response(rewritten, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      },
    });
  } catch (e: any) {
    if (request.signal?.aborted || e.name === "AbortError") {
      return new Response(null, { status: 499 });
    }
    logger.warn(
      `Playlist 502 (media=${query.media || "video"}, ua=${(request.headers.get("user-agent") || "").slice(0, 60)}, err=${e?.message || "unknown"}) for: ${playlistUrl.slice(0, 120)}`,
      "Playlist",
    );
    return new Response(
      JSON.stringify({ error: e.message || "Failed to load playlist" }),
      {
        status: 502,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
};

export const handleProxyMpd = async (
  query: {
    url?: string;
    referer?: string;
    origin?: string;
    source?: string;
    ua?: string;
  },
  request: Request,
): Promise<Response> => {
  const mpdUrl = query.url;
  if (!mpdUrl) {
    return new Response(JSON.stringify({ error: "Missing 'url' parameter" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const invalidRes = rejectInvalidUrl(mpdUrl);
  if (invalidRes) return invalidRes;

  try {
    return await renderProxiedMpdResponse({
      mpdUrl,
      requestOrigin: getRequestOrigin(request),
      referer: query.referer,
      origin: query.origin,
      source: query.source,
      ua: query.ua,
      signal: request.signal,
    });
  } catch (e: any) {
    if (request.signal?.aborted || e.name === "AbortError") {
      return new Response(null, { status: 499 });
    }
    logger.warn(
      `ProxyMpd 502 (ua=${(request.headers.get("user-agent") || "").slice(0, 60)}, err=${e?.message || "unknown"}) for: ${mpdUrl.slice(0, 120)}`,
      "ProxyMpd",
    );
    return new Response(
      JSON.stringify({ error: e.message || "Failed to load DASH manifest" }),
      {
        status: 502,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
};
