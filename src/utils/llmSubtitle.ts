import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { CONFIG, getGeminiApiKeys, TIMEOUTS } from "../config";
import { logger } from "../logger";
import { withTimeoutSignal } from "./http";
import { Semaphore } from "./semaphore";
import { canonicalizeLanguageCode, parseCueTimingLine } from "./subtitles";

const LLM_SUB_BASE = "https://generativelanguage.googleapis.com/strix-sub";
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const OPENING_BATCH_TARGET = 26;
const OPENING_BATCH_MIN = 20;
const OPENING_BATCH_MAX = 36;
const REGULAR_BATCH_TARGET = 120;
const REGULAR_BATCH_MIN = 95;
const REGULAR_BATCH_MAX = 145;
const RECOVERY_BATCH_SIZE = 45;
const BATCH_CONCURRENCY = 2;
const SCENE_CHUNKING_GAP_SEC = 2.5;
const SCENE_BREAK_GAP_SEC = 8;
const GLOSSARY_MIN_CUES = 60;
const CACHE_SCHEMA_VERSION = "v4";
const MIN_DISK_CACHE_RATIO = 0.98;
const RETRYABLE_STATUSES = new Set([429, 500, 503, 504]);
const ROTATE_KEY_STATUSES = new Set([401, 403, 429]);

interface VttCueSlot {
  startSec: number;
  endSec: number;
  textStartLine: number;
  textEndLine: number;
  rawText: string;
  modelText: string;
  plainText: string;
  skip: boolean;
}

interface ParsedVttLayout {
  lines: string[];
  cues: VttCueSlot[];
}

export interface LlmTranslationResult {
  vtt: string;
  isPartial: boolean;
  segmentComplete?: boolean;
  translatedCues: number;
  totalCues: number;
  fromDiskCache: boolean;
}

export interface TranslateVttOptions {
  targetLang?: string;
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  cacheDir?: string;
  signal?: AbortSignal;
  waitBudgetMs?: number;
  fallbackVtt?: string;
  mediaHint?: string;
  segmentRange?: { startSec: number; endSec?: number };
  onFullReady?: (fullVtt: string) => void;
}

interface InFlightLlmJob {
  fullPromise: Promise<{
    vtt: string;
    translatedCues: number;
    persistedToDisk: boolean;
  } | null>;
  firstBatchReady: Promise<void>;
  isFirstBatchSettled: () => boolean;
  hasRangeCoverage: (startSec: number, endSec?: number) => boolean;
  prioritizeRange: (startSec: number, endSec?: number) => void;
  subscribeBatchDone: (cb: () => void) => () => void;
  getProgressiveSnapshot: () => {
    vtt: string;
    isPartial: boolean;
    translatedCues: number;
  } | null;
}

const inFlightJobs = new Map<string, InFlightLlmJob>();
// Preferred active key index shared across calls so rate-limited keys rotate cleanly.
let activeKeyIdx = 0;

const tmdbHintCache = new Map<string, string | null>();
const tmdbHintInFlight = new Map<string, Promise<string | null>>();

/** Clears cached TMDB media title hints (intended for tests). */
export function clearTmdbMediaHintCache(): void {
  tmdbHintCache.clear();
  tmdbHintInFlight.clear();
  activeKeyIdx = 0;
}

/**
 * Fetches concise canonical title, year, and genres from TMDB (`CONFIG.TMDB_API_KEY`)
 * to enrich Gemini translation prompts when upstream subtitle filenames lack metadata.
 */
export async function fetchTmdbMediaHint(
  embedIdentity?: {
    kind?: "movie" | "tv";
    tmdbId?: string;
  } | null,
  apiKey: string = CONFIG.TMDB_API_KEY,
  signal?: AbortSignal,
): Promise<string | null> {
  const key = apiKey.trim();
  const tmdbId = embedIdentity?.tmdbId;
  if (!key || !tmdbId) return null;
  const kind = embedIdentity?.kind === "tv" ? "tv" : "movie";
  const cacheKey = `${kind}:${tmdbId}:${key.slice(-6)}`;
  if (tmdbHintCache.has(cacheKey)) {
    return tmdbHintCache.get(cacheKey) ?? null;
  }
  const existing = tmdbHintInFlight.get(cacheKey);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    try {
      const isBearer = key.includes(".") || key.startsWith("eyJ");
      const url = new URL(`https://api.themoviedb.org/3/${kind}/${encodeURIComponent(tmdbId)}`);
      url.searchParams.set("language", "en-US");
      if (!isBearer) {
        url.searchParams.set("api_key", key);
      }
      const res = await fetch(url.toString(), {
        headers: isBearer
          ? { Authorization: `Bearer ${key}`, Accept: "application/json" }
          : { Accept: "application/json" },
        signal: withTimeoutSignal(TIMEOUTS.SUBTITLE.TMDB_META_MS, signal),
      });
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        return null;
      }
      const data = (await res.json()) as {
        title?: string;
        name?: string;
        release_date?: string;
        first_air_date?: string;
        genres?: Array<{ name?: string }>;
      };
      const title = (kind === "tv" ? data.name : data.title)?.trim();
      if (!title) return null;
      const dateRaw = kind === "tv" ? data.first_air_date : data.release_date;
      const year = dateRaw?.slice(0, 4);
      const genres = (data.genres || [])
        .map((g) => g?.name?.trim())
        .filter((g): g is string => Boolean(g))
        .slice(0, 3);
      const formatted =
        title +
        (year && /^\d{4}$/.test(year) ? ` (${year})` : "") +
        (genres.length > 0 ? ` [${genres.join(", ")}]` : "");
      if (tmdbHintCache.size >= 500) {
        const oldest = tmdbHintCache.keys().next().value;
        if (oldest) tmdbHintCache.delete(oldest);
      }
      tmdbHintCache.set(cacheKey, formatted);
      return formatted;
    } catch {
      return null;
    } finally {
      tmdbHintInFlight.delete(cacheKey);
    }
  })();

  tmdbHintInFlight.set(cacheKey, task);
  return task;
}

