import { CONFIG, getSubtitleLanguagePriority } from "../config";
import { logger } from "../logger";
import { scraperEngine } from "../scraper/ScraperEngine";
import { parseEmbedVideoIdentity } from "../utils/embedSubtitles";
import { extractMasterVideoMeta } from "../utils/hlsMedia";
import { DEFAULT_USER_AGENT, smartFetch, withTimeoutSignal } from "../utils/http";
import { runCoalesced, type InFlightEntry } from "../utils/inFlight";
import {
  buildMasterPlaylistWithSubtitles,
  extractDurationFromMediaPlaylist,
  extractFirstSegmentUrl,
  extractPlaylistDuration,
  flattenMasterChain,
  parseHlsSubtitleRenditions,
} from "../utils/m3u8";
import { isSubdlSubtitleUrl } from "../utils/subdl";
import {
  canonicalizeLanguageCode,
  filterTracksByLanguages,
  inferLanguageFromUrl,
  isVdrkSubtitleUrl,
  isWyzieSubtitleUrl,
  languageDisplayName,
  missingLanguages,
  scoreSubtitleRelease,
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
  identityUrl?: string;
  subCandidates?: RawSubtitleCandidate[];
  unplayableSubtitleUrls?: Set<string>;
  directSubtitleUrls?: Set<string>;
}

function decodeSubtitleUrlHint(rawUrl: string): string {
  try {
    const pathname = new URL(rawUrl).pathname;
    const lastSeg = pathname.split("/").filter(Boolean).pop() || "";
    if (/^[A-Za-z0-9_-]{24,}$/.test(lastSeg)) {
      const b64 = lastSeg.replace(/-/g, "+").replace(/_/g, "/");
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      if (/[\x20-\x7e]{10,}/.test(decoded)) {
        return `${rawUrl} ${decoded}`;
      }
    }
  } catch {}
  return rawUrl;
}

type CapturedSubItem = {
  url: string;
  label?: string;
  language?: string;
  format?: "vtt" | "srt";
  isDefault?: boolean;
};

function dedupeCapturedSubtitles(subs: CapturedSubItem[]): RawSubtitleCandidate[] {
  const byLang = new Map<
    string,
    Array<{
      item: CapturedSubItem;
      inferredLabel?: string;
      score: number;
      index: number;
    }>
  >();
  const unknowns: CapturedSubItem[] = [];
  const seenUnknownUrls = new Set<string>();

  for (let i = 0; i < subs.length; i++) {
    const s = subs[i]!;
    const decodedHint = decodeSubtitleUrlHint(s.url);
    let code = canonicalizeLanguageCode(s.language || s.label);
    let inferredLabel: string | undefined;

    if (!code) {
      const fromUrl = inferLanguageFromUrl(s.url);
      if (fromUrl) {
        code = fromUrl.code;
        inferredLabel = fromUrl.label;
      } else if (decodedHint !== s.url) {
        const decodedTail = decodedHint.slice(s.url.length + 1);
        const tokenMatch = decodedTail.match(/[._-]([a-z]{2,3})\.(?:vtt|srt)\s*$/i);
        const token = tokenMatch?.[1];
        const label = token ? languageDisplayName(token) : undefined;
        if (token && label) {
          code = canonicalizeLanguageCode(token);
          inferredLabel = label;
        }
      }
    }

    if (!code) {
      if (!seenUnknownUrls.has(s.url) && unknowns.length < 3) {
        seenUnknownUrls.add(s.url);
        unknowns.push(s);
      }
      continue;
    }

    const hint = `${s.label || ""} ${decodedHint}`;
    const score = scoreSubtitleRelease({
      release: hint,
      url: s.url,
      format: s.format,
      isExactLanguage: true,
    });
    const bucket = byLang.get(code) ?? [];
    bucket.push({ item: s, inferredLabel, score, index: i });
    byLang.set(code, bucket);
  }

  const out: RawSubtitleCandidate[] = [];
  for (const [code, bucket] of byLang.entries()) {
    bucket.sort((a, b) => b.score - a.score || a.index - b.index);
    const winner = bucket[0]!;
    const isDefault = bucket.some((entry) => entry.item.isDefault);
    const backupUrls: string[] = [];
    const seenBackup = new Set<string>([winner.item.url]);
    for (let i = 1; i < bucket.length && backupUrls.length < 3; i++) {
      const backupUrl = bucket[i]!.item.url;
      if (!seenBackup.has(backupUrl)) {
        seenBackup.add(backupUrl);
        backupUrls.push(backupUrl);
      }
    }
    out.push({
      url: winner.item.url,
      label: winner.item.label || winner.inferredLabel,
      language: winner.item.language || code,
      format: winner.item.format,
      isDefault,
      ...(backupUrls.length > 0 ? { backupUrls } : {}),
    });
  }

  for (const u of unknowns) {
    out.push({
      url: u.url,
      label: u.label,
      language: u.language,
      format: u.format,
      isDefault: u.isDefault,
    });
  }
  return out;
}

