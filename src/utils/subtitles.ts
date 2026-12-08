/**
 * Subtitle handling and conversion utilities for Strix VOD scraping.
 */

export interface RawSubtitleCandidate {
  url: string;
  label?: string;
  language?: string;
  kind?: string;
  release?: string;
  format?: "vtt" | "srt" | "m3u8";
  isRendition?: boolean;
  isDefault?: boolean;
  backupUrls?: string[];
}

export interface SubtitleTrack {
  url: string;
  proxyUrl: string;
  label: string;
  language: string; // ISO 639-1 / BCP 47 (e.g. "en", "vi", "es")
  format: "vtt" | "srt" | "m3u8";
  isRendition?: boolean;
  default: boolean;
}

const LANGUAGE_LOOKUP: Record<string, { code: string; label: string }> = {
  en: { code: "en", label: "English" },
  eng: { code: "en", label: "English" },
  vi: { code: "vi", label: "Vietnamese" },
  vie: { code: "vi", label: "Vietnamese" },
  vn: { code: "vi", label: "Vietnamese" },
  es: { code: "es", label: "Spanish" },
  spa: { code: "es", label: "Spanish" },
  fr: { code: "fr", label: "French" },
  fra: { code: "fr", label: "French" },
  fre: { code: "fr", label: "French" },
  de: { code: "de", label: "German" },
  ger: { code: "de", label: "German" },
  deu: { code: "de", label: "German" },
  ja: { code: "ja", label: "Japanese" },
  jpn: { code: "ja", label: "Japanese" },
  ko: { code: "ko", label: "Korean" },
  kor: { code: "ko", label: "Korean" },
  zh: { code: "zh", label: "Chinese" },
  chi: { code: "zh", label: "Chinese" },
  zho: { code: "zh", label: "Chinese" },
  ar: { code: "ar", label: "Arabic" },
  ara: { code: "ar", label: "Arabic" },
  ru: { code: "ru", label: "Russian" },
  rus: { code: "ru", label: "Russian" },
  pt: { code: "pt", label: "Portuguese" },
  por: { code: "pt", label: "Portuguese" },
  it: { code: "it", label: "Italian" },
  ita: { code: "it", label: "Italian" },
  id: { code: "id", label: "Indonesian" },
  ind: { code: "id", label: "Indonesian" },
  th: { code: "th", label: "Thai" },
  tha: { code: "th", label: "Thai" },
  hi: { code: "hi", label: "Hindi" },
  hin: { code: "hi", label: "Hindi" },
  tr: { code: "tr", label: "Turkish" },
  tur: { code: "tr", label: "Turkish" },
  fil: { code: "fil", label: "Filipino" },
  tl: { code: "fil", label: "Filipino" },
  tgl: { code: "fil", label: "Filipino" },
  nl: { code: "nl", label: "Dutch" },
  nld: { code: "nl", label: "Dutch" },
  dut: { code: "nl", label: "Dutch" },
  pl: { code: "pl", label: "Polish" },
  pol: { code: "pl", label: "Polish" },
  ms: { code: "ms", label: "Malay" },
  msa: { code: "ms", label: "Malay" },
  may: { code: "ms", label: "Malay" },
  sv: { code: "sv", label: "Swedish" },
  swe: { code: "sv", label: "Swedish" },
  cs: { code: "cs", label: "Czech" },
  ces: { code: "cs", label: "Czech" },
  cze: { code: "cs", label: "Czech" },
  el: { code: "el", label: "Greek" },
  ell: { code: "el", label: "Greek" },
  gre: { code: "el", label: "Greek" },
  he: { code: "he", label: "Hebrew" },
  heb: { code: "he", label: "Hebrew" },
  hu: { code: "hu", label: "Hungarian" },
  hun: { code: "hu", label: "Hungarian" },
  ro: { code: "ro", label: "Romanian" },
  ron: { code: "ro", label: "Romanian" },
  rum: { code: "ro", label: "Romanian" },
  uk: { code: "uk", label: "Ukrainian" },
  ukr: { code: "uk", label: "Ukrainian" },
  da: { code: "da", label: "Danish" },
  dan: { code: "da", label: "Danish" },
  fi: { code: "fi", label: "Finnish" },
  fin: { code: "fi", label: "Finnish" },
  no: { code: "no", label: "Norwegian" },
  nor: { code: "no", label: "Norwegian" },
  nb: { code: "no", label: "Norwegian" },
  nn: { code: "no", label: "Norwegian" },
};

const UNIQUE_LANGUAGE_LABELS: ReadonlyArray<{
  code: string;
  label: string;
  lowerLabel: string;
}> = Array.from(
  new Map(
    Object.values(LANGUAGE_LOOKUP).map((v) => [
      v.label.toLowerCase(),
      { code: v.code, label: v.label, lowerLabel: v.label.toLowerCase() },
    ]),
  ).values(),
);

const URL_LABEL_MATCHERS: ReadonlyArray<{
  code: string;
  label: string;
  regex: RegExp;
}> = UNIQUE_LANGUAGE_LABELS.map((v) => ({
  code: v.code,
  label: v.label,
  regex: new RegExp(`(?:^|[._/-])${v.lowerLabel}(?:[._/-]|$)`, "i"),
}));

const URL_KEY_MATCHERS: ReadonlyArray<{
  code: string;
  label: string;
  regex: RegExp;
}> = Object.entries(LANGUAGE_LOOKUP).map(([key, val]) => ({
  code: val.code,
  label: val.label,
  regex: new RegExp(`(?:^|[._/-])${key}(?:[._/-]|$)`, "i"),
}));

const LABEL_TO_CODE = new Map<string, string>(
  UNIQUE_LANGUAGE_LABELS.map((v) => [v.lowerLabel, v.code]),
);

/**
 * Matches known ISO-639 codes or full language names without falling back
 * to arbitrary 2-letter prefixes (so labels like "Track 1" won't match "tr").
 */
function matchKnownLanguage(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";

  const direct = LANGUAGE_LOOKUP[trimmed];
  if (direct) return direct.code;

  const byLabel = LABEL_TO_CODE.get(trimmed);
  if (byLabel) return byLabel;

  const base = trimmed.split(/[-_]/)[0] || trimmed;
  const baseMatch = LANGUAGE_LOOKUP[base];
  if (baseMatch) return baseMatch.code;

  for (const [label, code] of LABEL_TO_CODE) {
    if (trimmed.startsWith(label)) return code;
  }
  return "";
}

/**
 * Normalizes ISO-639-1, ISO-639-2/B, BCP-47 region tags ("en-US" -> "en"),
 * and full language names ("Portuguese" -> "pt", "Swedish" -> "sv") into
 * canonical short codes for reliable matching and deduplication.
 */
export function canonicalizeLanguageCode(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";

  const known = matchKnownLanguage(trimmed);
  if (known) return known;

  const base = trimmed.split(/[-_]/)[0] || trimmed;
  return base.length <= 3 ? base : base.slice(0, 2);
}

