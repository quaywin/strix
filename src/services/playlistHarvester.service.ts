import { CONFIG, TIMEOUTS } from "../config";
import { logger } from "../logger";
import {
  curlFetch,
  DEFAULT_USER_AGENT,
  impitFetch,
  smartFetch,
  withTimeoutSignal,
} from "../utils/http";
import {
  extractDurationFromMediaPlaylist,
  extractFirstSegmentUrl,
  isOverMaxResolution,
  proxyChunkUrl,
  resolveUrlWithBaseParams,
  rewriteM3u8Playlist,
} from "../utils/m3u8";
import {
  hasDisguisedMediaSegments,
  probeMediaFirstPts,
  unwrapChunk,
} from "../utils/cvUnwrap";
import {
  decryptAes128Cbc,
  deriveHlsAesIv,
  extractMasterVideoMeta,
  parseMediaPlaylistSegments,
} from "../utils/hlsMedia";
import { Semaphore } from "../utils/semaphore";
import { TtlCache } from "../utils/ttlCache";
import {
  convertDashMpdToHls,
  isDashMpdBody,
  parseDashVariantUrl,
} from "../utils/dashToHls";
import {
  buildRemuxHlsFromMediaUrl,
  encodeRemuxProxyMeta,
  isRemuxVariantUrl,
  parseRemuxSegmentUrl,
  parseRemuxVariantUrl,
  REMUX_VARIANT_QUERY_PARAM,
  type RemuxProxyMeta,
} from "../utils/mediaRemux";
import { cookieStore } from "./cookieStore.service";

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
  frameRate?: number;
  firstPts?: number;
  variantUrls?: string[];
  unplayableVariantUrls?: Set<string>;
}

/**
 * Manages HLS playlist harvesting, caching, liveness checks, and proxy rewriting.
 */
export class PlaylistHarvesterService {
  private variantBodies = new TtlCache<string>(CONFIG.VOD_CACHE_TTL_MS, 250);
  private remuxVariantMeta = new TtlCache<RemuxProxyMeta>(
    CONFIG.VOD_CACHE_TTL_MS,
    250,
  );
  private failedPlaylistCache = new TtlCache<boolean>(60 * 1000);
  private headRejectedHosts = new TtlCache<boolean>(30 * 60 * 1000, 200);

  private static readonly MAX_VARIANTS_PER_VOD = 5;
  private static readonly MAX_VARIANT_CACHE_BYTES = 6 * 1024 * 1024;
  private static readonly MAX_PLAYLIST_FETCH_BYTES = 32 * 1024 * 1024;
  private static readonly HARVEST_BUDGET_MS =
    TIMEOUTS.HARVESTER.HARVEST_BUDGET_MS;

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

  cacheVariantBody(url: string, body: string): void {
    if (body && body.length <= PlaylistHarvesterService.MAX_VARIANT_CACHE_BYTES) {
      this.variantBodies.set(url, body);
    }
  }

  cacheRemuxVariant(url: string, body: string, meta: RemuxProxyMeta): void {
    this.cacheVariantBody(url, body);
    this.remuxVariantMeta.set(url, meta);
  }

