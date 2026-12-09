import { CONFIG, getSubtitleLanguagePriority, TIMEOUTS } from "../config";
import { logger } from "../logger";
import { extractAudioSpeechClusters } from "../utils/audioVad";
import { raceWithTimeout, smartFetch, withTimeoutSignal } from "../utils/http";
import { runCoalesced, type InFlightEntry } from "../utils/inFlight";
import { isLlmSubtitleUrl, parseLlmSubtitleUrl } from "../utils/llmSubtitle";
import {
  canonicalizeLanguageCode,
  decodeSubtitleBuffer,
  extractDurationFromVtt,
  isVdrkSubtitleUrl,
  maybeFixMojibake,
  srtToVtt,
  type RawSubtitleCandidate,
} from "../utils/subtitles";
import {
  alignSpeechActivity,
  alignSubtitleCues,
  applyVttTimeTransform,
  extractCueTimings,
  verifySpeechAlignment,
  type AlignmentResult,
  type AudioVerifyResult,
  type SpeechCluster,
  type SubtitleSyncTransform,
} from "../utils/subtitleSync";
import { TtlCache } from "../utils/ttlCache";
import { playlistHarvesterService } from "./playlistHarvester.service";
import type { SubtitleDiscoveryService } from "./subtitleDiscovery.service";
import {
  buildRefHeaders,
  candidateLangTag,
  HLS_SYNC_SAMPLE_THRESHOLD,
  isExternalSyncUrl,
  isNativeSubtitleCandidate,
  readBoundedSubtitleBytes,
  type SubtitleCalibrationContext,
} from "./subtitleShared";
import type { SubtitleStore } from "./subtitleStore.service";

export type ExtractAudioClustersFn = (
  params: Parameters<typeof extractAudioSpeechClusters>[0],
) => ReturnType<typeof extractAudioSpeechClusters>;

/**
 * Owns subtitle timing calibration (Level 1 cue-onset alignment against native/vdrk
 * references, Level 2 Audio-VAD verification & fallback, backup promotion, and
 * scoped sync transform caching).
 */
export class SubtitleSyncService {
  private syncedVttCache = new TtlCache<string>(CONFIG.SUBTITLE_CACHE_TTL_MS);
  private syncRefCache = new TtlCache<{ vtt: string; sparse: boolean }>(
    CONFIG.SUBTITLE_CACHE_TTL_MS,
  );
  private subtitleSyncCache = new TtlCache<SubtitleSyncTransform>(
    CONFIG.SUBTITLE_CACHE_TTL_MS,
  );
  private verifiedSyncedCache = new TtlCache<boolean>(
    CONFIG.SUBTITLE_CACHE_TTL_MS,
  );
  private audioVerifyCache = new TtlCache<{
    verify: AudioVerifyResult;
    clusters: SpeechCluster[];
    engine: string;
  }>(CONFIG.SUBTITLE_CACHE_TTL_MS, 200);
  private audioClustersCache = new TtlCache<{
    clusters: SpeechCluster[];
    engine: string;
  }>(CONFIG.SUBTITLE_CACHE_TTL_MS, 200);
  private calibrationRetryGate = new TtlCache<boolean>(5 * 60 * 1000);
  private inFlightCalibrations = new Map<string, Promise<void>>();
  private inFlightSyncRefs = new Map<
    string,
    InFlightEntry<{ vtt: string; sparse: boolean } | null>
  >();

  constructor(
    private readonly store: SubtitleStore,
    private readonly discovery: SubtitleDiscoveryService,
    private readonly extractAudioClustersFn: ExtractAudioClustersFn = extractAudioSpeechClusters,
  ) {}

  private syncKey(url: string, scope?: string): string {
    return scope ? `${scope}::${url}` : url;
  }

  clearSyncStateForUrl(url: string): void {
    const matchesUrl = (_v: unknown, key: string) =>
      key === url || key.endsWith(`::${url}`);
    this.syncedVttCache.deletePrefix("", matchesUrl);
    this.subtitleSyncCache.deletePrefix("", matchesUrl);
    this.verifiedSyncedCache.deletePrefix("", matchesUrl);
  }

  private resolveSyncTargetUrl(url: string): string {
    if (isLlmSubtitleUrl(url)) {
      return parseLlmSubtitleUrl(url)?.srcUrl || url;
    }
    return url;
  }

  private getScopedSyncTransform(
    url: string,
    scope?: string,
  ): SubtitleSyncTransform | undefined {
    const targetUrl = this.resolveSyncTargetUrl(url);
    if (scope) {
      const scoped = this.subtitleSyncCache.get(this.syncKey(targetUrl, scope));
      if (scoped) return scoped;
    }
    return this.subtitleSyncCache.get(targetUrl);
  }

