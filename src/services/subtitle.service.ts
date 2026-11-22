import { CONFIG } from "../config";
import { logger } from "../logger";
import {
  buildVdrkSubtitleCandidates,
  parseEmbedVideoIdentity,
} from "../utils/embedSubtitles";
import { DEFAULT_USER_AGENT, smartFetch } from "../utils/http";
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
  extractDurationFromVtt,
  isWyzieSubtitleUrl,
  maybeFixMojibake,
  mergeHlsVttSegments,
  normalizeSubtitleTracks,
  srtToVtt,
  type RawSubtitleCandidate,
  type SubtitleTrack,
} from "../utils/subtitles";
import {
  alignSubtitleCues,
  applyVttTimeTransform,
  type SubtitleSyncTransform,
} from "../utils/subtitleSync";
import { TtlCache } from "../utils/ttlCache";
import { fetchWyzieSubtitles, wyzieToCandidates } from "../utils/wyzie";

function candidateLangTag(c: RawSubtitleCandidate): string {
  return `${c.label || ""} ${c.language || ""}`.toLowerCase();
}

/**
 * Handles subtitle discovery (L1 vdrk, L2 Wyzie, L3 Subdl), fetching/conversion
 * (SRT, WebVTT, ZIP, HLS VTT renditions), caching, and automatic cue-onset sync.
 */
export class SubtitleService {
  private subCache = new TtlCache<string>(CONFIG.SUBTITLE_CACHE_TTL_MS);
  private subtitleSyncCache = new TtlCache<SubtitleSyncTransform>(
    CONFIG.SUBTITLE_CACHE_TTL_MS,
  );
  private wyzieMissCache = new TtlCache<boolean>(15 * 60 * 1000);
  private subdlMissCache = new TtlCache<boolean>(15 * 60 * 1000);
  private vdrkProbeCache = new TtlCache<RawSubtitleCandidate[]>(15 * 60 * 1000);
  private vdrkMissCache = new TtlCache<boolean>(15 * 60 * 1000);
  private calibrationRetryGate = new TtlCache<boolean>(5 * 60 * 1000);
  private inFlightSubtitles = new Map<string, InFlightEntry<string>>();

  getSubtitleDuration(subUrl: string): number | undefined {
    const cached = this.subCache.get(subUrl);
    if (cached) {
      const dur = extractDurationFromVtt(cached);
      if (dur > 0) return dur;
    }
    return undefined;
  }

  hasSubtitleSync(url: string): boolean {
    return this.subtitleSyncCache.get(url) !== undefined;
  }

  private applySyncTransform(url: string, vtt: string): string {
    const t = this.subtitleSyncCache.get(url);
    return t ? applyVttTimeTransform(vtt, t.scale, t.offset) : vtt;
  }

  normalizeCandidates(
    candidates: RawSubtitleCandidate[],
    requestOrigin: string,
    pageUrl?: string,
  ): SubtitleTrack[] {
    try {
      return normalizeSubtitleTracks(candidates, requestOrigin, pageUrl);
    } catch (err) {
      logger.warn(
        `Subtitle candidate normalization failed: ${err instanceof Error ? err.message : err}`,
        "SubtitleService",
      );
      return [];
    }
  }

  async getSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const cached = this.subCache.get(url);
    if (cached) {
      return this.applySyncTransform(url, cached);
    }

