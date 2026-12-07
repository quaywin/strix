import { describe, expect, it } from "bun:test";
import { app } from "../index";
import { CONFIG } from "../src/config";
import { scraperEngine } from "../src/scraper/ScraperEngine";
import { playlistHarvesterService } from "../src/services/playlistHarvester.service";
import { scraperService } from "../src/services/scraper.service";
import { subtitleService } from "../src/services/subtitle.service";
import { videoScraperService } from "../src/services/videoScraper.service";
import {
  buildDashVariantUrl,
  convertDashMpdToHls,
  encodeDashProxyMeta,
  isDashMpdBody,
  parseDashVariantUrl,
  parseIsoDurationSec,
  rewriteMpdManifest,
} from "../src/utils/dashToHls";

const YENIME_STYLE_MPD = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT15.0S" minBufferTime="PT4.0S">
  <BaseURL>https://proxy-cdn.example.com/seg/abc123/</BaseURL>
  <Period id="0" start="PT0.0S">
    <AdaptationSet id="0" contentType="video" frameRate="24000/1001" maxWidth="1920" maxHeight="1080">
      <Representation id="0" mimeType="video/mp4" codecs="hev1.1.6.L120.90" bandwidth="1600000" width="1920" height="1080">
        <SegmentTemplate timescale="24000" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="120000" r="2"/>
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
      <Representation id="1" mimeType="video/mp4" codecs="hev1.1.6.L93.90" bandwidth="800000" width="1280" height="720">
        <SegmentTemplate timescale="24000" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="120000" r="2"/>
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
    <AdaptationSet id="1" contentType="audio" lang="eng">
      <Representation id="3" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="128000" audioSamplingRate="48000">
        <SegmentTemplate timescale="48000" initialization="init-stream$RepresentationID$.m4s" media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="240000" r="2"/>
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