  private setScopedSyncTransform(
    url: string,
    transform: SubtitleSyncTransform,
    scope?: string,
  ): void {
    this.syncedVttCache.delete(url);
    this.subtitleSyncCache.set(url, transform, CONFIG.SUBTITLE_CACHE_TTL_MS);
    if (scope) {
      const sk = this.syncKey(url, scope);
      this.syncedVttCache.delete(sk);
      this.subtitleSyncCache.set(sk, transform, CONFIG.SUBTITLE_CACHE_TTL_MS);
    }
  }

  private markScopedVerified(url: string, scope?: string): void {
    this.verifiedSyncedCache.set(url, true, CONFIG.SUBTITLE_CACHE_TTL_MS);
    if (scope) {
      this.verifiedSyncedCache.set(
        this.syncKey(url, scope),
        true,
        CONFIG.SUBTITLE_CACHE_TTL_MS,
      );
    }
  }

  private isExactSyncSettled(url: string, scope?: string): boolean {
    const key = this.syncKey(url, scope);
    return (
      this.subtitleSyncCache.get(key) !== undefined ||
      this.verifiedSyncedCache.get(key) === true
    );
  }

  hasSubtitleSync(url: string, scope?: string): boolean {
    const targetUrl = this.resolveSyncTargetUrl(url);
    if (scope && this.isExactSyncSettled(targetUrl, scope)) return true;
    return this.isExactSyncSettled(targetUrl);
  }

  isCalibrationPending(url: string, scope?: string): boolean {
    const targetUrl = this.resolveSyncTargetUrl(url);
    if (scope && this.inFlightCalibrations.has(this.syncKey(targetUrl, scope))) {
      return true;
    }
    return this.inFlightCalibrations.has(targetUrl);
  }

  async waitForCalibration(
    url: string,
    signal?: AbortSignal,
    scope?: string,
    maxWaitMsOverride?: number,
  ): Promise<void> {
    const targetUrl = this.resolveSyncTargetUrl(url);
    if (scope && this.isExactSyncSettled(targetUrl, scope)) return;
    const pending =
      (scope ? this.inFlightCalibrations.get(this.syncKey(targetUrl, scope)) : undefined) ??
      this.inFlightCalibrations.get(targetUrl);
    if (!pending) return;
    if (!scope && this.isExactSyncSettled(targetUrl)) return;
    if (signal?.aborted) return;

    const maxWaitMs =
      maxWaitMsOverride !== undefined
        ? Math.min(CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS, Math.max(0, maxWaitMsOverride))
        : CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS;
    if (maxWaitMs <= 0) return;
    await raceWithTimeout(pending, maxWaitMs, undefined, signal);
  }

  applySyncTransform(
    url: string,
    vtt: string,
    scope?: string,
    skipCache: boolean = false,
  ): string {
    const t = this.getScopedSyncTransform(url, scope);
    if (!t) return vtt;
    const cacheKey = this.syncKey(url, scope);
    if (!skipCache) {
      const cachedSynced = this.syncedVttCache.get(cacheKey);
      if (cachedSynced) return cachedSynced;
    }
    const transformed = applyVttTimeTransform(vtt, t.scale, t.offset, t.segments);
    if (!skipCache) {
      this.syncedVttCache.set(cacheKey, transformed, CONFIG.SUBTITLE_CACHE_TTL_MS);
    }
    return transformed;
  }