    const rawVtt = await runCoalesced(
      this.inFlightSubtitles,
      url,
      (fetchSignal) =>
        this.fetchAndCacheSubtitle(url, referer, userAgent, fetchSignal),
      signal,
    );
    return this.applySyncTransform(url, rawVtt);
  }

  private async fetchAndCacheSubtitle(
    url: string,
    referer?: string,
    userAgent?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const headers: Record<string, string> = {
      "user-agent": userAgent || DEFAULT_USER_AGENT,
    };
    if (referer) {
      headers["referer"] = referer;
    }

    if (isSubdlSubtitleUrl(url) || url.toLowerCase().includes(".zip")) {
      const res = await smartFetch(url, {
        headers,
        signal: signal || AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        throw new Error(`Failed to fetch Subdl zip: HTTP ${res.status}`);
      }
      const arrayBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrayBuf);

      let targetEp: number | undefined;
      try {
        const u = new URL(url);
        const epStr =
          u.searchParams.get("target_ep") || u.searchParams.get("ep");
        if (epStr) targetEp = parseInt(epStr, 10);
      } catch {}

      const srtText = extractSubtitleFromZip(buf, targetEp);
      if (!srtText) {
        throw new Error("No subtitle found in Subdl zip archive");
      }
      const vttText = srtToVtt(maybeFixMojibake(srtText));
      this.subCache.set(url, vttText, CONFIG.SUBTITLE_CACHE_TTL_MS);
      return vttText;
    }

    const res = await smartFetch(url, {
      headers,
      signal: signal || AbortSignal.timeout(15000),
    });

    const toVtt = (raw: string) =>
      raw.trimStart().startsWith("#EXTM3U")
        ? this.mergeRenditionToVtt(raw, url, headers, signal)
        : srtToVtt(maybeFixMojibake(raw));

    if (!res.ok) {
      if (res.status === 403 && referer) {
        delete headers["referer"];
        const retryRes = await smartFetch(url, {
          headers,
          signal: signal || AbortSignal.timeout(15000),
        });
        if (retryRes.ok) {
          const rawText = await retryRes.text();
          const vttText = await toVtt(rawText);
          this.subCache.set(url, vttText, CONFIG.SUBTITLE_CACHE_TTL_MS);
          return vttText;
        }
      }
      throw new Error(`Failed to fetch subtitle: HTTP ${res.status}`);
    }

    const rawText = await res.text();
    const vttText = await toVtt(rawText);
    this.subCache.set(url, vttText, CONFIG.SUBTITLE_CACHE_TTL_MS);
    return vttText;
  }

  private async mergeRenditionToVtt(
    playlistText: string,
    playlistUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string> {
    const segmentUrls: string[] = [];
    for (const line of playlistText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      try {
        segmentUrls.push(resolveUrlWithBaseParams(trimmed, playlistUrl));
      } catch {}
    }
    if (segmentUrls.length === 0) return "WEBVTT\n\n";

    const loader = new Semaphore(Math.max(4, CONFIG.SCRAPER.MAX_CONCURRENT * 3));
    const texts = await Promise.all(
      segmentUrls.map((segUrl) =>
        loader.run(async () => {
          try {
            const timeoutSignal = AbortSignal.timeout(10000);
            const combined = signal
              ? AbortSignal.any([signal, timeoutSignal])
              : timeoutSignal;
            const res = await smartFetch(segUrl, { headers, signal: combined });
            return res.ok ? await res.text() : "";
          } catch {
            return "";
          }
        }),
      ),
    );
    return mergeHlsVttSegments(texts);
  }

  prefetchDefaultSubtitles(candidates: RawSubtitleCandidate[]): void {
    const preferred = candidates.filter((c) => {
      const tag = candidateLangTag(c);
      return /vietnamese|\bvi\b/.test(tag) || /english|\ben\b/.test(tag);
    });
    const targets = (preferred.length > 0 ? preferred : candidates).slice(0, 2);
    for (const candidate of targets) {
      void this.getSubtitle(candidate.url).catch(() => {});
    }
  }

  calibrateWyzieSubtitles(
    candidates: RawSubtitleCandidate[],
    embedUrl: string,
  ): void {
    if (!CONFIG.SUBTITLE_AUTO_SYNC) return;
    void this.runSubtitleCalibration(candidates, embedUrl).catch(() => {});
  }

  maybeRetryCalibration(
    cacheKey: string,
    embedUrl: string,
    candidates: RawSubtitleCandidate[] = [],
  ): void {
    if (!CONFIG.SUBTITLE_AUTO_SYNC) return;
    if (this.calibrationRetryGate.get(cacheKey)) return;
    const hasPending = candidates.some(
      (c) =>
        isWyzieSubtitleUrl(c.url) &&
        this.subtitleSyncCache.get(c.url) === undefined,
    );
    if (!hasPending) return;
    this.calibrationRetryGate.set(cacheKey, true);
    void this.runSubtitleCalibration(candidates, embedUrl).catch(() => {});
  }

  private async runSubtitleCalibration(
    candidates: RawSubtitleCandidate[],
    embedUrl: string,
  ): Promise<void> {
    const targets = candidates
      .filter(
        (c) =>
          !c.isRendition &&
          (c.format === "srt" || c.format === "vtt") &&
          (isWyzieSubtitleUrl(c.url) || isSubdlSubtitleUrl(c.url)) &&
          this.subtitleSyncCache.get(c.url) === undefined,
      )
      .slice(0, 3);
    if (targets.length === 0) return;

    const refs: RawSubtitleCandidate[] = [];
    const renditionRef = this.pickRenditionReference(
      candidates.filter((c) => c.isRendition),
    );
    if (renditionRef) refs.push(renditionRef);
    const vdrkRef = await this.findVdrkSyncReference(embedUrl, targets);
    if (vdrkRef && !refs.some((r) => r.url === vdrkRef.url)) refs.push(vdrkRef);
    if (refs.length === 0) return;

    for (const ref of refs) {
      let anyCalibrated = false;
      for (const target of targets) {
        if (this.subtitleSyncCache.get(target.url) !== undefined) continue;
        const ok = await this.calibrateSubtitleTrack(target, ref).catch(
          () => false,
        );
        anyCalibrated = anyCalibrated || ok;
      }
      if (anyCalibrated) return;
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
    const excludeLangs = new Set(
      targets.map((t) => (t.language || "").toLowerCase()),
    );
    const preferred = ["en", "es", "fr", "pt", "de", "it", "ru"].filter(
      (code) => !excludeLangs.has(code),
    );
    const candidates = buildVdrkSubtitleCandidates(embedUrl, preferred);
    for (const candidate of candidates) {
      const cached = this.subCache.get(candidate.url);
      if (cached && cached.includes("-->")) return candidate;
      try {
        if (await this.fetchVdrkVtt(candidate)) return candidate;
      } catch {}
    }
    return null;
  }

  private async calibrateSubtitleTrack(
    target: RawSubtitleCandidate,
    ref: RawSubtitleCandidate,
  ): Promise<boolean> {
    const [targetVtt, refVtt] = await Promise.all([
      this.getSubtitle(target.url).catch(() => null),
      this.getSubtitle(ref.url).catch(() => null),
    ]);
    if (!targetVtt || !refVtt) return false;

    const result = alignSubtitleCues(refVtt, targetVtt, {
      windowSec: CONFIG.SUBTITLE_SYNC_WINDOW_S,
    });
    const shortUrl = target.url.slice(0, 90);
    if (!result.ok) {
      const unchanged =
        result.reason === "low_confidence" ||
        result.reason === "not_better_than_identity" ||
        result.reason === "already_synced";
      logger.info(
        `Subtitle sync: no transform for ${shortUrl} (${result.reason})${unchanged ? " — serving unchanged" : ""}`,
        "SubtitleSync",
      );
      return false;
    }

    const t = result.transform;
    this.subtitleSyncCache.set(target.url, t, CONFIG.SUBTITLE_CACHE_TTL_MS);
    logger.info(
      `Subtitle sync: calibrated ${shortUrl} scale=${t.scale.toFixed(6)} offset=${t.offset.toFixed(2)}s score=${(t.score * 100).toFixed(0)}% (identity ${(t.identityScore * 100).toFixed(0)}%, ${t.matched}/${t.total} cues)`,
      "SubtitleSync",
    );
    return true;
  }

  async probeWyzieSubtitles(
    identity: { tmdbId: string; season?: number; episode?: number },
    missing: string[],
    signal?: AbortSignal,
  ): Promise<RawSubtitleCandidate[]> {
    const apiKey = CONFIG.WYZIE_API_KEY;
    if (!apiKey) return [];

    const missKey = `wyzie:${identity.tmdbId}:${identity.season ?? 0}:${identity.episode ?? 0}:${missing.slice().sort().join(",")}`;
    if (this.wyzieMissCache.get(missKey)) return [];

    const subtitles = await fetchWyzieSubtitles(apiKey, {
      tmdbId: identity.tmdbId,
      season: identity.season,
      episode: identity.episode,
      languages: missing,
      signal,
    });
    const candidates = wyzieToCandidates(subtitles).slice(0, 3);
    if (candidates.length === 0) {
      if (!signal?.aborted) {
        this.wyzieMissCache.set(missKey, true);
      }
      return [];
    }

    logger.info(
      `Wyzie fallback: ${candidates.length} direct link(s) (${subtitles.map((s) => s.language).join(",")})`,
      "SubtitleService",
    );
    return candidates;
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
  ): Promise<RawSubtitleCandidate[]> {
    const apiKey = CONFIG.SUBDL_API_KEY;
    if (!apiKey) return [];

    const missKey = `subdl:${identity.kind ?? "movie"}:${identity.tmdbId}:${identity.season ?? 0}:${identity.episode ?? 0}:${missing.slice().sort().join(",")}`;
    if (this.subdlMissCache.get(missKey)) return [];

    let res;
    try {
      res = await fetchSubdlSubtitles(apiKey, {
        tmdbId: identity.tmdbId,
        kind: identity.kind,
        season: identity.season,
        episode: identity.episode,
        languages: missing,
        signal,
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
      if (!signal?.aborted) {
        this.subdlMissCache.set(missKey, true);
      }
      return [];
    }

    logger.info(
      `Subdl fallback: ${candidates.length} direct link(s) (${res.subtitles.map((s) => s.language).join(",")})`,
      "SubtitleService",
    );
    return candidates;
  }

  private async fetchVdrkVtt(
    candidate: RawSubtitleCandidate,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (this.vdrkMissCache.get(candidate.url)) return null;
    const timeoutSignal = AbortSignal.timeout(8000);
    const combined = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    const res = await fetch(candidate.url, { signal: combined });
    if (!res.ok) {
      this.vdrkMissCache.set(candidate.url, true);
      return null;
    }
    const vtt = srtToVtt(maybeFixMojibake(await res.text()));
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

    let transportFailed = false;
    const results = await Promise.all(
      candidates.map(async (candidate) => {
        try {
          return (await this.fetchVdrkVtt(candidate, signal)) ? candidate : null;
        } catch {
          transportFailed = true;
          return null;
        }
      }),
    );

    const found = results.filter((c): c is RawSubtitleCandidate => c !== null);
    if (!signal?.aborted && !transportFailed) {
      this.vdrkProbeCache.set(probeKey, found);
    }
    return found;
  }
}

export const subtitleService = new SubtitleService();