function pruneDroppedSubtitles(
  payload: CachedVideoPayload,
  dropped: RawSubtitleCandidate[],
  formatWarning: (count: number) => string,
): void {
  if (dropped.length === 0 || !payload.subCandidates) return;
  const droppedSet = new Set(dropped.map((d) => d.url));
  payload.subCandidates = payload.subCandidates.filter(
    (c) => !droppedSet.has(c.url),
  );
  logger.warn(formatWarning(dropped.length), "VideoScraperService");
}

function extractInitialSubCandidates(
  req: { url: string; body?: string; subtitles?: CapturedSubItem[] },
  isM3u8: boolean,
  logUrl?: string,
): RawSubtitleCandidate[] | undefined {
  const candidates: RawSubtitleCandidate[] = [];
  if (req.subtitles && req.subtitles.length > 0) {
    const deduped = dedupeCapturedSubtitles(req.subtitles);
    candidates.push(...deduped);
    if (logUrl) {
      logger.info(
        `Captured ${req.subtitles.length} subtitle track(s) (${deduped.length} deduplicated) from page/player for: ${logUrl}`,
        "VideoScraperService",
      );
    }
  }

  if (isM3u8 && req.body?.includes("#EXT-X-MEDIA")) {
    try {
      const renditions = parseHlsSubtitleRenditions(req.body, req.url);
      if (renditions.length > 0) {
        candidates.push(...renditions);
        if (logUrl) {
          logger.info(
            `Parsed ${renditions.length} subtitle rendition(s) from HLS master for: ${logUrl}`,
            "VideoScraperService",
          );
        }
      }
    } catch (_) {}
  }

  return candidates.length > 0 ? candidates : undefined;
}

