import { CONFIG } from "../config";
import { logger } from "../logger";
import { CinejoyExtractor } from "../scraper/extractors/CinejoyExtractor";
import { scraperEngine, type RequestData } from "../scraper/ScraperEngine";
import { parseEmbedVideoIdentity } from "../utils/embedSubtitles";
import { extractMasterVideoMeta } from "../utils/hlsMedia";
import { withTimeoutSignal } from "../utils/http";
import { runCoalesced, type InFlightEntry } from "../utils/inFlight";
import {
  buildMasterPlaylistWithSubtitles,
  extractDurationFromMediaPlaylist,
  extractPlaylistDuration,
  flattenMasterChain,
  parseHlsSubtitleRenditions,
} from "../utils/m3u8";
import { isSubdlSubtitleUrl } from "../utils/subdl";
import {
  canonicalizeLanguageCode,
  filterTracksByLanguages,
  isWyzieSubtitleUrl,
  missingLanguages,
  type RawSubtitleCandidate,
  type SubtitleTrack,
} from "../utils/subtitles";
import { TtlCache } from "../utils/ttlCache";
import {
  playlistHarvesterService,
  type HarvestableVideoPayload,
} from "./playlistHarvester.service";
import { scraperService } from "./scraper.service";
import { subtitleService } from "./subtitle.service";

export interface VideoStreamInfo {
  url: string;
  format: "m3u8" | "mp4" | "mkv" | "webm" | "mpd";
  headers: Record<string, string>;
  body?: string;
}

export interface ExtractedVideoResult {
  video: VideoStreamInfo;
  duration?: number;
  subtitles: SubtitleTrack[];
  masterPlaylist?: string;
  extractedAt: number;
  fromCache?: boolean;
  isNotFound?: boolean;
}

interface CachedVideoPayload extends HarvestableVideoPayload {
  video: VideoStreamInfo;
  extractedAt: number;
  lastVerifiedAt?: number;
  isNotFound?: boolean;
  subCandidates?: RawSubtitleCandidate[];
}

/**
 * Orchestrates VOD scraping, caching, and master playlist synthesis,
 * delegating HLS variant harvesting to `playlistHarvesterService` and
 * subtitle discovery/sync to `subtitleService`.
 */
export class VideoScraperService {
  private videoCache = new TtlCache<CachedVideoPayload>(CONFIG.VOD_CACHE_TTL_MS);
  private inFlightScrapes = new Map<string, InFlightEntry<CachedVideoPayload>>();
  private inFlightRevalidations = new Map<string, InFlightEntry<boolean>>();

  invalidateCache(url: string): boolean {
    return this.videoCache.deletePrefix(`vod:${url}`, (payload) => {
      playlistHarvesterService.deleteVariantBodies(payload.variantUrls);
      return true;
    });
  }

  getDuration(url?: string): number | undefined {
    if (!url) return undefined;
    for (const suffix of ["", ":embed:true"]) {
      const payload = this.videoCache.get(`vod:${url}${suffix}`);
      if (payload?.duration && payload.duration > 0) {
        return payload.duration;
      }
    }
    const anyMatch = this.videoCache.findByPrefix(`vod:${url}`);
    if (anyMatch?.duration && anyMatch.duration > 0) {
      return anyMatch.duration;
    }
    return undefined;
  }

  getFirstPts(url?: string): number | undefined {
    if (!url) return undefined;
    for (const suffix of ["", ":embed:true"]) {
      const payload = this.videoCache.get(`vod:${url}${suffix}`);
      if (payload?.firstPts !== undefined && payload.firstPts >= 0) {
        return payload.firstPts;
      }
    }
    const anyMatch = this.videoCache.findByPrefix(`vod:${url}`);
    if (anyMatch?.firstPts !== undefined && anyMatch.firstPts >= 0) {
      return anyMatch.firstPts;
    }
    return undefined;
  }

  getSubtitleDuration(subUrl: string): number | undefined {
    return subtitleService.getSubtitleDuration(subUrl);
  }

  hasSubtitleSync(url: string, referer?: string): boolean {
    return subtitleService.hasSubtitleSync(url, referer);
  }

  isCalibrationPending(url: string, referer?: string): boolean {
    return subtitleService.isCalibrationPending(url, referer);
  }

  getSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    return subtitleService.getSubtitle(url, referer, userAgent, signal);
  }

  getProxiedPlaylist(
    playlistUrl: string,
    referer: string | undefined,
    requestOrigin: string,
    signal?: AbortSignal,
    origin?: string,
    source?: string,
    ua?: string,
  ): Promise<string> {
    return playlistHarvesterService.getProxiedPlaylist(
      playlistUrl,
      referer,
      requestOrigin,
      signal,
      origin,
      source,
      ua,
    );
  }

  private formatResult(
    payload: CachedVideoPayload,
    url: string,
    requestOrigin: string,
    fromCache: boolean = false,
  ): ExtractedVideoResult {
    const isHls =
      payload.video.format === "m3u8" ||
      payload.video.url.toLowerCase().includes(".m3u8") ||
      Boolean(payload.video.body?.trim().startsWith("#EXTM3U"));

    const subtitles = filterTracksByLanguages(
      subtitleService.normalizeCandidates(
        payload.subCandidates || [],
        requestOrigin,
        url,
      ),
      CONFIG.SUBTITLE_LANGUAGES,
    );

    const playlistSubs = subtitles
      .filter(
        (t) =>
          !t.isRendition &&
          t.format !== "m3u8" &&
          !/\.m3u8($|[?&])/i.test(t.url) &&
          (/\.(vtt|srt)($|[?&])|format=(vtt|srt)($|&)/i.test(t.url) ||
            isWyzieSubtitleUrl(t.url) ||
            isSubdlSubtitleUrl(t.url) ||
            t.format === "vtt" ||
            t.format === "srt"),
      )
      .map((t) => ({ ...t }));

    const forwardable = playlistHarvesterService.pickForwardableHeaders(
      payload.video.headers,
    );
    const cdnReferer = forwardable.referer || url;
    const cdnOriginParam = forwardable.origin
      ? `&origin=${encodeURIComponent(forwardable.origin)}`
      : "";
    const cdnSourceParam = `&source=${encodeURIComponent(url)}`;
    const cdnUaParam = forwardable["user-agent"]
      ? `&ua=${encodeURIComponent(forwardable["user-agent"])}`
      : "";

    let effectiveBody = payload.video.body || "";
    if (isHls && !effectiveBody.includes("#EXT-X-STREAM-INF")) {
      const topCached = playlistHarvesterService.getVariantBody(
        payload.video.url,
      );
      if (topCached && topCached.includes("#EXT-X-STREAM-INF")) {
        effectiveBody = topCached;
      }
    }
    if (isHls && effectiveBody.includes("#EXT-X-STREAM-INF")) {
      const flat = flattenMasterChain(
        effectiveBody,
        payload.video.url,
        (u) => playlistHarvesterService.getVariantBody(u),
      );
      if (flat) {
        effectiveBody = flat;
        logger.info(
          `Flattened nested master chain (${effectiveBody.split("#EXT-X-STREAM-INF").length - 1} variant(s)) for: ${payload.video.url.slice(0, 100)}`,
          "VideoScraperService",
        );
      }
    }

    if (isHls && playlistSubs.length > 0) {
      let durationSec = payload.duration || 0;
      if (durationSec <= 0) {
        durationSec = extractPlaylistDuration(
          effectiveBody,
          payload.video.url,
          (u) => playlistHarvesterService.getVariantBody(u),
        );
      }
      if (durationSec <= 0) {
        for (const variantUrl of payload.variantUrls || []) {
          const b = playlistHarvesterService.getVariantBody(variantUrl);
          if (b && b.includes("#EXTINF")) {
            const dur = extractDurationFromMediaPlaylist(b);
            if (dur > 0) {
              durationSec = dur;
              break;
            }
          }
        }
      }
      if (durationSec > 0) {
        const rounded = Math.round(durationSec);
        payload.duration = rounded;
        for (const t of subtitles) {
          t.proxyUrl += `&duration=${rounded}`;
        }
        for (const t of playlistSubs) {
          t.proxyUrl += `&duration=${rounded}`;
        }
      }
      if (
        payload.firstPts !== undefined &&
        Number.isFinite(payload.firstPts) &&
        payload.firstPts >= 0
      ) {
        const ptsParam = `&mpegts=${Math.round(payload.firstPts)}`;
        for (const t of subtitles) {
          t.proxyUrl += ptsParam;
        }
        for (const t of playlistSubs) {
          t.proxyUrl += ptsParam;
        }
      }
      for (const t of playlistSubs) {
        const q = t.proxyUrl.indexOf("?");
        const query = t.proxyUrl.slice(q + 1).replace(/\./g, "%2E");
        t.proxyUrl = `${t.proxyUrl
          .slice(0, q)
          .replace("/proxy-sub", "/proxy-sub/subs.m3u8")}?${query}`;
      }
    }

    const masterPlaylist = isHls
      ? buildMasterPlaylistWithSubtitles(payload.video.url, playlistSubs, {
          videoBody: effectiveBody,
          proxySegmentUrl: (targetUrl: string) =>
            `${requestOrigin}/playlist?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(cdnReferer)}${cdnOriginParam}${cdnSourceParam}${cdnUaParam}`,
          excludedVariantUrls: payload.unplayableVariantUrls,
        })
      : undefined;

    return {
      video: payload.video,
      duration: payload.duration,
      subtitles,
      masterPlaylist,
      extractedAt: payload.extractedAt,
      fromCache,
    };
  }

  async extractVideo(
    url: string,
    requestOrigin: string,
    isEmbed: boolean = false,
    signal?: AbortSignal,
    forceFresh: boolean = false,
    server?: string,
  ): Promise<ExtractedVideoResult> {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted", "AbortError");
    }

    const cacheKey = `vod:${url}${isEmbed ? ":embed:true" : ""}${server ? `:server:${server}` : ""}`;

    if (!forceFresh) {
      const cached = this.videoCache.get(cacheKey);
      if (cached) {
        if (cached.isNotFound) {
          throw new Error("No playable video source found on page");
        }
        const revalidateMs = CinejoyExtractor.canHandle(url)
          ? Math.max(CONFIG.STREAM_REVALIDATE_MS, 10 * 60 * 1000)
          : CONFIG.STREAM_REVALIDATE_MS;
        const lastCheck = cached.lastVerifiedAt ?? cached.extractedAt;
        const needsRevalidate = Date.now() - lastCheck >= revalidateMs;
        const isAlive = !needsRevalidate
          ? true
          : await runCoalesced(
              this.inFlightRevalidations,
              cacheKey,
              (checkSignal) =>
                playlistHarvesterService.isPayloadAlive(
                  cached.video,
                  lastCheck,
                  checkSignal,
                  revalidateMs,
                ),
              signal,
            );
        if (isAlive) {
          if (needsRevalidate) {
            cached.lastVerifiedAt = Date.now();
          }
          subtitleService.maybeRetryCalibration(
            cacheKey,
            url,
            cached.subCandidates,
            {
              videoHeaders: cached.video.headers,
              videoUrl: cached.video.url,
              videoBody: cached.video.body,
              firstPts: cached.firstPts,
              duration: cached.duration,
              unplayableVariantUrls: cached.unplayableVariantUrls,
            },
          );
          if (cached.video.headers?.cookie) {
            scraperService.cacheCookie(url, cached.video.url, cached.video.headers);
          }
          return this.formatResult(cached, url, requestOrigin, true);
        }
        playlistHarvesterService.deleteVariantBodies(cached.variantUrls);
        this.videoCache.delete(cacheKey);
        logger.info(
          `Cached stream for ${url} has dead tokens; re-scraping fresh`,
          "VideoScraperService",
        );
      }
    }

    const payload = await runCoalesced(
      this.inFlightScrapes,
      cacheKey,
      (scrapeSignal) =>
        this.doExtractVideo(url, cacheKey, isEmbed, scrapeSignal, server),
      signal,
      () =>
        logger.info(
          `Coalescing concurrent VOD request for: ${url}`,
          "VideoScraperService",
        ),
    );
    return this.formatResult(payload, url, requestOrigin, false);
  }

  private async doExtractVideo(
    url: string,
    cacheKey: string,
    isEmbed: boolean,
    signal?: AbortSignal,
    server?: string,
  ): Promise<CachedVideoPayload> {
    logger.info(
      `Scraping VOD for: ${url}${server ? " (server: " + server + ")" : ""}`,
      "VideoScraperService",
    );

    const identity = parseEmbedVideoIdentity(url);
    const vdrkProbe = identity
      ? subtitleService
          .probeVdrkSubtitleCache(url, signal, CONFIG.SUBTITLE_LANGUAGES)
          .catch(() => [] as RawSubtitleCandidate[])
      : null;

    let videoReq: RequestData | null = null;
    if (CinejoyExtractor.canHandle(url)) {
      try {
        const extracted = await CinejoyExtractor.extract(url, signal);
        videoReq = {
          url: extracted.url,
          method: "GET",
          headers: extracted.headers ?? {},
          resource_type: "media",
          post_data: null,
          body: extracted.body,
        };
      } catch (e) {
        if (signal?.aborted) {
          throw new DOMException("The operation was aborted", "AbortError");
        }
        logger.warn(
          `Cinejoy extractor failed for ${url}: ${(e as Error).message}`,
          "VideoScraperService",
        );
      }
    } else {
      videoReq = await scraperEngine.collectVideo(
        url,
        CONFIG.SCRAPER.DEFAULT_TIMEOUT / 1000,
        isEmbed,
        signal,
        server,
      );
    }

    if (!videoReq) {
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      this.videoCache.set(
        cacheKey,
        {
          video: { url: "", format: "m3u8", headers: {} },
          extractedAt: Date.now(),
          isNotFound: true,
        },
        30000,
      );
      throw new Error("No playable video source found on page");
    }

    let format: "m3u8" | "mp4" | "mkv" | "webm" | "mpd" = "m3u8";
    const vLower = videoReq.url.toLowerCase();
    if (vLower.includes(".mkv") || vLower.includes("video/x-matroska")) {
      format = "mkv";
    } else if (vLower.includes(".mpd") || vLower.includes("dash+xml")) {
      format = "mpd";
    } else if (vLower.includes(".mp4") || vLower.includes("video/mp4")) {
      format = "mp4";
    } else if (vLower.includes(".webm") || vLower.includes("video/webm")) {
      format = "webm";
    }

    let payload: CachedVideoPayload = {
      video: {
        url: videoReq.url,
        format,
        headers: videoReq.headers,
        body: videoReq.body,
      },
      extractedAt: Date.now(),
    };

    if (videoReq.subtitles && videoReq.subtitles.length > 0) {
      payload.subCandidates = videoReq.subtitles.map((s) => ({
        url: s.url,
        label: s.label,
        language: s.language,
        format: s.format,
        isDefault: s.isDefault,
      }));
      logger.info(
        `Captured ${videoReq.subtitles.length} subtitle track(s) from page/player for: ${url}`,
        "VideoScraperService",
      );
    }

    if (format === "m3u8" && videoReq.body?.includes("#EXT-X-MEDIA")) {
      try {
        const renditions = parseHlsSubtitleRenditions(videoReq.body, videoReq.url);
        if (renditions.length > 0) {
          payload.subCandidates = [
            ...(payload.subCandidates || []),
            ...renditions,
          ];
          logger.info(
            `Parsed ${renditions.length} subtitle rendition(s) from HLS master for: ${url}`,
            "VideoScraperService",
          );
        }
      } catch (_) {}
    }

    const mergeVdrkAfterNative = (vdrkList: RawSubtitleCandidate[]) => {
      if (vdrkList.length === 0) return;
      const existingLangs = new Set(
        (payload.subCandidates || [])
          .map((c) => canonicalizeLanguageCode(c.language || c.label))
          .filter(Boolean),
      );
      const extraVdrk = vdrkList.filter((v) => {
        const code = canonicalizeLanguageCode(v.language || v.label);
        return !code || !existingLangs.has(code);
      });
      if (extraVdrk.length > 0) {
        payload.subCandidates = [...(payload.subCandidates || []), ...extraVdrk];
      }
    };

    const masterMeta =
      format === "m3u8" && payload.video.body
        ? extractMasterVideoMeta(payload.video.body)
        : {};
    if (masterMeta.frameRate) {
      payload.frameRate = masterMeta.frameRate;
    }

    const discoverSubtitles = async (): Promise<void> => {
      if (vdrkProbe) {
        try {
          let capped = false;
          const vdrkCandidates = await Promise.race([
            vdrkProbe,
            Bun.sleep(3000).then(() => {
              capped = true;
              return [] as RawSubtitleCandidate[];
            }),
          ]);
          if (vdrkCandidates.length > 0) {
            mergeVdrkAfterNative(vdrkCandidates);
            logger.info(
              `vdrk caption cache: ${vdrkCandidates.length} track(s) (${vdrkCandidates.map((c) => c.language).join(",")}) for: ${url}`,
              "VideoScraperService",
            );
          }
          if (capped) {
            void vdrkProbe.then((late) => {
              if (late.length === 0) return;
              mergeVdrkAfterNative(late);
              subtitleService.prefetchDefaultSubtitles(late, url);
              logger.info(
                `vdrk caption cache (late): +${late.length} track(s) merged into cached payload for: ${url}`,
                "VideoScraperService",
              );
            });
          }
        } catch (_) {}
      }

      if (CONFIG.WYZIE_API_KEY && identity) {
        const missing = missingLanguages(
          CONFIG.SUBTITLE_LANGUAGES,
          payload.subCandidates || [],
        );
        if (missing.length > 0) {
          try {
            const wyzieCandidates = await subtitleService.probeWyzieSubtitles(
              identity,
              missing,
              signal,
              masterMeta.frameRate ?? payload.frameRate,
            );
            if (wyzieCandidates.length > 0) {
              payload.subCandidates = [
                ...(payload.subCandidates || []),
                ...wyzieCandidates,
              ];
            }
          } catch (e) {
            logger.warn(
              `Wyzie probe error for ${url}: ${(e as Error).message}`,
              "VideoScraperService",
            );
          }
        }
      }

      if (CONFIG.SUBDL_API_KEY && identity) {
        const stillMissing = missingLanguages(
          CONFIG.SUBTITLE_LANGUAGES,
          payload.subCandidates || [],
        );
        if (stillMissing.length > 0) {
          try {
            const subdlCandidates = await subtitleService.probeSubdlSubtitles(
              identity,
              stillMissing,
              signal,
              masterMeta.frameRate ?? payload.frameRate,
            );
            if (subdlCandidates.length > 0) {
              payload.subCandidates = [
                ...(payload.subCandidates || []),
                ...subdlCandidates,
              ];
            }
          } catch (e) {
            logger.warn(
              `Subdl probe error for ${url}: ${(e as Error).message}`,
              "VideoScraperService",
            );
          }
        }
      }

      if (payload.subCandidates && payload.subCandidates.length > 0) {
        subtitleService.prefetchDefaultSubtitles(payload.subCandidates, url);
      }
    };

    if (format === "m3u8") {
      const [, initialHarvested] = await Promise.all([
        discoverSubtitles(),
        playlistHarvesterService.harvestVariantPlaylists(payload, signal, {
          probePts: true,
        }),
      ]);
      let harvested = initialHarvested;
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      if (
        harvested === 0 &&
        !server &&
        (videoReq.hasServerMenu || url.includes("vidnest.fun"))
      ) {
        const fallbackServers = ["alfa", "prime", "lamda"];
        const recoveryDeadline = Date.now() + 45_000;
        for (const altServer of fallbackServers) {
          const remainingMs = recoveryDeadline - Date.now();
          if (signal?.aborted || remainingMs <= 1000) break;
          logger.warn(
            `Primary server stream variants failed harvest (unplayable); attempting fallback server "${altServer}" for: ${url}`,
            "VideoScraperService",
          );
          try {
            const recoverySignal = withTimeoutSignal(remainingMs, signal);
            const altVideoReq = await scraperEngine.collectVideo(
              url,
              Math.min(
                CONFIG.SCRAPER.DEFAULT_TIMEOUT / 1000,
                Math.ceil(remainingMs / 1000),
              ),
              isEmbed,
              recoverySignal,
              altServer,
            );
            if (altVideoReq && altVideoReq.url !== payload.video.url) {
              const altPayload: CachedVideoPayload = {
                video: {
                  url: altVideoReq.url,
                  format: "m3u8",
                  headers: altVideoReq.headers,
                  body: altVideoReq.body,
                },
                extractedAt: Date.now(),
                subCandidates: payload.subCandidates,
              };
              const altHarvested =
                await playlistHarvesterService.harvestVariantPlaylists(
                  altPayload,
                  recoverySignal,
                  { probePts: true },
                );
              if (altHarvested > 0) {
                payload = altPayload;
                harvested = altHarvested;
                logger.info(
                  `Successfully recovered with fallback server "${altServer}" (${altHarvested} playlist(s) harvested) for: ${url}`,
                  "VideoScraperService",
                );
                break;
              }
            }
          } catch (_) {}
        }
      }

      if (signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      if (harvested === 0) {
        this.videoCache.set(
          cacheKey,
          {
            video: { url: "", format: "m3u8", headers: {} },
            extractedAt: Date.now(),
            isNotFound: true,
          },
          30000,
        );
        throw new Error("No playable video source found on page");
      }
    } else {
      await discoverSubtitles();
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
    }

    if (format === "m3u8" && payload.subCandidates && payload.subCandidates.length > 0) {
      subtitleService.calibrateWyzieSubtitles(payload.subCandidates, url, {
        videoHeaders: payload.video.headers,
        videoUrl: payload.video.url,
        videoBody: payload.video.body,
        firstPts: payload.firstPts,
        duration: payload.duration,
        unplayableVariantUrls: payload.unplayableVariantUrls,
      });
    }

    scraperService.cacheCookie(url, payload.video.url, payload.video.headers);
    this.videoCache.set(cacheKey, payload, CONFIG.VOD_CACHE_TTL_MS);
    return payload;
  }
}

export const videoScraperService = new VideoScraperService();
