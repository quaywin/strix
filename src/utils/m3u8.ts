import { CONFIG, getSubtitleLanguagePriority } from "../config";
import {
  canonicalizeLanguageCode,
  isRawLanguageCode,
  languageDisplayName,
  type RawSubtitleCandidate,
  type SubtitleTrack,
} from "./subtitles";

/**
 * Calculates the total duration in seconds from an HLS media playlist body by summing #EXTINF tags.
 */
export function extractDurationFromMediaPlaylist(body: string): number {
  if (!body) return 0;
  let total = 0;
  for (const match of body.matchAll(/#EXTINF:([0-9.]+)/g)) {
    const val = parseFloat(match[1] ?? "0");
    if (!isNaN(val) && val > 0) {
      total += val;
    }
  }
  return total;
}

/**
 * Extracts the first playable segment or initialization map URL from an HLS media playlist.
 * Supports fMP4 (#EXT-X-MAP:URI) and standard MPEG-TS/M4S segments (#EXTINF).
 */
export function extractFirstSegmentUrl(
  body: string,
  baseUrl: string,
): string | null {
  if (!body) return null;
  const mapMatch = body.match(/#EXT-X-MAP:URI=["']?([^"'\r\n]+)["']?/i);
  if (mapMatch && mapMatch[1]) {
    try {
      return resolveUrlWithBaseParams(mapMatch[1], baseUrl);
    } catch {}
  }
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (line && !line.startsWith("#")) {
      try {
        return resolveUrlWithBaseParams(line, baseUrl);
      } catch {}
    }
  }
  return null;
}

/**
 * Resolves the total media duration (in seconds) of an HLS stream.
 * Handles:
 * 1. Single-rendition media playlists (contains #EXTINF directly).
 * 2. Master playlists: checks cached variant bodies across all declared variants.
 * 3. Nested master chains: recursively checks inner representation bodies.
 */
export function extractPlaylistDuration(
  body: string,
  baseUrl: string,
  getVariantBody?: (url: string) => string | undefined,
): number {
  if (!body) return 0;

  // Case 1: Body is already a media playlist
  if (body.includes("#EXTINF")) {
    const dur = extractDurationFromMediaPlaylist(body);
    if (dur > 0) return dur;
  }

  // Case 2: Body is a master playlist
  if (!getVariantBody) return 0;

  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    try {
      const childUrl = resolveUrlWithBaseParams(trimmed, baseUrl);
      const childBody = getVariantBody(childUrl);
      if (childBody) {
        if (childBody.includes("#EXTINF")) {
          const dur = extractDurationFromMediaPlaylist(childBody);
          if (dur > 0) return dur;
        } else if (childBody.includes("#EXT-X-STREAM-INF")) {
          // Nested master: recurse one level
          const nestedDur = extractPlaylistDuration(childBody, childUrl, getVariantBody);
          if (nestedDur > 0) return nestedDur;
        }
      }
    } catch {}
  }

  return 0;
}

/**
 * Resolves a URI relative to baseUrl, preserving query parameters
 * (such as session or expiry tokens) from baseUrl if the resolved URI lacks query parameters.
 */
export function resolveUrlWithBaseParams(uri: string, baseUrl: string): string {
  const baseObj = new URL(baseUrl);
  const resolved = new URL(uri, baseUrl);

  // Do not copy a proxy wrapper's `?url=...` onto resolved child paths on the
  // same host (otherwise every segment inherits the upstream master URL).
  const isWrapperProxyBase =
    baseObj.searchParams.has("url") && resolved.pathname !== baseObj.pathname;

  if (!resolved.search && baseObj.search && !isWrapperProxyBase) {
    const isRelative =
      !uri.startsWith("http://") &&
      !uri.startsWith("https://") &&
      !uri.startsWith("//");
    const isSameHost = resolved.host === baseObj.host;
    if (isRelative || isSameHost) {
      resolved.search = baseObj.search;
    }
  }
  return resolved.toString();
}

/**
 * Builds a /proxy-chunk URL whose PATH carries a cosmetic media extension.
 * Upstreams disguise segments as .xml/.js/.txt (and the disguise often IS
 * the real extension now), but strict HLS clients — ffmpeg/libmpv-based
 * players enforce an allowed_extensions list — refuse to load a segment
 * whose URL ends in a non-media extension even when the bytes are valid
 * fMP4/TS. The filename itself is ignored by the /proxy-chunk/:filename
 * handler; only the extension matters. .m4s is missing from older ffmpeg
 * allowlists, so everything non-.ts is normalized to .mp4.
 */
