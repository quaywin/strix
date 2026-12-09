import {
  CONFIG,
  getSubtitleLanguagePriority,
  hasSubtitleLlmConfigured,
  TIMEOUTS,
} from "../config";
import { extractAudioSpeechClusters } from "../utils/audioVad";
import { isLlmSubtitleUrl } from "../utils/llmSubtitle";
import {
  isMachineTranslatedSubtitleUrl,
  type RawSubtitleCandidate,
  type SubtitleTrack,
} from "../utils/subtitles";
import { TtlCache } from "../utils/ttlCache";
import {
  SubtitleDiscoveryService,
  type UpstreamSubtitleProbeResult,
} from "./subtitleDiscovery.service";
import {
  isDirectSubtitleCandidate,
  pickByLanguagePriority,
  type SubtitleCalibrationContext,
} from "./subtitleShared";
import { SubtitleStore } from "./subtitleStore.service";
import { SubtitleSyncService } from "./subtitleSync.service";

export {
  isExternalSyncUrl,
  selectHlsSyncSampleUrls,
  type SubtitleCalibrationContext,
} from "./subtitleShared";
export type { UpstreamSubtitleProbeResult } from "./subtitleDiscovery.service";

/**
 * Facade coordinating `SubtitleStore` (fetch/convert/cache),
 * `SubtitleDiscoveryService` (vdrk/Wyzie/Subdl + HLS rendition probing),
 * and `SubtitleSyncService` (cue-onset & Audio-VAD calibration).
 */
export class SubtitleService {
  readonly store = new SubtitleStore();
  readonly discovery = new SubtitleDiscoveryService(this.store);
  readonly sync = new SubtitleSyncService(
    this.store,
    this.discovery,
    (params) => this.extractAudioClusters(params),
  );

  private readonly calibrationContexts = new TtlCache<{
    ctx: SubtitleCalibrationContext;
    candidates: RawSubtitleCandidate[];
  }>(CONFIG.VOD_CACHE_TTL_MS);

  constructor() {
    this.store.setHooks({
      onWyzieRefreshStart: (prefix) => this.discovery.clearWyzieCachePrefix(prefix),
      onSyncStateInvalidated: (url) => this.sync.clearSyncStateForUrl(url),
      onFallbackToWyzie: (identity, language, signal, targetFps) =>
        this.probeWyzieSubtitles(identity, [language], signal, targetFps),
      onFallbackToSubdl: (identity, language, signal, targetFps) =>
        this.probeSubdlSubtitles(identity, [language], signal, targetFps),
    });
  }

  registerPageIdentity(pageUrl: string, identityUrl?: string): void {
    this.store.registerPageIdentity(pageUrl, identityUrl);
  }

  registerPageCandidates(
    pageUrl: string,
    candidates: RawSubtitleCandidate[],
  ): void {
    this.store.registerPageCandidates(pageUrl, candidates);
  }

  registerCalibrationContext(
    pageUrl: string,
    ctx: SubtitleCalibrationContext,
    candidates: RawSubtitleCandidate[] = [],
  ): void {
    if (!pageUrl) return;
    this.store.registerPageDuration(pageUrl, ctx.duration);
    this.calibrationContexts.set(pageUrl, { ctx, candidates: [...candidates] });
  }

  clearCalibrationContext(pageUrl: string): void {
    if (pageUrl) {
      this.calibrationContexts.delete(pageUrl);
    }
  }

  isRescuedExternal(url: string): boolean {
    return this.store.isRescuedExternal(url);
  }

  isPartialSubtitle(url: string): boolean {
    return this.store.isPartialSubtitle(url);
  }

  isSubtitleSegmentComplete(
    url: string,
    startSec: number,
    endSec?: number,
  ): boolean {
    return this.store.isSubtitleSegmentComplete(url, startSec, endSec);
  }

  /** Exposed for cache inspection and test eviction hooks. */
  get subCache() {
    return this.store.subCache;
  }

  protected extractAudioClusters(
    params: Parameters<typeof extractAudioSpeechClusters>[0],
  ) {
    return extractAudioSpeechClusters(params);
  }

  getSubtitleDuration(subUrl: string): number | undefined {
    return this.store.getSubtitleDuration(subUrl);
  }

  hasSubtitleSync(url: string, scope?: string): boolean {
    return this.sync.hasSubtitleSync(url, scope);
  }

  isCalibrationPending(url: string, scope?: string): boolean {
    return this.sync.isCalibrationPending(url, scope);
  }

