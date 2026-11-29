import { CONFIG, getSubtitleLanguagePriority } from "../config";
import { logger } from "../logger";
import { extractAudioSpeechClusters } from "../utils/audioVad";
import {
  buildVdrkSubtitleCandidates,
  parseEmbedVideoIdentity,
} from "../utils/embedSubtitles";
import { DEFAULT_USER_AGENT, smartFetch, withTimeoutSignal } from "../utils/http";
import { runCoalesced, type InFlightEntry } from "../utils/inFlight";
import { resolveUrlWithBaseParams } from "../utils/m3u8";
import { Semaphore } from "../utils/semaphore";
import {
  extractSubtitleFromZip,
  fetchSubdlSubtitles,
  isSubdlSubtitleUrl,
  subdlToCandidates,
} from "../utils/subdl";
import {
  canonicalizeLanguageCode,
  decodeSubtitleBuffer,
  extractDurationFromVtt,
  isVdrkSubtitleUrl,
  isWyzieSubtitleUrl,
  languageDisplayName,
  maybeFixMojibake,
  mergeHlsVttSegments,
  normalizeSubtitleTracks,
  srtToVtt,
  type RawSubtitleCandidate,
  type SubtitleTrack,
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
import { fetchWyzieSubtitlesDetailed, wyzieToCandidates } from "../utils/wyzie";
import { playlistHarvesterService } from "./playlistHarvester.service";

const MAX_SUBTITLE_FETCH_BYTES = 10 * 1024 * 1024;
const HLS_SYNC_SAMPLE_THRESHOLD = 80;
const HLS_SYNC_SAMPLE_PAIR_COUNT = 30; // 30 adjacent pairs = 60 segments distributed across full film

function candidateLangTag(c: RawSubtitleCandidate): string {
  return `${c.label || ""} ${c.language || ""}`.toLowerCase();
}

export function isExternalSyncUrl(url: string): boolean {
  return isWyzieSubtitleUrl(url) || isSubdlSubtitleUrl(url);
}

function isPublicExternalSubtitleUrl(url: string): boolean {
  return (
    isVdrkSubtitleUrl(url) ||
    isWyzieSubtitleUrl(url) ||
    isSubdlSubtitleUrl(url)
  );
}

function isWyzieExpiredError(err: unknown): boolean {
  return /\bHTTP (?:401|403|410)\b/.test(
    err instanceof Error ? err.message : String(err),
  );
}

export interface SubtitleCalibrationContext {
  videoHeaders?: Record<string, string>;
  videoUrl?: string;
  videoBody?: string;
  firstPts?: number;
  duration?: number;
  unplayableVariantUrls?: Set<string>;
  audioSyncMode?: "verify" | "fallback" | "off";
  identityUrl?: string;
}

function isNativeSubtitleCandidate(c: RawSubtitleCandidate): boolean {
  return (
    !c.isRendition &&
    !isWyzieSubtitleUrl(c.url) &&
    !isSubdlSubtitleUrl(c.url) &&
    !isVdrkSubtitleUrl(c.url)
  );
}

function isDirectSubtitleCandidate(c: RawSubtitleCandidate): boolean {
  return (
    !c.isRendition &&
    c.format !== "m3u8" &&
    !/\.m3u8($|[?&])/i.test(c.url)
  );
}

function pickByLanguagePriority(
  candidates: RawSubtitleCandidate[],
  priorityLangs: string[],
  maxCount: number,
  fillFallback: "always" | "ifEmpty",
): RawSubtitleCandidate[] {
  const deduped: RawSubtitleCandidate[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (!c.url || seen.has(c.url)) continue;
    seen.add(c.url);
    deduped.push(c);
  }
  if (deduped.length === 0) return [];

  const picked: RawSubtitleCandidate[] = [];
  const pickedUrls = new Set<string>();
  for (const targetLang of priorityLangs) {
    if (picked.length >= maxCount) break;
    const displayName = languageDisplayName(targetLang)?.toLowerCase();
    const codeRe = new RegExp(
      `\\b${targetLang.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
      "i",
    );
    const match = deduped.find((c) => {
      if (pickedUrls.has(c.url)) return false;
      const code = canonicalizeLanguageCode(c.language || c.label);
      if (code === targetLang) return true;
      const tag = candidateLangTag(c);
      return (
        codeRe.test(tag) ||
        (displayName ? tag.includes(displayName) : false)
      );
    });
    if (match) {
      pickedUrls.add(match.url);
      picked.push(match);
    }
  }

  if (fillFallback === "always" || (fillFallback === "ifEmpty" && picked.length === 0)) {
    for (const c of deduped) {
      if (picked.length >= maxCount) break;
      if (!pickedUrls.has(c.url)) {
        pickedUrls.add(c.url);
        picked.push(c);
      }
    }
  }

  return picked;
}

function countVttCues(vtt: string): number {
  if (!vtt || /^\s*<(?:!doctype|html)\b/i.test(vtt)) return 0;
  let count = 0;
  for (const line of vtt.split("\n")) {
    if (line.includes("-->")) count++;
  }
  return count;
}

function buildRefHeaders(ctx?: SubtitleCalibrationContext): Record<string, string> {
  const out: Record<string, string> = {
    "user-agent": DEFAULT_USER_AGENT,
  };
  for (const [k, v] of Object.entries(ctx?.videoHeaders || {})) {
    const lower = k.toLowerCase();
    if (
      (lower === "referer" ||
        lower === "origin" ||
        lower === "cookie" ||
        lower === "user-agent") &&
      v
    ) {
      out[lower] = v;
    }
  }
  if (!out["referer"] && ctx?.videoUrl) {
    out["referer"] = ctx.videoUrl;
  }
  return out;
}

async function readBoundedSubtitleBytes(
  res: Response,
  maxBytes: number = MAX_SUBTITLE_FETCH_BYTES,
): Promise<Uint8Array> {
  const cl = Number(res.headers.get("content-length") || 0);
  if (cl > maxBytes) {
    res.body?.cancel().catch(() => {});
    throw new Error(`Subtitle payload too large: ${Math.round(cl / 1024 / 1024)}MB`);
  }
  if (!res.body) {
    return new Uint8Array(await res.arrayBuffer());
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Subtitle stream exceeded ${Math.round(maxBytes / 1024 / 1024)}MB cap`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    combined.set(c, pos);
    pos += c.byteLength;
  }
  return combined;
}

/**
 * Selects up to 60 evenly distributed segments (30 pairs of 2 adjacent segments)
 * from a large HLS subtitle playlist so onset-density calibration spans the whole
 * movie without downloading 1,000+ micro-segments.
 */
export function selectHlsSyncSampleUrls(segmentUrls: string[]): string[] {
  if (segmentUrls.length <= HLS_SYNC_SAMPLE_THRESHOLD) {
    return segmentUrls;
  }
  const pickedIndices = new Set<number>();
  const n = segmentUrls.length;
  for (let p = 0; p < HLS_SYNC_SAMPLE_PAIR_COUNT; p++) {
    const idx = Math.min(
      n - 1,
      Math.floor((p * (n - 1)) / (HLS_SYNC_SAMPLE_PAIR_COUNT - 1)),
    );
    pickedIndices.add(idx);
    if (idx + 1 < n) {
      pickedIndices.add(idx + 1);
    }
  }
  return Array.from(pickedIndices)
    .sort((a, b) => a - b)
    .map((i) => segmentUrls[i]!);
}

/**
 * Handles subtitle discovery (L1 vdrk, L2 Wyzie, L3 Subdl), fetching/conversion
 * (SRT, WebVTT, ZIP, HLS VTT renditions), caching, and automatic cue-onset sync.
 */
export class SubtitleService {
  private subCache = new TtlCache<string>(CONFIG.SUBTITLE_CACHE_TTL_MS);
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
  private backupUrlsMap = new TtlCache<string[]>(CONFIG.SUBTITLE_CACHE_TTL_MS);
  private langHintMap = new TtlCache<string>(CONFIG.SUBTITLE_CACHE_TTL_MS);
  private inFlightCalibrations = new Map<string, Promise<void>>();
  private wyzieMissCache = new TtlCache<boolean>(15 * 60 * 1000);
  private wyzieProbeCache = new TtlCache<RawSubtitleCandidate[]>(20 * 60 * 1000);
  private subdlMissCache = new TtlCache<boolean>(15 * 60 * 1000);
  private subdlProbeCache = new TtlCache<RawSubtitleCandidate[]>(30 * 60 * 1000);
  private vdrkProbeCache = new TtlCache<RawSubtitleCandidate[]>(15 * 60 * 1000);
  private vdrkMissCache = new TtlCache<boolean>(15 * 60 * 1000);
  private calibrationRetryGate = new TtlCache<boolean>(5 * 60 * 1000);
  private inFlightSubtitles = new Map<string, InFlightEntry<string>>();
  private inFlightWyzieProbes = new Map<
    string,
    InFlightEntry<RawSubtitleCandidate[]>
  >();
  private inFlightSubdlProbes = new Map<
    string,
    InFlightEntry<RawSubtitleCandidate[]>
  >();
  private inFlightVdrkProbes = new Map<
    string,
    InFlightEntry<RawSubtitleCandidate[]>
  >();
  private deadSubtitleUrlCache = new TtlCache<boolean>(10 * 60 * 1000);
  private wyzieSourceMeta = new TtlCache<{
    identity: { tmdbId: string; season?: number; episode?: number };
    language: string;
    targetFps?: number;
  }>(CONFIG.SUBTITLE_CACHE_TTL_MS);

  private syncKey(url: string, scope?: string): string {
    return scope ? `${scope}::${url}` : url;
  }

  private getScopedSyncTransform(
    url: string,
    scope?: string,
  ): SubtitleSyncTransform | undefined {
    if (scope) {
      const scoped = this.subtitleSyncCache.get(this.syncKey(url, scope));
      if (scoped) return scoped;
    }
    return this.subtitleSyncCache.get(url);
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

  getSubtitleDuration(subUrl: string): number | undefined {
    const cached = this.subCache.get(subUrl);
    if (cached) {
      const dur = extractDurationFromVtt(cached);
      if (dur > 0) return dur;
    }
    return undefined;
  }

  private isSyncSettled(url: string, scope?: string): boolean {
    if (scope && this.isExactSyncSettled(url, scope)) return true;
    return this.isExactSyncSettled(url);
  }

  hasSubtitleSync(url: string, scope?: string): boolean {
    return this.isSyncSettled(url, scope);
  }

  isCalibrationPending(url: string, scope?: string): boolean {
    if (scope && this.inFlightCalibrations.has(this.syncKey(url, scope))) {
      return true;
    }
    return this.inFlightCalibrations.has(url);
  }

  private registerCandidateMetadata(candidates: RawSubtitleCandidate[]): void {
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

  private inferLangHintFromUrl(url: string): string | undefined {
    const mapped = this.langHintMap.get(url);
    if (mapped) return mapped;
    if (/vietnamese|[/_.-]vi(?:[._/?&-]|$)/i.test(url)) return "vi";
    return undefined;
  }

  private async waitForCalibration(
    url: string,
    signal?: AbortSignal,
    scope?: string,
  ): Promise<void> {
    if (scope && this.isExactSyncSettled(url, scope)) return;
    const pending =
      (scope ? this.inFlightCalibrations.get(this.syncKey(url, scope)) : undefined) ??
      this.inFlightCalibrations.get(url);
    if (!pending) return;
    if (!scope && this.isExactSyncSettled(url)) return;
    if (signal?.aborted) return;

    const maxWaitMs =
      isVdrkSubtitleUrl(url) && this.subCache.get(url) !== undefined
        ? 500
        : isExternalSyncUrl(url)
          ? 2800
          : 1200;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
          if (signal) {
            onAbort = () => resolve();
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private applySyncTransform(url: string, vtt: string, scope?: string): string {
    const t = this.getScopedSyncTransform(url, scope);
    if (!t) return vtt;
    const cacheKey = this.syncKey(url, scope);
    const cachedSynced = this.syncedVttCache.get(cacheKey);
    if (cachedSynced) return cachedSynced;
    const transformed = applyVttTimeTransform(vtt, t.scale, t.offset, t.segments);
    this.syncedVttCache.set(cacheKey, transformed, CONFIG.SUBTITLE_CACHE_TTL_MS);
    return transformed;
  }

  normalizeCandidates(
    candidates: RawSubtitleCandidate[],
    requestOrigin: string,
    pageUrl?: string,
    preferredLanguages?: readonly string[],
  ): SubtitleTrack[] {
    try {
      this.registerCandidateMetadata(candidates);
      return normalizeSubtitleTracks(
        candidates,
        requestOrigin,
        pageUrl,
        preferredLanguages ?? getSubtitleLanguagePriority(),
      );
    } catch (err) {
      logger.warn(
        `Subtitle candidate normalization failed: ${err instanceof Error ? err.message : err}`,
        "SubtitleService",
      );
      return [];
    }
  }

  private async getRawSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const cached = this.subCache.get(url);
    if (cached) return cached;

    return runCoalesced(
      this.inFlightSubtitles,
      url,
      (fetchSignal) =>
        this.fetchAndCacheSubtitle(url, referer, userAgent, fetchSignal),
      signal,
    );
  }

  async getSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const cached = this.subCache.get(url);
    if (cached) {
      await this.waitForCalibration(url, signal, referer);
      const latestVtt = this.subCache.get(url) ?? cached;
      return this.applySyncTransform(url, latestVtt, referer);
    }

    const [rawVtt] = await Promise.all([
      this.getRawSubtitle(url, referer, userAgent, signal),
      this.waitForCalibration(url, signal, referer),
    ]);
    const latestVtt = this.subCache.get(url) ?? rawVtt;
    return this.applySyncTransform(url, latestVtt, referer);
  }

  private async fetchSingleSubtitle(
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
        signal: withTimeoutSignal(15000, signal),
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
      return srtToVtt(maybeFixMojibake(srtText));
    }

    const res = await smartFetch(url, {
      headers,
      signal: withTimeoutSignal(15000, signal),
    });

    const toVtt = (raw: string) =>
      raw.trimStart().startsWith("#EXTM3U")
        ? this.mergeRenditionToVtt(raw, url, headers, signal)
        : srtToVtt(maybeFixMojibake(raw));

    if (!res.ok) {
      if (res.status === 403 && headers["referer"]) {
        delete headers["referer"];
        const retryRes = await smartFetch(url, {
          headers,
          signal: withTimeoutSignal(15000, signal),
        });
        if (retryRes.ok) {
          const rawBytes = await readBoundedSubtitleBytes(retryRes);
          return toVtt(decodeSubtitleBuffer(rawBytes, langHint));
        }
      }
      throw new Error(`Failed to fetch subtitle: HTTP ${res.status}`);
    }

    const rawBytes = await readBoundedSubtitleBytes(res);
    return toVtt(decodeSubtitleBuffer(rawBytes, langHint));
  }

  private resolveWyzieRefreshMeta(url: string): {
    identity: { tmdbId: string; season?: number; episode?: number };
    language: string;
    targetFps?: number;
  } | null {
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

  private clearSyncStateForUrl(url: string): void {
    const matchesUrl = (_v: unknown, key: string) =>
      key === url || key.endsWith(`::${url}`);
    this.syncedVttCache.deletePrefix("", matchesUrl);
    this.subtitleSyncCache.deletePrefix("", matchesUrl);
    this.verifiedSyncedCache.deletePrefix("", matchesUrl);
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
    this.wyzieProbeCache.deletePrefix(prefix);
    this.wyzieMissCache.deletePrefix(prefix);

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
        if (countVttCues(vtt) >= 1) {
          this.registerCandidateMetadata(candidates);
          this.wyzieSourceMeta.set(candidateUrl, meta);
          this.clearSyncStateForUrl(url);
          this.clearSyncStateForUrl(candidateUrl);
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
        if (countVttCues(vttText) === 0) {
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
      const cues = countVttCues(vttText);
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
        const cues = countVttCues(bVtt);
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

  private async mergeRenditionToVtt(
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
      const vtt = await this.getRawSubtitle(
        ref.url,
        headers["referer"],
        headers["user-agent"],
        signal,
      ).catch(() => null);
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

    const res = await smartFetch(ref.url, {
      headers,
      signal: withTimeoutSignal(15000, signal),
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
    const mergedVtt = await this.mergeRenditionToVtt(
      rawText,
      ref.url,
      headers,
      signal,
      isSparse,
      { baseOffsetSec, rebaseToZero: true },
    );
    const entry = { vtt: mergedVtt, sparse: isSparse };
    this.syncRefCache.set(syncRefKey, entry, CONFIG.SUBTITLE_CACHE_TTL_MS);
    return entry;
  }

  isSubtitleCached(url: string): boolean {
    return this.subCache.get(url) !== undefined;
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

  async verifyAndLoadDirectSubtitle(
    candidate: RawSubtitleCandidate,
    referer?: string,
    signal?: AbortSignal,
    waitTimeoutMs?: number,
  ): Promise<"ok" | "dead" | "transient"> {
    if (!isDirectSubtitleCandidate(candidate)) {
      return "ok";
    }
    if (this.deadSubtitleUrlCache.get(candidate.url)) {
      return "dead";
    }

    this.registerCandidateMetadata([candidate]);
    const cached = this.subCache.get(candidate.url);
    if (cached !== undefined) {
      if (countVttCues(cached) >= 1) return "ok";
      this.subCache.delete(candidate.url);
      this.deadSubtitleUrlCache.set(candidate.url, true);
      return "dead";
    }
    if (signal?.aborted) {
      return "transient";
    }

    // Decouple background download from the readiness wait timeout so an almost-finished
    // fetch completes into subCache rather than being killed mid-flight.
    const loadPromise = this.getRawSubtitle(candidate.url, referer);
    loadPromise.catch(() => {});

    const statusPromise = loadPromise.then(
      (vtt): "ok" | "dead" => {
        if (countVttCues(vtt) >= 1) {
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
        new Promise<"transient">((resolve) => {
          if (hasTimeout) {
            timer = setTimeout(() => resolve("transient"), waitTimeoutMs);
            (timer as { unref?: () => void }).unref?.();
          }
          if (signal) {
            onAbort = () => resolve("transient");
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  async verifyAndLoadDirectSubtitles(
    candidates: RawSubtitleCandidate[],
    referer?: string,
    signal?: AbortSignal,
    options?: { dropOnTransient?: boolean; waitTimeoutMs?: number },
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
        const status = await this.verifyAndLoadDirectSubtitle(
          c,
          referer,
          signal,
          options?.waitTimeoutMs,
        );
        if (
          status === "dead" ||
          (options?.dropOnTransient === true &&
            status === "transient" &&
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
    );

    // Decouple background prefetch from caller abort signals so fast client retries
    // still find warmed subtitles in memory (bounded by fetchSingleSubtitle's 15s timeout).
    return Promise.all(
      targets.map((candidate) =>
        this.getSubtitle(candidate.url, referer).catch(() => ""),
      ),
    ).then(() => undefined);
  }

  calibrateWyzieSubtitles(
    candidates: RawSubtitleCandidate[],
    embedUrl: string,
    ctx?: SubtitleCalibrationContext,
  ): Promise<void> {
    if (!CONFIG.SUBTITLE_AUTO_SYNC) return Promise.resolve();
    return this.runSubtitleCalibration(candidates, embedUrl, ctx).catch(
      () => {},
    );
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
      (c) => c.isRendition || isNativeSubtitleCandidate(c),
    );
    const hasPending = candidates.some(
      (c) =>
        !c.isRendition &&
        !this.isExactSyncSettled(c.url, embedUrl) &&
        (isExternalSyncUrl(c.url) ||
          ((hasNativeRef || audioMode === "verify") && isVdrkSubtitleUrl(c.url))),
    );
    if (!hasPending) return;
    this.calibrationRetryGate.set(cacheKey, true);
    void this.runSubtitleCalibration(candidates, embedUrl, ctx).catch(() => {});
  }

  private targetPriority(c: RawSubtitleCandidate): number {
    const order = getSubtitleLanguagePriority();
    if (c.isDefault) return order.length + 1;
    const code = canonicalizeLanguageCode(c.language || c.label);
    const idx = code ? order.indexOf(code) : -1;
    return idx >= 0 ? order.length - idx : 0;
  }

  protected extractAudioClusters(
    params: Parameters<typeof extractAudioSpeechClusters>[0],
  ) {
    return extractAudioSpeechClusters(params);
  }

  private async maybePromoteBackupForAlignment(
    targetUrl: string,
    currentVtt: string,
    currentResult: AlignmentResult,
    videoDuration: number | undefined,
    scope: string | undefined,
    alignFn: (candidateVtt: string) => AlignmentResult,
  ): Promise<{ vtt: string; result: AlignmentResult }> {
    const subDuration = extractDurationFromVtt(currentVtt);
    const looksTruncated = Boolean(
      videoDuration &&
        videoDuration > 1800 &&
        subDuration > 0 &&
        subDuration < videoDuration * 0.55,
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

    const backups = this.backupUrlsMap.get(targetUrl);
    if (!backups || backups.length === 0) {
      return { vtt: currentVtt, result: currentResult };
    }

    const langHint = this.inferLangHintFromUrl(targetUrl);
    for (const backupUrl of backups) {
      const backupVtt = await this.fetchSingleSubtitle(
        backupUrl,
        undefined,
        undefined,
        undefined,
        langHint,
      ).catch(() => null);
      if (!backupVtt) continue;

      const backupDur = extractDurationFromVtt(backupVtt);
      const backupRes = alignFn(backupVtt);
      const backupGood =
        backupRes.ok || backupRes.reason === "already_synced";
      const betterDuration = !looksTruncated || backupDur > subDuration * 1.2;
      if (!backupGood || !betterDuration) continue;

      this.subCache.set(targetUrl, backupVtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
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

    const extracted = await this.extractAudioClusters({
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

    const extracted = await this.extractAudioClusters({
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
    const targetVtt = await this.getRawSubtitle(target.url).catch(() => null);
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
      candidates.filter((c) => isNativeSubtitleCandidate(c)),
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
        (c.format === "srt" || c.format === "vtt") &&
        isExternalSyncUrl(c.url) &&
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

    try {
      // Step 1: Calibrate against native HLS renditions or in-page tracks
      for (const ref of nativeRefs) {
        for (const target of targets) {
          if (this.isExactSyncSettled(target.url, embedUrl)) continue;
          await this.calibrateSubtitleTrack(target, ref, ctx, embedUrl).catch(
            () => false,
          );
          if (this.isExactSyncSettled(target.url, embedUrl)) {
            finishTarget(target.url);
          }
        }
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

      if (unsettledExternal.length > 0 || (allowAudioVerify && unsettledVdrk.length > 0)) {
        const vdrkRef =
          candidateVdrkEn ??
          (await this.findVdrkSyncReference(
            ctx?.identityUrl || embedUrl,
            unsettledExternal,
          ));

        if (vdrkRef) {
          let vdrkAccepted = true;
          if (allowAudioVerify && ctx) {
            const refVtt = await this.getRawSubtitle(vdrkRef.url).catch(() => null);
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
            for (const target of unsettledExternal) {
              if (!this.isExactSyncSettled(target.url, embedUrl)) {
                await this.calibrateSubtitleTrack(
                  target,
                  vdrkRef,
                  ctx,
                  embedUrl,
                ).catch(() => false);
              }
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
            this.getRawSubtitle(t.url).catch(() => null),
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

            // Cross-align rescue: if any track (e.g. VI with lingering cue ends or
            // mid-movie cut shifts) failed Audio-VAD while a sibling (e.g. EN)
            // calibrated cleanly against audio, use that synced sibling as a
            // cue-onset reference before releasing waiting /proxy-sub requests.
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
              const rawRefVtt = await this.getRawSubtitle(audioRef.url).catch(
                () => null,
              );
              if (rawRefVtt) {
                const syncedRefVtt = this.applySyncTransform(
                  audioRef.url,
                  rawRefVtt,
                  embedUrl,
                );
                const refLang =
                  canonicalizeLanguageCode(audioRef.language || audioRef.label) ||
                  "ref";
                await Promise.all(
                  failedAfterAudio.map((target) =>
                    this.calibrateTrackAgainstVttReference(
                      target,
                      syncedRefVtt,
                      false,
                      `Subtitle sync (cross-align via ${refLang})`,
                      ctx.duration,
                      embedUrl,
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

  private async findVdrkSyncReference(
    embedUrl: string,
    targets: RawSubtitleCandidate[],
  ): Promise<RawSubtitleCandidate | null> {
    const excludeUrls = new Set(targets.map((t) => t.url));
    const preferred = ["en", "es", "fr", "pt", "de", "it", "ru"];
    const candidates = buildVdrkSubtitleCandidates(embedUrl, preferred).filter(
      (c) => !excludeUrls.has(c.url),
    );
    for (const candidate of candidates) {
      const cached = this.subCache.get(candidate.url);
      if (cached && cached.includes("-->")) return candidate;
    }

    // Probe uncached reference languages in parallel batches of 3, aborting siblings once one hits
    for (let i = 0; i < candidates.length; i += 3) {
      const batch = candidates.slice(i, i + 3);
      const batchAbort = new AbortController();
      try {
        const hit = await Promise.any(
          batch.map(async (candidate) => {
            const vtt = await this.fetchVdrkVtt(candidate, batchAbort.signal);
            if (!vtt) throw new Error("miss");
            return candidate;
          }),
        );
        batchAbort.abort();
        return hit;
      } catch {
        // AggregateError: none in this batch resolved a usable VTT
      }
    }
    return null;
  }

  private async calibrateTrackAgainstVttReference(
    target: RawSubtitleCandidate,
    refVtt: string,
    sparseRef: boolean,
    logPrefix: string,
    videoDuration?: number,
    scope?: string,
  ): Promise<boolean> {
    const targetVtt = await this.getRawSubtitle(target.url).catch(() => null);
    if (!targetVtt) return false;

    const alignFn = (vtt: string) =>
      alignSubtitleCues(refVtt, vtt, {
        windowSec: CONFIG.SUBTITLE_SYNC_WINDOW_S,
        sparseRef,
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

  private async calibrateSubtitleTrack(
    target: RawSubtitleCandidate,
    ref: RawSubtitleCandidate,
    ctx?: SubtitleCalibrationContext,
    scope?: string,
  ): Promise<boolean> {
    const [, refResult] = await Promise.all([
      this.getRawSubtitle(target.url).catch(() => null),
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

  async probeWyzieSubtitles(
    identity: { tmdbId: string; season?: number; episode?: number },
    missing: string[],
    signal?: AbortSignal,
    targetFps?: number,
  ): Promise<RawSubtitleCandidate[]> {
    const apiKey = CONFIG.WYZIE_API_KEY;
    if (!apiKey) return [];

    const probeKey = `wyzie:${identity.tmdbId}:${identity.season ?? 0}:${identity.episode ?? 0}:${missing.slice().sort().join(",")}`;
    if (this.wyzieMissCache.get(probeKey)) return [];
    const cached = this.wyzieProbeCache.get(probeKey);
    if (cached) {
      this.registerCandidateMetadata(cached);
      return cached;
    }

    return runCoalesced(
      this.inFlightWyzieProbes,
      probeKey,
      async (probeSignal) => {
        const cachedInner = this.wyzieProbeCache.get(probeKey);
        if (cachedInner) {
          this.registerCandidateMetadata(cachedInner);
          return cachedInner;
        }
        const wyzieRes = await fetchWyzieSubtitlesDetailed(apiKey, {
          tmdbId: identity.tmdbId,
          season: identity.season,
          episode: identity.episode,
          languages: missing,
          signal: probeSignal,
          targetFps,
        });
        if (!wyzieRes.ok) {
          logger.warn(
            `Wyzie API returned HTTP ${wyzieRes.status} for ${identity.tmdbId} (missing: ${missing.join(",")})`,
            "SubtitleService",
          );
          return [];
        }
        const candidates = wyzieToCandidates(wyzieRes.subtitles).slice(0, 3);
        if (candidates.length === 0) {
          if (!probeSignal.aborted) {
            this.wyzieMissCache.set(probeKey, true);
          }
          return [];
        }

        this.wyzieProbeCache.set(probeKey, candidates);
        for (const c of candidates) {
          this.wyzieSourceMeta.set(c.url, {
            identity,
            language: c.language || missing[0] || "",
            targetFps,
          });
        }
        this.registerCandidateMetadata(candidates);
        logger.info(
          `Wyzie fallback: ${candidates.length} direct link(s) (${wyzieRes.subtitles.map((s) => s.language).join(",")})`,
          "SubtitleService",
        );
        return candidates;
      },
      signal,
      undefined,
      { abortGraceMs: CONFIG.VOD_SCRAPE_ABORT_GRACE_MS },
    );
  }

  async probeSubdlSubtitles(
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
    const apiKey = CONFIG.SUBDL_API_KEY;
    if (!apiKey) return [];

    const probeKey = `subdl:${identity.kind ?? "movie"}:${identity.tmdbId}:${identity.season ?? 0}:${identity.episode ?? 0}:${missing.slice().sort().join(",")}`;
    if (this.subdlMissCache.get(probeKey)) return [];
    const cached = this.subdlProbeCache.get(probeKey);
    if (cached) {
      this.registerCandidateMetadata(cached);
      return cached;
    }

    return runCoalesced(
      this.inFlightSubdlProbes,
      probeKey,
      async (probeSignal) => {
        const cachedInner = this.subdlProbeCache.get(probeKey);
        if (cachedInner) {
          this.registerCandidateMetadata(cachedInner);
          return cachedInner;
        }
        let res;
        try {
          res = await fetchSubdlSubtitles(apiKey, {
            tmdbId: identity.tmdbId,
            kind: identity.kind,
            season: identity.season,
            episode: identity.episode,
            languages: missing,
            signal: probeSignal,
            targetFps,
          });
        } catch (e) {
          logger.warn(
            `Subdl fetch error for ${identity.tmdbId}: ${(e as Error).message}`,
            "SubtitleService",
          );
          return [];
        }

        if (!res.ok) {
          logger.warn(
            `Subdl API returned HTTP ${res.status} for ${identity.tmdbId} (missing: ${missing.join(",")})`,
            "SubtitleService",
          );
          return [];
        }

        const candidates = subdlToCandidates(res.subtitles).slice(0, 3);
        if (candidates.length === 0) {
          if (!probeSignal.aborted) {
            this.subdlMissCache.set(probeKey, true);
          }
          return [];
        }

        this.subdlProbeCache.set(probeKey, candidates);
        this.registerCandidateMetadata(candidates);
        logger.info(
          `Subdl fallback: ${candidates.length} direct link(s) (${res.subtitles.map((s) => s.language).join(",")})`,
          "SubtitleService",
        );
        return candidates;
      },
      signal,
      undefined,
      { abortGraceMs: CONFIG.VOD_SCRAPE_ABORT_GRACE_MS },
    );
  }

  private async fetchVdrkVtt(
    candidate: RawSubtitleCandidate,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (this.vdrkMissCache.get(candidate.url)) return null;

    let res: Response | null = null;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      try {
        res = await fetch(candidate.url, {
          signal: withTimeoutSignal(8000, signal),
        });
        if (
          (res.status === 429 || res.status >= 500) &&
          attempt === 0 &&
          !signal?.aborted
        ) {
          res.body?.cancel().catch(() => {});
          await Bun.sleep(400);
          continue;
        }
        break;
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = err;
        if (attempt === 0) {
          await Bun.sleep(400);
        }
      }
    }

    if (!res) {
      throw lastErr instanceof Error
        ? lastErr
        : new Error("Upstream vdrk fetch failed");
    }

    if (res.status === 404 || res.status === 410) {
      res.body?.cancel().catch(() => {});
      this.vdrkMissCache.set(candidate.url, true);
      return null;
    }
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      throw new Error(`Upstream vdrk transient HTTP ${res.status}`);
    }

    const rawBytes = await readBoundedSubtitleBytes(res);
    const vtt = srtToVtt(decodeSubtitleBuffer(rawBytes, candidate.language));
    if (!vtt.includes("-->")) {
      this.vdrkMissCache.set(candidate.url, true);
      return null;
    }
    this.subCache.set(candidate.url, vtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
    return vtt;
  }

  async probeVdrkSubtitleCache(
    embedUrl: string,
    signal?: AbortSignal,
    allowedCodes?: string[] | "*",
  ): Promise<RawSubtitleCandidate[]> {
    const identity = parseEmbedVideoIdentity(embedUrl);
    if (!identity) return [];

    const probeKey = `vdrk:${identity.kind}:${identity.tmdbId}:${identity.season ?? 0}:${identity.episode ?? 0}|${
      Array.isArray(allowedCodes) ? allowedCodes.join(",") : allowedCodes ?? "*"
    }`;
    const cachedProbe = this.vdrkProbeCache.get(probeKey);
    if (cachedProbe) return cachedProbe;

    const candidates = buildVdrkSubtitleCandidates(embedUrl, allowedCodes);
    if (candidates.length === 0) return [];

    return runCoalesced(
      this.inFlightVdrkProbes,
      probeKey,
      async (probeSignal) => {
        const cachedInner = this.vdrkProbeCache.get(probeKey);
        if (cachedInner) return cachedInner;

        let transportFailed = false;
        const results = await Promise.all(
          candidates.map(async (candidate) => {
            try {
              return (await this.fetchVdrkVtt(candidate, probeSignal))
                ? candidate
                : null;
            } catch {
              transportFailed = true;
              return null;
            }
          }),
        );

        const found = results.filter(
          (c): c is RawSubtitleCandidate => c !== null,
        );
        this.registerCandidateMetadata(found);
        if (!probeSignal.aborted && !transportFailed) {
          this.vdrkProbeCache.set(probeKey, found);
        }
        return found;
      },
      signal,
      undefined,
      { abortGraceMs: CONFIG.VOD_SCRAPE_ABORT_GRACE_MS },
    );
  }
}

export const subtitleService = new SubtitleService();
