import { describe, expect, it, mock } from "bun:test";
import zlib from "node:zlib";
import { app, handleScrapeStream } from "../index";
import { CONFIG } from "../src/config";
import {
  clearUnwrappedChunkCache,
  proxyChunkHandler,
  UnwrappedChunkCache,
} from "../src/routes/proxy.route";
import { scraperEngine } from "../src/scraper/ScraperEngine";
import { PlaylistHarvesterService } from "../src/services/playlistHarvester.service";
import { scraperService } from "../src/services/scraper.service";
import {
  isExternalSyncUrl,
  selectHlsSyncSampleUrls,
  SubtitleService,
} from "../src/services/subtitle.service";
import { VideoScraperService } from "../src/services/videoScraper.service";
import {
  isFmp4Segment,
  needsUnwrap,
  TS_PACKET_SIZE,
  TS_SYNC_BYTE,
  unwrapChunk,
  unwrapChunkAsync,
} from "../src/utils/cvUnwrap";
import {
  curlRequiredHosts,
  impitFetch,
  impitRequiredHosts,
  smartFetch,
  withTimeoutSignal,
} from "../src/utils/http";
import { runCoalesced, type InFlightEntry } from "../src/utils/inFlight";

describe("withTimeoutSignal", () => {
  it("fires timeout even when a non-aborted parent AbortSignal is provided", async () => {
    const parent = new AbortController();
    const combined = withTimeoutSignal(40, parent.signal);
    expect(combined.aborted).toBe(false);

    await Bun.sleep(90);
    expect(combined.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
  });

  it("aborts immediately when parent AbortSignal aborts", () => {
    const parent = new AbortController();
    const combined = withTimeoutSignal(5000, parent.signal);
    expect(combined.aborted).toBe(false);

    parent.abort();
    expect(combined.aborted).toBe(true);
  });
});

describe("PlaylistHarvesterService optimizations", () => {
  it("prioritizes video variants over 10+ subtitle renditions", async () => {
    const requestedPaths: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        requestedPaths.push(pathname);
        if (pathname === "/v1080.m3u8" || pathname === "/v720.m3u8" || pathname === "/audio.m3u8") {
          return new Response(
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:6.0,\nseg0.ts\n",
            { headers: { "Content-Type": "application/vnd.apple.mpegurl" } },
          );
        }
        if (pathname === "/seg0.ts") {
          return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const baseUrl = `http://localhost:${server.port}`;
      const subLines = Array.from({ length: 12 }, (_, i) =>
        `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Lang${i}",LANGUAGE="l${i}",URI="sub-${i}.m3u8"`,
      );
      const masterBody = [
        "#EXTM3U",
        ...subLines,
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="subs"',
        "v1080.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="aud",SUBTITLES="subs"',
        "v720.m3u8",
      ].join("\n");

      const harvester = new PlaylistHarvesterService();
      const payload = {
        video: {
          url: `${baseUrl}/master.m3u8`,
          format: "m3u8",
          headers: {},
          body: masterBody,
        },
      };

      const count = await harvester.harvestVariantPlaylists(payload);
      expect(count).toBeGreaterThanOrEqual(3);
      expect(harvester.getVariantBody(`${baseUrl}/v1080.m3u8`)).toContain("#EXTINF");
      expect(harvester.getVariantBody(`${baseUrl}/v720.m3u8`)).toContain("#EXTINF");
      expect(harvester.getVariantBody(`${baseUrl}/audio.m3u8`)).toContain("#EXTINF");
      expect(requestedPaths.some((p) => p.startsWith("/sub-"))).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  it("falls back to GET Range bytes=0-1 when HEAD returns 403 or 405 in probeSegmentPlayable", async () => {
    const methodsSeen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/media.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:5.0,\nseg.ts\n", {
            headers: { "Content-Type": "application/vnd.apple.mpegurl" },
          });
        }
        if (pathname === "/seg.ts") {
          methodsSeen.push(req.method);
          if (req.method === "HEAD") {
            return new Response(null, { status: 403 });
          }
          if (req.method === "GET" && req.headers.get("range") === "bytes=0-1") {
            return new Response(new Uint8Array([0x47, 0x40]), { status: 206 });
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const harvester = new PlaylistHarvesterService();
      const count = await harvester.harvestVariantPlaylists({
        video: {
          url: `http://localhost:${server.port}/media.m3u8`,
          format: "m3u8",
          headers: {},
        },
      });
      expect(count).toBe(1);
      expect(methodsSeen).toEqual(["HEAD", "GET"]);
    } finally {
      server.stop(true);
    }
  });

  it("does not poison failedPlaylistCache when aborted by client", async () => {
    let attempts = 0;
    const server = Bun.serve({
      port: 0,
      async fetch() {
        attempts++;
        if (attempts === 1) {
          await Bun.sleep(80);
        }
        return new Response("#EXTM3U\n#EXTINF:4.0,\nseg.ts\n", {
          headers: { "Content-Type": "application/vnd.apple.mpegurl" },
        });
      },
    });

    try {
      const harvester = new PlaylistHarvesterService();
      const url = `http://localhost:${server.port}/slow.m3u8`;
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 15);

      await expect(
        harvester.getProxiedPlaylist(
          url,
          undefined,
          "http://localhost:5005",
          controller.signal,
        ),
      ).rejects.toThrow();

      // Subsequent non-aborted request must succeed (not hit cached failure)
      const playlist = await harvester.getProxiedPlaylist(
        url,
        undefined,
        "http://localhost:5005",
      );
      expect(playlist).toContain("#EXTM3U");
    } finally {
      server.stop(true);
    }
  });
});

describe("smartFetch curlRequiredHosts", () => {
  it("does not cache host when both fetch and curl receive 403", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response("Forbidden", { status: 403 });
      },
    });

    try {
      curlRequiredHosts.delete("localhost");
      const res = await smartFetch(`http://localhost:${server.port}/denied`);
      expect(res.status).toBe(403);
      expect(curlRequiredHosts.get("localhost")).toBeUndefined();
    } finally {
      curlRequiredHosts.delete("localhost");
      server.stop(true);
    }
  });

  it("bypasses Bun fetch and routes directly to curl when host is cached", async () => {
    let hitCount = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        hitCount++;
        return new Response("ok-via-curl", { status: 200 });
      },
    });

    const originalFetch = globalThis.fetch;
    let bunFetchCalled = false;
    globalThis.fetch = (async () => {
      bunFetchCalled = true;
      return new Response("should-not-hit-bun-fetch", { status: 200 });
    }) as unknown as typeof fetch;

    try {
      curlRequiredHosts.set("localhost", true);
      const res = await smartFetch(`http://localhost:${server.port}/direct-curl`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok-via-curl");
      expect(bunFetchCalled).toBe(false);
      expect(hitCount).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
      curlRequiredHosts.delete("localhost");
      server.stop(true);
    }
  });
});

