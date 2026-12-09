import {
  CONFIG,
  getSubtitleLanguagePriority,
  hasSubtitleLlmConfigured,
  TIMEOUTS,
} from "../config";
import { logger } from "../logger";
import { parseEmbedVideoIdentity } from "../utils/embedSubtitles";
import {
  DEFAULT_USER_AGENT,
  fetchWith403Fallback,
  raceWithTimeout,
  smartFetch,
  withTimeoutSignal,
} from "../utils/http";
import { runCoalesced, type InFlightEntry } from "../utils/inFlight";
import {
  fetchTmdbMediaHint,
  formatSubtitleMediaHint,
  isLlmSubtitleUrl,
  parseLlmSubtitleUrl,
  translateVttWithGemini,
} from "../utils/llmSubtitle";
import { resolveUrlWithBaseParams } from "../utils/m3u8";
import { Semaphore } from "../utils/semaphore";
import { extractSubtitleFromZip, isSubdlSubtitleUrl } from "../utils/subdl";
import {
  assessSubtitleContentQuality,
  canonicalizeLanguageCode,
  decodeSubtitleBuffer,
  extractDurationFromVtt,
  inferLanguageFromUrl,
  isMachineTranslatedSubtitleUrl,
  isWyzieSubtitleUrl,
  mergeHlsVttSegments,
  normalizeSubtitleTracks,
  srtToVtt,
  type RawSubtitleCandidate,
  type SubtitleContentQuality,
  type SubtitleTrack,
} from "../utils/subtitles";
import { TtlCache } from "../utils/ttlCache";
import { fetchWyzieSubtitlesDetailed, wyzieToCandidates } from "../utils/wyzie";
import {
  countVttCues,
  isDirectSubtitleCandidate,
  isPublicExternalSubtitleUrl,
  isWyzieExpiredError,
  pickByLanguagePriority,
  readBoundedSubtitleBytes,
  selectHlsSyncSampleUrls,
} from "./subtitleShared";

export interface WyzieRefreshMeta {
  identity: { tmdbId: string; season?: number; episode?: number };
  language: string;
  targetFps?: number;
}

export interface SubtitleIdentity {
  kind?: "movie" | "tv";
  tmdbId: string;
  season?: number;
  episode?: number;
}

export interface SubtitleStoreHooks {
  onWyzieRefreshStart?: (tmdbPrefix: string) => void;
  onSyncStateInvalidated?: (url: string) => void;
  onFallbackToWyzie?: (
    identity: SubtitleIdentity,
    language: string,
    signal?: AbortSignal,
    targetFps?: number,
  ) => Promise<RawSubtitleCandidate[]>;
  onFallbackToSubdl?: (
    identity: SubtitleIdentity,
    language: string,
    signal?: AbortSignal,
    targetFps?: number,
  ) => Promise<RawSubtitleCandidate[]>;
}

/**
 * Owns raw WebVTT fetching, SRT/ZIP/HLS-VTT conversion, candidate metadata,
 * dead-URL tracking, and verification/preloading into `subCache`.
 */
export class SubtitleStore {
  readonly subCache = new TtlCache<string>(CONFIG.SUBTITLE_CACHE_TTL_MS);
  readonly backupUrlsMap = new TtlCache<string[]>(CONFIG.SUBTITLE_CACHE_TTL_MS);
  readonly langHintMap = new TtlCache<string>(CONFIG.SUBTITLE_CACHE_TTL_MS);
  readonly deadSubtitleUrlCache = new TtlCache<boolean>(10 * 60 * 1000);
  readonly wyzieSourceMeta = new TtlCache<WyzieRefreshMeta>(
    CONFIG.SUBTITLE_CACHE_TTL_MS,
  );
  readonly rescuedExternalUrls = new TtlCache<string>(
    CONFIG.SUBTITLE_CACHE_TTL_MS,
  );
  private readonly identityUrlByPage = new TtlCache<string>(
    CONFIG.VOD_CACHE_TTL_MS,
  );
  private readonly pageDurationByPage = new TtlCache<number>(
    CONFIG.VOD_CACHE_TTL_MS,
  );
  // Tracks poor-quality subtitles cached during background prefetch (allowProviderFallback=false)
  // so the first real playback request can still upgrade them via external providers.
  private readonly unupgradedQualityCache = new TtlCache<{
    score: number;
    lang?: string;
  }>(CONFIG.SUBTITLE_CACHE_TTL_MS);
  private readonly qualityCache = new TtlCache<SubtitleContentQuality>(
    CONFIG.SUBTITLE_CACHE_TTL_MS,
  );
  private readonly englishSourceByPage = new TtlCache<RawSubtitleCandidate[]>(
    CONFIG.VOD_CACHE_TTL_MS,
  );
  private readonly mediaHintByPage = new TtlCache<string>(
    CONFIG.VOD_CACHE_TTL_MS,
  );
  private readonly releaseByUrl = new TtlCache<string>(
    CONFIG.SUBTITLE_CACHE_TTL_MS,
  );
  private readonly partialLlmUrls = new TtlCache<boolean>(CONFIG.SUBTITLE_CACHE_TTL_MS);
  private readonly partialSegmentState = new TtlCache<boolean>(30_000);
  private inFlightSubtitles = new Map<string, InFlightEntry<string>>();
  private inFlightProviderFallbacks = new Map<string, InFlightEntry<string | null>>();
  private hooks: SubtitleStoreHooks = {};

  setHooks(hooks: SubtitleStoreHooks): void {
    this.hooks = hooks;
  }

  registerPageIdentity(pageUrl: string, identityUrl?: string): void {
    if (pageUrl && identityUrl && parseEmbedVideoIdentity(identityUrl)) {
      this.identityUrlByPage.set(pageUrl, identityUrl);
    }
  }

