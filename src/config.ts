import { canonicalizeLanguageCode } from "./utils/subtitles";

/**
 * Parses SUBTITLE_LANGUAGES ("vi,en" | "*") into a canonicalized filter & priority list.
 * Empty/unset defaults to Vietnamese + English ("vi,en").
 */
function parseSubtitleLanguages(): string[] | "*" {
  const raw = (process.env.SUBTITLE_LANGUAGES ?? "vi,en").trim();
  if (raw === "*") return "*";
  const codes: string[] = [];
  for (const part of raw.split(",")) {
    const code = canonicalizeLanguageCode(part);
    if (code && !codes.includes(code)) {
      codes.push(code);
    }
  }
  return codes.length > 0 ? codes : "*";
}

function parseDefaultSubtitleLanguage(): string {
  const raw = (process.env.SUBTITLE_DEFAULT_LANGUAGE ?? "").trim();
  return raw ? canonicalizeLanguageCode(raw) : "";
}

const IS_TEST_ENV =
  process.env.NODE_ENV === "test" ||
  typeof (globalThis as any).describe === "function";

function parseNonNegativeInt(
  envVal: string | undefined,
  fallback: number,
): number {
  if (envVal === undefined || envVal.trim() === "") return fallback;
  const parsed = parseInt(envVal, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseAudioSyncMode(): "verify" | "fallback" | "off" {
  const raw = process.env.SUBTITLE_AUDIO_SYNC?.trim().toLowerCase();
  if (raw === "off" || raw === "false" || raw === "0") return "off";
  if (raw === "fallback") return "fallback";
  if (raw === "verify" || raw === "true" || raw === "1") return "verify";
  return IS_TEST_ENV ? "off" : "fallback";
}

function parseMaxResolution(): { width: number; height: number } {
  const envWidth = process.env.MAX_RESOLUTION_WIDTH;
  const envHeight = process.env.MAX_RESOLUTION_HEIGHT;

  const width = envWidth !== undefined ? parseInt(envWidth, 10) : 1920;
  let height = 1080;
  if (envHeight !== undefined) {
    height = parseInt(envHeight, 10);
  } else if (width > 0) {
    height = Math.round((width * 9) / 16);
  } else {
    height = 0;
  }

  return {
    width: isNaN(width) ? 1920 : width,
    height: isNaN(height) ? 1080 : height,
  };
}

const maxResolution = parseMaxResolution();

export const CONFIG = {
  PORT: parseInt(process.env.PORT || "5005", 10),
  CHROME_PATH: process.env.CHROME_PATH || "",
  USER_DATA_DIR: process.env.USER_DATA_DIR || "./user_data",
  PROXY_SERVER: process.env.PROXY_SERVER || "", // e.g. "http://123.45.67.89:8080" hoặc "http://user:pass@host:port"
  HEADLESS: process.env.HEADLESS !== "false", // Mặc định là true nếu không cấu hình là "false"
  SCRAPER: {
    // VOD scrape timeout (/scrape-video). vidfast.vc warms up its source
    // backend for ~15-25s per fresh session before the stream appears.
    DEFAULT_TIMEOUT: parseInt(process.env.SCRAPER_TIMEOUT || "20000", 10),
    // Live-stream scrape timeout (/scrape-stream). Sources usually emit
    // quickly; keep this shorter so dead links fail fast.
    STREAM_TIMEOUT: parseInt(process.env.SCRAPER_STREAM_TIMEOUT || "30000", 10),
    MAX_CONCURRENT: parseInt(process.env.MAX_CONCURRENT_SCRAPES || "3", 10),
  },
  // Maximum number of items in the in-memory cache to prevent unbounded growth
  CACHE_MAX_ITEMS: parseInt(process.env.CACHE_MAX_ITEMS || "1000", 10),
  // 50 minutes — signed m3u8 URLs usually carry short-lived expiry tokens,
  // so we keep the cache short to avoid serving stale links.
  CACHE_TTL_MS: 50 * 60 * 1000,
  // 6 hours for VOD media and playlists
  VOD_CACHE_TTL_MS: parseInt(
    process.env.VOD_CACHE_TTL_MS || String(6 * 60 * 60 * 1000),
    10,
  ),
  // 6 hours for converted subtitle WebVTT files
  SUBTITLE_CACHE_TTL_MS: parseInt(
    process.env.SUBTITLE_CACHE_TTL_MS || String(6 * 60 * 60 * 1000),
    10,
  ),
  // Browser recycling: automatically close and renew browser context after
  // N scrape operations to prevent Chromium V8 memory fragmentation over time.
  MAX_BROWSER_USES: parseInt(process.env.MAX_BROWSER_USES || "30", 10),
  // Hard cap on how long proxy mode waits for the upstream stream URL to
  // start responding. Prevents a hung upstream from pinning a client
  // connection forever.
  PROXY_UPSTREAM_TIMEOUT_MS: parseInt(
    process.env.PROXY_UPSTREAM_TIMEOUT_MS || "30000",
    10,
  ),
  // Signed stream URLs on these CDNs die within ~1-2 minutes while VOD cache
  // lives for hours. Cached m3u8 payloads older than this get a liveness ping
  // before being served; dead tokens trigger a fresh scrape instead of
  // handing players 404-ing URLs.
  STREAM_REVALIDATE_MS: parseInt(
    process.env.STREAM_REVALIDATE_MS || "45000",
    10,
  ),
  // Subtitle languages to probe and expose to players ("vi,en" | "*").
  // Ordering determines default track selection and prefetch/sync priority.
  SUBTITLE_LANGUAGES: parseSubtitleLanguages(),
  // Optional override for default track selection (useful when SUBTITLE_LANGUAGES="*").
  SUBTITLE_DEFAULT_LANGUAGE: parseDefaultSubtitleLanguage(),
  // Wyzie fallback (L2): consulted when the vdrk caption cache has no
  // subtitles for a title. Returns direct SRT links — no key on the file
  // URLs themselves, only on the search call. Empty key disables L2.
  WYZIE_API_KEY: process.env.WYZIE_API_KEY || "",
  // Subdl fallback (L3): secondary fallback when neither vdrk nor Wyzie
  // return subtitles for a required language. Empty key disables L3.
  SUBDL_API_KEY: process.env.SUBDL_API_KEY || "",
  // Optional TMDB API key (v3 api_key or v4 Bearer token) used to enrich
  // Gemini subtitle translation prompts with exact show/movie titles & genres.
  TMDB_API_KEY: process.env.TMDB_API_KEY || "",
  // Gemini L4 fallback translator: accepts one key or comma-separated keys for automatic
  // rotation when a key hits 429 rate limits; empty string disables Gemini Direct.
  GEMINI_API_KEY:
    process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEYS || "",
  SUBTITLE_LLM_MODEL:
    process.env.SUBTITLE_LLM_MODEL || "gemini-3.5-flash-lite",
  SUBTITLE_LLM_FALLBACK_MODEL:
    process.env.SUBTITLE_LLM_FALLBACK_MODEL || "gemini-2.5-flash",
  // Optional OpenAI-compatible L4 subtitle translator (takes priority over Gemini Direct
  // when both base URL and API key are configured; falls back to Gemini Direct if present).
  // Kept empty by default under IS_TEST_ENV unless explicitly overridden in tests.
  SUBTITLE_OPENAI_BASE_URL: IS_TEST_ENV
    ? ""
    : process.env.SUBTITLE_OPENAI_BASE_URL || process.env.OPENAI_BASE_URL || "",
  SUBTITLE_OPENAI_API_KEY: IS_TEST_ENV
    ? ""
    : process.env.SUBTITLE_OPENAI_API_KEY || process.env.OPENAI_API_KEY || "",
  SUBTITLE_OPENAI_MODEL:
    process.env.SUBTITLE_OPENAI_MODEL || "gemini-3.8-flash-tiered",
  SUBTITLE_OPENAI_FALLBACK_MODELS:
    process.env.SUBTITLE_OPENAI_FALLBACK_MODELS ||
    process.env.SUBTITLE_OPENAI_FALLBACK_MODEL ||
    "gemini-3-flash,gemini-3.5-flash-lite",
  SUBTITLE_LLM_CACHE_DIR:
    IS_TEST_ENV && !process.env.SUBTITLE_LLM_CACHE_DIR
      ? ""
      : process.env.SUBTITLE_LLM_CACHE_DIR || "./.cache/subtitles",
  // Auto-calibrate Wyzie subtitle tracks against an embedded HLS subtitle
  // rendition from the same master (cue-onset alignment → linear scale+offset,
  // then rewritten cue timings at serve time). Wyzie SRTs are synced to an
  // arbitrary release of the movie — some are offset, some drift (fps
  // mismatch). "false" serves Wyzie tracks untouched.
  SUBTITLE_AUTO_SYNC: process.env.SUBTITLE_AUTO_SYNC !== "false",
  // Search window in seconds (each direction) for the coarse onset-density
  // alignment — must cover stream-cut differences (pre-roll/recap trims)
  // without making the correlation scan quadratic in movie length.
  // The `|| 120` catches non-numeric values: parseInt yields NaN there and
  // NaN would silently disable every alignment downstream.
  SUBTITLE_SYNC_WINDOW_S:
    parseInt(process.env.SUBTITLE_SYNC_WINDOW_S || "180", 10) || 180,
  // Audio-VAD subtitle verification & sync mode: "verify" | "fallback" | "off"
  SUBTITLE_AUDIO_SYNC: parseAudioSyncMode(),
  // Max time (ms) /scrape-video waits for full subtitle verification, loading,
  // and calibration before returning (0 = offload subtitle download/sync to /proxy-sub).
  SUBTITLE_READY_WAIT_MS: parseNonNegativeInt(
    process.env.SUBTITLE_READY_WAIT_MS,
    0,
  ),
  // Max time (ms) /proxy-sub waits for in-flight subtitle calibration / Audio-VAD
  // before serving an uncalibrated track (bounded so players don't time out sub requests).
  SUBTITLE_PROXY_CALIBRATION_WAIT_MS: parseNonNegativeInt(
    process.env.SUBTITLE_PROXY_CALIBRATION_WAIT_MS,
    7500,
  ),
  // Grace period (ms) to keep an in-flight VOD scrape alive after the last
  // caller disconnects so fast player retries/engine fallbacks coalesce onto it.
  VOD_SCRAPE_ABORT_GRACE_MS: parseNonNegativeInt(
    process.env.VOD_SCRAPE_ABORT_GRACE_MS,
    IS_TEST_ENV ? 0 : 8000,
  ),
  SUBTITLE_AUDIO_SYNC_MAX_CONCURRENT: Math.max(
    1,
    parseInt(process.env.SUBTITLE_AUDIO_SYNC_MAX_CONCURRENT || "2", 10) || 2,
  ),
  SILERO_VAD_MODEL_PATH:
    process.env.SILERO_VAD_MODEL_PATH || "./models/silero_vad.onnx",
  FFMPEG_PATH: process.env.FFMPEG_PATH || "ffmpeg",
  // Convert seekable H.264/HEVC MP4 and MKV VOD streams to on-demand HLS via ffmpeg
  // so single-URL HLS players get synced subtitles cleanly.
  ENABLE_MEDIA_REMUX: process.env.ENABLE_MEDIA_REMUX !== "false",
  REMUX_MAX_CONCURRENT: Math.max(
    1,
    parseInt(process.env.REMUX_MAX_CONCURRENT || "4", 10) || 4,
  ),
  // Maximum video resolution to include/prioritize in HLS playlists (default: 1920x1080 to exclude 4K/1440p)
  MAX_RESOLUTION_WIDTH: maxResolution.width,
  MAX_RESOLUTION_HEIGHT: maxResolution.height,
  // Allow proxying/scraping private or loopback hosts (disabled by default for SSRF protection)
  ALLOW_PRIVATE_PROXY:
    process.env.ALLOW_PRIVATE_PROXY === "true" || IS_TEST_ENV,
};

/**
 * Centralized operational timeout and budget constants (in milliseconds)
 * used across scraping, HLS harvesting, subtitle discovery, and Audio-VAD.
 */
export const TIMEOUTS = {
  SCRAPER: {
    RESPONSE_BODY_MS: 3_000,
    SUBTITLE_GRACE_MS: 2_200,
    SUBTITLE_SETTLE_MS: 350,
    DIRECT_FALLBACK_STAGE_MS: 3_000,
    VARIANT_FALLBACK_STAGE_MS: 5_000,
    SWITCHED_SERVER_STAGE_MS: 6_000,
    DOM_VIDEO_VERIFY_MS: 5_000,
  },
  HARVESTER: {
    LIVENESS_PING_MS: 6_000,
    PLAYLIST_FETCH_MS: 15_000,
    SEGMENT_PROBE_MS: 3_000,
    HARVEST_BUDGET_MS: 45_000,
    DASH_PLAYABLE_BUDGET_MS: 10_000,
    SERVER_RECOVERY_BUDGET_MS: 45_000,
  },
  SUBTITLE: {
    WYZIE_API_MS: 8_000,
    SUBDL_API_MS: 8_000,
    SUBDL_ZIP_FETCH_MS: 12_000,
    FILE_FETCH_MS: 10_000,
    RENDITION_SEGMENT_MS: 10_000,
    REF_FETCH_MS: 12_000,
    VDRK_FETCH_MS: 3_500,
    VDRK_SYNC_REF_BUDGET_MS: 4_500,
    VDRK_EARLY_HEADSTART_MS: 1_200,
    VDRK_DISCOVERY_CAP_MS: 4_500,
    VDRK_EMPTY_EXTRA_WAIT_MS: 3_000,
    UPSTREAM_RENDITION_MS: 3_000,
    UPSTREAM_FIRST_SEG_MS: 2_500,
    CALIBRATION_WAIT_CAP_MS: 2_500,
    QUALITY_UPGRADE_BUDGET_MS: 4_000,
    LLM_BATCH_MS: 24_000,
    LLM_OPENING_BATCH_MS: 12_000,
    LLM_URGENT_BATCH_MS: 16_000,
    LLM_GLOSSARY_MS: 10_000,
    LLM_WAIT_MS: 16_000,
    LLM_SEGMENT_WAIT_MS: 26_000,
    LLM_LAZY_IDLE_MS: 15 * 60 * 1000,
    TMDB_META_MS: 2_000,
  },
  AUDIO_VAD: {
    MODEL_DOWNLOAD_MS: 15_000,
    SEGMENT_FETCH_MS: 8_000,
    FFMPEG_DECODE_MS: 10_000,
  },
  REMUX: {
    PROBE_MS: 8_000,
    SEGMENT_MS: 20_000,
    CACHE_TTL_MS: 30_000,
  },
} as const;

/**
 * Returns the canonical subtitle language priority list derived from
 * `SUBTITLE_DEFAULT_LANGUAGE` (if set) followed by `SUBTITLE_LANGUAGES` order.
 * Falls back to `["vi", "en"]` when `SUBTITLE_LANGUAGES` is `"*"` without a default.
 */
export function getSubtitleLanguagePriority(
  languages: string[] | "*" = CONFIG.SUBTITLE_LANGUAGES,
  defaultLang: string = CONFIG.SUBTITLE_DEFAULT_LANGUAGE,
): string[] {
  const priority: string[] = [];
  const pushUnique = (raw?: string) => {
    const code = canonicalizeLanguageCode(raw);
    if (code && !priority.includes(code)) {
      priority.push(code);
    }
  };

  pushUnique(defaultLang);
  if (Array.isArray(languages)) {
    for (const l of languages) {
      pushUnique(l);
    }
  }

  if (languages === "*" || (Array.isArray(languages) && languages.length === 0)) {
    if (priority.length > 0) {
      pushUnique("en");
    } else {
      pushUnique("vi");
      pushUnique("en");
    }
  }

  return priority;
}

function parseCommaSeparatedList(rawValue: string | undefined): string[] {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const part of (rawValue || "").split(",")) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      items.push(trimmed);
    }
  }
  return items;
}