/**
 * Returns the canonical human-readable display name for an ISO-639 / BCP-47 language tag
 * (e.g. "vi" / "vie" / "vi-VN" -> "Vietnamese"), or undefined if unknown.
 */
export function languageDisplayName(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;

  const direct = LANGUAGE_LOOKUP[trimmed];
  if (direct) return direct.label;

  const base = trimmed.split(/[-_]/)[0] || trimmed;
  return LANGUAGE_LOOKUP[base]?.label;
}

/**
 * Returns true when `raw` looks like a bare ISO-639 / BCP-47 language code
 * (e.g. "vi", "vie", "en", "en-US") rather than a human-readable track name.
 */
export function isRawLanguageCode(raw?: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return false;
  if (LANGUAGE_LOOKUP[trimmed]) return true;
  if (/^[a-z]{2,3}(?:[-_][a-z0-9]{2,4})?$/.test(trimmed)) {
    const base = trimmed.split(/[-_]/)[0] || trimmed;
    return Boolean(LANGUAGE_LOOKUP[base]);
  }
  return false;
}

/**
 * Decodes subtitle bytes supporting UTF-16 LE/BE BOM, UTF-8 BOM, strict UTF-8
 * (with Windows-1256 Vietnamese mojibake repair), Windows-1258, and Windows-1252.
 */
export function decodeSubtitleBuffer(
  bytes: Uint8Array,
  langHint?: string,
): string {
  if (bytes.length === 0) return "";

  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return new TextDecoder("utf-16be").decode(bytes.subarray(2));
    } catch {
      const body = bytes.subarray(2);
      const swapped = new Uint8Array(body.length & ~1);
      for (let i = 0; i + 1 < body.length; i += 2) {
        swapped[i] = body[i + 1]!;
        swapped[i + 1] = body[i]!;
      }
      return new TextDecoder("utf-16le").decode(swapped);
    }
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return maybeFixMojibake(new TextDecoder("utf-8").decode(bytes.subarray(3)));
  }

  try {
    return maybeFixMojibake(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    const looksVi1258 =
      langHint?.toLowerCase().startsWith("vi") ||
      bytes.some(
        (b) => b === 0xcc || b === 0xd2 || b === 0xde || b === 0xec || b === 0xf2,
      );
    if (looksVi1258) {
      try {
        return new TextDecoder("windows-1258").decode(bytes);
      } catch {}
    }
    try {
      return new TextDecoder("windows-1252").decode(bytes);
    } catch {
      return new TextDecoder("latin1").decode(bytes);
    }
  }
}

/** Lazily built char -> Windows-1256 byte map for mojibake reversal. */
let cp1256Encoder: Map<string, number> | null = null;

function getCp1256Encoder(): Map<string, number> {
  if (!cp1256Encoder) {
    cp1256Encoder = new Map<string, number>();
    const decoder = new TextDecoder("windows-1256");
    for (let byte = 0; byte < 256; byte++) {
      const ch = decoder.decode(new Uint8Array([byte]));
      if (!cp1256Encoder.has(ch)) cp1256Encoder.set(ch, byte);
    }
  }
  return cp1256Encoder;
}

/**
 * Repairs double-encoded captions. The vidnest-family caption cache stores
 * Vietnamese (and other Latin-extended) text whose UTF-8 bytes were decoded
 * as Windows-1256 — e.g. "Được" becomes "ؤگئ°ل»£c". Detected by the presence
 * of Arabic-block letters in text that, once reversed, reads as clean
 * Latin-extended content. Legit Arabic captions fail the reversal checks and
 * pass through untouched.
 */
export function maybeFixMojibake(text: string): string {
  if (!/[؀-ۿ]/.test(text)) return text;

  const map = getCp1256Encoder();
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const byte = map.get(text[i]!);
    if (byte === undefined) return text;
    bytes[i] = byte;
  }

  try {
    const repaired = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const stillHasArabic = /[؀-ۿ]/.test(repaired);
    const hasLatinExtended = /[À-ǿḀ-ỿ]/.test(repaired);
    if (!stillHasArabic && hasLatinExtended) return repaired;
  } catch {}
  return text;
}

/** Known promotional / watermark ad patterns in subtitles. */
export const SUBTITLE_AD_PATTERNS: RegExp[] = [
  // Wyzie promotion & free-tier watermark
  /sub\.wyzie\.io/i,
  /wyzie\.io/i,
  /you'?re on the free plan/i,
  // OpenSubtitles ads & VIP promos
  /opensubtitles(?:\.org|\.com)/i,
  /osdb\.link/i,
  /advertised sites are not endorsed/i,
  /support us and become VIP/i,
  /become a? VIP member/i,
  // Subscene & common rip site ads
  /subscene\.(?:com|org|icu)/i,
  // Subdl, Addic7ed, and Vietnamese rip site banners
  /subdl\.com/i,
  /addic7ed\.com/i,
  /phudeviet\.(?:org|com|net)/i,
  /subnhanh\.(?:com|net|tv|org)/i,
  // Generic subtitle downloader/uploader watermarks
  /downloaded from (?:www\.)?(?:opensubtitles|subscene|yifysubtitles)/i,
];

/** Checks if a subtitle text block contains promotional / ad content. */
export function isSubtitleAd(text: string): boolean {
  return SUBTITLE_AD_PATTERNS.some((pattern) => pattern.test(text));
}

export interface SubtitleQualityInput {
  release?: string;
  url?: string;
  isHearingImpaired?: boolean;
  isExactLanguage?: boolean;
  isExactEpisode?: boolean;
  isFullSeason?: boolean;
  format?: string;
  targetFps?: number;
}

/**
 * Extracts explicit video frame-rate hints (23.976, 24, 25, 29.97, 30) from a
 * subtitle release name so candidate ranking can match the stream's FRAME-RATE.
 */
export function extractReleaseFpsHint(release: string): number | null {
  if (!release) return null;
  if (/\b23[.,]976\b|\b23[.,]98\b|\b23976\b/i.test(release)) return 23.976;
  if (/\b29[.,]97(?:0)?\s*(?:fps)?\b/i.test(release)) return 29.97;
  if (/\b24(?:[.,]000?)?\s*fps\b|\b24[.,]000\b/i.test(release)) return 24;
  if (/\b25(?:[.,]000?)?\s*fps\b|\b25[.,]000\b|\bpal\b/i.test(release)) return 25;
  if (/\b30(?:[.,]000?)?\s*fps\b|\b30[.,]000\b/i.test(release)) return 30;
  return null;
}

/**
 * Scores a subtitle candidate by release lineage and metadata so clean
 * WEB-DL/BluRay dialogue tracks beat CAM/TS, Forced, SDH/HI, and MT tracks.
 */
