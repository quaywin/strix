import { PlaywrightBrowserProvider } from "../BrowserProvider";
import {
  AD_TRACKER_REGEX,
  MEDIA_CHUNK_REGEX,
  scraperEngine,
} from "../ScraperEngine";
import { logger } from "../../logger";
import { smartFetch, withTimeoutSignal } from "../../utils/http";

export interface ExtractedStream {
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

/**
 * cinejoy.pk runs its own pre-transcoded HLS catalog behind a per-request
 * sealed resolve (POST /g, body sealed by crush.wasm) — so the URL can only
 * be obtained by letting their own client JS run. All that is needed from
 * the resulting page is the master.m3u8 request the player fires once the
 * resolve lands.
 *
 * Observed CDN hosts (one per "server" from api.wing.st/servers):
 *  - lightspeed.st  (movie default "secret") — requires Origin: cinejoy.pk
 *  - nebula.bright67.online (TV default "Nebula") — no auth at all
 * The URL shape is shared: /hls/{uuid}[/{n}]/master.m3u8 on a non-cinejoy
 * host, so matching is host-agnostic on purpose.
 *
 * Resolve timing (2026-11-11 probes): page load 6-20s dominates; /g →
 * master is consistently 0.4-1.3s. UUIDs outlive CONFIG.CACHE_TTL_MS
 * (≥50min observed), so callers cache the result at VOD TTL.
 */
const CINEJOY_ORIGIN = "https://cinejoy.pk";
const RESOLVE_TIMEOUT_MS = 50_000;
const PAGE_LOAD_TIMEOUT_MS = 20_000;
const MAX_ERROR_RETRIES = 4;
// cinejoy's page errors out when its client-side TMDB fetches hit
// reset-prone networks; retries must give the metadata round-trip time to
// actually complete before re-evaluating, or they burn out in seconds.
const ERROR_RETRY_COOLDOWN_MS = 5000;

/**
 * Minimal TMDB payload that satisfies cinejoy's watch page. The page fetches
 * real metadata before mounting its player, but the actual source resolve
 * (POST /g + master.m3u8) derives everything from the URL — so intercepting
 * TMDB removes the provider's only flaky dependency (api.themoviedb.org is
 * SNI-reset-prone on some networks) AND speeds the resolve up (measured
 * 6.5-20s real-metadata vs 3.6-4.7s stubbed).
 */
function tmdbStub(id: number, type: "movie" | "tv"): Record<string, unknown> {
  const isTv = type === "tv";
  return {
    id,
    ...(isTv
      ? { name: "strix", original_name: "strix" }
      : { title: "strix", original_title: "strix" }),
    overview: "",
    tagline: "",
    runtime: 110,
    episode_run_time: [22],
    release_date: "2000-01-01",
    first_air_date: "2000-01-01",
    status: "Released",
    adult: false,
    vote_average: 7,
    poster_path: null,
    backdrop_path: null,
    still_path: null,
    genres: [],
    images: { backdrops: [], posters: [], logos: [] },
    credits: { cast: [], crew: [] },
    videos: { results: [] },
    external_ids: {},
    release_dates: { results: [] },
    "watch/providers": { results: {} },
    content_ratings: { results: [] },
    seasons: [
      {
        season_number: 1,
        name: "Season 1",
        episodes: [
          {
            episode_number: 1,
            name: "Episode 1",
            overview: "",
            runtime: 22,
            air_date: "2000-01-01",
            still_path: null,
            vote_average: 7,
          },
        ],
      },
    ],
    number_of_seasons: 1,
    recommendations: { results: [] },
    similar: { results: [] },
  };
}
const MASTER_RE =
  /^https:\/\/(?!cinejoy)[a-z0-9.-]+\/hls\/[0-9a-f-]+(?:\/\d+)?\/master\.m3u8/i;

// Shared provider singleton: launchPersistentContext locks its profile dir
// per-process, so the extractor must join ScraperEngine's context instead of
// launching a second Chromium on the same userDataDir.
const provider = PlaywrightBrowserProvider.shared;

export class CinejoyExtractor {
  /**
   * Check if the given URL is a cinejoy watch page (movie or tv episode).
   */
  static canHandle(url: string): boolean {
    return /^https?:\/\/(www\.)?cinejoy\.pk\/watch\/(movie|tv)\/\d+(\/\d+)?(\/\d+)?/i.test(
      url,
    );
  }

