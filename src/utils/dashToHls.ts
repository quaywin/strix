import { canonicalizeLanguageCode, languageDisplayName } from "./subtitles";

export const DASH_REP_QUERY_PARAM = "__strix_dash_rep";

/**
 * Resolves a child URL against a DASH base URL using RFC 3986 semantics.
 * Unlike HLS wrapper resolution, never copies query parameters from `manifest.mpd?...`
 * onto absolute `<BaseURL>` mirrors on the same host (only propagates base query
 * strings to relative children when the base itself is not a `.mpd?url=` wrapper).
 */
function resolveDashUrl(uri: string, baseUrl: string): string {
  const baseObj = new URL(baseUrl);
  const resolved = new URL(uri, baseUrl);
  const isRelative =
    !uri.startsWith("http://") &&
    !uri.startsWith("https://") &&
    !uri.startsWith("//");
  const isWrapperBase = baseObj.searchParams.has("url");
  if (isRelative && !resolved.search && baseObj.search && !isWrapperBase) {
    resolved.search = baseObj.search;
  }
  return resolved.toString();
}

export interface DashToHlsResult {
  masterPlaylist: string;
  mediaPlaylists: Map<string, string>;
  durationSec: number;
  frameRate?: number;
  maxWidth: number;
  maxHeight: number;
}

export interface DashProxyMeta {
  /** Absolute upstream base URL (directory or full file URL). */
  b: string;
  r?: string;
  o?: string;
  s?: string;
  u?: string;
}

interface XmlNode {
  tag: string;
  localTag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

interface SegmentTimelineEntry {
  t?: number;
  d: number;
  r: number;
}

interface ParsedSegmentTemplate {
  timescale: number;
  duration?: number;
  startNumber: number;
  initialization?: string;
  hasByteRangeInit: boolean;
  media?: string;
  timeline?: SegmentTimelineEntry[];
}

interface ParsedRepresentation {
  key: string;
  id: string;
  kind: "video" | "audio";
  bandwidth: number;
  width?: number;
  height?: number;
  frameRate?: string;
  codecs?: string;
  lang?: string;
  label?: string;
  isMainRole: boolean;
  channels?: string;
  baseUrl: string;
  segmentTemplate: ParsedSegmentTemplate;
}

const MAX_TIMELINE_SEGMENTS = 25_000;

export function isDashMpdBody(body?: string): boolean {
  if (!body) return false;
  const trimmed = body.replace(/^\uFEFF/, "").trimStart().slice(0, 2048);
  return /<MPD[\s>]/i.test(trimmed);
}

export function encodeDashProxyMeta(meta: DashProxyMeta): string {
  const clean: DashProxyMeta = { b: meta.b };
  if (meta.r) clean.r = meta.r;
  if (meta.o) clean.o = meta.o;
  if (meta.s) clean.s = meta.s;
  if (meta.u) clean.u = meta.u;
  return Buffer.from(JSON.stringify(clean), "utf8").toString("base64url");
}

export function decodeDashProxyMeta(token: string): DashProxyMeta | null {
  if (!token || token.length > 8192) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(token, "base64url").toString("utf8"),
    ) as Partial<DashProxyMeta>;
    if (!parsed || typeof parsed.b !== "string" || !parsed.b) return null;
    return {
      b: parsed.b,
      ...(typeof parsed.r === "string" && parsed.r ? { r: parsed.r } : {}),
      ...(typeof parsed.o === "string" && parsed.o ? { o: parsed.o } : {}),
      ...(typeof parsed.s === "string" && parsed.s ? { s: parsed.s } : {}),
      ...(typeof parsed.u === "string" && parsed.u ? { u: parsed.u } : {}),
    };
  } catch {
    return null;
  }
}

export function buildDashVariantUrl(mpdUrl: string, repKey: string): string {
  const hashIdx = mpdUrl.indexOf("#");
  const withoutHash = hashIdx >= 0 ? mpdUrl.slice(0, hashIdx) : mpdUrl;
  const cleaned = withoutHash
    .replace(new RegExp(`([?&])${DASH_REP_QUERY_PARAM}=[^&]*`, "g"), "$1")
    .replace(/[?&]$/, "")
    .replace(/\?&/, "?");
  const sep = cleaned.includes("?") ? "&" : "?";
  return `${cleaned}${sep}${DASH_REP_QUERY_PARAM}=${encodeURIComponent(repKey)}`;
}