/** Builds a human-readable movie/episode context hint from release or URL metadata. */
export function formatSubtitleMediaHint(
  release?: string,
  embedIdentity?: {
    kind?: "movie" | "tv";
    tmdbId?: string;
    season?: number;
    episode?: number;
  } | null,
): string | undefined {
  const parts: string[] = [];
  if (release) {
    const cleaned = release
      .replace(/\.(?:srt|vtt|zip|mkv|mp4)$/i, "")
      .replace(/[._]+/g, " ")
      .replace(
        /\b(?:2160p|1080p|720p|480p|web-?dl|webrip|bluray|blu-ray|bdrip|brrip|hdtv|pcok|nf|amzn|dsnp|atvp|hmax|x264|x265|hevc|h\.?264|h\.?265|ddp?5\.?1|aac|ac3|atmos).*$/i,
        "",
      )
      .trim();
    if (cleaned.length >= 3) parts.push(cleaned);
  }
  if (embedIdentity?.tmdbId) {
    const epTag =
      embedIdentity.season && embedIdentity.episode
        ? ` S${String(embedIdentity.season).padStart(2, "0")}E${String(embedIdentity.episode).padStart(2, "0")}`
        : "";
    if (!parts.some((p) => epTag && p.toUpperCase().includes(epTag.trim()))) {
      parts.push(
        `${embedIdentity.kind === "tv" ? "TV" : "Movie"}${epTag} (TMDB ${embedIdentity.tmdbId})`,
      );
    }
  }
  return parts.length > 0 ? parts.join(" | ") : undefined;
}

/** Builds an internal virtual URL for on-demand Gemini subtitle translation. */
export function buildLlmSubtitleUrl(
  srcUrl: string,
  targetLang: string = "vi",
): string {
  const params = new URLSearchParams({
    target: canonicalizeLanguageCode(targetLang) || "vi",
    src: srcUrl,
  });
  return `${LLM_SUB_BASE}?${params.toString()}`;
}

/** True when a subtitle URL points to Strix's on-demand Gemini translator. */
export function isLlmSubtitleUrl(url: string): boolean {
  return url.startsWith(`${LLM_SUB_BASE}?`) || url === LLM_SUB_BASE;
}

/** Extracts source English URL and target language from an LLM subtitle URL. */
export function parseLlmSubtitleUrl(
  url: string,
): { srcUrl: string; targetLang: string } | null {
  if (!isLlmSubtitleUrl(url)) return null;
  try {
    const u = new URL(url);
    const srcUrl = u.searchParams.get("src") || "";
    const targetLang =
      canonicalizeLanguageCode(u.searchParams.get("target") || "vi") || "vi";
    if (!srcUrl.startsWith("http")) return null;
    return { srcUrl, targetLang };
  } catch {
    return null;
  }
}