describe("handleScrapeStream OOM & binary passthrough guard", () => {
  it("streams raw MPEG-TS on extensionless octet-stream URLs without buffering as text", async () => {
    const rawTs = new Uint8Array(TS_PACKET_SIZE * 2);
    rawTs[0] = TS_SYNC_BYTE;
    rawTs[TS_PACKET_SIZE] = TS_SYNC_BYTE;

    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(rawTs, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      },
    });

    const origExtract = scraperService.extractStream.bind(scraperService);
    scraperService.extractStream = async () => ({
      url: `http://localhost:${server.port}/live/channel-1`,
      headers: {},
      fromCache: false,
      extractedAt: Date.now(),
    });

    try {
      const res = await handleScrapeStream(
        { url: "https://example.com/live/1", proxy: "1" },
        new Request("http://localhost:5005/scrape-stream"),
      );
      expect(res.status).toBe(200);
      const body = new Uint8Array(await res.arrayBuffer());
      expect(Buffer.from(body).equals(Buffer.from(rawTs))).toBe(true);
    } finally {
      scraperService.extractStream = origExtract;
      server.stop(true);
    }
  });

  it("still detects and rewrites #EXTM3U on extensionless octet-stream URLs", async () => {
    const m3u8 = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\nseg1.ts\n";
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(m3u8, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      },
    });

    const origExtract = scraperService.extractStream.bind(scraperService);
    scraperService.extractStream = async () => ({
      url: `http://localhost:${server.port}/live/channel-2`,
      headers: {},
      fromCache: false,
      extractedAt: Date.now(),
    });

    try {
      const res = await handleScrapeStream(
        { url: "https://example.com/live/2", proxy: "1" },
        new Request("http://localhost:5005/scrape-stream"),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("mpegurl");
      const text = await res.text();
      expect(text).toContain(`http://localhost:${server.port}/live/seg1.ts`);
    } finally {
      scraperService.extractStream = origExtract;
      server.stop(true);
    }
  });
});