export function scoreSubtitleRelease(info: SubtitleQualityInput): number {
  let score = 0;

  if (info.isExactEpisode === true) score += 40;
  if (info.isFullSeason === true) score -= 20;
  if (info.isExactLanguage === true) score += 15;
  if (info.format === "srt" || info.format === "vtt") score += 5;

  const rel = info.release || "";
  if (rel) {
    if (
      /\b(web[-.\s]?dl|webrip|web|nf|netflix|amzn|amazon|dsnp|disney|atvp|appletv|hmax|hulu|pcok|pmtp)\b/i.test(
        rel,
      )
    ) {
      score += 35;
    } else if (/\b(bluray|blu-ray|bdrip|brrip|remux)\b/i.test(rel)) {
      score += 25;
    } else if (/\b(hdtv|dvdrip)\b/i.test(rel)) {
      score += 10;
    }

    if (/\b(2160p|1080p|720p)\b/i.test(rel)) {
      score += 5;
    }

    if (info.targetFps && info.targetFps > 0) {
      const relFps = extractReleaseFpsHint(rel);
      if (relFps !== null) {
        const normTarget =
          Math.abs(info.targetFps - 23.976) < 0.015 ? 23.976 : info.targetFps;
        if (Math.abs(relFps - normTarget) <= 0.015) {
          score += 20;
        } else {
          score -= 20;
        }
      }
    }

    if (
      /\b(hdcam|camrip|cam|hdts|telesync|ts|tc|telecine|dvdscr|screener|workprint|wp|r5)\b/i.test(
        rel,
      )
    ) {
      score -= 80;
    }

    if (/\b(forced|foreign|signs?\s*(?:&|and)?\s*songs?)\b/i.test(rel)) {
      score -= 90;
    }

    if (/\b(trailer|sample|preview|teaser)\b/i.test(rel)) {
      score -= 100;
    }
  }

  const isMachineTranslated =
    Boolean(info.url && isMachineTranslatedSubtitleUrl(info.url)) ||
    /\b(auto[-.\s]?translat\w*|machine[-.\s]?translat\w*|google[-.\s]?translat\w*|ai[-.\s]?translat\w*)\b/i.test(
      rel,
    );
  if (isMachineTranslated) {
    score -= 80;
  }

  const isHi =
    info.isHearingImpaired === true ||
    /\b(sdh|hi|hearing[\s._-]?impaired)\b/i.test(rel);
  if (isHi) {
    score -= 25;
  }

  return score;
}

/** True when a candidate URL points at a machine-translation subtitle endpoint. */
export function isMachineTranslatedSubtitleUrl(url: string): boolean {
  return /\/translate\b|[?&](?:mt|machine|auto_?translate)=1\b/i.test(url);
}

/** True when a candidate URL points at the static vdrk subtitle cache. */
export function isVdrkSubtitleUrl(url: string): boolean {
  return /cache\.vdrk\.site/i.test(url);
}

/** True when a candidate URL points at the Wyzie subtitle host. */
export function isWyzieSubtitleUrl(url: string): boolean {
  return /sub\.wyzie\.io/i.test(url);
}

/**
 * Converts SubRip (SRT) format to WebVTT format and purges promotional/ad cues:
 * - Strips UTF-8 BOM if present
 * - Normalizes line breaks to LF (\n)
 * - Converts comma millisecond separators to periods (00:00:00,000 -> 00:00:00.000)
 * - Normalizes mm:ss,ms to 00:mm:ss.ms
 * - Strips unsupported HTML tags (<font>, etc.) while preserving <i>, <b>, <u>
 * - Drops known ad / promotional watermark cues (Wyzie free plan, OpenSubtitles, etc.)
 * - Renumbers cues sequentially if numeric counters were present
 * - Ensures output begins with WEBVTT header
 */
export function srtToVtt(content: string): string {
  if (!content) return "WEBVTT\n\n";

  // Fast-path clean WebVTT documents (no BOM, CRLF, <font>, SSA tags,
  // comma/short timestamps, inner headers, X-TIMESTAMP-MAP, or ad cues).
  if (
    content.startsWith("WEBVTT\n\n") &&
    !content.includes("\r") &&
    !/<\/?font/i.test(content) &&
    !content.includes("{\\") &&
    !content.includes("X-TIMESTAMP-MAP") &&
    content.indexOf("WEBVTT", 6) === -1 &&
    !/,\d{1,3}\s*(?:-->|\r?\n|$)/m.test(content) &&
    !/^\d{1,2}:\d{2}\.\d{1,3}\s*-->/m.test(content) &&
    !isSubtitleAd(content)
  ) {
    return content.endsWith("\n") ? content : `${content}\n`;
  }

  // Remove UTF-8 BOM if present and normalize line endings
  let normalized = content.replace(/^﻿/, "").replace(/\r\n|\r/g, "\n").trim();

  // Remove <font> tags and SSA/ASS override blocks ({\an8}, {\i1}, {\pos(...)}, etc.)
  normalized = normalized
    .replace(/<\/?font[^>]*>/gi, "")
    .replace(/\{\\[^}]+\}/g, "");

  // Convert SRT timecodes: 00:01:23,456 --> 00:01:25,789
  // Also handle two-part (01:23,456) and 1-2 digit milliseconds (00:01:23,45 -> .450)
  const timecodeRegex =
    /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/g;

  normalized = normalized.replace(
    timecodeRegex,
    (_match, h1, m1, s1, ms1, h2, m2, s2, ms2) => {
      const hh1 = (h1 !== undefined ? h1 : "00").padStart(2, "0");
      const mm1 = String(m1).padStart(2, "0");
      const mss1 = String(ms1).padEnd(3, "0");
      const hh2 = (h2 !== undefined ? h2 : "00").padStart(2, "0");
      const mm2 = String(m2).padStart(2, "0");
      const mss2 = String(ms2).padEnd(3, "0");
      return `${hh1}:${mm1}:${s1}.${mss1} --> ${hh2}:${mm2}:${s2}.${mss2}`;
    },
  );

  const rawBlocks = normalized.split(/\n\s*\n+/);
  const cleanedBlocks: string[] = [];
  let headerMapLine: string | null = null;
  let cueCounter = 1;

  for (const block of rawBlocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;

    // Check if block has X-TIMESTAMP-MAP in header block
    const mapMatch = trimmed.match(/^X-TIMESTAMP-MAP[:=].*$/m);
    if (mapMatch) {
      headerMapLine = mapMatch[0].trim();
    }

    // Drop repeated or standalone WEBVTT header lines in inner content
    if (/^WEBVTT\b/i.test(trimmed) && !trimmed.includes("-->")) {
      continue;
    }

    const hasTimecode = trimmed.includes("-->");
    if (!hasTimecode) {
      // Retain NOTE, STYLE, REGION blocks
      cleanedBlocks.push(trimmed);
      continue;
    }

    // Filter out promotional / watermark ad cues
    if (isSubtitleAd(trimmed)) {
      continue;
    }

    const lines = trimmed.split("\n");
    // If the cue starts with a numeric counter line (SRT style), renumber it sequentially
    if (/^\d+$/.test(lines[0]!.trim())) {
      lines[0] = String(cueCounter++);
      cleanedBlocks.push(lines.join("\n"));
    } else {
      cueCounter++;
      cleanedBlocks.push(trimmed);
    }
  }

  const header = headerMapLine ? `WEBVTT\n${headerMapLine}\n\n` : "WEBVTT\n\n";
  return `${header}${cleanedBlocks.join("\n\n")}\n`;
}

