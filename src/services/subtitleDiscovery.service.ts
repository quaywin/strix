import { CONFIG, getSubtitleLanguagePriority, TIMEOUTS } from "../config";
import { logger } from "../logger";
import {
  buildVdrkSubtitleCandidates,
  parseEmbedVideoIdentity,
} from "../utils/embedSubtitles";
import {
  DEFAULT_USER_AGENT,
  fetchWith403Fallback,
  withTimeoutSignal,
} from "../utils/http";
import { runCoalesced, type InFlightEntry } from "../utils/inFlight";
import { extractFirstSegmentUrl } from "../utils/m3u8";
import { Semaphore } from "../utils/semaphore";
import { fetchSubdlSubtitles, subdlToCandidates } from "../utils/subdl";
import {
  canonicalizeLanguageCode,
  decodeSubtitleBuffer,
  srtToVtt,
  type RawSubtitleCandidate,
} from "../utils/subtitles";
import { TtlCache } from "../utils/ttlCache";
import { fetchWyzieSubtitlesDetailed, wyzieToCandidates } from "../utils/wyzie";
import { cookieStore } from "./cookieStore.service";
import { playlistHarvesterService } from "./playlistHarvester.service";
import { readBoundedSubtitleBytes } from "./subtitleShared";
import type { SubtitleStore } from "./subtitleStore.service";

export interface UpstreamSubtitleProbeResult {
  deadSubUrls: Set<string>;
  directSubUrls: Set<string>;
  cachedRenditionUrls: string[];
}

/**
 * Discovers subtitle candidates from upstream HLS renditions and external
 * caption providers (L1 vdrk, L2 Wyzie, L3 Subdl), with coalesced probes
 * and negative caching.
 */
export class SubtitleDiscoveryService {
  private wyzieMissCache = new TtlCache<boolean>(15 * 60 * 1000);
  private wyzieProbeCache = new TtlCache<RawSubtitleCandidate[]>(20 * 60 * 1000);
  private subdlMissCache = new TtlCache<boolean>(15 * 60 * 1000);
  private subdlProbeCache = new TtlCache<RawSubtitleCandidate[]>(30 * 60 * 1000);
  private vdrkProbeCache = new TtlCache<RawSubtitleCandidate[]>(15 * 60 * 1000);
  private vdrkMissCache = new TtlCache<boolean>(15 * 60 * 1000);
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

  constructor(private readonly store: SubtitleStore) {}

  clearWyzieCachePrefix(prefix: string): void {
    this.wyzieProbeCache.deletePrefix(prefix);
    this.wyzieMissCache.deletePrefix(prefix);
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
      this.store.registerCandidateMetadata(cached);
      return cached;
    }

