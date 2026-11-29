import { CONFIG } from "../config";
import { logger } from "../logger";
import { videoScraperService } from "../services/videoScraper.service";
import { getHeader, getRequestOrigin } from "../utils/http";
import { proxyChunkUrl } from "../utils/m3u8";
import { rejectInvalidUrl } from "./helpers";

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

  const effectiveFallback = fallback && fallback !== url ? fallback : undefined;
  if (wantFresh && effectiveFallback) {
    videoScraperService.clearFallbackAlias(url, wantEmbed, server);
  }

  try {
    let effectiveUrl = url;
    let extracted;
    const aliasedFallback =
      !wantFresh && effectiveFallback
        ? videoScraperService.getFallbackAlias(url, wantEmbed, server)
        : undefined;

    if (aliasedFallback && aliasedFallback === effectiveFallback) {
      effectiveUrl = effectiveFallback;
      try {
        extracted = await videoScraperService.extractVideo(
          effectiveFallback,
          requestOrigin,
          wantEmbed,
          request.signal,
          wantFresh,
          server,
        );
        videoScraperService.promoteFallbackAlias(
          url,
          effectiveFallback,
          wantEmbed,
          server,
        );
      } catch (fallbackErr: any) {
        if (request.signal?.aborted || fallbackErr?.name === "AbortError") {
          throw fallbackErr;
        }
        videoScraperService.clearFallbackAlias(url, wantEmbed, server);
        logger.warn(
          `Cached fallback VOD failed for ${effectiveFallback} (${fallbackErr?.message}); retrying primary ${url}`,
          "ScrapeVideo",
        );
        effectiveUrl = url;
        extracted = await videoScraperService.extractVideo(
          url,
          requestOrigin,
          wantEmbed,
          request.signal,
          wantFresh,
          server,
        );
      }
    } else {
      try {
        extracted = await videoScraperService.extractVideo(
          url,
          requestOrigin,
          wantEmbed,
          request.signal,
          wantFresh,
          server,
        );
      } catch (primaryErr: any) {
        if (
          !effectiveFallback ||
          request.signal?.aborted ||
          primaryErr?.name === "AbortError"
        ) {
          throw primaryErr;
        }
        logger.warn(
          `Primary VOD scrape failed for ${url} (${primaryErr?.message}); trying fallback ${effectiveFallback}`,
          "ScrapeVideo",
        );
        const isPrimaryNotFound = Boolean(
          primaryErr?.message?.includes("No playable video source"),
        );
        const aliasTtlMs = isPrimaryNotFound
          ? CONFIG.VOD_CACHE_TTL_MS
          : Math.min(CONFIG.VOD_CACHE_TTL_MS, 15 * 60 * 1000);
        // Set a short provisional alias first so concurrent requests coalesce onto fallback
        // without pinning a failed fallback for hours if the caller disconnects mid-scrape.
        videoScraperService.setFallbackAlias(
          url,
          effectiveFallback,
          wantEmbed,
          server,
          aliasTtlMs,
          true,
        );
        effectiveUrl = effectiveFallback;
        try {
          extracted = await videoScraperService.extractVideo(
            effectiveFallback,
            requestOrigin,
            wantEmbed,
            request.signal,
            wantFresh,
            server,
          );
          videoScraperService.promoteFallbackAlias(
            url,
            effectiveFallback,
            wantEmbed,
            server,
          );
        } catch (fallbackErr: any) {
          if (!request.signal?.aborted && fallbackErr?.name !== "AbortError") {
            videoScraperService.clearFallbackAlias(url, wantEmbed, server);
          }
          throw fallbackErr;
        }
      }
    }

    const isM3u8 =
      extracted.video.format === "m3u8" ||
      extracted.video.url.toLowerCase().includes(".m3u8") ||
      Boolean(extracted.video.body?.trim().startsWith("#EXTM3U"));

    const isMpd = extracted.video.format === "mpd";
    const directStreamUrl = (() => {
      if (!wantProxy || isMpd) return extracted.video.url;
      const params = new URLSearchParams({ url: extracted.video.url });
      const ref = getHeader(extracted.video.headers, "referer") || effectiveUrl;
      const origin = getHeader(extracted.video.headers, "origin");
      const ua = getHeader(extracted.video.headers, "user-agent");
      if (ref) params.set("referer", ref);
      if (origin) params.set("origin", origin);
      if (ua) params.set("ua", ua);
      return proxyChunkUrl(requestOrigin, extracted.video.url, params.toString());
    })();

    const reqUa = (request.headers.get("user-agent") || "").slice(0, 60);

    if (wantJson) {
      const fallbackParam = fallback
        ? `&fallback=${encodeURIComponent(fallback)}`
        : "";
      const serverParam = server ? `&server=${encodeURIComponent(server)}` : "";
      const masterUrl = isM3u8
        ? `${requestOrigin}/scrape-video/master.m3u8?url=${encodeURIComponent(effectiveUrl)}${fallbackParam}${wantEmbed ? "&embed=true" : ""}${serverParam}`
        : undefined;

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