/**
 * Infers a canonical language code + human-readable label from a subtitle URL:
 * query params (`?lang=` / `?language=`) first, then filename, then full pathname.
 */
export function inferLanguageFromUrl(
  rawUrl: string,
): { code: string; label: string } | null {
  try {
    const parsed = new URL(rawUrl);

    const queryLang = (
      parsed.searchParams.get("lang") ||
      parsed.searchParams.get("language") ||
      ""
    )
      .trim()
      .toLowerCase();
    if (queryLang) {
      const direct = LANGUAGE_LOOKUP[queryLang];
      if (direct) return { code: direct.code, label: direct.label };
      const canon = canonicalizeLanguageCode(queryLang);
      if (canon && LANGUAGE_LOOKUP[canon]) {
        return {
          code: LANGUAGE_LOOKUP[canon].code,
          label: LANGUAGE_LOOKUP[canon].label,
        };
      }
    }

    const pathname = parsed.pathname.toLowerCase();
    const lastSeg = pathname.split("/").filter(Boolean).pop() || "";
    const matchTarget = (target: string): { code: string; label: string } | null => {
      if (!target) return null;
      for (const m of URL_LABEL_MATCHERS) {
        if (m.regex.test(target)) {
          return { code: m.code, label: m.label };
        }
      }
      for (const m of URL_KEY_MATCHERS) {
        if (m.regex.test(target)) {
          return { code: m.code, label: m.label };
        }
      }
      return null;
    };

    return matchTarget(lastSeg) ?? matchTarget(pathname);
  } catch {
    return null;
  }
}

/**
 * Infers language code (ISO 639-1 / BCP 47) and human-readable label from candidate metadata or URL.
 */
export function inferSubtitleMetadata(
  candidate: RawSubtitleCandidate,
  index: number,
  requestOrigin: string,
  pageUrl?: string,
): SubtitleTrack {
  const url = candidate.url;
  const isM3u8 =
    candidate.isRendition ||
    candidate.format === "m3u8" ||
    /\.m3u8($|\?)/i.test(url);
  const isSrt =
    !isM3u8 &&
    (candidate.format === "srt" ||
      /\.srt($|[?&])|format=srt($|&)/i.test(url));
  const format: "vtt" | "srt" | "m3u8" = isM3u8 ? "m3u8" : isSrt ? "srt" : "vtt";

  let detectedCode = "";
  let detectedLabel = "";

  // 1. Try provided language code
  if (candidate.language) {
    const cleanLang = candidate.language.toLowerCase().trim();
    if (LANGUAGE_LOOKUP[cleanLang]) {
      detectedCode = LANGUAGE_LOOKUP[cleanLang].code;
      detectedLabel = LANGUAGE_LOOKUP[cleanLang].label;
    } else {
      const canon = canonicalizeLanguageCode(cleanLang);
      if (canon && LANGUAGE_LOOKUP[canon]) {
        detectedCode = LANGUAGE_LOOKUP[canon].code;
        detectedLabel = LANGUAGE_LOOKUP[canon].label;
      } else {
        detectedCode = canon || cleanLang.slice(0, 3);
      }
    }
  }

  // 2. Try provided label
  if (candidate.label) {
    const cleanLabel = candidate.label.toLowerCase().trim();
    const direct = LANGUAGE_LOOKUP[cleanLabel];
    if (direct) {
      if (!detectedCode) detectedCode = direct.code;
      if (!detectedLabel) detectedLabel = direct.label;
    } else {
      for (const item of UNIQUE_LANGUAGE_LABELS) {
        if (cleanLabel.includes(item.lowerLabel)) {
          if (!detectedCode) detectedCode = item.code;
          if (!detectedLabel) detectedLabel = item.label;
          break;
        }
      }
    }
    if (!detectedLabel || /\(AI\)/i.test(candidate.label)) {
      detectedLabel = candidate.label.trim();
    }
  }

  // 3. Fallback: Parse from URL query / filename / path segments
  if (!detectedCode || !detectedLabel) {
    const fromUrl = inferLanguageFromUrl(url);
    if (fromUrl) {
      if (!detectedCode) detectedCode = fromUrl.code;
      if (!detectedLabel) detectedLabel = fromUrl.label;
    }
  }

  const finalCode = detectedCode || "und";
  const finalLabel = detectedLabel || (finalCode !== "und" ? finalCode.toUpperCase() : `Track ${index + 1}`);

  const proxyParams = new URLSearchParams({
    url: candidate.url,
  });
  if (pageUrl) {
    proxyParams.set("referer", pageUrl);
  }
  if (finalCode && finalCode !== "und") {
    proxyParams.set("lang", finalCode);
  }
  const proxyUrl = `${requestOrigin}/proxy-sub?${proxyParams.toString()}`;

  return {
    url: candidate.url,
    proxyUrl,
    label: finalLabel,
    language: finalCode,
    format,
    isRendition: Boolean(isM3u8),
    default: Boolean(candidate.isDefault),
  };
}

/**
 * Converts a WebVTT timestamp ("HH:MM:SS.mmm" or "MM:SS.mmm") to seconds.
 * Returns null when the string is malformed.
 */
export function vttTimestampToSeconds(ts: string): number | null {
  const m = ts.trim().match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\.(\d{3})$/);
  if (!m) return null;
  return (
    (m[1] ? parseInt(m[1], 10) * 3600 : 0) +
    parseInt(m[2] ?? "0", 10) * 60 +
    parseInt(m[3] ?? "0", 10) +
    parseInt(m[4] ?? "0", 10) / 1000
  );
}