  /**
   * Fetches a native or HLS subtitle track as an alignment reference, rebasing
   * HLS MPEGTS timestamps back to zero-based movie time so calibration never
   * double-counts firstPts. For >80 segments, samples 60 distributed segments.
   */
  private async getReferenceSubtitleForSync(
    ref: RawSubtitleCandidate,
    signal?: AbortSignal,
    ctx?: SubtitleCalibrationContext,
  ): Promise<{ vtt: string; sparse: boolean } | null> {
    const headers = buildRefHeaders(ctx);
    if (!ref.isRendition) {
      const vtt = await this.store
        .getRawSubtitle(ref.url, headers["referer"], headers["user-agent"], signal)
        .catch(() => null);
      return vtt ? { vtt, sparse: false } : null;
    }

    const baseOffsetSec =
      ctx?.firstPts !== undefined &&
      Number.isFinite(ctx.firstPts) &&
      ctx.firstPts >= 0
        ? ctx.firstPts / 90000
        : undefined;
    const syncRefKey = `${ref.url}|pts=${ctx?.firstPts ?? "auto"}`;
    const refCached = this.syncRefCache.get(syncRefKey);
    if (refCached) return refCached;

    return runCoalesced(
      this.inFlightSyncRefs,
      syncRefKey,
      async (fetchSignal) => {
        const innerCached = this.syncRefCache.get(syncRefKey);
        if (innerCached) return innerCached;

        const res = await smartFetch(ref.url, {
          headers,
          signal: withTimeoutSignal(TIMEOUTS.SUBTITLE.REF_FETCH_MS, fetchSignal),
        });
        if (!res.ok) return null;

        const rawText = decodeSubtitleBuffer(await readBoundedSubtitleBytes(res));
        if (!rawText.trimStart().startsWith("#EXTM3U")) {
          const vtt = srtToVtt(maybeFixMojibake(rawText));
          const entry = { vtt, sparse: false };
          this.syncRefCache.set(syncRefKey, entry, CONFIG.SUBTITLE_CACHE_TTL_MS);
          return entry;
        }

        const totalSegments = rawText
          .split(/\r?\n/)
          .filter((l) => {
            const t = l.trim();
            return t.length > 0 && !t.startsWith("#");
          }).length;

        const isSparse = totalSegments > HLS_SYNC_SAMPLE_THRESHOLD;
        const mergedVtt = await this.store.mergeRenditionToVtt(
          rawText,
          ref.url,
          headers,
          fetchSignal,
          isSparse,
          { baseOffsetSec, rebaseToZero: true },
        );
        const entry = { vtt: mergedVtt, sparse: isSparse };
        this.syncRefCache.set(syncRefKey, entry, CONFIG.SUBTITLE_CACHE_TTL_MS);
        return entry;
      },
      signal,
    );
  }

  calibrateWyzieSubtitles(
    candidates: RawSubtitleCandidate[],
    embedUrl: string,
    ctx?: SubtitleCalibrationContext,
    forceTargetUrls?: Set<string>,
  ): Promise<void> {
    if (!CONFIG.SUBTITLE_AUTO_SYNC) return Promise.resolve();
    return this.runSubtitleCalibration(
      candidates,
      embedUrl,
      ctx,
      forceTargetUrls,
    ).catch(() => {});
  }

  maybeRetryCalibration(
    cacheKey: string,
    embedUrl: string,
    candidates: RawSubtitleCandidate[] = [],
    ctx?: SubtitleCalibrationContext,
  ): void {
    if (!CONFIG.SUBTITLE_AUTO_SYNC) return;
    if (this.calibrationRetryGate.get(cacheKey)) return;
    const audioMode = ctx?.audioSyncMode ?? CONFIG.SUBTITLE_AUDIO_SYNC;
    const hasNativeRef = candidates.some(
      (c) =>
        c.isRendition ||
        (isNativeSubtitleCandidate(c) && !this.store.isRescuedExternal(c.url)),
    );
    const rescuedUrls = new Set(
      candidates
        .filter((c) => !c.isRendition && this.store.isRescuedExternal(c.url))
        .map((c) => c.url),
    );
    const hasPending = candidates.some(
      (c) =>
        !c.isRendition &&
        !this.isExactSyncSettled(c.url, embedUrl) &&
        (isExternalSyncUrl(c.url) ||
          rescuedUrls.has(c.url) ||
          ((hasNativeRef || audioMode === "verify") && isVdrkSubtitleUrl(c.url))),
    );
    if (!hasPending) return;
    this.calibrationRetryGate.set(cacheKey, true);
    void this.runSubtitleCalibration(
      candidates,
      embedUrl,
      ctx,
      rescuedUrls.size > 0 ? rescuedUrls : undefined,
    ).catch(() => {});
  }

  private targetPriority(c: RawSubtitleCandidate): number {
    const order = getSubtitleLanguagePriority();
    if (c.isDefault) return order.length + 1;
    const code = canonicalizeLanguageCode(c.language || c.label);
    const idx = code ? order.indexOf(code) : -1;
    return idx >= 0 ? order.length - idx : 0;
  }