describe("VideoScraperService & SubtitleService optimizations", () => {
  it("updates lastVerifiedAt after isPayloadAlive so consecutive cache hits skip upstream pings", async () => {
    let masterHits = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/master.m3u8") {
          masterHits++;
          return new Response("#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n", {
            headers: { "Content-Type": "application/vnd.apple.mpegurl" },
          });
        }
        return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
          headers: { "Content-Type": "video/mp2t" },
        });
      },
    });

    const service = new VideoScraperService();
    const targetUrl = "https://example.com/vod-revalidate-test";
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);

    scraperEngine.collectVideo = async () => ({
      url: `http://localhost:${server.port}/master.m3u8`,
      method: "GET",
      headers: {},
      resource_type: "media",
      post_data: null,
      body: "#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n",
    });

    try {
      await service.extractVideo(targetUrl, "http://localhost:5005");
      // Age extractedAt past STREAM_REVALIDATE_MS
      const cached = (service as any).videoCache.get(`vod:${targetUrl}`);
      expect(cached).toBeDefined();
      cached.extractedAt = Date.now() - (CONFIG.STREAM_REVALIDATE_MS + 5000);

      const hitsBeforeReval = masterHits;
      await service.extractVideo(targetUrl, "http://localhost:5005");
      expect(masterHits).toBe(hitsBeforeReval + 1);

      // Next immediate hit must NOT re-ping master.m3u8 because lastVerifiedAt was refreshed
      await service.extractVideo(targetUrl, "http://localhost:5005");
      expect(masterHits).toBe(hitsBeforeReval + 1);
    } finally {
      scraperEngine.collectVideo = origCollect;
      server.stop(true);
    }
  });

  it("prefetchDefaultSubtitles skips HLS subtitle renditions", async () => {
    const subService = new SubtitleService();
    const requestedUrls: string[] = [];
    const origGet = subService.getSubtitle.bind(subService);
    subService.getSubtitle = async (u) => {
      requestedUrls.push(u);
      return "WEBVTT\n\n";
    };

    try {
      subService.prefetchDefaultSubtitles([
        {
          url: "https://cdn.example.com/subs/vi.m3u8",
          language: "vi",
          format: "m3u8",
          isRendition: true,
        },
        {
          url: "https://cdn.example.com/subs/en.vtt",
          language: "en",
          format: "vtt",
        },
      ]);

      await Bun.sleep(10);
      expect(requestedUrls).toEqual(["https://cdn.example.com/subs/en.vtt"]);
    } finally {
      subService.getSubtitle = origGet;
    }
  });

  it("prefetchDefaultSubtitles picks one track per priority language (vi then en) when multiple en tracks precede vi", async () => {
    const subService = new SubtitleService();
    const requestedUrls: string[] = [];
    const origGet = subService.getSubtitle.bind(subService);
    subService.getSubtitle = async (u) => {
      requestedUrls.push(u);
      return "WEBVTT\n\n";
    };

    try {
      subService.prefetchDefaultSubtitles([
        { url: "https://cdn.example.com/en-1.srt", language: "en", format: "srt" },
        { url: "https://cdn.example.com/en-2.srt", language: "en", format: "srt" },
        { url: "https://cdn.example.com/en-3.srt", language: "en", format: "srt" },
        { url: "https://cdn.example.com/vi-wyzie.srt", language: "vi", format: "srt" },
      ]);

      await Bun.sleep(10);
      expect(requestedUrls).toEqual([
        "https://cdn.example.com/vi-wyzie.srt",
        "https://cdn.example.com/en-1.srt",
      ]);
    } finally {
      subService.getSubtitle = origGet;
    }
  });

  it("prefetchDefaultSubtitles follows custom CONFIG.SUBTITLE_LANGUAGES order instead of hardcoded vi,en", async () => {
    const subService = new SubtitleService();
    const requestedUrls: string[] = [];
    const origGet = subService.getSubtitle.bind(subService);
    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    CONFIG.SUBTITLE_LANGUAGES = ["es", "en"];
    subService.getSubtitle = async (u) => {
      requestedUrls.push(u);
      return "WEBVTT\n\n";
    };

    try {
      subService.prefetchDefaultSubtitles([
        { url: "https://cdn.example.com/vi.srt", language: "vi", format: "srt" },
        { url: "https://cdn.example.com/en-1.srt", language: "en", format: "srt" },
        { url: "https://cdn.example.com/es-1.srt", language: "es", format: "srt" },
      ]);

      await Bun.sleep(10);
      expect(requestedUrls).toEqual([
        "https://cdn.example.com/es-1.srt",
        "https://cdn.example.com/en-1.srt",
      ]);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      subService.getSubtitle = origGet;
    }
  });

  it("runs harvestVariantPlaylists concurrently with subtitle discovery", async () => {
    const events: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/master.m3u8") {
          events.push("harvest:start");
          await Bun.sleep(60);
          events.push("harvest:end");
          return new Response("#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n", {
            headers: { "Content-Type": "application/vnd.apple.mpegurl" },
          });
        }
        return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
          headers: { "Content-Type": "video/mp2t" },
        });
      },
    });

    const service = new VideoScraperService();
    const { subtitleService } = await import("../src/services/subtitle.service");
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);

    scraperEngine.collectVideo = async () => ({
      url: `http://localhost:${server.port}/master.m3u8`,
      method: "GET",
      headers: {},
      resource_type: "media",
      post_data: null,
    });
    subtitleService.probeVdrkSubtitleCache = async () => {
      events.push("sub:start");
      await Bun.sleep(60);
      events.push("sub:end");
      return [];
    };
    subtitleService.probeWyzieSubtitles = async () => [];
    subtitleService.probeSubdlSubtitles = async () => [];

    try {
      const t0 = Date.now();
      await service.extractVideo(
        "https://vidnest.fun/movie/999999",
        "http://localhost:5005",
      );
      const elapsed = Date.now() - t0;
      // If sequential, 60ms + 60ms >= 120ms; concurrent finishes under 110ms
      expect(elapsed).toBeLessThan(110);
      // Verify overlap: both tasks started before either finished
      const firstEnd = Math.min(
        events.indexOf("harvest:end"),
        events.indexOf("sub:end"),
      );
      expect(events.indexOf("harvest:start")).toBeLessThan(firstEnd);
      expect(events.indexOf("sub:start")).toBeLessThan(firstEnd);
    } finally {
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      server.stop(true);
    }
  });

  it("starts speculative Wyzie lookup while collectVideo is still running without duplicate post-scrape queries", async () => {
    const events: string[] = [];
    let wyzieCalls = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n", {
            headers: { "Content-Type": "application/vnd.apple.mpegurl" },
          });
        }
        if (pathname === "/en.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nEnglish line\n");
        }
        return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
          headers: { "Content-Type": "video/mp2t" },
        });
      },
    });

    const service = new VideoScraperService();
    const { subtitleService } = await import("../src/services/subtitle.service");
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBTITLE_LANGUAGES = ["vi", "en"];

    scraperEngine.collectVideo = async () => {
      events.push("collect:start");
      await Bun.sleep(90);
      events.push("collect:end");
      return {
        url: `http://localhost:${server.port}/master.m3u8`,
        method: "GET",
        headers: {},
        resource_type: "media",
        post_data: null,
      };
    };
    subtitleService.probeVdrkSubtitleCache = async () => [
      {
        url: `http://localhost:${server.port}/en.vtt`,
        language: "en",
        label: "English",
        format: "vtt",
      },
    ];
    subtitleService.probeWyzieSubtitles = async () => {
      wyzieCalls++;
      events.push("wyzie:start");
      await Bun.sleep(15);
      events.push("wyzie:end");
      return [];
    };
    subtitleService.probeSubdlSubtitles = async () => [];

    try {
      await service.extractVideo(
        "https://vidnest.fun/movie/888888",
        "http://localhost:5005",
      );
      expect(wyzieCalls).toBe(1);
      expect(events.indexOf("wyzie:start")).toBeGreaterThan(-1);
      expect(events.indexOf("wyzie:start")).toBeLessThan(
        events.indexOf("collect:end"),
      );
    } finally {
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      server.stop(true);
    }
  });

  it("runCoalesced keeps factory alive during abortGraceMs so fast retries coalesce and aborts once grace expires", async () => {
    const map = new Map<string, InFlightEntry<string>>();
    let runs = 0;
    let factoryAborted1 = false;

    const c1 = new AbortController();
    const p1 = runCoalesced(
      map,
      "k1",
      async (sig) => {
        runs++;
        sig.addEventListener("abort", () => {
          factoryAborted1 = true;
        });
        await Bun.sleep(100);
        return "ok";
      },
      c1.signal,
      undefined,
      { abortGraceMs: 80 },
    );

    await Bun.sleep(15);
    c1.abort();
    await expect(p1).rejects.toThrow("aborted");

    await Bun.sleep(25);
    expect(factoryAborted1).toBe(false);

    const c2 = new AbortController();
    const p2 = runCoalesced(
      map,
      "k1",
      async () => {
        runs++;
        return "unexpected-second-run";
      },
      c2.signal,
      undefined,
      { abortGraceMs: 80 },
    );
    await expect(p2).resolves.toBe("ok");
    expect(runs).toBe(1);
    expect(factoryAborted1).toBe(false);

    let factoryAborted2 = false;
    const c3 = new AbortController();
    const p3 = runCoalesced(
      map,
      "k2",
      async (sig) => {
        sig.addEventListener("abort", () => {
          factoryAborted2 = true;
        });
        await Bun.sleep(200);
        return "done";
      },
      c3.signal,
      undefined,
      { abortGraceMs: 40 },
    );
    await Bun.sleep(10);
    c3.abort();
    await expect(p3).rejects.toThrow("aborted");
    await Bun.sleep(70);
    expect(factoryAborted2).toBe(true);
  });
});