/** Formats seconds as a WebVTT timestamp "HH:MM:SS.mmm". */
export function secondsToVttTimestamp(totalSec: number): string {
  // Round once at millisecond resolution, then decompose — rounding per
  // component lets a .9995s fraction spill into a "1000" millisecond field,
  // producing an invalid ".1000" timestamp that strict parsers drop.
  const totalMs = Math.max(0, Math.round(totalSec * 1000));
  const hh = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
  const mm = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
  const ss = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
  const ms = String(totalMs % 1000).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

// A WebVTT cue-timing line always STARTS with the start timestamp (leading
// whitespace tolerated). Anchoring matters twice over: cue text that happens
// to contain a timestamp-with-arrow must not be mistaken for a cue line, and
// rewriting must not leave garbage when a malformed file glues the cue id to
// its timings ("1 00:00:02.000 --> …") — an unanchored match there would let
// the id's digits bleed into the rewritten milliseconds.
const VTT_TIMING_LINE = /^\s*(\d{1,2}:)?(\d{1,2}):(\d{2})\.(\d{3})\s*-->\s*(\d{1,2}:)?(\d{1,2}):(\d{2})\.(\d{3})/;

export interface CueTimingLine {
  start: number;
  end: number;
  /** Everything after the matched timings — cue settings, normally "" or " align:start". */
  rest: string;
}

/**
 * Parses a WebVTT cue-timing line into seconds. Returns null for any line
 * that does not start with a timestamp pair (cue ids, text, NOTE blocks).
 */
export function parseCueTimingLine(line: string): CueTimingLine | null {
  const m = line.match(VTT_TIMING_LINE);
  if (!m) return null;
  const start = vttTimestampToSeconds(
    `${m[1] ?? "00:"}${m[2] ?? ""}:${m[3] ?? ""}.${m[4] ?? "000"}`,
  );
  const end = vttTimestampToSeconds(
    `${m[5] ?? "00:"}${m[6] ?? ""}:${m[7] ?? ""}.${m[8] ?? "000"}`,
  );
  if (start === null || end === null) return null;
  return { start, end, rest: line.slice(m[0].length) };
}

/** Parses the LOCAL/MPEGTS offset mapping from an HLS WebVTT segment. */
function parseTimestampMapNullable(lines: string[]): number | null {
  for (const line of lines) {
    const m = line.match(/X-TIMESTAMP-MAP[:=]\s*LOCAL:([\d:.]+),\s*MPEGTS:(\d+)/i);
    if (!m) continue;
    const localSec = vttTimestampToSeconds(m[1] ?? "0");
    const mpegtsSec = parseInt(m[2] ?? "0", 10) / 90000; // 90kHz MPEG clock
    if (localSec !== null) return mpegtsSec - localSec;
  }
  return null;
}

/**
 * Merges HLS WebVTT segments (each with its own WEBVTT header and optional
 * X-TIMESTAMP-MAP offset) into one clean WebVTT document:
 * - Applies each segment's MPEGTS offset to its cue timestamps (optionally rebased to 0)
 * - Drops repeated WEBVTT / NOTE / header lines from later segments
 * - Repairs double-encoded text per segment
 * - Deduplicates identical cues that overlap at segment boundaries
 */
export function mergeHlsVttSegments(
  segments: string[],
  options?: { baseOffsetSec?: number; rebaseToZero?: boolean },
): string {
  const prepared: Array<{ text: string; segOffset: number; hasMap: boolean }> = [];
  let minMappedOffset = Infinity;

  for (const raw of segments) {
    if (!raw) continue;
    const text = maybeFixMojibake(
      raw.replace(/^﻿/, "").replace(/\r\n|\r/g, "\n"),
    );
    const parsedOffset = parseTimestampMapNullable(text.split("\n"));
    const hasMap = parsedOffset !== null;
    const segOffset = parsedOffset ?? 0;
    if (hasMap && segOffset < minMappedOffset) {
      minMappedOffset = segOffset;
    }
    prepared.push({ text, segOffset, hasMap });
  }

  let baseSec = 0;
  if (
    options?.baseOffsetSec !== undefined &&
    Number.isFinite(options.baseOffsetSec) &&
    options.baseOffsetSec >= 0
  ) {
    baseSec = options.baseOffsetSec;
  } else if (options?.rebaseToZero && Number.isFinite(minMappedOffset) && minMappedOffset > 0) {
    baseSec = minMappedOffset;
  }

  const outBlocks: string[] = [];
  const seen = new Set<string>();

  for (const { text, segOffset } of prepared) {
    for (const block of text.split(/\n\s*\n/)) {
      const lines = block.split("\n").filter((l) => l.trim() !== "");
      if (lines.length === 0) continue;

      // Skip segment headers and comment/style blocks
      const first = lines[0] ?? "";
      if (/^WEBVTT/i.test(first)) lines.shift();
      if (lines.length === 0) continue;
      const isTag = (l: string) => l.startsWith("NOTE") || /^(STYLE|REGION)/i.test(l);
      if (isTag(lines[0] ?? "")) continue;
      const filtered = lines.filter((l) => !/^X-TIMESTAMP-MAP[:=]/i.test(l));
      if (filtered.length === 0) continue;

      const timingIdx = filtered.findIndex((l) => parseCueTimingLine(l) !== null);
      if (timingIdx === -1) continue;

      const timingLine = filtered[timingIdx]!;
      const timing = parseCueTimingLine(timingLine)!;
      const newStart = Math.max(0, timing.start + segOffset - baseSec);
      const newEnd = Math.max(0, timing.end + segOffset - baseSec);
      if (newEnd <= newStart) continue;

      const body = filtered.slice(timingIdx + 1).join("\n");
      if (isSubtitleAd(body)) continue;
      const key = `${newStart.toFixed(3)}|${newEnd.toFixed(3)}|${body}`;
      if (seen.has(key)) continue;
      seen.add(key);

      outBlocks.push(
        `${secondsToVttTimestamp(newStart)} --> ${secondsToVttTimestamp(newEnd)}${timing.rest}\n${body}`,
      );
    }
  }

  return `WEBVTT\n\n${outBlocks.join("\n\n")}\n`;
}

/**
 * Ensures an RFC 8216 `X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:<pts>` line
 * immediately follows the `WEBVTT` header (without any blank line in between).
 */
export function applyVttTimestampMap(vtt: string, mpegts?: number): string {
  if (!vtt.startsWith("WEBVTT")) return vtt;

  const sepMatch = /\r?\n[ \t]*\r?\n/.exec(vtt);
  const headerRaw = sepMatch ? vtt.slice(0, sepMatch.index) : vtt;
  const headerNorm = headerRaw.includes("\r")
    ? headerRaw.replace(/\r\n|\r/g, "\n")
    : headerRaw;

  const existingLineMatch = headerNorm.match(/^X-TIMESTAMP-MAP[:=]\s*(.+)$/im);
  const existingBody = existingLineMatch?.[1] ?? "";
  const existingLocalRaw = existingBody.match(/\bLOCAL:([^\s,]+)/i)?.[1];
  const existingMpegtsRaw = existingBody.match(/\bMPEGTS:(\d+)/i)?.[1];

  let targetLocal = "00:00:00.000";
  let targetMpegts = 0;
  if (mpegts !== undefined && Number.isFinite(mpegts) && mpegts >= 0) {
    targetMpegts = Math.round(mpegts);
  } else if (existingLocalRaw && existingMpegtsRaw) {
    targetLocal = existingLocalRaw === "0" ? "00:00:00.000" : existingLocalRaw;
    targetMpegts = parseInt(existingMpegtsRaw, 10);
  }

  const headerLines = headerNorm
    .split("\n")
    .filter((line) => !/^X-TIMESTAMP-MAP[:=]/i.test(line.trim()));

  const webvttLine = headerLines[0] ?? "WEBVTT";
  const remainingHeaderLines = headerLines.slice(1);
  const nextHeader = [
    webvttLine,
    `X-TIMESTAMP-MAP=LOCAL:${targetLocal},MPEGTS:${targetMpegts}`,
    ...remainingHeaderLines,
  ].join("\n");

  if (!sepMatch) return nextHeader;
  return `${nextHeader}\n\n${vtt.slice(sepMatch.index + sepMatch[0].length)}`;
}

interface ParsedVttCue {
  start: number;
  end: number;
  block: string;
}

interface ParsedVttIndex {
  headerBlock: string;
  preambleBlocks: string[];
  cues: ParsedVttCue[];
  maxCueDuration: number;
  sortedByStart: boolean;
}

const MAX_PARSED_VTT_INDEX_ENTRIES = 40;
const parsedVttIndexCache = new Map<string, ParsedVttIndex>();

function getParsedVttIndex(vtt: string): ParsedVttIndex {
  const cached = parsedVttIndexCache.get(vtt);
  if (cached) {
    parsedVttIndexCache.delete(vtt);
    parsedVttIndexCache.set(vtt, cached);
    return cached;
  }

  let normalized = vtt.charCodeAt(0) === 0xfeff ? vtt.slice(1) : vtt;
  if (normalized.includes("\r")) {
    normalized = normalized.replace(/\r\n|\r/g, "\n");
  }

  const rawBlocks = normalized.split(/\n[ \t]*\n/);
  const firstTrimmed = (rawBlocks[0] ?? "").trim();
  const hasWebvttHeader = /^WEBVTT/i.test(firstTrimmed);
  const headerBlock = hasWebvttHeader ? firstTrimmed : "WEBVTT";
  const bodyBlocks = hasWebvttHeader ? rawBlocks.slice(1) : rawBlocks;

  const preambleBlocks: string[] = [];
  const cues: ParsedVttCue[] = [];
  let maxCueDuration = 0;
  let sortedByStart = true;
  let prevStart = -Infinity;

  for (const rawBlock of bodyBlocks) {
    const trimmed = rawBlock.trim();
    if (!trimmed) continue;

    const lines = trimmed.split("\n");
    let firstNonEmpty: string | null = null;
    let timing: CueTimingLine | null = null;

    for (const line of lines) {
      if (line.trim() === "") continue;
      if (firstNonEmpty === null) {
        firstNonEmpty = line;
        if (/^(STYLE|REGION)\b/i.test(firstNonEmpty)) {
          preambleBlocks.push(trimmed);
          break;
        }
        if (/^NOTE\b/i.test(firstNonEmpty)) {
          break;
        }
      }
      const parsed = parseCueTimingLine(line);
      if (parsed) {
        timing = parsed;
        break;
      }
    }

    if (!timing) continue;

    if (timing.start < prevStart) {
      sortedByStart = false;
    }
    prevStart = timing.start;
    const dur = timing.end - timing.start;
    if (dur > maxCueDuration) {
      maxCueDuration = dur;
    }
    cues.push({
      start: timing.start,
      end: timing.end,
      block: trimmed,
    });
  }

  const index: ParsedVttIndex = {
    headerBlock,
    preambleBlocks,
    cues,
    maxCueDuration,
    sortedByStart,
  };

  if (parsedVttIndexCache.size >= MAX_PARSED_VTT_INDEX_ENTRIES) {
    const oldestKey = parsedVttIndexCache.keys().next().value;
    if (oldestKey !== undefined) {
      parsedVttIndexCache.delete(oldestKey);
    }
  }
  parsedVttIndexCache.set(vtt, index);
  return index;
}

/**
 * Slices a WebVTT document to cues overlapping `[startSec, endSec)` while
 * preserving the `WEBVTT` + `X-TIMESTAMP-MAP` header and any `STYLE`/`REGION` blocks.
 */
export function sliceVttSegment(
  vtt: string,
  startSec: number,
  endSec?: number,
  options?: { ensureTimestampMap?: boolean; mpegts?: number },
): string {
  const index = getParsedVttIndex(vtt);
  const headerBlock = options?.ensureTimestampMap
    ? applyVttTimestampMap(index.headerBlock, options.mpegts)
    : index.headerBlock;

  const matchedBlocks: string[] = [];
  const { cues } = index;

  if (index.sortedByStart && cues.length > 0) {
    const searchStart = startSec - index.maxCueDuration - 1e-3;
    let lo = 0;
    let hi = cues.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cues[mid]!.start < searchStart) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    for (let i = lo; i < cues.length; i++) {
      const cue = cues[i]!;
      if (endSec !== undefined && cue.start >= endSec) break;
      const overlapsStart =
        cue.end > startSec ||
        (cue.start === cue.end && cue.start >= startSec);
      if (overlapsStart) {
        matchedBlocks.push(cue.block);
      }
    }
  } else {
    for (const cue of cues) {
      const overlapsStart =
        cue.end > startSec ||
        (cue.start === cue.end && cue.start >= startSec);
      const overlapsEnd = endSec === undefined || cue.start < endSec;
      if (overlapsStart && overlapsEnd) {
        matchedBlocks.push(cue.block);
      }
    }
  }

  if (index.preambleBlocks.length === 0 && matchedBlocks.length === 0) {
    return `${headerBlock}\n\n`;
  }

  return `${[headerBlock, ...index.preambleBlocks, ...matchedBlocks].join("\n\n")}\n`;
}

