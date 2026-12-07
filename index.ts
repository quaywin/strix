import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";
import { CONFIG } from "./src/config";
import { logger } from "./src/logger";
import {
  proxyChunkHandler,
  proxyMpdSegHandler,
  proxyRemuxSegHandler,
  proxySubHandler,
  stripRefererHosts,
} from "./src/routes/proxy.route";
import { handleScrapeStream } from "./src/routes/stream.route";
import {
  handlePlaylist,
  handleProxyMpd,
  handleScrapeVideo,
} from "./src/routes/video.route";
import { scraperService } from "./src/services/scraper.service";

// Re-export route handlers and shared state so existing callers/tests importing from index.ts keep working
export { handleScrapeStream, handleScrapeVideo, stripRefererHosts };

export const app = new Elysia()
  .use(cors({ origin: "*" }))
  .onError(({ code, error, request }) => {
    logger.error(`${code} on ${request.method} ${request.url}`, "App", error);
    const message = error instanceof Error ? error.message : String(error);
    return new Response(JSON.stringify({ error: message }), {
      status: code === "NOT_FOUND" ? 404 : 500,
      headers: { "Content-Type": "application/json" },
    });
  })
  .get("/", () => "strix")
  .get("/scrape-stream", ({ query, request }) =>
    handleScrapeStream(query, request),
  )
  .get("/scrape-stream/:filename", ({ query, request }) =>
    handleScrapeStream(query, request),
  )
  .get("/scrape-video", ({ query, request }) =>
    handleScrapeVideo(query, request),
  )
  .get("/scrape-video/:filename", ({ query, request }) =>
    handleScrapeVideo(query, request),
  )
  .get("/playlist", ({ query, request }) => handlePlaylist(query, request))
  .get("/playlist/:filename", ({ query, request }) =>
    handlePlaylist(query, request),
  )
  .get("/proxy-mpd/:filename", ({ query, request }) =>
    handleProxyMpd(query, request),
  )
  .get("/proxy-mpd", ({ query, request }) => handleProxyMpd(query, request))
  .get("/proxy-mpd-seg/:meta/*", ({ params, request }) =>
    proxyMpdSegHandler(params.meta, params["*"], request),
  )
  .get("/proxy-remux-seg/:meta/*", ({ params, query, request }) =>
    proxyRemuxSegHandler(params.meta, query, request),
  )
  .get("/proxy-sub/subs.m3u8", ({ query, request }) =>
    proxySubHandler(query, request),
  )
  .get("/proxy-sub/caption.vtt", ({ query, request }) =>
    proxySubHandler(query, request),
  )
  .get("/proxy-sub/:filename", ({ query, request }) =>
    proxySubHandler(query, request),
  )
  .get("/proxy-sub", ({ query, request }) => proxySubHandler(query, request))
  .get("/proxy-chunk/:filename", ({ query, request }) =>
    proxyChunkHandler(query, request),
  )
  .get("/proxy-chunk", ({ query, request }) =>
    proxyChunkHandler(query, request),
  )
  .listen({
    port: CONFIG.PORT,
    idleTimeout: 120,
  });

logger.info(`strix listening on http://localhost:${CONFIG.PORT}`, "App");

// Eager warmup: launch the browser context and load auth state on boot
scraperService
  .warmup()
  .then(() => logger.info("Browser context ready (warmup complete)", "App"))
  .catch((e) => logger.error("Browser warmup failed", "App", e));
