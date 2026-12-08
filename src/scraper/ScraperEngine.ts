import type { Frame, Page, Request, Response, Route } from "patchright";
import { CONFIG, TIMEOUTS } from "../config";
import { Semaphore } from "../utils/semaphore";
import { PlaywrightBrowserProvider } from "./BrowserProvider";

export interface RequestData {
  url: string;
  method: string;
  headers: Record<string, string>;
  resource_type: string;
  post_data: string | null;
  body?: string;
  frameUrl?: string;
  hasServerMenu?: boolean;
  subtitles?: Array<{
    url: string;
    label?: string;
    language?: string;
    format?: "vtt" | "srt";
    isDefault?: boolean;
  }>;
}

/**
 * Detects whether a target URL is an embed player / stream container
 * (e.g. /embed/, /cv-embed/, /live-embed/, /player/, /play/, /v/, etc.).
 */
export function isEmbedPlayerUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (/(?:^|\.)[a-z0-9-]*emb[a-z0-9-]*\.[a-z]+/i.test(parsed.hostname)) {
      return true;
    }
    if (
      parsed.searchParams.has("embed") ||
      parsed.searchParams.has("is_embed") ||
      parsed.searchParams.has("player")
    ) {
      return true;
    }
  } catch (_) {}
  return /\/(embed|cv-embed|live-embed|player|play|iframe|video|v|e)(\/|\.(?:php|html?)|[?#]|$)/i.test(
    url,
  );
}

/**
 * Filters non-dialogue WebVTT/BIF/trickplay tracks (thumbnails, sprite sheets,
 * standalone chapters/previews) without dropping movie titles containing "Chapter"
 * or "Preview".
 */
export function isNonDialogueSubtitleUrl(rawUrl: string): boolean {
  if (
    /(?:^|[/_.-])(?:thumb(?:nail)?s?|sprites?|storyboards?|trickplay)(?:[/_.-]|$)/i.test(
      rawUrl,
    ) ||
    /\.bif($|\?)/i.test(rawUrl)
  ) {
    return true;
  }
  return (
    /\/(?:chapters?|previews?)\//i.test(rawUrl) ||
    /\/(?:chapters?|previews?)(?:[_-]?\d+)?\.(?:vtt|srt)($|\?)/i.test(rawUrl)
  );
}

/**
 * Returns true when a URL looks like an individual HLS media segment (`.ts`/`.m4s`
 * or disguised `/hls/.../s_0.jpg` / `seg_0.png` wrapped inside proxy parameters),
 * so direct-media sniffing never latches onto a single HLS chunk instead of its master.
 */
export function isLikelyHlsSegmentUrl(rawUrl: string): boolean {
  let decoded = rawUrl;
  const variants = [rawUrl];
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      variants.push(next);
      decoded = next;
    } catch {
      break;
    }
  }
  return variants.some(
    (v) =>
      /\.(?:m4s|ts)(?:$|[?&])/i.test(v) ||
      /\/hls\/[^?#]*\.(?:jpg|jpeg|png|webp|gif|html|js|ts|m4s|bin)(?:$|[?&])/i.test(
        v,
      ) ||
      /(?:^|[/_.-])(?:seg|segment|chunk|frag|part|s)[_-]?\d+\.(?:ts|m4s|jpg|jpeg|png|webp|gif|html|js|bin)(?:$|[?&])/i.test(
        v,
      ),
  );
}

/**
 * Validates whether a URL is a genuine .m3u8 playlist stream rather than
 * a tracking beacon, analytics image, or an embed player container.
 */
export function isM3u8StreamUrl(url: string): boolean {
  try {
    if (isEmbedPlayerUrl(url)) {
      return false;
    }
    const parsed = new URL(url);
    const pathnameLower = parsed.pathname.toLowerCase();
    if (
      pathnameLower.includes("ping.gif") ||
      pathnameLower.endsWith(".gif") ||
      pathnameLower.endsWith(".png") ||
      pathnameLower.endsWith(".jpg") ||
      pathnameLower.endsWith(".jpeg") ||
      pathnameLower.endsWith(".webp") ||
      pathnameLower.includes("/ping")
    ) {
      return false;
    }
    if (
      pathnameLower.includes(".m3u8") ||
      pathnameLower.includes("/m3u8") ||
      pathnameLower.includes(".m3u") ||
      /\/hls\d*\/.*\.txt$/i.test(pathnameLower) ||
      /\/(master|playlist|index|list|video)\.txt$/i.test(pathnameLower)
    ) {
      return true;
    }
    const format =
      parsed.searchParams.get("format") ||
      parsed.searchParams.get("type") ||
      parsed.searchParams.get("ext") ||
      parsed.searchParams.get("output");
    if (format && format.toLowerCase().includes("m3u8")) {
      return true;
    }
    return false;
  } catch (_) {
    const lower = url.toLowerCase();
    if (
      lower.includes("ping.gif") ||
      lower.endsWith(".gif") ||
      lower.endsWith(".png") ||
      lower.endsWith(".jpg") ||
      lower.endsWith(".jpeg") ||
      lower.endsWith(".webp") ||
      lower.includes("/ping")
    ) {
      return false;
    }
    return (
      lower.includes(".m3u8") ||
      lower.includes("/m3u8") ||
      /\/hls\d*\/.*\.txt($|\?)/i.test(lower) ||
      /\/(master|playlist|index|list|video)\.txt($|\?)/i.test(lower)
    );
  }
}

export const MEDIA_CHUNK_REGEX = /\.(ts|m4s|mp4|webm|mkv)($|\?)/i;
const MAX_SNIFF_BODY_BYTES = 512 * 1024;

/** Play-button selectors nudged by the stream-mode click loop. */
const STREAM_CLICK_SELECTORS = [
  ".vjs-big-play-button",
  ".player-play-button",
  "#play-button",
  ".play-button",
  '[aria-label="Play"]',
  ".fptplay-player-play",
  ".play-icon",
  // JWPlayer selectors
  ".jw-display-icon-container",
  ".jw-icon-display",
  ".jw-preview",
  ".jw-button-color",
  ".jwplayer",
];

/** Play-button selectors nudged by the VOD-mode click+inspect loop. */
const VOD_CLICK_SELECTORS = [
  ".vjs-big-play-button",
  ".player-play-button",
  "#play-button",
  ".play-button",
  '[aria-label="Play"]',
  ".play-icon",
  ".jw-display-icon-container",
  ".jwplayer",
  ".art-video-player",
];

/**
 * Stall recovery for embeds with a server picker (vidnest's cloud menu:
 * Lamda / Zeta / Filxer / Ophim). When no video shows up after
 * SERVER_CYCLE_START_MS, click through the server options one by one every
 * SERVER_CYCLE_INTERVAL_MS until some backend emits a stream. A no-op on
 * providers without such a menu.
 */
const SERVER_CYCLE_START_MS = 4000;
const SERVER_CYCLE_INTERVAL_MS = 4000;
/** Menu open animation wait before a server radio can be activated. */
const SERVER_MENU_OPEN_WAIT_MS = 1200;

/**
 * Preferred server keywords in order of quality/reliability.
 * On embed providers with a server picker (like vidnest/animanga), servers like
 * Zeta (Upcloud/Megacloud multi-bitrate 1080p) or Prime (1080p) deliver full 1080p,
 * while others (Filxer, Ophim, or default) often cap at 720p.
 */
export const PREFERRED_SERVER_KEYWORDS = [
  "beta",
  "alfa",
  "zeta",
  "prime",
  "upcloud",
  "vidcloud",
  "megacloud",
  "lamda",
];

/**
 * Extracts the highest horizontal resolution (width) declared in an HLS/DASH manifest.
 * Used to distinguish 1080p streams (width >= 1920) from 720p streams (width ~1280-1728).
 */