/**
 * Computes which configured languages are still missing from a candidate
 * set ("*" allowed-list disables the fill — every language vdrk knows is
 * already welcome, there is no finite per-language list to fill from).
 */
export function missingLanguages(
  allowed: string[] | "*",
  existing: ReadonlyArray<{ language?: string; label?: string }>,
): string[] {
  if (allowed === "*") return [];
  const found = new Set<string>();
  for (const c of existing) {
    const rawLang = (c.language || "").trim().toLowerCase();
    if (rawLang) {
      found.add(rawLang);
      const canon = canonicalizeLanguageCode(rawLang);
      if (canon) found.add(canon);
    } else if (c.label) {
      const fromLabel = matchKnownLanguage(c.label);
      if (fromLabel) found.add(fromLabel);
    }
  }
  return allowed.filter((l) => {
    const lower = l.toLowerCase();
    const canon = canonicalizeLanguageCode(lower) || lower;
    return !found.has(canon) && !found.has(lower);
  });
}

/**
 * Keeps only tracks in the configured language codes ("*" = keep all).
 * An empty list is treated as "*" so a typo in the config cannot silently
 * disable subtitles altogether.
 */
export function filterTracksByLanguages(
  tracks: SubtitleTrack[],
  allowed: string[] | "*",
): SubtitleTrack[] {
  if (allowed === "*" || allowed.length === 0) return tracks;
  const set = new Set(
    allowed.map((l) => canonicalizeLanguageCode(l) || l.toLowerCase()),
  );
  return tracks.filter((t) => {
    const canon = canonicalizeLanguageCode(t.language);
    return (canon && set.has(canon)) || set.has(t.language.toLowerCase());
  });
}