describe("DASH MPD to HLS Conversion & Proxying", () => {
  it("parses ISO 8601 durations and detects MPD XML bodies accurately", () => {
    expect(parseIsoDurationSec("PT58M7.9S")).toBeCloseTo(3487.9, 3);
    expect(parseIsoDurationSec("PT1H2M3.5S")).toBeCloseTo(3723.5, 3);
    expect(parseIsoDurationSec("P1DT0H0M10S")).toBe(86410);
    expect(isDashMpdBody(YENIME_STYLE_MPD)).toBe(true);
    expect(isDashMpdBody("#EXTM3U\n#EXTINF:5,\nseg.ts")).toBe(false);
  });

  it("converts Clear-DASH fMP4 SegmentTimeline MPD into HLS v6 Master + Media playlists", () => {
    const res = convertDashMpdToHls(
      YENIME_STYLE_MPD,
      "https://proxy-cdn.example.com/manifest.mpd?id=1",
    );
    expect(res).not.toBeNull();
    expect(res!.durationSec).toBe(15);
    expect(res!.frameRate).toBeCloseTo(23.976, 3);
    expect(res!.maxWidth).toBe(1920);
    expect(res!.maxHeight).toBe(1080);

    // Master includes demuxed audio group and both sorted video variants
    expect(res!.masterPlaylist).toContain("#EXT-X-VERSION:6");
    expect(res!.masterPlaylist).toContain(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES',
    );
    expect(res!.masterPlaylist).toContain('RESOLUTION=1920x1080,FRAME-RATE=23.976,CODECS="hev1.1.6.L120.90,mp4a.40.2",AUDIO="audio"');
    expect(res!.masterPlaylist).toContain("RESOLUTION=1280x720");

    // 2 video + 1 audio media playlists generated
    expect(res!.mediaPlaylists.size).toBe(3);

    const video1080Key = [...res!.mediaPlaylists.keys()].find((u) =>
      u.includes("video-0"),
    )!;
    const video1080Body = res!.mediaPlaylists.get(video1080Key)!;
    expect(video1080Body).toContain(
      '#EXT-X-MAP:URI="https://proxy-cdn.example.com/seg/abc123/init-stream0.m4s"',
    );
    expect(video1080Body).toContain(
      "https://proxy-cdn.example.com/seg/abc123/chunk-stream0-00001.m4s",
    );
    expect(video1080Body).toContain(
      "https://proxy-cdn.example.com/seg/abc123/chunk-stream0-00003.m4s",
    );
    expect(video1080Body).toContain("#EXTINF:5,");
    expect(video1080Body).toContain("#EXT-X-ENDLIST");

    const audioKey = [...res!.mediaPlaylists.keys()].find((u) =>
      u.includes("audio-2"),
    )!;
    const audioBody = res!.mediaPlaylists.get(audioKey)!;
    expect(audioBody).toContain(
      '#EXT-X-MAP:URI="https://proxy-cdn.example.com/seg/abc123/init-stream3.m4s"',
    );
    expect(audioBody).toContain(
      "https://proxy-cdn.example.com/seg/abc123/chunk-stream3-00003.m4s",
    );
  });

  it("supports AdaptationSet-level SegmentTemplate, fixed @duration without SegmentTimeline, and $Time$ variables", () => {
    const sharedTplMpd = `<MPD type="static" mediaPresentationDuration="PT12.0S">
      <Period>
        <AdaptationSet contentType="video" mimeType="video/mp4" codecs="avc1.640028" frameRate="24" width="1280" height="720">
          <SegmentTemplate timescale="1000" duration="4000" startNumber="0" initialization="v/$RepresentationID$/init.mp4?tok=1" media="v/$RepresentationID$/seg-$Number$.m4s?tok=1"/>
          <Representation id="hd" bandwidth="2500000"/>
        </AdaptationSet>
      </Period>
    </MPD>`;
    const res = convertDashMpdToHls(sharedTplMpd, "https://cdn.example.com/dash/stream.mpd");
    expect(res).not.toBeNull();
    const body = [...res!.mediaPlaylists.values()][0]!;
    expect(body).toContain('#EXT-X-MAP:URI="https://cdn.example.com/dash/v/hd/init.mp4?tok=1"');
    expect(body).toContain("https://cdn.example.com/dash/v/hd/seg-0.m4s?tok=1");
    expect(body).toContain("https://cdn.example.com/dash/v/hd/seg-2.m4s?tok=1");
    expect(body).not.toContain("seg-3.m4s");

    const timeTplMpd = `<MPD type="static">
      <Period>
        <AdaptationSet contentType="video" mimeType="video/mp4">
          <SegmentTemplate timescale="90000" initialization="init-$RepresentationID$.mp4" media="chunk-$RepresentationID$-$Time$.m4s">
            <SegmentTimeline>
              <S t="180000" d="90000" r="1"/>
            </SegmentTimeline>
          </SegmentTemplate>
          <Representation id="1" bandwidth="1000000" width="854" height="480"/>
        </AdaptationSet>
      </Period>
    </MPD>`;
    const timeRes = convertDashMpdToHls(timeTplMpd, "https://cdn.example.com/live/m.mpd");
    expect(timeRes).not.toBeNull();
    const timeBody = [...timeRes!.mediaPlaylists.values()][0]!;
    expect(timeBody).toContain("https://cdn.example.com/live/chunk-1-180000.m4s");
    expect(timeBody).toContain("https://cdn.example.com/live/chunk-1-270000.m4s");
  });

  it("returns null for DRM ContentProtection, dynamic live MPDs, and SegmentBase byte-range MPDs", () => {
    const drmMpd = `<MPD type="static" mediaPresentationDuration="PT10S"><Period><AdaptationSet contentType="video"><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/><Representation id="0" bandwidth="1000"><SegmentTemplate timescale="1" duration="5" media="$Number$.m4s"/></Representation></AdaptationSet></Period></MPD>`;
    expect(convertDashMpdToHls(drmMpd, "https://cdn.example.com/drm.mpd")).toBeNull();

    const liveMpd = `<MPD type="dynamic"><Period><AdaptationSet contentType="video"><Representation id="0" bandwidth="1000"><SegmentTemplate timescale="1" duration="5" media="$Number$.m4s"/></Representation></AdaptationSet></Period></MPD>`;
    expect(convertDashMpdToHls(liveMpd, "https://cdn.example.com/live.mpd")).toBeNull();

    const segBaseMpd = `<MPD type="static" mediaPresentationDuration="PT10S"><Period><AdaptationSet contentType="video"><Representation id="0" mimeType="video/mp4" bandwidth="1000"><BaseURL>movie.mp4</BaseURL><SegmentBase indexRange="0-999"/></Representation></AdaptationSet></Period></MPD>`;
    expect(convertDashMpdToHls(segBaseMpd, "https://cdn.example.com/base.mpd")).toBeNull();
  });

  it("serves converted Clear-DASH via /scrape-video as HLS .m3u8 with embedded subtitles and header-preserving /proxy-chunk segments (stateless after cache clear)", async () => {
    const pageUrl = "https://player.cinezo.live/embed/movie/991001";
    const mpdUrl = "https://proxy-cdn.example.com/manifest.mpd?id=1";
    const chromeUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi"];
    videoScraperService.invalidateCache(pageUrl);

    const seenSegmentHeaders: Array<{ url: string; ref: string | null; ua: string | null }> = [];
    const fakeFmp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x35]);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      const hdrs = new Headers(init?.headers);
      if (u === mpdUrl) {
        return new Response(YENIME_STYLE_MPD, {
          headers: { "Content-Type": "application/dash+xml" },
        });
      }
      if (u.startsWith("https://proxy-cdn.example.com/seg/abc123/")) {
        seenSegmentHeaders.push({
          url: u,
          ref: hdrs.get("referer"),
          ua: hdrs.get("user-agent"),
        });
        if (hdrs.get("referer") !== "https://player.cinezo.live/" || hdrs.get("user-agent") !== chromeUa) {
          return new Response("Forbidden by CF", { status: 403 });
        }
        return new Response(fakeFmp4Bytes, {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [
      {
        url: "https://cache.vdrk.site/v2/movie/991001/Vietnamese.vtt",
        label: "Vietnamese",
        language: "vi",
        format: "vtt",
        isDefault: true,
      },
    ];
    subtitleService.probeWyzieSubtitles = async () => [];
    subtitleService.probeSubdlSubtitles = async () => [];

    scraperEngine.collectVideo = (async () => ({
      url: mpdUrl,
      method: "GET",
      headers: {
        referer: "https://player.cinezo.live/",
        origin: "https://player.cinezo.live",
        "user-agent": chromeUa,
      },
      resource_type: "xhr",
      post_data: null,
      body: YENIME_STYLE_MPD,
    })) as typeof scraperEngine.collectVideo;

    try {
      // Simulate QtEmbedded player calling /scrape-video directly (previously failed with 302 -> 403)
      const res = await app.handle(
        new Request(
          `http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}`,
          {
            headers: {
              "user-agent": "Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHT)",
            },
          },
        ),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("application/vnd.apple.mpegurl");
      const masterText = await res.text();
      expect(masterText).toContain("#EXT-X-MEDIA:TYPE=SUBTITLES");
      expect(masterText).toContain('LANGUAGE="vi"');
      expect(masterText).toContain("#EXT-X-MEDIA:TYPE=AUDIO");
      expect(masterText).toContain("__strix_dash_rep");

      const variantUrl = masterText
        .split(/\r?\n/)
        .find((l) => l.includes("/playlist?url=") && l.includes("video-0"))!
        .trim();
      expect(variantUrl).toBeTruthy();

      // Clear cached variant body to prove /playlist ALSO recovers statelessly from base MPD
      const parsedVar = new URL(variantUrl);
      const rawRepUrl = parsedVar.searchParams.get("url")!;
      playlistHarvesterService.deleteVariantBodies([rawRepUrl]);

      const plRes = await app.handle(
        new Request(variantUrl.replace(/^http:\/\/[^/]+/, "http://localhost")),
      );
      expect(plRes.status).toBe(200);
      const plText = await plRes.text();
      expect(plText).toContain("#EXT-X-MAP:URI=");
      expect(plText).toContain("/proxy-chunk/segment.mp4?");

      const mapLine = plText.match(/#EXT-X-MAP:URI="([^"]+)"/)![1]!;
      const segRes = await app.handle(
        new Request(mapLine.replace(/^http:\/\/[^/]+/, "http://localhost"), {
          headers: { "user-agent": "Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHT)" },
        }),
      );
      expect(segRes.status).toBe(200);
      expect(new Uint8Array(await segRes.arrayBuffer())).toEqual(fakeFmp4Bytes);
      expect(seenSegmentHeaders[0]?.url).toBe(
        "https://proxy-cdn.example.com/seg/abc123/init-stream0.m4s",
      );
      expect(seenSegmentHeaders[0]?.ref).toBe("https://player.cinezo.live/");
      expect(seenSegmentHeaders[0]?.ua).toBe(chromeUa);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
    }
  });

  it("falls back to rewritten MPD proxy (instead of 302 redirect) and proxies segments through /proxy-mpd-seg with SSRF protection", async () => {
    const pageUrl = "https://player.cinezo.live/embed/movie/992002";
    const mpdUrl = "https://cdn-segbase.example.com/dash/manifest.mpd?sig=1";
    const segBaseMpd = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT20.0S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="0" bandwidth="2000000">
        <BaseURL>media/movie-1080p.mp4</BaseURL>
        <SegmentBase indexRange="0-999"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    videoScraperService.invalidateCache(pageUrl);

    const expectedBytes = new Uint8Array([0x00, 0x00, 0x00, 0x14, 0x6d, 0x6f, 0x6f, 0x76]);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      const hdrs = new Headers(init?.headers);
      if (u === "https://cdn-segbase.example.com/dash/media/movie-1080p.mp4?sig=1") {
        if (hdrs.get("referer") !== "https://player.cinezo.live/") {
          return new Response("Forbidden", { status: 403 });
        }
        return new Response(expectedBytes, {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [];
    subtitleService.probeWyzieSubtitles = async () => [];
    subtitleService.probeSubdlSubtitles = async () => [];
    scraperEngine.collectVideo = (async () => ({
      url: mpdUrl,
      method: "GET",
      headers: {
        referer: "https://player.cinezo.live/",
        origin: "https://player.cinezo.live",
      },
      resource_type: "xhr",
      post_data: null,
      body: segBaseMpd,
    })) as typeof scraperEngine.collectVideo;

    try {
      const res = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}`),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("application/dash+xml");
      const xmlOut = await res.text();
      expect(xmlOut).toContain("/proxy-mpd-seg/");
      expect(xmlOut).toContain("movie-1080p.mp4</BaseURL>");

      const segBaseMatch = xmlOut.match(/<Representation\b[\s\S]*?<BaseURL>([^<]+)<\/BaseURL>/i)!;
      const proxiedMediaUrl = segBaseMatch[1]!.replace(/&amp;/g, "&");
      const mediaRes = await app.handle(
        new Request(proxiedMediaUrl.replace(/^http:\/\/[^/]+/, "http://localhost")),
      );
      expect(mediaRes.status).toBe(200);
      expect(new Uint8Array(await mediaRes.arrayBuffer())).toEqual(expectedBytes);

      // SSRF guard: reject private IP inside proxy-mpd-seg token when private proxy is disabled
      const prevAllowPrivate = CONFIG.ALLOW_PRIVATE_PROXY;
      CONFIG.ALLOW_PRIVATE_PROXY = false;
      try {
        const ssrfToken = encodeDashProxyMeta({ b: "http://127.0.0.1:8080/internal/" });
        const ssrfRes = await app.handle(
          new Request(`http://localhost/proxy-mpd-seg/${ssrfToken}/secret.mp4`),
        );
        expect(ssrfRes.status).toBe(400);
      } finally {
        CONFIG.ALLOW_PRIVATE_PROXY = prevAllowPrivate;
      }

      // Also verify rewriteMpdManifest injects root BaseURL when none exists
      const noBaseRewritten = rewriteMpdManifest(
        `<MPD type="static"><Period></Period></MPD>`,
        "https://cdn.example.com/dir/m.mpd?t=1",
        { requestOrigin: "http://localhost" },
      );
      expect(noBaseRewritten).toContain("<BaseURL>http://localhost/proxy-mpd-seg/");
    } finally {
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
    }
  });

  it("handles multi-period MPDs safely, preserves signed query encoding, and avoids float overrun segments", () => {
    const multiPeriodMpd = `<MPD type="static" mediaPresentationDuration="PT20.0S">
      <Period id="bumper" duration="PT5.0S">
        <AdaptationSet contentType="video" mimeType="video/mp4">
          <Representation id="0" bandwidth="500000" width="640" height="360">
            <SegmentTemplate timescale="1" duration="5" media="bumper-$Number$.m4s"/>
          </Representation>
        </AdaptationSet>
      </Period>
      <Period id="main" duration="PT15.0S">
        <AdaptationSet contentType="video" mimeType="video/mp4">
          <Representation id="1" bandwidth="1500000" width="1920" height="1080">
            <SegmentTemplate timescale="1" duration="5" media="main-$Number$.m4s"/>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
    expect(convertDashMpdToHls(multiPeriodMpd, "https://cdn.example.com/multi.mpd")).toBeNull();

    // Exact 3 segments (0.3s * 3 = 0.9s) without phantom 4th segment from float imprecision
    const floatDurMpd = `<MPD type="static" mediaPresentationDuration="PT0.9S">
      <Period>
        <AdaptationSet contentType="video" mimeType="video/mp4">
          <Representation id="0" bandwidth="1000000" width="1280" height="720">
            <SegmentTemplate timescale="1000" duration="300" startNumber="1" media="seg-$Number$.m4s"/>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
    const floatRes = convertDashMpdToHls(floatDurMpd, "https://cdn.example.com/float.mpd");
    expect(floatRes).not.toBeNull();
    const floatBody = [...floatRes!.mediaPlaylists.values()][0]!;
    expect(floatBody).toContain("seg-3.m4s");
    expect(floatBody).not.toContain("seg-4.m4s");

    // Preserve exact percent-encoding & parameter order on signed MPD URLs
    const signedUrl = "https://cdn.example.com/m.mpd?sig=a%2Bb%20c&exp=999";
    const varUrl = buildDashVariantUrl(signedUrl, "video-0");
    const parsedVar = parseDashVariantUrl(varUrl);
    expect(parsedVar).toEqual({ baseMpdUrl: signedUrl, repKey: "video-0" });

    // rewriteMpdManifest stays in sync with XML comments, self-closing <BaseURL/>, and ?url= wrappers
    const trickyMpd = `<?xml version="1.0"?>
<MPD type="static">
  <!-- <BaseURL>https://ignored-comment.example.com/bad/</BaseURL> -->
  <BaseURL/>
  <Period>
    <AdaptationSet contentType="video">
      <Representation id="0" bandwidth="1000">
        <BaseURL>https://wrap.example.com/fetch?url=https%3A%2F%2Forigin.example.com%2Fv.mp4</BaseURL>
        <SegmentBase indexRange="0-100"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const rewrittenTricky = rewriteMpdManifest(
      trickyMpd,
      "https://cdn.example.com/m.mpd",
      { requestOrigin: "http://localhost" },
    );
    expect(rewrittenTricky).toContain("<!-- <BaseURL>https://ignored-comment.example.com/bad/</BaseURL> -->");
    expect(rewrittenTricky).toContain("fetch?url=https%3A%2F%2Forigin.example.com%2Fv.mp4");
  });

  it("routes unconverted extensionless MPDs as mpd-proxy and fails over dead Clear-DASH segments to fallback server", async () => {
    const extlessPageUrl = "https://player.cinezo.live/embed/movie/993003";
    const failoverPageUrl = "https://player.cinezo.live/embed/movie/994004";
    const segBaseBody = `<MPD type="static" mediaPresentationDuration="PT10S"><Period><AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="0" bandwidth="1000"><BaseURL>movie.mp4</BaseURL><SegmentBase indexRange="0-99"/></Representation></AdaptationSet></Period></MPD>`;

    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    videoScraperService.invalidateCache(extlessPageUrl);
    videoScraperService.invalidateCache(failoverPageUrl);
    subtitleService.probeVdrkSubtitleCache = async () => [];
    subtitleService.probeWyzieSubtitles = async () => [];
    subtitleService.probeSubdlSubtitles = async () => [];

    // 1. Extensionless URL serving SegmentBase MPD must be served as application/dash+xml, not HLS
    scraperEngine.collectVideo = (async () => ({
      url: "https://cdn-extless.example.com/stream/abc123",
      method: "GET",
      headers: { referer: "https://player.cinezo.live/" },
      resource_type: "xhr",
      post_data: null,
      body: segBaseBody,
    })) as typeof scraperEngine.collectVideo;

    try {
      const res = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(extlessPageUrl)}`),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("application/dash+xml");
      const xmlOut = await res.text();
      expect(xmlOut).toContain("/proxy-mpd-seg/");
    } finally {
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(extlessPageUrl);
    }

    // 2. Clear-DASH primary with 404 init segment triggers fallback server ("alfa")
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://proxy-cdn.example.com/seg/abc123/")) {
        return new Response("Not Found", { status: 404 });
      }
      if (u.startsWith("https://alfa-cdn.example.com/")) {
        return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]), { status: 200 });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    scraperEngine.collectVideo = (async (_url, _timeout, _embed, _sig, server) => {
      if (!server) {
        return {
          url: "https://proxy-cdn.example.com/manifest.mpd?id=dead",
          method: "GET",
          headers: { referer: "https://player.cinezo.live/" },
          resource_type: "xhr",
          post_data: null,
          body: YENIME_STYLE_MPD,
          hasServerMenu: true,
        };
      }
      if (server === "alfa") {
        return {
          url: "https://alfa-cdn.example.com/master.m3u8",
          method: "GET",
          headers: { referer: "https://player.cinezo.live/" },
          resource_type: "xhr",
          post_data: null,
          body: `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080\nindex.m3u8`,
        };
      }
      return null;
    }) as typeof scraperEngine.collectVideo;

    // Intercept fetch for alfa's index.m3u8 too
    const prevMockFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === "https://alfa-cdn.example.com/index.m3u8") {
        return new Response("#EXTM3U\n#EXTINF:5,\nseg-1.ts\n#EXT-X-ENDLIST", {
          status: 200,
          headers: { "Content-Type": "application/vnd.apple.mpegurl" },
        });
      }
      return prevMockFetch(input, init);
    }) as typeof fetch;

    try {
      const res = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(failoverPageUrl)}`),
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain("alfa-cdn.example.com");
      expect(text).not.toContain("proxy-cdn.example.com");
    } finally {
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(failoverPageUrl);
      scraperService.invalidateCache(failoverPageUrl);
    }
  });
});