/**
 * Parses comma-separated Gemini API keys (`CONFIG.GEMINI_API_KEY` or an override),
 * preserving priority order with deduplication for automatic 429/403 key rotation.
 */
export function getGeminiApiKeys(rawKey: string = CONFIG.GEMINI_API_KEY): string[] {
  return parseCommaSeparatedList(rawKey);
}

/**
 * Parses comma-separated OpenAI-compatible API keys for L4 subtitle translation.
 */
export function getOpenAiApiKeys(
  rawKey: string = CONFIG.SUBTITLE_OPENAI_API_KEY,
): string[] {
  return parseCommaSeparatedList(rawKey);
}

/**
 * Normalizes an OpenAI-compatible base URL into a `/chat/completions` endpoint URL.
 * Accepts an origin (`https://proxy.example.com`), `/v1` base, or full `/chat/completions`.
 */
export function normalizeOpenAiCompletionsUrl(rawBaseUrl?: string): string {
  const trimmed = (rawBaseUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  if (/\/v\d+$/i.test(trimmed)) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

/**
 * Returns true when at least one L4 subtitle translation provider (OpenAI-compatible
 * endpoint + key, or Gemini Direct API key) is configured on `CONFIG`.
 */
export function hasSubtitleLlmConfigured(): boolean {
  const hasOpenAi =
    Boolean(normalizeOpenAiCompletionsUrl(CONFIG.SUBTITLE_OPENAI_BASE_URL)) &&
    getOpenAiApiKeys(CONFIG.SUBTITLE_OPENAI_API_KEY).length > 0;
  if (hasOpenAi) return true;
  return getGeminiApiKeys(CONFIG.GEMINI_API_KEY).length > 0;
}