/**
 * Flattens a nested master chain (master → variant master → media playlist,
 * as served by the oneroom/megacloud families) into a single-level master
 * whose variant URIs point directly at the final media playlists. VLC's
 * adaptive demuxer — unlike ffmpeg/lavf and hls.js — does not re-parse a
 * representation that turns out to be another master playlist: it finds no
 * segments and stalls forever ("Waiting sync reference"). Promotes any
 * EXT-X-MEDIA AUDIO renditions declared at the inner level to the top.
 *
 * `getVariantBody` supplies the (harvest-cached) body of a variant URL.
 * Returns a plain master text, or null when the input isn't a nested master
 * (caller keeps its existing behavior).
 */
export function flattenMasterChain(
  body: string,
  baseUrl: string,
  getVariantBody: (url: string) => string | undefined,
): string | null {
  if (!body.includes("#EXT-X-STREAM-INF")) return null;

  const out: string[] = ["#EXTM3U", "#EXT-X-INDEPENDENT-SEGMENTS"];
  const mediaLines = new Set<string>();
  const addMediaLine = (tagLine: string, originUrl: string) => {
    try {
      const uri = tagLine.match(/URI="([^"]+)"/i)?.[1];
      const abs = uri ? resolveUrlWithBaseParams(uri, originUrl) : undefined;
      mediaLines.add(
        abs ? tagLine.replace(/URI="[^"]+"/i, `URI="${abs}"`) : tagLine,
      );
    } catch {
      mediaLines.add(tagLine);
    }
  };
  const entries: string[] = [];
  let pendingInf: string | null = null;
  let flattenedAny = false;

  for (const line of body.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("#EXT-X-MEDIA:") && /TYPE=(?:AUDIO|SUBTITLES)/i.test(t)) {
      addMediaLine(t, baseUrl);
      continue;
    }
    if (t.startsWith("#EXT-X-STREAM-INF:")) {
      pendingInf = t;
      continue;
    }
    if (t.startsWith("#") || !t) continue;

    let resolved: string;
    try {
      resolved = resolveUrlWithBaseParams(t, baseUrl);
    } catch {
      return null;
    }

    const child = getVariantBody(resolved);
    if (child && child.includes("#EXT-X-STREAM-INF")) {
      // Nested variant master: splice its qualities up one level.
      let childInf: string | null = null;
      for (const l2 of child.split(/\r?\n/)) {
        const t2 = l2.trim();
        if (
          t2.startsWith("#EXT-X-MEDIA:") &&
          /TYPE=(?:AUDIO|SUBTITLES)/i.test(t2)
        ) {
          addMediaLine(t2, resolved);
          continue;
        }
        if (t2.startsWith("#EXT-X-STREAM-INF:")) {
          childInf = t2;
          continue;
        }
        if (t2.startsWith("#") || !t2) continue;
        let mediaUrl: string;
        try {
          mediaUrl = resolveUrlWithBaseParams(t2, resolved);
        } catch {
          continue;
        }
        entries.push(`${childInf ?? "#EXT-X-STREAM-INF:BANDWIDTH=2000000"}\n${mediaUrl}`);
        flattenedAny = true;
        childInf = null;
      }
    } else {
      // Variant is already a media playlist — keep the outer pairing.
      if (!pendingInf) return null;
      entries.push(`${pendingInf}\n${resolved}`);
    }
    pendingInf = null;
  }

  if (!flattenedAny || entries.length === 0) return null;
  for (const m of mediaLines) out.push(m);
  for (const e of entries) out.push(e);
  return out.join("\n");
}

/**
 * Builds a /proxy-chunk URL whose PATH carries a cosmetic media extension.
 * Upstreams disguise segments as .xml/.js/.txt (and the disguise often IS
 * the real extension now), but strict HLS clients — ffmpeg/libmpv-based
 * players enforce an allowed_extensions list — refuse to load a segment
 * whose URL ends in a non-media extension even when the bytes are valid
 * fMP4/TS. The filename itself is ignored by the /proxy-chunk/:filename
 * handler; only the extension matters. .m4s is missing from older ffmpeg
 * allowlists, so everything non-.ts is normalized to .mp4.
 */