/**
 * Normalizes an array of raw subtitle candidates:
 * - Deduplicates identical URLs
 * - Infers metadata
 * - Ensures exactly one default track (follows `preferredLanguages` order, else first track)
 */
export function normalizeSubtitleTracks(
  candidates: RawSubtitleCandidate[],
  requestOrigin: string,
  pageUrl?: string,
  preferredLanguages: readonly string[] = ["vi", "en"],
  getCachedQuality?: (url: string) => SubtitleContentQuality | undefined,
): SubtitleTrack[] {
  const seenUrls = new Set<string>();
  const uniqueCandidates: RawSubtitleCandidate[] = [];

  for (const c of candidates) {
    if (!c.url || !c.url.startsWith("http")) continue;
    // Normalize URL key (ignore trailing query if same endpoint)
    const cleanUrl = c.url.trim();
    if (!seenUrls.has(cleanUrl)) {
      seenUrls.add(cleanUrl);
      uniqueCandidates.push(c);
    }
  }

  const tracks = uniqueCandidates.map((c, i) => {
    const track = inferSubtitleMetadata(c, i, requestOrigin, pageUrl);
    const quality = getCachedQuality?.(c.url);
    if (quality && !quality.isAcceptable) {
      if (quality.issues.includes("wrong_language") && !/\(EN|Sai ngôn ngữ\)/i.test(track.label)) {
        track.label = `${track.label} (EN/Lỗi ngôn ngữ)`;
      } else if (quality.issues.includes("untranslated_leak") && !/\(Thiếu|Dịch lỗi\)/i.test(track.label)) {
        track.label = `${track.label} (Thiếu/Lẫn EN)`;
      }
    }
    return track;
  });

  if (tracks.length === 0) return [];

  const isWrongLang = (track: SubtitleTrack): boolean =>
    Boolean(getCachedQuality?.(track.url)?.issues.includes("wrong_language"));

  // Always prefer the configured priority order (e.g. "vi,en" / SUBTITLE_DEFAULT_LANGUAGE)
  // over upstream `default` flags, which commonly mark English as default even when a
  // higher-priority track (like Vietnamese) is present. Skip wrong-language tracks if a valid track exists.
  let chosenDefault: SubtitleTrack | undefined;
  const pickFromPool = (pool: SubtitleTrack[]): SubtitleTrack | undefined => {
    for (const lang of preferredLanguages) {
      const targetCode = canonicalizeLanguageCode(lang);
      if (!targetCode) continue;
      const matches = pool.filter(
        (t) => canonicalizeLanguageCode(t.language) === targetCode,
      );
      if (matches.length > 0) {
        return (
          matches.find(
            (t) => t.default && !isMachineTranslatedSubtitleUrl(t.url),
          ) ||
          matches.find((t) => !isMachineTranslatedSubtitleUrl(t.url)) ||
          matches.find((t) => t.default) ||
          matches[0]
        );
      }
    }
    return undefined;
  };
  const validTracks = tracks.filter((t) => !isWrongLang(t));
  chosenDefault =
    pickFromPool(validTracks) ||
    validTracks.find((t) => t.default) ||
    validTracks[0] ||
    pickFromPool(tracks);
  if (!chosenDefault) {
    chosenDefault = tracks.find((t) => t.default) || tracks[0];
  }
  for (const t of tracks) {
    t.default = t === chosenDefault;
  }

  return tracks;
}

/**
 * Extracts the approximate total media duration (in seconds) from the last cue timestamp in WebVTT / SRT content.
 */
export function extractDurationFromVtt(content: string): number {
  if (!content) return 0;
  let maxEndSec = 0;
  const matches = content.matchAll(
    /(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})/g,
  );
  for (const m of matches) {
    const h = m[5] ? parseInt(m[5], 10) : 0;
    const min = parseInt(m[6] ?? "0", 10);
    const s = parseInt(m[7] ?? "0", 10);
    const ms = parseInt(m[8] ?? "0", 10);
    const endSec = h * 3600 + min * 60 + s + ms / 1000;
    if (endSec > maxEndSec) {
      maxEndSec = endSec;
    }
  }
  return maxEndSec > 0 ? Math.ceil(maxEndSec + 15) : 0;
}

export type SubtitleQualityIssue =
  | "too_few_cues"
  | "short_coverage"
  | "wrong_language"
  | "untranslated_leak"
  | "stiff_machine_pronouns"
  | "mojibake_or_garbled"
  | "ad_spam";

export interface SubtitleContentQuality {
  /** Overall quality score (0..100). Values below 55 indicate poor/mismatched subtitles. */
  score: number;
  cueCount: number;
  durationSec: number;
  issues: SubtitleQualityIssue[];
  isAcceptable: boolean;
}

const VI_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ENGLISH_STOPWORDS_RE =
  /\b(?:the|you|are|this|that|what|with|have|they|from|your|there|here|know|just|like|about|would|could|should|will|were|been|don't|can't|didn't|i'm|it's|we're)\b/gi;
const GARBLED_MOJIBAKE_RE =
  /\uFFFD|Ã¡|Ã©|Ã³|Ãº|Ã­|Ã¨|Ã¬|Ã²|Ã¹|Ã¢|Ãª|Ã´|Ä‘|Æ°|Æ¡|á»|áº|[ØÙ][\u0080-\u00BF]|\{\\(?:[Aa][Nn]\d|[Pp][Oo][Ss]|[Mm][Oo][Vv][Ee])/;
const URL_SPAM_RE = /\b(?:https?:\/\/|t\.me\/|www\.)\S+/i;

const VI_MT_PHRASE_RE =
  /(?<![\p{L}\p{N}_])(?:của bạn|cho bạn|với bạn|tới bạn|về bạn|vì bạn|từ bạn|đến bạn|tin bạn|yêu bạn|nhớ bạn|ghét bạn|hỏi bạn|nói với bạn|hứa với bạn|nói chuyện với bạn|xin lỗi bạn|cảm ơn bạn|chào bạn|tạm biệt bạn|chúc bạn|mời bạn|giúp bạn|đợi bạn|gặp bạn|bạn có ổn không|bạn có sao không|bạn đang làm gì|bạn muốn gì|bạn nghĩ sao|bạn biết không|bạn biết đấy|bạn hiểu không|bạn phải|bạn cần|bạn nên|bạn không thể|bạn đã|bạn sẽ|làm ơn đi bạn|này bạn)(?![\p{L}\p{N}_])/iu;
const VI_NOUN_BAN_EXCLUDE_RE =
  /(?:(?<![\p{L}\p{N}_])(?:các|những|người|tình|làm|kết)\s+bạn(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])bạn\s+(?:bè|thân|gái|trai|học|cùng|đồng|đời)(?![\p{L}\p{N}_]))/igu;
