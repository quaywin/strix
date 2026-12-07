import { CONFIG, getSubtitleLanguagePriority } from "../config";
import { logger } from "../logger";
import { parseEmbedVideoIdentity } from "../utils/embedSubtitles";
import {
  DEFAULT_USER_AGENT,
  fetchWith403Fallback,
  smartFetch,
  withTimeoutSignal,
} from "../utils/http";
import { runCoalesced, type InFlightEntry } from "../utils/inFlight";
import { resolveUrlWithBaseParams } from "../utils/m3u8";
import { Semaphore } from "../utils/semaphore";
import { extractSubtitleFromZip, isSubdlSubtitleUrl } from "../utils/subdl";
import {
  canonicalizeLanguageCode,
  decodeSubtitleBuffer,
  extractDurationFromVtt,
  inferLanguageFromUrl,
  isWyzieSubtitleUrl,
  mergeHlsVttSegments,
  normalizeSubtitleTracks,
  srtToVtt,
  type RawSubtitleCandidate,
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
      this.registerCandidateMetadata(candidates);
      const normalized = normalizeSubtitleTracks(
        candidates,
        requestOrigin,
        pageUrl,
        preferredLanguages ?? getSubtitleLanguagePriority(),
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

  async getRawSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
    allowProviderFallback: boolean = false,
    explicitLang?: string,
  ): Promise<string> {
    const cached = this.subCache.get(url);
    if (cached) return cached;

    try {
      return await runCoalesced(
        this.inFlightSubtitles,
        url,
        (fetchSignal) =>
          this.fetchAndCacheSubtitle(url, referer, userAgent, fetchSignal),
        signal,
      );
    } catch (err) {
      if (allowProviderFallback && !signal?.aborted) {
        const langHint = explicitLang || this.inferLangHintFromUrl(url);
        const rescuedVtt = await runCoalesced(
          this.inFlightProviderFallbacks,
          url,
          (fbSignal) =>
            this.tryFallbackToExternalProviders(url, referer, fbSignal, langHint),
          signal,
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
  ): Promise<string> {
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
        signal: withTimeoutSignal(12000, signal),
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
      timeoutMs: 10000,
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

  private async tryFallbackToExternalProviders(
    url: string,
    referer?: string,
    signal?: AbortSignal,
    langHint?: string,
  ): Promise<string | null> {
    if (signal?.aborted || isSubdlSubtitleUrl(url)) {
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
    if (!tmdbId || !language) return null;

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

    for (const provider of providers) {
      if (!provider.enabled || !provider.probe || signal?.aborted) continue;
      let candidates: RawSubtitleCandidate[];
      try {
        candidates = await provider.probe(
          identity,
          language,
          signal,
          meta?.targetFps,
        );
      } catch {
        continue;
      }
      if (candidates.length === 0 || signal?.aborted) continue;

      for (const candidate of candidates) {
        const tryUrls = Array.from(
          new Set([candidate.url, ...(candidate.backupUrls || [])].filter(Boolean)),
        );
        for (const fallbackUrl of tryUrls) {
          if (signal?.aborted) return null;
          try {
            const vtt = await this.fetchSingleSubtitle(
              fallbackUrl,
              undefined,
              undefined,
              signal,
              langHint || language,
            );
            if (countVttCues(vtt, 1) >= 1) {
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
                `ProxySub fallback -> ${provider.name} succeeded for TMDB ${tmdbId} (${language})`,
                "SubtitleService",
              );
              return vtt;
            }
          } catch (err) {
            if (signal?.aborted) throw err;
          }
        }
      }
    }
    return null;
  }

  private async fetchAndCacheSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const langHint = this.inferLangHintFromUrl(url);
    const backups = this.backupUrlsMap.get(url) || [];

    if (backups.length === 0) {
      try {
        const vttText = await this.fetchSingleSubtitle(
          url,
          referer,
          userAgent,
          signal,
          langHint,
        );
        if (countVttCues(vttText, 1) === 0) {
          throw new Error("Subtitle response yielded invalid or empty WebVTT");
        }
        this.subCache.set(url, vttText, CONFIG.SUBTITLE_CACHE_TTL_MS);
        return vttText;
      } catch (err) {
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

    let bestVtt: string | null = null;
    let bestCues = -1;
    let primaryError: unknown = null;
    let triedWyzieRefresh = false;

    try {
      const vttText = await this.fetchSingleSubtitle(
        url,
        referer,
        userAgent,
        signal,
        langHint,
      );
      const cues = countVttCues(vttText, 5);
      if (cues >= 5) {
        this.subCache.set(url, vttText, CONFIG.SUBTITLE_CACHE_TTL_MS);
        return vttText;
      }
      bestVtt = vttText;
      bestCues = cues;
    } catch (err) {
      if (signal?.aborted) throw err;
      primaryError = err;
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

    for (const backupUrl of backups) {
      if (signal?.aborted) break;
      try {
        const bVtt = await this.fetchSingleSubtitle(
          backupUrl,
          referer,
          userAgent,
          signal,
          langHint,
        );
        const cues = countVttCues(bVtt, 5);
        if (cues >= 5) {
          logger.info(
            `Subtitle fallback succeeded (${cues} cues) from backup ${backupUrl.slice(0, 80)}`,
            "SubtitleService",
          );
          this.subCache.set(url, bVtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
          return bVtt;
        }
        if (cues > bestCues) {
          bestVtt = bVtt;
          bestCues = cues;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }

    if (bestVtt !== null && bestCues >= 1) {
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
              signal: withTimeoutSignal(10000, signal),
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
      const deduped: RawSubtitleCandidate[] = [];
      const seen = new Set<string>();
      for (const c of directOnly) {
        if (!c.url || seen.has(c.url)) continue;
        seen.add(c.url);
        deduped.push(c);
      }
      const allowed = new Set(
        CONFIG.SUBTITLE_LANGUAGES.map((l) => canonicalizeLanguageCode(l)).filter(Boolean),
      );
      const selected: RawSubtitleCandidate[] = [];
      for (const c of deduped) {
        if (selected.length >= 6) break;
        const code = canonicalizeLanguageCode(c.language || c.label);
        if (!code || allowed.has(code)) {
          selected.push(c);
        }
      }
      return selected;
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

    const hasTimeout = waitTimeoutMs !== undefined && waitTimeoutMs > 0;
    if (!hasTimeout && !signal) {
      return statusPromise;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        statusPromise,
        new Promise<"timeout">((resolve) => {
          if (hasTimeout) {
            timer = setTimeout(() => resolve("timeout"), waitTimeoutMs);
            (timer as { unref?: () => void }).unref?.();
          }
          if (signal) {
            onAbort = () => resolve("timeout");
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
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
