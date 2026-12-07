import zlib from "node:zlib";
import { TIMEOUTS } from "../config";
import { withTimeoutSignal } from "./http";
import {
  canonicalizeLanguageCode,
  decodeSubtitleBuffer,
  scoreSubtitleRelease,
  type RawSubtitleCandidate,
} from "./subtitles";

/**
 * Subdl Subtitles (api.subdl.com) fallback client.
 * Provides high-quality subtitles (especially for Vietnamese and English)
 * indexed by TMDB ID, season, and episode. Downloads are served as zip archives
 * and unpacked on-the-fly by Strix's /proxy-sub endpoint.
 */

const SUBDL_API_BASE = "https://api.subdl.com/api/v1";
const SUBDL_DL_BASE = "https://dl.subdl.com";
export const MAX_ZIP_SUBTITLE_BYTES = 10 * 1024 * 1024;

export interface SubdlSubtitle {
  url: string;
  language: string;
  format: string;
  release: string;
  episode?: number;
  backupUrls?: string[];
}

export interface SubdlApiRawEntry {
  release_name?: string;
  name?: string;
  releases?: string[];
  author?: string;
  comment?: string;
  hi?: boolean;
  lang?: string;
  language?: string;
  url?: string;
  season?: number | null;
  episode?: number | null;
  full_season?: boolean;
}

export interface SubdlApiResponse {
  status?: boolean;
  subtitles?: SubdlApiRawEntry[];
  error?: string;
}

/**
 * Checks if the given URL is a Subdl subtitle download link.
 */
export function isSubdlSubtitleUrl(url: string): boolean {
  return /subdl\.com/i.test(url) || /api_key=subdl_/i.test(url);
}

/**
 * Normalizes language codes from Subdl entries (e.g. "VI" -> "vi", "Portuguese" -> "pt", "Chinese" -> "zh").
 */
export function normalizeSubdlLang(entry: SubdlApiRawEntry): string {
  return (
    canonicalizeLanguageCode(entry.language) ||
    canonicalizeLanguageCode(entry.lang)
  );
}

interface ZipEntryMeta {
  name: string;
  method: number;
  compSize: number;
  dataOffset: number;
}

function parseCentralDirectoryEntries(buffer: Buffer): ZipEntryMeta[] | null {
  if (buffer.length < 22) return null;
  const minPos = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minPos; i--) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return null;

  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) return null;

  const entries: ZipEntryMeta[] = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (pos + 46 <= cdEnd) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) break; // PK\x01\x02
    const method = buffer.readUInt16LE(pos + 10);
    const compSize = buffer.readUInt32LE(pos + 20);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > cdEnd) break;

    const fileName = buffer.toString("utf8", pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    if (
      !fileName.startsWith("__MACOSX/") &&
      /\.(srt|vtt)$/i.test(fileName) &&
      localHeaderOffset + 30 <= buffer.length &&
      buffer.readUInt32LE(localHeaderOffset) === 0x04034b50
    ) {
      const lhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const lhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataOffset = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      if (dataOffset + compSize <= buffer.length) {
        entries.push({ name: fileName, method, compSize, dataOffset });
      }
    }
  }

  return entries;
}

function parseLocalHeaderEntries(buffer: Buffer): ZipEntryMeta[] {
  let offset = 0;
  const entries: ZipEntryMeta[] = [];

  while (offset + 30 <= buffer.length) {
    if (buffer.readUInt32LE(offset) !== 0x04034b50) break; // PK\x03\x04
    const flags = buffer.readUInt16LE(offset + 6);
    const compMethod = buffer.readUInt16LE(offset + 8);
    const compSize = buffer.readUInt32LE(offset + 18);
    const fileNameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    if (offset + 30 + fileNameLen > buffer.length) break;

    const fileName = buffer.toString(
      "utf8",
      offset + 30,
      offset + 30 + fileNameLen,
    );
    const dataOffset = offset + 30 + fileNameLen + extraLen;
    if ((flags & 0x08) !== 0 && compSize === 0) break;
    if (dataOffset + compSize > buffer.length) break;

    if (!fileName.startsWith("__MACOSX/") && /\.(srt|vtt)$/i.test(fileName)) {
      entries.push({
        name: fileName,
        method: compMethod,
        compSize,
        dataOffset,
      });
    }
    offset = dataOffset + compSize;
  }

  return entries;
}