const VI_DIRECT_BAN_RE = /(?<![\p{L}\p{N}_])bạn(?![\p{L}\p{N}_])/iu;
const VI_TOI_RE = /(?<![\p{L}\p{N}_])tôi(?![\p{L}\p{N}_])/iu;
const VI_NATURAL_PRONOUN_RE =
  /(?<![\p{L}\p{N}_])(?:anh|em|mình|cậu|tớ|mày|tao|ta|ngươi|chàng|nàng|huynh|đệ|muội|tỷ|thiếp|thầy|trò|chị|bố|mẹ|ba|má|con|cháu|cụ|bác|chú|thím|dì|dượng|hắn|gã)(?![\p{L}\p{N}_])/iu;

/**
 * Scores the actual dialogue content of a WebVTT subtitle file to catch
 * wrong-language tracks (e.g. English body labeled "vi"), untranslated lines,
 * stiff machine-translated pronouns ("tôi"/"bạn"), mojibake, ad spam, and
 * truncated/incomplete episode tracks.
 */
export function assessSubtitleContentQuality(
  vttText: string,
  expectedLang?: string,
  opts?: { videoDurationSec?: number },
): SubtitleContentQuality {
  if (!vttText) {
    return {
      score: 0,
      cueCount: 0,
      durationSec: 0,
      issues: ["too_few_cues"],
      isAcceptable: false,
    };
  }

  const lines = vttText.split(/\r?\n/);
  let cueCount = 0;
  let lastCueEndSec = 0;
  let inCueBody = false;
  let currentCueLines: string[] = [];
  const cueTexts: string[] = [];

  const flushCue = () => {
    if (currentCueLines.length > 0) {
      const joined = currentCueLines.join(" ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (joined) cueTexts.push(joined);
      currentCueLines = [];
    }
    inCueBody = false;
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    const timing = parseCueTimingLine(trimmed);
    if (timing) {
      flushCue();
      if (timing.end > timing.start) {
        cueCount++;
        if (timing.end > lastCueEndSec) lastCueEndSec = timing.end;
        inCueBody = true;
      }
      continue;
    }
    if (trimmed === "") {
      flushCue();
      continue;
    }
    if (inCueBody) {
      currentCueLines.push(trimmed);
    }
  }
  flushCue();

  const durationSec = Math.round(lastCueEndSec);
  const issues: SubtitleQualityIssue[] = [];
  let score = 100;

  if (cueCount === 0) {
    return {
      score: 0,
      cueCount: 0,
      durationSec: 0,
      issues: ["too_few_cues"],
      isAcceptable: false,
    };
  }

  const videoDurationSec = opts?.videoDurationSec ?? 0;
  if (videoDurationSec >= 600) {
    if (cueCount < 40) {
      issues.push("too_few_cues");
      score -= 50;
    } else if (lastCueEndSec > 0 && lastCueEndSec < videoDurationSec * 0.45) {
      issues.push("short_coverage");
      score -= 50;
    }
  }

  const textCount = cueTexts.length;
  if (textCount >= 5) {
    let garbledCues = 0;
    let spamCues = 0;
    for (const txt of cueTexts) {
      if (GARBLED_MOJIBAKE_RE.test(txt)) garbledCues++;
      if (URL_SPAM_RE.test(txt) || isSubtitleAd(txt)) spamCues++;
    }
    if (garbledCues >= 2 && garbledCues / textCount >= 0.1) {
      issues.push("mojibake_or_garbled");
      score -= 50;
    }
    if (textCount >= 10 && spamCues >= 2 && spamCues / textCount >= 0.15) {
      issues.push("ad_spam");
      score -= 45;
    }
  }

  const canonLang = canonicalizeLanguageCode(expectedLang || "");
  let totalLetters = 0;
  let totalLatinAscii = 0;
  for (const txt of cueTexts) {
    for (const ch of txt) {
      const code = ch.charCodeAt(0);
      if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
        totalLetters++;
        totalLatinAscii++;
      } else if (code >= 128 && /\p{L}/u.test(ch)) {
        totalLetters++;
      }
    }
  }

  if (textCount >= 20 && totalLetters >= 200) {
    if (canonLang === "vi") {
      let viDiacriticCues = 0;
      let englishLeakCues = 0;
      let mtPhraseCues = 0;
      let directBanCues = 0;
      let toiCues = 0;
      let naturalPronounCues = 0;

      for (const txt of cueTexts) {
        const hasVi = VI_DIACRITIC_RE.test(txt);
        if (hasVi) {
          viDiacriticCues++;
        } else {
          const enMatches = txt.match(ENGLISH_STOPWORDS_RE);
          if (enMatches && enMatches.length >= 2) {
            englishLeakCues++;
          }
        }

        if (VI_MT_PHRASE_RE.test(txt)) mtPhraseCues++;
        const withoutNounBan = txt.replace(VI_NOUN_BAN_EXCLUDE_RE, " ");
        if (VI_DIRECT_BAN_RE.test(withoutNounBan)) directBanCues++;
        if (VI_TOI_RE.test(txt)) toiCues++;
        if (VI_NATURAL_PRONOUN_RE.test(txt)) naturalPronounCues++;
      }

      const viLineRatio = viDiacriticCues / textCount;
      const latinShare = totalLatinAscii / totalLetters;
      const enLeakRatio = englishLeakCues / textCount;

      if (
        (viLineRatio < 0.2 && latinShare >= 0.5) ||
        (viLineRatio < 0.35 && enLeakRatio >= 0.35)
      ) {
        issues.push("wrong_language");
        score -= 75;
      } else if (viLineRatio < 0.48 || enLeakRatio >= 0.12) {
        issues.push("untranslated_leak");
        score -= 50;
      }

      const mtPhraseRatio = mtPhraseCues / textCount;
      const directBanRatio = directBanCues / textCount;
      const toiRatio = toiCues / textCount;
      const naturalRatio = naturalPronounCues / textCount;
      if (
        !issues.includes("wrong_language") &&
        (mtPhraseRatio >= 0.08 ||
          (directBanRatio >= 0.14 && naturalRatio < directBanRatio * 0.8) ||
          (toiRatio >= 0.18 && directBanRatio >= 0.1 && naturalRatio < 0.06))
      ) {
        issues.push("stiff_machine_pronouns");
        score -= 50;
      }
    } else if (canonLang === "en") {
      let viDiacriticCues = 0;
      for (const txt of cueTexts) {
        if (VI_DIACRITIC_RE.test(txt)) viDiacriticCues++;
      }
      const nonLatinShare = 1 - totalLatinAscii / totalLetters;
      if (nonLatinShare > 0.35 || viDiacriticCues / textCount >= 0.2) {
        issues.push("wrong_language");
        score -= 75;
      }
    }
  }

  score = Math.max(0, Math.min(100, score));
  const isAcceptable = score >= 55 && issues.length === 0;

  return {
    score,
    cueCount,
    durationSec,
    issues,
    isAcceptable,
  };
}