  /**
   * Resolve the master playlist URL by running the cinejoy watch page in the
   * pooled stealth browser and capturing its player's master.m3u8 request.
   *
   * The master is returned untouched on purpose: its variants are video-only
   * with audio carried as a separate EXT-X-MEDIA rendition group, so
   * resolving to the top variant here would hand players a silent stream.
   * The downstream harvest/rewrite pipeline consumes masters as-is.
   */
  static async extract(
    watchUrl: string,
    signal?: AbortSignal,
  ): Promise<ExtractedStream> {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted", "AbortError");
    }

    const path = new URL(watchUrl).pathname;
    // /watch/movie/{tmdbId} or /watch/tv/{tmdbId}/{season}/{episode}
    const watchMatch = path.match(/^\/watch\/(movie|tv)\/(\d+)/);
    const type = (watchMatch?.[1] as "movie" | "tv") ?? "movie";
    const tmdbId = Number(watchMatch?.[2] ?? 0);

    const slotResult = await scraperEngine.runWithScrapeSlot<{
      url: string;
      body?: string;
    }>(
      async () => {
        const context = await provider.acquireContext();
        const page = await context.newPage();
        const popups = new Set<typeof page>();
        page.on("popup", (popup) => {
          popups.add(popup);
          popup.close().catch(() => {}).finally(() => popups.delete(popup));
        });

        try {
          let masterUrl: string | null = null;
          let resolveMaster: ((url: string) => void) | null = null;
          const masterPromise = new Promise<string>((res) => {
            resolveMaster = res;
          });

          let masterBody: string | undefined;
          let bodyDone = false;
          let resolveBodyWait: (() => void) | null = null;
          const bodyWaitPromise = new Promise<void>((res) => {
            resolveBodyWait = res;
          });

          // Single page-scoped route: stub TMDB and block heavy static assets,
          // media chunks, and ad trackers so Chromium doesn't waste RAM/bandwidth.
          await page.route("**/*", (route) => {
            const req = route.request();
            const reqUrl = req.url();
            if (/^https:\/\/api\.themoviedb\.org\//.test(reqUrl)) {
              return route
                .fulfill({
                  status: 200,
                  contentType: "application/json",
                  body: JSON.stringify(tmdbStub(tmdbId, type)),
                })
                .catch(() => {});
            }
            if (MASTER_RE.test(reqUrl)) {
              return route.continue().catch(() => {});
            }
            if (masterUrl || signal?.aborted) {
              return route.abort().catch(() => {});
            }
            const typeRes = req.resourceType();
            const lower = reqUrl.toLowerCase();
            if (
              typeRes === "image" ||
              typeRes === "font" ||
              typeRes === "stylesheet" ||
              MEDIA_CHUNK_REGEX.test(lower) ||
              AD_TRACKER_REGEX.test(lower)
            ) {
              return route.abort().catch(() => {});
            }
            return route.continue().catch(() => {});
          });

          page.on("request", (req) => {
            if (!masterUrl && MASTER_RE.test(req.url())) {
              masterUrl = req.url();
              resolveMaster?.(masterUrl);
            }
          });

          page.on("response", (res) => {
            if (!MASTER_RE.test(res.url()) || bodyDone) return;
            const status = res.status();
            if (status >= 200 && status < 300) {
              res
                .text()
                .then((txt) => {
                  if (txt && txt.includes("#EXTM3U")) {
                    masterBody = txt;
                  }
                })
                .catch(() => {})
                .finally(() => {
                  bodyDone = true;
                  resolveBodyWait?.();
                });
            } else if (status >= 400) {
              bodyDone = true;
              resolveBodyWait?.();
            }
          });

          const waitOrMaster = async (maxMs: number): Promise<boolean> => {
            if (masterUrl) return true;
            if (signal?.aborted) return false;
            let timerId: NodeJS.Timeout | undefined;
            let onAbort: (() => void) | undefined;
            try {
              return await new Promise<boolean>((resolve) => {
                timerId = setTimeout(() => resolve(false), maxMs);
                masterPromise.then(() => resolve(true));
                if (signal) {
                  onAbort = () => resolve(false);
                  signal.addEventListener("abort", onAbort, { once: true });
                }
              });
            } finally {
              if (timerId !== undefined) clearTimeout(timerId);
              if (signal && onAbort) {
                signal.removeEventListener("abort", onAbort);
              }
            }
          };

          const t0 = Date.now();
          logger.info(
            `cinejoy: opening ${path} in headless browser`,
            "CinejoyExtractor",
          );
          await page.goto(CINEJOY_ORIGIN + path, {
            timeout: PAGE_LOAD_TIMEOUT_MS,
            waitUntil: "commit",
          });

          let errorRetries = 0;
          let nudge = false;
          while (!masterUrl && Date.now() - t0 < RESOLVE_TIMEOUT_MS) {
            if (signal?.aborted) {
              throw new DOMException("The operation was aborted", "AbortError");
            }
            // Yield immediately the moment master.m3u8 arrives, avoiding rigid 2s sleep blocks
            const found = await waitOrMaster(1500);
            if (found || masterUrl) break;

            const st = await page
              .evaluate(() => ({
                // cinejoy's own client-side TMDB fetches fail on reset-prone
                // networks (api.themoviedb.org SNI resets); the SPA then shows
                // "Oops! We couldn't find this" — its Try Again re-runs resolve.
                errState: (document.body?.innerText ?? "").includes(
                  "couldn't find this",
                ),
                hasVideo: Boolean(document.querySelector("video")),
              }))
              .catch(() => ({ errState: false, hasVideo: false }));

            if (st.errState && errorRetries < MAX_ERROR_RETRIES) {
              errorRetries++;
              logger.info(
                `cinejoy: page error state, retrying (${errorRetries}/${MAX_ERROR_RETRIES})`,
                "CinejoyExtractor",
              );
              await page
                .getByRole("button", { name: "Try Again" })
                .click({ timeout: 3000 })
                .catch(() => {});
              await waitOrMaster(ERROR_RETRY_COOLDOWN_MS);
              continue;
            }

            // Trusted-event play nudge: the player may need one interaction on a
            // fresh profile. Only the video element / viewport center — blind
            // clicking hit nav buttons and navigated away during probing.
            if (!masterUrl && (nudge = !nudge)) {
              await page
                .locator("video")
                .first()
                .click({ timeout: 2000, force: true })
                .catch(() => {});
              if (!masterUrl && !st.hasVideo) {
                await page.mouse.click(640, 360).catch(() => {});
              }
            }
          }

          if (!masterUrl) {
            throw new Error(
              `cinejoy: no master.m3u8 captured within ${Math.round(RESOLVE_TIMEOUT_MS / 1000)}s`,
            );
          }

          // Give the in-flight browser response a short window to capture the
          // master body so we avoid a duplicate smartFetch whenever possible.
          if (!bodyDone && !signal?.aborted) {
            let timerId: NodeJS.Timeout | undefined;
            let onAbort: (() => void) | undefined;
            try {
              await new Promise<void>((resolve) => {
                timerId = setTimeout(resolve, 2500);
                bodyWaitPromise.then(resolve);
                if (signal) {
                  onAbort = () => resolve();
                  signal.addEventListener("abort", onAbort, { once: true });
                }
              });
            } finally {
              if (timerId !== undefined) clearTimeout(timerId);
              if (signal && onAbort) {
                signal.removeEventListener("abort", onAbort);
              }
            }
          }

          logger.info(
            `cinejoy: resolved master in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${masterUrl}`,
            "CinejoyExtractor",
          );
          return { url: masterUrl, body: masterBody };
        } finally {
          for (const p of popups) {
            if (!p.isClosed()) await p.close().catch(() => {});
          }
          popups.clear();
          await page.close().catch(() => {});
          await provider.releaseContext();
        }
      },
      signal,
      "vod",
    );

    const headers = {
      // lightspeed.st rejects requests without the site Origin (plain
      // curl → 404 "Removed"); nebula-family hosts ignore headers. Both
      // values match what the page's own player sends.
      origin: CINEJOY_ORIGIN,
      referer: CINEJOY_ORIGIN + path,
    };

    // Fallback fetch outside the browser semaphore slot when Chromium didn't capture the body.
    let body = slotResult.body;
    if (!body) {
      try {
        const res = await smartFetch(slotResult.url, {
          headers: { ...headers, "accept-encoding": "identity" },
          signal: withTimeoutSignal(8000, signal),
        });
        if (res.ok) {
          body = await res.text();
        }
      } catch (e) {
        logger.warn(
          `cinejoy: master body fetch failed (URL itself resolved fine): ${(e as Error).message}`,
          "CinejoyExtractor",
        );
      }
    }

    return { url: slotResult.url, headers, body };
  }
}