function sanitizeCueTextForModel(rawText: string): string {
  // Keep <i>...</i> tags (narrator, off-screen TV/phone voice, internal monologue)
  // while stripping noisy WebVTT class/voice styling tags to save tokens.
  return rawText
    .replace(/<(?!\/?i\b)[^>]+>/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function sanitizeTranslatedCueForVtt(raw: string): string {
  // WebVTT spec forbids blank lines and literal "-->" inside a cue payload.
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .replace(/-->/g, "→")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  let joined = lines.join("\n");
  const openCount = (joined.match(/<i>/gi) || []).length;
  const closeCount = (joined.match(/<\/i>/gi) || []).length;
  if (openCount > closeCount) {
    joined += "</i>".repeat(openCount - closeCount);
  } else if (closeCount > openCount) {
    let extra = closeCount - openCount;
    joined = joined.replace(/<\/i>/gi, (m) => (extra-- > 0 ? "" : m));
  }
  return joined.trim();
}

function parseVttCueLayout(vttText: string): ParsedVttLayout {
  const normalized = vttText.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const cues: VttCueSlot[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const timing = parseCueTimingLine(line.trim());
    if (!timing) {
      i++;
      continue;
    }
    const textStartLine = i + 1;
    let textEndLine = textStartLine;
    while (textEndLine < lines.length && lines[textEndLine]!.trim() !== "") {
      textEndLine++;
    }
    if (textEndLine > textStartLine) {
      const rawText = lines.slice(textStartLine, textEndLine).join("\n");
      const modelText = sanitizeCueTextForModel(rawText);
      const plainText = rawText.replace(/<\/?[^>]+>/g, "").trim();
      const isNonVerbalOnly =
        !plainText ||
        !/\p{L}/u.test(plainText) ||
        /^[\s\-–—♪♫#*.,!?()[\]~]+$/u.test(plainText);
      cues.push({
        startSec: timing.start,
        endSec: timing.end,
        textStartLine,
        textEndLine,
        rawText,
        modelText,
        plainText,
        skip: isNonVerbalOnly,
      });
    }
    i = textEndLine + 1;
  }

  return { lines, cues };
}

/**
 * Groups translatable cues into batches aligned to scene pauses (>=2.5s silence) or
 * sentence boundaries near the target batch size (~45 opening, ~150 subsequent),
 * cutting API calls roughly in half while keeping conversations intact inside each batch.
 */
export function splitIntoSceneBatches(
  cues: readonly VttCueSlot[],
  translatableIndices: readonly number[],
): number[][] {
  const batches: number[][] = [];
  let pos = 0;

  while (pos < translatableIndices.length) {
    const isOpening = pos === 0;
    const minSize = isOpening ? OPENING_BATCH_MIN : REGULAR_BATCH_MIN;
    const targetSize = isOpening ? OPENING_BATCH_TARGET : REGULAR_BATCH_TARGET;
    const maxSize = isOpening ? OPENING_BATCH_MAX : REGULAR_BATCH_MAX;

    const remaining = translatableIndices.length - pos;
    if (remaining <= maxSize) {
      batches.push(translatableIndices.slice(pos));
      break;
    }

    let minEnd = pos + minSize;
    const maxEnd = Math.min(translatableIndices.length - 1, pos + maxSize);
    if (isOpening) {
      let endOfFirstMin = minEnd;
      while (
        endOfFirstMin < maxEnd &&
        cues[translatableIndices[endOfFirstMin]!]!.startSec <= 60
      ) {
        endOfFirstMin++;
      }
      minEnd = Math.min(maxEnd, Math.max(minEnd, endOfFirstMin));
    }
    const targetEnd = Math.max(minEnd, Math.min(maxEnd, pos + targetSize));

    let bestEnd = targetEnd;
    let bestScore = -Infinity;

    for (let k = minEnd; k <= maxEnd; k++) {
      const prevCue = cues[translatableIndices[k - 1]!]!;
      const nextCue = cues[translatableIndices[k]!]!;
      const gapSec = nextCue.startSec - prevCue.endSec;
      const distPenalty = Math.abs(k - targetEnd) * 0.4;

      let score = -distPenalty;
      if (gapSec >= SCENE_CHUNKING_GAP_SEC) {
        score += 40 + Math.min(30, gapSec * 2);
      } else if (/[.!?…"”)\]]$/.test(prevCue.plainText)) {
        score += 18;
      }

      if (score > bestScore) {
        bestScore = score;
        bestEnd = k;
      }
    }

    batches.push(translatableIndices.slice(pos, bestEnd));
    pos = bestEnd;
  }

  return batches;
}

function rebuildVtt(
  layout: ParsedVttLayout,
  translations: ReadonlyArray<string | undefined>,
  fallbackMap?: ReadonlyArray<string | undefined>,
): string {
  const outLines: string[] = [];
  let cursor = 0;

  for (let c = 0; c < layout.cues.length; c++) {
    const cue = layout.cues[c]!;
    while (cursor < cue.textStartLine) {
      outLines.push(layout.lines[cursor]!);
      cursor++;
    }
    const replacement = translations[c] ?? fallbackMap?.[c] ?? cue.rawText;
    outLines.push(replacement);
    cursor = cue.textEndLine;
  }
  while (cursor < layout.lines.length) {
    outLines.push(layout.lines[cursor]!);
    cursor++;
  }

  return outLines.join("\n");
}

function computeCacheHash(
  layout: ParsedVttLayout,
  targetLang: string,
  model: string,
): string {
  const h = createHash("sha256");
  h.update(`${CACHE_SCHEMA_VERSION}|${targetLang}|${model}|`);
  for (const cue of layout.cues) {
    h.update(cue.plainText);
    h.update("\n");
  }
  return h.digest("hex").slice(0, 24);
}

async function readDiskCache(
  cacheDir: string,
  key: string,
): Promise<string | null> {
  if (!cacheDir) return null;
  try {
    const filePath = path.join(cacheDir, `${key}.vtt`);
    const content = await readFile(filePath, "utf8");
    return content.includes("-->") ? content : null;
  } catch {
    return null;
  }
}

async function writeDiskCache(
  cacheDir: string,
  key: string,
  vtt: string,
): Promise<void> {
  if (!cacheDir || !vtt.includes("-->")) return;
  try {
    await mkdir(cacheDir, { recursive: true });
    const target = path.join(cacheDir, `${key}.vtt`);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, vtt, "utf8");
    await rename(tmp, target);
  } catch (err) {
    logger.warn(
      `Failed writing Gemini subtitle disk cache: ${err instanceof Error ? err.message : err}`,
      "SubtitleService",
    );
  }
}

function buildSystemInstruction(targetLang: string, mediaHint?: string): string {
  const langName = targetLang === "vi" ? "tiếng Việt" : targetLang;
  const mediaLine = mediaHint
    ? `- Phim/chương trình đang dịch: "${mediaHint}". Hãy dùng đúng văn phong, thuật ngữ và giữ nguyên tên chương trình/tên riêng nhân vật quen thuộc theo bối cảnh này.\n`
    : "";
  return (
    `Bạn là biên dịch viên phụ đề phim chuyên nghiệp. Hãy dịch toàn bộ các câu thoại từ tiếng Anh sang ${langName} tự nhiên, chuẩn khẩu ngữ đời sống như phim rạp.\n` +
    mediaLine +
    `- Chọn đại từ xưng hô phù hợp ngữ cảnh và giữ nhất quán xuyên suốt cảnh quay (anh/em, mình/cậu, tao/mày, bố/con, ông/bà, chú/cháu...). TRÁNH tuyệt đối kiểu dịch máy cứng nhắc "tôi"/"bạn"/"của bạn" giữa người thân, bạn bè hoặc đồng nghiệp.\n` +
    `- Thẻ <i>...</i> thể hiện lời dẫn chuyện, suy nghĩ nội tâm hoặc âm thanh vọng qua loa/TV: giữ lại <i>...</i> hợp lý.\n` +
    `- Giữ nguyên dấu gạch ngang đối thoại ("- ...") và dấu ngoặc [nhạc]/[tiếng động] gọn tự nhiên.\n` +
    `- Tuyệt đối không bỏ sót, không gộp hay tách key. Trả về ĐÚNG 1 JSON object mapping từng key chuỗi sang chuỗi đã dịch.`
  );
}

function thinkingConfigForModel(model: string): Record<string, unknown> {
  return model.includes("2.5")
    ? { thinkingBudget: 0 }
    : { thinkingLevel: "minimal" };
}

/**
 * Performs one lightweight global pass over a compact transcript sample across the entire episode
 * to extract character names, fixed pronoun pairings, and key recurring terms.
 */
async function buildGlobalGlossary(opts: {
  keys: string[];
  model: string;
  fallbackModel: string;
  targetLang: string;
  mediaHint?: string;
  layout: ParsedVttLayout;
  translatableIndices: number[];
  startKeyOffset?: number;
  signal: AbortSignal;
}): Promise<string | null> {
  if (opts.keys.length === 0 || opts.signal.aborted) return null;

  const lines: string[] = [];
  let charCount = 0;
  const maxLines = 700;
  const maxChars = 26_000;
  const step = Math.max(1, Math.floor(opts.translatableIndices.length / maxLines));

  for (let p = 0; p < opts.translatableIndices.length; p += step) {
    const cue = opts.layout.cues[opts.translatableIndices[p]!]!;
    const min = Math.floor(cue.startSec / 60);
    const entry = `[${min}m] ${cue.plainText.replace(/\n+/g, " ")}`;
    if (charCount + entry.length > maxChars) break;
    lines.push(entry);
    charCount += entry.length + 1;
  }
  if (lines.length < 10) return null;

  const langName = opts.targetLang === "vi" ? "tiếng Việt" : opts.targetLang;
  const prompt =
    `${opts.mediaHint ? `Phim/chương trình: "${opts.mediaHint}".\n` : ""}` +
    `Đọc nhanh trích đoạn thoại từ đầu tới cuối tập dưới đây và lập sổ tay ngắn gọn bằng JSON để dịch chuẩn sang ${langName}:\n` +
    `{\n  "tone": "1 câu mô tả thể loại và văn phong chung",\n  "characters": ["tên nhân vật + vai vế/xưng hô khuyên dùng (tối đa 12 mục)"],\n  "terms": ["tên riêng hoặc thuật ngữ đặc biệt => cách dịch/giữ nguyên cố định (tối đa 10 mục)"]\n}\n\n` +
    `Thoại mẫu:\n${lines.join("\n")}`;

  const modelsToTry = Array.from(
    new Set([opts.model, opts.fallbackModel].filter(Boolean)),
  );
  for (const model of modelsToTry) {
    let localKeyIdx = (activeKeyIdx + (opts.startKeyOffset ?? 0)) % opts.keys.length;
    for (let kAttempt = 0; kAttempt < opts.keys.length; kAttempt++) {
      if (opts.signal.aborted) return null;
      const usedIdx = localKeyIdx;
      const apiKey = opts.keys[usedIdx]!;
      try {
        const res = await fetch(
          `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: {
                responseMimeType: "application/json",
                temperature: 0.1,
                maxOutputTokens: 700,
                thinkingConfig: thinkingConfigForModel(model),
              },
            }),
            signal: withTimeoutSignal(TIMEOUTS.SUBTITLE.LLM_GLOSSARY_MS, opts.signal),
          },
        );
        if (!res.ok) {
          res.body?.cancel().catch(() => {});
          if (ROTATE_KEY_STATUSES.has(res.status) && opts.keys.length > 1) {
            localKeyIdx = (usedIdx + 1) % opts.keys.length;
            activeKeyIdx = localKeyIdx;
            logger.warn(
              `Gemini glossary key #${usedIdx + 1} returned HTTP ${res.status}; rotating to backup key #${localKeyIdx + 1} (${model})`,
              "SubtitleService",
            );
            continue;
          }
          break;
        }
        const data = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawJson = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
        const parsed = JSON.parse(rawJson) as {
          tone?: string;
          characters?: string[];
          terms?: string[];
        };
        const summaryParts: string[] = [];
        if (parsed.tone) summaryParts.push(`- Văn phong: ${parsed.tone}`);
        if (Array.isArray(parsed.characters) && parsed.characters.length > 0) {
          summaryParts.push(
            `- Nhân vật & xưng hô: ${parsed.characters.slice(0, 12).join("; ")}`,
          );
        }
        if (Array.isArray(parsed.terms) && parsed.terms.length > 0) {
          summaryParts.push(
            `- Thuật ngữ cố định: ${parsed.terms.slice(0, 10).join("; ")}`,
          );
        }
        if (summaryParts.length > 0) {
          return summaryParts.join("\n");
        }
        break;
      } catch {
        if (opts.signal.aborted) return null;
        break;
      }
    }
  }
  return null;
}

async function callGeminiBatchApi(opts: {
  apiKey: string;
  model: string;
  targetLang: string;
  mediaHint?: string;
  glossaryNote?: string | null;
  payload: Record<string, string>;
  contextLines: string[];
  anchorExamples: string[];
  sceneBreakIds: number[];
  signal: AbortSignal;
}): Promise<{ status: number; translations: Record<string, string> | null }> {
  const notes: string[] = [];
  if (opts.glossaryNote) {
    notes.push(`Sổ tay nhân vật & thuật ngữ toàn tập:\n${opts.glossaryNote}`);
  }
  if (opts.anchorExamples.length > 0) {
    notes.push(
      `Mẫu văn phong & xưng hô đã chọn ở đoạn mở đầu tập:\n${opts.anchorExamples.join("\n")}`,
    );
  }
  if (opts.contextLines.length > 0) {
    notes.push(
      `Các câu liền trước ranh giới đoạn này:\n${opts.contextLines.map((l) => `- ${l}`).join("\n")}`,
    );
  }
  if (opts.sceneBreakIds.length > 0) {
    notes.push(
      `Lưu ý chuyển cảnh (>8s im lặng — có thể đổi nhân vật/tình huống mới) ngay trước các ID: ${opts.sceneBreakIds.join(", ")}.`,
    );
  }

  const promptHeader = notes.length > 0 ? `${notes.join("\n\n")}\n\n` : "";
  const body = {
    systemInstruction: {
      parts: [{ text: buildSystemInstruction(opts.targetLang, opts.mediaHint) }],
    },
    contents: [
      {
        parts: [
          {
            text: `${promptHeader}Dịch JSON sau sang tiếng Việt:\n${JSON.stringify(opts.payload)}`,
          },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.2,
      maxOutputTokens: 16_384,
      thinkingConfig: thinkingConfigForModel(opts.model),
    },
  };

  const res = await fetch(
    `${GEMINI_API_BASE}/${encodeURIComponent(opts.model)}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": opts.apiKey,
      },
      body: JSON.stringify(body),
      signal: withTimeoutSignal(TIMEOUTS.SUBTITLE.LLM_BATCH_MS, opts.signal),
    },
  );
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    return { status: res.status, translations: null };
  }

  try {
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const rawJson = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: 502, translations: null };
    }
    const clean: Record<string, string> = {};
    for (const key of Object.keys(opts.payload)) {
      const val = parsed[key];
      if (typeof val === "string") {
        const sanitized = sanitizeTranslatedCueForVtt(val);
        if (sanitized.length > 0) {
          clean[key] = sanitized;
        }
      }
    }
    return { status: 200, translations: clean };
  } catch {
    return { status: 502, translations: null };
  }
}

async function translateBatchWithFallback(opts: {
  keys: string[];
  primaryModel: string;
  fallbackModel: string;
  targetLang: string;
  mediaHint?: string;
  glossaryNote?: string | null;
  payload: Record<string, string>;
  contextLines: string[];
  anchorExamples: string[];
  sceneBreakIds: number[];
  signal: AbortSignal;
}): Promise<Record<string, string> | null> {
  if (opts.keys.length === 0) return null;

  const attempts: Array<{ model: string; delayMs: number }> = [
    { model: opts.primaryModel, delayMs: 0 },
    { model: opts.primaryModel, delayMs: 600 },
  ];
  if (opts.fallbackModel && opts.fallbackModel !== opts.primaryModel) {
    attempts.push({ model: opts.fallbackModel, delayMs: 250 });
    attempts.push({ model: opts.fallbackModel, delayMs: 1_000 });
  }
  const tertiaryModel = "gemini-3-flash-preview";
  if (
    tertiaryModel !== opts.primaryModel &&
    tertiaryModel !== opts.fallbackModel
  ) {
    attempts.push({ model: tertiaryModel, delayMs: 400 });
  }

  let localKeyIdx = activeKeyIdx % opts.keys.length;
  let keysTried = 0;
  let lastStatus = 0;

  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i]!;
    if (opts.signal.aborted) return null;
    if (attempt.delayMs > 0) {
      await new Promise((r) => setTimeout(r, attempt.delayMs));
      if (opts.signal.aborted) return null;
    }

    const usedIdx = localKeyIdx;
    const apiKey = opts.keys[usedIdx]!;
    try {
      const res = await callGeminiBatchApi({
        apiKey,
        model: attempt.model,
        targetLang: opts.targetLang,
        mediaHint: opts.mediaHint,
        glossaryNote: opts.glossaryNote,
        payload: opts.payload,
        contextLines: opts.contextLines,
        anchorExamples: opts.anchorExamples,
        sceneBreakIds: opts.sceneBreakIds,
        signal: opts.signal,
      });
      lastStatus = res.status;
      if (res.translations && Object.keys(res.translations).length > 0) {
        return res.translations;
      }
      if (ROTATE_KEY_STATUSES.has(res.status) && opts.keys.length > 1) {
        // Immediately rotate away from a rate-limited / rejected key and retry cleanly.
        keysTried++;
        localKeyIdx = (usedIdx + 1) % opts.keys.length;
        activeKeyIdx = localKeyIdx;
        logger.warn(
          `Gemini API key #${usedIdx + 1} returned HTTP ${res.status}; rotating to backup key #${localKeyIdx + 1}`,
          "SubtitleService",
        );
        if (keysTried < opts.keys.length) {
          attempts.splice(i + 1, 0, { model: attempt.model, delayMs: 0 });
        }
        continue;
      }
      if (!RETRYABLE_STATUSES.has(res.status)) {
        while (
          i + 1 < attempts.length &&
          attempts[i + 1]!.model === attempt.model
        ) {
          i++;
        }
      }
    } catch {
      if (opts.signal.aborted) return null;
    }
  }
  logger.warn(
    `Gemini batch failed after retries (lastStatus=${lastStatus}, cues=${Object.keys(opts.payload).length})`,
    "SubtitleService",
  );
  return null;
}