  private async maybePromoteBackupForAlignment(
    targetUrl: string,
    currentVtt: string,
    currentResult: AlignmentResult,
    videoDuration: number | undefined,
    scope: string | undefined,
    alignFn: (candidateVtt: string) => AlignmentResult,
  ): Promise<{ vtt: string; result: AlignmentResult }> {
    const checkTruncated = Boolean(videoDuration && videoDuration > 1800);
    const subDuration = checkTruncated ? extractDurationFromVtt(currentVtt) : 0;
    const looksTruncated = Boolean(
      checkTruncated &&
        subDuration > 0 &&
        subDuration < videoDuration! * 0.55,
    );
    const failedAlignment =
      !currentResult.ok &&
      (currentResult.reason === "low_confidence" ||
        currentResult.reason === "not_enough_cues" ||
        currentResult.reason === "no_alignment_candidate" ||
        currentResult.reason === "insufficient_spread");

    if (!looksTruncated && !failedAlignment) {
      return { vtt: currentVtt, result: currentResult };
    }

    const backups = this.store.backupUrlsMap.get(targetUrl);
    if (!backups || backups.length === 0) {
      return { vtt: currentVtt, result: currentResult };
    }

    const langHint = this.store.inferLangHintFromUrl(targetUrl);
    for (const backupUrl of backups) {
      const backupVtt = await this.store
        .fetchSingleSubtitle(backupUrl, undefined, undefined, undefined, langHint)
        .catch(() => null);
      if (!backupVtt) continue;

      const backupDur = extractDurationFromVtt(backupVtt);
      const backupRes = alignFn(backupVtt);
      const backupGood =
        backupRes.ok || backupRes.reason === "already_synced";
      const betterDuration = !looksTruncated || backupDur > subDuration * 1.2;
      if (!backupGood || !betterDuration) continue;

      this.store.subCache.set(targetUrl, backupVtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
      this.syncedVttCache.delete(targetUrl);
      if (scope) {
        this.syncedVttCache.delete(this.syncKey(targetUrl, scope));
      }
      logger.info(
        `Subtitle backup promoted for ${targetUrl.slice(0, 80)} -> ${backupUrl.slice(0, 80)}`,
        "SubtitleSync",
      );
      return { vtt: backupVtt, result: backupRes };
    }

    return { vtt: currentVtt, result: currentResult };
  }

  private async verifyReferenceAgainstAudio(
    refUrl: string,
    refVtt: string,
    ctx: SubtitleCalibrationContext,
  ): Promise<{
    verify: AudioVerifyResult;
    clusters: SpeechCluster[];
    engine: string;
  } | null> {
    if (!ctx.videoUrl) return null;
    const cacheKey = `${ctx.videoUrl}::${refUrl}`;
    const cached = this.audioVerifyCache.get(cacheKey);
    if (cached) return cached;

    const extracted = await this.extractAudioClustersFn({
      videoUrl: ctx.videoUrl,
      videoBody: ctx.videoBody,
      videoHeaders: ctx.videoHeaders,
      firstPts: ctx.firstPts,
      unplayableVariantUrls: ctx.unplayableVariantUrls,
      getVariantBody: (u) => playlistHarvesterService.getVariantBody(u),
      guideCues: extractCueTimings(refVtt),
      mode: "verify",
    }).catch(() => null);
    if (!extracted) return null;

    const verify = verifySpeechAlignment(extracted.clusters, refVtt, {
      windowSec: CONFIG.SUBTITLE_SYNC_WINDOW_S,
      videoDuration: ctx.duration,
    });
    const record = {
      verify,
      clusters: extracted.clusters,
      engine: extracted.engine,
    };
    this.audioVerifyCache.set(cacheKey, record, CONFIG.SUBTITLE_CACHE_TTL_MS);
    logger.info(
      `SubtitleAudioVerify (${extracted.engine}, ${extracted.playlistIsAudioOnly ? "audio-only" : "muxed"}, ${Math.round(extracted.fetchedBytes / 1024)}KB): status=${verify.status} identityMcc=${verify.identityMcc.toFixed(2)} bestMcc=${verify.bestMcc.toFixed(2)} offset=${verify.bestOffset.toFixed(2)}s scale=${verify.bestScale.toFixed(5)} for ${refUrl.slice(0, 80)}`,
      "SubtitleSync",
    );
    return record;
  }

  private async getFullAudioClusters(
    guideVtt: string,
    ctx: SubtitleCalibrationContext,
    existingClusters?: SpeechCluster[],
  ): Promise<{ clusters: SpeechCluster[]; engine: string } | null> {
    if (!ctx.videoUrl) return null;
    const cached = this.audioClustersCache.get(ctx.videoUrl);
    if (cached) return cached;

    const extracted = await this.extractAudioClustersFn({
      videoUrl: ctx.videoUrl,
      videoBody: ctx.videoBody,
      videoHeaders: ctx.videoHeaders,
      firstPts: ctx.firstPts,
      unplayableVariantUrls: ctx.unplayableVariantUrls,
      getVariantBody: (u) => playlistHarvesterService.getVariantBody(u),
      guideCues: extractCueTimings(guideVtt),
      mode: "full",
      existingClusters,
    }).catch(() => null);
    if (!extracted) return null;

    const entry = { clusters: extracted.clusters, engine: extracted.engine };
    this.audioClustersCache.set(ctx.videoUrl, entry, CONFIG.SUBTITLE_CACHE_TTL_MS);
    logger.info(
      `Audio-VAD extracted ${extracted.clusters.length} clusters (${extracted.engine}, ${extracted.playlistIsAudioOnly ? "audio-only" : "muxed"}, ${Math.round(extracted.fetchedBytes / 1024)}KB${existingClusters?.length ? `, reused=${existingClusters.length}` : ""}) for ${ctx.videoUrl.slice(0, 80)}`,
      "SubtitleSync",
    );
    return entry;
  }

  private async calibrateTrackAgainstAudioClusters(
    target: RawSubtitleCandidate,
    clusters: SpeechCluster[],
    engine: string,
    scope: string,
    videoDuration?: number,
  ): Promise<boolean> {
    const targetVtt = await this.store
      .getRawSubtitle(target.url, scope, undefined, undefined, true, target.language)
      .catch(() => null);
    if (!targetVtt) return false;

    const alignFn = (vtt: string) =>
      alignSpeechActivity(clusters, vtt, {
        windowSec: CONFIG.SUBTITLE_SYNC_WINDOW_S,
        videoDuration,
      });
    const promoted = await this.maybePromoteBackupForAlignment(
      target.url,
      targetVtt,
      alignFn(targetVtt),
      videoDuration,
      scope,
      alignFn,
    );
    const result = promoted.result;
    const shortUrl = target.url.slice(0, 90);
    if (!result.ok) {
      if (
        result.reason === "already_synced" ||
        result.reason === "not_better_than_identity"
      ) {
        this.markScopedVerified(target.url, scope);
      }
      logger.info(
        `Subtitle sync (${engine}): no transform for ${shortUrl} (${result.reason})`,
        "SubtitleSync",
      );
      return false;
    }

    const t = result.transform;
    this.setScopedSyncTransform(target.url, t, scope);
    logger.info(
      `Subtitle sync (${engine}): calibrated ${shortUrl} scale=${t.scale.toFixed(6)} offset=${t.offset.toFixed(2)}s mcc=${t.score.toFixed(2)} (identity ${t.identityScore.toFixed(2)})`,
      "SubtitleSync",
    );
    return true;
  }

  private async runSubtitleCalibration(
    candidates: RawSubtitleCandidate[],
    embedUrl: string,
    ctx?: SubtitleCalibrationContext,
    forceTargetUrls?: Set<string>,
  ): Promise<void> {
    const audioMode = ctx?.audioSyncMode ?? CONFIG.SUBTITLE_AUDIO_SYNC;
    const allowAudioVerify = audioMode === "verify" && Boolean(ctx?.videoUrl);
    const allowAudioFallback =
      (audioMode === "verify" || audioMode === "fallback") &&
      Boolean(ctx?.videoUrl);

    const nativeRefs: RawSubtitleCandidate[] = [];
    const renditionRef = this.pickRenditionReference(
      candidates.filter((c) => c.isRendition),
    );
    if (renditionRef) nativeRefs.push(renditionRef);
    const nativeDirectRef = this.pickRenditionReference(
      candidates.filter(
        (c) =>
          isNativeSubtitleCandidate(c) &&
          !forceTargetUrls?.has(c.url) &&
          !this.store.isRescuedExternal(c.url),
      ),
    );
    if (
      nativeDirectRef &&
      !nativeRefs.some((r) => r.url === nativeDirectRef.url)
    ) {
      nativeRefs.push(nativeDirectRef);
    }

    const isPending = (url: string) =>
      !this.isExactSyncSettled(url, embedUrl) &&
      !this.inFlightCalibrations.has(this.syncKey(url, embedUrl));

    const externalTargets = candidates.filter(
      (c) =>
        !c.isRendition &&
        c.format !== "m3u8" &&
        (isExternalSyncUrl(c.url) || Boolean(forceTargetUrls?.has(c.url))) &&
        isPending(c.url),
    );
    const vdrkTargets =
      nativeRefs.length > 0 || allowAudioVerify
        ? candidates.filter(
            (c) => !c.isRendition && isVdrkSubtitleUrl(c.url) && isPending(c.url),
          )
        : [];

    const targets = [...externalTargets, ...vdrkTargets]
      .sort((a, b) => this.targetPriority(b) - this.targetPriority(a))
      .slice(0, 4);
    if (targets.length === 0) return;

    const deferreds = new Map<
      string,
      { promise: Promise<void>; resolve: () => void }
    >();
    for (const t of targets) {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      deferreds.set(t.url, { promise, resolve });
      this.inFlightCalibrations.set(this.syncKey(t.url, embedUrl), promise);
      this.inFlightCalibrations.set(t.url, promise);
    }

    const finishTarget = (url: string) => {
      const entry = deferreds.get(url);
      if (!entry) return;
      const sk = this.syncKey(url, embedUrl);
      if (this.inFlightCalibrations.get(sk) === entry.promise) {
        this.inFlightCalibrations.delete(sk);
      }
      if (this.inFlightCalibrations.get(url) === entry.promise) {
        this.inFlightCalibrations.delete(url);
      }
      entry.resolve();
    };

    const calibrateBatch = async (
      pendingTargets: RawSubtitleCandidate[],
      ref: RawSubtitleCandidate,
      finishWhenUnsettled: boolean,
      prewarmed?: Map<string, Promise<string | null>>,
    ) => {
      if (pendingTargets.length === 0) return;
      if (pendingTargets.length === 1 && !prewarmed?.has(pendingTargets[0]!.url)) {
        const target = pendingTargets[0]!;
        await this.calibrateSubtitleTrack(target, ref, ctx, embedUrl).catch(
          () => false,
        );
        if (finishWhenUnsettled || this.isExactSyncSettled(target.url, embedUrl)) {
          finishTarget(target.url);
        }
        return;
      }

      // Pre-warm all raw target VTTs and parse the reference VTT once across siblings
      const rawTargetPromises = new Map<string, Promise<string | null>>(
        pendingTargets.map((t) => [
          t.url,
          prewarmed?.get(t.url) ??
            this.store
              .getRawSubtitle(t.url, embedUrl, undefined, undefined, true, t.language, false)
              .catch(() => null),
        ]),
      );
      const refResult = await this.getReferenceSubtitleForSync(
        ref,
        undefined,
        ctx,
      ).catch(() => null);
      const refOnsets = refResult
        ? extractCueTimings(refResult.vtt).map((c) => c.start)
        : undefined;
      await Promise.all(
        pendingTargets.map(async (target) => {
          if (refResult) {
            const targetVtt = await rawTargetPromises.get(target.url);
            if (targetVtt) {
              await this.calibrateTrackAgainstVttReference(
                target,
                refResult.vtt,
                refResult.sparse,
                "Subtitle sync",
                ctx?.duration,
                embedUrl,
                targetVtt,
                refOnsets,
              ).catch(() => false);
            }
          }
          if (finishWhenUnsettled || this.isExactSyncSettled(target.url, embedUrl)) {
            finishTarget(target.url);
          }
        }),
      );
    };

    try {
      // Step 1: Calibrate against native HLS renditions or in-page tracks (parallel across targets)
      for (const ref of nativeRefs) {
        const pendingTargets = targets.filter(
          (t) => !this.isExactSyncSettled(t.url, embedUrl),
        );
        if (pendingTargets.length === 0) break;
        await calibrateBatch(pendingTargets, ref, false);
        if (targets.every((t) => this.isExactSyncSettled(t.url, embedUrl))) {
          return;
        }
      }

      // Step 2: Check vdrk reference (verified against stream audio when verify mode is active)
      const unsettledExternal = externalTargets.filter(
        (t) => targets.includes(t) && !this.isExactSyncSettled(t.url, embedUrl),
      );
      const unsettledVdrk = vdrkTargets.filter(
        (t) => targets.includes(t) && !this.isExactSyncSettled(t.url, embedUrl),
      );

      if (nativeRefs.length > 0 && !allowAudioVerify && unsettledVdrk.length > 0) {
        for (const t of unsettledVdrk) {
          finishTarget(t.url);
        }
      }

      let vdrkMismatched = false;
      let verifyClusters: SpeechCluster[] | undefined;
      const candidateVdrkEn =
        candidates.find(
          (c) =>
            !c.isRendition &&
            isVdrkSubtitleUrl(c.url) &&
            canonicalizeLanguageCode(c.language || c.label) === "en",
        ) ??
        candidates.find((c) => !c.isRendition && isVdrkSubtitleUrl(c.url));

      const prewarmedExternal = new Map<string, Promise<string | null>>(
        unsettledExternal.map((t) => [
          t.url,
          this.store
            .getRawSubtitle(t.url, embedUrl, undefined, undefined, true, t.language, false)
            .catch(() => null),
        ]),
      );

      if (unsettledExternal.length > 0 || (allowAudioVerify && unsettledVdrk.length > 0)) {
        const vdrkRef =
          candidateVdrkEn ??
          (await this.discovery.findVdrkSyncReference(
            ctx?.identityUrl || embedUrl,
            unsettledExternal,
          ));

        if (vdrkRef) {
          let vdrkAccepted = true;
          if (allowAudioVerify && ctx) {
            const refVtt = await this.store
              .getRawSubtitle(vdrkRef.url)
              .catch(() => null);
            if (refVtt) {
              const verifyRec = await this.verifyReferenceAgainstAudio(
                vdrkRef.url,
                refVtt,
                ctx,
              );
              if (verifyRec) {
                verifyClusters = verifyRec.clusters;
                if (verifyRec.verify.status === "mismatch") {
                  vdrkMismatched = true;
                  vdrkAccepted = false;
                }
              }
            }
          }

          if (vdrkAccepted) {
            for (const t of unsettledVdrk) {
              this.markScopedVerified(t.url, embedUrl);
              finishTarget(t.url);
            }
            const pendingExternal = unsettledExternal.filter(
              (t) => !this.isExactSyncSettled(t.url, embedUrl),
            );
            await calibrateBatch(
              pendingExternal,
              vdrkRef,
              !allowAudioFallback,
              prewarmedExternal,
            );
            for (const target of unsettledExternal) {
              if (!allowAudioFallback || this.isExactSyncSettled(target.url, embedUrl)) {
                finishTarget(target.url);
              }
            }
          }
        } else if (!allowAudioFallback) {
          for (const t of unsettledVdrk) finishTarget(t.url);
        }
      }

      // Step 3: Full Level 2 Audio-VAD calibration when no valid vdrk ref or vdrk mismatched audio
      const remaining = targets.filter(
        (t) =>
          !this.isExactSyncSettled(t.url, embedUrl) &&
          (vdrkMismatched || !isVdrkSubtitleUrl(t.url)),
      );
      if (remaining.length > 0 && allowAudioFallback && ctx) {
        const rawPrefetches = new Map<string, Promise<string | null>>(
          remaining.map((t) => [
            t.url,
            prewarmedExternal.get(t.url) ??
              this.store
                .getRawSubtitle(t.url, embedUrl, undefined, undefined, true, t.language)
                .catch(() => null),
          ]),
        );
        const guideOrder = [...remaining].sort((a, b) => {
          const aEn = canonicalizeLanguageCode(a.language || a.label) === "en" ? 1 : 0;
          const bEn = canonicalizeLanguageCode(b.language || b.label) === "en" ? 1 : 0;
          return bEn - aEn;
        });

        let guideVtt: string | null = null;
        for (const candidate of guideOrder) {
          const vtt = await rawPrefetches.get(candidate.url);
          if (!vtt) continue;
          if (!guideVtt) guideVtt = vtt;
          if (extractCueTimings(vtt).length >= 25) {
            guideVtt = vtt;
            break;
          }
        }

        if (guideVtt) {
          const audioData = await this.getFullAudioClusters(
            guideVtt,
            ctx,
            verifyClusters,
          );
          if (audioData) {
            await Promise.all(
              remaining.map((target) =>
                this.calibrateTrackAgainstAudioClusters(
                  target,
                  audioData.clusters,
                  audioData.engine,
                  embedUrl,
                  ctx.duration,
                ).catch(() => false),
              ),
            );

            for (const target of remaining) {
              if (this.isExactSyncSettled(target.url, embedUrl)) {
                finishTarget(target.url);
              }
            }

            // Cross-align rescue: if any track failed Audio-VAD while a sibling
            // calibrated cleanly against audio, use that synced sibling as reference.
            const failedAfterAudio = remaining.filter(
              (t) => !this.isExactSyncSettled(t.url, embedUrl),
            );
            const settledAudioRefs = remaining
              .filter((t) => this.isExactSyncSettled(t.url, embedUrl))
              .sort((a, b) => {
                const aEn = canonicalizeLanguageCode(a.language || a.label) === "en" ? 1 : 0;
                const bEn = canonicalizeLanguageCode(b.language || b.label) === "en" ? 1 : 0;
                if (aEn !== bEn) return bEn - aEn;
                const aScore = this.getScopedSyncTransform(a.url, embedUrl)?.score ?? 0;
                const bScore = this.getScopedSyncTransform(b.url, embedUrl)?.score ?? 0;
                return bScore - aScore || this.targetPriority(b) - this.targetPriority(a);
              });

            const audioRef = settledAudioRefs[0];
            if (failedAfterAudio.length > 0 && audioRef) {
              const rawRefVtt = await this.store
                .getRawSubtitle(audioRef.url)
                .catch(() => null);
              if (rawRefVtt) {
                const syncedRefVtt = this.applySyncTransform(
                  audioRef.url,
                  rawRefVtt,
                  embedUrl,
                );
                const refLang =
                  canonicalizeLanguageCode(audioRef.language || audioRef.label) ||
                  "ref";
                const refOnsets =
                  failedAfterAudio.length > 1
                    ? extractCueTimings(syncedRefVtt).map((c) => c.start)
                    : undefined;
                await Promise.all(
                  failedAfterAudio.map((target) =>
                    this.calibrateTrackAgainstVttReference(
                      target,
                      syncedRefVtt,
                      false,
                      `Subtitle sync (cross-align via ${refLang})`,
                      ctx.duration,
                      embedUrl,
                      undefined,
                      refOnsets,
                    ).catch(() => false),
                  ),
                );
              }
            }

            for (const target of remaining) {
              finishTarget(target.url);
            }
          }
        }
      }
    } finally {
      for (const url of deferreds.keys()) {
        finishTarget(url);
      }
    }
  }

  private pickRenditionReference(
    renditions: RawSubtitleCandidate[],
  ): RawSubtitleCandidate | undefined {
    const pool = renditions.filter(
      (c) => !/forc|\bcc\b|sdh/i.test(candidateLangTag(c)),
    );
    const candidates = pool.length > 0 ? pool : renditions;
    return (
      candidates.find((c) => /english|\ben\b/i.test(candidateLangTag(c))) ??
      candidates[0]
    );
  }

  private async calibrateTrackAgainstVttReference(
    target: RawSubtitleCandidate,
    refVtt: string,
    sparseRef: boolean,
    logPrefix: string,
    videoDuration?: number,
    scope?: string,
    preloadedTargetVtt?: string,
    refOnsets?: number[],
  ): Promise<boolean> {
    const targetVtt =
      preloadedTargetVtt ??
      (await this.store
        .getRawSubtitle(target.url, scope, undefined, undefined, true, target.language)
        .catch(() => null));
    if (!targetVtt) return false;

    const alignFn = (vtt: string) =>
      alignSubtitleCues(refVtt, vtt, {
        windowSec: CONFIG.SUBTITLE_SYNC_WINDOW_S,
        sparseRef,
        ...(refOnsets ? { refOnsets } : {}),
      });
    const promoted = await this.maybePromoteBackupForAlignment(
      target.url,
      targetVtt,
      alignFn(targetVtt),
      videoDuration,
      scope,
      alignFn,
    );
    const result = promoted.result;

    const shortUrl = target.url.slice(0, 90);
    if (!result.ok) {
      if (
        result.reason === "already_synced" ||
        result.reason === "not_better_than_identity"
      ) {
        this.markScopedVerified(target.url, scope);
      }
      const unchanged =
        result.reason === "low_confidence" ||
        result.reason === "not_better_than_identity" ||
        result.reason === "already_synced";
      logger.info(
        `${logPrefix}: no transform for ${shortUrl} (${result.reason})${unchanged ? " — serving unchanged" : ""}`,
        "SubtitleSync",
      );
      return false;
    }

    const t = result.transform;
    this.setScopedSyncTransform(target.url, t, scope);
    logger.info(
      `${logPrefix}: calibrated ${shortUrl} scale=${t.scale.toFixed(6)} offset=${t.offset.toFixed(2)}s${t.segments ? ` piecewise=${t.segments.length}` : ""} score=${(t.score * 100).toFixed(0)}% (identity ${(t.identityScore * 100).toFixed(0)}%, ${t.matched}/${t.total} cues)`,
      "SubtitleSync",
    );
    return true;
  }

  async calibrateSubtitleTrack(
    target: RawSubtitleCandidate,
    ref: RawSubtitleCandidate,
    ctx?: SubtitleCalibrationContext,
    scope?: string,
  ): Promise<boolean> {
    const [, refResult] = await Promise.all([
      this.store
        .getRawSubtitle(target.url, scope, undefined, undefined, true, target.language)
        .catch(() => null),
      this.getReferenceSubtitleForSync(ref, undefined, ctx).catch(() => null),
    ]);
    if (!refResult) return false;

    return this.calibrateTrackAgainstVttReference(
      target,
      refResult.vtt,
      refResult.sparse,
      "Subtitle sync",
      ctx?.duration,
      scope,
    );
  }
}