export function parseDashVariantUrl(
  url: string,
): { baseMpdUrl: string; repKey: string } | null {
  try {
    const hashIdx = url.indexOf("#");
    const withoutHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
    const qIdx = withoutHash.indexOf("?");
    if (qIdx < 0) return null;
    const query = withoutHash.slice(qIdx + 1);
    const re = new RegExp(`(?:^|&)${DASH_REP_QUERY_PARAM}=([^&]*)`);
    const m = query.match(re);
    if (!m || !m[1]) return null;
    const repKey = decodeURIComponent(m[1]);
    if (!repKey) return null;

    const remainingParts = query
      .split("&")
      .filter((part) => !part.startsWith(`${DASH_REP_QUERY_PARAM}=`));
    const baseMpdUrl =
      remainingParts.length > 0
        ? `${withoutHash.slice(0, qIdx)}?${remainingParts.join("&")}`
        : withoutHash.slice(0, qIdx);
    return { baseMpdUrl, repKey };
  } catch {
    return null;
  }
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (match, entity: string) => {
      const lower = entity.toLowerCase();
      if (lower === "amp") return "&";
      if (lower === "lt") return "<";
      if (lower === "gt") return ">";
      if (lower === "quot") return '"';
      if (lower === "apos") return "'";
      if (lower.startsWith("#x")) {
        const cp = parseInt(lower.slice(2), 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      if (lower.startsWith("#")) {
        const cp = parseInt(lower.slice(1), 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      return match;
    },
  );
}

function escapeXmlText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseXmlAttrs(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrSource)) !== null) {
    const name = m[1]!;
    const val = decodeXmlEntities(m[2] ?? m[3] ?? "");
    attrs[name] = val;
    const colon = name.indexOf(":");
    if (colon >= 0) {
      const local = name.slice(colon + 1);
      if (attrs[local] === undefined) attrs[local] = val;
    }
  }
  return attrs;
}

/**
 * Minimal recursive/stack XML element tree builder sufficient for DASH MPD documents.
 */
function parseXmlDocument(xml: string): XmlNode | null {
  const cleaned = xml
    .replace(/^\uFEFF/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "");

  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  const tokenRe =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;

  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    if (m.index > lastIndex && stack.length > 0) {
      const rawText = cleaned.slice(lastIndex, m.index).trim();
      if (rawText) {
        stack[stack.length - 1]!.text += decodeXmlEntities(rawText);
      }
    }
    lastIndex = tokenRe.lastIndex;

    if (m[1] !== undefined) {
      if (stack.length > 0) stack[stack.length - 1]!.text += m[1];
      continue;
    }

    if (m[2] !== undefined) {
      const closingName = m[2];
      while (stack.length > 0) {
        const popped = stack.pop()!;
        if (
          popped.tag === closingName ||
          popped.localTag === closingName
        ) {
          break;
        }
      }
      continue;
    }

    const tag = m[3]!;
    const colonIdx = tag.indexOf(":");
    const localTag = colonIdx >= 0 ? tag.slice(colonIdx + 1) : tag;
    const node: XmlNode = {
      tag,
      localTag,
      attrs: m[4] ? parseXmlAttrs(m[4]) : {},
      children: [],
      text: "",
    };

    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node);
    } else if (!root) {
      root = node;
    }

    const selfClosing = m[5] === "/";
    if (!selfClosing) {
      stack.push(node);
    }
  }

  return root;
}

function childNodes(node: XmlNode, localTag: string): XmlNode[] {
  const lower = localTag.toLowerCase();
  return node.children.filter((c) => c.localTag.toLowerCase() === lower);
}

function firstChild(node: XmlNode, localTag: string): XmlNode | undefined {
  const lower = localTag.toLowerCase();
  return node.children.find((c) => c.localTag.toLowerCase() === lower);
}

function hasDescendant(node: XmlNode, localTag: string): boolean {
  const lower = localTag.toLowerCase();
  for (const child of node.children) {
    if (child.localTag.toLowerCase() === lower || hasDescendant(child, lower)) {
      return true;
    }
  }
  return false;
}