/**
 * Translates an English WebVTT subtitle file to natural target-language dialogue
 * using Gemini with scene-boundary chunking (~45 + ~150 cues), 1-pass global glossary,
 * multi-key 429/403 rotation, and persistent disk caching.
 */
export async function translateVttWithGemini(
  sourceVtt: string,
  opts: TranslateVttOptions = {},
): Promise<LlmTranslationResult | null> {
  const keys = getGeminiApiKeys(opts.apiKey ?? CONFIG.GEMINI_API_KEY);
  if (keys.length === 0 || !sourceVtt) return null;

  const targetLang = canonicalizeLanguageCode(opts.targetLang || "vi") || "vi";
  const primaryModel = opts.model || CONFIG.SUBTITLE_LLM_MODEL;
  const fallbackModel = opts.fallbackModel || CONFIG.SUBTITLE_LLM_FALLBACK_MODEL;
  const cacheDir = opts.cacheDir ?? CONFIG.SUBTITLE_LLM_CACHE_DIR;

  const layout = parseVttCueLayout(sourceVtt);
  const translatableIndices: number[] = [];
  for (let i = 0; i < layout.cues.length; i++) {
    if (!layout.cues[i]!.skip) translatableIndices.push(i);
  }
  if (translatableIndices.length === 0) return null;

  const cacheKey = computeCacheHash(layout, targetLang, primaryModel);
  const diskHit = await readDiskCache(cacheDir, cacheKey);
  if (diskHit) {
    opts.onFullReady?.(diskHit);
    return {
      vtt: diskHit,
      isPartial: false,
      segmentComplete: true,
      translatedCues: translatableIndices.length,
      totalCues: layout.cues.length,
      fromDiskCache: true,
    };
  }

  let job = inFlightJobs.get(cacheKey);
  const createdNewJob = !job;
  if (!job) {
    const fallbackLayout = opts.fallbackVtt
      ? parseVttCueLayout(opts.fallbackVtt)
      : null;
    const fallbackTexts =
      fallbackLayout && fallbackLayout.cues.length === layout.cues.length
        ? fallbackLayout.cues.map((c) => c.rawText)
        : undefined;

    const batches = splitIntoSceneBatches(layout.cues, translatableIndices);
    const batchBounds = batches.map((cueIdxList) => {
      let minStart = Infinity;
      let maxEnd = 0;
      for (const idx of cueIdxList) {
        const c = layout.cues[idx]!;
        if (c.startSec < minStart) minStart = c.startSec;
        if (c.endSec > maxEnd) maxEnd = c.endSec;
      }
      return { startSec: minStart, endSec: maxEnd };
    });

    const translated: Array<string | undefined> = new Array(layout.cues.length);
    let translatedCount = 0;
    let firstBatchSucceeded = false;
    let firstBatchSettled = false;

    const startedBatches = new Set<number>([0]);
    const priorityQueue: number[] = [];

    const prioritizeRange = (startSec: number, endSec?: number): void => {
      let firstMatched = -1;
      for (let bIdx = 1; bIdx < batches.length; bIdx++) {
        const bound = batchBounds[bIdx]!;
        if (
          bound.endSec >= startSec &&
          (endSec === undefined || bound.startSec <= endSec)
        ) {
          if (firstMatched === -1) firstMatched = bIdx;
          if (!startedBatches.has(bIdx) && !priorityQueue.includes(bIdx)) {
            priorityQueue.push(bIdx);
          }
        }
      }
      // Pre-arm the immediately following batch so playback continues smoothly after seeking.
      if (
        firstMatched > 0 &&
        firstMatched + 1 < batches.length &&
        !startedBatches.has(firstMatched + 1) &&
        !priorityQueue.includes(firstMatched + 1)
      ) {
        priorityQueue.push(firstMatched + 1);
      }
    };
    if (opts.segmentRange) {
      prioritizeRange(opts.segmentRange.startSec, opts.segmentRange.endSec);
    }

    const batchListeners = new Set<() => void>();
    const notifyBatchDone = () => {
      for (const cb of batchListeners) {
        try {
          cb();
        } catch {}
      }
    };

    let resolveFirstBatch!: () => void;
    const firstBatchReady = new Promise<void>((res) => {
      resolveFirstBatch = res;
    });

    const bgController = new AbortController();
    const batchConcurrency = keys.length >= 2 ? 3 : BATCH_CONCURRENCY;

    const buildBatchContext = (cueIdxList: number[]) => {
      const payload: Record<string, string> = {};
      const sceneBreakIds: number[] = [];
      for (let idx = 0; idx < cueIdxList.length; idx++) {
        const cueIdx = cueIdxList[idx]!;
        payload[String(cueIdx)] = layout.cues[cueIdx]!.modelText;
        if (cueIdx > 0) {
          const prev = layout.cues[cueIdx - 1]!;
          const curr = layout.cues[cueIdx]!;
          if (curr.startSec - prev.endSec >= SCENE_BREAK_GAP_SEC) {
            sceneBreakIds.push(cueIdx);
          }
        }
      }
      const contextLines: string[] = [];
      const firstIdx = cueIdxList[0]!;
      for (let k = Math.max(0, firstIdx - 3); k < firstIdx; k++) {
        const c = layout.cues[k];
        if (c && !c.skip) contextLines.push(c.modelText);
      }
      return { payload, sceneBreakIds, contextLines };
    };

    const runSingleBatch = async (
      cueIdxList: number[],
      anchorExamples: string[],
      glossaryNote: string | null,
    ): Promise<void> => {
      const { payload, sceneBreakIds, contextLines } = buildBatchContext(cueIdxList);
      const out = await translateBatchWithFallback({
        keys,
        primaryModel,
        fallbackModel,
        targetLang,
        mediaHint: opts.mediaHint,
        glossaryNote,
        payload,
        contextLines,
        anchorExamples,
        sceneBreakIds,
        signal: bgController.signal,
      });
      if (out) {
        let added = 0;
        for (const cueIdx of cueIdxList) {
          const tr = out[String(cueIdx)];
          if (tr && !translated[cueIdx]) {
            translated[cueIdx] = tr;
            translatedCount++;
            added++;
          }
        }
        if (added > 0) {
          firstBatchSucceeded = true;
          notifyBatchDone();
        }
      }
    };

    const hasRangeCoverage = (startSec: number, endSec?: number): boolean => {
      for (const cueIdx of translatableIndices) {
        const cue = layout.cues[cueIdx]!;
        if (
          cue.endSec >= startSec &&
          (endSec === undefined || cue.startSec <= endSec)
        ) {
          if (translated[cueIdx] === undefined) return false;
        }
      }
      return true;
    };

    const runAll = async (): Promise<{
      vtt: string;
      translatedCues: number;
      persistedToDisk: boolean;
    } | null> => {
      try {
        const startMs = Date.now();
        // Phase 1: Run Batch 0 (~26 opening cues) in parallel with 1-pass global glossary
        // (and any cold mid-episode seek batch if requested right at start).
        const openingBatch = batches[0]!;
        const initialSeekBatchIdx =
          priorityQueue.length > 0 ? priorityQueue.shift()! : -1;
        if (initialSeekBatchIdx > 0) {
          startedBatches.add(initialSeekBatchIdx);
        }

        const glossaryPromise =
          translatableIndices.length >= GLOSSARY_MIN_CUES
            ? buildGlobalGlossary({
                keys,
                model: primaryModel,
                fallbackModel,
                targetLang,
                mediaHint: opts.mediaHint,
                layout,
                translatableIndices,
                startKeyOffset: keys.length > 1 ? 1 : 0,
                signal: bgController.signal,
              }).catch(() => null)
            : Promise.resolve(null);

        const openingTask = runSingleBatch(openingBatch, [], null).then(
          async () => {
            const openingMissed = openingBatch.filter(
              (idx) => translated[idx] === undefined,
            );
            if (openingMissed.length > 0 && openingMissed.length < openingBatch.length) {
              await runSingleBatch(openingMissed, [], null);
            }
            if (translatedCount > 0) {
              firstBatchSucceeded = true;
            }
            firstBatchSettled = true;
            resolveFirstBatch();
            notifyBatchDone();
          },
        );

        const initialSeekTask =
          initialSeekBatchIdx > 0
            ? runSingleBatch(batches[initialSeekBatchIdx]!, [], null).then(
                async () => {
                  const seekBatch = batches[initialSeekBatchIdx]!;
                  const seekMissed = seekBatch.filter(
                    (idx) => translated[idx] === undefined,
                  );
                  if (seekMissed.length > 0 && seekMissed.length < seekBatch.length) {
                    await runSingleBatch(seekMissed, [], null);
                  }
                },
              )
            : Promise.resolve();

        const [, , glossaryNote] = await Promise.all([
          openingTask,
          initialSeekTask,
          glossaryPromise,
        ]);

        const anchorExamples: string[] = [];
        for (const cueIdx of openingBatch) {
          const tr = translated[cueIdx];
          if (tr && /[a-zA-ZÀ-ỹ]/.test(tr)) {
            anchorExamples.push(`- ${layout.cues[cueIdx]!.plainText} => ${tr}`);
            if (anchorExamples.length >= 6) break;
          }
        }

        // Phase 2: Dynamic priority queue (sought mid-episode segments jump ahead of FIFO order).
        if (batches.length > 1) {
          const nextPendingBatchIdx = (): number | null => {
            while (priorityQueue.length > 0) {
              const candidate = priorityQueue.shift()!;
              if (candidate > 0 && !startedBatches.has(candidate)) {
                startedBatches.add(candidate);
                return candidate;
              }
            }
            for (let b = 1; b < batches.length; b++) {
              if (!startedBatches.has(b)) {
                startedBatches.add(b);
                return b;
              }
            }
            return null;
          };
          const workerCount = Math.min(batchConcurrency, batches.length - 1);
          await Promise.all(
            Array.from({ length: workerCount }, async () => {
              while (!bgController.signal.aborted) {
                const nextIdx = nextPendingBatchIdx();
                if (nextIdx === null) break;
                await runSingleBatch(
                  batches[nextIdx]!,
                  anchorExamples,
                  glossaryNote,
                );
              }
            }),
          );
        }

        // Phase 3: Small-batch multi-round recovery (45 cues/chunk) for missed cues.
        const recoverySem = new Semaphore(BATCH_CONCURRENCY);
        for (let round = 0; round < 2; round++) {
          const missingIndices = translatableIndices.filter(
            (idx) => translated[idx] === undefined,
          );
          const cap = round === 0 ? 600 : 180;
          if (missingIndices.length === 0 || missingIndices.length > cap) break;
          const prevMissing = missingIndices.length;
          const recoveryBatches: number[][] = [];
          for (let p = 0; p < missingIndices.length; p += RECOVERY_BATCH_SIZE) {
            recoveryBatches.push(missingIndices.slice(p, p + RECOVERY_BATCH_SIZE));
          }
          await Promise.all(
            recoveryBatches.map((chunk) =>
              recoverySem.run(() =>
                runSingleBatch(chunk, anchorExamples, glossaryNote),
              ),
            ),
          );
          const afterMissing = translatableIndices.reduce(
            (acc, idx) => (translated[idx] === undefined ? acc + 1 : acc),
            0,
          );
          if (afterMissing === 0 || afterMissing >= prevMissing) break;
        }

        if (translatedCount === 0) return null;

        const ratio = translatedCount / translatableIndices.length;
        const minAcceptRatio = translatableIndices.length >= 20 ? 0.5 : 0.01;
        if (ratio < minAcceptRatio) {
          logger.warn(
            `Gemini translation yielded too few translated lines (${translatedCount}/${translatableIndices.length})`,
            "SubtitleService",
          );
          return null;
        }

        const fullVtt = rebuildVtt(layout, translated, fallbackTexts);
        const persistRatio =
          translatableIndices.length >= 20 ? MIN_DISK_CACHE_RATIO : 0.01;
        const persistedToDisk = ratio >= persistRatio;
        if (persistedToDisk) {
          await writeDiskCache(cacheDir, cacheKey, fullVtt);
        }
        logger.info(
          `Gemini translated ${translatedCount}/${translatableIndices.length} cues (${batches.length} scene batches, glossary=${Boolean(glossaryNote)}, disk=${persistedToDisk}) in ${Date.now() - startMs}ms`,
          "SubtitleService",
        );
        return { vtt: fullVtt, translatedCues: translatedCount, persistedToDisk };
      } finally {
        firstBatchSettled = true;
        resolveFirstBatch();
        notifyBatchDone();
        inFlightJobs.delete(cacheKey);
      }
    };

    job = {
      fullPromise: runAll(),
      firstBatchReady,
      isFirstBatchSettled: () => firstBatchSettled,
      hasRangeCoverage,
      prioritizeRange,
      subscribeBatchDone: (cb) => {
        batchListeners.add(cb);
        return () => batchListeners.delete(cb);
      },
      getProgressiveSnapshot: () => {
        if (!firstBatchSucceeded || translatedCount === 0) return null;
        return {
          vtt: rebuildVtt(layout, translated, fallbackTexts),
          isPartial: translatedCount < translatableIndices.length,
          translatedCues: translatedCount,
        };
      },
    };
    inFlightJobs.set(cacheKey, job);
  }

  if (opts.onFullReady) {
    const onFull = opts.onFullReady;
    job.fullPromise
      .then((res) => {
        if (res) onFull(res.vtt);
      })
      .catch(() => {});
  }

  if (opts.signal?.aborted) return null;

  const segRange = opts.segmentRange;
  if (segRange) {
    job.prioritizeRange(segRange.startSec, segRange.endSec);
  }
  const isJoiningActiveJob = !createdNewJob && job.isFirstBatchSettled();
  if (isJoiningActiveJob) {
    const rangeReadyNow =
      !segRange || job.hasRangeCoverage(segRange.startSec, segRange.endSec);
    if (!rangeReadyNow && segRange) {
      const segWaitMs = opts.waitBudgetMs ?? TIMEOUTS.SUBTITLE.LLM_SEGMENT_WAIT_MS;
      const segSignal = withTimeoutSignal(segWaitMs, opts.signal);
      await new Promise<void>((resolve) => {
        if (segSignal.aborted || job!.hasRangeCoverage(segRange.startSec, segRange.endSec)) {
          return resolve();
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          unsub();
          segSignal.removeEventListener("abort", finish);
          resolve();
        };
        const unsub = job!.subscribeBatchDone(() => {
          if (job!.hasRangeCoverage(segRange.startSec, segRange.endSec)) {
            finish();
          }
        });
        segSignal.addEventListener("abort", finish, { once: true });
        job!.fullPromise.then(finish, finish);
      });
      if (opts.signal?.aborted) return null;
    }

    const snap = job.getProgressiveSnapshot();
    if (snap) {
      return {
        vtt: snap.vtt,
        isPartial: snap.isPartial,
        segmentComplete: segRange
          ? job.hasRangeCoverage(segRange.startSec, segRange.endSec)
          : !snap.isPartial,
        translatedCues: snap.translatedCues,
        totalCues: layout.cues.length,
        fromDiskCache: false,
      };
    }
  }

  const waitMs =
    opts.waitBudgetMs ??
    (segRange
      ? Math.max(TIMEOUTS.SUBTITLE.LLM_WAIT_MS, TIMEOUTS.SUBTITLE.LLM_SEGMENT_WAIT_MS)
      : TIMEOUTS.SUBTITLE.LLM_WAIT_MS);
  const waiterSignal = withTimeoutSignal(waitMs, opts.signal);

  const raceResult = await new Promise<"full" | "wait_ended">((resolve) => {
    let settled = false;
    let unsubBatch: (() => void) | null = null;
    const finish = (tag: "full" | "wait_ended") => {
      if (settled) return;
      settled = true;
      waiterSignal.removeEventListener("abort", onAbort);
      unsubBatch?.();
      resolve(tag);
    };
    const onAbort = () => finish("wait_ended");
    if (waiterSignal.aborted) {
      finish("wait_ended");
      return;
    }
    waiterSignal.addEventListener("abort", onAbort, { once: true });
    if (segRange) {
      unsubBatch = job!.subscribeBatchDone(() => {
        if (
          job!.isFirstBatchSettled() &&
          job!.hasRangeCoverage(segRange.startSec, segRange.endSec)
        ) {
          finish("wait_ended");
        }
      });
    }
    job!.fullPromise.then(
      () => finish("full"),
      () => finish("full"),
    );
  });

  if (opts.signal?.aborted) return null;

  if (raceResult === "full") {
    const completed = await job.fullPromise;
    if (!completed) return null;
    return {
      vtt: completed.vtt,
      isPartial: !completed.persistedToDisk,
      segmentComplete: segRange
        ? job.hasRangeCoverage(segRange.startSec, segRange.endSec)
        : completed.persistedToDisk,
      translatedCues: completed.translatedCues,
      totalCues: layout.cues.length,
      fromDiskCache: false,
    };
  }

  const graceAbort = withTimeoutSignal(1_000, opts.signal);
  await Promise.race([
    job.firstBatchReady,
    new Promise<void>((r) => {
      if (graceAbort.aborted) return r();
      graceAbort.addEventListener("abort", () => r(), { once: true });
    }),
  ]);
  if (opts.signal?.aborted) return null;

  const snap = job.getProgressiveSnapshot();
  if (!snap) return null;
  return {
    vtt: snap.vtt,
    isPartial: snap.isPartial,
    segmentComplete: segRange
      ? job.hasRangeCoverage(segRange.startSec, segRange.endSec)
      : !snap.isPartial,
    translatedCues: snap.translatedCues,
    totalCues: layout.cues.length,
    fromDiskCache: false,
  };
}