  registerPageDuration(pageUrl: string, durationSec?: number): void {
    if (pageUrl && durationSec && Number.isFinite(durationSec) && durationSec > 0) {
      this.pageDurationByPage.set(pageUrl, durationSec);
    }
  }

  hasPendingQualityUpgrade(url: string): boolean {
    return this.unupgradedQualityCache.get(url) !== undefined;
  }

  async prewarmLlmUpgrade(
    url: string,
    referer: string,
    langHint?: string,
  ): Promise<void> {
    const lang = canonicalizeLanguageCode(langHint || this.inferLangHintFromUrl(url));
    if (!hasSubtitleLlmConfigured() || !lang || lang === "en") return;
    await this.tryTranslateViaGeminiL4(
      url,
      lang,
      referer,
      undefined,
      this.subCache.get(url),
    );
  }

  isPartialSubtitle(url: string): boolean {
    return this.partialLlmUrls.get(url) === true;
  }

  isSubtitleSegmentComplete(
    url: string,
    startSec: number,
    endSec?: number,
  ): boolean {
    if (!this.partialLlmUrls.get(url)) return true;
    const key = `${url}|${startSec}|${endSec ?? ""}`;
    const state = this.partialSegmentState.get(key);
    return state === true;
  }

  registerCandidateReleaseHints(
    entries: Array<{ url: string; release?: string }>,
  ): void {
    for (const e of entries) {
      if (e.url && e.release && e.release.trim()) {
        this.releaseByUrl.set(e.url, e.release.trim(), CONFIG.SUBTITLE_CACHE_TTL_MS);
      }
    }
  }

  registerPageCandidates(pageUrl: string, candidates: RawSubtitleCandidate[]): void {
    if (!pageUrl || candidates.length === 0) return;
    this.registerCandidateMetadata(candidates);
    const enCandidates = candidates.filter((c) => {
      if (!c.url) return false;
      const code = canonicalizeLanguageCode(c.language || c.label);
      if (code === "en") return true;
      if (!code && inferLanguageFromUrl(c.url)?.code === "en") return true;
      return false;
    });
    if (enCandidates.length > 0) {
      // Prefer direct downloadable captions (.vtt/.srt) over fragmented .m3u8 renditions.
      enCandidates.sort((a, b) => Number(Boolean(a.isRendition)) - Number(Boolean(b.isRendition)));
      this.englishSourceByPage.set(pageUrl, enCandidates);
    }
    const rel =
      candidates
        .map((c) => c.release || this.releaseByUrl.get(c.url))
        .find((r) => Boolean(r && r.trim())) ||
      candidates.find((c) => c.label && c.label.length > 10)?.label;
    const mappedId = this.identityUrlByPage.get(pageUrl);
    const embedId =
      parseEmbedVideoIdentity(pageUrl) ??
      (mappedId ? parseEmbedVideoIdentity(mappedId) : null);
    const hint = formatSubtitleMediaHint(rel, embedId);
    if (hint) {
      this.mediaHintByPage.set(pageUrl, hint);
    }
    if (CONFIG.TMDB_API_KEY && embedId?.tmdbId) {
      void fetchTmdbMediaHint(embedId, CONFIG.TMDB_API_KEY).then((tmdbTitle) => {
        if (!tmdbTitle) return;
        const enriched = formatSubtitleMediaHint(tmdbTitle, embedId);
        if (enriched) {
          this.mediaHintByPage.set(pageUrl, enriched);
        }
      }).catch(() => {});
    }
  }

  private async resolveMediaHintAsync(
    referer?: string,
    srcUrl?: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const mappedId = referer ? this.identityUrlByPage.get(referer) : undefined;
    const embedId =
      (referer ? parseEmbedVideoIdentity(referer) : null) ??
      (mappedId ? parseEmbedVideoIdentity(mappedId) : null);
    if (CONFIG.TMDB_API_KEY && embedId?.tmdbId) {
      const tmdbTitle = await fetchTmdbMediaHint(
        embedId,
        CONFIG.TMDB_API_KEY,
        signal,
      ).catch(() => null);
      if (tmdbTitle) {
        const enriched = formatSubtitleMediaHint(tmdbTitle, embedId);
        if (enriched) {
          if (referer) this.mediaHintByPage.set(referer, enriched);
          return enriched;
        }
      }
    }
    if (referer) {
      const cached = this.mediaHintByPage.get(referer);
      if (cached) return cached;
    }
    const rel = srcUrl ? this.releaseByUrl.get(srcUrl) : undefined;
    return formatSubtitleMediaHint(rel, embedId);
  }

  private scoreFetchedVtt(
    vttText: string,
    expectedLang?: string,
    referer?: string,
    urlKey?: string,
  ): SubtitleContentQuality {
    const videoDurationSec = referer ? this.pageDurationByPage.get(referer) : undefined;
    const q = assessSubtitleContentQuality(vttText, expectedLang, { videoDurationSec });
    if (urlKey) {
      this.qualityCache.set(urlKey, q, CONFIG.SUBTITLE_CACHE_TTL_MS);
    }
    return q;
  }

  getSubtitleDuration(subUrl: string): number | undefined {
    const cached = this.subCache.get(subUrl);
    if (cached) {
      const dur = extractDurationFromVtt(cached);
      if (dur > 0) return dur;
    }
    return undefined;
  }

  isSubtitleCached(url: string): boolean {
    return this.subCache.get(url) !== undefined;
  }

  isRescuedExternal(url: string): boolean {
    return this.rescuedExternalUrls.get(url) !== undefined;
  }

  registerCandidateMetadata(candidates: RawSubtitleCandidate[]): void {
    for (const c of candidates) {
      if (!c.url) continue;
      if (c.language) {
        this.langHintMap.set(c.url, c.language);
      }
      if (c.backupUrls && c.backupUrls.length > 0) {
        this.backupUrlsMap.set(c.url, c.backupUrls);
      }
    }
  }

