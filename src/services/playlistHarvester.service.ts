import { CONFIG } from "../config";
import { logger } from "../logger";
import { curlFetch, DEFAULT_USER_AGENT, smartFetch } from "../utils/http";
import {
  extractDurationFromMediaPlaylist,
  extractFirstSegmentUrl,
  isOverMaxResolution,
  proxyChunkUrl,
  resolveUrlWithBaseParams,
  rewriteM3u8Playlist,
} from "../utils/m3u8";
import { hasDisguisedMediaSegments } from "../utils/cvUnwrap";
import { TtlCache } from "../utils/ttlCache";

/**
 * Megacloud-family /proxy endpoints never answer with a real HTTP error:
 * upstream failures come back as HTTP 200 + an HTML error page whose lines
 * are rewritten into fake /ts-proxy "segment" URLs, served even with an
 * application/vnd.apple.mpegurl content-type. The only reliable error signal
 * is the absence of HLS tags in the body.
 */
export const HLS_MARKER_RE = /#EXTM3U|#EXTINF|#EXT-X-/;

export interface HarvestableVideoPayload {
  video: {
    url: string;
    format: string;
    headers: Record<string, string>;
    body?: string;
  };
  duration?: number;
  variantUrls?: string[];
  unplayableVariantUrls?: Set<string>;
}

/**
 * Manages HLS playlist harvesting, caching, liveness checks, and proxy rewriting.
 */
export class PlaylistHarvesterService {
  private variantBodies = new TtlCache<string>(CONFIG.VOD_CACHE_TTL_MS, 40);
  private failedPlaylistCache = new TtlCache<boolean>(60 * 1000);

  private static readonly MAX_VARIANTS_PER_VOD = 5;
  private static readonly MAX_VARIANT_CACHE_BYTES = 6 * 1024 * 1024;
  private static readonly MAX_PLAYLIST_FETCH_BYTES = 32 * 1024 * 1024;
  private static readonly HARVEST_BUDGET_MS = 45_000;

  private static readonly FORWARDABLE_HEADERS = [
    "user-agent",
    "referer",
    "origin",
    "cookie",
    "accept",
    "accept-language",
  ];

  getVariantBody(url: string): string | undefined {
    return this.variantBodies.get(url);
  }

  deleteVariantBodies(urls?: string[]): void {
    for (const variantUrl of urls || []) {
      this.variantBodies.delete(variantUrl);
    }
  }

  pickForwardableHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers || {})) {
      const lower = k.toLowerCase();
      if (PlaylistHarvesterService.FORWARDABLE_HEADERS.includes(lower) && v) {
        out[lower] = v;
      }
    }
    return out;
  }

  async isPayloadAlive(
    video: { url: string; format: string; headers: Record<string, string> },
    extractedAt: number,
  ): Promise<boolean> {
    if (video.format !== "m3u8") return true;
    if (Date.now() - extractedAt < CONFIG.STREAM_REVALIDATE_MS) return true;

    try {
      const res = await smartFetch(video.url, {
        headers: this.pickForwardableHeaders(video.headers),
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) return false;
      const text = await res.text();
      return HLS_MARKER_RE.test(text);
    } catch {
      return false;
    }
  }

  async getProxiedPlaylist(
    playlistUrl: string,
    referer: string | undefined,
    requestOrigin: string,
    signal?: AbortSignal,
    origin?: string,
  ): Promise<string> {
    const headers: Record<string, string> = {};
    if (referer) headers["referer"] = referer;
    if (origin) headers["origin"] = origin;

    const harvested = this.variantBodies.get(playlistUrl);
    const normalized = harvested
      ? harvested
      : await this.fetchPlaylistText(playlistUrl, headers, signal);

    const isDisguised = hasDisguisedMediaSegments(normalized);
    const isNestedMaster = normalized.includes("#EXT-X-STREAM-INF");
    const refererParam = encodeURIComponent(referer || playlistUrl);
    const originParam = origin ? `&origin=${encodeURIComponent(origin)}` : "";
    const unwrapParam = isDisguised ? "&unwrap=1" : "";
    return rewriteM3u8Playlist(normalized, playlistUrl, {
      proxySegmentUrl: (targetUrl) =>
        isNestedMaster
          ? `${requestOrigin}/playlist?url=${encodeURIComponent(targetUrl)}&referer=${refererParam}${originParam}`
          : proxyChunkUrl(
              requestOrigin,
              targetUrl,
              `url=${encodeURIComponent(targetUrl)}&referer=${refererParam}${originParam}${unwrapParam}`,
            ),
    });
  }

  private async fetchPlaylistText(
    playlistUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    maxAttempts: number = 3,
  ): Promise<string> {
    if (this.failedPlaylistCache.get(playlistUrl)) {
      throw new Error("Upstream playlist response is not an m3u8 document (cached failure)");
    }
    const BACKOFF_MS = [1000, 2500];
    let lastError: unknown;
    const reqHeaders: Record<string, string> = { ...headers };
    if (!reqHeaders["user-agent"]) reqHeaders["user-agent"] = DEFAULT_USER_AGENT;
    if (playlistUrl.toLowerCase().includes(".m3u8")) {
      reqHeaders["accept-encoding"] = "identity";
    }
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      try {
        const timeoutSignal = signal || AbortSignal.timeout(15000);
        const res =
          attempt > 0
            ? await curlFetch(playlistUrl, reqHeaders, timeoutSignal)
            : await smartFetch(playlistUrl, {
                headers: reqHeaders,
                signal: timeoutSignal,
              });
        if (!res.ok) {
          throw new Error(`Upstream playlist fetch failed: HTTP ${res.status}`);
        }
        const contentLength = Number(res.headers.get("content-length") || 0);
        if (contentLength > PlaylistHarvesterService.MAX_PLAYLIST_FETCH_BYTES) {
          throw new Error(
            `Upstream playlist too large: ${Math.round(contentLength / 1024 / 1024)}MB`,
          );
        }
        const text = await res.text();
        if (!HLS_MARKER_RE.test(text)) {
          throw new Error("Upstream playlist response is not an m3u8 document");
        }
        return text.includes("#EXTM3U") ? text : `#EXTM3U\n${text}`;
      } catch (e) {
        if (
          signal?.aborted ||
          (e as Error).name === "AbortError" ||
          attempt === maxAttempts - 1
        ) {
          this.failedPlaylistCache.set(playlistUrl, true, 60000);
          throw e;
        }
        lastError = e;
        logger.warn(
          `Playlist fetch attempt ${attempt + 1}/${maxAttempts} failed for ${playlistUrl.slice(0, 120)} (${(e as Error).message}); retrying in ${BACKOFF_MS[attempt] ?? 2500}ms`,
          "PlaylistHarvester",
        );
        await Bun.sleep(BACKOFF_MS[attempt] ?? 2500);
      }
    }
    this.failedPlaylistCache.set(playlistUrl, true, 60000);
    throw lastError instanceof Error
      ? lastError
      : new Error("Upstream playlist fetch failed");
  }

  private async probeSegmentPlayable(
    segUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const timeoutSignal = AbortSignal.timeout(3000);
      const combined = signal
        ? AbortSignal.any([signal, timeoutSignal])
        : timeoutSignal;
      let res = await fetch(segUrl, {
        method: "HEAD",
        headers,
        signal: combined,
      });
      if (res.status === 405) {
        res = await fetch(segUrl, {
          method: "GET",
          headers: { ...headers, Range: "bytes=0-1" },
          signal: combined,
        });
      }
      return res.status >= 200 && res.status < 400;
    } catch {
      return true;
    }
  }

  async harvestVariantPlaylists(
    payload: HarvestableVideoPayload,
    signal?: AbortSignal,
  ): Promise<number> {
    const headers = this.pickForwardableHeaders(payload.video.headers);
    const visited = new Set<string>();
    const unplayableVariants = new Set<string>();
    let okCount = 0;
    let mediaOkCount = 0;
    let totalBytes = 0;
    let budgetExceeded = false;
    const body = payload.video.body || "";
    const isMaster = body.includes("#EXT-X-STREAM-INF");
    if (!isMaster && body.includes("#EXTINF")) {
      const dur = extractDurationFromMediaPlaylist(body);
      if (dur > 0 && (!payload.duration || dur > payload.duration)) {
        payload.duration = Math.round(dur);
      }
    }
    const deadline = Date.now() + PlaylistHarvesterService.HARVEST_BUDGET_MS;

    const harvestOne = async (
      url: string,
      bodyText: string | null,
      depth: number,
      isBackground: boolean = false,
    ): Promise<void> => {
      if (visited.has(url) || visited.size >= 10) return;
      if (!isBackground && signal?.aborted) return;
      if (!isBackground && Date.now() > deadline) {
        budgetExceeded = true;
        return;
      }
      visited.add(url);

      const activeSignal = isBackground ? undefined : signal;
      let text = bodyText;
      if (text === null) {
        try {
          text = await this.fetchPlaylistText(url, headers, activeSignal, 2);
        } catch (e) {
          if (activeSignal?.aborted || (e as Error).name === "AbortError") {
            return;
          }
          logger.warn(
            `Variant playlist harvest failed for ${url.slice(0, 120)}: ${(e as Error).message}`,
            "PlaylistHarvester",
          );
          this.failedPlaylistCache.set(url, true, 60000);
          return;
        }
      }

      if (!HLS_MARKER_RE.test(text)) {
        logger.warn(
          `Harvest skipped non-HLS body for ${url.slice(0, 120)}`,
          "PlaylistHarvester",
        );
        this.failedPlaylistCache.set(url, true, 60000);
        return;
      }

      if (!text.includes("#EXT-X-STREAM-INF")) {
        const segUrl = extractFirstSegmentUrl(text, url);
        if (segUrl) {
          const playable = await this.probeSegmentPlayable(
            segUrl,
            headers,
            activeSignal,
          );
          if (activeSignal?.aborted) return;
          if (!playable) {
            logger.warn(
              `Variant playlist segment check failed (unplayable upstream): ${url.slice(0, 100)}`,
              "PlaylistHarvester",
            );
            unplayableVariants.add(url);
            this.failedPlaylistCache.set(url, true, 60000);
            return;
          }
        }
        mediaOkCount++;
        const dur = extractDurationFromMediaPlaylist(text);
        if (dur > 0 && (!payload.duration || dur > payload.duration)) {
          payload.duration = Math.round(dur);
        }
      }

      if (text.length <= PlaylistHarvesterService.MAX_VARIANT_CACHE_BYTES) {
        this.variantBodies.set(url, text);
      }
      okCount++;
      totalBytes += text.length;

      if (text.includes("#EXT-X-STREAM-INF") && depth < 2) {
        const priorityChildren: string[] = [];
        const backgroundChildren: string[] = [];
        const parsedVariants: {
          url: string;
          score: number;
          width: number;
          height: number;
        }[] = [];
        let curScore = 0;
        let curWidth = 0;
        let curHeight = 0;
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.startsWith("#EXT-X-MEDIA:")) {
            const uri = trimmed.match(/URI="([^"]+)"/i)?.[1];
            if (uri) {
              try {
                priorityChildren.push(resolveUrlWithBaseParams(uri, url));
              } catch {}
            }
            continue;
          }
          if (trimmed.startsWith("#EXT-X-STREAM-INF:")) {
            const bwMatch = trimmed.match(/BANDWIDTH=(\d+)/i);
            const resMatch = trimmed.match(/RESOLUTION=(\d+)x(\d+)/i);
            const width = resMatch?.[1] ? parseInt(resMatch[1], 10) : 0;
            const height = resMatch?.[2] ? parseInt(resMatch[2], 10) : 0;
            const bandwidth = bwMatch?.[1] ? parseInt(bwMatch[1], 10) : 0;
            curScore = width > 0 ? width * 10000000 + bandwidth : bandwidth;
            curWidth = width;
            curHeight = height;
            continue;
          }
          if (!trimmed || trimmed.startsWith("#")) continue;
          try {
            parsedVariants.push({
              url: resolveUrlWithBaseParams(trimmed, url),
              score: curScore,
              width: curWidth,
              height: curHeight,
            });
          } catch {}
          curScore = 0;
          curWidth = 0;
          curHeight = 0;
        }
        const eligibleParsed = parsedVariants.filter(
          (v) => !isOverMaxResolution(v.width, v.height),
        );
        const finalParsed =
          eligibleParsed.length > 0 ? eligibleParsed : parsedVariants;

        finalParsed.sort((a, b) => b.score - a.score);
        const topVariants = finalParsed.slice(0, 2);
        for (const v of topVariants) {
          priorityChildren.push(v.url);
        }
        const lowerVariants = finalParsed.slice(
          2,
          PlaylistHarvesterService.MAX_VARIANTS_PER_VOD,
        );
        for (const v of lowerVariants) {
          backgroundChildren.push(v.url);
        }

        for (const childUrl of priorityChildren) {
          if (activeSignal?.aborted) break;
          await harvestOne(childUrl, null, depth + 1);
          if (activeSignal?.aborted) break;
          await Bun.sleep(150);
        }

        if (backgroundChildren.length > 0 && !activeSignal?.aborted) {
          void (async () => {
            for (const childUrl of backgroundChildren) {
              await Bun.sleep(250);
              await harvestOne(childUrl, null, depth + 1, true).catch(() => {});
            }
          })();
        }
      }
    };

    if (body.includes("#EXTM3U") || body.includes("#EXT-X-")) {
      await harvestOne(payload.video.url, body, 0);
    } else {
      await harvestOne(payload.video.url, null, 0);
    }

    if (isMaster && mediaOkCount === 0) {
      logger.warn(
        `Master playlist has variants declared but 0 media variants succeeded harvest for: ${payload.video.url.slice(0, 100)}`,
        "PlaylistHarvester",
      );
      return 0;
    }

    if (unplayableVariants.size > 0) {
      payload.unplayableVariantUrls = unplayableVariants;
    }
    payload.variantUrls = Array.from(new Set([...visited]));
    logger.info(
      `Harvested ${okCount}/${visited.size} playlist(s) (${Math.round(totalBytes / 1024)}KB${budgetExceeded ? ", budget exceeded — rest fetch live" : ""}) for: ${payload.video.url.slice(0, 100)}`,
      "PlaylistHarvester",
    );
    return okCount;
  }
}

export const playlistHarvesterService = new PlaylistHarvesterService();
