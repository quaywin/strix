import { DEFAULT_USER_AGENT } from "../utils/http";
import { isSubdlSubtitleUrl } from "../utils/subdl";
import {
  canonicalizeLanguageCode,
  isVdrkSubtitleUrl,
  isWyzieSubtitleUrl,
  languageDisplayName,
  type RawSubtitleCandidate,
} from "../utils/subtitles";

export const MAX_SUBTITLE_FETCH_BYTES = 10 * 1024 * 1024;
export const HLS_SYNC_SAMPLE_THRESHOLD = 80;
export const HLS_SYNC_SAMPLE_PAIR_COUNT = 30; // 30 adjacent pairs = 60 segments distributed across full film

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

export function candidateLangTag(c: RawSubtitleCandidate): string {
  return `${c.label || ""} ${c.language || ""}`.toLowerCase();
}

export function isExternalSyncUrl(url: string): boolean {
  return isWyzieSubtitleUrl(url) || isSubdlSubtitleUrl(url);
}

export function isPublicExternalSubtitleUrl(url: string): boolean {
  return (
    isVdrkSubtitleUrl(url) ||
    isWyzieSubtitleUrl(url) ||
    isSubdlSubtitleUrl(url)
  );
}

export function isWyzieExpiredError(err: unknown): boolean {
  return /\bHTTP (?:401|403|410)\b/.test(
    err instanceof Error ? err.message : String(err),
  );
}

export function isNativeSubtitleCandidate(c: RawSubtitleCandidate): boolean {
  return (
    !c.isRendition &&
    !isWyzieSubtitleUrl(c.url) &&
    !isSubdlSubtitleUrl(c.url) &&
    !isVdrkSubtitleUrl(c.url)
  );
}

export function isDirectSubtitleCandidate(c: RawSubtitleCandidate): boolean {
  return (
    !c.isRendition &&
    c.format !== "m3u8" &&
    !/\.m3u8($|[?&])/i.test(c.url)
  );
}

export function pickByLanguagePriority(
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

export function countVttCues(vtt: string, limit: number = Infinity): number {
  if (!vtt || /^\s*<(?:!doctype|html)\b/i.test(vtt)) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = vtt.indexOf("-->", pos)) !== -1) {
    count++;
    if (count >= limit) return count;
    pos += 3;
  }
  return count;
}

export function buildRefHeaders(ctx?: SubtitleCalibrationContext): Record<string, string> {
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

export async function readBoundedSubtitleBytes(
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