export function parseIsoDurationSec(iso?: string): number {
  if (!iso) return 0;
  const m = iso
    .trim()
    .match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([0-9.]+)S)?)?$/i);
  if (!m) return 0;
  const days = Number(m[1] || 0);
  const hours = Number(m[2] || 0);
  const mins = Number(m[3] || 0);
  const secs = Number(m[4] || 0);
  const total = days * 86400 + hours * 3600 + mins * 60 + secs;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function parseFrameRateNumber(raw?: string): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const frac = trimmed.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    if (den > 0 && Number.isFinite(num / den)) {
      return Number((num / den).toFixed(3));
    }
    return undefined;
  }
  const n = Number(trimmed);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(3)) : undefined;
}

function resolveChildBaseUrl(node: XmlNode, parentBaseUrl: string): string {
  const baseNodes = childNodes(node, "BaseURL");
  if (baseNodes.length === 0) return parentBaseUrl;
  const candidate =
    baseNodes.find((b) => /^https?:\/\//i.test(b.text.trim()))?.text.trim() ??
    baseNodes[0]!.text.trim();
  if (!candidate) return parentBaseUrl;
  try {
    return resolveDashUrl(candidate, parentBaseUrl);
  } catch {
    return parentBaseUrl;
  }
}

function mergeSegmentTemplate(
  node: XmlNode,
  inherited?: Partial<ParsedSegmentTemplate>,
): Partial<ParsedSegmentTemplate> | undefined {
  const stNode = firstChild(node, "SegmentTemplate");
  if (!stNode) return inherited;

  const initNode = firstChild(stNode, "Initialization");
  const timelineNode = firstChild(stNode, "SegmentTimeline");
  const timeline: SegmentTimelineEntry[] | undefined = timelineNode
    ? childNodes(timelineNode, "S")
        .map((s) => {
          const parsedR = s.attrs.r !== undefined ? Number(s.attrs.r) : 0;
          return {
            ...(s.attrs.t !== undefined ? { t: Number(s.attrs.t) } : {}),
            d: Number(s.attrs.d),
            r: Number.isFinite(parsedR) ? parsedR : 0,
          };
        })
        .filter((s) => Number.isFinite(s.d) && s.d > 0)
    : inherited?.timeline;

  const timescaleRaw = stNode.attrs.timescale
    ? Number(stNode.attrs.timescale)
    : undefined;
  const durationRaw = stNode.attrs.duration
    ? Number(stNode.attrs.duration)
    : undefined;
  const startRaw = stNode.attrs.startNumber
    ? Number(stNode.attrs.startNumber)
    : undefined;

  return {
    timescale:
      timescaleRaw && Number.isFinite(timescaleRaw) && timescaleRaw > 0
        ? timescaleRaw
        : inherited?.timescale ?? 1,
    duration:
      durationRaw && Number.isFinite(durationRaw) && durationRaw > 0
        ? durationRaw
        : inherited?.duration,
    startNumber:
      startRaw !== undefined && Number.isFinite(startRaw) && startRaw >= 0
        ? startRaw
        : inherited?.startNumber ?? 1,
    initialization:
      stNode.attrs.initialization ??
      initNode?.attrs.sourceURL ??
      inherited?.initialization,
    hasByteRangeInit:
      Boolean(initNode?.attrs.range) || Boolean(inherited?.hasByteRangeInit),
    media: stNode.attrs.media ?? inherited?.media,
    timeline,
  };
}

function finalizeSegmentTemplate(
  tpl?: Partial<ParsedSegmentTemplate>,
): ParsedSegmentTemplate | null {
  if (!tpl || !tpl.media || tpl.hasByteRangeInit) return null;
  const hasTimeline = Boolean(tpl.timeline && tpl.timeline.length > 0);
  const hasFixedDur = Boolean(tpl.duration && tpl.duration > 0);
  if (!hasTimeline && !hasFixedDur) return null;
  return {
    timescale: tpl.timescale ?? 1,
    duration: tpl.duration,
    startNumber: tpl.startNumber ?? 1,
    initialization: tpl.initialization,
    hasByteRangeInit: false,
    media: tpl.media,
    timeline: tpl.timeline,
  };
}

function formatPaddedInt(value: number, widthStr?: string): string {
  const intStr = String(Math.round(value));
  if (!widthStr) return intStr;
  const width = parseInt(widthStr, 10);
  return Number.isFinite(width) && width > intStr.length
    ? intStr.padStart(width, "0")
    : intStr;
}

function substituteDashTemplate(
  template: string,
  vars: { id: string; bandwidth: number; number?: number; time?: number },
): string {
  return template.replace(
    /\$(\$|RepresentationID|Bandwidth(?:%0(\d+)d)?|Number(?:%0(\d+)d)?|Time(?:%0(\d+)d)?)\$/g,
    (match, token: string, bwWidth?: string, numWidth?: string, timeWidth?: string) => {
      if (token === "$") return "$";
      if (token === "RepresentationID") return vars.id;
      if (token.startsWith("Bandwidth")) {
        return formatPaddedInt(vars.bandwidth, bwWidth);
      }
      if (token.startsWith("Number")) {
        return vars.number !== undefined
          ? formatPaddedInt(vars.number, numWidth)
          : match;
      }
      if (token.startsWith("Time")) {
        return vars.time !== undefined
          ? formatPaddedInt(vars.time, timeWidth)
          : match;
      }
      return match;
    },
  );
}

function buildMediaPlaylistForRep(
  rep: ParsedRepresentation,
  periodDurationSec: number,
): { playlist: string; durationSec: number } | null {
  const tpl = rep.segmentTemplate;
  if (!tpl.media) return null;
  const timescale = tpl.timescale > 0 ? tpl.timescale : 1;

  let initUrl: string | undefined;
  if (tpl.initialization) {
    const subInit = substituteDashTemplate(tpl.initialization, {
      id: rep.id,
      bandwidth: rep.bandwidth,
    });
    if (/\$[^$]+\$/.test(subInit)) return null;
    try {
      initUrl = resolveDashUrl(subInit, rep.baseUrl);
    } catch {
      return null;
    }
  }

  const segments: Array<{ url: string; durSec: number }> = [];
  let seqNum = tpl.startNumber;

  if (tpl.timeline && tpl.timeline.length > 0) {
    let cursorTime = tpl.timeline[0]?.t ?? 0;
    const totalPeriodTicks =
      periodDurationSec > 0 ? Math.round(periodDurationSec * timescale) : 0;

    for (const s of tpl.timeline) {
      if (s.t !== undefined && Number.isFinite(s.t)) {
        cursorTime = s.t;
      }
      let repeatCount: number;
      if (s.r < 0) {
        if (totalPeriodTicks <= cursorTime) continue;
        repeatCount = Math.max(
          0,
          Math.ceil((totalPeriodTicks - cursorTime) / s.d) - 1,
        );
      } else {
        repeatCount = s.r;
      }

      const iterations = Math.min(
        repeatCount + 1,
        MAX_TIMELINE_SEGMENTS - segments.length,
      );
      for (let i = 0; i < iterations; i++) {
        const rawMedia = substituteDashTemplate(tpl.media, {
          id: rep.id,
          bandwidth: rep.bandwidth,
          number: seqNum,
          time: cursorTime,
        });
        if (/\$[^$]+\$/.test(rawMedia)) return null;
        let resolvedUrl: string;
        try {
          resolvedUrl = resolveDashUrl(rawMedia, rep.baseUrl);
        } catch {
          return null;
        }
        segments.push({ url: resolvedUrl, durSec: s.d / timescale });
        seqNum++;
        cursorTime += s.d;
        if (segments.length >= MAX_TIMELINE_SEGMENTS) break;
      }
      if (segments.length >= MAX_TIMELINE_SEGMENTS) break;
    }
  } else if (tpl.duration && tpl.duration > 0 && periodDurationSec > 0) {
    const nominalDurSec = tpl.duration / timescale;
    const totalCount = Math.min(
      MAX_TIMELINE_SEGMENTS,
      Math.max(1, Math.ceil((periodDurationSec - 1e-4) / nominalDurSec)),
    );
    let remaining = periodDurationSec;
    for (let i = 0; i < totalCount; i++) {
      if (remaining <= 1e-4) break;
      const segDur = Math.max(0.01, Math.min(nominalDurSec, remaining));
      const rawMedia = substituteDashTemplate(tpl.media, {
        id: rep.id,
        bandwidth: rep.bandwidth,
        number: seqNum,
        time: i * tpl.duration,
      });
      if (/\$[^$]+\$/.test(rawMedia)) return null;
      let resolvedUrl: string;
      try {
        resolvedUrl = resolveDashUrl(rawMedia, rep.baseUrl);
      } catch {
        return null;
      }
      segments.push({ url: resolvedUrl, durSec: segDur });
      seqNum++;
      remaining -= nominalDurSec;
    }
  } else {
    return null;
  }

  if (segments.length === 0) return null;

  let maxDur = 0;
  let totalDur = 0;
  for (const seg of segments) {
    if (seg.durSec > maxDur) maxDur = seg.durSec;
    totalDur += seg.durSec;
  }
  const targetDuration = Math.max(1, Math.ceil(maxDur));

  const lines: string[] = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
  ];
  if (initUrl) {
    lines.push(`#EXT-X-MAP:URI="${initUrl}"`);
  }
  for (const seg of segments) {
    lines.push(`#EXTINF:${Number(seg.durSec.toFixed(6))},`);
    lines.push(seg.url);
  }
  lines.push("#EXT-X-ENDLIST");

  return {
    playlist: lines.join("\n"),
    durationSec: totalDur,
  };
}