export function getStreamMaxWidth(body?: string): number {
  if (!body) return 0;
  let maxWidth = 0;
  for (const m of body.matchAll(/RESOLUTION=(\d+)x(\d+)/gi)) {
    if (m[1]) {
      const w = parseInt(m[1], 10);
      if (w > maxWidth) maxWidth = w;
    }
  }
  for (const m of body.matchAll(/width=["'](\d+)["']/gi)) {
    if (m[1]) {
      const w = parseInt(m[1], 10);
      if (w > maxWidth) maxWidth = w;
    }
  }
  return maxWidth;
}

/**
 * MPEG-DASH manifest detection (e.g. vidlink.pro serves clear-DASH .mpd).
 * Matches URLs whose path ends in .mpd (query string allowed after it).
 */
export function isMpdStreamUrl(url: string): boolean {
  return /\.mpd($|\?)/i.test(url);
}

const AD_PREROLL_PLAYLIST_REGEX =
  /(?:^|[\/_.-])(preroll|pre-roll|ad[-_]?break|vast|vpaid|doubleclick|googlesyndication|imasdk|spotx|springserve|adsystem)(?:[\/_.-]|$)/i;

/**
 * Detects ad / pre-roll / bumper playlists so the live-stream scraper does not
 * stop early on a short intro clip instead of the actual main stream.
 */
export function isAdOrPrerollPlaylist(url: string, body?: string): boolean {
  if (AD_PREROLL_PLAYLIST_REGEX.test(url)) {
    return true;
  }
  if (
    body &&
    body.includes("#EXT-X-ENDLIST") &&
    body.includes("#EXTINF") &&
    !body.includes("#EXT-X-STREAM-INF")
  ) {
    let totalSeconds = 0;
    for (const m of body.matchAll(/#EXTINF:([0-9.]+)/g)) {
      const sec = Number(m[1]);
      if (Number.isFinite(sec) && sec > 0) {
        totalSeconds += sec;
      }
    }
    if (totalSeconds > 0 && totalSeconds < 15) {
      return true;
    }
  }
  return false;
}

export const AD_TRACKER_REGEX =
  /(?:disable-devtool|connatix\.com|rubiconproject\.com|pubmatic\.com|openx\.net|criteo\.com|adnxs\.com|3lift\.com|sharethrough\.com|contextweb\.com|bidswitch\.net|casalemedia\.com|sonobi\.com|loopme\.me|smaato\.net|inmobi\.com|smartadserver\.com|fwmrm\.net|adsco\.re|adscale\.de|1rx\.io|iqm\.com|bidgx\.com|adform\.net|stackadapt\.com|adsrvr\.org|ingage\.tech|yellowblue\.io|gumgum\.com|turn\.com|postrelease\.com|copper6\.com|id5-sync\.com|trustedstack\.com|media\.net|google-analytics\.com|doubleclick\.net|googletagmanager\.com|adservice|scorecardresearch|quantserve|popads|popunder|exoclick|histats\.com|trafficjunky)/i;

/**
 * Per-scrape session handed to the mode-specific handlers registered via
 * `withScrapeSession`. The session owns the done-signal, timer bookkeeping
 * and the background click-loop, so capture logic can stay pure.
 */
interface ScrapeSession {
  page: Page;
  markDone: () => void;
  isDone: () => boolean;
  donePromise: Promise<void>;
  trackedTimeout: (fn: () => void, ms: number) => NodeJS.Timeout;
  trackedSleep: (ms: number) => Promise<void>;
  /** Response-body resolution promises; drained during teardown. */
  responsePromises: Promise<void>[];
  isEmbedUrl: boolean;
  /** Prebuilt origin-matched iframe loader page for embed navigation. */
  embedLoaderHtml: string;
}

/**
 * Captures network requests made by a page after navigation.
 *
 * This is the "generic" mode from qIPTV's ScraperEngine: it matches any
 * `.m3u8` URL regardless of the `/hls/` path segment, and resolves as soon
 * as the first `.m3u8` request is observed (no subtitle requirement).
 */
export class ScraperEngine {
  private browserProvider = PlaywrightBrowserProvider.shared;
  private semaphore = new Semaphore(CONFIG.SCRAPER.MAX_CONCURRENT);
  private vodSemaphore = new Semaphore(
    Math.max(1, CONFIG.SCRAPER.MAX_CONCURRENT - 1),
  );

  /**
   * Runs a browser-backed task under the shared scrape concurrency semaphore.
   * Used by specialized browser extractors so all
   * Chromium tabs respect MAX_CONCURRENT_SCRAPES while reserving a slot for
   * fast live-stream scrapes when MAX_CONCURRENT >= 2.
   */
  async runWithScrapeSlot<T>(
    task: () => Promise<T>,
    signal?: AbortSignal,
    priority: "live" | "vod" = "vod",
  ): Promise<T> {
    if (priority === "vod") {
      return this.vodSemaphore.run(
        () => this.semaphore.run(task, signal),
        signal,
      );
    }
    return this.semaphore.run(task, signal);
  }

  /**
   * Shared browser-scrape session: acquires a page from the browser pool,
   * wires the done-signal / abort / safety-timeout scaffolding, installs the
   * embed-loader route, runs navigation plus the background click loop, and
   * guarantees full teardown. Mode-specific capture handlers are registered
   * via `opts.registerHandlers`; the result is assembled from the caller's
   * own closures once the session settles.
   */
  private async withScrapeSession<T>(
    opts: {
      url: string;
      timeoutSec: number;
      logTag: string;
      loaderTitle: string;
      forceEmbed: boolean;
      signal?: AbortSignal;
      /** Max wait (ms) for pending response-body reads during teardown. */
      responseWaitMs: number;
      /** When provided, skips the response-promise wait if a stream was captured. */
      hasCapturedStream?: () => boolean;
      registerHandlers: (session: ScrapeSession) => Promise<void> | void;
      processFrame: (frame: Frame, session: ScrapeSession) => Promise<void>;
      onTick?: (
        session: ScrapeSession,
        processedFrameCount: number,
      ) => Promise<void> | void;
    },
    assemble: () => T,
  ): Promise<T> {
    const { url, timeoutSec, logTag, signal } = opts;
    const activeTimeouts = new Set<NodeJS.Timeout>();
    const trackedTimeout = (fn: () => void, ms: number): NodeJS.Timeout => {
      const id = setTimeout(() => {
        activeTimeouts.delete(id);
        fn();
      }, ms);
      activeTimeouts.add(id);
      return id;
    };
    const trackedSleep = (ms: number): Promise<void> =>
      new Promise((r) => trackedTimeout(r, ms));

    let isDone = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });
    const markDone = () => {
      if (isDone) return;
      isDone = true;
      resolveDone();
    };

    let abortHandler: (() => void) | undefined;
    if (signal) {
      abortHandler = () => {
        console.log(
          `[${logTag}] Scrape cancelled/aborted by client for ${url}`,
        );
        markDone();
      };
      if (signal.aborted) {
        abortHandler();
      } else {
        signal.addEventListener("abort", abortHandler, { once: true });
      }
    }

    // Global safety timeout
    trackedTimeout(() => {
      console.log(`[${logTag}] Global safety timeout reached for ${url}`);
      markDone();
    }, (timeoutSec + 10) * 1000);

    let page: Page | null = null;
    let acquired = false;
    const popups = new Set<Page>();
    const responsePromises: Promise<void>[] = [];

    let targetOrigin = "";
    try {
      targetOrigin = new URL(url).origin;
    } catch (_) {}
    const isEmbedUrl = opts.forceEmbed || isEmbedPlayerUrl(url);
    const embedLoaderHtml = this.buildEmbedLoaderHtml(url, opts.loaderTitle);

    const session: ScrapeSession = {
      get page() {
        return page as Page;
      },
      markDone,
      isDone: () => isDone,
      donePromise,
      trackedTimeout,
      trackedSleep,
      responsePromises,
      isEmbedUrl,
      embedLoaderHtml,
    };

    try {
      const context = await this.browserProvider.acquireContext();
      acquired = true;
      page = await context.newPage();

      // Track and immediately close any popup tabs spawned by click-jacking
      page.on("popup", (popup) => {
        popups.add(popup);
        popup.close().catch(() => {}).finally(() => popups.delete(popup));
      });

      await opts.registerHandlers(session);

      const startTime = Date.now();
      const loaderUrl =
        isEmbedUrl && targetOrigin
          ? `${targetOrigin}/strix-embed-loader.html`
          : null;

      const navigatePromise = page
        .goto(loaderUrl || url, {
          timeout: timeoutSec * 1000,
          waitUntil: "commit",
        })
        .catch((err) => {
          if (!isDone) {
            console.error(
              `[${logTag}] Navigation error for ${url}: ${err.message}`,
            );
          }
        });

      // Background loop: click play controls / inspect frames every 500ms
      (async () => {
        while (!isDone && page && !page.isClosed()) {
          let processedCount = 0;
          try {
            const mainFrame = page.mainFrame();
            const frames = page.frames().filter((f) => {
              if (f.isDetached()) return false;
              if (
                loaderUrl &&
                f === mainFrame &&
                (f.url() === "about:blank" ||
                  f.url().includes("/strix-embed-loader.html"))
              ) {
                return false;
              }
              return true;
            });
            processedCount = frames.length;
            if (frames.length > 0) {
              await Promise.all(
                frames.map((frame) =>
                  opts.processFrame(frame, session).catch(() => {}),
                ),
              );
            }
          } catch (_) {
            // Ignore frame list retrieval errors
          }
          if (!isDone && opts.onTick) {
            await Promise.resolve(opts.onTick(session, processedCount)).catch(
              () => {},
            );
          }
          await Promise.race([trackedSleep(500), donePromise]);
        }
      })();

      await Promise.race([navigatePromise, donePromise]);

      // If we haven't resolved yet, wait for the remaining timeout duration
      if (!isDone) {
        const elapsed = Date.now() - startTime;
        const remainingTimeout = timeoutSec * 1000 - elapsed;
        if (remainingTimeout > 0) {
          await Promise.race([trackedSleep(remainingTimeout), donePromise]);
        }
      }
    } catch (e) {
      console.error(`[${logTag}] Error during scraping ${url}: ${e}`);
    } finally {
      // Mark done to release any pending promise races
      markDone();

      // Clear all active timeouts
      for (const id of activeTimeouts) {
        clearTimeout(id);
      }
      activeTimeouts.clear();

      // Wait for any pending response body resolution promises to settle
      // (bounded), unless the capture is already complete.
      if (
        responsePromises.length > 0 &&
        !(opts.hasCapturedStream?.() ?? false)
      ) {
        await Promise.race([
          Promise.all(responsePromises),
          new Promise((r) => setTimeout(r, opts.responseWaitMs)),
        ]).catch(() => {});
      }

      if (popups.size > 0) {
        for (const p of popups) {
          if (!p.isClosed()) {
            await p.close().catch(() => {});
          }
        }
        popups.clear();
      }

      if (page && !page.isClosed()) {
        try {
          await page.close();
        } catch (e) {
          console.error(`[${logTag}] Error closing page: ${e}`);
        }
      }
      if (acquired) {
        await this.browserProvider.releaseContext();
      }
      if (signal && abortHandler) {
        signal.removeEventListener("abort", abortHandler);
      }
    }

    return assemble();
  }

  /** Fulfills the virtual origin-matched embed loader request. Returns true when handled. */
  private tryFulfillEmbedLoader(
    route: Route,
    session: ScrapeSession,
    reqUrl: string,
  ): boolean {
    if (session.isEmbedUrl && reqUrl.includes("/strix-embed-loader.html")) {
      route
        .fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: session.embedLoaderHtml,
        })
        .catch(() => {});
      return true;
    }
    return false;
  }

  /** Builds the virtual origin-matched iframe loader page for embed navigation. */
  private buildEmbedLoaderHtml(url: string, title: string): string {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${title}</title></head><body style="margin:0;padding:0;overflow:hidden;background:#000;"><iframe src="${url.replace(/"/g, "&quot;")}" width="100%" height="100%" style="border:none;width:100vw;height:100vh;" allow="autoplay *; fullscreen *; encrypted-media *; picture-in-picture *" loading="eager"></iframe></body></html>`;
  }

  async collectRequests(
    url: string,
    timeoutSec: number = CONFIG.SCRAPER.DEFAULT_TIMEOUT / 1000,
    resolveM3u8Body: boolean = false,
    forceEmbed: boolean = false,
    signal?: AbortSignal,
  ): Promise<RequestData[]> {
    if (signal?.aborted) {
      return [];
    }

    if (this.semaphore.activeCount >= this.semaphore.maxConcurrency) {
      console.log(
        `[SCRAPER] Concurrency limit (${this.semaphore.maxConcurrency}) reached. Queuing scrape for ${url} (queue position: ${this.semaphore.queuedCount + 1})...`,
      );
    }

    return this.semaphore.run(async () => {
      const requestsMap = new Map<string, RequestData>();
      const streamStartedAt = Date.now();
      let lastTrustedClickAt = 0;
      let trustedClickCount = 0;

      return await this.withScrapeSession(
        {
          url,
          timeoutSec,
          logTag: "SCRAPER",
          loaderTitle: "Live Stream",
          forceEmbed,
          signal,
          responseWaitMs: 2000,
          hasCapturedStream: () =>
            Array.from(requestsMap.values()).some((r) =>
              resolveM3u8Body && isM3u8StreamUrl(r.url)
                ? Boolean(r.body?.includes("#EXTM3U"))
                : r.body?.includes("#EXTM3U") ||
                  isM3u8StreamUrl(r.url) ||
                  isMpdStreamUrl(r.url),
            ),
          registerHandlers: async (session) => {
            // Block ads, trackers, images, fonts, and actual video/audio chunks.
            // Keep stylesheets enabled so player layout and getComputedStyle remain intact.
            await session.page.route("**/*", (route) => {
              const req = route.request();
              const type = req.resourceType();
              const reqUrl = req.url().toLowerCase();

              // Fulfill virtual origin-matched loader request
              if (this.tryFulfillEmbedLoader(route, session, reqUrl)) return;

              // Never block target m3u8/mpd playlists
              if (isM3u8StreamUrl(reqUrl) || isMpdStreamUrl(reqUrl)) {
                return route.continue().catch(() => {});
              }

              // Once we've already captured the target playlist, abort all subsequent requests
              if (session.isDone()) {
                return route.abort().catch(() => {});
              }

              const shouldBlock =
                type === "image" ||
                type === "font" ||
                MEDIA_CHUNK_REGEX.test(reqUrl) ||
                AD_TRACKER_REGEX.test(reqUrl);

              if (shouldBlock) {
                route.abort().catch(() => {});
              } else {
                route.continue().catch(() => {});
              }
            });

            // Record m3u8/mpd playlist requests, then wait briefly for HTTP 2xx
            // response verification (and body capture when resolveM3u8Body=true)
            // instead of stopping blindly on a potentially 403/404 or pre-roll request.
            session.page.on("request", (req: Request) => {
              const reqUrl = req.url();
              if (
                req.resourceType() !== "document" &&
                (isM3u8StreamUrl(reqUrl) || isMpdStreamUrl(reqUrl))
              ) {
                if (isAdOrPrerollPlaylist(reqUrl)) {
                  console.log(
                    `[SCRAPER] Ignoring ad/pre-roll stream request: ${reqUrl}`,
                  );
                  return;
                }
                requestsMap.set(reqUrl, {
                  url: reqUrl,
                  method: req.method(),
                  headers: req.headers(),
                  resource_type: req.resourceType(),
                  post_data: req.postData(),
                });
                // Fallback timer in case the response event never fires (e.g. opaque/redirected stream)
                session.trackedTimeout(() => {
                  if (!session.isDone() && requestsMap.has(reqUrl)) {
                    session.markDone();
                  }
                }, 2500);
              }
            });

            // Detect mpegurl Content-Type or #EXTM3U text body for fetch/xhr requests
            session.page.on("response", (response: Response) => {
              const resUrl = response.url();
              const status = response.status();
              const req = response.request();
              const rType = req.resourceType();

              if (status >= 400 && (isM3u8StreamUrl(resUrl) || isMpdStreamUrl(resUrl))) {
                console.log(
                  `[SCRAPER] Stream request returned HTTP ${status}, discarding: ${resUrl}`,
                );
                requestsMap.delete(resUrl);
                return;
              }

              const contentType = (
                response.headers()["content-type"] || ""
              ).toLowerCase();
              const contentLength = Number(response.headers()["content-length"] || 0);
              const isMpegUrl = contentType.includes("mpegurl");
              const isKnownM3u8 = isM3u8StreamUrl(resUrl);
              const isKnownMpd =
                isMpdStreamUrl(resUrl) || contentType.includes("dash+xml");
              const isFetchOrXhr = rType === "fetch" || rType === "xhr";

              const isMediaOrAsset =
                contentType.includes("image/") ||
                contentType.includes("video/") ||
                contentType.includes("audio/") ||
                contentType.includes("javascript") ||
                contentType.includes("text/css") ||
                contentType.includes("font/") ||
                contentType.includes("application/json");

              if (contentLength > MAX_SNIFF_BODY_BYTES) {
                if (
                  status >= 200 &&
                  status < 300 &&
                  (isKnownM3u8 || isKnownMpd) &&
                  !isAdOrPrerollPlaylist(resUrl)
                ) {
                  session.markDone();
                }
                return;
              }

              // Sniff known playlists plus any small non-asset fetch/xhr candidate
              const shouldSniff =
                status >= 200 &&
                status < 300 &&
                (isKnownM3u8 ||
                  isMpegUrl ||
                  isKnownMpd ||
                  (isFetchOrXhr && !isMediaOrAsset));

              if (shouldSniff) {
                const p = (async () => {
                  try {
                    const text = await Promise.race([
                      response.text(),
                      new Promise<string>((_, reject) =>
                        session.trackedTimeout(
                          () => reject(new Error("Response body timeout")),
                          3000,
                        ),
                      ),
                    ]);

                    const trimmed = text.trim();
                    const hasExtM3u = trimmed.startsWith("#EXTM3U");

                    if (hasExtM3u || isMpegUrl || isKnownMpd) {
                      if (isAdOrPrerollPlaylist(resUrl, text)) {
                        console.log(
                          `[SCRAPER] Ignoring ad/pre-roll playlist response: ${resUrl}`,
                        );
                        requestsMap.delete(resUrl);
                        return;
                      }
                      // Register or update stream target with its playlist body
                      const existing = requestsMap.get(resUrl);
                      if (existing) {
                        existing.body = text;
                      } else {
                        requestsMap.set(resUrl, {
                          url: resUrl,
                          method: req.method(),
                          headers: req.headers(),
                          resource_type: req.resourceType(),
                          post_data: req.postData(),
                          body: text,
                        });
                      }
                      console.log(
                        `[SCRAPER] Captured stream target via response sniffing (${hasExtM3u ? "#EXTM3U" : "mpegurl"}): ${resUrl}`,
                      );
                      // Mark done immediately to complete scraping in 2-3s
                      session.markDone();
                    } else if (isKnownM3u8 && resolveM3u8Body) {
                      const reqData = requestsMap.get(resUrl);
                      if (reqData) {
                        reqData.body = text;
                      }
                    }
                  } catch (_) {
                    // Ignore body read errors for non-playlist or cancelled responses
                  }
                })();
                session.responsePromises.push(p);
              }
            });
          },
          processFrame: async (frame) => {
            // Poll and click play buttons; nudge player APIs
            await frame.evaluate((selectors: string[]) => {
              const btns = document.querySelectorAll(selectors.join(", "));
              btns.forEach((btn) => {
                if (btn && typeof (btn as HTMLElement).click === "function") {
                  const style = window.getComputedStyle(btn);
                  if (style.display !== "none" && style.visibility !== "hidden") {
                    (btn as HTMLElement).click();
                  }
                }
              });

              // Trigger player APIs if present (JWPlayer / Clappr)
              try {
                const win = window as any;
                if (typeof win.jwplayer === "function") {
                  const jw =
                    win.jwplayer("player") ||
                    win.jwplayer("jwplayer") ||
                    win.jwplayer();
                  if (jw && typeof jw.play === "function") {
                    const state =
                      typeof jw.getState === "function" ? jw.getState() : "";
                    if (state !== "playing" && state !== "buffering") {
                      jw.play();
                    }
                  }
                }
                if (typeof win.Clappr === "object" || win.player?.play) {
                  win.player?.play?.();
                }
              } catch (_) {}
            }, STREAM_CLICK_SELECTORS);
          },
          onTick: async (s) => {
            // Trusted mouse click fallback for players that require Event.isTrusted
            const now = Date.now();
            if (
              !s.isDone() &&
              requestsMap.size === 0 &&
              trustedClickCount < 3 &&
              now - streamStartedAt >= 2500 &&
              now - lastTrustedClickAt >= 2500
            ) {
              lastTrustedClickAt = now;
              trustedClickCount++;
              const viewport = s.page.viewportSize() || {
                width: 1280,
                height: 720,
              };
              const x = Math.round(viewport.width / 2);
              const y = Math.round(viewport.height / 2);
              console.log(
                `[SCRAPER] No stream yet — sending trusted mouse click fallback #${trustedClickCount} at (${x}, ${y})`,
              );
              await s.page.mouse.click(x, y).catch(() => {});
            }
          },
        },
        () => {
          console.log(
            `[SCRAPER] Finished scraping ${url}, found ${requestsMap.size} requests`,
          );
          return Array.from(requestsMap.values());
        },
      );
    }, signal);
  }

  /**
   * VOD-specialized scraper: captures a primary video stream (m3u8, mp4, mkv, webm)
   * along with all subtitle tracks (VTT, SRT) from network requests, DOM <track> tags,
   * and player runtimes (JWPlayer, Artplayer, VideoJS).
   */
  async collectVideo(
    url: string,
    timeoutSec: number = 20,
    forceEmbed: boolean = false,
    signal?: AbortSignal,
    preferredServer?: string,
  ): Promise<RequestData | null> {
    if (signal?.aborted) {
      return null;
    }

    if (this.semaphore.activeCount >= this.semaphore.maxConcurrency) {
      console.log(
        `[SCRAPER-VOD] Concurrency limit (${this.semaphore.maxConcurrency}) reached. Queuing VOD scrape for ${url}...`,
      );
    }

    return this.runWithScrapeSlot(async () => {
      let capturedVideo: RequestData | null = null;
      let domVideoFallback: RequestData | null = null;
      let stagedFallbackVideo: RequestData | null = null;
      const capturedSubtitles = new Map<
        string,
        NonNullable<RequestData["subtitles"]>[number]
      >();
      let priorServerSubtitles: NonNullable<RequestData["subtitles"]> = [];
      let hasServerMenu = false;
      let serverMenuFrame: Frame | null = null;
      let menuProbeCount = 0;
      let preferredServerAttempted = false;
      let preferredServerChecking = false;
      let preferredServerName = "";
      let preferredServerSwitchedAt = 0;
      let sessionStartedAt = 0;
      // Server-cycling state (scoped to the frame hosting ServerMenu)
      let cycleStartedAt = 0;
      let lastCycleAt = 0;
      let cycleIndex = 0;
      let lastTrustedClickAt = 0;
      let trustedClickCount = 0;

      let subtitleGraceScheduled = false;
      let subtitleSettleScheduled = false;
      let idleSubGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let observedFrameUrl = "";
      const pendingMetaRequests = new Set<Request>();

      const isTrackableMetaRequest = (req: Request): boolean => {
        const rType = req.resourceType();
        if (rType !== "xhr" && rType !== "fetch") return false;
        const lower = req.url().toLowerCase();
        if (
          /\.(ts|m4s|mp4|mkv|webm|m3u8|mpd|png|jpe?g|gif|webp|ico|svg|woff2?|ttf|eot|css|js)($|\?)/i.test(
            lower,
          ) ||
          AD_TRACKER_REGEX.test(lower) ||
          /\/(?:ping|beacon|analytics|metrics|telemetry|collect|gtag|ga4|events?)(?:[/?#]|$)/i.test(
            lower,
          )
        ) {
          return false;
        }
        return true;
      };

      const finishVideoCapture = (s: ScrapeSession): void => {
        if (s.isDone()) return;
        if (capturedSubtitles.size > 0) {
          s.markDone();
          return;
        }
        if (subtitleGraceScheduled) return;
        subtitleGraceScheduled = true;
        // Event-driven grace ceiling: when metadata/caption XHRs are still in flight, allow
        // up to 5.5s for them to finish instead of cutting off slow servers prematurely.
        const graceMs =
          pendingMetaRequests.size > 0
            ? Math.max(TIMEOUTS.SCRAPER.SUBTITLE_GRACE_MS, 5_500)
            : TIMEOUTS.SCRAPER.SUBTITLE_GRACE_MS;
        s.trackedTimeout(() => {
          if (!s.isDone()) {
            s.markDone();
          }
        }, graceMs);
        if (pendingMetaRequests.size === 0) {
          scheduleIdleSubtitleFinish(s);
        }
      };

      const notifySubtitleCaptured = (s: ScrapeSession): void => {
        if (subtitleGraceScheduled && !subtitleSettleScheduled && !s.isDone()) {
          subtitleSettleScheduled = true;
          if (idleSubGraceTimer) {
            clearTimeout(idleSubGraceTimer);
            idleSubGraceTimer = null;
          }
          s.trackedTimeout(() => {
            if (!s.isDone()) {
              s.markDone();
            }
          }, TIMEOUTS.SCRAPER.SUBTITLE_SETTLE_MS);
        }
      };

      const scheduleIdleSubtitleFinish = (s: ScrapeSession): void => {
        if (
          !subtitleGraceScheduled ||
          subtitleSettleScheduled ||
          idleSubGraceTimer !== null ||
          pendingMetaRequests.size > 0 ||
          s.isDone()
        ) {
          return;
        }
        // Give JS players ~1s (two processFrame ticks) after all XHRs settle to mount
        // DOM <track> / jwplayer tracks or kick off follow-up subtitle fetches.
        idleSubGraceTimer = s.trackedTimeout(() => {
          idleSubGraceTimer = null;
          if (
            !s.isDone() &&
            !subtitleSettleScheduled &&
            pendingMetaRequests.size === 0
          ) {
            s.markDone();
          }
        }, Math.min(TIMEOUTS.SCRAPER.SUBTITLE_GRACE_MS, 1_000));
      };

      const serverKeywords = preferredServer
        ? [preferredServer.toLowerCase(), ...PREFERRED_SERVER_KEYWORDS]
        : PREFERRED_SERVER_KEYWORDS;

      const isWaitingForPreferred = (): boolean => {
        if (preferredServerChecking) return true;
        if (preferredServerSwitchedAt > 0) {
          return Date.now() - preferredServerSwitchedAt < 3000;
        }
        if (preferredServer) {
          if (!preferredServerAttempted) {
            return sessionStartedAt === 0 || Date.now() - sessionStartedAt < 5000;
          }
          return false;
        }
        if (!preferredServerAttempted) {
          // Don't penalize single-server embeds without a ServerMenu for 4.5s:
          // once 3 frame ticks (~1.5s) confirm no menu exists, accept immediately.
          if (!hasServerMenu && menuProbeCount >= 3) return false;
          return sessionStartedAt === 0 || Date.now() - sessionStartedAt < 4500;
        }
        return false;
      };

      return await this.withScrapeSession(
        {
          url,
          timeoutSec,
          logTag: "SCRAPER-VOD",
          loaderTitle: "Video Player",
          forceEmbed,
          signal,
          // Drain window that lets the m3u8 body attach to the captured video
          responseWaitMs: 1000,
          hasCapturedStream: () =>
            Boolean(
              capturedVideo &&
                (capturedVideo.body ||
                  (!isM3u8StreamUrl(capturedVideo.url) &&
                    !isMpdStreamUrl(capturedVideo.url))),
            ),
          registerHandlers: async (s) => {
            sessionStartedAt = Date.now();
            s.page.on("request", (req: Request) => {
              if (isTrackableMetaRequest(req)) {
                pendingMetaRequests.add(req);
                if (idleSubGraceTimer) {
                  clearTimeout(idleSubGraceTimer);
                  idleSubGraceTimer = null;
                }
              }
            });
            const onMetaReqSettled = (req: Request) => {
              if (pendingMetaRequests.delete(req)) {
                scheduleIdleSubtitleFinish(s);
              }
            };
            s.page.on("requestfinished", onMetaReqSettled);
            s.page.on("requestfailed", onMetaReqSettled);

            await s.page.route("**/*", (route) => {
              const req = route.request();
              const type = req.resourceType();
              const reqUrl = req.url().toLowerCase();

              if (this.tryFulfillEmbedLoader(route, s, reqUrl)) return;

              const isM3u8 = isM3u8StreamUrl(reqUrl);
              const isDirectMedia =
                /\.(mp4|mkv|webm|mpd)($|\?)/i.test(reqUrl) ||
                isMpdStreamUrl(reqUrl) ||
                type === "media";
              const isSegment = /\.(ts|m4s)($|\?)/i.test(reqUrl);

              if (isM3u8 || isDirectMedia) {
                return route.continue().catch(() => {});
              }

              // If we already verified primary video, abort all subsequent heavy video segments
              if (capturedVideo && isSegment) {
                return route.abort().catch(() => {});
              }

              if (s.isDone()) {
                return route.abort().catch(() => {});
              }

              const shouldBlock =
                type === "image" ||
                type === "font" ||
                isSegment ||
                AD_TRACKER_REGEX.test(reqUrl);

              if (shouldBlock) {
                route.abort().catch(() => {});
              } else {
                route.continue().catch(() => {});
              }
            });

            // Capture video streams that actually succeed (HTTP 200 / 206)
            s.page.on("response", (response: Response) => {
              const status = response.status();
              const resUrl = response.url();

              if (status < 200 || status >= 300) return;
              const isSegment = /\.(ts|m4s)($|\?)/i.test(resUrl);
              if (isSegment) return;

              const req = response.request();
              const rType = req.resourceType();
              const isStaticAsset =
                rType === "image" ||
                rType === "font" ||
                rType === "stylesheet" ||
                rType === "script" ||
                /\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|eot|css|js)($|\?)/i.test(resUrl) ||
                resUrl.includes("/ping");
              if (isStaticAsset) return;

              const contentType = (
                response.headers()["content-type"] || ""
              ).toLowerCase();

              const isSubUrl = /\.(vtt|srt)($|\?)/i.test(resUrl);
              const isSubMime =
                contentType.includes("text/vtt") ||
                contentType.includes("application/x-subrip");
              const isNonDialogueVtt = isNonDialogueSubtitleUrl(resUrl);
              const isChunkedHlsSubSeg =
                /(?:seg|segment|chunk|part|frag|sub|caption)[_-]?\d+\.vtt($|\?)/i.test(
                  resUrl,
                ) ||
                /[_-]\d+\.vtt($|\?)/i.test(resUrl) ||
                /\/0*\d+\.vtt($|\?)/i.test(resUrl) ||
                /fileSequence\d+\.vtt($|\?)/i.test(resUrl);
              if (
                (isSubUrl || isSubMime) &&
                !isNonDialogueVtt &&
                !isChunkedHlsSubSeg &&
                !isM3u8StreamUrl(resUrl) &&
                capturedSubtitles.size < 12
              ) {
                if (!capturedSubtitles.has(resUrl)) {
                  capturedSubtitles.set(resUrl, {
                    url: resUrl,
                    format:
                      contentType.includes("subrip") || /\.srt($|\?)/i.test(resUrl)
                        ? "srt"
                        : "vtt",
                  });
                  notifySubtitleCaptured(s);
                }
                return;
              }

              // Direct media files (mp4, mkv, webm, or native media resource type)
              // NOTE: .m3u8 and .mpd manifests must never be treated as direct media even if Chrome labels their resourceType as 'media'.
              const isDirectMedia =
                !isM3u8StreamUrl(resUrl) &&
                !isMpdStreamUrl(resUrl) &&
                !isLikelyHlsSegmentUrl(resUrl) &&
                !contentType.includes("mpegurl") &&
                !contentType.includes("dash+xml") &&
                !contentType.includes("mp2t") &&
                (/\.(mp4|mkv|webm)($|\?)/i.test(resUrl) ||
                  rType === "media" ||
                  contentType.startsWith("video/"));

              if (!capturedVideo && isDirectMedia) {
                const directData: RequestData = {
                  url: resUrl,
                  method: req.method(),
                  headers: req.headers(),
                  resource_type: req.resourceType(),
                  post_data: req.postData(),
                };
                if (!isWaitingForPreferred()) {
                  capturedVideo = directData;
                  console.log(
                    `[SCRAPER-VOD] Verified working direct media stream (HTTP ${status}): ${resUrl}`,
                  );
                  finishVideoCapture(s);
                } else if (!stagedFallbackVideo) {
                  stagedFallbackVideo = directData;
                  console.log(
                    `[SCRAPER-VOD] Observed direct media; staging as fallback while checking preferred servers...`,
                  );
                  s.trackedTimeout(() => {
                    if (!s.isDone() && !capturedVideo && stagedFallbackVideo) {
                      capturedVideo = stagedFallbackVideo;
                      console.log(
                        `[SCRAPER-VOD] Timeout waiting for preferred 1080p server; accepting direct media fallback (HTTP ${status}): ${resUrl}`,
                      );
                      finishVideoCapture(s);
                    }
                  }, TIMEOUTS.SCRAPER.DIRECT_FALLBACK_STAGE_MS);
                }
                return;
              }

              // Body-based HLS (#EXTM3U) and DASH (<MPD>) detection:
              // For any fetch, xhr, or suspected stream URL, read the response body.
              // If it starts with #EXTM3U, it is guaranteed to be an HLS playlist regardless of file extension.
              const contentLength = Number(response.headers()["content-length"] || 0);
              if (contentLength > MAX_SNIFF_BODY_BYTES) return;

              const isMpegUrl = contentType.includes("mpegurl");
              const isKnownM3u8 = isM3u8StreamUrl(resUrl);
              const isKnownMpd = isMpdStreamUrl(resUrl) || contentType.includes("dash+xml");
              const isJson = contentType.includes("application/json");
              const isIgnoredNonPlaylist =
                isJson ||
                contentType.includes("application/wasm") ||
                contentType.includes("text/vtt");
              const isFetchOrXhr =
                (rType === "fetch" || rType === "xhr" || rType === "media") &&
                !isIgnoredNonPlaylist;
              const isCandidate =
                isKnownM3u8 ||
                isKnownMpd ||
                isMpegUrl ||
                isFetchOrXhr ||
                (domVideoFallback && resUrl === domVideoFallback.url);

              if (isCandidate) {
                const p = (async () => {
                  try {
                    const text = await Promise.race([
                      response.text(),
                      new Promise<string>((_, reject) =>
                        s.trackedTimeout(
                          () => reject(new Error("Response body timeout")),
                          TIMEOUTS.SCRAPER.RESPONSE_BODY_MS,
                        ),
                      ),
                    ]);
                    const trimmed = text.trim();
                    const isHls = trimmed.startsWith("#EXTM3U") || (isMpegUrl && trimmed.includes("#EXT"));
                    const isMpd = trimmed.includes("<MPD") || (isKnownMpd && trimmed.includes("<MPD"));

                    if (isHls || isMpd) {
                      if (isAdOrPrerollPlaylist(resUrl, text)) {
                        console.log(
                          `[SCRAPER-VOD] Ignoring ad/pre-roll playlist: ${resUrl}`,
                        );
                        return;
                      }
                      const maxWidth = getStreamMaxWidth(trimmed);
                      const isHighQuality = maxWidth >= 1920;
                      const candidateData: RequestData = {
                        url: resUrl,
                        method: req.method(),
                        headers: req.headers(),
                        resource_type: req.resourceType(),
                        post_data: req.postData(),
                        body: text,
                      };

                      const canAcceptImmediately =
                        (isHighQuality && !preferredServer) ||
                        (preferredServerSwitchedAt > 0 && isHighQuality) ||
                        !isWaitingForPreferred();

                      if (!capturedVideo) {
                        if (canAcceptImmediately) {
                          capturedVideo = candidateData;
                          console.log(
                            `[SCRAPER-VOD] Verified working ${isHighQuality ? "1080p+ " : ""}${isHls ? "HLS (#EXTM3U body)" : "DASH (<MPD> body)"} stream (HTTP ${status}, maxRes: ${maxWidth > 0 ? maxWidth + "w" : "stream"}${preferredServerName ? ", server: " + preferredServerName : ""}): ${resUrl}`,
                          );
                          finishVideoCapture(s);
                        } else {
                          // Lower resolution or waiting for requested server: stage as fallback
                          stagedFallbackVideo = candidateData;
                          console.log(
                            `[SCRAPER-VOD] Observed stream with maxRes: ${maxWidth > 0 ? maxWidth + "w" : "single-rendition"}; staging as fallback while checking preferred servers...`,
                          );
                          s.trackedTimeout(() => {
                            if (!s.isDone() && !capturedVideo && stagedFallbackVideo) {
                              if (isWaitingForPreferred()) {
                                return;
                              }
                              capturedVideo = stagedFallbackVideo;
                              console.log(
                                `[SCRAPER-VOD] Timeout waiting for 1080p; accepting fallback stream (${maxWidth > 0 ? maxWidth + "w" : "stream"})`,
                              );
                              finishVideoCapture(s);
                            }
                          }, TIMEOUTS.SCRAPER.VARIANT_FALLBACK_STAGE_MS);
                        }
                      } else if (capturedVideo.url === resUrl && !capturedVideo.body) {
                        capturedVideo.body = text;
                      }
                    }
                  } catch (_) {}
                })();
                s.responsePromises.push(p);
              }
            });
          },
          processFrame: async (frame, s) => {
            const checkNotFound = !capturedVideo && !stagedFallbackVideo;
            const checkMenu =
              !preferredServerAttempted &&
              !preferredServerChecking &&
              !capturedVideo;

            const evalRes = await frame
              .evaluate(
                (args: {
                  selectors: string[];
                  checkNotFound: boolean;
                  checkMenu: boolean;
                }) => {
                  let notFoundState: string | null = null;
                  let upperText: string | null = null;
                  const getUpperText = () => {
                    if (upperText === null) {
                      upperText = (document.body?.innerText || "").toUpperCase();
                    }
                    return upperText;
                  };

                  if (args.checkNotFound) {
                    const text = getUpperText();
                    if (
                      text.includes("MEDIA NOT FOUND") ||
                      text.includes("VIDEO NOT FOUND") ||
                      text.includes("FILE WAS DELETED") ||
                      text.includes("CONTENT NOT FOUND") ||
                      text.includes("NO STREAM AVAILABLE") ||
                      text.includes("VIDEO HAS BEEN REMOVED")
                    ) {
                      notFoundState = "media_not_found";
                    } else {
                      const title = (document.title || "").toLowerCase();
                      if (title.includes("404 not found") || title === "not found") {
                        notFoundState = "title_not_found";
                      }
                    }
                  }

                  const hasMenu = args.checkMenu
                    ? Boolean(document.querySelector('[class*="ServerMenu"]'))
                    : false;

                  if (notFoundState) {
                    return {
                      notFoundState,
                      hasMenu,
                      videoSrc: "",
                      tracks: [] as Array<{
                        url: string;
                        label?: string;
                        language?: string;
                        isDefault: boolean;
                      }>,
                    };
                  }

                  // Click play controls; nudge player APIs
                  const btns = document.querySelectorAll(
                    args.selectors.join(", "),
                  );
                  btns.forEach((btn) => {
                    if (btn && typeof (btn as HTMLElement).click === "function") {
                      const style = window.getComputedStyle(btn);
                      if (
                        style.display !== "none" &&
                        style.visibility !== "hidden"
                      ) {
                        (btn as HTMLElement).click();
                      }
                    }
                  });

                  try {
                    const win = window as any;
                    if (typeof win.jwplayer === "function") {
                      const jw =
                        win.jwplayer("player") ||
                        win.jwplayer("jwplayer") ||
                        win.jwplayer();
                      if (jw && typeof jw.play === "function") {
                        const state =
                          typeof jw.getState === "function" ? jw.getState() : "";
                        if (state !== "playing" && state !== "buffering") {
                          jw.play();
                        }
                      }
                    }
                  } catch (_) {}

                  const tracks = Array.from(
                    document.querySelectorAll(
                      'video track[src], track[kind="subtitles"][src], track[kind="captions"][src]',
                    ),
                  )
                    .map((el) => {
                      const t = el as HTMLTrackElement;
                      const trackSrc = t.src || t.getAttribute("src") || "";
                      if (!trackSrc || !trackSrc.startsWith("http")) return null;
                      const kind = (t.kind || "subtitles").toLowerCase();
                      if (kind && kind !== "subtitles" && kind !== "captions") {
                        return null;
                      }
                      return {
                        url: trackSrc,
                        label: (t.label || "").trim() || undefined,
                        language: (t.srclang || "").trim() || undefined,
                        isDefault: Boolean(t.default),
                      };
                    })
                    .filter((x): x is NonNullable<typeof x> => x !== null);

                  const seenTrackUrls = new Set(tracks.map((t) => t.url));
                  const pushJsTrack = (
                    rawFile: unknown,
                    label?: unknown,
                    kind?: unknown,
                    lang?: unknown,
                    isDef?: unknown,
                  ) => {
                    const f = typeof rawFile === "string" ? rawFile.trim() : "";
                    if (!f || !f.startsWith("http") || seenTrackUrls.has(f)) return;
                    const k = typeof kind === "string" ? kind.toLowerCase() : "captions";
                    if (k && k !== "captions" && k !== "subtitles") return;
                    seenTrackUrls.add(f);
                    tracks.push({
                      url: f,
                      label:
                        typeof label === "string" ? label.trim() || undefined : undefined,
                      language:
                        typeof lang === "string" ? lang.trim() || undefined : undefined,
                      isDefault: Boolean(isDef),
                    });
                  };
                  try {
                    const ds = document.documentElement?.dataset?.strixJwTracks;
                    if (ds) {
                      const parsed = JSON.parse(ds);
                      if (Array.isArray(parsed)) {
                        for (const tr of parsed) {
                          pushJsTrack(
                            tr?.file || tr?.src || tr?.id,
                            tr?.label,
                            tr?.kind,
                            tr?.language || tr?.srclang,
                            tr?.default,
                          );
                        }
                      }
                    }
                  } catch (_) {}
                  try {
                    const win = window as any;
                    if (typeof win.jwplayer === "function") {
                      const jw =
                        win.jwplayer("player") ||
                        win.jwplayer("jwplayer") ||
                        win.jwplayer();
                      const item =
                        typeof jw?.getPlaylistItem === "function"
                          ? jw.getPlaylistItem()
                          : null;
                      if (Array.isArray(item?.tracks)) {
                        for (const tr of item.tracks) {
                          pushJsTrack(
                            tr?.file || tr?.src,
                            tr?.label,
                            tr?.kind,
                            tr?.language || tr?.srclang,
                            tr?.default,
                          );
                        }
                      }
                      const captions =
                        typeof jw?.getCaptionsList === "function"
                          ? jw.getCaptionsList()
                          : null;
                      if (Array.isArray(captions)) {
                        for (const cap of captions) {
                          pushJsTrack(
                            cap?.file || cap?.id,
                            cap?.label,
                            "captions",
                            cap?.language,
                            cap?.default,
                          );
                        }
                      }
                    }
                  } catch (_) {}

                  const videoEl = document.querySelector("video");
                  const src = videoEl?.currentSrc || videoEl?.src || "";
                  const videoSrc =
                    src.startsWith("http") && !src.startsWith("blob:") ? src : "";

                  return {
                    notFoundState,
                    hasMenu,
                    videoSrc,
                    tracks,
                  };
                },
                {
                  selectors: VOD_CLICK_SELECTORS,
                  checkNotFound,
                  checkMenu,
                },
              )
              .catch(() => null);

            if (!evalRes) return;

            const fUrl = frame.url();
            if (
              !observedFrameUrl &&
              fUrl &&
              fUrl.startsWith("http") &&
              /\/(?:movie|m|tv|show|series)\/\d{2,}/i.test(fUrl)
            ) {
              observedFrameUrl = fUrl;
            }

            for (const tr of evalRes.tracks || []) {
              if (isNonDialogueSubtitleUrl(tr.url)) {
                continue;
              }
              if (capturedSubtitles.size >= 12 && !capturedSubtitles.has(tr.url)) {
                break;
              }
              const existing = capturedSubtitles.get(tr.url);
              capturedSubtitles.set(tr.url, {
                url: tr.url,
                label: tr.label ?? existing?.label,
                language: tr.language ?? existing?.language,
                format: /\.srt($|\?)/i.test(tr.url)
                  ? "srt"
                  : existing?.format ?? "vtt",
                isDefault: tr.isDefault || existing?.isDefault,
              });
              if (!existing) {
                notifySubtitleCaptured(s);
              }
            }

            // 1. Fail-fast on DOM error messages indicating no media / deleted file / 404
            if (checkNotFound && evalRes.notFoundState) {
              console.log(
                `[SCRAPER-VOD] Fail-fast: detected upstream not-found indicator ("${evalRes.notFoundState}") for ${url}`,
              );
              s.markDone();
              return;
            }

            // Proactive high-quality server selection:
            // Check if embed has a ServerMenu. If so, proactively switch to top preferred server (Zeta, Prime, Upcloud...)
            if (
              checkMenu &&
              evalRes.hasMenu &&
              !preferredServerAttempted &&
              !preferredServerChecking &&
              !capturedVideo
            ) {
              hasServerMenu = true;
              serverMenuFrame = frame;
              preferredServerChecking = true;
              try {
                // Open menu if closed
                await frame
                  .evaluate(() => {
                    const menuButton = document.querySelector(
                      '[class*="ServerMenu"][class*="menuButton"]',
                    ) as HTMLElement | null;
                    const menuContent = document.querySelector(
                      '[class*="ServerMenu"][class*="menuContent"]',
                    );
                    if (
                      menuButton &&
                      (!menuContent ||
                        menuContent.getBoundingClientRect().width === 0)
                    ) {
                      menuButton.click();
                    }
                  })
                  .catch(() => {});

                // Small delay to allow menu animation/mounting
                await s.trackedSleep(400);

                const targetIdx = await frame
                  .evaluate((keywords: string[]) => {
                    const radios = Array.from(
                      document.querySelectorAll('[class*="ServerMenu"]'),
                    ).filter((el) => {
                      const cls = String((el as HTMLElement).className);
                      return (
                        cls.includes("radio") &&
                        !cls.includes("Label") &&
                        !cls.includes("Group") &&
                        !cls.includes("Sub") &&
                        !cls.includes("Disabled")
                      );
                    }) as HTMLElement[];

                    for (const kw of keywords) {
                      const idx = radios.findIndex((r) =>
                        (r.innerText || "").toLowerCase().includes(kw),
                      );
                      if (idx !== -1) return idx;
                    }
                    return -1;
                  }, serverKeywords)
                  .catch(() => -1);

                if (targetIdx > 0) {
                  const switched = await frame
                    .evaluate((idx: number) => {
                      const radios = Array.from(
                        document.querySelectorAll('[class*="ServerMenu"]'),
                      ).filter((el) => {
                        const cls = String((el as HTMLElement).className);
                        return (
                          cls.includes("radio") &&
                          !cls.includes("Label") &&
                          !cls.includes("Group") &&
                          !cls.includes("Sub") &&
                          !cls.includes("Disabled")
                        );
                      }) as HTMLElement[];
                      const target = radios[idx];
                      if (!target) return false;

                      const eventOpts = {
                        bubbles: true,
                        cancelable: true,
                        button: 0,
                        buttons: 1,
                      };
                      target.dispatchEvent(
                        new PointerEvent("pointerdown", {
                          ...eventOpts,
                          pointerId: 1,
                          pointerType: "mouse",
                          isPrimary: true,
                        } as PointerEventInit),
                      );
                      target.dispatchEvent(new MouseEvent("mousedown", eventOpts));
                      target.dispatchEvent(
                        new PointerEvent("pointerup", {
                          ...eventOpts,
                          pointerId: 1,
                          pointerType: "mouse",
                          isPrimary: true,
                        } as PointerEventInit),
                      );
                      target.dispatchEvent(new MouseEvent("mouseup", eventOpts));
                      target.click();
                      return (target.innerText || "").split("\n")[0]?.trim() || "";
                    }, targetIdx)
                    .catch(() => "");

                  if (switched) {
                    preferredServerName = switched;
                    preferredServerSwitchedAt = Date.now();
                    stagedFallbackVideo = null;
                    if (capturedSubtitles.size > 0) {
                      priorServerSubtitles = Array.from(
                        capturedSubtitles.values(),
                      );
                    }
                    capturedSubtitles.clear();
                    console.log(
                      `[SCRAPER-VOD] Switched to preferred high-quality server: "${switched}" (radio #${targetIdx})`,
                    );
                    lastCycleAt = Date.now();
                    s.trackedTimeout(() => {
                      if (!s.isDone() && !capturedVideo && stagedFallbackVideo) {
                        capturedVideo = stagedFallbackVideo;
                        console.log(
                          `[SCRAPER-VOD] Timeout waiting for 1080p from switched server; accepting staged stream`,
                        );
                        finishVideoCapture(s);
                      }
                    }, TIMEOUTS.SCRAPER.SWITCHED_SERVER_STAGE_MS);
                  }
                } else if (targetIdx === 0) {
                  console.log(
                    `[SCRAPER-VOD] Default server is already a preferred server (radio #0)`,
                  );
                  if (!capturedVideo && stagedFallbackVideo) {
                    capturedVideo = stagedFallbackVideo;
                    console.log(
                      `[SCRAPER-VOD] Default server is already preferred; accepting staged stream immediately`,
                    );
                    finishVideoCapture(s);
                  }
                }
              } finally {
                preferredServerAttempted = true;
                preferredServerChecking = false;
              }
            }

            // Stall recovery: cycle the embed's server picker when nothing loads.
            // Scoped strictly to `serverMenuFrame` so sibling/wrapper frames cannot steal `lastCycleAt`.
            const now = Date.now();
            if (
              hasServerMenu &&
              serverMenuFrame === frame &&
              !preferredServerChecking &&
              !capturedVideo &&
              cycleStartedAt > 0 &&
              now - cycleStartedAt >= SERVER_CYCLE_START_MS &&
              now - lastCycleAt >= SERVER_CYCLE_INTERVAL_MS
            ) {
              lastCycleAt = now;
              // 1) Open the server menu (skipped when it is already open)
              await frame
                .evaluate(() => {
                  const menuButton = document.querySelector(
                    '[class*="ServerMenu"][class*="menuButton"]',
                  ) as HTMLElement | null;
                  const menuContent = document.querySelector(
                    '[class*="ServerMenu"][class*="menuContent"]',
                  );
                  if (
                    menuButton &&
                    (!menuContent ||
                      menuContent.getBoundingClientRect().width === 0)
                  ) {
                    menuButton.click();
                  }
                })
                .catch(() => {});
              // 2) Let the menu finish animating before touching the radios
              await s.trackedSleep(SERVER_MENU_OPEN_WAIT_MS);
              // 3) Dispatch a full pointer sequence on the next server radio.
              //    Start at index 1 — index 0 is the default server that already stalled.
              const switched = await frame
                .evaluate((idx: number) => {
                  const radios = Array.from(
                    document.querySelectorAll('[class*="ServerMenu"]'),
                  ).filter((el) => {
                    const cls = String(el.className);
                    // Only the radio rows, not the group/label/sub-label shells
                    return (
                      cls.includes("radio") &&
                      !cls.includes("Label") &&
                      !cls.includes("Group") &&
                      !cls.includes("Sub")
                    );
                  }) as HTMLElement[];
                  const skipDefault = radios.length > 1 ? 1 : 0;
                  const target =
                    radios[skipDefault + (idx % (radios.length - skipDefault))];
                  if (!target) return false;

                  const eventOpts = {
                    bubbles: true,
                    cancelable: true,
                    button: 0,
                    buttons: 1,
                  };
                  target.dispatchEvent(
                    new PointerEvent("pointerdown", {
                      ...eventOpts,
                      pointerId: 1,
                      pointerType: "mouse",
                      isPrimary: true,
                    } as PointerEventInit),
                  );
                  target.dispatchEvent(new MouseEvent("mousedown", eventOpts));
                  target.dispatchEvent(
                    new PointerEvent("pointerup", {
                      ...eventOpts,
                      pointerId: 1,
                      pointerType: "mouse",
                      isPrimary: true,
                    } as PointerEventInit),
                  );
                  target.dispatchEvent(new MouseEvent("mouseup", eventOpts));
                  target.click();
                  return true;
                }, cycleIndex)
                .catch(() => false);
              if (switched) {
                cycleIndex++;
                if (capturedSubtitles.size > 0) {
                  priorServerSubtitles = Array.from(capturedSubtitles.values());
                }
                capturedSubtitles.clear();
                console.log(
                  `[SCRAPER-VOD] No stream yet — cycling embed server (option #${cycleIndex})`,
                );
              }
            }

            // Observe DOM video src as a fallback capture
            if (!capturedVideo && !domVideoFallback && evalRes.videoSrc) {
              domVideoFallback = {
                url: evalRes.videoSrc,
                method: "GET",
                headers: {},
                resource_type: "media",
                post_data: null,
              };
              console.log(
                `[SCRAPER-VOD] Observed video src from DOM: ${evalRes.videoSrc}`,
              );

              // On single-server players without a ServerMenu, the presence of videoSrc
              // indicates playback has initialized and no server picker exists.
              if (!preferredServerAttempted && !preferredServer) {
                preferredServerAttempted = true;
                if (stagedFallbackVideo && !capturedVideo) {
                  capturedVideo = stagedFallbackVideo;
                  console.log(
                    `[SCRAPER-VOD] Video playback initialized on single-server embed; accepting staged stream immediately`,
                  );
                  finishVideoCapture(s);
                }
              }

              // Allow up to 5s for the network response listener to capture verified working
              // stream headers/body, and for stall recovery to cycle servers if default is dead,
              // then markDone so the scraper doesn't stall for the full 20s timeout.
              s.trackedTimeout(() => {
                if (!s.isDone()) {
                  s.markDone();
                }
              }, TIMEOUTS.SCRAPER.DOM_VIDEO_VERIFY_MS);
            }
          },
          onTick: async (s, processedFrameCount) => {
            if (
              processedFrameCount > 0 &&
              !hasServerMenu &&
              !preferredServerAttempted &&
              !preferredServerChecking &&
              !capturedVideo
            ) {
              menuProbeCount++;
            }

            // If we have a staged stream, but we are no longer waiting for any preferred server,
            // commit the staged stream immediately so we don't stall for the fallback timeout.
            if (!capturedVideo && stagedFallbackVideo && !isWaitingForPreferred()) {
              capturedVideo = stagedFallbackVideo;
              console.log(
                `[SCRAPER-VOD] No preferred server pending; accepting staged fallback immediately`,
              );
              finishVideoCapture(s);
              return;
            }

            const now = Date.now();
            if (!cycleStartedAt && processedFrameCount > 0) {
              cycleStartedAt = now;
            }

            // Trusted mouse click fallback when player requires Event.isTrusted
            // (skipped when ServerMenu is present so we don't dismiss the menu)
            if (
              !s.isDone() &&
              !capturedVideo &&
              !stagedFallbackVideo &&
              !hasServerMenu &&
              trustedClickCount < 3 &&
              sessionStartedAt > 0 &&
              now - sessionStartedAt >= 3000 &&
              now - lastTrustedClickAt >= 2500
            ) {
              lastTrustedClickAt = now;
              trustedClickCount++;
              const viewport = s.page.viewportSize() || {
                width: 1280,
                height: 720,
              };
              const x = Math.round(viewport.width / 2);
              const y = Math.round(viewport.height / 2);
              console.log(
                `[SCRAPER-VOD] No stream yet — sending trusted mouse click fallback #${trustedClickCount} at (${x}, ${y})`,
              );
              await s.page.mouse.click(x, y).catch(() => {});
            }
          },
        },
        () => {
          if (!capturedVideo && stagedFallbackVideo) {
            capturedVideo = stagedFallbackVideo;
          }
          if (!capturedVideo && domVideoFallback) {
            capturedVideo = domVideoFallback;
          }
          if (capturedVideo) {
            capturedVideo.hasServerMenu = hasServerMenu;
            if (observedFrameUrl && !capturedVideo.frameUrl) {
              capturedVideo.frameUrl = observedFrameUrl;
            }
            const effectiveSubtitles =
              capturedSubtitles.size > 0
                ? Array.from(capturedSubtitles.values())
                : priorServerSubtitles;
            if (effectiveSubtitles.length > 0) {
              capturedVideo.subtitles = effectiveSubtitles;
            }
          }

          console.log(
            `[SCRAPER-VOD] Finished scraping VOD ${url}: video=${Boolean(capturedVideo)}`,
          );

          return capturedVideo;
        },
      );
    }, signal, "vod");
  }

  /**
   * Eagerly initialize the browser context and load auth state so the first
   * real request does not pay the startup cost. Safe to call multiple times;
   * the underlying provider dedups via a promise-based singleton.
   */
  async warmup(): Promise<void> {
    await this.browserProvider.acquireContext();
    await this.browserProvider.releaseContext();
  }

  async close(): Promise<void> {
    await this.browserProvider.close();
  }
}

export const scraperEngine = new ScraperEngine();