  normalizeCandidates(
    candidates: RawSubtitleCandidate[],
    requestOrigin: string,
    pageUrl?: string,
    preferredLanguages?: readonly string[],
  ): SubtitleTrack[] {
    return this.store.normalizeCandidates(
      candidates,
      requestOrigin,
      pageUrl,
      preferredLanguages,
    );
  }

  private async ensureRescuedTrackCalibrated(
    url: string,
    referer?: string,
    explicitLang?: string,
    signal?: AbortSignal,
    maxWaitMsOverride?: number,
  ): Promise<void> {
    if (
      !CONFIG.SUBTITLE_AUTO_SYNC ||
      signal?.aborted ||
      !this.store.isRescuedExternal(url) ||
      this.sync.hasSubtitleSync(url, referer) ||
      this.sync.isCalibrationPending(url, referer)
    ) {
      return;
    }

    const registered = referer
      ? this.calibrationContexts.get(referer)
      : undefined;
    const lang =
      this.store.rescuedExternalUrls.get(url) ||
      explicitLang ||
      this.store.inferLangHintFromUrl(url);
    const target: RawSubtitleCandidate = {
      url,
      ...(lang ? { language: lang } : {}),
      format: "srt",
    };
    const candidates = [
      target,
      ...(registered?.candidates ?? []).filter((c) => c.url !== url),
    ];
    void this.sync.calibrateWyzieSubtitles(
      candidates,
      referer || url,
      registered?.ctx,
      new Set([url]),
    );

    await this.sync.waitForCalibration(url, signal, referer, maxWaitMsOverride);
  }