  deleteVariantBodies(urls?: string[]): void {
    for (const variantUrl of urls || []) {
      this.variantBodies.delete(variantUrl);
      this.remuxVariantMeta.delete(variantUrl);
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
    video: {
      url: string;
      format: string;
      headers: Record<string, string>;
      body?: string;
    },
    lastCheckedAt: number,
    signal?: AbortSignal,
    revalidateMs: number = CONFIG.STREAM_REVALIDATE_MS,
  ): Promise<boolean> {
    if (video.format !== "m3u8" && video.format !== "mpd") return true;
    if (Date.now() - lastCheckedAt < revalidateMs) return true;

    const isRemuxSource = Boolean(video.body?.includes(REMUX_VARIANT_QUERY_PARAM));
    try {
      const res = await smartFetch(video.url, {
        headers: this.pickForwardableHeaders(video.headers),
        ...(isRemuxSource ? { range: "bytes=0-15" } : {}),
        signal: withTimeoutSignal(TIMEOUTS.HARVESTER.LIVENESS_PING_MS, signal),
      });
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        return false;
      }
      if (isRemuxSource) {
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        res.body?.cancel().catch(() => {});
        // Remuxing requires byte-range (206) binary responses; 200 HTML/JSON error pages mean expired tokens.
        return (
          res.status === 206 &&
          !ct.includes("text/html") &&
          !ct.includes("application/json")
        );
      }
      let headText = "";
      if (res.body) {
        const headBytes = await this.readHeadBytes(res, 8192);
        if (headBytes) {
          headText = new TextDecoder().decode(headBytes);
        }
      } else {
        headText = await res.text();
      }
      return HLS_MARKER_RE.test(headText) || isDashMpdBody(headText);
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
    source?: string,
    ua?: string,
    media?: string,
  ): Promise<string> {
    const dashRep = parseDashVariantUrl(playlistUrl);
    const remuxRep = parseRemuxVariantUrl(playlistUrl);
    const headers: Record<string, string> = {};
    if (referer) headers["referer"] = referer;
    if (origin) headers["origin"] = origin;
    if (ua) headers["user-agent"] = ua;
    if (source) {
      const cookie = cookieStore.get(
        source,
        dashRep?.baseMpdUrl ?? remuxRep?.sourceUrl ?? playlistUrl,
      );
      if (cookie) headers["cookie"] = cookie;
    }

    const isRemuxRep = Boolean(remuxRep) || isRemuxVariantUrl(playlistUrl);
    let remuxMeta = isRemuxRep
      ? this.remuxVariantMeta.get(playlistUrl)
      : undefined;
    let harvested = this.variantBodies.get(playlistUrl);
    if ((!harvested || !remuxMeta) && isRemuxRep && remuxRep) {
      const formatsToTry: Array<"mp4" | "mkv"> = remuxRep.format
        ? [remuxRep.format]
        : ["mp4", "mkv"];
      for (const fmt of formatsToTry) {
        const converted = await buildRemuxHlsFromMediaUrl({
          url: remuxRep.sourceUrl,
          format: fmt,
          headers,
          pageUrl: source || referer,
          signal,
        }).catch(() => null);
        if (converted) {
          const rebuiltMeta: RemuxProxyMeta = {
            u: remuxRep.sourceUrl,
            vc: converted.videoCodec,
            ca: converted.copyAudio,
            ...(referer ? { r: referer } : {}),
            ...(origin ? { o: origin } : {}),
            ...(source ? { s: source } : {}),
            ...(ua ? { ua } : {}),
          };
          const matchedBody =
            converted.mediaPlaylists.get(playlistUrl) ||
            converted.mediaPlaylists.values().next().value;
          if (matchedBody) {
            this.cacheRemuxVariant(playlistUrl, matchedBody, rebuiltMeta);
            remuxMeta = rebuiltMeta;
            harvested = matchedBody;
            break;
          }
        }
      }
      if (!harvested) {
        throw new Error("Requested remux media playlist expired or not found");
      }
    } else if (!harvested && isRemuxRep) {
      throw new Error("Requested remux media playlist expired or not found");
    }
    if (!harvested && dashRep) {
      const mpdText = await this.fetchDashMpdText(
        dashRep.baseMpdUrl,
        headers,
        signal,
      );
      const converted = convertDashMpdToHls(mpdText, dashRep.baseMpdUrl);
      if (converted) {
        for (const [repUrl, repBody] of converted.mediaPlaylists) {
          this.cacheVariantBody(repUrl, repBody);
        }
        harvested = converted.mediaPlaylists.get(playlistUrl);
      }
      if (!harvested) {
        throw new Error("Requested DASH representation not found in MPD");
      }
    }
    const normalized = harvested
      ? harvested
      : await this.fetchPlaylistText(playlistUrl, headers, signal);

    // Converted Clear-DASH media playlists already contain fully-resolved URLs;
    // strip the synthetic variant query so same-host <BaseURL> segments don't inherit
    // `?__strix_dash_rep=...` or wrapper MPD query parameters.
    const rewriteBaseUrl = dashRep
      ? (() => {
          const u = new URL(dashRep.baseMpdUrl);
          u.search = "";
          return u.toString();
        })()
      : playlistUrl;

    const isDisguised = hasDisguisedMediaSegments(normalized);
    const isFmp4 = /#EXT-X-MAP:/i.test(normalized);
    const isNestedMaster = normalized.includes("#EXT-X-STREAM-INF");
    const isSubPlaylist = media === "sub";
    const isAudioPlaylist = media === "audio";
    const mediaParam = isSubPlaylist
      ? "&media=sub"
      : isAudioPlaylist
        ? "&media=audio"
        : "";
    const refererParam = encodeURIComponent(referer || (dashRep ? dashRep.baseMpdUrl : playlistUrl));
    const originParam = origin ? `&origin=${encodeURIComponent(origin)}` : "";
    const sourceParam = source ? `&source=${encodeURIComponent(source)}` : "";
    const uaParam = ua ? `&ua=${encodeURIComponent(ua)}` : "";
    const unwrapParam = isDisguised ? "&unwrap=1" : "";
    return rewriteM3u8Playlist(normalized, rewriteBaseUrl, {
      proxySegmentUrl: (targetUrl) => {
        if (isNestedMaster) {
          return `${requestOrigin}/playlist?url=${encodeURIComponent(targetUrl)}&referer=${refererParam}${originParam}${sourceParam}${uaParam}${mediaParam}`;
        }
        const remuxSeg = parseRemuxSegmentUrl(targetUrl);
        if (remuxSeg) {
          const meta: RemuxProxyMeta = remuxMeta ?? {
            u: remuxSeg.sourceUrl,
            vc: "h264",
            ca: true,
            ...(referer ? { r: referer } : {}),
            ...(origin ? { o: origin } : {}),
            ...(source ? { s: source } : {}),
            ...(ua ? { ua } : {}),
          };
          const token = encodeRemuxProxyMeta(meta);
          return `${requestOrigin}/proxy-remux-seg/${token}/seg-${remuxSeg.index}.ts?i=${remuxSeg.index}&s=${remuxSeg.startSec.toFixed(6)}&e=${remuxSeg.endSec.toFixed(6)}`;
        }
        const isVttTarget =
          isSubPlaylist || /\.(vtt|webvtt)(\?|%|$)/i.test(targetUrl);
        const segUnwrap = isVttTarget ? "" : unwrapParam;
        return proxyChunkUrl(
          requestOrigin,
          targetUrl,
          `url=${encodeURIComponent(targetUrl)}&referer=${refererParam}${originParam}${sourceParam}${uaParam}${segUnwrap}${mediaParam}`,
          { isFmp4, isSub: isSubPlaylist },
        );
      },
    });
  }

  fetchDashMpdText(
    mpdUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    maxAttempts: number = 3,
  ): Promise<string> {
    return this.fetchValidatedText(
      mpdUrl,
      headers,
      isDashMpdBody,
      "Upstream DASH response is not a valid MPD manifest",
      signal,
      maxAttempts,
    );
  }

  private async fetchPlaylistText(
    playlistUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    maxAttempts: number = 3,
  ): Promise<string> {
    const text = await this.fetchValidatedText(
      playlistUrl,
      headers,
      (body) => HLS_MARKER_RE.test(body),
      "Upstream playlist response is not an m3u8 document",
      signal,
      maxAttempts,
    );
    return text.includes("#EXTM3U") ? text : `#EXTM3U\n${text}`;
  }

  private async fetchValidatedText(
    playlistUrl: string,
    headers: Record<string, string>,
    isValidBody: (text: string) => boolean,
    invalidBodyError: string,
    signal?: AbortSignal,
    maxAttempts: number = 3,
  ): Promise<string> {
    if (this.failedPlaylistCache.get(playlistUrl)) {
      throw new Error(`${invalidBodyError} (cached failure)`);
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
        const timeoutSignal = withTimeoutSignal(
          TIMEOUTS.HARVESTER.PLAYLIST_FETCH_MS,
          signal,
        );
        let res: Response;
        if (attempt === 0) {
          res = await smartFetch(playlistUrl, {
            headers: reqHeaders,
            signal: timeoutSignal,
          });
        } else if (attempt === 1) {
          try {
            res = await impitFetch(playlistUrl, reqHeaders, timeoutSignal);
            if (!res.ok && (res.status === 403 || res.status === 502)) {
              res.body?.cancel().catch(() => {});
              res = await curlFetch(playlistUrl, reqHeaders, timeoutSignal);
            }
          } catch (impitErr) {
            if (signal?.aborted || timeoutSignal.aborted) throw impitErr;
            res = await curlFetch(playlistUrl, reqHeaders, timeoutSignal);
          }
        } else {
          res = await curlFetch(playlistUrl, reqHeaders, timeoutSignal);
        }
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
        if (!isValidBody(text)) {
          throw new Error(invalidBodyError);
        }
        return text;
      } catch (e) {
        if (signal?.aborted) {
          throw e;
        }
        if (attempt === maxAttempts - 1) {
          this.failedPlaylistCache.set(playlistUrl, true, 60000);
          throw e;
        }
        lastError = e;
        logger.warn(
          `Playlist fetch attempt ${attempt + 1}/${maxAttempts} failed for ${playlistUrl.slice(0, 120)} (${(e as Error).message}); retrying in ${BACKOFF_MS[attempt] ?? 2500}ms`,
          "PlaylistHarvester",
        );
        await Bun.sleep(BACKOFF_MS[attempt] ?? 2500);
        if (signal?.aborted) {
          throw new DOMException("The operation was aborted", "AbortError");
        }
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
      const combined = withTimeoutSignal(
        TIMEOUTS.HARVESTER.SEGMENT_PROBE_MS,
        signal,
      );
      let segHost = "";
      try {
        segHost = new URL(segUrl).host.toLowerCase();
      } catch {}

      if (segHost && this.headRejectedHosts.get(segHost)) {
        const rangeRes = await smartFetch(segUrl, {
          headers,
          range: "bytes=0-1",
          signal: combined,
        });
        rangeRes.body?.cancel().catch(() => {});
        return rangeRes.status >= 200 && rangeRes.status < 400;
      }

      let res = await fetch(segUrl, {
        method: "HEAD",
        headers,
        signal: combined,
      });
      res.body?.cancel().catch(() => {});
      if (res.status >= 200 && res.status < 400) {
        return true;
      }
      if (res.status === 404 || res.status === 410) {
        return false;
      }
      if (
        res.status === 400 ||
        res.status === 403 ||
        res.status === 405 ||
        res.status === 501 ||
        res.status === 502 ||
        res.status === 503
      ) {
        const headStatus = res.status;
        res = await smartFetch(segUrl, {
          headers,
          range: "bytes=0-1",
          signal: combined,
        });
        res.body?.cancel().catch(() => {});
        const ok = res.status >= 200 && res.status < 400;
        if (
          ok &&
          segHost &&
          (headStatus === 400 ||
            headStatus === 403 ||
            headStatus === 405 ||
            headStatus === 501)
        ) {
          this.headRejectedHosts.set(segHost, true);
        }
        return ok;
      }
      return false;
    } catch {
      return true;
    }
  }

  private async readHeadBytes(
    res: Response,
    maxBytes: number = 32768,
  ): Promise<Uint8Array | null> {
    const reader = res.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { value, done } = await reader.read();
        if (done || !value || value.byteLength === 0) break;
        const remaining = maxBytes - total;
        const slice =
          value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(slice);
        total += slice.byteLength;
      }
    } catch {
      // Ignore partial read error once headers succeeded; inspect buffered bytes
    } finally {
      reader.cancel().catch(() => {});
    }
    if (total === 0) return null;
    if (chunks.length === 1) return chunks[0]!;
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      buf.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return buf;
  }

  private async probeSegmentWithPts(
    segUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ playable: boolean; firstPts?: number }> {
    try {
      const combined = withTimeoutSignal(
        TIMEOUTS.HARVESTER.SEGMENT_PROBE_MS,
        signal,
      );
      const res = await smartFetch(segUrl, {
        headers,
        range: "bytes=0-32767",
        signal: combined,
      });
      if (res.status === 404 || res.status === 410) {
        res.body?.cancel().catch(() => {});
        return { playable: false };
      }
      if (
        res.status === 400 ||
        res.status === 405 ||
        res.status === 416 ||
        res.status === 501
      ) {
        res.body?.cancel().catch(() => {});
        const playable = await this.probeSegmentPlayable(segUrl, headers, signal);
        return { playable };
      }
      if (res.status >= 200 && res.status < 400) {
        const buf = await this.readHeadBytes(res, 32768);
        if (!buf) {
          return { playable: true };
        }
        const unwrapped = unwrapChunk(buf);
        const probed = probeMediaFirstPts(unwrapped);
        return {
          playable: true,
          firstPts: probed.firstPts ?? undefined,
        };
      }
      res.body?.cancel().catch(() => {});
      return { playable: false };
    } catch {
      return { playable: true };
    }
  }

  private async probeEncryptedSegmentWithPts(
    playlistText: string,
    playlistUrl: string,
    segUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ playable: boolean; firstPts?: number }> {
    const seg0 = parseMediaPlaylistSegments(playlistText, playlistUrl)[0];
    if (!seg0?.key || seg0.key.method !== "AES-128" || !seg0.key.uri) {
      const playable = await this.probeSegmentPlayable(segUrl, headers, signal);
      return { playable };
    }

    try {
      const keyRes = await smartFetch(seg0.key.uri, {
        headers,
        signal: withTimeoutSignal(TIMEOUTS.HARVESTER.SEGMENT_PROBE_MS, signal),
      });
      if (!keyRes.ok) {
        keyRes.body?.cancel().catch(() => {});
        const playable = await this.probeSegmentPlayable(seg0.url, headers, signal);
        return { playable };
      }
      const cl = Number(keyRes.headers.get("content-length") || 0);
      if (cl > 64) {
        keyRes.body?.cancel().catch(() => {});
        const playable = await this.probeSegmentPlayable(seg0.url, headers, signal);
        return { playable };
      }
      const keyBytes = new Uint8Array(await keyRes.arrayBuffer());
      if (keyBytes.length !== 16) {
        const playable = await this.probeSegmentPlayable(seg0.url, headers, signal);
        return { playable };
      }

      const segRes = await smartFetch(seg0.url, {
        headers,
        range: "bytes=0-32767",
        signal: withTimeoutSignal(TIMEOUTS.HARVESTER.SEGMENT_PROBE_MS, signal),
      });
      if (segRes.status === 404 || segRes.status === 410) {
        segRes.body?.cancel().catch(() => {});
        return { playable: false };
      }
      if (
        segRes.status === 400 ||
        segRes.status === 405 ||
        segRes.status === 416 ||
        segRes.status === 501
      ) {
        segRes.body?.cancel().catch(() => {});
        const playable = await this.probeSegmentPlayable(seg0.url, headers, signal);
        return { playable };
      }
      if (segRes.status >= 200 && segRes.status < 400) {
        const buf = await this.readHeadBytes(segRes, 32768);
        if (!buf) {
          return { playable: true };
        }
        const iv = deriveHlsAesIv(seg0.sequence, seg0.key.iv);
        const decrypted = decryptAes128Cbc(buf, keyBytes, iv, true);
        if (!decrypted) {
          return { playable: true };
        }
        const unwrapped = unwrapChunk(decrypted);
        const probed = probeMediaFirstPts(unwrapped);
        return {
          playable: true,
          firstPts: probed.firstPts ?? undefined,
        };
      }
      segRes.body?.cancel().catch(() => {});
      return { playable: false };
    } catch {
      return { playable: true };
    }
  }

  async harvestVariantPlaylists(
    payload: HarvestableVideoPayload,
    signal?: AbortSignal,
    options?: { probePts?: boolean },
  ): Promise<number> {
    const headers = this.pickForwardableHeaders(payload.video.headers);
    const visited = new Set<string>();
    const unplayableVariants = new Set<string>();
    const pendingBackground: Array<{ url: string; depth: number }> = [];
    let okCount = 0;
    let videoMediaOkCount = 0;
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
    const budgetSignal = withTimeoutSignal(
      PlaylistHarvesterService.HARVEST_BUDGET_MS,
      signal,
    );
    let ptsProbeClaimed = payload.firstPts !== undefined;

    const harvestOne = async (
      url: string,
      bodyText: string | null,
      depth: number,
      isBackground: boolean = false,
      isAudio: boolean = false,
    ): Promise<void> => {
      if (visited.has(url) || visited.size >= 16) return;
      if (!isBackground && signal?.aborted) return;
      if (!isBackground && budgetSignal.aborted) {
        budgetExceeded = true;
        return;
      }
      visited.add(url);
      if (isBackground && payload.variantUrls && !payload.variantUrls.includes(url)) {
        payload.variantUrls.push(url);
      }

      const activeSignal = isBackground ? undefined : budgetSignal;
      let text = bodyText;
      if (text === null) {
        try {
          text = await this.fetchPlaylistText(url, headers, activeSignal, 2);
        } catch (e) {
          if (signal?.aborted) return;
          if (!isBackground && budgetSignal.aborted) {
            budgetExceeded = true;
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
          const isFmp4Playlist = /#EXT-X-MAP:/i.test(text);
          const isEncryptedPlaylist = /#EXT-X-KEY:[^\r\n]*METHOD=(?!NONE\b)/i.test(text);
          const canClaimPtsProbe =
            Boolean(options?.probePts) &&
            !isAudio &&
            !isBackground &&
            !ptsProbeClaimed &&
            payload.firstPts === undefined;

          let playable: boolean;
          if (canClaimPtsProbe && isFmp4Playlist) {
            ptsProbeClaimed = true;
            payload.firstPts = 0;
            playable = await this.probeSegmentPlayable(
              segUrl,
              headers,
              activeSignal,
            );
            if (!playable) {
              payload.firstPts = undefined;
              ptsProbeClaimed = false;
            }
          } else if (canClaimPtsProbe && !isEncryptedPlaylist) {
            ptsProbeClaimed = true;
            const probe = await this.probeSegmentWithPts(
              segUrl,
              headers,
              activeSignal,
            );
            playable = probe.playable;
            if (!playable) {
              ptsProbeClaimed = false;
            } else if (probe.firstPts !== undefined) {
              payload.firstPts = probe.firstPts;
              if (probe.firstPts > 0) {
                logger.info(
                  `Detected MPEG-TS initial PTS=${probe.firstPts} (${(probe.firstPts / 90000).toFixed(2)}s) for ${url.slice(0, 100)}`,
                  "PlaylistHarvester",
                );
              }
            }
          } else if (canClaimPtsProbe && isEncryptedPlaylist) {
            ptsProbeClaimed = true;
            const probe = await this.probeEncryptedSegmentWithPts(
              text,
              url,
              segUrl,
              headers,
              activeSignal,
            );
            playable = probe.playable;
            if (!playable) {
              ptsProbeClaimed = false;
            } else if (probe.firstPts !== undefined) {
              payload.firstPts = probe.firstPts;
              if (probe.firstPts > 0) {
                logger.info(
                  `Detected AES-128 MPEG-TS initial PTS=${probe.firstPts} (${(probe.firstPts / 90000).toFixed(2)}s) for ${url.slice(0, 100)}`,
                  "PlaylistHarvester",
                );
              }
            }
          } else {
            playable = await this.probeSegmentPlayable(
              segUrl,
              headers,
              activeSignal,
            );
          }
          if (signal?.aborted) return;
          if (!isBackground && budgetSignal.aborted) {
            budgetExceeded = true;
            return;
          }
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
        if (!isAudio) {
          videoMediaOkCount++;
        }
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
        if (!payload.frameRate) {
          const masterMeta = extractMasterVideoMeta(text);
          if (masterMeta.frameRate) {
            payload.frameRate = masterMeta.frameRate;
          }
        }
        const audioChildren: string[] = [];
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
            if (/TYPE=AUDIO/i.test(trimmed)) {
              const uri = trimmed.match(/URI="([^"]+)"/i)?.[1];
              if (uri) {
                try {
                  audioChildren.push(resolveUrlWithBaseParams(uri, url));
                } catch {}
              }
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
        const priorityChildren: Array<{ url: string; isAudio: boolean }> = [
          ...topVariants.map((v) => ({ url: v.url, isAudio: false })),
          ...audioChildren.slice(0, 3).map((u) => ({ url: u, isAudio: true })),
        ];
        const lowerVariants = finalParsed.slice(
          2,
          PlaylistHarvesterService.MAX_VARIANTS_PER_VOD,
        );
        for (const v of lowerVariants) {
          pendingBackground.push({ url: v.url, depth: depth + 1 });
        }

        const prioritySem = new Semaphore(4);
        await Promise.all(
          priorityChildren.map((child) =>
            prioritySem
              .run(
                () =>
                  harvestOne(child.url, null, depth + 1, false, child.isAudio),
                activeSignal,
              )
              .catch(() => {}),
          ),
        );
      }
    };

    if (body.includes("#EXTM3U") || body.includes("#EXT-X-")) {
      await harvestOne(payload.video.url, body, 0);
    } else {
      await harvestOne(payload.video.url, null, 0);
    }

    if (isMaster && videoMediaOkCount === 0) {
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

    if (pendingBackground.length > 0 && !signal?.aborted) {
      const bgSem = new Semaphore(2);
      void Promise.all(
        pendingBackground.map((item) =>
          bgSem
            .run(() => harvestOne(item.url, null, item.depth, true, false))
            .catch(() => {}),
        ),
      );
    }
    logger.info(
      `Harvested ${okCount}/${visited.size} playlist(s) (${Math.round(totalBytes / 1024)}KB${budgetExceeded ? ", budget exceeded — rest fetch live" : ""}) for: ${payload.video.url.slice(0, 100)}`,
      "PlaylistHarvester",
    );
    return okCount;
  }

  /**
   * Probes the initial segment / `#EXT-X-MAP` of converted Clear-DASH video variants
   * so dead/403 DASH servers trigger fallback recovery just like harvested HLS streams.
   */
  async verifyConvertedDashPlayable(
    payload: HarvestableVideoPayload,
    signal?: AbortSignal,
  ): Promise<number> {
    const variantUrls = payload.variantUrls || [];
    const videoVariants = variantUrls.filter((u) => /__strix_dash_rep=video-/i.test(u));
    const candidates = (videoVariants.length > 0 ? videoVariants : variantUrls).slice(0, 2);
    if (candidates.length === 0) return 0;

    const headers = this.pickForwardableHeaders(payload.video.headers);
    const budgetSignal = withTimeoutSignal(
      TIMEOUTS.HARVESTER.DASH_PLAYABLE_BUDGET_MS,
      signal,
    );
    let playableCount = 0;

    for (const variantUrl of candidates) {
      if (signal?.aborted) break;
      const body = this.variantBodies.get(variantUrl);
      if (!body) continue;
      const dashRep = parseDashVariantUrl(variantUrl);
      const cleanBase = dashRep
        ? (() => {
            const u = new URL(dashRep.baseMpdUrl);
            u.search = "";
            return u.toString();
          })()
        : variantUrl;
      const segUrl = extractFirstSegmentUrl(body, cleanBase);
      if (!segUrl) {
        playableCount++;
        continue;
      }
      const ok = await this.probeSegmentPlayable(segUrl, headers, budgetSignal);
      if (signal?.aborted) break;
      if (ok) {
        playableCount++;
      } else {
        logger.warn(
          `Converted DASH variant segment check failed (unplayable upstream): ${segUrl.slice(0, 100)}`,
          "PlaylistHarvester",
        );
        if (!payload.unplayableVariantUrls) {
          payload.unplayableVariantUrls = new Set();
        }
        payload.unplayableVariantUrls.add(variantUrl);
      }
    }

    if (playableCount === 0) {
      this.deleteVariantBodies(payload.variantUrls);
      return 0;
    }
    return variantUrls.length || playableCount;
  }
}

export const playlistHarvesterService = new PlaylistHarvesterService();