async function waitWithCap(
  work: Promise<unknown>,
  capMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (capMs <= 0 || signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      work.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, capMs);
        if (signal) {
          onAbort = () => resolve();
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Orchestrates VOD scraping, caching, and master playlist synthesis,
 * delegating HLS variant harvesting to `playlistHarvesterService` and
 * subtitle discovery/sync to `subtitleService`.
 */
export class VideoScraperService {
  private videoCache = new TtlCache<CachedVideoPayload>(CONFIG.VOD_CACHE_TTL_MS);
  private fallbackAliasCache = new TtlCache<{
    fallbackUrl: string;
    provisional?: boolean;
    promotedTtlMs: number;
  }>(CONFIG.VOD_CACHE_TTL_MS);
  private inFlightScrapes = new Map<string, InFlightEntry<CachedVideoPayload>>();
  private inFlightRevalidations = new Map<string, InFlightEntry<boolean>>();

  private buildVodCacheKey(
    url: string,
    isEmbed: boolean = false,
    server?: string,
  ): string {
    return `vod:${url}${isEmbed ? ":embed:true" : ""}${server ? `:server:${server}` : ""}`;
  }

  getFallbackAlias(
    primaryUrl: string,
    isEmbed: boolean = false,
    server?: string,
  ): string | undefined {
    return this.fallbackAliasCache.get(
      this.buildVodCacheKey(primaryUrl, isEmbed, server),
    )?.fallbackUrl;
  }

  setFallbackAlias(
    primaryUrl: string,
    fallbackUrl: string,
    isEmbed: boolean = false,
    server?: string,
    ttlMs: number = CONFIG.VOD_CACHE_TTL_MS,
    provisional: boolean = false,
  ): void {
    if (!primaryUrl || !fallbackUrl || primaryUrl === fallbackUrl) return;
    const effectiveTtlMs = provisional ? Math.min(ttlMs, 60_000) : ttlMs;
    this.fallbackAliasCache.set(
      this.buildVodCacheKey(primaryUrl, isEmbed, server),
      { fallbackUrl, provisional, promotedTtlMs: ttlMs },
      effectiveTtlMs,
    );
  }

  promoteFallbackAlias(
    primaryUrl: string,
    fallbackUrl: string,
    isEmbed: boolean = false,
    server?: string,
  ): void {
    const entry = this.fallbackAliasCache.get(
      this.buildVodCacheKey(primaryUrl, isEmbed, server),
    );
    if (entry && entry.fallbackUrl === fallbackUrl && entry.provisional) {
      this.setFallbackAlias(
        primaryUrl,
        fallbackUrl,
        isEmbed,
        server,
        entry.promotedTtlMs,
        false,
      );
    }
  }

  clearFallbackAlias(
    primaryUrl: string,
    isEmbed: boolean = false,
    server?: string,
  ): void {
    this.fallbackAliasCache.delete(
      this.buildVodCacheKey(primaryUrl, isEmbed, server),
    );
  }

  private matchesVodUrlKey(key: string, url: string): boolean {
    const exact = `vod:${url}`;
    return (
      key === exact ||
      key.startsWith(`${exact}:embed:`) ||
      key.startsWith(`${exact}:server:`)
    );
  }

  invalidateCache(url: string): boolean {
    const deletedVideo = this.videoCache.deletePrefix(
      `vod:${url}`,
      (payload, key) => {
        if (!this.matchesVodUrlKey(key, url)) return false;
        playlistHarvesterService.deleteVariantBodies(payload.variantUrls);
        return true;
      },
    );
    const deletedPrimaryAlias = this.fallbackAliasCache.deletePrefix(
      `vod:${url}`,
      (_entry, key) => this.matchesVodUrlKey(key, url),
    );
    const deletedTargetAlias = this.fallbackAliasCache.deletePrefix(
      "vod:",
      (entry) => entry.fallbackUrl === url,
    );
    return deletedVideo || deletedPrimaryAlias || deletedTargetAlias;
  }

  getDuration(url?: string): number | undefined {
    if (!url) return undefined;
    for (const suffix of ["", ":embed:true"]) {
      const payload = this.videoCache.get(`vod:${url}${suffix}`);
      if (payload?.duration && payload.duration > 0) {
        return payload.duration;
      }
    }
    const anyMatch = this.videoCache.findByPrefix(
      `vod:${url}`,
      (payload, key) =>
        this.matchesVodUrlKey(key, url) &&
        Boolean(payload.duration && payload.duration > 0),
    );
    return anyMatch?.duration;
  }

  getFirstPts(url?: string): number | undefined {
    if (!url) return undefined;
    for (const suffix of ["", ":embed:true"]) {
      const payload = this.videoCache.get(`vod:${url}${suffix}`);
      if (payload?.firstPts !== undefined && payload.firstPts >= 0) {
        return payload.firstPts;
      }
    }
    const anyMatch = this.videoCache.findByPrefix(
      `vod:${url}`,
      (payload, key) =>
        this.matchesVodUrlKey(key, url) &&
        payload.firstPts !== undefined &&
        payload.firstPts >= 0,
    );
    return anyMatch?.firstPts;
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
    media?: string,
  ): Promise<string> {
    return playlistHarvesterService.getProxiedPlaylist(
      playlistUrl,
      referer,
      requestOrigin,
      signal,
      origin,
      source,
      ua,
      media,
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

    const durationParam =
      payload.duration && payload.duration > 0
        ? `&duration=${Math.round(payload.duration)}`
        : "";
    const ptsParam =
      payload.firstPts !== undefined &&
      Number.isFinite(payload.firstPts) &&
      payload.firstPts >= 0
        ? `&mpegts=${Math.round(payload.firstPts)}`
        : "";

    const masterPlaylist = isHls
      ? buildMasterPlaylistWithSubtitles(payload.video.url, playlistSubs, {
          videoBody: effectiveBody,
          proxySegmentUrl: (targetUrl: string) =>
            `${requestOrigin}/playlist?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(cdnReferer)}${cdnOriginParam}${cdnSourceParam}${cdnUaParam}`,
          proxyAudioUrl: (targetUrl: string) =>
            `${requestOrigin}/playlist?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(cdnReferer)}${cdnOriginParam}${cdnSourceParam}${cdnUaParam}&media=audio`,
          proxySubtitleUrl: (targetUrl: string) => {
            const params = new URLSearchParams({ url: targetUrl, referer: url });
            const q = `${params.toString()}${durationParam}${ptsParam}`.replace(/\./g, "%2E");
            return `${requestOrigin}/proxy-sub/subs.m3u8?${q}`;
          },
          proxySubtitlePlaylistUrl: (targetUrl: string) => {
            const params = new URLSearchParams({
              url: targetUrl,
              referer: cdnReferer,
            });
            if (forwardable.origin) params.set("origin", forwardable.origin);
            params.set("source", url);
            if (forwardable["user-agent"]) params.set("ua", forwardable["user-agent"]);
            params.set("media", "sub");
            return `${requestOrigin}/playlist/subs.m3u8?${params.toString().replace(/\./g, "%2E")}`;
          },
          excludedVariantUrls: payload.unplayableVariantUrls,
          excludedSubtitleUrls: payload.unplayableSubtitleUrls,
          directSubtitleUrls: payload.directSubtitleUrls,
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
    identityHintUrl?: string,
  ): Promise<ExtractedVideoResult> {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted", "AbortError");
    }

    const cacheKey = this.buildVodCacheKey(url, isEmbed, server);

    if (!forceFresh) {
      const cached = this.videoCache.get(cacheKey);
      if (cached) {
        if (cached.isNotFound) {
          throw new Error("No playable video source found on page");
        }
        const revalidateMs = CONFIG.STREAM_REVALIDATE_MS;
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
          const resolvedIdentityUrl =
            cached.identityUrl ||
            (identityHintUrl && parseEmbedVideoIdentity(identityHintUrl)
              ? identityHintUrl
              : undefined);
          if (!cached.identityUrl && resolvedIdentityUrl) {
            cached.identityUrl = resolvedIdentityUrl;
          }
          if (
            CONFIG.SUBTITLE_READY_WAIT_MS > 0 &&
            cached.subCandidates &&
            cached.subCandidates.length > 0 &&
            subtitleService.hasUncachedDirectSubtitles(cached.subCandidates) &&
            !signal?.aborted
          ) {
            const { dropped } =
              await subtitleService.verifyAndLoadDirectSubtitles(
                cached.subCandidates,
                url,
                signal,
                { waitTimeoutMs: CONFIG.SUBTITLE_READY_WAIT_MS },
              );
            pruneDroppedSubtitles(
              cached,
              dropped,
              (count) => `Cached subtitle became unplayable (${count} dropped) for: ${url}`,
            );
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
              identityUrl: resolvedIdentityUrl,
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
        this.doExtractVideo(
          url,
          cacheKey,
          isEmbed,
          scrapeSignal,
          server,
          identityHintUrl,
        ),
      signal,
      () =>
        logger.info(
          `Coalescing concurrent VOD request for: ${url}`,
          "VideoScraperService",
        ),
      { abortGraceMs: CONFIG.VOD_SCRAPE_ABORT_GRACE_MS },
    );
    return this.formatResult(payload, url, requestOrigin, false);
  }

  private async doExtractVideo(
    url: string,
    cacheKey: string,
    isEmbed: boolean,
    signal?: AbortSignal,
    server?: string,
    identityHintUrl?: string,
  ): Promise<CachedVideoPayload> {
    logger.info(
      `Scraping VOD for: ${url}${server ? " (server: " + server + ")" : ""}`,
      "VideoScraperService",
    );

    const identityUrl = parseEmbedVideoIdentity(url)
      ? url
      : identityHintUrl && parseEmbedVideoIdentity(identityHintUrl)
        ? identityHintUrl
        : url;
    const identity = parseEmbedVideoIdentity(identityUrl);
    const earlyQueriedWyzieLangs = new Set<string>();
    const earlyQueriedSubdlLangs = new Set<string>();
    type EarlyExternalResult = {
      wyzie: RawSubtitleCandidate[];
      subdl: RawSubtitleCandidate[];
    };
    let vdrkProbe: Promise<RawSubtitleCandidate[]> | null = null;
    let earlyExternalProbe: Promise<EarlyExternalResult> | null = null;

    if (identity) {
      vdrkProbe = subtitleService
        .probeVdrkSubtitleCache(identityUrl, signal, CONFIG.SUBTITLE_LANGUAGES)
        .catch(() => [] as RawSubtitleCandidate[]);

      // Speculatively query Wyzie/Subdl and prefetch subtitles while Chromium runs
      // so ready VTT tracks are in memory before /scrape-video returns.
      earlyExternalProbe = vdrkProbe
        .then(async (vdrkList): Promise<EarlyExternalResult> => {
          if (signal?.aborted) {
            return { wyzie: [], subdl: [] };
          }
          if (vdrkList.length > 0) {
            void subtitleService.prefetchDefaultSubtitles(vdrkList, url, signal);
          }
          let wyzie: RawSubtitleCandidate[] = [];
          const missingAfterVdrk = missingLanguages(
            CONFIG.SUBTITLE_LANGUAGES,
            vdrkList,
          );
          if (CONFIG.WYZIE_API_KEY && missingAfterVdrk.length > 0) {
            for (const l of missingAfterVdrk) earlyQueriedWyzieLangs.add(l);
            try {
              wyzie = await subtitleService.probeWyzieSubtitles(
                identity,
                missingAfterVdrk,
                signal,
              );
              if (wyzie.length > 0) {
                void subtitleService.prefetchDefaultSubtitles(wyzie, url, signal);
              }
            } catch (e) {
              logger.warn(
                `Wyzie probe error for ${url}: ${(e as Error).message}`,
                "VideoScraperService",
              );
            }
          }
          let subdl: RawSubtitleCandidate[] = [];
          const missingAfterWyzie = missingLanguages(
            CONFIG.SUBTITLE_LANGUAGES,
            [...vdrkList, ...wyzie],
          );
          if (CONFIG.SUBDL_API_KEY && missingAfterWyzie.length > 0) {
            for (const l of missingAfterWyzie) earlyQueriedSubdlLangs.add(l);
            try {
              subdl = await subtitleService.probeSubdlSubtitles(
                identity,
                missingAfterWyzie,
                signal,
              );
              if (subdl.length > 0) {
                void subtitleService.prefetchDefaultSubtitles(subdl, url, signal);
              }
            } catch (e) {
              logger.warn(
                `Subdl probe error for ${url}: ${(e as Error).message}`,
                "VideoScraperService",
              );
            }
          }
          return { wyzie, subdl };
        })
        .catch(() => ({ wyzie: [], subdl: [] }));
    }

    const videoReq = await scraperEngine.collectVideo(
      url,
      CONFIG.SCRAPER.DEFAULT_TIMEOUT / 1000,
      isEmbed,
      signal,
      server,
    );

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
      ...(identity ? { identityUrl } : {}),
    };

    const initialSubCandidates = extractInitialSubCandidates(
      videoReq,
      format === "m3u8",
      url,
    );
    if (initialSubCandidates) {
      payload.subCandidates = initialSubCandidates;
    }

    const mergeVdrkAfterNative = (
      vdrkList: RawSubtitleCandidate[],
      targetPayload: CachedVideoPayload = payload,
    ) => {
      if (vdrkList.length === 0) return;
      const existingLangs = new Set(
        (targetPayload.subCandidates || [])
          .map((c) => canonicalizeLanguageCode(c.language || c.label))
          .filter(Boolean),
      );
      const extraVdrk = vdrkList.filter((v) => {
        const code = canonicalizeLanguageCode(v.language || v.label);
        return !code || !existingLangs.has(code);
      });
      if (extraVdrk.length > 0) {
        targetPayload.subCandidates = [
          ...(targetPayload.subCandidates || []),
          ...extraVdrk,
        ];
      }
    };

    const masterMeta =
      format === "m3u8" && payload.video.body
        ? extractMasterVideoMeta(payload.video.body)
        : {};
    if (masterMeta.frameRate) {
      payload.frameRate = masterMeta.frameRate;
    }

    const pickRenditionsToProbe = (
      candidates: RawSubtitleCandidate[],
    ): RawSubtitleCandidate[] => {
      const configuredOrder = getSubtitleLanguagePriority();
      const priorityRank = (c: RawSubtitleCandidate): number => {
        const code = canonicalizeLanguageCode(c.language || c.label);
        const idx = code ? configuredOrder.indexOf(code) : -1;
        return idx >= 0 ? idx : configuredOrder.length;
      };
      const sorted = candidates
        .map((c, index) => ({ c, index, rank: priorityRank(c) }))
        .sort((a, b) => a.rank - b.rank || a.index - b.index);

      const picked: RawSubtitleCandidate[] = [];
      const perLangCount = new Map<string, number>();
      for (const { c } of sorted) {
        if (picked.length >= 6) break;
        const code = canonicalizeLanguageCode(c.language || c.label) || "__unknown";
        const count = perLangCount.get(code) ?? 0;
        if (count >= 2) continue;
        perLangCount.set(code, count + 1);
        picked.push(c);
      }
      return picked;
    };

    const probeUpstreamSubtitles = async (
      targetPayload: CachedVideoPayload = payload,
      probeSignal: AbortSignal | undefined = signal,
    ): Promise<void> => {
      const renditions = (targetPayload.subCandidates || []).filter((c) => {
        if (!c.isRendition) return false;
        if (CONFIG.SUBTITLE_LANGUAGES === "*" || CONFIG.SUBTITLE_LANGUAGES.length === 0) {
          return true;
        }
        const code = canonicalizeLanguageCode(c.language || c.label);
        return !code || CONFIG.SUBTITLE_LANGUAGES.includes(code);
      });
      if (renditions.length === 0) return;

      const selected = pickRenditionsToProbe(renditions);
      const forwardable = playlistHarvesterService.pickForwardableHeaders(
        targetPayload.video.headers,
      );
      const baseHeaders: Record<string, string> = { ...forwardable };
      if (!baseHeaders["user-agent"]) baseHeaders["user-agent"] = DEFAULT_USER_AGENT;
      if (!baseHeaders["referer"]) baseHeaders["referer"] = url;

      const deadSubUrls = new Set<string>();
      const directSubUrls = new Set<string>();
      const MAX_PROBE_BODY_BYTES = 262144;

      const fetchWith403Fallback = async (
        targetUrl: string,
        reqHeaders: Record<string, string>,
        timeoutMs: number,
      ): Promise<Response> => {
        let res = await smartFetch(targetUrl, {
          headers: reqHeaders,
          signal: withTimeoutSignal(timeoutMs, probeSignal),
        });
        if (res.status === 403 && reqHeaders["referer"]) {
          res.body?.cancel().catch(() => {});
          const noRef = { ...reqHeaders };
          delete noRef["referer"];
          res = await smartFetch(targetUrl, {
            headers: noRef,
            signal: withTimeoutSignal(timeoutMs, probeSignal),
          });
        }
        if (res.status === 403 && reqHeaders["origin"]) {
          res.body?.cancel().catch(() => {});
          const noOrig = { ...reqHeaders };
          delete noOrig["origin"];
          delete noOrig["referer"];
          res = await smartFetch(targetUrl, {
            headers: noOrig,
            signal: withTimeoutSignal(timeoutMs, probeSignal),
          });
        }
        return res;
      };

      const isFirstSubSegmentDead = async (
        segUrl: string,
        reqHeaders: Record<string, string>,
      ): Promise<boolean> => {
        try {
          const segRes = await fetchWith403Fallback(segUrl, reqHeaders, 2500);
          if (!segRes.ok) {
            segRes.body?.cancel().catch(() => {});
            return segRes.status >= 400 && segRes.status < 500 && segRes.status !== 429;
          }
          const segReader = segRes.body?.getReader();
          let segHead = "";
          if (segReader) {
            let segBytes = 0;
            const dec = new TextDecoder();
            while (segBytes < 4096) {
              const { value, done } = await segReader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                segHead += dec.decode(value, { stream: true });
                segBytes += value.byteLength;
              }
            }
            segReader.cancel().catch(() => {});
          } else {
            segHead = (await segRes.text()).slice(0, 4096);
          }
          return /^\s*<(?:!doctype|html)\b/i.test(segHead);
        } catch {
          return false;
        }
      };

      await Promise.all(
        selected.map(async (c) => {
          const reqHeaders: Record<string, string> = { ...baseHeaders };
          if (!reqHeaders["cookie"]) {
            const cookie = scraperService.getCachedCookie(url, c.url);
            if (cookie) reqHeaders["cookie"] = cookie;
          }
          try {
            const res = await fetchWith403Fallback(c.url, reqHeaders, 3000);
            if (!res.ok) {
              res.body?.cancel().catch(() => {});
              // Only drop on definitive 4xx failures (not transient 429 / 5xx / synthetic 502).
              if (res.status >= 400 && res.status < 500 && res.status !== 429) {
                deadSubUrls.add(c.url);
              }
              return;
            }
            const reader = res.body?.getReader();
            let head = "";
            let completed = false;
            if (reader) {
              let bytes = 0;
              const decoder = new TextDecoder();
              while (bytes < MAX_PROBE_BODY_BYTES) {
                const { value, done } = await reader.read();
                if (done) {
                  completed = true;
                  break;
                }
                if (value && value.byteLength > 0) {
                  head += decoder.decode(value, { stream: true });
                  bytes += value.byteLength;
                }
              }
              if (completed) {
                head += decoder.decode();
              } else {
                reader.cancel().catch(() => {});
              }
            } else {
              const fullText = await res.text();
              completed = fullText.length <= MAX_PROBE_BODY_BYTES;
              head = fullText.slice(0, MAX_PROBE_BODY_BYTES);
            }
            const validHls = /#EXTM3U|#EXTINF/i.test(head);
            const validDirectSub = /WEBVTT/i.test(head) || head.includes("-->");
            if (!validHls && !validDirectSub) {
              deadSubUrls.add(c.url);
            } else if (validDirectSub && !validHls) {
              directSubUrls.add(c.url);
            } else if (validHls) {
              const firstSegUrl = extractFirstSegmentUrl(head, c.url);
              if (firstSegUrl && (await isFirstSubSegmentDead(firstSegUrl, reqHeaders))) {
                deadSubUrls.add(c.url);
              } else if (completed && (/\.m3u8(\?|$)/i.test(c.url) || head.includes("#EXTM3U"))) {
                playlistHarvesterService.cacheVariantBody(c.url, head);
                if (!targetPayload.variantUrls) targetPayload.variantUrls = [];
                if (!targetPayload.variantUrls.includes(c.url)) {
                  targetPayload.variantUrls.push(c.url);
                }
              }
            }
          } catch {
            // Do not exclude on transient timeout/abort/network glitch — only drop confirmed dead responses.
          }
        }),
      );

      if (directSubUrls.size > 0) {
        targetPayload.directSubtitleUrls = directSubUrls;
      }

      if (deadSubUrls.size > 0) {
        targetPayload.unplayableSubtitleUrls = deadSubUrls;
        targetPayload.subCandidates = (targetPayload.subCandidates || []).filter(
          (c) => !deadSubUrls.has(c.url),
        );
        logger.warn(
          `Upstream HLS subtitle rendition unplayable (${deadSubUrls.size} dropped); excluding so Strix fallback can run for: ${url}`,
          "VideoScraperService",
        );
      }
    };

    let prefetchPromise: Promise<void> | null = null;
    let resolvedVdrkCandidates: RawSubtitleCandidate[] | null = null;
    let vdrkCapped = false;
    let subtitleWaitSpentMs = 0;

    const resetSubtitleBudget = () => {
      subtitleWaitSpentMs = 0;
    };
    const remainingReadyMs = (): number =>
      CONFIG.SUBTITLE_READY_WAIT_MS > 0
        ? Math.max(0, CONFIG.SUBTITLE_READY_WAIT_MS - subtitleWaitSpentMs)
        : 0;
    const trackSubtitleWait = async <T>(work: Promise<T>): Promise<T> => {
      const startedAt = Date.now();
      try {
        return await work;
      } finally {
        subtitleWaitSpentMs += Date.now() - startedAt;
      }
    };

    const verifyNativeDirectSubtitles = async (
      targetPayload: CachedVideoPayload,
      activeSignal?: AbortSignal,
    ): Promise<void> => {
      if (
        CONFIG.SUBTITLE_READY_WAIT_MS <= 0 ||
        activeSignal?.aborted ||
        !targetPayload.subCandidates ||
        targetPayload.subCandidates.length === 0
      ) {
        return;
      }
      const nativeDirect = targetPayload.subCandidates.filter(
        (c) =>
          !c.isRendition &&
          !isWyzieSubtitleUrl(c.url) &&
          !isSubdlSubtitleUrl(c.url) &&
          !isVdrkSubtitleUrl(c.url),
      );
      if (nativeDirect.length === 0) return;

      const waitMs = remainingReadyMs();
      if (waitMs <= 0) return;

      const { dropped } = await trackSubtitleWait(
        subtitleService.verifyAndLoadDirectSubtitles(
          nativeDirect,
          url,
          activeSignal,
          { dropOnTransient: false, waitTimeoutMs: waitMs },
        ),
      );
      pruneDroppedSubtitles(
        targetPayload,
        dropped,
        (count) =>
          `Captured subtitle unplayable (${count} dropped); allowing fallback providers to backfill for: ${url}`,
      );
    };

    const discoverSubtitles = async (
      targetPayload: CachedVideoPayload = payload,
      activeSignal: AbortSignal | undefined = signal,
      skipUpstreamProbe: boolean = false,
    ): Promise<void> => {
      if (!skipUpstreamProbe) {
        resetSubtitleBudget();
        await Promise.all([
          probeUpstreamSubtitles(targetPayload, activeSignal),
          verifyNativeDirectSubtitles(targetPayload, activeSignal),
        ]);
        if (vdrkProbe) {
          try {
            const vdrkCandidates = await Promise.race([
              vdrkProbe,
              Bun.sleep(3000).then(() => {
                vdrkCapped = true;
                return [] as RawSubtitleCandidate[];
              }),
            ]);
            if (!vdrkCapped) {
              resolvedVdrkCandidates = vdrkCandidates;
            }
            if (vdrkCandidates.length > 0) {
              mergeVdrkAfterNative(vdrkCandidates, targetPayload);
              logger.info(
                `vdrk caption cache: ${vdrkCandidates.length} track(s) (${vdrkCandidates.map((c) => c.language).join(",")}) for: ${url}`,
                "VideoScraperService",
              );
            }
            if (vdrkCapped) {
              void vdrkProbe.then((late) => {
                resolvedVdrkCandidates = late;
                if (late.length === 0) return;
                mergeVdrkAfterNative(late, payload);
                logger.info(
                  `vdrk caption cache (late): +${late.length} track(s) merged into cached payload for: ${url}`,
                  "VideoScraperService",
                );
              });
            }
          } catch (_) {}
        }
      } else {
        await verifyNativeDirectSubtitles(targetPayload, activeSignal);
        if (resolvedVdrkCandidates && resolvedVdrkCandidates.length > 0) {
          mergeVdrkAfterNative(resolvedVdrkCandidates, targetPayload);
        }
      }

      let earlyExternal: EarlyExternalResult | null = null;
      const resolveEarlyExternal = async (): Promise<EarlyExternalResult | null> => {
        // Skipping earlyExternalProbe when vdrkCapped is true prevents a hung
        // vdrk probe from bypassing the 3s cap via its chained promise.
        if (!earlyExternalProbe || vdrkCapped) return null;
        if (earlyExternal === null) {
          earlyExternal = await earlyExternalProbe;
        }
        return earlyExternal;
      };

      const fillMissingExternal = async (
        providerName: "Wyzie" | "Subdl",
        enabled: boolean,
        getEarlyList: (early: EarlyExternalResult) => RawSubtitleCandidate[],
        earlyQueried: Set<string>,
        probe: (langs: string[]) => Promise<RawSubtitleCandidate[]>,
      ): Promise<void> => {
        if (!enabled || !identity) return;
        const missing = missingLanguages(
          CONFIG.SUBTITLE_LANGUAGES,
          targetPayload.subCandidates || [],
        );
        if (missing.length === 0) return;

        const addedCandidates: RawSubtitleCandidate[] = [];
        const early = await resolveEarlyExternal();
        if (early) {
          const earlyList = getEarlyList(early);
          if (earlyList.length > 0) {
            const wanted = new Set(missing);
            const relevant = earlyList.filter((c) => {
              const code = canonicalizeLanguageCode(c.language || c.label);
              return !code || wanted.has(code);
            });
            if (relevant.length > 0) {
              targetPayload.subCandidates = [
                ...(targetPayload.subCandidates || []),
                ...relevant,
              ];
              addedCandidates.push(...relevant);
            }
          }
        }

        const unqueriedMissing = missingLanguages(
          CONFIG.SUBTITLE_LANGUAGES,
          targetPayload.subCandidates || [],
        ).filter((l) => vdrkCapped || !earlyQueried.has(l));
        if (unqueriedMissing.length > 0) {
          try {
            const candidates = await probe(unqueriedMissing);
            if (candidates.length > 0) {
              targetPayload.subCandidates = [
                ...(targetPayload.subCandidates || []),
                ...candidates,
              ];
              addedCandidates.push(...candidates);
            }
          } catch (e) {
            logger.warn(
              `${providerName} probe error for ${url}: ${(e as Error).message}`,
              "VideoScraperService",
            );
          }
        }

        if (
          addedCandidates.length > 0 &&
          CONFIG.SUBTITLE_READY_WAIT_MS > 0 &&
          !activeSignal?.aborted
        ) {
          const waitMs = remainingReadyMs();
          if (waitMs > 0) {
            const { dropped } = await trackSubtitleWait(
              subtitleService.verifyAndLoadDirectSubtitles(
                addedCandidates,
                url,
                activeSignal,
                {
                  dropOnTransient:
                    providerName === "Wyzie" && Boolean(CONFIG.SUBDL_API_KEY),
                  waitTimeoutMs: waitMs,
                },
              ),
            );
            pruneDroppedSubtitles(
              targetPayload,
              dropped,
              (count) => `${providerName} subtitle unplayable (${count} dropped) for: ${url}`,
            );
          }
        }
      };

      const fps = targetPayload.frameRate ?? masterMeta.frameRate;

      await fillMissingExternal(
        "Wyzie",
        Boolean(CONFIG.WYZIE_API_KEY),
        (e) => e.wyzie,
        earlyQueriedWyzieLangs,
        (langs) =>
          subtitleService.probeWyzieSubtitles(
            identity!,
            langs,
            activeSignal,
            fps,
          ),
      );

      await fillMissingExternal(
        "Subdl",
        Boolean(CONFIG.SUBDL_API_KEY),
        (e) => e.subdl,
        earlyQueriedSubdlLangs,
        (langs) =>
          subtitleService.probeSubdlSubtitles(
            identity!,
            langs,
            activeSignal,
            fps,
          ),
      );

      if (targetPayload.subCandidates && targetPayload.subCandidates.length > 0) {
        prefetchPromise = subtitleService.prefetchDefaultSubtitles(
          targetPayload.subCandidates,
          url,
          activeSignal,
        );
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
      if (harvested === 0 && !server && videoReq.hasServerMenu) {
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
              const altMeta = altVideoReq.body
                ? extractMasterVideoMeta(altVideoReq.body)
                : {};
              const altPayload: CachedVideoPayload = {
                video: {
                  url: altVideoReq.url,
                  format: "m3u8",
                  headers: altVideoReq.headers,
                  body: altVideoReq.body,
                },
                extractedAt: Date.now(),
                ...(identity ? { identityUrl } : {}),
                ...(altMeta.frameRate ? { frameRate: altMeta.frameRate } : {}),
              };
              const altSubCandidates = extractInitialSubCandidates(altVideoReq, true);
              if (altSubCandidates) {
                altPayload.subCandidates = altSubCandidates;
              }
              const [, altHarvested] = await Promise.all([
                probeUpstreamSubtitles(altPayload, recoverySignal),
                playlistHarvesterService.harvestVariantPlaylists(
                  altPayload,
                  recoverySignal,
                  { probePts: true },
                ),
              ]);
              if (altHarvested > 0) {
                payload = altPayload;
                harvested = altHarvested;
                resetSubtitleBudget();
                await discoverSubtitles(altPayload, recoverySignal, true);
                logger.info(
                  `Successfully recovered with fallback server "${altServer}" (${altHarvested} playlist(s) harvested) for: ${url}`,
                  "VideoScraperService",
                );
                break;
              }
              playlistHarvesterService.deleteVariantBodies(altPayload.variantUrls);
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

    scraperService.cacheCookie(url, payload.video.url, payload.video.headers);

    if (
      prefetchPromise &&
      CONFIG.SUBTITLE_READY_WAIT_MS > 0 &&
      !signal?.aborted
    ) {
      const waitMs = remainingReadyMs();
      if (waitMs > 0) {
        await trackSubtitleWait(waitWithCap(prefetchPromise, waitMs, signal));
      }
    }

    if (format === "m3u8" && payload.subCandidates && payload.subCandidates.length > 0) {
      const calibrationPromise = subtitleService.calibrateWyzieSubtitles(
        payload.subCandidates,
        url,
        {
          videoHeaders: payload.video.headers,
          videoUrl: payload.video.url,
          videoBody: payload.video.body,
          firstPts: payload.firstPts,
          duration: payload.duration,
          unplayableVariantUrls: payload.unplayableVariantUrls,
          identityUrl: payload.identityUrl,
        },
      );
      if (CONFIG.SUBTITLE_READY_WAIT_MS > 0 && !signal?.aborted) {
        const calWaitMs = remainingReadyMs();
        if (calWaitMs > 0) {
          await waitWithCap(calibrationPromise, calWaitMs, signal);
        }
      }
    }

    this.videoCache.set(cacheKey, payload, CONFIG.VOD_CACHE_TTL_MS);
    return payload;
  }
}

export const videoScraperService = new VideoScraperService();