describe("cvUnwrap async & fMP4 fast-path", () => {
  it("recognizes fMP4 boxes and skips marker scan in needsUnwrap", () => {
    const ftyp = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const moof = new Uint8Array([0, 0, 0, 16, 0x6d, 0x6f, 0x6f, 0x66, 0, 0, 0, 0]);
    expect(isFmp4Segment(ftyp)).toBe(true);
    expect(isFmp4Segment(moof)).toBe(true);
    expect(needsUnwrap(ftyp)).toBe(false);
    expect(needsUnwrap(moof)).toBe(false);
  });

  it("unwrapChunkAsync matches sync unwrapChunk on PNG iTXt payload", async () => {
    const mockTs = new Uint8Array(TS_PACKET_SIZE * 2);
    mockTs[0] = TS_SYNC_BYTE;
    mockTs[1] = 0x10;
    mockTs[TS_PACKET_SIZE] = TS_SYNC_BYTE;
    mockTs[TS_PACKET_SIZE + 1] = 0x20;

    const compressedText = zlib.deflateSync(
      Buffer.from(Buffer.from(mockTs).toString("base64"), "utf8"),
    );
    const itxtData = Buffer.concat([
      Buffer.from("payload-0001\0", "utf8"),
      Buffer.from([1, 0, 0, 0]),
      compressedText,
    ]);
    const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = Buffer.from([
      0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
      0x1f, 0x15, 0xc4, 0x89,
    ]);
    const itxtLen = Buffer.alloc(4);
    itxtLen.writeUInt32BE(itxtData.length, 0);
    const iend = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 0xae, 0x42, 0x60, 0x82]);
    const pngWithItxt = new Uint8Array(
      Buffer.concat([pngSig, ihdr, itxtLen, Buffer.from("iTXt"), itxtData, Buffer.alloc(4), iend]),
    );

    const syncOut = unwrapChunk(pngWithItxt);
    const asyncOut = await unwrapChunkAsync(pngWithItxt);
    expect(Buffer.from(asyncOut).equals(Buffer.from(syncOut))).toBe(true);
    expect(Buffer.from(asyncOut).equals(Buffer.from(mockTs))).toBe(true);
  });

  it("/proxy-chunk passes through disguised-extension fMP4 chunks untouched", async () => {
    const fmp4 = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x35,
      0x00, 0x00, 0x00, 0x00,
    ]);
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(fmp4, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      },
    });

    try {
      const chunkUrl = `http://localhost:${server.port}/seg-1.png`;
      const res = await app.handle(
        new Request(
          `http://localhost/proxy-chunk?url=${encodeURIComponent(chunkUrl)}`,
        ),
      );
      expect(res.status).toBe(200);
      const out = new Uint8Array(await res.arrayBuffer());
      expect(Buffer.from(out).equals(Buffer.from(fmp4))).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});