  async getSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
    explicitLang?: string,
    allowProviderFallback: boolean = true,
    segmentRange?: { startSec: number; endSec?: number },
  ): Promise<string> {
    const calStartMs = Date.now();
    // Never let slow Audio-VAD stall opening Load-1 seg-0 of an AI-translated track up to 20s;
    // subsequent segments pick up the settled sync transform once background calibration finishes.
    const calWaitCapMs =
      isLlmSubtitleUrl(url) && segmentRange?.startSec === 0
        ? TIMEOUTS.SUBTITLE.CALIBRATION_WAIT_CAP_MS
        : undefined;
    const cached = this.store.isPartialSubtitle(url)
      ? undefined
      : this.store.subCache.get(url);
    if (cached && !(allowProviderFallback && this.store.hasPendingQualityUpgrade(url))) {
      await this.sync.waitForCalibration(url, signal, referer, calWaitCapMs);
      if (allowProviderFallback) {
        const remainingWaitMs = Math.max(
          0,
          CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS - (Date.now() - calStartMs),
        );
        await this.ensureRescuedTrackCalibrated(
          url,
          referer,
          explicitLang,
          signal,
          remainingWaitMs,
        );
      }
      const latestVtt = this.store.subCache.get(url) ?? cached;
      return this.sync.applySyncTransform(
        url,
        latestVtt,
        referer,
        this.store.isPartialSubtitle(url),
      );
    }

    const [rawVtt] = await Promise.all([
      this.store.getRawSubtitle(
        url,
        referer,
        userAgent,
        signal,
        allowProviderFallback,
        explicitLang,
        allowProviderFallback,
        segmentRange,
      ),
      this.sync.waitForCalibration(url, signal, referer, calWaitCapMs),
    ]);
    if (allowProviderFallback) {
      const remainingWaitMs = Math.max(
        0,
        CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS - (Date.now() - calStartMs),
      );
      await this.ensureRescuedTrackCalibrated(
        url,
        referer,
        explicitLang,
        signal,
        remainingWaitMs,
      );
    }
    const latestVtt = this.store.subCache.get(url) ?? rawVtt;
    return this.sync.applySyncTransform(
      url,
      latestVtt,
      referer,
      this.store.isPartialSubtitle(url),
    );
  }

  isSubtitleCached(url: string): boolean {
    return this.store.isSubtitleCached(url);
  }

  hasUncachedDirectSubtitles(candidates: RawSubtitleCandidate[] = []): boolean {
    return this.store.hasUncachedDirectSubtitles(candidates);
  }

  verifyAndLoadDirectSubtitle(
    candidate: RawSubtitleCandidate,
    referer?: string,
    signal?: AbortSignal,
    waitTimeoutMs?: number,
  ): Promise<"ok" | "dead" | "transient"> {
    return this.store.verifyAndLoadDirectSubtitle(
      candidate,
      referer,
      signal,
      waitTimeoutMs,
    );
  }

  verifyAndLoadDirectSubtitles(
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
    return this.store.verifyAndLoadDirectSubtitles(
      candidates,
      referer,
      signal,
      options,
    );
  }

  prefetchDefaultSubtitles(
    candidates: RawSubtitleCandidate[],
    referer?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    const directOnly = candidates.filter(isDirectSubtitleCandidate);
    if (directOnly.length === 0) return Promise.resolve();

    // Pick at most one track per language following configured priority order (top 2)
    // so multiple variants of one language cannot crowd out the remaining slot.
    const targets = pickByLanguagePriority(
      directOnly,
      getSubtitleLanguagePriority().slice(0, 2),
      2,
      "ifEmpty",
    ).filter((c) => !this.store.isSubtitleCached(c.url));
    if (targets.length === 0) return Promise.resolve();

    // Decouple background prefetch from caller abort signals so fast client retries
    // still find warmed subtitles in memory (bounded by fetchSingleSubtitle's timeout).
    // Only warm discovered tracks here (`allowProviderFallback=false`); dead tracks
    // are rescued lazily when actually requested through `/proxy-sub`.
    if (referer) {
      this.store.registerPageCandidates(referer, candidates);
    }
    return Promise.all(
      targets.map(async (candidate) => {
        // For Gemini AI tracks, warm seg-0 [0..60s] so first-load playback never stalls behind a 7s full-episode lock.
        const warmRange = isLlmSubtitleUrl(candidate.url)
          ? { startSec: 0, endSec: 60 }
          : undefined;
        await this.getSubtitle(
          candidate.url,
          referer,
          undefined,
          undefined,
          candidate.language,
          false,
          warmRange,
        ).catch(() => "");
        if (
          hasSubtitleLlmConfigured() &&
          referer &&
          this.store.hasPendingQualityUpgrade(candidate.url) &&
          isMachineTranslatedSubtitleUrl(candidate.url)
        ) {
          void this.store
            .prewarmLlmUpgrade(candidate.url, referer, candidate.language)
            .catch(() => {});
        }
      }),
    ).then(() => undefined);
  }

  calibrateSubtitleTrack(
    target: RawSubtitleCandidate,
    ref: RawSubtitleCandidate,
    ctx?: SubtitleCalibrationContext,
    scope?: string,
  ): Promise<boolean> {
    return this.sync.calibrateSubtitleTrack(target, ref, ctx, scope);
  }

  calibrateWyzieSubtitles(
    candidates: RawSubtitleCandidate[],
    embedUrl: string,
    ctx?: SubtitleCalibrationContext,
  ): Promise<void> {
    return this.sync.calibrateWyzieSubtitles(candidates, embedUrl, ctx);
  }

  maybeRetryCalibration(
    cacheKey: string,
    embedUrl: string,
    candidates: RawSubtitleCandidate[] = [],
    ctx?: SubtitleCalibrationContext,
  ): void {
    this.sync.maybeRetryCalibration(cacheKey, embedUrl, candidates, ctx);
  }

  probeWyzieSubtitles(
    identity: { tmdbId: string; season?: number; episode?: number },
    missing: string[],
    signal?: AbortSignal,
    targetFps?: number,
  ): Promise<RawSubtitleCandidate[]> {
    return this.discovery.probeWyzieSubtitles(identity, missing, signal, targetFps);
  }

  probeSubdlSubtitles(
    identity: {
      kind?: "movie" | "tv";
      tmdbId: string;
      season?: number;
      episode?: number;
    },
    missing: string[],
    signal?: AbortSignal,
    targetFps?: number,
  ): Promise<RawSubtitleCandidate[]> {
    return this.discovery.probeSubdlSubtitles(identity, missing, signal, targetFps);
  }

  probeVdrkSubtitleCache(
    embedUrl: string,
    signal?: AbortSignal,
    allowedCodes?: string[] | "*",
  ): Promise<RawSubtitleCandidate[]> {
    return this.discovery.probeVdrkSubtitleCache(embedUrl, signal, allowedCodes);
  }

  probeUpstreamSubtitles(
    candidates: RawSubtitleCandidate[],
    videoHeaders: Record<string, string>,
    pageUrl: string,
    signal?: AbortSignal,
  ): Promise<UpstreamSubtitleProbeResult> {
    return this.discovery.probeUpstreamSubtitles(
      candidates,
      videoHeaders,
      pageUrl,
      signal,
    );
  }
}

export const subtitleService = new SubtitleService();