function isTrickPlayAdaptation(adSet: XmlNode): boolean {
  if (adSet.attrs.maxPlayoutRate) return true;
  for (const ep of [
    ...childNodes(adSet, "EssentialProperty"),
    ...childNodes(adSet, "SupplementalProperty"),
    ...childNodes(adSet, "Role"),
  ]) {
    const scheme = (ep.attrs.schemeIdUri || "").toLowerCase();
    const val = (ep.attrs.value || "").toLowerCase();
    if (scheme.includes("trickmode") || val === "trick") {
      return true;
    }
  }
  return false;
}

function classifyAdaptationSet(adSet: XmlNode): "video" | "audio" | null {
  const ct = (adSet.attrs.contentType || "").toLowerCase();
  const mt = (adSet.attrs.mimeType || "").toLowerCase();
  if (ct === "video" || mt.startsWith("video/")) return "video";
  if (ct === "audio" || mt.startsWith("audio/")) return "audio";

  for (const rep of childNodes(adSet, "Representation")) {
    const repMt = (rep.attrs.mimeType || "").toLowerCase();
    if (repMt.startsWith("video/") || rep.attrs.width || rep.attrs.height) {
      return "video";
    }
    if (repMt.startsWith("audio/") || rep.attrs.audioSamplingRate) {
      return "audio";
    }
  }
  return null;
}