describe("Media playlist single-fetch reuse", () => {
  it("preserves media playlist body so /scrape-stream?proxy=1 fetches index.m3u8 only once", async () => {
    let playlistHits = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/live/ch1/index.m3u8") {
          playlistHits++;
          return new Response("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\nseg1.js\n", {
            headers: { "Content-Type": "application/vnd.apple.mpegurl" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const embedUrl = "https://example.com/embed/test-single-fetch";
    scraperService.invalidateCache(embedUrl);
    const origCollect = scraperEngine.collectRequests.bind(scraperEngine);
    scraperEngine.collectRequests = async () => [
      {
        url: `http://localhost:${server.port}/live/ch1/index.m3u8`,
        method: "GET",
        headers: { referer: embedUrl },
        resource_type: "xhr",
        post_data: null,
      },
    ];

    try {
      const res = await handleScrapeStream(
        { url: embedUrl, proxy: "1" },
        new Request("http://localhost:5005/scrape-stream"),
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain(`http://localhost:${server.port}/live/ch1/seg1.js`);
      expect(playlistHits).toBe(1);
    } finally {
      scraperEngine.collectRequests = origCollect;
      scraperService.invalidateCache(embedUrl);
      server.stop(true);
    }
  });
});

describe("Code-review regression safeguards", () => {
  it("does not slide lastVerifiedAt forward when revalidation is skipped", async () => {
    let masterHits = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/master.m3u8") {
          masterHits++;
          return new Response("#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n", {
            headers: { "Content-Type": "application/vnd.apple.mpegurl" },
          });
        }
        return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
          headers: { "Content-Type": "video/mp2t" },
        });
      },
    });

    const service = new VideoScraperService();
    const targetUrl = "https://example.com/vod-sliding-window";
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);

    scraperEngine.collectVideo = async () => ({
      url: `http://localhost:${server.port}/master.m3u8`,
      method: "GET",
      headers: {},
      resource_type: "media",
      post_data: null,
      body: "#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n",
    });

    try {
      await service.extractVideo(targetUrl, "http://localhost:5005");
      const cached = (service as any).videoCache.get(`vod:${targetUrl}`);
      expect(cached).toBeDefined();

      // Halfway through revalidate window: cache hit must NOT bump lastVerifiedAt
      cached.extractedAt = Date.now() - Math.floor(CONFIG.STREAM_REVALIDATE_MS / 2);
      const hitsAfterExtract = masterHits;
      await service.extractVideo(targetUrl, "http://localhost:5005");
      expect(masterHits).toBe(hitsAfterExtract);
      expect(cached.lastVerifiedAt).toBeUndefined();

      // Once past STREAM_REVALIDATE_MS, revalidation MUST execute and then set lastVerifiedAt
      cached.extractedAt = Date.now() - (CONFIG.STREAM_REVALIDATE_MS + 1000);
      await service.extractVideo(targetUrl, "http://localhost:5005");
      expect(masterHits).toBe(hitsAfterExtract + 1);
      expect(typeof cached.lastVerifiedAt).toBe("number");
    } finally {
      scraperEngine.collectVideo = origCollect;
      server.stop(true);
    }
  });

  it("handles fragmented 2-4 byte initial chunks on /scrape-stream and /proxy-chunk", async () => {
    const encoder = new TextEncoder();
    const tsPayload = new Uint8Array(TS_PACKET_SIZE * 2);
    tsPayload[0] = TS_SYNC_BYTE;
    tsPayload[1] = 0x15;
    tsPayload[TS_PACKET_SIZE] = TS_SYNC_BYTE;
    tsPayload[TS_PACKET_SIZE + 1] = 0x25;

    const wrappedChunk = Buffer.concat([
      Buffer.from([0x47, 0x00]), // 2-byte decoy starting with 0x47 (must NOT fool peek)
      Buffer.from("TIKTIKRAW"),
      Buffer.from(tsPayload),
    ]);
    const fmp4Chunk = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x35,
      0x00, 0x00, 0x00, 0x00,
    ]);

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/frag.m3u8-ambiguous") {
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode("#EXT"));
              await Bun.sleep(5);
              controller.enqueue(encoder.encode("M3U\n#EXTINF:4.0,\nseg1.ts\n"));
              controller.close();
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "application/octet-stream" },
          });
        }
        if (pathname === "/frag-wrapped.png") {
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(wrappedChunk.subarray(0, 2));
              await Bun.sleep(5);
              controller.enqueue(wrappedChunk.subarray(2));
              controller.close();
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "image/png" },
          });
        }
        if (pathname === "/frag-fmp4.png") {
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(fmp4Chunk.subarray(0, 4));
              await Bun.sleep(5);
              controller.enqueue(fmp4Chunk.subarray(4));
              controller.close();
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "image/png" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const origExtract = scraperService.extractStream.bind(scraperService);
    scraperService.extractStream = async () => ({
      url: `http://localhost:${server.port}/frag.m3u8-ambiguous`,
      headers: {},
      fromCache: false,
      extractedAt: Date.now(),
    });

    try {
      // 1. /scrape-stream fragmented #EXTM3U
      const streamRes = await handleScrapeStream(
        { url: "https://example.com/frag-stream", proxy: "1" },
        new Request("http://localhost:5005/scrape-stream"),
      );
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("Content-Type")).toContain("mpegurl");
      expect(await streamRes.text()).toContain(
        `http://localhost:${server.port}/seg1.ts`,
      );

      // 2. /proxy-chunk fragmented 2B 0x47 decoy -> must still unwrap TIKTIKRAW
      const unwrapRes = await app.handle(
        new Request(
          `http://localhost/proxy-chunk?url=${encodeURIComponent(
            `http://localhost:${server.port}/frag-wrapped.png`,
          )}`,
        ),
      );
      expect(unwrapRes.status).toBe(200);
      expect(unwrapRes.headers.get("Content-Type")).toBe("video/mp2t");
      const unwrappedBytes = new Uint8Array(await unwrapRes.arrayBuffer());
      expect(Buffer.from(unwrappedBytes).equals(Buffer.from(tsPayload))).toBe(true);

      // 3. /proxy-chunk fragmented 4B+12B fMP4 -> must pass through untouched
      const fmp4Res = await app.handle(
        new Request(
          `http://localhost/proxy-chunk?url=${encodeURIComponent(
            `http://localhost:${server.port}/frag-fmp4.png`,
          )}`,
        ),
      );
      expect(fmp4Res.status).toBe(200);
      const outFmp4 = new Uint8Array(await fmp4Res.arrayBuffer());
      expect(Buffer.from(outFmp4).equals(Buffer.from(fmp4Chunk))).toBe(true);
    } finally {
      scraperService.extractStream = origExtract;
      server.stop(true);
    }
  });

  it("does not cache host in curlRequiredHosts on transient 502 fallback", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response("recovered-200", { status: 200 });
      },
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("Bad Gateway", { status: 502 })) as unknown as typeof fetch;

    try {
      curlRequiredHosts.delete("localhost");
      const res = await smartFetch(`http://localhost:${server.port}/transient-502`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("recovered-200");
      expect(curlRequiredHosts.get("localhost")).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
      curlRequiredHosts.delete("localhost");
      server.stop(true);
    }
  });

  it("returns 0 from PlaylistHarvesterService when all video variants 404 even if audio succeeds", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/audio.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:5.0,\naudio0.ts\n", {
            headers: { "Content-Type": "application/vnd.apple.mpegurl" },
          });
        }
        if (pathname === "/audio0.ts") {
          return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const baseUrl = `http://localhost:${server.port}`;
      const masterBody = [
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"',
        "dead-1080p.m3u8",
      ].join("\n");

      const harvester = new PlaylistHarvesterService();
      const count = await harvester.harvestVariantPlaylists({
        video: {
          url: `${baseUrl}/master.m3u8`,
          format: "m3u8",
          headers: {},
          body: masterBody,
        },
      });
      expect(count).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});