    return runCoalesced(
      this.inFlightWyzieProbes,
      probeKey,
      async (probeSignal) => {
        const cachedInner = this.wyzieProbeCache.get(probeKey);
        if (cachedInner) {
          this.store.registerCandidateMetadata(cachedInner);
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
          this.store.wyzieSourceMeta.set(c.url, {
            identity,
            language: c.language || missing[0] || "",
            targetFps,
          });
        }
        this.store.registerCandidateMetadata(candidates);
        this.store.registerCandidateReleaseHints(wyzieRes.subtitles);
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
      this.store.registerCandidateMetadata(cached);
      return cached;
    }

    return runCoalesced(
      this.inFlightSubdlProbes,
      probeKey,
      async (probeSignal) => {
        const cachedInner = this.subdlProbeCache.get(probeKey);
        if (cachedInner) {
          this.store.registerCandidateMetadata(cachedInner);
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
        this.store.registerCandidateMetadata(candidates);
        this.store.registerCandidateReleaseHints(res.subtitles);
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

  async fetchVdrkVtt(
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
      const attemptSignal = AbortSignal.any(
        signal
          ? [signal, AbortSignal.timeout(TIMEOUTS.SUBTITLE.VDRK_FETCH_MS)]
          : [AbortSignal.timeout(TIMEOUTS.SUBTITLE.VDRK_FETCH_MS)],
      );
      try {
        res = await fetch(candidate.url, {
          signal: attemptSignal,
        });
        if (
          (res.status === 429 || res.status >= 500) &&
          attempt === 0 &&
          !signal?.aborted
        ) {
          res.body?.cancel().catch(() => {});
          await Bun.sleep(200);
          continue;
        }
        break;
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = err;
        // Do not retry after our own 3.5s timeout; only retry transient network errors
        if (attempt === 0 && !attemptSignal.aborted) {
          await Bun.sleep(200);
          continue;
        }
        break;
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
    this.store.subCache.set(candidate.url, vtt, CONFIG.SUBTITLE_CACHE_TTL_MS);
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
        const probeSem = candidates.length > 8 ? new Semaphore(8) : null;
        const results = await Promise.all(
          candidates.map(async (candidate) => {
            const run = async () => {
              try {
                return (await this.fetchVdrkVtt(candidate, probeSignal))
                  ? candidate
                  : null;
              } catch {
                transportFailed = true;
                return null;
              }
            };
            return probeSem ? probeSem.run(run, probeSignal) : run();
          }),
        );

        const found = results.filter(
          (c): c is RawSubtitleCandidate => c !== null,
        );
        this.store.registerCandidateMetadata(found);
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

  async findVdrkSyncReference(
    embedUrl: string,
    targets: RawSubtitleCandidate[],
    signal?: AbortSignal,
  ): Promise<RawSubtitleCandidate | null> {
    const excludeUrls = new Set(targets.map((t) => t.url));
    const preferred = ["en", "es", "fr", "pt", "de", "it", "ru"];
    const candidates = buildVdrkSubtitleCandidates(embedUrl, preferred).filter(
      (c) => !excludeUrls.has(c.url),
    );
    for (const candidate of candidates) {
      const cached = this.store.subCache.get(candidate.url);
      if (cached && cached.includes("-->")) return candidate;
    }

    // Bound total vdrk reference probing so a stalled vdrk host cannot starve
    // Audio-VAD calibration inside /proxy-sub's wait budget.
    const budgetSignal = withTimeoutSignal(
      TIMEOUTS.SUBTITLE.VDRK_SYNC_REF_BUDGET_MS,
      signal,
    );

    // Probe uncached reference languages in parallel batches of 3, aborting siblings once one hits
    for (let i = 0; i < candidates.length; i += 3) {
      if (budgetSignal.aborted) break;
      const batch = candidates.slice(i, i + 3);
      const batchAbort = new AbortController();
      const attemptSignal = AbortSignal.any([budgetSignal, batchAbort.signal]);
      try {
        const hit = await Promise.any(
          batch.map(async (candidate) => {
            const vtt = await this.fetchVdrkVtt(candidate, attemptSignal);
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

  private pickRenditionsToProbe(
    candidates: RawSubtitleCandidate[],
  ): RawSubtitleCandidate[] {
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
  }

  /**
   * Probes upstream HLS `#EXT-X-MEDIA:TYPE=SUBTITLES` renditions to detect dead
   * playlists/segments, cache valid rendition bodies, and distinguish direct VTT/SRT
   * files embedded as HLS renditions.
   */
  async probeUpstreamSubtitles(
    candidates: RawSubtitleCandidate[],
    videoHeaders: Record<string, string>,
    pageUrl: string,
    signal?: AbortSignal,
  ): Promise<UpstreamSubtitleProbeResult> {
    const deadSubUrls = new Set<string>();
    const directSubUrls = new Set<string>();
    const cachedRenditionUrls: string[] = [];

    const renditions = candidates.filter((c) => {
      if (!c.isRendition) return false;
      if (CONFIG.SUBTITLE_LANGUAGES === "*" || CONFIG.SUBTITLE_LANGUAGES.length === 0) {
        return true;
      }
      const code = canonicalizeLanguageCode(c.language || c.label);
      return !code || CONFIG.SUBTITLE_LANGUAGES.includes(code);
    });
    if (renditions.length === 0) {
      return { deadSubUrls, directSubUrls, cachedRenditionUrls };
    }

    const selected = this.pickRenditionsToProbe(renditions);
    const forwardable = playlistHarvesterService.pickForwardableHeaders(videoHeaders);
    const baseHeaders: Record<string, string> = { ...forwardable };
    if (!baseHeaders["user-agent"]) baseHeaders["user-agent"] = DEFAULT_USER_AGENT;
    if (!baseHeaders["referer"]) baseHeaders["referer"] = pageUrl;

    const MAX_PROBE_BODY_BYTES = 262144;

    const isFirstSubSegmentDead = async (
      segUrl: string,
      reqHeaders: Record<string, string>,
    ): Promise<boolean> => {
      try {
        let segRes = await fetchWith403Fallback(segUrl, {
          headers: reqHeaders,
          range: "bytes=0-4095",
          timeoutMs: TIMEOUTS.SUBTITLE.UPSTREAM_FIRST_SEG_MS,
          signal,
        });
        if (
          segRes.status === 400 ||
          segRes.status === 405 ||
          segRes.status === 416 ||
          segRes.status === 501
        ) {
          segRes.body?.cancel().catch(() => {});
          segRes = await fetchWith403Fallback(segUrl, {
            headers: reqHeaders,
            timeoutMs: TIMEOUTS.SUBTITLE.UPSTREAM_FIRST_SEG_MS,
            signal,
          });
        }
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
          const cookie = cookieStore.get(pageUrl, c.url);
          if (cookie) reqHeaders["cookie"] = cookie;
        }
        try {
          const res = await fetchWith403Fallback(c.url, {
            headers: reqHeaders,
            timeoutMs: TIMEOUTS.SUBTITLE.UPSTREAM_RENDITION_MS,
            signal,
          });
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
              if (!cachedRenditionUrls.includes(c.url)) {
                cachedRenditionUrls.push(c.url);
              }
            }
          }
        } catch {
          // Do not exclude on transient timeout/abort/network glitch — only drop confirmed dead responses.
        }
      }),
    );

    return { deadSubUrls, directSubUrls, cachedRenditionUrls };
  }
}