  inferLangHintFromUrl(url: string): string | undefined {
    const mapped = this.langHintMap.get(url);
    if (mapped) return mapped;
    if (/vietnamese|[/_.-]vi(?:[._/?&-]|$)/i.test(url)) return "vi";
    return undefined;
  }

  normalizeCandidates(
    candidates: RawSubtitleCandidate[],
    requestOrigin: string,
    pageUrl?: string,
    preferredLanguages?: readonly string[],
  ): SubtitleTrack[] {
    try {
      if (pageUrl) {
        this.registerPageCandidates(pageUrl, candidates);
      } else {
        this.registerCandidateMetadata(candidates);
      }
      const normalized = normalizeSubtitleTracks(
        candidates,
        requestOrigin,
        pageUrl,
        preferredLanguages ?? getSubtitleLanguagePriority(),
        (trackUrl) => this.qualityCache.get(trackUrl),
      );
      for (const t of normalized) {
        if (t.url && t.language && t.language !== "und" && !this.langHintMap.get(t.url)) {
          this.langHintMap.set(t.url, t.language);
        }
      }
      return normalized;
    } catch (err) {
      logger.warn(
        `Subtitle candidate normalization failed: ${err instanceof Error ? err.message : err}`,
        "SubtitleService",
      );
      return [];
    }
  }

  private async runPendingQualityUpgrade(
    url: string,
    referer: string | undefined,
    signal: AbortSignal | undefined,
    explicitLang: string | undefined,
    pendingUpgrade: { score: number; lang?: string },
    fallbackVtt: string,
    abortGraceMs: number,
    allowLlmUpgrade: boolean,
  ): Promise<string> {
    const langHint =
      explicitLang || pendingUpgrade.lang || this.inferLangHintFromUrl(url);
    const upgradedVtt = await runCoalesced(
      this.inFlightProviderFallbacks,
      url,
      async (fbSignal) => {
        try {
          const res = await this.tryFallbackToExternalProviders(
            url,
            referer,
            fbSignal,
            langHint,
            pendingUpgrade.score,
            fallbackVtt,
            allowLlmUpgrade,
          );
          this.unupgradedQualityCache.delete(url);
          return res;
        } catch (err) {
          if (fbSignal.aborted) throw err;
          this.unupgradedQualityCache.delete(url);
          return null;
        }
      },
      signal,
      undefined,
      { abortGraceMs },
    );
    if (upgradedVtt !== null) return upgradedVtt;
    return this.subCache.get(url) ?? fallbackVtt;
  }