export function proxyChunkUrl(
  requestOrigin: string,
  targetUrl: string,
  query: string,
  options?: { isFmp4?: boolean; isSub?: boolean },
): string {
  // Key URLs (e.g. encryption.key) are raw key bytes (AES-128 / 16 bytes), not media segments.
  // Bypass cosmetic segment extension and redundant 307 redirect.
  const isKey =
    targetUrl.includes(".key") ||
    targetUrl.includes("/key") ||
    targetUrl.includes("encryption.key");
  if (isKey) {
    return `${requestOrigin}/proxy-chunk?${query}`;
  }

  // Keep WebVTT subtitle segments as .vtt so HLS players and /proxy-chunk serve text/vtt.
  // Encode dots in query as %2E when `isSub` is set so extension-strict demuxers resolve `.vtt`.
  if (options?.isSub || /\.(vtt|webvtt)(\?|%|$)/i.test(targetUrl)) {
    const finalQuery = options?.isSub ? query.replace(/\./g, "%2E") : query;
    return `${requestOrigin}/proxy-chunk/segment.vtt?${finalQuery}`;
  }

  // % also terminates the match: wrapped URLs (megacloud ts-proxy) carry the
  // real extension URL-encoded inside the query (…seg-1.ts%26headers=…), and
  // TS content should keep the .ts name rather than fall back to .mp4.
  // Disguised fMP4 playlists (#EXT-X-MAP) keep .mp4 even when unwrap=1 is active.
  // .m3u8 keeps nested-playlist children semantically named (ffmpeg's hls
  // demuxer re-parses those by content, and the extension is allowlisted).
  // Prefer extension on targetUrl's pathname so disguised `.html?url=...bigtits.m3u8`
  // segments are not misclassified as `.m3u8` nested playlists. Only inspect the
  // query string when pathname itself has no media/disguised extension (e.g. megacloud ts-proxy).
  let targetPathname = targetUrl.split(/[?#]/)[0] || targetUrl;
  try {
    targetPathname = new URL(targetUrl).pathname;
  } catch {}
  const pathMediaMatch = targetPathname.match(/\.(ts|m4s|mp4|m3u8)$/i);
  const hasDisguisedPathExt =
    /\.(image|png|webp|jpg|jpeg|gif|bmp|ico|avif|html|xml|js|txt|css)$/i.test(
      targetPathname,
    );
  const m =
    pathMediaMatch ??
    (!hasDisguisedPathExt
      ? targetUrl.match(/\.(ts|m4s|mp4)(\?|%|$)/i)
      : null);
  const raw = m?.[1]?.toLowerCase();
  const wantsUnwrap = /(?:^|&)unwrap=(?:1|true)(?:&|$)/i.test(query);
  const ext =
    raw === "ts"
      ? "ts"
      : raw === "m3u8"
        ? "m3u8"
        : raw === "mp4" || raw === "m4s" || options?.isFmp4
          ? "mp4"
          : wantsUnwrap
            ? "ts"
            : "mp4";
  return `${requestOrigin}/proxy-chunk/segment.${ext}?${query}`;
}

/**
 * Rewrites relative URIs in an HLS M3U8 playlist to absolute URLs,
 * and optionally wraps them in a proxy URL handler.
 */
export function rewriteM3u8Playlist(
  content: string,
  baseUrl: string,
  options: {
    proxySegmentUrl?: (absoluteUrl: string) => string;
  } = {},
): string {
  const lines = content.split(/\r?\n/);
  const resultLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const trimmed = line.trim();

    if (!trimmed) {
      resultLines.push(line);
      continue;
    }

    // Process tag lines that can contain URIs (e.g. #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-PART)
    if (
      trimmed.startsWith("#EXT-X-KEY:") ||
      trimmed.startsWith("#EXT-X-MAP:") ||
      trimmed.startsWith("#EXT-X-MEDIA:") ||
      trimmed.startsWith("#EXT-X-PART:") ||
      trimmed.startsWith("#EXT-X-PRELOAD-HINT:")
    ) {
      const rewrittenTag = trimmed.replace(
        /URI=["']([^"']+)["']/g,
        (match, uri) => {
          try {
            const absoluteUri = resolveUrlWithBaseParams(uri, baseUrl);
            const finalUri = options.proxySegmentUrl
              ? options.proxySegmentUrl(absoluteUri)
              : absoluteUri;
            return `URI="${finalUri}"`;
          } catch {
            return match;
          }
        },
      );
      resultLines.push(rewrittenTag);
      continue;
    }

    // Pass through all other comments / tags untouched
    if (trimmed.startsWith("#")) {
      resultLines.push(line);
      continue;
    }

    // This is a media segment or variant playlist line
    try {
      const absoluteUrl = resolveUrlWithBaseParams(trimmed, baseUrl);
      const finalUrl = options.proxySegmentUrl
        ? options.proxySegmentUrl(absoluteUrl)
        : absoluteUrl;
      resultLines.push(finalUrl);
    } catch {
      // If parsing fails for any reason, keep original line
      resultLines.push(line);
    }
  }

  return resultLines.join("\n");
}

/**
 * Reads a single NAME/URI/... attribute out of an #EXT-X-MEDIA tag line.
 * Handles both quoted and unquoted values.
 */
function extMediaAttr(tagLine: string, name: string): string {
  const match = tagLine.match(new RegExp(`${name}=("([^"]*)"|([^,]*))`, "i"));
  return (match?.[2] ?? match?.[3] ?? "").trim();
}

/**
 * Extracts all #EXT-X-MEDIA:TYPE=SUBTITLES renditions from an HLS master
 * playlist body, resolving their URIs against the master URL (preserving
 * base query params such as session tokens). Zero network cost — the body
 * was already captured during the scrape.
 */
export function parseHlsSubtitleRenditions(
  masterBody: string,
  masterUrl: string,
): RawSubtitleCandidate[] {
  if (!masterBody || !masterBody.includes("#EXT-X-MEDIA")) return [];

  const candidates: RawSubtitleCandidate[] = [];
  for (const line of masterBody.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("#EXT-X-MEDIA:")) continue;
    if (!/TYPE=SUBTITLES/i.test(trimmed)) continue;

    const uri = extMediaAttr(trimmed, "URI");
    if (!uri) continue;

    let absolute = uri;
    try {
      absolute = resolveUrlWithBaseParams(uri, masterUrl);
    } catch {}

    candidates.push({
      url: absolute,
      label: extMediaAttr(trimmed, "NAME") || undefined,
      language: extMediaAttr(trimmed, "LANGUAGE") || undefined,
      format: "m3u8",
      isRendition: true,
      isDefault: /^YES$/i.test(extMediaAttr(trimmed, "DEFAULT")),
    });
  }
  return candidates;
}

