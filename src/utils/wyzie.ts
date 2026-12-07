import { TIMEOUTS } from "../config";
import {
  canonicalizeLanguageCode,
  scoreSubtitleRelease,
  type RawSubtitleCandidate,
} from "./subtitles";
import { withTimeoutSignal } from "./http";

/**
 * Wyzie Subtitles (sub.wyzie.io) fallback client. The /search endpoint takes
 * the TMDB id directly and returns DIRECT download links to SRT files —
 * nothing needs to be pre-downloaded or unpacked; the links go straight
 * into the subtitle candidates and /proxy-sub fetches+converts them lazily
 * when a player actually selects the track.
 */

const WYZIE_API_BASE = "https://sub.wyzie.io";

export interface WyzieSubtitle {
  url: string;
  /** Normalized ISO language code, e.g. "en", "vi". */
  language: string;
  format: string;
  release: string;
  backupUrls?: string[];
}

interface WyzieApiEntry {
  url?: string;
  language?: string;
  format?: string;
  release?: string;
  display?: string;
  source?: string;
  isHearingImpaired?: boolean;
  hi?: boolean;
}

/**
 * Queries Wyzie for subtitles of a TMDB title and preserves HTTP status metadata
 * so callers can distinguish transient upstream failures (429/5xx) from an empty result.
 */
export async function fetchWyzieSubtitlesDetailed(
  apiKey: string,
  opts: {
    tmdbId: string;
    season?: number;
    episode?: number;
    languages: string[];
    signal?: AbortSignal;
    targetFps?: number;
  },
): Promise<{ ok: boolean; status: number; subtitles: WyzieSubtitle[] }> {
  const params = new URLSearchParams({ key: apiKey, id: opts.tmdbId });
  if (opts.season) params.set("season", String(opts.season));
  if (opts.episode) params.set("episode", String(opts.episode));
  if (opts.languages.length > 0) {
    params.set("language", opts.languages.join(","));
  }

  const res = await fetch(`${WYZIE_API_BASE}/search?${params}`, {
    headers: { accept: "application/json" },
    signal: withTimeoutSignal(TIMEOUTS.SUBTITLE.WYZIE_API_MS, opts.signal),
  });
  if (!res.ok) return { ok: false, status: res.status, subtitles: [] };

  let body: WyzieApiEntry[];
  try {
    body = (await res.json()) as WyzieApiEntry[];
  } catch {
    return { ok: false, status: 502, subtitles: [] };
  }
  if (!Array.isArray(body)) return { ok: true, status: 200, subtitles: [] };

  const allowed = new Set(
    opts.languages.map((l) => canonicalizeLanguageCode(l)).filter(Boolean),
  );
  const grouped = new Map<
    string,
    Array<{ item: WyzieSubtitle; score: number; order: number }>
  >();

  for (let i = 0; i < body.length; i++) {
    const entry = body[i]!;
    const url = entry.url || "";
    const rawLang = (entry.language || "").trim().toLowerCase();
    const langCode = canonicalizeLanguageCode(rawLang);
    if (!url.startsWith("http") || !langCode) continue;
    if (allowed.size > 0 && !allowed.has(langCode)) continue;

    const format = (entry.format || "srt").toLowerCase();
    if (format !== "srt" && format !== "vtt") continue;

    const release = entry.release || entry.display || "";
    const score = scoreSubtitleRelease({
      release,
      url,
      isHearingImpaired: Boolean(entry.isHearingImpaired || entry.hi),
      isExactLanguage: rawLang === langCode,
      format,
      targetFps: opts.targetFps,
    });

    const list = grouped.get(langCode) ?? [];
    list.push({
      item: { url, language: langCode, format, release },
      score,
      order: i,
    });
    grouped.set(langCode, list);
  }

  const picked: WyzieSubtitle[] = [];
  for (const entries of grouped.values()) {
    entries.sort((a, b) => b.score - a.score || a.order - b.order);
    const best = entries[0]!;
    const backups: string[] = [];
    for (let j = 1; j < entries.length && backups.length < 2; j++) {
      const candidateUrl = entries[j]!.item.url;
      if (candidateUrl !== best.item.url && !backups.includes(candidateUrl)) {
        backups.push(candidateUrl);
      }
    }
    const out: WyzieSubtitle = { ...best.item };
    if (backups.length > 0) {
      out.backupUrls = backups;
    }
    picked.push(out);
  }
  return { ok: true, status: 200, subtitles: picked };
}

/**
 * Queries Wyzie for subtitles of a TMDB title. Scores releases to prefer clean
 * WEB-DL/BluRay dialogue tracks over CAM/TS/Forced/SDH/machine-translated entries,
 * keeps the best track per configured language, and attaches backup URLs.
 */
export async function fetchWyzieSubtitles(
  apiKey: string,
  opts: {
    tmdbId: string;
    season?: number;
    episode?: number;
    languages: string[];
    signal?: AbortSignal;
    targetFps?: number;
  },
): Promise<WyzieSubtitle[]> {
  const { subtitles } = await fetchWyzieSubtitlesDetailed(apiKey, opts);
  return subtitles;
}

/** Maps Wyzie entries to subtitle candidates (URL is used as-is). */
export function wyzieToCandidates(
  subtitles: WyzieSubtitle[],
): RawSubtitleCandidate[] {
  return subtitles
    .filter((s) => s.format === "srt" || s.format === "vtt")
    .map((s) => {
      const candidate: RawSubtitleCandidate = {
        url: s.url,
        language: s.language,
        format: (s.format as "vtt" | "srt") || "srt",
        isDefault: false,
      };
      if (s.backupUrls && s.backupUrls.length > 0) {
        candidate.backupUrls = s.backupUrls;
      }
      return candidate;
    });
}