  async getRawSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
    allowProviderFallback: boolean = false,
    explicitLang?: string,
    allowLlmUpgrade: boolean = allowProviderFallback,
    segmentRange?: { startSec: number; endSec?: number },
  ): Promise<string> {
    const abortGraceMs = Math.min(CONFIG.VOD_SCRAPE_ABORT_GRACE_MS, 5000);
    const pendingUpgrade = allowProviderFallback
      ? this.unupgradedQualityCache.get(url)
      : undefined;
    const isPartial = this.partialLlmUrls.get(url) === true;
    const cached = isPartial ? undefined : this.subCache.get(url);
    if (cached && !pendingUpgrade) return cached;

    if (cached && pendingUpgrade) {
      return this.runPendingQualityUpgrade(
        url,
        referer,
        signal,
        explicitLang,
        pendingUpgrade,
        cached,
        abortGraceMs,
        allowLlmUpgrade,
      );
    }
    const coalesceKey =
      isLlmSubtitleUrl(url) && segmentRange
        ? `${url}#seg:${segmentRange.startSec}:${segmentRange.endSec ?? ""}`
        : url;
    try {
      const vtt = await runCoalesced(
        this.inFlightSubtitles,
        coalesceKey,
        (fetchSignal) =>
          this.fetchAndCacheSubtitle(url, referer, userAgent, fetchSignal, {
            expectedLang: explicitLang,
            allowQualityUpgrade: allowProviderFallback,
            allowLlmUpgrade,
            segmentRange,
          }),
        signal,
        undefined,
        { abortGraceMs },
      );
      const postPending = allowProviderFallback
        ? this.unupgradedQualityCache.get(url)
        : undefined;
      if (postPending) {
        return this.runPendingQualityUpgrade(
          url,
          referer,
          signal,
          explicitLang,
          postPending,
          vtt,
          abortGraceMs,
          allowLlmUpgrade,
        );
      }
      return vtt;
    } catch (err) {
      if (allowProviderFallback && !signal?.aborted) {
        const langHint = explicitLang || this.inferLangHintFromUrl(url);
        const rescuedVtt = await runCoalesced(
          this.inFlightProviderFallbacks,
          url,
          (fbSignal) =>
            this.tryFallbackToExternalProviders(
              url,
              referer,
              fbSignal,
              langHint,
              undefined,
              undefined,
              allowLlmUpgrade,
            ),
          signal,
          undefined,
          { abortGraceMs },
        );
        if (rescuedVtt !== null) return rescuedVtt;
      }
      throw err;
    }
  }

  async fetchSingleSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
    langHint?: string,
    segmentRange?: { startSec: number; endSec?: number },
  ): Promise<string> {
    if (isLlmSubtitleUrl(url)) {
      const parsed = parseLlmSubtitleUrl(url);
      if (!parsed) {
        throw new Error("Invalid Gemini subtitle URL");
      }
      const enVtt =
        this.subCache.get(parsed.srcUrl) ??
        (await this.getRawSubtitle(
          parsed.srcUrl,
          referer,
          userAgent,
          signal,
          false,
          "en",
          false,
        ));
      const mediaHint = await this.resolveMediaHintAsync(referer, parsed.srcUrl, signal);
      const llmRes = await translateVttWithGemini(enVtt, {
        targetLang: parsed.targetLang,
        mediaHint,
        segmentRange,
        lazyLookahead: Boolean(segmentRange),
        signal,
        onFullReady: (fullVtt) => {
          this.partialLlmUrls.delete(url);
          this.subCache.set(url, fullVtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
          this.qualityCache.set(
            url,
            this.scoreFetchedVtt(fullVtt, parsed.targetLang, referer),
            CONFIG.SUBTITLE_CACHE_TTL_MS,
          );
          this.hooks.onSyncStateInvalidated?.(url);
        },
      });
      if (!llmRes) {
        throw new Error("Gemini subtitle translation failed");
      }
      if (llmRes.isPartial) {
        this.partialLlmUrls.set(url, true, CONFIG.SUBTITLE_CACHE_TTL_MS);
        if (segmentRange) {
          this.partialSegmentState.set(
            `${url}|${segmentRange.startSec}|${segmentRange.endSec ?? ""}`,
            llmRes.segmentComplete === true,
            30_000,
          );
        }
      } else {
        this.partialLlmUrls.delete(url);
      }
      return llmRes.vtt;
    }

    const isPublicExternal = isPublicExternalSubtitleUrl(url);
    const headers: Record<string, string> = {
      "user-agent": isPublicExternal
        ? DEFAULT_USER_AGENT
        : userAgent || DEFAULT_USER_AGENT,
    };
    if (referer && !isPublicExternal) {
      headers["referer"] = referer;
    }

    if (isSubdlSubtitleUrl(url) || url.toLowerCase().includes(".zip")) {
      const res = await smartFetch(url, {
        headers,
        signal: withTimeoutSignal(TIMEOUTS.SUBTITLE.SUBDL_ZIP_FETCH_MS, signal),
      });
      if (!res.ok) {
        throw new Error(`Failed to fetch Subdl zip: HTTP ${res.status}`);
      }
      const rawBytes = await readBoundedSubtitleBytes(res);
      const buf = Buffer.from(
        rawBytes.buffer,
        rawBytes.byteOffset,
        rawBytes.byteLength,
      );

      let targetEp: number | undefined;
      try {
        const u = new URL(url);
        const epStr =
          u.searchParams.get("target_ep") || u.searchParams.get("ep");
        if (epStr) targetEp = parseInt(epStr, 10);
      } catch {}

      const srtText = extractSubtitleFromZip(buf, targetEp, langHint);
      if (!srtText) {
        throw new Error("No subtitle found in Subdl zip archive");
      }
      return srtToVtt(srtText);
    }

    const res = await fetchWith403Fallback(url, {
      headers,
      timeoutMs: TIMEOUTS.SUBTITLE.FILE_FETCH_MS,
      signal,
      tryOriginStrip: false,
    });
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      throw new Error(`Failed to fetch subtitle: HTTP ${res.status}`);
    }

    const rawBytes = await readBoundedSubtitleBytes(res);
    const decoded = decodeSubtitleBuffer(rawBytes, langHint);
    return decoded.trimStart().startsWith("#EXTM3U")
      ? this.mergeRenditionToVtt(decoded, url, headers, signal)
      : srtToVtt(decoded);
  }

  private resolveWyzieRefreshMeta(url: string): WyzieRefreshMeta | null {
    const stored = this.wyzieSourceMeta.get(url);
    if (stored) return stored;

    try {
      const parsed = new URL(url);
      const tmdbId = parsed.searchParams.get("id") || "";
      if (!/^\d+$/.test(tmdbId)) return null;
      const seasonRaw = Number(parsed.searchParams.get("season"));
      const episodeRaw = Number(parsed.searchParams.get("episode"));
      const rawLang =
        parsed.searchParams.get("lang") ||
        parsed.searchParams.get("language") ||
        parsed.searchParams.get("target") ||
        this.inferLangHintFromUrl(url) ||
        "";
      const language = canonicalizeLanguageCode(rawLang);
      if (!language) return null;
      return {
        identity: {
          tmdbId,
          ...(Number.isInteger(seasonRaw) && seasonRaw > 0
            ? { season: seasonRaw }
            : {}),
          ...(Number.isInteger(episodeRaw) && episodeRaw > 0
            ? { episode: episodeRaw }
            : {}),
        },
        language,
      };
    } catch {
      return null;
    }
  }

  private async tryRefreshExpiredWyzie(
    url: string,
    signal?: AbortSignal,
    langHint?: string,
  ): Promise<string | null> {
    if (!isWyzieSubtitleUrl(url) || !CONFIG.WYZIE_API_KEY || signal?.aborted) {
      return null;
    }
    const meta = this.resolveWyzieRefreshMeta(url);
    if (!meta) return null;

    const prefix = `wyzie:${meta.identity.tmdbId}:${meta.identity.season ?? 0}:${meta.identity.episode ?? 0}:`;
    this.hooks.onWyzieRefreshStart?.(prefix);

    let freshRes;
    try {
      freshRes = await fetchWyzieSubtitlesDetailed(CONFIG.WYZIE_API_KEY, {
        ...meta.identity,
        languages: [meta.language],
        signal,
        targetFps: meta.targetFps,
      });
    } catch {
      return null;
    }
    if (!freshRes.ok || signal?.aborted) return null;

    const candidates = wyzieToCandidates(freshRes.subtitles);
    if (candidates.length === 0) return null;

    const picked =
      candidates.find(
        (c) =>
          canonicalizeLanguageCode(c.language || c.label) === meta.language,
      ) ?? candidates[0]!;
    const allUrls = Array.from(
      new Set([picked.url, ...(picked.backupUrls || [])].filter(Boolean)),
    );
    const nonIdentical = allUrls.filter((u) => u !== url);
    const tryUrls = nonIdentical.length > 0 ? nonIdentical : allUrls;

    for (const candidateUrl of tryUrls) {
      if (signal?.aborted) return null;
      try {
        const vtt = await this.fetchSingleSubtitle(
          candidateUrl,
          undefined,
          undefined,
          signal,
          langHint,
        );
        if (countVttCues(vtt, 1) >= 1) {
          this.registerCandidateMetadata(candidates);
          this.wyzieSourceMeta.set(candidateUrl, meta);
          this.hooks.onSyncStateInvalidated?.(url);
          this.hooks.onSyncStateInvalidated?.(candidateUrl);
          this.deadSubtitleUrlCache.delete(url);
          this.deadSubtitleUrlCache.delete(candidateUrl);
          this.subCache.set(url, vtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
          this.subCache.set(candidateUrl, vtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
          logger.info(
            `Refreshed expired Wyzie subtitle link for TMDB ${meta.identity.tmdbId} (${meta.language})`,
            "SubtitleService",
          );
          return vtt;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }
    return null;
  }

  private async resolveEnglishVttForPage(
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
    excludeUrl?: string,
  ): Promise<{ vtt: string; url: string } | null> {
    if (!referer) return null;
    const candidates = this.englishSourceByPage.get(referer);
    if (!candidates || candidates.length === 0) return null;

    for (const c of candidates) {
      if (!c.url || c.url === excludeUrl || signal?.aborted) continue;
      const cached = this.subCache.get(c.url);
      if (cached && countVttCues(cached, 5) >= 5) return { vtt: cached, url: c.url };
      try {
        const fetched = await this.fetchSingleSubtitle(
          c.url,
          referer,
          userAgent,
          signal,
          "en",
        );
        if (countVttCues(fetched, 5) >= 5) {
          this.subCache.set(c.url, fetched, CONFIG.SUBTITLE_CACHE_TTL_MS);
          return { vtt: fetched, url: c.url };
        }
      } catch {
        if (signal?.aborted) return null;
      }
    }
    return null;
  }

  private async tryTranslateViaGeminiL4(
    url: string,
    language: string,
    referer: string | undefined,
    signal: AbortSignal | undefined,
    fallbackExistingVtt?: string,
  ): Promise<string | null> {
    if (!hasSubtitleLlmConfigured() || language === "en" || signal?.aborted) {
      return null;
    }
    const enSource = await this.resolveEnglishVttForPage(
      referer,
      undefined,
      signal,
      url,
    );
    if (!enSource || signal?.aborted) return null;

    const mediaHint = await this.resolveMediaHintAsync(referer, enSource.url, signal);
    const llmRes = await translateVttWithGemini(enSource.vtt, {
      targetLang: language,
      fallbackVtt: fallbackExistingVtt,
      mediaHint,
      signal,
      onFullReady: (fullVtt) => {
        this.partialLlmUrls.delete(url);
        this.hooks.onSyncStateInvalidated?.(url);
        this.subCache.set(url, fullVtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
        this.qualityCache.set(
          url,
          this.scoreFetchedVtt(fullVtt, language, referer),
          CONFIG.SUBTITLE_CACHE_TTL_MS,
        );
      },
    });
    if (!llmRes) return null;

    this.deadSubtitleUrlCache.delete(url);
    this.unupgradedQualityCache.delete(url);
    if (llmRes.isPartial) {
      this.partialLlmUrls.set(url, true, CONFIG.SUBTITLE_CACHE_TTL_MS);
      this.subCache.set(url, llmRes.vtt, 15_000);
      logger.info(
        `ProxySub quality-upgrade -> Gemini (${llmRes.translatedCues}/${llmRes.totalCues} opening cues ready; finishing rest in background) (${language})`,
        "SubtitleService",
      );
    } else {
      this.partialLlmUrls.delete(url);
      this.hooks.onSyncStateInvalidated?.(url);
      this.subCache.set(url, llmRes.vtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
      this.qualityCache.set(
        url,
        this.scoreFetchedVtt(llmRes.vtt, language, referer),
        CONFIG.SUBTITLE_CACHE_TTL_MS,
      );
      logger.info(
        `ProxySub quality-upgrade -> Gemini succeeded (${llmRes.translatedCues} cues, cache=${llmRes.fromDiskCache}) (${language})`,
        "SubtitleService",
      );
    }
    return llmRes.vtt;
  }

  private async tryFallbackToExternalProviders(
    url: string,
    referer?: string,
    signal?: AbortSignal,
    langHint?: string,
    upgradeFloorScore?: number,
    fallbackExistingVtt?: string,
    allowLlmUpgrade: boolean = true,
  ): Promise<string | null> {
    if (
      signal?.aborted ||
      isSubdlSubtitleUrl(url) ||
      isLlmSubtitleUrl(url)
    ) {
      return null;
    }
    const meta = this.resolveWyzieRefreshMeta(url);
    const mappedIdentityUrl = referer ? this.identityUrlByPage.get(referer) : undefined;
    const embedId =
      (referer ? parseEmbedVideoIdentity(referer) : null) ??
      (mappedIdentityUrl ? parseEmbedVideoIdentity(mappedIdentityUrl) : null);
    const tmdbId = meta?.identity.tmdbId || embedId?.tmdbId;
    const language =
      meta?.language ||
      canonicalizeLanguageCode(langHint) ||
      canonicalizeLanguageCode(inferLanguageFromUrl(url)?.code);
    if (!language) return null;

    const providerSignal =
      upgradeFloorScore !== undefined
        ? withTimeoutSignal(TIMEOUTS.SUBTITLE.QUALITY_UPGRADE_BUDGET_MS, signal)
        : signal;

    const providers: Array<{
      name: "Wyzie" | "Subdl";
      enabled: boolean;
      probe?: SubtitleStoreHooks["onFallbackToWyzie"];
    }> = [
      {
        name: "Wyzie",
        enabled: Boolean(CONFIG.WYZIE_API_KEY) && !isWyzieSubtitleUrl(url),
        probe: this.hooks.onFallbackToWyzie,
      },
      {
        name: "Subdl",
        enabled: Boolean(CONFIG.SUBDL_API_KEY),
        probe: this.hooks.onFallbackToSubdl,
      },
    ];

    let bestVtt: string | null = null;
    let bestUrl = "";
    let bestProvider: "Wyzie" | "Subdl" = "Wyzie";
    let bestScore = upgradeFloorScore ?? -1;

    if (tmdbId) {
      const identity: SubtitleIdentity = {
        ...(embedId?.kind
          ? { kind: embedId.kind }
          : meta?.identity.season || meta?.identity.episode || embedId?.season || embedId?.episode
            ? { kind: "tv" as const }
            : { kind: "movie" as const }),
        tmdbId,
        ...(meta?.identity.season ?? embedId?.season
          ? { season: meta?.identity.season ?? embedId?.season }
          : {}),
        ...(meta?.identity.episode ?? embedId?.episode
          ? { episode: meta?.identity.episode ?? embedId?.episode }
          : {}),
      };

      for (const provider of providers) {
        if (!provider.enabled || !provider.probe || providerSignal?.aborted) continue;
        let candidates: RawSubtitleCandidate[];
        try {
          candidates = await provider.probe(
            identity,
            language,
            providerSignal,
            meta?.targetFps,
          );
        } catch {
          continue;
        }
        if (candidates.length === 0 || providerSignal?.aborted) continue;

        for (const candidate of candidates) {
          const tryUrls = Array.from(
            new Set([candidate.url, ...(candidate.backupUrls || [])].filter(Boolean)),
          );
          for (const fallbackUrl of tryUrls) {
            if (providerSignal?.aborted) break;
            if (fallbackUrl === url) continue;
            try {
              const vtt = await this.fetchSingleSubtitle(
                fallbackUrl,
                undefined,
                undefined,
                providerSignal,
                langHint || language,
              );
              const quality = this.scoreFetchedVtt(vtt, langHint || language, referer, url);
              if (quality.cueCount === 0) continue;

              if (quality.isAcceptable && quality.score > bestScore) {
                this.hooks.onSyncStateInvalidated?.(url);
                this.deadSubtitleUrlCache.delete(url);
                this.rescuedExternalUrls.set(
                  url,
                  language,
                  CONFIG.SUBTITLE_CACHE_TTL_MS,
                );
                this.subCache.set(url, vtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
                this.subCache.set(fallbackUrl, vtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
                logger.info(
                  `ProxySub ${upgradeFloorScore !== undefined ? "quality-upgrade" : "fallback"} -> ${provider.name} succeeded (score=${quality.score}) for TMDB ${tmdbId} (${language})`,
                  "SubtitleService",
                );
                return vtt;
              }
              if (quality.score > bestScore) {
                bestVtt = vtt;
                bestUrl = fallbackUrl;
                bestProvider = provider.name;
                bestScore = quality.score;
              }
            } catch (err) {
              if (signal?.aborted) throw err;
            }
          }
        }
      }
    }

    if (bestVtt !== null && (upgradeFloorScore === undefined || bestScore >= upgradeFloorScore + 10)) {
      this.hooks.onSyncStateInvalidated?.(url);
      this.deadSubtitleUrlCache.delete(url);
      this.rescuedExternalUrls.set(url, language, CONFIG.SUBTITLE_CACHE_TTL_MS);
      this.subCache.set(url, bestVtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
      if (bestUrl) {
        this.subCache.set(bestUrl, bestVtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
      }
      logger.info(
        `ProxySub ${upgradeFloorScore !== undefined ? "quality-upgrade" : "fallback"} -> ${bestProvider} succeeded (score=${bestScore}) for TMDB ${tmdbId} (${language})`,
        "SubtitleService",
      );
      return bestVtt;
    }

    // L4 Fallback: Translate clean English source track using Gemini when no acceptable track was found.
    if (allowLlmUpgrade) {
      const geminiVtt = await this.tryTranslateViaGeminiL4(
        url,
        language,
        referer,
        signal,
        bestVtt ?? fallbackExistingVtt,
      );
      if (geminiVtt !== null) return geminiVtt;
    }

    return null;
  }

  private async fetchAndCacheSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
    opts?: {
      expectedLang?: string;
      allowQualityUpgrade?: boolean;
      allowLlmUpgrade?: boolean;
      segmentRange?: { startSec: number; endSec?: number };
    },
  ): Promise<string> {
    const langHint = opts?.expectedLang || this.inferLangHintFromUrl(url);
    const backups = this.backupUrlsMap.get(url) || [];
    const allowQualityUpgrade = Boolean(opts?.allowQualityUpgrade);
    const allowLlmUpgrade = opts?.allowLlmUpgrade ?? allowQualityUpgrade;

    let bestVtt: string | null = null;
    let bestScore = -1;
    let bestQuality: SubtitleContentQuality | null = null;
    let primaryError: unknown = null;
    let triedWyzieRefresh = false;

    const recordCandidate = (vtt: string): SubtitleContentQuality => {
      const q = this.scoreFetchedVtt(vtt, langHint, referer);
      if (q.cueCount >= 1 && (bestVtt === null || q.score > bestScore)) {
        bestVtt = vtt;
        bestScore = q.score;
        bestQuality = q;
        if (!this.partialLlmUrls.get(url)) {
          this.qualityCache.set(url, q, CONFIG.SUBTITLE_CACHE_TTL_MS);
        }
      }
      return q;
    };

    try {
      const vttText = await this.fetchSingleSubtitle(
        url,
        referer,
        userAgent,
        signal,
        langHint,
        opts?.segmentRange,
      );
      const q = recordCandidate(vttText);
      if (q.cueCount === 0 && backups.length === 0) {
        throw new Error("Subtitle response yielded invalid or empty WebVTT");
      }
      const isDirectMtToUpgrade =
        hasSubtitleLlmConfigured() &&
        allowQualityUpgrade &&
        allowLlmUpgrade &&
        isMachineTranslatedSubtitleUrl(url) &&
        canonicalizeLanguageCode(langHint) === "vi";
      if (
        isLlmSubtitleUrl(url) ||
        (!isDirectMtToUpgrade &&
          q.isAcceptable &&
          q.cueCount >= (backups.length > 0 ? 5 : 1))
      ) {
        this.unupgradedQualityCache.delete(url);
        if (!this.partialLlmUrls.get(url)) {
          this.subCache.set(url, vttText, CONFIG.SUBTITLE_CACHE_TTL_MS);
        } else if (!isLlmSubtitleUrl(url)) {
          this.subCache.set(url, vttText, 15_000);
        }
        return vttText;
      }
      if (q.issues.length > 0) {
        logger.warn(
          `Subtitle content check flagged [${q.issues.join(",")}] (score=${q.score}, cues=${q.cueCount}, lang=${langHint || "?"}) for ${url.slice(0, 90)}`,
          "SubtitleService",
        );
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      primaryError = err;
      if (backups.length === 0) {
        if (
          !signal?.aborted &&
          isWyzieSubtitleUrl(url) &&
          isWyzieExpiredError(err)
        ) {
          const refreshed = await this.tryRefreshExpiredWyzie(
            url,
            signal,
            langHint,
          );
          if (refreshed !== null) return refreshed;
        }
        throw err;
      }
    }

    // If primary is an expired Wyzie link and every backup comes from the same
    // expired batch, refresh via TMDB search right away instead of burning extra 401 RTTs.
    if (
      !signal?.aborted &&
      isWyzieSubtitleUrl(url) &&
      primaryError !== null &&
      isWyzieExpiredError(primaryError) &&
      backups.every((b) => isWyzieSubtitleUrl(b))
    ) {
      triedWyzieRefresh = true;
      const refreshed = await this.tryRefreshExpiredWyzie(
        url,
        signal,
        langHint,
      );
      if (refreshed !== null) return refreshed;
    }

    let upgradeSignal: AbortSignal | undefined;
    const getUpgradeSignal = (): AbortSignal | undefined =>
      bestVtt !== null
        ? (upgradeSignal ??= withTimeoutSignal(
            TIMEOUTS.SUBTITLE.QUALITY_UPGRADE_BUDGET_MS,
            signal,
          ))
        : signal;

    for (const backupUrl of backups) {
      const trySignal = getUpgradeSignal();
      if (trySignal?.aborted) break;
      try {
        const bVtt = await this.fetchSingleSubtitle(
          backupUrl,
          referer,
          userAgent,
          trySignal,
          langHint,
        );
        const q = recordCandidate(bVtt);
        if (q.isAcceptable && q.cueCount >= 5) {
          logger.info(
            `Subtitle backup succeeded (${q.cueCount} cues, score=${q.score}) from ${backupUrl.slice(0, 80)}`,
            "SubtitleService",
          );
          if (primaryError === null) {
            this.hooks.onSyncStateInvalidated?.(url);
          }
          this.unupgradedQualityCache.delete(url);
          this.subCache.set(url, bVtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
          return bVtt;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        if (trySignal?.aborted) break;
      }
    }

    // Primary and backups all came back poor quality -> attempt external provider upgrade
    // (e.g. vdrk/native wrong-language or stiff machine-translated pronouns -> Subdl/Wyzie/Gemini).
    if (
      !isLlmSubtitleUrl(url) &&
      bestVtt !== null &&
      bestQuality !== null &&
      !(bestQuality as SubtitleContentQuality).isAcceptable
    ) {
      if (allowQualityUpgrade && !signal?.aborted) {
        const upgraded = await this.tryFallbackToExternalProviders(
          url,
          referer,
          signal,
          langHint,
          bestScore,
          bestVtt,
          allowLlmUpgrade,
        ).catch(() => null);
        this.unupgradedQualityCache.delete(url);
        if (upgraded !== null) {
          return upgraded;
        }
      } else if (!allowQualityUpgrade) {
        this.unupgradedQualityCache.set(
          url,
          { score: bestScore, lang: langHint },
          CONFIG.SUBTITLE_CACHE_TTL_MS,
        );
      }
    }

    if (bestVtt !== null) {
      this.subCache.set(url, bestVtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
      return bestVtt;
    }
    if (
      !triedWyzieRefresh &&
      !signal?.aborted &&
      isWyzieSubtitleUrl(url) &&
      primaryError !== null &&
      isWyzieExpiredError(primaryError)
    ) {
      const refreshed = await this.tryRefreshExpiredWyzie(
        url,
        signal,
        langHint,
      );
      if (refreshed !== null) return refreshed;
    }
    if (primaryError !== null) {
      throw primaryError;
    }
    throw new Error("All subtitle candidates yielded invalid or empty WebVTT");
  }

  async mergeRenditionToVtt(
    playlistText: string,
    playlistUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    sampleForSyncOnly: boolean = false,
    mergeOptions?: { baseOffsetSec?: number; rebaseToZero?: boolean },
  ): Promise<string> {
    const allSegmentUrls: string[] = [];
    for (const line of playlistText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      try {
        allSegmentUrls.push(resolveUrlWithBaseParams(trimmed, playlistUrl));
      } catch {}
    }
    const segmentUrls = sampleForSyncOnly
      ? selectHlsSyncSampleUrls(allSegmentUrls)
      : allSegmentUrls;
    if (segmentUrls.length === 0) return "WEBVTT\n\n";

    const loader = new Semaphore(Math.max(4, CONFIG.SCRAPER.MAX_CONCURRENT * 3));
    const texts = await Promise.all(
      segmentUrls.map((segUrl) =>
        loader.run(async () => {
          try {
            const res = await smartFetch(segUrl, {
              headers,
              signal: withTimeoutSignal(TIMEOUTS.SUBTITLE.RENDITION_SEGMENT_MS, signal),
            });
            if (!res.ok) return "";
            const bytes = await readBoundedSubtitleBytes(res);
            return decodeSubtitleBuffer(bytes);
          } catch {
            return "";
          }
        }),
      ),
    );
    return mergeHlsVttSegments(texts, mergeOptions);
  }

  private selectDirectCandidatesToLoad(
    candidates: RawSubtitleCandidate[],
  ): RawSubtitleCandidate[] {
    const directOnly = candidates.filter(isDirectSubtitleCandidate);
    if (directOnly.length === 0) return [];

    if (Array.isArray(CONFIG.SUBTITLE_LANGUAGES) && CONFIG.SUBTITLE_LANGUAGES.length > 0) {
      const allowed = new Set(
        CONFIG.SUBTITLE_LANGUAGES.map((l) => canonicalizeLanguageCode(l)).filter(Boolean),
      );
      const allowedCandidates = directOnly.filter((c) => {
        const code = canonicalizeLanguageCode(c.language || c.label);
        return !code || allowed.has(code);
      });
      return pickByLanguagePriority(
        allowedCandidates,
        getSubtitleLanguagePriority(),
        6,
        "always",
      );
    }

    return pickByLanguagePriority(
      directOnly,
      getSubtitleLanguagePriority(),
      4,
      "always",
    );
  }

  hasUncachedDirectSubtitles(candidates: RawSubtitleCandidate[] = []): boolean {
    return this.selectDirectCandidatesToLoad(candidates).some(
      (c) => !this.isSubtitleCached(c.url),
    );
  }

  private async verifyDirectSubtitleStatus(
    candidate: RawSubtitleCandidate,
    referer?: string,
    signal?: AbortSignal,
    waitTimeoutMs?: number,
  ): Promise<"ok" | "dead" | "transient" | "timeout"> {
    if (!isDirectSubtitleCandidate(candidate)) {
      return "ok";
    }
    if (this.deadSubtitleUrlCache.get(candidate.url)) {
      return "dead";
    }

    this.registerCandidateMetadata([candidate]);
    const cached = this.subCache.get(candidate.url);
    if (cached !== undefined) {
      if (countVttCues(cached, 1) >= 1) return "ok";
      this.subCache.delete(candidate.url);
      this.deadSubtitleUrlCache.set(candidate.url, true);
      return "dead";
    }
    if (signal?.aborted) {
      return "timeout";
    }

    // Decouple background download from the readiness wait timeout so an almost-finished
    // fetch completes into subCache rather than being killed mid-flight.
    const loadPromise = this.getRawSubtitle(candidate.url, referer);
    loadPromise.catch(() => {});

    const statusPromise = loadPromise.then(
      (vtt): "ok" | "dead" => {
        if (countVttCues(vtt, 1) >= 1) {
          return "ok";
        }
        this.subCache.delete(candidate.url);
        this.deadSubtitleUrlCache.set(candidate.url, true);
        return "dead";
      },
      (err): "dead" | "transient" => {
        const msg = err instanceof Error ? err.message : String(err);
        const http4xxMatch = msg.match(/\bHTTP (4\d\d)\b/);
        const isDefinitive4xx = Boolean(
          http4xxMatch && http4xxMatch[1] !== "429",
        );
        const isInvalidPayload =
          /invalid or empty WebVTT|No subtitle found in Subdl zip/i.test(msg);
        if (isDefinitive4xx || isInvalidPayload) {
          this.deadSubtitleUrlCache.set(candidate.url, true);
          return "dead";
        }
        return "transient";
      },
    );

    const effectiveTimeoutMs =
      waitTimeoutMs !== undefined && waitTimeoutMs > 0 ? waitTimeoutMs : undefined;
    return raceWithTimeout(
      statusPromise,
      effectiveTimeoutMs,
      "timeout" as const,
      signal,
    );
  }

  async verifyAndLoadDirectSubtitle(
    candidate: RawSubtitleCandidate,
    referer?: string,
    signal?: AbortSignal,
    waitTimeoutMs?: number,
  ): Promise<"ok" | "dead" | "transient"> {
    const status = await this.verifyDirectSubtitleStatus(
      candidate,
      referer,
      signal,
      waitTimeoutMs,
    );
    return status === "timeout" ? "transient" : status;
  }

  async verifyAndLoadDirectSubtitles(
    candidates: RawSubtitleCandidate[],
    referer?: string,
    signal?: AbortSignal,
    options?: {
      dropOnTransient?: boolean;
      dropOnTimeout?: boolean;
      waitTimeoutMs?: number;
    },
  ): Promise<{
    kept: RawSubtitleCandidate[];
    dropped: RawSubtitleCandidate[];
  }> {
    const selected = this.selectDirectCandidatesToLoad(candidates);
    if (selected.length === 0) {
      return { kept: [...candidates], dropped: [] };
    }

    const droppedUrls = new Set<string>();
    await Promise.all(
      selected.map(async (c) => {
        const status = await this.verifyDirectSubtitleStatus(
          c,
          referer,
          signal,
          options?.waitTimeoutMs,
        );
        if (
          status === "dead" ||
          (options?.dropOnTransient === true &&
            status === "transient" &&
            !signal?.aborted) ||
          (options?.dropOnTimeout === true &&
            status === "timeout" &&
            !signal?.aborted)
        ) {
          droppedUrls.add(c.url);
        }
      }),
    );

    const kept: RawSubtitleCandidate[] = [];
    const dropped: RawSubtitleCandidate[] = [];
    for (const c of candidates) {
      if (droppedUrls.has(c.url)) {
        dropped.push(c);
      } else {
        kept.push(c);
      }
    }
    return { kept, dropped };
  }
}