/**
 * Extracts a WebVTT or SRT text from a Subdl zip archive buffer in memory.
 * Parses Central Directory first (correctly supporting Data Descriptor flags
 * where Local Header has compSize=0), falls back to sequential Local Headers,
 * guards against zip-bombs, and auto-detects UTF-16/UTF-8/Windows-125x encodings.
 */
export function extractSubtitleFromZip(
  buffer: Buffer,
  targetEpisode?: number,
  langHint?: string,
): string | null {
  const cdEntries = parseCentralDirectoryEntries(buffer);
  const entries =
    cdEntries && cdEntries.length > 0
      ? cdEntries
      : parseLocalHeaderEntries(buffer);

  if (entries.length === 0) return null;

  let picked = entries[0]!;
  if (entries.length > 1) {
    let pool = entries;
    if (targetEpisode !== undefined) {
      const ep = String(targetEpisode);
      const ep2 = ep.padStart(2, "0");
      const epRegex = new RegExp(
        `(?:s\\d+e0*${ep}|e0*${ep}|\\b${ep2}\\b|episode\\s*0*${ep})`,
        "i",
      );
      const epMatches = entries.filter((e) => epRegex.test(e.name));
      if (epMatches.length > 0) pool = epMatches;
    }

    picked = pool
      .slice()
      .sort((a, b) => {
        const scoreA =
          scoreSubtitleRelease({ release: a.name, format: "srt" }) +
          (a.compSize >= 1000 ? 15 : 0);
        const scoreB =
          scoreSubtitleRelease({ release: b.name, format: "srt" }) +
          (b.compSize >= 1000 ? 15 : 0);
        return scoreB - scoreA || b.compSize - a.compSize;
      })[0]!;
  }

  if (picked.dataOffset + picked.compSize > buffer.length) return null;
  const raw = buffer.subarray(
    picked.dataOffset,
    picked.dataOffset + picked.compSize,
  );

  if (picked.method === 8) {
    try {
      const inflated = zlib.inflateRawSync(raw, {
        maxOutputLength: MAX_ZIP_SUBTITLE_BYTES,
      });
      return decodeSubtitleBuffer(inflated, langHint);
    } catch {
      return null;
    }
  } else if (picked.method === 0) {
    if (raw.length > MAX_ZIP_SUBTITLE_BYTES) return null;
    return decodeSubtitleBuffer(raw, langHint);
  }
  return null;
}

/**
 * Queries Subdl for subtitles of a TMDB title.
 * Prioritizes exact episode matches for TV series, and canonical language matches.
 */