/**
 * Converts a Clear-DASH (`SegmentTemplate`) MPD XML manifest into a multi-variant
 * HLS v6+ Master Playlist plus per-representation fMP4 Media Playlists (`#EXT-X-MAP`),
 * preserving demuxed audio renditions so downstream HLS pipelines handle segments
 * and subtitle injection uniformly.
 *
 * Returns `null` for DRM-protected, live (`dynamic`), or unsupported (`SegmentBase`/`SegmentList`)
 * MPDs so callers can fall back to direct `.mpd` proxying.
 */
export function convertDashMpdToHls(
  mpdXml: string,
  mpdUrl: string,
): DashToHlsResult | null {
  if (!isDashMpdBody(mpdXml)) return null;
  const doc = parseXmlDocument(mpdXml);
  if (!doc || doc.localTag.toLowerCase() !== "mpd") return null;

  if ((doc.attrs.type || "static").toLowerCase() === "dynamic") {
    return null;
  }
  if (hasDescendant(doc, "ContentProtection")) {
    return null;
  }

  const mpdDurationSec = parseIsoDurationSec(doc.attrs.mediaPresentationDuration);
  const mpdBaseUrl = resolveChildBaseUrl(doc, mpdUrl);

  const periods = childNodes(doc, "Period");
  if (periods.length === 0) return null;

  let firstConverted: DashToHlsResult | null = null;
  let playablePeriodCount = 0;

  for (const period of periods) {
    const periodDurationSec =
      parseIsoDurationSec(period.attrs.duration) || mpdDurationSec;
    const periodBaseUrl = resolveChildBaseUrl(period, mpdBaseUrl);
    const periodTpl = mergeSegmentTemplate(period);

    const videoReps: ParsedRepresentation[] = [];
    const audioReps: ParsedRepresentation[] = [];
    let repCounter = 0;

    for (const adSet of childNodes(period, "AdaptationSet")) {
      if (isTrickPlayAdaptation(adSet)) continue;
      const kind = classifyAdaptationSet(adSet);
      if (!kind) continue;

      const adBaseUrl = resolveChildBaseUrl(adSet, periodBaseUrl);
      const adTpl = mergeSegmentTemplate(adSet, periodTpl);
      const isMainRole = childNodes(adSet, "Role").some(
        (r) => (r.attrs.value || "").toLowerCase() === "main",
      );
      const adChannels =
        firstChild(adSet, "AudioChannelConfiguration")?.attrs.value;

      for (const rep of childNodes(adSet, "Representation")) {
        const finalizedTpl = finalizeSegmentTemplate(
          mergeSegmentTemplate(rep, adTpl),
        );
        if (!finalizedTpl) continue;

        const id = rep.attrs.id || String(repCounter);
        const bandwidth = Number(rep.attrs.bandwidth || 0);
        const width = rep.attrs.width
          ? Number(rep.attrs.width)
          : adSet.attrs.width
            ? Number(adSet.attrs.width)
            : undefined;
        const height = rep.attrs.height
          ? Number(rep.attrs.height)
          : adSet.attrs.height
            ? Number(adSet.attrs.height)
            : undefined;
        const repChannels =
          firstChild(rep, "AudioChannelConfiguration")?.attrs.value ?? adChannels;

        const entry: ParsedRepresentation = {
          key: `${kind}-${repCounter++}`,
          id,
          kind,
          bandwidth: Number.isFinite(bandwidth) && bandwidth > 0 ? bandwidth : kind === "video" ? 1_500_000 : 128_000,
          ...(width && Number.isFinite(width) ? { width } : {}),
          ...(height && Number.isFinite(height) ? { height } : {}),
          frameRate: rep.attrs.frameRate || adSet.attrs.frameRate,
          codecs: rep.attrs.codecs || adSet.attrs.codecs,
          lang: adSet.attrs.lang,
          label: adSet.attrs.label || firstChild(adSet, "Label")?.text.trim(),
          isMainRole,
          channels: repChannels,
          baseUrl: resolveChildBaseUrl(rep, adBaseUrl),
          segmentTemplate: finalizedTpl,
        };

        if (kind === "video") {
          videoReps.push(entry);
        } else {
          audioReps.push(entry);
        }
      }
    }

    if (videoReps.length === 0) continue;

    const mediaPlaylists = new Map<string, string>();
    const validVideos: Array<{
      rep: ParsedRepresentation;
      variantUrl: string;
    }> = [];
    const validAudios: Array<{
      rep: ParsedRepresentation;
      variantUrl: string;
    }> = [];
    let inferredDurationSec = periodDurationSec;

    for (const vRep of videoReps) {
      const built = buildMediaPlaylistForRep(vRep, periodDurationSec);
      if (!built) continue;
      if (inferredDurationSec <= 0 && built.durationSec > 0) {
        inferredDurationSec = built.durationSec;
      }
      const variantUrl = buildDashVariantUrl(mpdUrl, vRep.key);
      mediaPlaylists.set(variantUrl, built.playlist);
      validVideos.push({ rep: vRep, variantUrl });
    }

    if (validVideos.length === 0) continue;

    for (const aRep of audioReps) {
      const built = buildMediaPlaylistForRep(aRep, periodDurationSec);
      if (!built) continue;
      if (inferredDurationSec <= 0 && built.durationSec > 0) {
        inferredDurationSec = built.durationSec;
      }
      const variantUrl = buildDashVariantUrl(mpdUrl, aRep.key);
      mediaPlaylists.set(variantUrl, built.playlist);
      validAudios.push({ rep: aRep, variantUrl });
    }

    const masterLines: string[] = [
      "#EXTM3U",
      "#EXT-X-VERSION:6",
      "#EXT-X-INDEPENDENT-SEGMENTS",
    ];

    let defaultAudioCodec: string | undefined;
    if (validAudios.length > 0) {
      let defaultIdx = validAudios.findIndex((a) => a.rep.isMainRole);
      if (defaultIdx < 0) {
        defaultIdx = validAudios.findIndex(
          (a) => canonicalizeLanguageCode(a.rep.lang) === "en",
        );
      }
      if (defaultIdx < 0) defaultIdx = 0;
      defaultAudioCodec = validAudios[defaultIdx]?.rep.codecs;

      const usedAudioNames = new Set<string>();
      for (let i = 0; i < validAudios.length; i++) {
        const { rep, variantUrl } = validAudios[i]!;
        const langCode = canonicalizeLanguageCode(rep.lang) || rep.lang || "und";
        const baseName =
          rep.label ||
          (langCode !== "und" ? languageDisplayName(langCode) : "") ||
          `Audio ${i + 1}`;
        let displayName =
          rep.channels === "6" && !baseName.includes("5.1")
            ? `${baseName} (5.1)`
            : baseName;
        if (usedAudioNames.has(displayName.toLowerCase())) {
          let suffix = 2;
          while (usedAudioNames.has(`${displayName} ${suffix}`.toLowerCase())) {
            suffix++;
          }
          displayName = `${displayName} ${suffix}`;
        }
        usedAudioNames.add(displayName.toLowerCase());

        const attrs: string[] = [
          "TYPE=AUDIO",
          'GROUP-ID="audio"',
          `NAME="${displayName.replace(/"/g, "")}"`,
        ];
        if (langCode && langCode !== "und") {
          attrs.push(`LANGUAGE="${langCode}"`);
        }
        attrs.push(`DEFAULT=${i === defaultIdx ? "YES" : "NO"}`);
        attrs.push("AUTOSELECT=YES");
        attrs.push(`URI="${variantUrl}"`);
        masterLines.push(`#EXT-X-MEDIA:${attrs.join(",")}`);
      }
    }

    // Sort videos highest resolution -> bandwidth first
    validVideos.sort((a, b) => {
      const aScore = (a.rep.width ?? 0) * 10_000_000 + a.rep.bandwidth;
      const bScore = (b.rep.width ?? 0) * 10_000_000 + b.rep.bandwidth;
      return bScore - aScore;
    });

    let maxWidth = 0;
    let maxHeight = 0;
    let primaryFps: number | undefined;

    for (const { rep, variantUrl } of validVideos) {
      if ((rep.width ?? 0) > maxWidth) maxWidth = rep.width ?? 0;
      if ((rep.height ?? 0) > maxHeight) maxHeight = rep.height ?? 0;

      const fpsNum = parseFrameRateNumber(rep.frameRate);
      if (!primaryFps && fpsNum) primaryFps = fpsNum;

      const attrs: string[] = [`BANDWIDTH=${Math.round(rep.bandwidth)}`];
      if (rep.width && rep.height) {
        attrs.push(`RESOLUTION=${rep.width}x${rep.height}`);
      }
      if (fpsNum) {
        attrs.push(`FRAME-RATE=${fpsNum}`);
      }
      const codecList = [rep.codecs, defaultAudioCodec].filter(Boolean);
      if (codecList.length > 0) {
        attrs.push(`CODECS="${codecList.join(",")}"`);
      }
      if (validAudios.length > 0) {
        attrs.push('AUDIO="audio"');
      }

      masterLines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`);
      masterLines.push(variantUrl);
    }

    const candidateResult: DashToHlsResult = {
      masterPlaylist: masterLines.join("\n"),
      mediaPlaylists,
      durationSec: Math.round(inferredDurationSec),
      ...(primaryFps ? { frameRate: primaryFps } : {}),
      maxWidth,
      maxHeight,
    };
    playablePeriodCount++;
    if (playablePeriodCount > 1) {
      // Multi-period VODs (e.g. bumper/ad + main feature) cannot be represented
      // safely as a single period without truncating; fall back to proxied MPD.
      return null;
    }
    firstConverted = candidateResult;
  }

  return firstConverted;
}

/**
 * Rewrites `<BaseURL>` elements inside an MPD document so players fetch DASH
 * initialization and media segments through Strix's `/proxy-mpd-seg/<token>/`
 * route with forwarded headers (Referer, Origin, User-Agent, Session Cookie).
 *
 * Used as fallback when an MPD cannot be converted directly to HLS (e.g. DRM or SegmentBase).
 */
export function rewriteMpdManifest(
  mpdXml: string,
  mpdUrl: string,
  opts: {
    requestOrigin: string;
    referer?: string;
    origin?: string;
    source?: string;
    ua?: string;
  },
): string {
  const doc = parseXmlDocument(mpdXml);
  const makeBaseProxy = (absBase: string): string => {
    const token = encodeDashProxyMeta({
      b: absBase,
      r: opts.referer,
      o: opts.origin,
      s: opts.source,
      u: opts.ua,
    });
    return `${opts.requestOrigin}/proxy-mpd-seg/${token}/`;
  };

  if (!doc || doc.localTag.toLowerCase() !== "mpd") {
    return mpdXml;
  }

  // Collect resolved absolute BaseURLs per non-empty `<BaseURL>` occurrence in document order.
  const resolvedBases: string[] = [];
  const collectBases = (node: XmlNode, parentBase: string) => {
    let levelBase = parentBase;
    const directBases = childNodes(node, "BaseURL");
    if (directBases.length > 0) {
      let chosenAbs: string | undefined;
      for (const bNode of directBases) {
        const rawText = bNode.text.trim();
        if (!rawText) continue;
        let abs = parentBase;
        try {
          abs = resolveDashUrl(rawText, parentBase);
        } catch {}
        resolvedBases.push(abs);
        if (!chosenAbs) chosenAbs = abs;
      }
      if (chosenAbs) levelBase = chosenAbs;
    }
    for (const child of node.children) {
      if (child.localTag.toLowerCase() === "baseurl") continue;
      collectBases(child, levelBase);
    }
  };
  collectBases(doc, mpdUrl);

  let idx = 0;
  let out = mpdXml.replace(
    /<!--[\s\S]*?-->|(<BaseURL(?:\s[^>]*)?>)([\s\S]*?)(<\/BaseURL>)/gi,
    (fullMatch, openTag?: string, innerText?: string, closeTag?: string) => {
      if (!openTag || closeTag === undefined || innerText === undefined) {
        return fullMatch;
      }
      if (!innerText.trim()) {
        return fullMatch;
      }
      const abs = resolvedBases[idx++];
      if (!abs) return fullMatch;
      try {
        const parsed = new URL(abs);
        const dirUrl = new URL(".", abs);
        const isWrapperUrl = parsed.searchParams.has("url");
        if (!isWrapperUrl) {
          dirUrl.search = parsed.search;
        }
        const filename = abs.endsWith("/")
          ? ""
          : parsed.pathname.split("/").pop() || "";
        const suffixQuery = isWrapperUrl ? parsed.search : "";
        return `${openTag}${escapeXmlText(`${makeBaseProxy(dirUrl.toString())}${filename}${suffixQuery}`)}${closeTag}`;
      } catch {
        return `${openTag}${escapeXmlText(makeBaseProxy(abs))}${closeTag}`;
      }
    },
  );

  // If the MPD has no root `<BaseURL>`, inject one under `<MPD ...>` so relative segment paths proxy cleanly.
  if (childNodes(doc, "BaseURL").length === 0) {
    try {
      const mpdParsed = new URL(mpdUrl);
      const mpdDir = new URL(".", mpdUrl);
      if (!mpdParsed.searchParams.has("url")) {
        mpdDir.search = mpdParsed.search;
      }
      const rootBase = `<BaseURL>${escapeXmlText(makeBaseProxy(mpdDir.toString()))}</BaseURL>`;
      out = out.replace(/(<MPD\b[^>]*>)/i, `$1${rootBase}`);
    } catch {}
  }

  return out;
}
