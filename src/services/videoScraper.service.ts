import { CONFIG, hasSubtitleLlmConfigured, TIMEOUTS } from "../config";
import { logger } from "../logger";
import { scraperEngine, type RequestData } from "../scraper/ScraperEngine";
import { parseEmbedVideoIdentity } from "../utils/embedSubtitles";
import { extractMasterVideoMeta } from "../utils/hlsMedia";
import { raceWithTimeout, withTimeoutSignal } from "../utils/http";
import { runCoalesced, type InFlightEntry } from "../utils/inFlight";
import {
  buildMasterPlaylistWithSubtitles,
  extractDurationFromMediaPlaylist,
  extractPlaylistDuration,
  flattenMasterChain,
  parseHlsSubtitleRenditions,
} from "../utils/m3u8";
import { convertDashMpdToHls, isDashMpdBody } from "../utils/dashToHls";
import { getHeader } from "../utils/http";
import {
  buildRemuxHlsFromMediaUrl,
  type RemuxProxyMeta,
} from "../utils/mediaRemux";
import { buildLlmSubtitleUrl, isLlmSubtitleUrl } from "../utils/llmSubtitle";
import { isSubdlSubtitleUrl } from "../utils/subdl";
import {
  canonicalizeLanguageCode,
  filterTracksByLanguages,
  inferLanguageFromUrl,
  isMachineTranslatedSubtitleUrl,
  isVdrkSubtitleUrl,
  isWyzieSubtitleUrl,
  languageDisplayName,
  missingLanguages,
  scoreSubtitleRelease,
  type RawSubtitleCandidate,
  type SubtitleTrack,
} from "../utils/subtitles";
import { TtlCache } from "../utils/ttlCache";
import { cookieStore } from "./cookieStore.service";
import {
  playlistHarvesterService,
  type HarvestableVideoPayload,
} from "./playlistHarvester.service";
import {
  subtitleService,
  type SubtitleCalibrationContext,
} from "./subtitle.service";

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

type CapturedSubItem = {
  url: string;
  label?: string;
  language?: string;
  format?: "vtt" | "srt" | "m3u8";
  isDefault?: boolean;
  isRendition?: boolean;
  release?: string;
  backupUrls?: string[];
};

type EarlyExternalResult = {
  wyzie: RawSubtitleCandidate[];
  subdl: RawSubtitleCandidate[];
};

interface SpeculativeProbeState {
  identity: ReturnType<typeof parseEmbedVideoIdentity>;
  vdrkProbe: Promise<RawSubtitleCandidate[]> | null;
  earlyExternalProbe: Promise<EarlyExternalResult> | null;
  earlyQueriedWyzieLangs: Set<string>;
  earlyQueriedSubdlLangs: Set<string>;
  vdrkCapped: boolean;
  resolvedVdrkCandidates: RawSubtitleCandidate[] | null;
  responseReturned: boolean;
}

/**
 * Tracks the remaining `SUBTITLE_READY_WAIT_MS` budget across sequential
 * verification, prefetch, and calibration phases of a single VOD scrape.
 */
class SubtitleWaitBudget {
  private spentMs = 0;

  constructor(private readonly maxWaitMs: number) {}

  reset(): void {
    this.spentMs = 0;
  }

  remainingMs(): number {
    return this.maxWaitMs > 0 ? Math.max(0, this.maxWaitMs - this.spentMs) : 0;
  }

  async track<T>(work: Promise<T>): Promise<T> {
    const startedAt = Date.now();
    try {
      return await work;
    } finally {
      this.spentMs += Date.now() - startedAt;
    }
  }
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