describe("impitFetch & 3-tier TLS impersonation", () => {
  it("forwards headers, follows 302 redirects, and strips auto-decompressed content-encoding", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req): Response {
        const u = new URL(req.url);
        if (u.pathname === "/redir") {
          return Response.redirect(`${u.origin}/headers`, 302);
        }
        if (u.pathname === "/headers") {
          return new Response(
            JSON.stringify({
              referer: req.headers.get("referer"),
              origin: req.headers.get("origin"),
              range: req.headers.get("range"),
              acceptEncoding: req.headers.get("accept-encoding"),
            }),
            { headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.pathname === "/gzip") {
          const gz = zlib.gzipSync(Buffer.from("decompressed-ok"));
          return new Response(gz, {
            headers: {
              "Content-Type": "text/plain",
              "Content-Encoding": "gzip",
              "Content-Length": String(gz.length),
            },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const hRes = await impitFetch(`http://localhost:${server.port}/headers`, {
        referer: "https://player.example/",
        origin: "https://player.example",
        range: "bytes=0-10",
        "accept-encoding": "identity",
      });
      expect(hRes).toBeInstanceOf(Response);
      expect(hRes.status).toBe(200);
      const echo = await hRes.json();
      expect(echo).toEqual({
        referer: "https://player.example/",
        origin: "https://player.example",
        range: "bytes=0-10",
        acceptEncoding: "identity",
      });

      const rRes = await impitFetch(`http://localhost:${server.port}/redir`, {});
      expect(rRes.status).toBe(200);
      expect(await rRes.json()).toHaveProperty("acceptEncoding");

      const gRes = await impitFetch(`http://localhost:${server.port}/gzip`, {});
      expect(gRes.status).toBe(200);
      expect(gRes.headers.get("content-encoding")).toBeNull();
      expect(await gRes.text()).toBe("decompressed-ok");
    } finally {
      server.stop(true);
    }
  });

  it("learns impitRequiredHosts on 403 and bypasses Bun fetch without spawning curl", async () => {
    let serverHits = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        serverHits++;
        return new Response("ok-via-impit", { status: 200 });
      },
    });

    const originalFetch = globalThis.fetch;
    let bunFetchCalls = 0;
    globalThis.fetch = (async () => {
      bunFetchCalls++;
      return new Response("JA3 Blocked", { status: 403 });
    }) as unknown as typeof fetch;

    try {
      impitRequiredHosts.delete("localhost");
      curlRequiredHosts.delete("localhost");

      // 1st call: Bun fetch returns 403 -> Tier 2 impitFetch recovers & caches host
      const res1 = await smartFetch(`http://localhost:${server.port}/chunk1.ts`);
      expect(res1.status).toBe(200);
      expect(await res1.text()).toBe("ok-via-impit");
      expect(bunFetchCalls).toBe(1);
      expect(impitRequiredHosts.get("localhost")).toBe(true);
      expect(curlRequiredHosts.get("localhost")).toBeUndefined();

      // 2nd call: skips Bun fetch completely and goes straight to impitFetch
      const res2 = await smartFetch(`http://localhost:${server.port}/chunk2.ts`);
      expect(res2.status).toBe(200);
      expect(await res2.text()).toBe("ok-via-impit");
      expect(bunFetchCalls).toBe(1);
      expect(serverHits).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
      impitRequiredHosts.delete("localhost");
      curlRequiredHosts.delete("localhost");
      server.stop(true);
    }
  });

  it("recovers transient 502 via impitFetch without pinning host to impitRequiredHosts", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response("ok-502-recovery", { status: 200 });
      },
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("Bad Gateway", { status: 502 })) as unknown as typeof fetch;

    try {
      impitRequiredHosts.delete("localhost");
      curlRequiredHosts.delete("localhost");
      const res = await smartFetch(`http://localhost:${server.port}/502-test`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok-502-recovery");
      expect(impitRequiredHosts.get("localhost")).toBeUndefined();
      expect(curlRequiredHosts.get("localhost")).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
      impitRequiredHosts.delete("localhost");
      curlRequiredHosts.delete("localhost");
      server.stop(true);
    }
  });

  it("handles 16 concurrent streaming requests with 8 mid-stream AbortSignal cancellations", async () => {
    const chunk = new Uint8Array(16 * 1024).fill(0x47);
    const server = Bun.serve({
      port: 0,
      fetch() {
        let count = 0;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (count >= 32) {
              controller.close();
              return;
            }
            count++;
            await Bun.sleep(2);
            controller.enqueue(chunk);
          },
        });
        return new Response(stream, {
          headers: { "Content-Type": "video/mp2t" },
        });
      },
    });

    try {
      const results = await Promise.all(
        Array.from({ length: 16 }, async (_, i) => {
          const ac = new AbortController();
          const shouldAbort = i % 2 === 1;
          if (shouldAbort) {
            setTimeout(
              () => ac.abort(new DOMException("Aborted", "AbortError")),
              15 + i,
            );
          }
          try {
            const res = await impitFetch(
              `http://localhost:${server.port}/seg-${i}.ts`,
              {},
              ac.signal,
            );
            const buf = await res.arrayBuffer();
            return { ok: true, aborted: false, bytes: buf.byteLength };
          } catch (err) {
            return {
              ok: false,
              aborted: ac.signal.aborted,
              name: (err as Error).name,
            };
          }
        }),
      );

      const completed = results.filter((r) => r.ok);
      const aborted = results.filter((r) => !r.ok);
      expect(completed.length).toBe(8);
      for (const c of completed) {
        expect(c.bytes).toBe(512 * 1024);
      }
      expect(aborted.length).toBe(8);
      for (const a of aborted) {
        expect(a.aborted).toBe(true);
        expect(a.name).toBe("AbortError");
      }
    } finally {
      server.stop(true);
    }
  });
});