export async function fetchSubdlSubtitles(
  apiKey: string,
  opts: {
    tmdbId: string;
    kind?: "movie" | "tv";
    season?: number;
    episode?: number;
    languages: string[];
    signal?: AbortSignal;
    targetFps?: number;
  },
): Promise<{ ok: boolean; status: number; subtitles: SubdlSubtitle[] }> {
  if (!apiKey) return { ok: false, status: 400, subtitles: [] };

  const isTv = opts.kind === "tv" || Boolean(opts.season || opts.episode);
  const type = isTv ? "tv" : "movie";

  const params = new URLSearchParams({
    api_key: apiKey,
    tmdb_id: opts.tmdbId,
    type,
  });
  if (opts.season) params.set("season_number", String(opts.season));
  if (opts.episode) params.set("episode_number", String(opts.episode));
  if (opts.languages.length > 0) {
    params.set("languages", opts.languages.join(","));
  }

  const combinedSignal = withTimeoutSignal(
    TIMEOUTS.SUBTITLE.SUBDL_API_MS,
    opts.signal,
  );

  let res: Response;
  try {
    res = await fetch(`${SUBDL_API_BASE}/subtitles?${params}`, {
      headers: { accept: "application/json" },
      signal: combinedSignal,
    });
  } catch {
    return { ok: false, status: 0, subtitles: [] };
  }

  if (!res.ok) {
    return { ok: false, status: res.status, subtitles: [] };
  }

  let body: SubdlApiResponse;
  try {
    body = (await res.json()) as SubdlApiResponse;
  } catch {
    return { ok: false, status: 502, subtitles: [] };
  }

  const entries = body.subtitles;
  if (!Array.isArray(entries)) {
    return { ok: true, status: 200, subtitles: [] };
  }

  const allowed = new Set(
    opts.languages.map((l) => canonicalizeLanguageCode(l)).filter(Boolean),
  );
  const grouped = new Map<
    string,
    Array<{ item: SubdlSubtitle; score: number; order: number }>
  >();

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const rawPath = entry.url || "";
    if (!rawPath) continue;
    const langCode = normalizeSubdlLang(entry);
    if (!langCode || (allowed.size > 0 && !allowed.has(langCode))) continue;

    // Build absolute download URL with episode hint
    let fullUrl = rawPath.startsWith("http")
      ? rawPath
      : `${SUBDL_DL_BASE}${rawPath.startsWith("/") ? "" : "/"}${rawPath}`;

    if (opts.episode && !fullUrl.includes("target_ep=")) {
      fullUrl += `${fullUrl.includes("?") ? "&" : "?"}target_ep=${opts.episode}`;
    }

    const combinedRelease = [
      entry.release_name,
      entry.name,
      ...(entry.releases || []),
      entry.comment,
    ]
      .filter(Boolean)
      .join(" ");

    const score = scoreSubtitleRelease({
      release: combinedRelease,
      url: fullUrl,
      isHearingImpaired: Boolean(entry.hi),
      isExactLanguage: true,
      isExactEpisode: Boolean(
        opts.episode && entry.episode === opts.episode && !entry.full_season,
      ),
      isFullSeason: Boolean(entry.full_season),
      format: "srt",
      targetFps: opts.targetFps,
    });

    const list = grouped.get(langCode) ?? [];
    list.push({
      item: {
        url: fullUrl,
        language: langCode,
        format: "zip",
        release: entry.release_name || entry.name || "",
        episode: opts.episode,
      },
      score,
      order: i,
    });
    grouped.set(langCode, list);
  }

  const subtitles: SubdlSubtitle[] = [];
  for (const list of grouped.values()) {
    list.sort((a, b) => b.score - a.score || a.order - b.order);
    const best = list[0]!;
    const backups: string[] = [];
    for (let j = 1; j < list.length && backups.length < 2; j++) {
      const candidateUrl = list[j]!.item.url;
      if (candidateUrl !== best.item.url && !backups.includes(candidateUrl)) {
        backups.push(candidateUrl);
      }
    }
    const picked: SubdlSubtitle = { ...best.item };
    if (backups.length > 0) {
      picked.backupUrls = backups;
    }
    subtitles.push(picked);
  }

  return {
    ok: true,
    status: 200,
    subtitles,
  };
}

/**
 * Maps Subdl subtitles into RawSubtitleCandidate for downstream processing.
 */
export function subdlToCandidates(
  subtitles: SubdlSubtitle[],
): RawSubtitleCandidate[] {
  return subtitles.map((s) => {
    const candidate: RawSubtitleCandidate = {
      url: s.url,
      language: s.language,
      format: "srt",
      isDefault: false,
    };
    if (s.backupUrls && s.backupUrls.length > 0) {
      candidate.backupUrls = s.backupUrls;
    }
    return candidate;
  });
}