    const hint = `${s.label || ""} ${s.release || ""} ${decodedHint}`;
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
    const pushBackup = (candidateUrl?: string) => {
      if (!candidateUrl || seenBackup.has(candidateUrl) || backupUrls.length >= 5) return;
      seenBackup.add(candidateUrl);
      backupUrls.push(candidateUrl);
    };
    for (const existingBackup of winner.item.backupUrls || []) {
      pushBackup(existingBackup);
    }
    for (let i = 1; i < bucket.length; i++) {
      pushBackup(bucket[i]!.item.url);
      for (const nestedBackup of bucket[i]!.item.backupUrls || []) {
        pushBackup(nestedBackup);
      }
    }
    out.push({
      url: winner.item.url,
      label: winner.item.label || winner.inferredLabel,
      language: winner.item.language || code,
      format: winner.item.format,
      isDefault,
      ...(winner.item.isRendition ? { isRendition: winner.item.isRendition } : {}),
      ...(winner.item.release ? { release: winner.item.release } : {}),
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
      ...(u.isRendition ? { isRendition: u.isRendition } : {}),
      ...(u.release ? { release: u.release } : {}),
      ...(u.backupUrls?.length ? { backupUrls: u.backupUrls } : {}),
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

function mergeVdrkAfterNative(
  vdrkList: RawSubtitleCandidate[],
  targetPayload: CachedVideoPayload,
): void {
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
    } catch {}
  }

  return candidates.length > 0 ? candidates : undefined;
}

function detectVideoFormat(reqUrl: string): VideoStreamInfo["format"] {
  const vLower = reqUrl.toLowerCase();
  if (vLower.includes(".mkv") || vLower.includes("video/x-matroska")) return "mkv";
  if (vLower.includes(".mpd") || vLower.includes("dash+xml")) return "mpd";
  if (vLower.includes(".mp4") || vLower.includes("video/mp4")) return "mp4";
  if (vLower.includes(".webm") || vLower.includes("video/webm")) return "webm";
  return "m3u8";
}

function waitWithCap(
  work: Promise<unknown>,
  capMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (capMs <= 0 || signal?.aborted) return Promise.resolve();
  return raceWithTimeout(
    work.then(
      () => undefined,
      () => undefined,
    ),
    capMs,
    undefined,
    signal,
  );
}

/**
 * Orchestrates VOD scraping, fallback aliasing, caching, and master playlist
 * synthesis, delegating HLS variant harvesting to `playlistHarvesterService` and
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
    subtitleService.clearCalibrationContext(url);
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

  isRescuedExternal(url: string): boolean {
    return subtitleService.isRescuedExternal(url);
  }

  isPartialSubtitle(url: string): boolean {
    return subtitleService.isPartialSubtitle(url);
  }

  isSubtitleSegmentComplete(
    url: string,
    startSec: number,
    endSec?: number,
  ): boolean {
    return subtitleService.isSubtitleSegmentComplete(url, startSec, endSec);
  }

  private buildCalibrationContext(
    payload: CachedVideoPayload,
    identityUrlOverride?: string,
  ): SubtitleCalibrationContext {
    return {
      videoHeaders: payload.video.headers,
      videoUrl: payload.video.url,
      videoBody: payload.video.body,
      firstPts: payload.firstPts,
      duration: payload.duration,
      unplayableVariantUrls: payload.unplayableVariantUrls,
      identityUrl: identityUrlOverride ?? payload.identityUrl,
    };
  }

  getSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
    explicitLang?: string,
    segmentRange?: { startSec: number; endSec?: number },
  ): Promise<string> {
    return subtitleService.getSubtitle(
      url,
      referer,
      userAgent,
      signal,
      explicitLang,
      true,
      segmentRange,
    );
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

  fetchDashMpdText(
    mpdUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string> {
    return playlistHarvesterService.fetchDashMpdText(
      mpdUrl,
      playlistHarvesterService.pickForwardableHeaders(headers),
      signal,
    );
  }

  /**
   * Resolves a VOD stream with automatic primary -> fallback alias failover
   * and promotion, returning both the extracted payload and the effective URL.
   */
  async resolveVideoWithFallback(opts: {
    url: string;
    fallback?: string;
    requestOrigin: string;
    isEmbed: boolean;
    forceFresh: boolean;
    server?: string;
    signal?: AbortSignal;
  }): Promise<{ effectiveUrl: string; extracted: ExtractedVideoResult }> {
    const { url, fallback, requestOrigin, isEmbed, forceFresh, server, signal } =
      opts;
    const effectiveFallback = fallback && fallback !== url ? fallback : undefined;
    if (forceFresh && effectiveFallback) {
      this.clearFallbackAlias(url, isEmbed, server);
    }

    const runExtract = (targetUrl: string, hintUrl?: string) =>
      this.extractVideo(
        targetUrl,
        requestOrigin,
        isEmbed,
        signal,
        forceFresh,
        server,
        hintUrl,
      );

    const aliasedFallback =
      !forceFresh && effectiveFallback
        ? this.getFallbackAlias(url, isEmbed, server)
        : undefined;

    if (aliasedFallback && aliasedFallback === effectiveFallback) {
      try {
        const extracted = await runExtract(effectiveFallback, url);
        this.promoteFallbackAlias(url, effectiveFallback, isEmbed, server);
        return { effectiveUrl: effectiveFallback, extracted };
      } catch (fallbackErr: any) {
        if (signal?.aborted || fallbackErr?.name === "AbortError") {
          throw fallbackErr;
        }
        this.clearFallbackAlias(url, isEmbed, server);
        logger.warn(
          `Cached fallback VOD failed for ${effectiveFallback} (${fallbackErr?.message}); retrying primary ${url}`,
          "ScrapeVideo",
        );
        const extracted = await runExtract(url, effectiveFallback);
        return { effectiveUrl: url, extracted };
      }
    }

    try {
      const extracted = await runExtract(url, effectiveFallback);
      return { effectiveUrl: url, extracted };
    } catch (primaryErr: any) {
      if (
        !effectiveFallback ||
        signal?.aborted ||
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
      this.setFallbackAlias(
        url,
        effectiveFallback,
        isEmbed,
        server,
        aliasTtlMs,
        true,
      );
      try {
        const extracted = await runExtract(effectiveFallback, url);
        this.promoteFallbackAlias(url, effectiveFallback, isEmbed, server);
        return { effectiveUrl: effectiveFallback, extracted };
      } catch (fallbackErr: any) {
        if (!signal?.aborted && fallbackErr?.name !== "AbortError") {
          this.clearFallbackAlias(url, isEmbed, server);
        }
        throw fallbackErr;
      }
    }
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
        const extraSeg =
          isLlmSubtitleUrl(t.url) && !t.proxyUrl.includes("segmented=")
            ? "&segmented=1"
            : "";
        const query = `${t.proxyUrl.slice(q + 1)}${extraSeg}`.replace(/\./g, "%2E");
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

    const trackLangByUrl = new Map<string, string>();
    for (const t of [...subtitles, ...playlistSubs]) {
      if (t.url && t.language && t.language !== "und" && !trackLangByUrl.has(t.url)) {
        trackLangByUrl.set(t.url, t.language);
      }
    }

    const masterPlaylist = isHls
      ? buildMasterPlaylistWithSubtitles(payload.video.url, playlistSubs, {
          videoBody: effectiveBody,
          proxySegmentUrl: (targetUrl: string) =>
            `${requestOrigin}/playlist?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(cdnReferer)}${cdnOriginParam}${cdnSourceParam}${cdnUaParam}`,
          proxyAudioUrl: (targetUrl: string) =>
            `${requestOrigin}/playlist?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(cdnReferer)}${cdnOriginParam}${cdnSourceParam}${cdnUaParam}&media=audio`,
          proxySubtitleUrl: (targetUrl: string) => {
            const params = new URLSearchParams({ url: targetUrl, referer: url });
            const trackLang = trackLangByUrl.get(targetUrl);
            if (trackLang) {
              params.set("lang", trackLang);
            }
            if (isLlmSubtitleUrl(targetUrl)) {
              params.set("segmented", "1");
            }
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
          if (resolvedIdentityUrl) {
            subtitleService.registerPageIdentity(url, resolvedIdentityUrl);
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
          const calCtx = this.buildCalibrationContext(
            cached,
            resolvedIdentityUrl,
          );
          subtitleService.registerCalibrationContext(
            url,
            calCtx,
            cached.subCandidates,
          );
          subtitleService.maybeRetryCalibration(
            cacheKey,
            url,
            cached.subCandidates,
            calCtx,
          );
          if (cached.video.headers?.cookie) {
            cookieStore.record(url, cached.video.url, cached.video.headers);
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

  private startSpeculativeProbes(
    url: string,
    identityUrl: string,
    signal?: AbortSignal,
  ): SpeculativeProbeState {
    const identity = parseEmbedVideoIdentity(identityUrl);
    const state: SpeculativeProbeState = {
      identity,
      vdrkProbe: null,
      earlyExternalProbe: null,
      earlyQueriedWyzieLangs: new Set<string>(),
      earlyQueriedSubdlLangs: new Set<string>(),
      vdrkCapped: false,
      resolvedVdrkCandidates: null,
      responseReturned: false,
    };

    if (!identity) return state;

    const vdrkProbe = subtitleService
      .probeVdrkSubtitleCache(identityUrl, signal, CONFIG.SUBTITLE_LANGUAGES)
      .then((list) => {
        state.resolvedVdrkCandidates = list;
        return list;
      })
      .catch(() => {
        state.resolvedVdrkCandidates = [];
        return [] as RawSubtitleCandidate[];
      });
    state.vdrkProbe = vdrkProbe;

    // Speculatively query Wyzie/Subdl and prefetch subtitles while Chromium runs
    // so ready VTT tracks are in memory before /scrape-video returns.
    // Cap the head-start on vdrkProbe at 1.2s so a slow vdrk upstream never stalls Wyzie/Subdl.
    state.earlyExternalProbe = (async (): Promise<EarlyExternalResult> => {
      let vdrkList: RawSubtitleCandidate[] = [];
      await waitWithCap(
        vdrkProbe.then((list) => {
          vdrkList = list;
        }),
        TIMEOUTS.SUBTITLE.VDRK_EARLY_HEADSTART_MS,
        signal,
      );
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
        for (const l of missingAfterVdrk) state.earlyQueriedWyzieLangs.add(l);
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
      const nonMtAfterWyzie = [...vdrkList, ...wyzie].filter(
        (c) => !isMachineTranslatedSubtitleUrl(c.url),
      );
      const missingAfterWyzie = missingLanguages(
        CONFIG.SUBTITLE_LANGUAGES,
        nonMtAfterWyzie,
      );
      if (CONFIG.SUBDL_API_KEY && missingAfterWyzie.length > 0) {
        for (const l of missingAfterWyzie) state.earlyQueriedSubdlLangs.add(l);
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
    })().catch(() => ({ wyzie: [], subdl: [] }));

    return state;
  }

  private async probeUpstreamSubtitlesForPayload(
    targetPayload: CachedVideoPayload,
    pageUrl: string,
    signal?: AbortSignal,
    candidatesOverride?: RawSubtitleCandidate[],
  ): Promise<void> {
    const candidates = candidatesOverride ?? targetPayload.subCandidates ?? [];
    if (candidates.length === 0) return;
    const { deadSubUrls, directSubUrls, cachedRenditionUrls } =
      await subtitleService.probeUpstreamSubtitles(
        candidates,
        targetPayload.video.headers,
        pageUrl,
        signal,
      );

    if (cachedRenditionUrls.length > 0) {
      if (!targetPayload.variantUrls) targetPayload.variantUrls = [];
      for (const u of cachedRenditionUrls) {
        if (!targetPayload.variantUrls.includes(u)) {
          targetPayload.variantUrls.push(u);
        }
      }
    }
    if (directSubUrls.size > 0) {
      if (!targetPayload.directSubtitleUrls) {
        targetPayload.directSubtitleUrls = new Set();
      }
      for (const u of directSubUrls) {
        targetPayload.directSubtitleUrls.add(u);
      }
    }
    if (deadSubUrls.size > 0) {
      if (!targetPayload.unplayableSubtitleUrls) {
        targetPayload.unplayableSubtitleUrls = new Set();
      }
      for (const u of deadSubUrls) {
        targetPayload.unplayableSubtitleUrls.add(u);
      }
      targetPayload.subCandidates = (targetPayload.subCandidates || []).filter(
        (c) => !deadSubUrls.has(c.url),
      );
      logger.warn(
        `Upstream HLS subtitle rendition unplayable (${deadSubUrls.size} dropped); excluding so Strix fallback can run for: ${pageUrl}`,
        "VideoScraperService",
      );
    }
  }

  private async verifyNativeDirectSubtitles(
    targetPayload: CachedVideoPayload,
    pageUrl: string,
    budget: SubtitleWaitBudget,
    signal?: AbortSignal,
  ): Promise<void> {
    if (
      CONFIG.SUBTITLE_READY_WAIT_MS <= 0 ||
      signal?.aborted ||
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

    const waitMs = budget.remainingMs();
    if (waitMs <= 0) return;

    const { dropped } = await budget.track(
      subtitleService.verifyAndLoadDirectSubtitles(
        nativeDirect,
        pageUrl,
        signal,
        { dropOnTransient: false, waitTimeoutMs: waitMs },
      ),
    );
    pruneDroppedSubtitles(
      targetPayload,
      dropped,
      (count) =>
        `Captured subtitle unplayable (${count} dropped); allowing fallback providers to backfill for: ${pageUrl}`,
    );
  }

  private async discoverSubtitlesForPayload(opts: {
    targetPayload: CachedVideoPayload;
    getActivePayload: () => CachedVideoPayload;
    pageUrl: string;
    probes: SpeculativeProbeState;
    budget: SubtitleWaitBudget;
    frameRate?: number;
    signal?: AbortSignal;
    skipUpstreamProbe?: boolean;
  }): Promise<{ promise: Promise<void> } | null> {
    const {
      targetPayload,
      getActivePayload,
      pageUrl,
      probes,
      budget,
      frameRate,
      signal,
      skipUpstreamProbe = false,
    } = opts;

    if (!skipUpstreamProbe) {
      budget.reset();
      await Promise.all([
        this.probeUpstreamSubtitlesForPayload(targetPayload, pageUrl, signal),
        this.verifyNativeDirectSubtitles(targetPayload, pageUrl, budget, signal),
      ]);
      if (probes.vdrkProbe) {
        try {
          let vdrkCandidates: RawSubtitleCandidate[] = [];
          let vdrkSettled = false;
          await waitWithCap(
            probes.vdrkProbe.then((list) => {
              vdrkCandidates = list;
              vdrkSettled = true;
            }),
            TIMEOUTS.SUBTITLE.VDRK_DISCOVERY_CAP_MS,
            signal,
          );
          probes.vdrkCapped = !vdrkSettled;
          if (vdrkCandidates.length > 0) {
            mergeVdrkAfterNative(vdrkCandidates, targetPayload);
            logger.info(
              `vdrk caption cache: ${vdrkCandidates.length} track(s) (${vdrkCandidates.map((c) => c.language).join(",")}) for: ${pageUrl}`,
              "VideoScraperService",
            );
          }
          if (probes.vdrkCapped) {
            void probes.vdrkProbe.then((late) => {
              if (late.length === 0) return;
              const active = getActivePayload();
              mergeVdrkAfterNative(late, active);
              if (probes.responseReturned && active.video.format === "m3u8") {
                const calCtx = this.buildCalibrationContext(active);
                subtitleService.registerCalibrationContext(
                  pageUrl,
                  calCtx,
                  active.subCandidates,
                );
                void subtitleService.calibrateWyzieSubtitles(
                  active.subCandidates || [],
                  pageUrl,
                  calCtx,
                );
              }
              logger.info(
                probes.responseReturned
                  ? `vdrk caption cache (late): +${late.length} track(s) merged into cached payload for: ${pageUrl}`
                  : `vdrk caption cache: +${late.length} track(s) merged before response for: ${pageUrl}`,
                "VideoScraperService",
              );
            });
          }
        } catch {}
      }
    } else {
      await this.verifyNativeDirectSubtitles(targetPayload, pageUrl, budget, signal);
      if (probes.resolvedVdrkCandidates && probes.resolvedVdrkCandidates.length > 0) {
        mergeVdrkAfterNative(probes.resolvedVdrkCandidates, targetPayload);
      }
    }

    let earlyExternal: EarlyExternalResult | null = null;
    const resolveEarlyExternal = async (): Promise<EarlyExternalResult | null> => {
      if (!probes.earlyExternalProbe) return null;
      if (earlyExternal === null) {
        earlyExternal = await probes.earlyExternalProbe;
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
      if (!enabled || !probes.identity) return;
      const existingCandidates = targetPayload.subCandidates || [];
      // Do not let Wyzie machine-translated tracks (`/translate`) block Subdl human lookup.
      const effectivePool =
        providerName === "Subdl"
          ? existingCandidates.filter((c) => !isMachineTranslatedSubtitleUrl(c.url))
          : existingCandidates;
      const missing = missingLanguages(CONFIG.SUBTITLE_LANGUAGES, effectivePool);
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

      const currentPool =
        providerName === "Subdl"
          ? (targetPayload.subCandidates || []).filter(
              (c) => !isMachineTranslatedSubtitleUrl(c.url),
            )
          : targetPayload.subCandidates || [];
      const unqueriedMissing = missingLanguages(
        CONFIG.SUBTITLE_LANGUAGES,
        currentPool,
      ).filter((l) => !early || !earlyQueried.has(l));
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
            `${providerName} probe error for ${pageUrl}: ${(e as Error).message}`,
            "VideoScraperService",
          );
        }
      }

      if (
        addedCandidates.length > 0 &&
        CONFIG.SUBTITLE_READY_WAIT_MS > 0 &&
        !signal?.aborted
      ) {
        const waitMs = budget.remainingMs();
        if (waitMs > 0) {
          const { dropped } = await budget.track(
            subtitleService.verifyAndLoadDirectSubtitles(
              addedCandidates,
              pageUrl,
              signal,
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
            (count) => `${providerName} subtitle unplayable (${count} dropped) for: ${pageUrl}`,
          );
        }
      }
    };

    const fps = targetPayload.frameRate ?? frameRate;

    await fillMissingExternal(
      "Wyzie",
      Boolean(CONFIG.WYZIE_API_KEY),
      (e) => e.wyzie,
      probes.earlyQueriedWyzieLangs,
      (langs) =>
        subtitleService.probeWyzieSubtitles(
          probes.identity!,
          langs,
          signal,
          fps,
        ),
    );

    await fillMissingExternal(
      "Subdl",
      Boolean(CONFIG.SUBDL_API_KEY),
      (e) => e.subdl,
      probes.earlyQueriedSubdlLangs,
      (langs) =>
        subtitleService.probeSubdlSubtitles(
          probes.identity!,
          langs,
          signal,
          fps,
        ),
    );

    if (probes.vdrkCapped && probes.vdrkProbe) {
      const stillMissingPreferred =
        missingLanguages(
          CONFIG.SUBTITLE_LANGUAGES,
          targetPayload.subCandidates || [],
        ).length > 0;
      if (
        probes.resolvedVdrkCandidates === null &&
        stillMissingPreferred &&
        !signal?.aborted
      ) {
        await waitWithCap(
          probes.vdrkProbe,
          TIMEOUTS.SUBTITLE.VDRK_EMPTY_EXTRA_WAIT_MS,
          signal,
        );
      }
      if (probes.resolvedVdrkCandidates && probes.resolvedVdrkCandidates.length > 0) {
        mergeVdrkAfterNative(probes.resolvedVdrkCandidates, targetPayload);
      }
    }

    if (targetPayload.subCandidates && targetPayload.subCandidates.length > 0) {
      targetPayload.subCandidates = dedupeCapturedSubtitles(
        targetPayload.subCandidates,
      );
      subtitleService.registerPageCandidates(
        pageUrl,
        targetPayload.subCandidates,
      );

      // Synthesize a clean Vietnamese AI track from English when no human Vietnamese
      // track exists (do not let Wyzie `/translate` Google Translate block Gemini AI).
      const wantsVi =
        CONFIG.SUBTITLE_LANGUAGES === "*" ||
        CONFIG.SUBTITLE_LANGUAGES.includes("vi");
      if (hasSubtitleLlmConfigured() && wantsVi) {
        const hasHumanVi = targetPayload.subCandidates.some(
          (c) =>
            canonicalizeLanguageCode(c.language || c.label) === "vi" &&
            !isMachineTranslatedSubtitleUrl(c.url),
        );
        if (!hasHumanVi) {
          const enCandidates = targetPayload.subCandidates.filter(
            (c) => canonicalizeLanguageCode(c.language || c.label) === "en",
          );
          enCandidates.sort(
            (a, b) => Number(Boolean(a.isRendition)) - Number(Boolean(b.isRendition)),
          );
          const bestEn = enCandidates[0];
          if (bestEn) {
            const withoutMtVi = targetPayload.subCandidates.filter(
              (c) =>
                !(
                  canonicalizeLanguageCode(c.language || c.label) === "vi" &&
                  isMachineTranslatedSubtitleUrl(c.url)
                ),
            );
            targetPayload.subCandidates = [
              {
                url: buildLlmSubtitleUrl(bestEn.url, "vi"),
                label: "Vietnamese (AI)",
                language: "vi",
                format: "vtt",
                isDefault: true,
              },
              ...withoutMtVi,
            ];
          }
        }
      }

      return {
        promise: subtitleService.prefetchDefaultSubtitles(
          targetPayload.subCandidates,
          pageUrl,
          signal,
        ),
      };
    }
    return null;
  }

  private async recoverWithFallbackServer(opts: {
    pageUrl: string;
    primaryVideoUrl: string;
    isEmbed: boolean;
    identityUrl?: string;
    probes: SpeculativeProbeState;
    budget: SubtitleWaitBudget;
    signal?: AbortSignal;
    onRecoveredPayload: (altPayload: CachedVideoPayload) => void;
  }): Promise<{
    payload: CachedVideoPayload;
    prefetchPromise: Promise<void> | null;
  } | null> {
    const {
      pageUrl,
      primaryVideoUrl,
      isEmbed,
      identityUrl,
      probes,
      budget,
      signal,
      onRecoveredPayload,
    } = opts;
    const fallbackServers = ["alfa", "prime", "lamda"];
    const recoveryDeadline =
      Date.now() + TIMEOUTS.HARVESTER.SERVER_RECOVERY_BUDGET_MS;

    for (const altServer of fallbackServers) {
      const remainingMs = recoveryDeadline - Date.now();
      if (signal?.aborted || remainingMs <= 1000) break;
      logger.warn(
        `Primary server stream variants failed harvest (unplayable); attempting fallback server "${altServer}" for: ${pageUrl}`,
        "VideoScraperService",
      );
      try {
        const recoverySignal = withTimeoutSignal(remainingMs, signal);
        const altVideoReq = await scraperEngine.collectVideo(
          pageUrl,
          Math.min(
            CONFIG.SCRAPER.DEFAULT_TIMEOUT / 1000,
            Math.ceil(remainingMs / 1000),
          ),
          isEmbed,
          recoverySignal,
          altServer,
        );
        if (altVideoReq && altVideoReq.url !== primaryVideoUrl) {
          const altRawFormat = detectVideoFormat(altVideoReq.url);
          const { payload: altPayload, frameRate: altInitFps } =
            this.buildPayloadFromVideoReq(
              altVideoReq,
              altRawFormat,
              pageUrl,
              identityUrl,
            );
          const altPrepared = await this.preparePlayableMediaPayload(
            altPayload,
            altRawFormat,
            altInitFps,
            pageUrl,
            recoverySignal,
          );
          const altProbePromise =
            altPrepared.effectiveFormat === "m3u8"
              ? this.probeUpstreamSubtitlesForPayload(
                  altPayload,
                  pageUrl,
                  recoverySignal,
                )
              : Promise.resolve();
          const [, altHarvested] = await Promise.all([
            altProbePromise,
            altPrepared.effectiveFormat === "m3u8"
              ? altPrepared.dashConverted
                ? playlistHarvesterService.verifyConvertedDashPlayable(
                    altPayload,
                    recoverySignal,
                  )
                : altPrepared.remuxConverted
                  ? Promise.resolve(1)
                  : playlistHarvesterService.harvestVariantPlaylists(
                      altPayload,
                      recoverySignal,
                      { probePts: true },
                    )
              : Promise.resolve(1),
          ]);
          if (altHarvested > 0) {
            onRecoveredPayload(altPayload);
            budget.reset();
            const discovered = await this.discoverSubtitlesForPayload({
              targetPayload: altPayload,
              getActivePayload: () => altPayload,
              pageUrl,
              probes,
              budget,
              frameRate: altPrepared.frameRate,
              signal: recoverySignal,
              skipUpstreamProbe: true,
            });
            logger.info(
              `Successfully recovered with fallback server "${altServer}" (${altHarvested} playlist(s) harvested) for: ${pageUrl}`,
              "VideoScraperService",
            );
            return {
              payload: altPayload,
              prefetchPromise: discovered?.promise ?? null,
            };
          }
          playlistHarvesterService.deleteVariantBodies(altPayload.variantUrls);
        }
      } catch {}
    }
    return null;
  }

  private async collectLateMasterSubtitleRenditions(
    payload: CachedVideoPayload,
    pageUrl: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (payload.video.format !== "m3u8" || signal?.aborted) return;
    const rawMaster =
      payload.video.body ||
      playlistHarvesterService.getVariantBody(payload.video.url) ||
      "";
    if (!rawMaster) return;

    const effectiveMaster =
      flattenMasterChain(rawMaster, payload.video.url, (u) =>
        playlistHarvesterService.getVariantBody(u),
      ) || rawMaster;
    if (!effectiveMaster.includes("#EXT-X-MEDIA")) return;

    let renditions: RawSubtitleCandidate[];
    try {
      renditions = parseHlsSubtitleRenditions(effectiveMaster, payload.video.url);
    } catch {
      return;
    }
    if (renditions.length === 0) return;

    const existingUrls = new Set(
      (payload.subCandidates || []).map((c) => c.url),
    );
    const deadUrls = payload.unplayableSubtitleUrls;
    const newRenditions = renditions.filter(
      (r) => r.url && !existingUrls.has(r.url) && !deadUrls?.has(r.url),
    );
    if (newRenditions.length === 0) return;

    payload.subCandidates = [...(payload.subCandidates || []), ...newRenditions];
    await this.probeUpstreamSubtitlesForPayload(
      payload,
      pageUrl,
      signal,
      newRenditions,
    );
  }

  private async finalizePayloadSubtitles(
    payload: CachedVideoPayload,
    format: VideoStreamInfo["format"],
    pageUrl: string,
    prefetchPromise: Promise<void> | null,
    budget: SubtitleWaitBudget,
    signal?: AbortSignal,
  ): Promise<void> {
    if (
      prefetchPromise &&
      CONFIG.SUBTITLE_READY_WAIT_MS > 0 &&
      !signal?.aborted
    ) {
      const waitMs = budget.remainingMs();
      if (waitMs > 0) {
        await budget.track(waitWithCap(prefetchPromise, waitMs, signal));
      }
    }

    const calCtx = this.buildCalibrationContext(payload);
    if (format !== "m3u8") {
      calCtx.audioSyncMode = "off";
    }
    subtitleService.registerCalibrationContext(
      pageUrl,
      calCtx,
      payload.subCandidates,
    );

    if (payload.subCandidates && payload.subCandidates.length > 0) {
      const calibrationPromise = subtitleService.calibrateWyzieSubtitles(
        payload.subCandidates,
        pageUrl,
        calCtx,
      );
      if (CONFIG.SUBTITLE_READY_WAIT_MS > 0 && !signal?.aborted) {
        const calWaitMs = Math.max(
          budget.remainingMs(),
          Math.min(
            CONFIG.SUBTITLE_READY_WAIT_MS,
            TIMEOUTS.SUBTITLE.CALIBRATION_WAIT_CAP_MS,
          ),
        );
        if (calWaitMs > 0) {
          await waitWithCap(calibrationPromise, calWaitMs, signal);
        }
      }
    }
  }

  private buildPayloadFromVideoReq(
    videoReq: RequestData,
    format: VideoStreamInfo["format"],
    pageUrl: string,
    identityUrl?: string,
  ): { payload: CachedVideoPayload; frameRate?: number } {
    const payload: CachedVideoPayload = {
      video: {
        url: videoReq.url,
        format,
        headers: videoReq.headers,
        body: videoReq.body,
      },
      extractedAt: Date.now(),
      ...(identityUrl ? { identityUrl } : {}),
    };
    const initialSubCandidates = extractInitialSubCandidates(
      videoReq,
      format === "m3u8",
      pageUrl,
    );
    if (initialSubCandidates) {
      payload.subCandidates = initialSubCandidates;
    }
    const masterMeta =
      format === "m3u8" && payload.video.body
        ? extractMasterVideoMeta(payload.video.body)
        : {};
    if (masterMeta.frameRate) {
      payload.frameRate = masterMeta.frameRate;
    }
    return { payload, frameRate: masterMeta.frameRate };
  }

  private async prepareDashPayloadIfNeeded(
    payload: CachedVideoPayload,
    format: VideoStreamInfo["format"],
    frameRate: number | undefined,
    signal?: AbortSignal,
  ): Promise<{
    effectiveFormat: VideoStreamInfo["format"];
    frameRate?: number;
    dashConverted: boolean;
  }> {
    if (format !== "mpd" && !isDashMpdBody(payload.video.body)) {
      return { effectiveFormat: format, frameRate, dashConverted: false };
    }

    let mpdXml = isDashMpdBody(payload.video.body)
      ? payload.video.body!
      : "";
    if (!mpdXml) {
      try {
        mpdXml = await this.fetchDashMpdText(
          payload.video.url,
          payload.video.headers,
          signal,
        );
        payload.video.body = mpdXml;
      } catch (err) {
        logger.warn(
          `Failed to fetch MPD body for ${payload.video.url.slice(0, 120)}: ${err instanceof Error ? err.message : err}`,
          "VideoScraperService",
        );
        payload.video.format = "mpd";
        return { effectiveFormat: "mpd", frameRate, dashConverted: false };
      }
    }

    const converted = convertDashMpdToHls(mpdXml, payload.video.url);
    if (!converted) {
      logger.info(
        `MPD not converted to HLS (DRM/live/SegmentBase); keeping proxied MPD fallback for: ${payload.video.url.slice(0, 120)}`,
        "VideoScraperService",
      );
      payload.video.format = "mpd";
      return { effectiveFormat: "mpd", frameRate, dashConverted: false };
    }

    const variantUrls: string[] = [];
    for (const [variantUrl, mediaBody] of converted.mediaPlaylists) {
      playlistHarvesterService.cacheVariantBody(variantUrl, mediaBody);
      variantUrls.push(variantUrl);
    }
    payload.variantUrls = variantUrls;
    payload.video.format = "m3u8";
    payload.video.body = converted.masterPlaylist;
    if (converted.durationSec > 0) {
      payload.duration = converted.durationSec;
    }
    payload.firstPts = 0;
    const resolvedFps = converted.frameRate ?? frameRate;
    if (resolvedFps) {
      payload.frameRate = resolvedFps;
    }
    logger.info(
      `Converted Clear-DASH MPD to HLS (${converted.mediaPlaylists.size} rendition(s), dur=${converted.durationSec}s) for: ${payload.video.url.slice(0, 120)}`,
      "VideoScraperService",
    );
    return {
      effectiveFormat: "m3u8",
      frameRate: resolvedFps,
      dashConverted: true,
    };
  }

  private async prepareRemuxPayloadIfNeeded(
    payload: CachedVideoPayload,
    format: VideoStreamInfo["format"],
    frameRate: number | undefined,
    pageUrl: string,
    signal?: AbortSignal,
  ): Promise<{
    effectiveFormat: VideoStreamInfo["format"];
    frameRate?: number;
    remuxConverted: boolean;
  }> {
    if (
      !CONFIG.ENABLE_MEDIA_REMUX ||
      (format !== "mp4" && format !== "mkv")
    ) {
      return { effectiveFormat: format, frameRate, remuxConverted: false };
    }

    const converted = await buildRemuxHlsFromMediaUrl({
      url: payload.video.url,
      format,
      headers: playlistHarvesterService.pickForwardableHeaders(
        payload.video.headers,
      ),
      pageUrl,
      signal,
    }).catch(() => null);

    if (!converted) {
      return { effectiveFormat: format, frameRate, remuxConverted: false };
    }

    const forwardable = playlistHarvesterService.pickForwardableHeaders(
      payload.video.headers,
    );
    const remuxMeta: RemuxProxyMeta = {
      u: payload.video.url,
      vc: converted.videoCodec,
      ca: converted.copyAudio,
      ...(getHeader(forwardable, "referer")
        ? { r: getHeader(forwardable, "referer") }
        : { r: pageUrl }),
      ...(getHeader(forwardable, "origin")
        ? { o: getHeader(forwardable, "origin") }
        : {}),
      s: pageUrl,
      ...(getHeader(forwardable, "user-agent")
        ? { ua: getHeader(forwardable, "user-agent") }
        : {}),
    };

    const variantUrls: string[] = [];
    for (const [variantUrl, mediaBody] of converted.mediaPlaylists) {
      playlistHarvesterService.cacheRemuxVariant(variantUrl, mediaBody, remuxMeta);
      variantUrls.push(variantUrl);
    }
    payload.variantUrls = variantUrls;
    payload.video.format = "m3u8";
    payload.video.body = converted.masterPlaylist;
    if (converted.durationSec > 0) {
      payload.duration = converted.durationSec;
    }
    payload.firstPts = 0;
    const resolvedFps = converted.frameRate ?? frameRate;
    if (resolvedFps) {
      payload.frameRate = resolvedFps;
    }
    logger.info(
      `Converted ${format.toUpperCase()} to on-demand HLS (${converted.segmentCount} keyframe seg(s), dur=${converted.durationSec}s, vc=${converted.videoCodec}, audio=${converted.copyAudio ? "copy" : "aac"}) for: ${payload.video.url.slice(0, 120)}`,
      "VideoScraperService",
    );
    return {
      effectiveFormat: "m3u8",
      frameRate: resolvedFps,
      remuxConverted: true,
    };
  }

  private async preparePlayableMediaPayload(
    payload: CachedVideoPayload,
    format: VideoStreamInfo["format"],
    frameRate: number | undefined,
    pageUrl: string,
    signal?: AbortSignal,
  ): Promise<{
    effectiveFormat: VideoStreamInfo["format"];
    frameRate?: number;
    dashConverted: boolean;
    remuxConverted: boolean;
  }> {
    const dashRes = await this.prepareDashPayloadIfNeeded(
      payload,
      format,
      frameRate,
      signal,
    );
    if (dashRes.dashConverted || dashRes.effectiveFormat === "mpd") {
      return {
        effectiveFormat: dashRes.effectiveFormat,
        frameRate: dashRes.frameRate,
        dashConverted: dashRes.dashConverted,
        remuxConverted: false,
      };
    }
    const remuxRes = await this.prepareRemuxPayloadIfNeeded(
      payload,
      dashRes.effectiveFormat,
      dashRes.frameRate,
      pageUrl,
      signal,
    );
    return {
      effectiveFormat: remuxRes.effectiveFormat,
      frameRate: remuxRes.frameRate,
      dashConverted: false,
      remuxConverted: remuxRes.remuxConverted,
    };
  }

  private cacheNotFound(cacheKey: string): never {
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
    if (parseEmbedVideoIdentity(identityUrl)) {
      subtitleService.registerPageIdentity(url, identityUrl);
    }
    const probes = this.startSpeculativeProbes(url, identityUrl, signal);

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
      this.cacheNotFound(cacheKey);
    }

    let effectiveIdentityUrl = probes.identity ? identityUrl : undefined;
    let activeProbes = probes;
    if (!activeProbes.identity) {
      const discoveredIdentity = [
        videoReq.frameUrl,
        getHeader(videoReq.headers, "referer"),
        getHeader(videoReq.headers, "origin"),
      ].find((cand) => cand && Boolean(parseEmbedVideoIdentity(cand)));
      if (discoveredIdentity) {
        effectiveIdentityUrl = discoveredIdentity;
        subtitleService.registerPageIdentity(url, discoveredIdentity);
        activeProbes = this.startSpeculativeProbes(url, discoveredIdentity, signal);
      }
    }

    const rawFormat = detectVideoFormat(videoReq.url);
    const built = this.buildPayloadFromVideoReq(
      videoReq,
      rawFormat,
      url,
      effectiveIdentityUrl,
    );
    let payload = built.payload;
    const prepared = await this.preparePlayableMediaPayload(
      payload,
      rawFormat,
      built.frameRate,
      url,
      signal,
    );
    const format = prepared.effectiveFormat;
    const budget = new SubtitleWaitBudget(CONFIG.SUBTITLE_READY_WAIT_MS);
    let prefetchPromise: Promise<void> | null = null;

    if (format === "m3u8") {
      const [discoveredPrefetch, initialHarvested] = await Promise.all([
        this.discoverSubtitlesForPayload({
          targetPayload: payload,
          getActivePayload: () => payload,
          pageUrl: url,
          probes: activeProbes,
          budget,
          frameRate: prepared.frameRate,
          signal,
        }),
        prepared.dashConverted
          ? playlistHarvesterService.verifyConvertedDashPlayable(payload, signal)
          : prepared.remuxConverted
            ? Promise.resolve(1)
            : playlistHarvesterService.harvestVariantPlaylists(payload, signal, {
                probePts: true,
              }),
      ]);
      prefetchPromise = discoveredPrefetch?.promise ?? null;
      let harvested = initialHarvested;

      if (signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }

      if (harvested === 0 && !server && videoReq.hasServerMenu) {
        const recovered = await this.recoverWithFallbackServer({
          pageUrl: url,
          primaryVideoUrl: payload.video.url,
          isEmbed,
          identityUrl: effectiveIdentityUrl,
          probes: activeProbes,
          budget,
          signal,
          onRecoveredPayload: (alt) => {
            payload = alt;
          },
        });
        if (recovered) {
          payload = recovered.payload;
          prefetchPromise = recovered.prefetchPromise;
          harvested = 1;
        }
      }

      if (signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      if (harvested === 0) {
        this.cacheNotFound(cacheKey);
      }
      await this.collectLateMasterSubtitleRenditions(payload, url, signal);
    } else {
      const discovered = await this.discoverSubtitlesForPayload({
        targetPayload: payload,
        getActivePayload: () => payload,
        pageUrl: url,
        probes: activeProbes,
        budget,
        frameRate: built.frameRate,
        signal,
      });
      prefetchPromise = discovered?.promise ?? null;
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
    }

    cookieStore.record(url, payload.video.url, payload.video.headers);

    await this.finalizePayloadSubtitles(
      payload,
      payload.video.format,
      url,
      prefetchPromise,
      budget,
      signal,
    );

    activeProbes.responseReturned = true;
    this.videoCache.set(cacheKey, payload, CONFIG.VOD_CACHE_TTL_MS);
    return payload;
  }
}

export const videoScraperService = new VideoScraperService();