describe("/proxy-chunk OOM guard, coalescing & unwrapped cache", () => {
  function buildPngWithKwp1Ts(packetCount: number): { png: Uint8Array; ts: Uint8Array } {
    const ts = new Uint8Array(packetCount * TS_PACKET_SIZE);
    for (let p = 0; p < packetCount; p++) {
      const base = p * TS_PACKET_SIZE;
      ts[base] = TS_SYNC_BYTE;
      ts[base + 1] = 0x40;
      ts[base + 2] = p & 0xff;
      ts[base + 3] = 0x10;
    }
    const width = 20;
    const height = 20;
    const stride = width * 3;
    const pixels = new Uint8Array(width * height * 3).fill(0xff);
    pixels.set(Buffer.from("KWP1"), 0);
    new DataView(pixels.buffer).setUint32(4, ts.length);
    pixels.set(ts, 8);
    const filtered = new Uint8Array(height * (1 + stride));
    for (let r = 0; r < height; r++) {
      filtered[r * (1 + stride)] = 0;
      filtered.set(pixels.subarray(r * stride, (r + 1) * stride), r * (1 + stride) + 1);
    }
    const mk = (t: string, d: Uint8Array) => {
      const b = new Uint8Array(12 + d.length);
      new DataView(b.buffer).setUint32(0, d.length);
      for (let i = 0; i < 4; i++) b[4 + i] = t.charCodeAt(i);
      b.set(d, 8);
      return b;
    };
    const ihdr = new Uint8Array(13);
    new DataView(ihdr.buffer).setUint32(0, width);
    new DataView(ihdr.buffer).setUint32(4, height);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const png = new Uint8Array(
      Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        mk("IHDR", ihdr),
        mk("IDAT", new Uint8Array(zlib.deflateSync(filtered))),
        mk("IEND", new Uint8Array(0)),
      ]),
    );
    return { png, ts };
  }

  it("streams valid MPEG-TS zero-buffer and enforces 25MB OOM cap even when unwrap=1 without Content-Length", async () => {
    clearUnwrappedChunkCache();
    // 1. Chunked MPEG-TS stream (no Content-Length) with ?unwrap=1
    const tsPayload = new Uint8Array(4 * TS_PACKET_SIZE);
    for (let p = 0; p < 4; p++) tsPayload[p * TS_PACKET_SIZE] = TS_SYNC_BYTE;

    // 2. Chunked 26 MB zero stream (exceeds 25 MB MAX_UNWRAP_BYTES, no Content-Length)
    const hugeChunk = new Uint8Array(1024 * 1024); // 1 MB reused slab
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/already-ts.image") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(tsPayload.subarray(0, 100));
                c.enqueue(tsPayload.subarray(100));
                c.close();
              },
            }),
            { headers: { "Content-Type": "image/png" } },
          );
        }
        let sent = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              if (sent >= 26) {
                c.close();
                return;
              }
              sent++;
              c.enqueue(hugeChunk);
            },
          }),
          { headers: { "Content-Type": "image/png" } },
        );
      },
    });

    try {
      const tsRes = await app.handle(
        new Request(
          `http://localhost/proxy-chunk/segment.ts?url=${encodeURIComponent(`http://localhost:${server.port}/already-ts.image`)}&unwrap=1`,
        ),
      );
      expect(tsRes.status).toBe(200);
      const tsOut = new Uint8Array(await tsRes.arrayBuffer());
      expect(Buffer.from(tsOut).equals(Buffer.from(tsPayload))).toBe(true);

      const hugeRes = await app.handle(
        new Request(
          `http://localhost/proxy-chunk/segment.ts?url=${encodeURIComponent(`http://localhost:${server.port}/huge.image`)}&unwrap=1`,
        ),
      );
      expect(hugeRes.status).toBe(200);
      const hugeBuf = new Uint8Array(await hugeRes.arrayBuffer());
      expect(hugeBuf.byteLength).toBe(26 * 1024 * 1024);
    } finally {
      clearUnwrappedChunkCache();
      server.stop(true);
    }
  });

  it("coalesces concurrent KWP1 requests, serves short TTL cache hits, and isolates caller abort", async () => {
    clearUnwrappedChunkCache();
    const { png, ts } = buildPngWithKwp1Ts(4);
    let hits = 0;

    const server = Bun.serve({
      port: 0,
      async fetch() {
        hits++;
        await Bun.sleep(45);
        return new Response(png as BodyInit, {
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(png.byteLength),
          },
        });
      },
    });

    try {
      const chunkUrl = `http://localhost:${server.port}/live~tplv-tiktokx-origin.image`;
      const makeReq = (signal?: AbortSignal) =>
        proxyChunkHandler(
          { url: chunkUrl, unwrap: "1" },
          new Request(
            `http://localhost:5005/proxy-chunk/segment.ts?url=${encodeURIComponent(chunkUrl)}&unwrap=1`,
            signal ? { signal } : undefined,
          ),
        );

      // 4 concurrent requests + 1 aborted caller -> upstream fetched ONCE
      const abortCtrl = new AbortController();
      setTimeout(() => abortCtrl.abort(new DOMException("Aborted", "AbortError")), 15);

      const [r1, r2, r3, r4, rAborted] = await Promise.all([
        makeReq(),
        makeReq(),
        makeReq(),
        makeReq(),
        makeReq(abortCtrl.signal),
      ]);

      expect(hits).toBe(1);
      expect(rAborted.status).toBe(499);
      for (const res of [r1, r2, r3, r4]) {
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("video/mp2t");
        const buf = new Uint8Array(await res.arrayBuffer());
        expect(Buffer.from(buf).equals(Buffer.from(ts))).toBe(true);
      }

      // Subsequent request within 15s TTL hits unwrapped cache with zero upstream fetches
      const r5 = await makeReq();
      expect(hits).toBe(1);
      expect(r5.status).toBe(200);
      expect(Buffer.from(new Uint8Array(await r5.arrayBuffer())).equals(Buffer.from(ts))).toBe(true);
    } finally {
      clearUnwrappedChunkCache();
      server.stop(true);
    }
  });

  it("evicts expired cache entries before fresh LRU entries and detaches oversized backing buffers", () => {
    const cache = new UnwrappedChunkCache(100, 1000, 80);

    // Insert Entry A (fresh, expires at 2000) and Entry B (older? no, A is oldest & fresh, B is newer & expired)
    const aBytes = new Uint8Array(60).fill(1);
    const bBytes = new Uint8Array(35).fill(2);
    cache.set("a", { bytes: aBytes, contentType: "video/mp2t", cacheControl: null }, 1000); // expires 2000
    cache.set("b", { bytes: bBytes, contentType: "video/mp2t", cacheControl: null }, 500);  // expires 1500
    // Refresh "b" so "a" is oldest in Map order, then advance clock past b's TTL (1500) but inside a's TTL (2000)
    // Wait: insert order is a(expires 2000) then b(expires 1500), so "a" IS oldest!
    // Inserting c(35B) at now=1600 must evict expired "b" instead of fresh oldest "a".
    const cRawBuf = new Uint8Array(200); // >1.25x backing buffer -> detached to 35B
    const cSlice = cRawBuf.subarray(0, 35);
    cSlice.fill(3);
    cache.set("c", { bytes: cSlice, contentType: "video/mp4", cacheControl: null }, 1600);

    expect(cache.get("b", 1600)).toBeUndefined();
    expect(cache.get("a", 1600)).toBeDefined();
    const gotC = cache.get("c", 1600)!;
    expect(gotC.bytes.byteLength).toBe(35);
    expect(gotC.bytes.buffer.byteLength).toBe(35);
    expect(cache.currentBytes).toBe(95);
  });

  it("caps coalesced error response bodies and auto-cancels unclaimed passthrough streams", async () => {
    clearUnwrappedChunkCache();
    let streamCancelled = false;

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/big-error.image") {
          return new Response("E".repeat(128 * 1024), {
            status: 403,
            headers: { "Content-Type": "text/plain" },
          });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(c) {
              // Send <376 bytes first so readPeekChunks pauses for the second chunk,
              // then abort fires mid-peek to verify stream cancellation cleanup.
              const hdr = new Uint8Array(400);
              hdr[0] = TS_SYNC_BYTE;
              hdr[TS_PACKET_SIZE] = TS_SYNC_BYTE;
              c.enqueue(hdr.subarray(0, 200));
              await Bun.sleep(30);
              try {
                c.enqueue(hdr.subarray(200));
              } catch (_) {}
            },
            cancel() {
              streamCancelled = true;
            },
          }),
          { headers: { "Content-Type": "image/png" } },
        );
      },
    });

    try {
      const errUrl = `http://localhost:${server.port}/big-error.image`;
      const errRes = await proxyChunkHandler(
        { url: errUrl, unwrap: "1" },
        new Request(`http://localhost:5005/proxy-chunk/segment.ts?url=${encodeURIComponent(errUrl)}&unwrap=1`),
      );
      expect(errRes.status).toBe(403);
      const errBody = new Uint8Array(await errRes.arrayBuffer());
      expect(errBody.byteLength).toBe(64 * 1024);

      const streamUrl = `http://localhost:${server.port}/slow-ts.image`;
      const ac = new AbortController();
      setTimeout(() => ac.abort(new DOMException("Aborted", "AbortError")), 10);
      const cancelledRes = await proxyChunkHandler(
        { url: streamUrl, unwrap: "1" },
        new Request(
          `http://localhost:5005/proxy-chunk/segment.ts?url=${encodeURIComponent(streamUrl)}&unwrap=1`,
          { signal: ac.signal },
        ),
      );
      expect(cancelledRes.status).toBe(499);
      await Bun.sleep(40);
      expect(streamCancelled).toBe(true);
    } finally {
      clearUnwrappedChunkCache();
      server.stop(true);
    }
  });

  it("samples >80-segment HLS subtitle renditions during sync, detects Subdl pending sync, and caches synced VTT", async () => {
    // 1. Sample count check
    const manySegs = Array.from({ length: 200 }, (_, i) => `https://cdn.example.com/sub-${i}.vtt`);
    const sampled = selectHlsSyncSampleUrls(manySegs);
    expect(sampled.length).toBeLessThanOrEqual(60);
    expect(sampled[0]).toBe(manySegs[0]);
    expect(sampled[sampled.length - 1]).toBe(manySegs[199]);

    // 2. isExternalSyncUrl includes both Wyzie and Subdl
    expect(isExternalSyncUrl("https://sub.wyzie.io/c/1/id/2")).toBe(true);
    expect(isExternalSyncUrl("https://dl.subdl.com/subtitle/123.zip")).toBe(true);

    // 3. Large HLS rendition sync sampling does not pollute subCache and caches synced VTT
    const svc = new SubtitleService();
    let segFetches = 0;
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/sub-rendition.m3u8") {
          const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:10"];
          for (let i = 0; i < 120; i++) {
            lines.push("#EXTINF:10.0,", `/s-${i}.vtt`);
          }
          return new Response(lines.join("\n"));
        }
        if (p.startsWith("/s-")) {
          segFetches++;
          const idx = Number(p.slice(3, -4));
          const t0 = idx * 10;
          const fmt = (sec: number) => {
            const h = String(Math.floor(sec / 3600)).padStart(2, "0");
            const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
            const s = String(sec % 60).padStart(2, "0");
            return `${h}:${m}:${s}.000`;
          };
          return new Response(`WEBVTT\n\n${fmt(t0 + 2)} --> ${fmt(t0 + 4)}\nCue ${idx}\n`);
        }
        if (p === "/ext-sub.srt") {
          // 40 cues shifted by -5s (matches ref after +5s offset!)
          const blocks: string[] = [];
          for (let i = 0; i < 40; i++) {
            const t = i * 30 - 3;
            const s = Math.max(0, t);
            const fmt = (sec: number) => {
              const h = String(Math.floor(sec / 3600)).padStart(2, "0");
              const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
              const ss = String(sec % 60).padStart(2, "0");
              return `${h}:${m}:${ss},000`;
            };
            blocks.push(`${i + 1}\n${fmt(s)} --> ${fmt(s + 2)}\nLine ${i}`);
          }
          return new Response(blocks.join("\n\n"));
        }
        return new Response("Not found", { status: 404 });
      },
    });

    try {
      const refUrl = `http://localhost:${srv.port}/sub-rendition.m3u8`;
      const targetUrl = `http://localhost:${srv.port}/ext-sub.srt`;
      const ok = await (svc as unknown as {
        calibrateSubtitleTrack: (
          t: { url: string; format: "srt" },
          r: { url: string; isRendition: boolean },
        ) => Promise<boolean>;
      }).calibrateSubtitleTrack(
        { url: targetUrl, format: "srt" },
        { url: refUrl, isRendition: true },
      );

      expect(segFetches).toBeLessThanOrEqual(60);
      expect(ok).toBe(true);
      expect(svc.hasSubtitleSync(targetUrl)).toBe(true);

      // First getSubtitle populates syncedVttCache; second returns identical transformed VTT
      const v1 = await svc.getSubtitle(targetUrl);
      const v2 = await svc.getSubtitle(targetUrl);
      expect(v1).toBe(v2);
      expect(v1).not.toContain("00:00:00.000 -->");
    } finally {
      srv.stop(true);
    }
  });
});