/**
 * Checks whether a video rendition's resolution exceeds the maximum allowed resolution.
 */
export function isOverMaxResolution(
  width: number,
  height: number,
  maxWidth: number = CONFIG.MAX_RESOLUTION_WIDTH,
  maxHeight: number = CONFIG.MAX_RESOLUTION_HEIGHT,
): boolean {
  if (maxWidth <= 0 && maxHeight <= 0) return false;
  if (maxWidth > 0 && width > 0 && width > maxWidth) return true;
  if (maxHeight > 0 && height > 0 && height > maxHeight) return true;
  return false;
}

function claimUniqueSubName(rawLabel: string, used: Set<string>): string {
  const cleaned = rawLabel.replace(/["\r\n]+/g, "").trim() || "Subtitle";
  if (!used.has(cleaned.toLowerCase())) {
    used.add(cleaned.toLowerCase());
    return cleaned;
  }
  let n = 2;
  while (used.has(`${cleaned} (${n})`.toLowerCase())) {
    n++;
  }
  const unique = `${cleaned} (${n})`;
  used.add(unique.toLowerCase());
  return unique;
}

/**
 * Builds or augments an RFC 8216 HLS Master Playlist combining a video stream with subtitle tracks.
 */
export function buildMasterPlaylistWithSubtitles(
  videoUrl: string,
  subtitles: SubtitleTrack[],
  options: {
    videoBody?: string;
    proxySegmentUrl?: (url: string) => string;
    proxyAudioUrl?: (url: string) => string;
    proxySubtitleUrl?: (url: string) => string;
    proxySubtitlePlaylistUrl?: (url: string) => string;
    excludedVariantUrls?: Set<string>;
    excludedSubtitleUrls?: Set<string>;
    directSubtitleUrls?: Set<string>;
    preferredLanguages?: readonly string[];
    maxResolutionWidth?: number;
    maxResolutionHeight?: number;
  } = {},
): string {
  const isExistingMaster = Boolean(
    options.videoBody && options.videoBody.includes("#EXT-X-STREAM-INF:"),
  );

  const preferredOrder = options.preferredLanguages ?? getSubtitleLanguagePriority();
  const langRank = (code?: string): number => {
    const canon = canonicalizeLanguageCode(code || "");
    if (!canon) return preferredOrder.length;
    const idx = preferredOrder.indexOf(canon);
    return idx >= 0 ? idx : preferredOrder.length;
  };

  const setExtMediaDefault = (tag: string, isDefault: boolean): string => {
    const val = isDefault ? "DEFAULT=YES" : "DEFAULT=NO";
    if (/\bDEFAULT=(?:YES|NO)\b/i.test(tag)) {
      return tag.replace(/\bDEFAULT=(?:YES|NO)\b/i, val);
    }
    return tag.replace(/^(#EXT-X-MEDIA:)/i, `$1${val},`);
  };

  const isExcludedSubtitle = (tagLine: string): boolean => {
    if (!options.excludedSubtitleUrls || options.excludedSubtitleUrls.size === 0) {
      return false;
    }
    const rawUri = extMediaAttr(tagLine, "URI");
    if (!rawUri) return false;
    if (options.excludedSubtitleUrls.has(rawUri)) return true;
    try {
      const resolved = resolveUrlWithBaseParams(rawUri, videoUrl);
      if (options.excludedSubtitleUrls.has(resolved)) return true;
    } catch {}
    return false;
  };

  // Collect existing non-excluded subtitle languages, names, and GROUP-ID from upstream master
  const upstreamSubLangs = new Set<string>();
  const upstreamSubNames = new Set<string>();
  let firstUpstreamSubGroupId = "";
  let hasUpstreamSubtitles = false;
  let droppedAnyUpstreamSubtitle = false;
  let upstreamDefaultLang = "";
  let bestUpstreamLang = "";
  let bestUpstreamRank = preferredOrder.length;
  if (isExistingMaster && options.videoBody) {
    for (const line of options.videoBody.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("#EXT-X-MEDIA:") && /TYPE=SUBTITLES/i.test(trimmed)) {
        if (isExcludedSubtitle(trimmed)) {
          droppedAnyUpstreamSubtitle = true;
          continue;
        }
        hasUpstreamSubtitles = true;
        const rawLang = extMediaAttr(trimmed, "LANGUAGE");
        const lang = canonicalizeLanguageCode(rawLang);
        if (lang) {
          upstreamSubLangs.add(lang);
          const rank = langRank(lang);
          if (rank < bestUpstreamRank) {
            bestUpstreamRank = rank;
            bestUpstreamLang = lang;
          }
          if (!upstreamDefaultLang && /\bDEFAULT=YES\b/i.test(trimmed)) {
            upstreamDefaultLang = lang;
          }
        }
        if (!firstUpstreamSubGroupId) {
          const gid = extMediaAttr(trimmed, "GROUP-ID").trim();
          if (gid) firstUpstreamSubGroupId = gid;
        }
        const origName = extMediaAttr(trimmed, "NAME").trim();
        const humanizedName =
          !origName || isRawLanguageCode(origName)
            ? languageDisplayName(origName || rawLang) || origName
            : origName;
        if (humanizedName) upstreamSubNames.add(humanizedName.toLowerCase());
      }
    }
  }

  // Filter out injected subtitles whose languages are already provided by upstream master
  const effectiveSubs =
    isExistingMaster && upstreamSubLangs.size > 0
      ? subtitles.filter((t) => {
          const code = canonicalizeLanguageCode(t.language);
          return !code || !upstreamSubLangs.has(code);
        })
      : subtitles;

  // If the default track isn't in effectiveSubs (e.g. upstream already carries it, or
  // upstream marked English DEFAULT=YES despite also having a higher-priority track),
  // promote that preferred upstream subtitle language to DEFAULT=YES.
  const callerDefaultTrack = subtitles.find((t) => t.default);
  const effectiveHasDefault = effectiveSubs.some((t) => t.default);
  let targetUpstreamDefaultLang = "";
  if (!effectiveHasDefault && hasUpstreamSubtitles) {
    const callerDefaultCanon = canonicalizeLanguageCode(callerDefaultTrack?.language || "");
    if (callerDefaultCanon && upstreamSubLangs.has(callerDefaultCanon)) {
      targetUpstreamDefaultLang = callerDefaultCanon;
    } else if (
      bestUpstreamLang &&
      (!upstreamDefaultLang || bestUpstreamRank < langRank(upstreamDefaultLang))
    ) {
      targetUpstreamDefaultLang = bestUpstreamLang;
    }
  }
  let assignedUpstreamDefault = false;

  const usedSubNames = new Set<string>(upstreamSubNames);
  const hasSubtitles = effectiveSubs && effectiveSubs.length > 0;
  const hasAnySubtitles = hasSubtitles || hasUpstreamSubtitles;
  const orderedEffectiveSubs = hasSubtitles
    ? [...effectiveSubs].sort((a, b) => (a.default === b.default ? 0 : a.default ? -1 : 1))
    : [];
  const subMediaLines = hasSubtitles
    ? orderedEffectiveSubs
        .map((t) => {
          const uniqueName = claimUniqueSubName(t.label || t.language, usedSubNames);
          const subUri =
            t.proxyUrl.includes("/subs.m3u8") || t.proxyUrl.includes("playlist=1")
              ? t.proxyUrl
              : `${t.proxyUrl}${t.proxyUrl.includes("?") ? "&" : "?"}playlist=1`;
          return `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${uniqueName}",DEFAULT=${t.default ? "YES" : "NO"},AUTOSELECT=YES,FORCED=NO,LANGUAGE="${t.language}",CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog",URI="${subUri}"`;
        })
        .join("\n")
    : "";

  if (isExistingMaster && options.videoBody) {
    const lines = options.videoBody.split(/\r?\n/);
    const resultLines: string[] = [];
    let insertedSubs = false;
    const seenUpstreamNames = new Set<string>();

    interface VariantEntry {
      inf: string;
      url: string;
      score: number;
      width: number;
      height: number;
    }
    const variants: VariantEntry[] = [];
    let pendingInf: string | null = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === undefined) continue;
      const trimmed = line.trim();

      if (!trimmed) {
        resultLines.push(line);
        continue;
      }

      // Header block: #EXTM3U, #EXT-X-VERSION, #EXT-X-INDEPENDENT-SEGMENTS.
      // RFC 8216 requires EXT-X-INDEPENDENT-SEGMENTS to precede every Master
      // Playlist Tag (EXT-X-MEDIA included), so subtitle lines must wait
      // until the whole header has passed.
      if (trimmed === "#EXTM3U" && !/^#EXT-X-VERSION/m.test(options.videoBody)) {
        resultLines.push(line);
        // fMP4/CODECS renditions need ≥6; 7 is safe for everything we emit.
        resultLines.push("#EXT-X-VERSION:7");
        continue;
      }
      if (trimmed.startsWith("#EXT-X-VERSION:") && hasAnySubtitles) {
        const ver = parseInt(trimmed.slice("#EXT-X-VERSION:".length), 10);
        resultLines.push(!Number.isFinite(ver) || ver < 6 ? "#EXT-X-VERSION:6" : line);
        continue;
      }
      const isHeaderTag =
        trimmed.startsWith("#EXTM3U") ||
        trimmed.startsWith("#EXT-X-VERSION") ||
        trimmed.startsWith("#EXT-X-INDEPENDENT-SEGMENTS");

      // Insert subtitle media lines after header/version tags
      if (
        !insertedSubs &&
        hasSubtitles &&
        !isHeaderTag
      ) {
        resultLines.push(subMediaLines);
        insertedSubs = true;
      }

      // Augment variant lines with SUBTITLES="subs" and queue for quality sorting
      if (trimmed.startsWith("#EXT-X-STREAM-INF:")) {
        let streamInf = trimmed;
        if (hasSubtitles) {
          if (/SUBTITLES=["'][^"']*["']/i.test(streamInf)) {
            streamInf = streamInf.replace(
              /SUBTITLES=["'][^"']*["']/i,
              'SUBTITLES="subs"',
            );
          } else {
            streamInf = `${streamInf},SUBTITLES="subs"`;
          }
          if (!/CLOSED-CAPTIONS=/i.test(streamInf)) {
            streamInf = `${streamInf},CLOSED-CAPTIONS=NONE`;
          }
        } else if (hasAnySubtitles) {
          if (firstUpstreamSubGroupId && !/SUBTITLES=/i.test(streamInf)) {
            streamInf = `${streamInf},SUBTITLES="${firstUpstreamSubGroupId}"`;
          }
          if (!/CLOSED-CAPTIONS=/i.test(streamInf)) {
            streamInf = `${streamInf},CLOSED-CAPTIONS=NONE`;
          }
        } else if (droppedAnyUpstreamSubtitle) {
          streamInf = streamInf
            .replace(/,?\s*SUBTITLES=["'][^"']*["']/i, "")
            .replace(/^#EXT-X-STREAM-INF:,/, "#EXT-X-STREAM-INF:");
        }
        pendingInf = streamInf;
        continue;
      }

      // I-frame preview playlists: same treatment as variants so players
      // that support scrub previews fetch them through strix too.
      if (trimmed.startsWith("#EXT-X-I-FRAME-STREAM-INF:")) {
        const uri = trimmed.match(/URI="([^"]+)"/i)?.[1];
        if (uri && options.proxySegmentUrl) {
          try {
            const absoluteUrl = resolveUrlWithBaseParams(uri, videoUrl);
            resultLines.push(
              trimmed.replace(/URI="([^"]+)"/i, `URI="${options.proxySegmentUrl(absoluteUrl)}"`),
            );
            continue;
          } catch {}
        }
        resultLines.push(line);
        continue;
      }

      // Handle variant URI lines
      if (!trimmed.startsWith("#")) {
        try {
          const absoluteUrl = resolveUrlWithBaseParams(trimmed, videoUrl);
          if (
            options.excludedVariantUrls &&
            (options.excludedVariantUrls.has(absoluteUrl) ||
              options.excludedVariantUrls.has(trimmed))
          ) {
            // Drop unplayable variant
            pendingInf = null;
            continue;
          }
          const finalUrl = options.proxySegmentUrl
            ? options.proxySegmentUrl(absoluteUrl)
            : absoluteUrl;
          if (pendingInf) {
            const bwMatch = pendingInf.match(/BANDWIDTH=(\d+)/i);
            const resMatch = pendingInf.match(/RESOLUTION=(\d+)x(\d+)/i);
            const width = resMatch?.[1] ? parseInt(resMatch[1], 10) : 0;
            const height = resMatch?.[2] ? parseInt(resMatch[2], 10) : 0;
            const bandwidth = bwMatch?.[1] ? parseInt(bwMatch[1], 10) : 0;
            const score = width > 0 ? width * 10000000 + bandwidth : bandwidth;
            variants.push({ inf: pendingInf, url: finalUrl, score, width, height });
            pendingInf = null;
          } else {
            resultLines.push(finalUrl);
          }
        } catch {
          if (pendingInf) {
            variants.push({ inf: pendingInf, url: trimmed, score: 0, width: 0, height: 0 });
            pendingInf = null;
          } else {
            resultLines.push(line);
          }
        }
        continue;
      }

      // Upstream subtitle rendition playlists route through strix as well.
      // When external subtitles are injected into GROUP-ID="subs", align upstream subtitle
      // GROUP-ID to "subs" as well so both upstream and injected subtitles remain in the
      // same active rendition group referenced by EXT-X-STREAM-INF.
      if (trimmed.startsWith("#EXT-X-MEDIA:") && /TYPE=SUBTITLES/i.test(trimmed)) {
        if (isExcludedSubtitle(trimmed)) {
          continue;
        }
        let tag = trimmed;
        const rawLang = extMediaAttr(tag, "LANGUAGE");
        const canonLang = canonicalizeLanguageCode(rawLang);
        if (hasSubtitles) {
          tag = tag.replace(/GROUP-ID=["'][^"']*["']/i, 'GROUP-ID="subs"');
          if (effectiveHasDefault) {
            tag = tag.replace(/DEFAULT=YES/i, "DEFAULT=NO");
          }
        }
        if (targetUpstreamDefaultLang) {
          if (!assignedUpstreamDefault && canonLang === targetUpstreamDefaultLang) {
            tag = setExtMediaDefault(tag, true);
            assignedUpstreamDefault = true;
          } else if (/\bDEFAULT=YES\b/i.test(tag)) {
            tag = setExtMediaDefault(tag, false);
          }
        }
        const origName = extMediaAttr(tag, "NAME").trim();
        let displayName = origName;
        if (!displayName || isRawLanguageCode(displayName)) {
          const humanized = languageDisplayName(displayName || rawLang);
          if (humanized) {
            displayName = humanized;
            if (/NAME=(?:"[^"]*"|[^,]*)/i.test(tag)) {
              tag = tag.replace(/NAME=(?:"[^"]*"|[^,]*)/i, `NAME="${humanized}"`);
            } else {
              tag = `${tag},NAME="${humanized}"`;
            }
          }
        }
        if (displayName) {
          if (seenUpstreamNames.has(displayName.toLowerCase())) {
            const deduped = claimUniqueSubName(displayName, usedSubNames);
            seenUpstreamNames.add(deduped.toLowerCase());
            tag = tag.replace(/NAME=(?:"[^"]*"|[^,]*)/i, `NAME="${deduped}"`);
          } else {
            seenUpstreamNames.add(displayName.toLowerCase());
          }
        }
        const uri = extMediaAttr(tag, "URI");
        if (
          uri &&
          (options.proxySegmentUrl ||
            options.proxySubtitleUrl ||
            options.proxySubtitlePlaylistUrl)
        ) {
          try {
            const absoluteUri = resolveUrlWithBaseParams(uri, videoUrl);
            const isDirectSubFile =
              (/\.(vtt|webvtt|srt)(\?|$)/i.test(absoluteUri) &&
                !/\.m3u8(\?|$)/i.test(absoluteUri)) ||
              Boolean(
                options.directSubtitleUrls?.has(absoluteUri) ||
                  options.directSubtitleUrls?.has(uri),
              );
            const wrappedUri =
              isDirectSubFile && options.proxySubtitleUrl
                ? options.proxySubtitleUrl(absoluteUri)
                : options.proxySubtitlePlaylistUrl
                  ? options.proxySubtitlePlaylistUrl(absoluteUri)
                  : options.proxySegmentUrl
                    ? options.proxySegmentUrl(absoluteUri)
                    : absoluteUri;
            resultLines.push(tag.replace(/URI=["'][^"']+["']/i, `URI="${wrappedUri}"`));
            continue;
          } catch {}
        }
        resultLines.push(tag);
        continue;
      }

      // Upstream audio rendition playlists route through strix
      const audioProxy = options.proxyAudioUrl ?? options.proxySegmentUrl;
      if (trimmed.startsWith("#EXT-X-MEDIA:") && /TYPE=AUDIO/i.test(trimmed)) {
        const uri = extMediaAttr(trimmed, "URI");
        if (uri && audioProxy) {
          try {
            const wrappedUri = audioProxy(
              resolveUrlWithBaseParams(uri, videoUrl),
            );
            resultLines.push(trimmed.replace(/URI="([^"]+)"/i, `URI="${wrappedUri}"`));
            continue;
          } catch {}
        }
      }

      resultLines.push(line);
    }

    if (!insertedSubs && hasSubtitles) {
      resultLines.push(subMediaLines);
    }

    // Filter out variants exceeding max resolution (default 1920x1080 = 1080p)
    const maxResWidth =
      options.maxResolutionWidth ?? CONFIG.MAX_RESOLUTION_WIDTH;
    const maxResHeight =
      options.maxResolutionHeight ??
      (options.maxResolutionWidth !== undefined
        ? options.maxResolutionWidth > 0
          ? Math.round((options.maxResolutionWidth * 9) / 16)
          : 0
        : CONFIG.MAX_RESOLUTION_HEIGHT);

    const eligibleVariants = variants.filter(
      (v) => !isOverMaxResolution(v.width, v.height, maxResWidth, maxResHeight),
    );
    const finalVariants =
      eligibleVariants.length > 0 ? eligibleVariants : variants;

    // Sort variants from highest quality to lowest so HLS players default to 1080p
    finalVariants.sort((a, b) => b.score - a.score);
    for (const v of finalVariants) {
      resultLines.push(v.inf);
      resultLines.push(v.url);
    }

    return resultLines.join("\n");
  }

  // Fallback / Media Playlist / Direct Video: synthesize a clean Master Playlist
  const finalVideoUrl = options.proxySegmentUrl
    ? options.proxySegmentUrl(videoUrl)
    : videoUrl;

  const streamInfLine = hasSubtitles
    ? '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,SUBTITLES="subs",CLOSED-CAPTIONS=NONE'
    : "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080";

  const playlistParts = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-INDEPENDENT-SEGMENTS",
  ];

  if (hasSubtitles) {
    playlistParts.push(subMediaLines);
  }

  playlistParts.push(streamInfLine);
  playlistParts.push(finalVideoUrl);

  return playlistParts.join("\n");
}

