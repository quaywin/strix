import { describe, expect, it } from "bun:test";
import zlib from "node:zlib";
import { app } from "../index";
import {
  buildMasterPlaylistWithSubtitles,
  extractDurationFromMediaPlaylist,
  extractPlaylistDuration,
  extractFirstSegmentUrl,
  isOverMaxResolution,
} from "../src/utils/m3u8";
import {
  applyVttTimestampMap,
  inferSubtitleMetadata,
  normalizeSubtitleTracks,
  sliceVttSegment,
  srtToVtt,
  extractDurationFromVtt,
  type RawSubtitleCandidate,
} from "../src/utils/subtitles";
import { PlaylistHarvesterService } from "../src/services/playlistHarvester.service";
import { videoScraperService } from "../src/services/videoScraper.service";
import { scraperEngine } from "../src/scraper/ScraperEngine";
import { scraperService } from "../src/services/scraper.service";
import { subtitleService } from "../src/services/subtitle.service";

describe("Subtitles Utilities (srtToVtt)", () => {
  it("converts standard SRT format to WebVTT", () => {
    const srt = `1
00:00:01,234 --> 00:00:04,567
Hello, welcome to Strix!

2
00:00:05,000 --> 00:00:08,100
Enjoy your movie with subtitles.`;

    const vtt = srtToVtt(srt);
    expect(vtt.startsWith("WEBVTT\n\n")).toBe(true);
    expect(vtt).toContain("00:00:01.234 --> 00:00:04.567");
    expect(vtt).toContain("00:00:05.000 --> 00:00:08.100");
    expect(vtt).toContain("Hello, welcome to Strix!");
  });

  it("strips UTF-8 BOM and normalizes line endings", () => {
    const srtWithBom = `﻿1\r\n00:01:00,000 --> 00:01:05,000\r\nText with BOM\r\n`;
    const vtt = srtToVtt(srtWithBom);
    expect(vtt.startsWith("WEBVTT\n\n")).toBe(true);
    expect(vtt).not.toContain("﻿");
    expect(vtt).toContain("00:01:00.000 --> 00:01:05.000");
    expect(vtt).toContain("Text with BOM");
  });

  it("passes through existing WebVTT content safely", () => {
    const originalVtt = `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAlready VTT`;
    const result = srtToVtt(originalVtt);
    expect(result.startsWith("WEBVTT\n\n")).toBe(true);
    expect(result).toContain("Already VTT");
  });

  it("strips font color tags but preserves italic and bold tags", () => {
    const srt = `1
00:00:01,000 --> 00:00:03,000
<font color="#ffff00"><i>Yellow italic</i></font> and <b>bold</b>.`;

    const vtt = srtToVtt(srt);
    expect(vtt).not.toContain("<font");
    expect(vtt).not.toContain("</font>");
    expect(vtt).toContain("<i>Yellow italic</i> and <b>bold</b>.");
  });
});

describe("Subtitle Metadata Inference & Normalization", () => {
  it("infers language and labels from codes and URLs", () => {
    const candidate: RawSubtitleCandidate = {
      url: "https://example.com/subtitles/English.vtt",
    };
    const track = inferSubtitleMetadata(
      candidate,
      0,
      "http://localhost:5005",
      "https://movie.site/watch/123",
    );
    expect(track.language).toBe("en");
    expect(track.label).toBe("English");
    expect(track.format).toBe("vtt");
    expect(track.proxyUrl).toContain("http://localhost:5005/proxy-sub?");
  });

  it("deduplicates tracks and selects one default", () => {
    const candidates: RawSubtitleCandidate[] = [
      { url: "https://example.com/subs/en.vtt", language: "en" },
      { url: "https://example.com/subs/en.vtt" }, // duplicate URL
      { url: "https://example.com/subs/vi.vtt", language: "vi" },
    ];
    const normalized = normalizeSubtitleTracks(
      candidates,
      "http://localhost:5005",
    );
    expect(normalized.length).toBe(2);
    // Vietnamese or English should be default
    const defaults = normalized.filter((t) => t.default);
    expect(defaults.length).toBe(1);
  });

  it("normalizes Wyzie translation endpoints and includes them in master playlist", () => {
    const candidates: RawSubtitleCandidate[] = [
      { url: "https://cache.vdrk.site/v2/movie/1657630/English.vtt", language: "en", format: "vtt" },
      { url: "https://sub.wyzie.io/translate?id=1657630&tk=token&target=Vietnamese", language: "vi", format: "srt" },
    ];
    const normalized = normalizeSubtitleTracks(
      candidates,
      "http://localhost:5005",
    );
    expect(normalized.length).toBe(2);
    const vi = normalized.find((t) => t.language === "vi");
    expect(vi).toBeDefined();
    expect(vi!.label).toBe("Vietnamese");
    expect(vi!.format).toBe("srt");
    expect(vi!.default).toBe(true);

    const payload = {
      video: {
        url: "https://stream.example.com/master.m3u8",
        format: "m3u8" as const,
        headers: {},
        body: "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nvariant.m3u8",
      },
      extractedAt: Date.now(),
      subCandidates: candidates,
    };
    // @ts-ignore
    const result = videoScraperService["formatResult"](
      payload,
      "https://vidnest.fun/movie/1657630",
      "http://localhost:5005",
    );
    expect(result.subtitles.length).toBe(2);
    expect(result.masterPlaylist).toContain('NAME="Vietnamese",DEFAULT=YES');
    expect(result.masterPlaylist).toContain('NAME="English",DEFAULT=NO');
    expect(result.masterPlaylist).toContain("sub%2Ewyzie%2Eio%2Ftranslate");
  });
});

describe("buildMasterPlaylistWithSubtitles", () => {
  it("augments an existing HLS Master Playlist with subtitles", () => {
    const masterBody = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
360p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720
720p.m3u8`;

    const subs = [
      {
        url: "https://cdn.example.com/en.vtt",
        proxyUrl: "http://localhost:5005/proxy-sub?url=en",
        label: "English",
        language: "en",
        format: "vtt" as const,
        default: true,
      },
      {
        url: "https://cdn.example.com/vi.vtt",
        proxyUrl: "http://localhost:5005/proxy-sub?url=vi",
        label: "Vietnamese",
        language: "vi",
        format: "vtt" as const,
        default: false,
      },
    ];

    const result = buildMasterPlaylistWithSubtitles(
      "https://stream.example.com/master.m3u8",
      subs,
      { videoBody: masterBody },
    );

    expect(result).toContain('#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs"');
    expect(result).toContain('NAME="English",DEFAULT=YES');
    expect(result).toContain('NAME="Vietnamese",DEFAULT=NO');
    expect(result).toContain('SUBTITLES="subs"');
    expect(result).toContain("https://stream.example.com/360p.m3u8");
    // Verify variants are sorted descending: 720p appears before 360p
    expect(result.indexOf("1280x720")).toBeLessThan(result.indexOf("640x360"));
  });

  it("filters out 4K variants and sorts from 1080p down to 720p/480p", () => {
    const masterBody = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=16000000,RESOLUTION=3840x2160
4k.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=854x480
480p.m3u8`;

    const result = buildMasterPlaylistWithSubtitles(
      "https://stream.example.com/master.m3u8",
      [],
      { videoBody: masterBody },
    );

    expect(result).not.toContain("3840x2160");
    expect(result).not.toContain("4k.m3u8");

    const idx1080 = result.indexOf("1920x1080");
    const idx720 = result.indexOf("1280x720");
    const idx480 = result.indexOf("854x480");

    expect(idx1080).toBeLessThan(idx720);
    expect(idx720).toBeLessThan(idx480);
  });

  it("falls back to 4K variant if 4K is the only available rendition", () => {
    const masterBody = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=16000000,RESOLUTION=3840x2160
4k.m3u8`;

    const result = buildMasterPlaylistWithSubtitles(
      "https://stream.example.com/master.m3u8",
      [],
      { videoBody: masterBody },
    );

    expect(result).toContain("3840x2160");
    expect(result).toContain("4k.m3u8");
  });

  it("allows 4K when maxResolutionWidth is configured to 3840", () => {
    const masterBody = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=16000000,RESOLUTION=3840x2160
4k.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080p.m3u8`;

    const result = buildMasterPlaylistWithSubtitles(
      "https://stream.example.com/master.m3u8",
      [],
      { videoBody: masterBody, maxResolutionWidth: 3840 },
    );

    expect(result).toContain("3840x2160");
    expect(result).toContain("4k.m3u8");
    const idx4k = result.indexOf("3840x2160");
    const idx1080 = result.indexOf("1920x1080");
    expect(idx4k).toBeLessThan(idx1080);
  });

  it("isOverMaxResolution checks both width and height dynamically without hardcoding", () => {
    // Default 1080p limit (1920x1080)
    expect(isOverMaxResolution(3840, 2160)).toBe(true);
    expect(isOverMaxResolution(2560, 1440)).toBe(true);
    expect(isOverMaxResolution(1920, 1080)).toBe(false);
    expect(isOverMaxResolution(1920, 800)).toBe(false);
    expect(isOverMaxResolution(1280, 720)).toBe(false);
    expect(isOverMaxResolution(0, 0)).toBe(false);

    // Dynamic 4K configuration (3840x2160)
    expect(isOverMaxResolution(3840, 2160, 3840, 2160)).toBe(false);
    expect(isOverMaxResolution(7680, 4320, 3840, 2160)).toBe(true);
  });

  it("excludes unplayable variants when excludedVariantUrls is provided", () => {
    const masterBody = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=16000000,RESOLUTION=3840x2160
4k.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080p.m3u8`;

    const excluded = new Set<string>([
      "https://stream.example.com/4k.m3u8",
    ]);

    const result = buildMasterPlaylistWithSubtitles(
      "https://stream.example.com/master.m3u8",
      [],
      {
        videoBody: masterBody,
        excludedVariantUrls: excluded,
      },
    );

    expect(result).not.toContain("3840x2160");
    expect(result).not.toContain("4k.m3u8");
    expect(result).toContain("1920x1080");
    expect(result).toContain("1280x720");
    expect(result.indexOf("1920x1080")).toBeLessThan(result.indexOf("1280x720"));
  });

  it("synthesizes an HLS Master Playlist for a media playlist without existing master tags", () => {
    const subs = [
      {
        url: "https://cdn.example.com/en.vtt",
        proxyUrl: "http://localhost:5005/proxy-sub?url=en",
        label: "English",
        language: "en",
        format: "vtt" as const,
        default: true,
      },
    ];

    const result = buildMasterPlaylistWithSubtitles(
      "https://cdn.example.com/movies/media.m3u8",
      subs,
    );

    expect(result.startsWith("#EXTM3U")).toBe(true);
    expect(result).toContain('#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs"');
    expect(result).toContain(
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,SUBTITLES="subs",CLOSED-CAPTIONS=NONE',
    );
    expect(result).not.toContain("CHARACTERISTICS=");
    expect(result).toContain("https://cdn.example.com/movies/media.m3u8");
  });

  it("enforces AVPlayer master rules: unique NAMEs, version >= 6, CLOSED-CAPTIONS=NONE, and no SDH characteristics", () => {
    const masterV3 = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="en-up.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en-GB",URI="en-gb.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
      "720p.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360,CLOSED-CAPTIONS="cc1"',
      "360p.m3u8",
    ].join("\n");

    const subs = [
      {
        url: "https://cdn.example.com/vi1.vtt",
        proxyUrl: "http://localhost:5005/proxy-sub/subs.m3u8?url=vi1",
        label: "Vietnamese",
        language: "vi",
        format: "vtt" as const,
        default: true,
      },
      {
        url: "https://cdn.example.com/vi2.vtt",
        proxyUrl: "http://localhost:5005/proxy-sub/subs.m3u8?url=vi2",
        label: "Vietnamese",
        language: "vi",
        format: "vtt" as const,
        default: false,
      },
    ];

    const out = buildMasterPlaylistWithSubtitles("https://cdn.example.com/master.m3u8", subs, {
      videoBody: masterV3,
    });

    expect(out).not.toContain("CHARACTERISTICS=");
    expect(out).toContain("#EXT-X-VERSION:6");
    expect(out).not.toContain("#EXT-X-VERSION:3");
    expect(out).toContain('NAME="Vietnamese"');
    expect(out).toContain('NAME="Vietnamese (2)"');
    expect(out).toContain('NAME="English"');
    expect(out).toContain('NAME="English (2)"');
    expect(out).toContain('RESOLUTION=1280x720,SUBTITLES="subs",CLOSED-CAPTIONS=NONE');
    expect(out).toContain('RESOLUTION=640x360,CLOSED-CAPTIONS="cc1",SUBTITLES="subs"');
    expect(out).not.toContain('CLOSED-CAPTIONS="cc1",SUBTITLES="subs",CLOSED-CAPTIONS=NONE');
  });
});

describe("extractFirstSegmentUrl", () => {
  it("extracts fMP4 initialization map URI", () => {
    const fmp4Body = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:6
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6.000,
seg-1.m4s`;
    const seg = extractFirstSegmentUrl(fmp4Body, "https://cdn.example.com/hls/index.m3u8");
    expect(seg).toBe("https://cdn.example.com/hls/init.mp4");
  });

  it("extracts first media segment URI when no MAP tag is present", () => {
    const tsBody = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:3
#EXTINF:6.000,
seg-1.ts
#EXTINF:6.000,
seg-2.ts`;
    const seg = extractFirstSegmentUrl(tsBody, "https://cdn.example.com/hls/index.m3u8");
    expect(seg).toBe("https://cdn.example.com/hls/seg-1.ts");
  });

  it("returns null for empty or invalid playlists", () => {
    expect(extractFirstSegmentUrl("", "https://example.com")).toBeNull();
    expect(extractFirstSegmentUrl("#EXTM3U\n#EXT-X-VERSION:3", "https://example.com")).toBeNull();
  });
});

describe("/proxy-sub Endpoint", () => {
  it("converts upstream SRT subtitle to WebVTT with CORS headers", async () => {
    const srtFixture = `1
00:00:01,000 --> 00:00:03,000
Test Subtitle`;

    const mockSubServer = Bun.serve({
      port: 0,
      fetch() {
        return new Response(srtFixture, {
          status: 200,
          headers: { "Content-Type": "application/x-subrip" },
        });
      },
    });

    const subUrl = `http://localhost:${mockSubServer.port}/sample.srt`;

    try {
      const res = await app.handle(
        new Request(
          `http://localhost/proxy-sub?url=${encodeURIComponent(subUrl)}`,
        ),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/vtt");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");

      const text = await res.text();
      expect(text.startsWith("WEBVTT")).toBe(true);
      expect(text).toContain("X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0");
      expect(text).not.toContain("X-TIMESTAMP-MAP:");
      expect(text).toContain("00:00:01.000 --> 00:00:03.000");
      expect(text).toContain("Test Subtitle");
    } finally {
      mockSubServer.stop(true);
    }
  });

  it("normalizes legacy or colon-based X-TIMESTAMP-MAP to RFC 8216 equals syntax", async () => {
    const vttFixture = `WEBVTT
X-TIMESTAMP-MAP:LOCAL:0,MPEGTS:900000

00:00:01.000 --> 00:00:03.000
Legacy Subtitle`;

    const mockSubServer = Bun.serve({
      port: 0,
      fetch() {
        return new Response(vttFixture, {
          status: 200,
          headers: { "Content-Type": "text/vtt" },
        });
      },
    });

    const subUrl = `http://localhost:${mockSubServer.port}/sample.vtt`;

    try {
      const res = await app.handle(
        new Request(
          `http://localhost/proxy-sub?url=${encodeURIComponent(subUrl)}`,
        ),
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain("X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000");
      expect(text).not.toContain("X-TIMESTAMP-MAP:");
    } finally {
      mockSubServer.stop(true);
    }
  });

  it("returns 400 when url parameter is missing", async () => {
    const res = await app.handle(new Request("http://localhost/proxy-sub"));
    expect(res.status).toBe(400);
  });

  it("returns segmented 60s VOD media playlist with fallback duration when playlist=1", async () => {
    const res = await app.handle(
      new Request(
        "http://localhost/proxy-sub?url=https%3A%2F%2Fexample.com%2Fsub.vtt&playlist=1",
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain(
      "application/vnd.apple.mpegurl",
    );
    const text = await res.text();
    expect(text).toContain("#EXT-X-TARGETDURATION:60");
    expect(text).toContain("#EXTINF:60.000,");
    expect(text).toContain("/proxy-sub/seg-0.vtt?");
    expect(text).toContain("/proxy-sub/seg-239.vtt?");
    expect(text).not.toContain("/proxy-sub/seg-240.vtt?");
    const lines = text.split("\n");
    const lastSegUrl = lines[lines.length - 2]!;
    expect(lastSegUrl).toContain("start=14340");
    expect(lastSegUrl).not.toContain("end=");
    expect(text).toContain("#EXT-X-ENDLIST");
  });

  it("returns segmented 60s VOD media playlist summing to exact duration when duration query is provided", async () => {
    const res = await app.handle(
      new Request(
        "http://localhost/proxy-sub?url=https%3A%2F%2Fexample.com%2Fsub.vtt&playlist=1&duration=7140",
      ),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("#EXT-X-TARGETDURATION:60");
    expect(text).toContain("/proxy-sub/seg-0.vtt?");
    expect(text).toContain("/proxy-sub/seg-118.vtt?");
    expect(text).not.toContain("/proxy-sub/seg-119.vtt?");
    const extInfs = [...text.matchAll(/#EXTINF:([0-9.]+),/g)].map((m) => parseFloat(m[1]!));
    expect(extInfs.length).toBe(119);
    expect(extInfs.reduce((a, b) => a + b, 0)).toBeCloseTo(7140, 2);
  });

  it("returns segmented 60s VOD media playlist when requested via /proxy-sub/subs.m3u8 even without playlist=1", async () => {
    const res = await app.handle(
      new Request(
        "http://localhost/proxy-sub/subs.m3u8?url=https%3A%2F%2Fexample.com%2Fsub.vtt&duration=7140&mpegts=126000",
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/vnd.apple.mpegurl");
    const text = await res.text();
    expect(text).toContain("#EXT-X-TARGETDURATION:60");
    expect(text).toContain("/proxy-sub/seg-0.vtt?");
    expect(text).toContain("mpegts=126000");
  });

  it("slices virtual VTT segments cleanly on 60s boundaries while preserving STYLE/REGION and dropping NOTE", async () => {
    const sampleVtt = [
      "WEBVTT",
      "",
      "STYLE",
      "::cue { color: white; }",
      "",
      "NOTE this comment should be excluded from segments",
      "",
      "00:00:10.000 --> 00:00:14.000",
      "Opening line",
      "",
      "00:00:58.000 --> 00:01:02.000",
      "Boundary crossing line",
      "",
      "00:01:30.000 --> 00:01:35.000",
      "Second minute line",
      "",
      "00:10:00.000 --> 00:10:05.000",
      "Late finale line",
    ].join("\n");

    const mapped = applyVttTimestampMap(sampleVtt, 126000);
    expect(mapped.startsWith("WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:126000\n\n")).toBe(true);

    const seg0 = sliceVttSegment(mapped, 0, 60);
    expect(seg0).toContain("X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:126000");
    expect(seg0).toContain("STYLE\n::cue { color: white; }");
    expect(seg0).not.toContain("NOTE ");
    expect(seg0).toContain("Opening line");
    expect(seg0).toContain("Boundary crossing line");
    expect(seg0).not.toContain("Second minute line");

    const seg1 = sliceVttSegment(mapped, 60, 120);
    expect(seg1).toContain("STYLE\n::cue { color: white; }");
    expect(seg1).toContain("Boundary crossing line");
    expect(seg1).toContain("Second minute line");
    expect(seg1).not.toContain("Opening line");

    const emptySeg = sliceVttSegment(mapped, 180, 240);
    expect(emptySeg).toBe(
      "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:126000\n\nSTYLE\n::cue { color: white; }\n",
    );

    const emptyNoStyle = sliceVttSegment("WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:126000\n\n00:00:01.000 --> 00:00:02.000\nHi", 180, 240);
    expect(emptyNoStyle).toBe("WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:126000\n\n");

    const openTail = sliceVttSegment(mapped, 540, undefined);
    expect(openTail).toContain("Late finale line");

    // HTTP /proxy-sub endpoint slicing verification
    const srv = Bun.serve({
      port: 0,
      fetch() {
        return new Response(sampleVtt, { headers: { "Content-Type": "text/vtt" } });
      },
    });
    try {
      const subUrl = encodeURIComponent(`http://localhost:${srv.port}/movie.vtt`);
      const res0 = await app.handle(
        new Request(`http://localhost/proxy-sub/seg-0.vtt?url=${subUrl}&mpegts=126000&start=0&end=60`),
      );
      expect(res0.status).toBe(200);
      const body0 = await res0.text();
      expect(body0).toContain("X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:126000");
      expect(body0).toContain("Boundary crossing line");
      expect(body0).not.toContain("Second minute line");
    } finally {
      srv.stop(true);
    }
  });

  it("resolves exact duration from single-rendition media playlist (fixing 24h bug)", () => {
    const mediaBody = `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXT-X-VERSION:3
#EXTINF:9.500,
seg1.ts
#EXTINF:10.000,
seg2.ts
#EXTINF:8.500,
seg3.ts
#EXT-X-ENDLIST`;

    const dur = extractDurationFromMediaPlaylist(mediaBody);
    expect(dur).toBe(28);

    const playlistDur = extractPlaylistDuration(mediaBody, "https://stream.example.com/media.m3u8");
    expect(playlistDur).toBe(28);
  });

  it("resolves exact duration from master playlist and nested master chains", () => {
    const masterBody = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
v1.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
v2.m3u8`;

    const variantMediaBody = `#EXTM3U
#EXTINF:6.000,
chunk1.ts
#EXTINF:6.000,
chunk2.ts
#EXTINF:4.500,
chunk3.ts
#EXT-X-ENDLIST`;

    const bodies = new Map<string, string>();
    bodies.set("https://stream.example.com/v1.m3u8", variantMediaBody);

    const dur = extractPlaylistDuration(
      masterBody,
      "https://stream.example.com/master.m3u8",
      (u) => bodies.get(u),
    );
    expect(dur).toBe(16.5);
  });

  it("extracts duration from WebVTT and SRT cue timestamps", () => {
    const vtt = `WEBVTT

1
00:01:00.000 --> 00:01:05.000
Start

2
01:45:20.500 --> 01:45:25.000
End dialogue`;

    // 1h 45m 25s = 6325s. + 15s buffer = 6340s.
    const durVtt = extractDurationFromVtt(vtt);
    expect(durVtt).toBe(6340);

    const srt = `1
00:00:10,000 --> 00:00:15,000
Hello

2
02:10:00,000 --> 02:10:05,000
Goodbye`;

    // 2h 10m 5s = 7805s. + 15s buffer = 7820s.
    const durSrt = extractDurationFromVtt(srt);
    expect(durSrt).toBe(7820);
  });
});

describe("/scrape-video Endpoint", () => {
  it("returns 400 when url parameter is missing", async () => {
    const res = await app.handle(new Request("http://localhost/scrape-video"));
    expect(res.status).toBe(400);
  });

  it("returns structured JSON when json=1 is requested", async () => {
    const origExtract = videoScraperService.extractVideo.bind(videoScraperService);
    videoScraperService.extractVideo = async () => ({
      video: {
        url: "https://s3.example.com/movies/movie.mkv",
        format: "mkv",
        headers: {},
      },
      subtitles: [
        {
          url: "https://s3.example.com/subs/en.vtt",
          proxyUrl: "http://localhost:5005/proxy-sub?url=en",
          label: "English",
          language: "en",
          format: "vtt",
          default: true,
        },
      ],
      masterPlaylist: "#EXTM3U\n#EXT-X-VERSION:6\n...",
      extractedAt: Date.now(),
    });

    try {
      const res = await app.handle(
        new Request(
          "http://localhost/scrape-video?url=https%3A%2F%2Fmovie.site%2F123&json=1",
        ),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("application/json");

      const data = await res.json();
      expect(data.video.url).toBe("https://s3.example.com/movies/movie.mkv");
      expect(data.video.format).toBe("mkv");
      expect(data.format).toBe("mkv");
      expect(data.streamUrl).toBe("https://s3.example.com/movies/movie.mkv");
      expect(data.subtitles.length).toBe(1);
      expect(data.subtitles[0].label).toBe("English");
    } finally {
      videoScraperService.extractVideo = origExtract;
    }
  });

  it("returns HLS Master Playlist for M3U8 video streams", async () => {
    const origExtract = videoScraperService.extractVideo.bind(videoScraperService);
    videoScraperService.extractVideo = async () => ({
      video: {
        url: "https://s3.example.com/movies/master.m3u8",
        format: "m3u8",
        headers: {},
      },
      subtitles: [
        {
          url: "https://s3.example.com/subs/en.vtt",
          proxyUrl: "http://localhost:5005/proxy-sub?url=en",
          label: "English",
          language: "en",
          format: "vtt",
          default: true,
        },
      ],
      masterPlaylist:
        '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",DEFAULT=YES,LANGUAGE="en",URI="http://localhost:5005/proxy-sub?url=en"\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,SUBTITLES="subs"\nhttps://s3.example.com/movies/stream.m3u8',
      extractedAt: Date.now(),
    });

    try {
      const res = await app.handle(
        new Request(
          "http://localhost/scrape-video?url=https%3A%2F%2Fmovie.site%2F123",
        ),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain(
        "application/vnd.apple.mpegurl",
      );
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");

      const playlist = await res.text();
      expect(playlist.startsWith("#EXTM3U")).toBe(true);
      expect(playlist).toContain('#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs"');
      expect(playlist).toContain('SUBTITLES="subs"');
    } finally {
      videoScraperService.extractVideo = origExtract;
    }
  });

  it("redirects directly (302) for MKV and MP4 videos", async () => {
    const origExtract = videoScraperService.extractVideo.bind(videoScraperService);
    videoScraperService.extractVideo = async () => ({
      video: {
        url: "https://s3.example.com/movies/movie.mkv",
        format: "mkv",
        headers: {},
      },
      subtitles: [],
      extractedAt: Date.now(),
    });

    try {
      const res = await app.handle(
        new Request(
          "http://localhost/scrape-video?url=https%3A%2F%2Fmovie.site%2F123",
        ),
      );
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        "https://s3.example.com/movies/movie.mkv",
      );
    } finally {
      videoScraperService.extractVideo = origExtract;
    }
  });

  it("redirects to proxy-chunk when proxy=true is requested for MKV", async () => {
    const origExtract = videoScraperService.extractVideo.bind(videoScraperService);
    videoScraperService.extractVideo = async () => ({
      video: {
        url: "https://s3.example.com/movies/movie.mkv",
        format: "mkv",
        headers: {},
      },
      subtitles: [],
      extractedAt: Date.now(),
    });

    try {
      const res = await app.handle(
        new Request(
          "http://localhost/scrape-video?url=https%3A%2F%2Fmovie.site%2F123&proxy=true",
        ),
      );
      expect(res.status).toBe(302);
      const location = res.headers.get("location") || "";
      // Cosmetic media extension: strict HLS/ffmpeg clients refuse segment
      // URLs without one; the filename itself is ignored by the handler.
      expect(location).toContain("/proxy-chunk/segment.mp4?url=");
      expect(location).toContain("movie.mkv");
    } finally {
      videoScraperService.extractVideo = origExtract;
    }
  });

  it("falls back to the fallback URL when the primary scrape fails", async () => {
    const origExtract = videoScraperService.extractVideo.bind(videoScraperService);
    const calledUrls: string[] = [];
    videoScraperService.extractVideo = (async (url: string) => {
      calledUrls.push(url);
      if (url === "https://vidnest.fun/movie/157336") {
        throw new Error("No playable video source found on page");
      }
      return {
        video: {
          url: "https://s3.example.com/backup/movie.mkv",
          format: "mkv",
          headers: {},
        },
        subtitles: [],
        extractedAt: Date.now(),
      };
    }) as typeof videoScraperService.extractVideo;

    try {
      const res = await app.handle(
        new Request(
          "http://localhost/scrape-video?url=https%3A%2F%2Fvidnest.fun%2Fmovie%2F157336&fallback=https%3A%2F%2Fplayer.videasy.ws%2Fembed%2Fmovie%2F157336&json=1",
        ),
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.video.url).toBe("https://s3.example.com/backup/movie.mkv");
      expect(data.streamUrl).toBe("https://s3.example.com/backup/movie.mkv");
      expect(calledUrls).toEqual([
        "https://vidnest.fun/movie/157336",
        "https://player.videasy.ws/embed/movie/157336",
      ]);
    } finally {
      videoScraperService.extractVideo = origExtract;
    }
  });

  it("points wrapper URLs at the fallback page and keeps the fallback param for m3u8", async () => {
    const origExtract = videoScraperService.extractVideo.bind(videoScraperService);
    videoScraperService.extractVideo = (async (url: string) => {
      if (url === "https://vidnest.fun/movie/157336") {
        throw new Error("No playable video source found on page");
      }
      return {
        video: {
          url: "https://s3.example.com/backup/master.m3u8",
          format: "m3u8",
          headers: {},
        },
        subtitles: [],
        masterPlaylist:
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\nhttps://s3.example.com/backup/stream.m3u8',
        extractedAt: Date.now(),
      };
    }) as typeof videoScraperService.extractVideo;

    try {
      const res = await app.handle(
        new Request(
          "http://localhost/scrape-video?url=https%3A%2F%2Fvidnest.fun%2Fmovie%2F157336&fallback=https%3A%2F%2Fplayer.videasy.ws%2Fembed%2Fmovie%2F157336&json=1",
        ),
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.masterPlaylistUrl).toContain(
        "url=" + encodeURIComponent("https://player.videasy.ws/embed/movie/157336"),
      );
      expect(data.masterPlaylistUrl).toContain("fallback=");
    } finally {
      videoScraperService.extractVideo = origExtract;
    }
  });

  it("uses short Cache-Control (120s) for unsynced Subdl subtitles and exposes direct-video subtitles in JSON", async () => {
    const srtBytes = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nSubdl line", "utf8");
    const comp = zlib.deflateRawSync(srtBytes);
    const name = Buffer.from("sub.srt", "utf8");
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50, 0);
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt16LE(8, 8);
    hdr.writeUInt32LE(comp.length, 18);
    hdr.writeUInt32LE(srtBytes.length, 22);
    hdr.writeUInt16LE(name.length, 26);
    const zipBytes = Buffer.concat([hdr, name, comp]);

    const subSrv = Bun.serve({
      port: 0,
      fetch() {
        return new Response(zipBytes, {
          headers: { "Content-Type": "application/zip" },
        });
      },
    });

    const dlSubUrl = `http://localhost:${subSrv.port}/sub.zip?api_key=subdl_test123`;
    const subRes = await app.handle(
      new Request(`http://localhost/proxy-sub?url=${encodeURIComponent(dlSubUrl)}`),
    );
    expect(subRes.status).toBe(200);
    expect(subRes.headers.get("Cache-Control")).toBe("public, max-age=120");
    subSrv.stop(true);

    // Direct MP4 with DOM/network captured subtitles exposes normalized subtitles in json=1
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const pageUrl = "https://slug-site.example.com/watch/cool-movie";
    videoScraperService.invalidateCache(pageUrl);
    scraperEngine.collectVideo = (async () => ({
      url: "https://cdn.example.com/movie.mp4",
      method: "GET",
      headers: {
        referer: pageUrl,
        origin: "https://slug-site.example.com",
        cookie: "vid=abc123",
        "user-agent": "CustomVodUA/1.0",
      },
      resource_type: "media",
      post_data: null,
      subtitles: [
        {
          url: "https://cdn.example.com/subs/vi.vtt",
          label: "Vietnamese",
          language: "vi",
          format: "vtt",
          isDefault: true,
        },
      ],
    })) as typeof scraperEngine.collectVideo;

    try {
      const res = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}&json=1`),
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.format).toBe("mp4");
      expect(data.subtitles.length).toBe(1);
      expect(data.subtitles[0].language).toBe("vi");
      expect(data.subtitles[0].url).toBe("https://cdn.example.com/subs/vi.vtt");
      expect(
        scraperService.getCachedCookie(pageUrl, "https://cdn.example.com/chunk-1.ts"),
      ).toBe("vid=abc123");
    } finally {
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
    }
  });

  it("forwards source and ua query params through VOD master -> /playlist -> /proxy-chunk", async () => {
    let seenCookie = null as string | null;
    let seenUa = null as string | null;
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v1.m3u8\n");
        }
        if (p === "/v1.m3u8") {
          seenCookie = req.headers.get("cookie");
          seenUa = req.headers.get("user-agent");
          return new Response("#EXTM3U\n#EXTINF:4.0,\n/seg0.ts\n");
        }
        return new Response("ok");
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/embed/vod-cookie-test`;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    videoScraperService.invalidateCache(pageUrl);
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: {
        referer: pageUrl,
        cookie: "sess=vod_secret",
        "user-agent": "VodBrowser/9.0",
      },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v1.m3u8\n",
    })) as typeof scraperEngine.collectVideo;

    try {
      const masterRes = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}`),
      );
      expect(masterRes.status).toBe(200);
      const masterBody = await masterRes.text();
      const playlistLine = masterBody.split(/\r?\n/).find((l) => l.includes("/playlist?"))!;
      expect(playlistLine).toContain(`source=${encodeURIComponent(pageUrl)}`);
      expect(playlistLine).toContain(`ua=${encodeURIComponent("VodBrowser/9.0")}`);

      // Drop harvested variant cache so /playlist actually hits the upstream server with headers
      videoScraperService.invalidateCache(pageUrl);
      scraperService.cacheCookie(pageUrl, `http://localhost:${cdn.port}/v1.m3u8`, {
        cookie: "sess=vod_secret",
      });
      const plPath = playlistLine.replace(/^https?:\/\/[^/]+/, "http://localhost");
      const plRes = await app.handle(new Request(plPath));
      expect(plRes.status).toBe(200);
      expect(seenCookie).toBe("sess=vod_secret");
      expect(seenUa).toBe("VodBrowser/9.0");
      void subtitleService;
    } finally {
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("harvests firstPts for MPEG-TS and fMP4 while skipping encrypted playlists when probePts is enabled", async () => {
    function buildTsSegmentWithPts(pts: number): Uint8Array {
      const pkt = new Uint8Array(188).fill(0xff);
      pkt[0] = 0x47;
      pkt[1] = 0x41;
      pkt[2] = 0x00;
      pkt[3] = 0x10;
      pkt[4] = 0x00;
      pkt[5] = 0x00;
      pkt[6] = 0x01;
      pkt[7] = 0xe0;
      pkt[10] = 0x80;
      pkt[11] = 0x80;
      pkt[12] = 0x05;
      const top3 = Math.floor(pts / 0x40000000) & 0x07;
      pkt[13] = 0x21 | (top3 << 1);
      pkt[14] = Math.floor(pts / 0x400000) & 0xff;
      pkt[15] = ((Math.floor(pts / 0x8000) & 0x7f) << 1) | 0x01;
      pkt[16] = Math.floor(pts / 0x80) & 0xff;
      pkt[17] = ((pts & 0x7f) << 1) | 0x01;
      return pkt;
    }

    let fetchedInitMp4Body = false;
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/ts/media.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:6.0,\n/ts/seg0.ts\n");
        }
        if (p === "/ts/seg0.ts") {
          return new Response(buildTsSegmentWithPts(126000) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        if (p === "/fmp4/media.m3u8") {
          return new Response('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6.0,\nseg0.m4s\n');
        }
        if (p === "/fmp4/init.mp4") {
          if (req.method === "GET") fetchedInitMp4Body = true;
          return new Response(null, { status: 200 });
        }
        if (p === "/enc/media.m3u8") {
          return new Response(
            '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6.0,\n/ts/seg0.ts\n',
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const harvester = new PlaylistHarvesterService();

      const tsPayload: { video: { url: string; format: string; headers: Record<string, string> }; firstPts?: number } = {
        video: { url: `http://localhost:${srv.port}/ts/media.m3u8`, format: "m3u8", headers: {} },
      };
      await harvester.harvestVariantPlaylists(tsPayload, undefined, { probePts: true });
      expect(tsPayload.firstPts).toBe(126000);

      const fmp4Payload: { video: { url: string; format: string; headers: Record<string, string> }; firstPts?: number } = {
        video: { url: `http://localhost:${srv.port}/fmp4/media.m3u8`, format: "m3u8", headers: {} },
      };
      await harvester.harvestVariantPlaylists(fmp4Payload, undefined, { probePts: true });
      expect(fmp4Payload.firstPts).toBe(0);
      expect(fetchedInitMp4Body).toBe(false);

      const encPayload: { video: { url: string; format: string; headers: Record<string, string> }; firstPts?: number } = {
        video: { url: `http://localhost:${srv.port}/enc/media.m3u8`, format: "m3u8", headers: {} },
      };
      await harvester.harvestVariantPlaylists(encPayload, undefined, { probePts: true });
      expect(encPayload.firstPts).toBeUndefined();
    } finally {
      srv.stop(true);
    }
  });

  it("propagates detected MPEG-TS PTS 900000 end-to-end from /scrape-video to subs.m3u8 and seg-0.vtt", async () => {
    const pkt = new Uint8Array(188).fill(0xff);
    const pts = 900000;
    pkt[0] = 0x47;
    pkt[1] = 0x41;
    pkt[2] = 0x00;
    pkt[3] = 0x10;
    pkt[4] = 0x00;
    pkt[5] = 0x00;
    pkt[6] = 0x01;
    pkt[7] = 0xe0;
    pkt[10] = 0x80;
    pkt[11] = 0x80;
    pkt[12] = 0x05;
    pkt[13] = 0x21 | ((Math.floor(pts / 0x40000000) & 0x07) << 1);
    pkt[14] = Math.floor(pts / 0x400000) & 0xff;
    pkt[15] = ((Math.floor(pts / 0x8000) & 0x7f) << 1) | 0x01;
    pkt[16] = Math.floor(pts / 0x80) & 0xff;
    pkt[17] = ((pts & 0x7f) << 1) | 0x01;

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v1.m3u8\n");
        }
        if (p === "/v1.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:60.0,\n/seg0.ts\n#EXTINF:60.0,\n/seg1.ts\n");
        }
        if (p === "/seg0.ts") {
          return new Response(pkt as BodyInit, { headers: { "Content-Type": "video/mp2t" } });
        }
        if (p === "/sub.vtt") {
          return new Response("WEBVTT\n\n00:00:05.000 --> 00:00:08.000\nHello iSTB!\n", {
            headers: { "Content-Type": "text/vtt" },
          });
        }
        return new Response("ok");
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/watch/pts-e2e`;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    videoScraperService.invalidateCache(pageUrl);
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v1.m3u8\n",
      subtitles: [
        {
          url: `http://localhost:${cdn.port}/sub.vtt`,
          label: "Vietnamese",
          language: "vi",
          format: "vtt",
          isDefault: true,
        },
      ],
    })) as typeof scraperEngine.collectVideo;

    try {
      const masterRes = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}`),
      );
      expect(masterRes.status).toBe(200);
      const masterText = await masterRes.text();
      expect(masterText).not.toContain("CHARACTERISTICS=");
      expect(masterText).toContain("CLOSED-CAPTIONS=NONE");
      const subUriMatch = masterText.match(/#EXT-X-MEDIA:TYPE=SUBTITLES[^\n]*URI="([^"]+)"/);
      expect(subUriMatch?.[1]).toBeDefined();
      expect(subUriMatch![1]).toContain("mpegts=900000");

      const subsPlaylistUrl = subUriMatch![1]!.replace(/^https?:\/\/[^/]+/, "http://localhost");
      const subsPlRes = await app.handle(new Request(subsPlaylistUrl));
      expect(subsPlRes.status).toBe(200);
      const subsPlText = await subsPlRes.text();
      expect(subsPlText).toContain("#EXT-X-TARGETDURATION:60");
      const seg0Line = subsPlText.split("\n").find((l) => l.includes("/proxy-sub/seg-0.vtt"))!;
      expect(seg0Line).toContain("mpegts=900000");

      const seg0Res = await app.handle(
        new Request(seg0Line.replace(/^https?:\/\/[^/]+/, "http://localhost")),
      );
      expect(seg0Res.status).toBe(200);
      const seg0Text = await seg0Res.text();
      expect(seg0Text.startsWith("WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n")).toBe(
        true,
      );
      expect(seg0Text).toContain("Hello iSTB!");
    } finally {
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("claims only a single PTS GET probe across concurrent top-2 variants and skips disguised images", async () => {
    const pkt = new Uint8Array(188).fill(0xff);
    const pts = 270000;
    pkt[0] = 0x47;
    pkt[1] = 0x41;
    pkt[2] = 0x00;
    pkt[3] = 0x10;
    pkt[4] = 0x00;
    pkt[5] = 0x00;
    pkt[6] = 0x01;
    pkt[7] = 0xe0;
    pkt[10] = 0x80;
    pkt[11] = 0x80;
    pkt[12] = 0x05;
    pkt[13] = 0x21 | ((Math.floor(pts / 0x40000000) & 0x07) << 1);
    pkt[14] = Math.floor(pts / 0x400000) & 0xff;
    pkt[15] = ((Math.floor(pts / 0x8000) & 0x7f) << 1) | 0x01;
    pkt[16] = Math.floor(pts / 0x80) & 0xff;
    pkt[17] = ((pts & 0x7f) << 1) | 0x01;

    let tsGetCount = 0;
    let pngGetCount = 0;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response(
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n/1080p.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n/720p.m3u8\n",
          );
        }
        if (p === "/1080p.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:6.0,\n/seg-1080.ts\n");
        }
        if (p === "/720p.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:6.0,\n/seg-720.ts\n");
        }
        if (p === "/seg-1080.ts" || p === "/seg-720.ts") {
          if (req.method === "GET") {
            tsGetCount++;
            await Bun.sleep(15);
            return new Response(pkt as BodyInit, { headers: { "Content-Type": "video/mp2t" } });
          }
          return new Response(null, { status: 200 });
        }
        if (p === "/disguised.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:6.0,\n/seg-0.png\n");
        }
        if (p === "/seg-0.png") {
          if (req.method === "GET") pngGetCount++;
          return new Response(null, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const harvester = new PlaylistHarvesterService();

      const concurrentPayload: {
        video: { url: string; format: string; headers: Record<string, string> };
        firstPts?: number;
      } = {
        video: { url: `http://localhost:${srv.port}/master.m3u8`, format: "m3u8", headers: {} },
      };
      await harvester.harvestVariantPlaylists(concurrentPayload, undefined, { probePts: true });
      expect(concurrentPayload.firstPts).toBe(270000);
      expect(tsGetCount).toBe(1);

      const disguisedPayload: {
        video: { url: string; format: string; headers: Record<string, string> };
        firstPts?: number;
      } = {
        video: { url: `http://localhost:${srv.port}/disguised.m3u8`, format: "m3u8", headers: {} },
      };
      await harvester.harvestVariantPlaylists(disguisedPayload, undefined, { probePts: true });
      expect(disguisedPayload.firstPts).toBeUndefined();
      expect(pngGetCount).toBe(0);
    } finally {
      srv.stop(true);
    }
  });

  it("handles unsorted VTT cues and ensureTimestampMap options in indexed sliceVttSegment", () => {
    const unsortedVtt = [
      "WEBVTT",
      "X-TIMESTAMP-MAP:LOCAL:0,MPEGTS:900000",
      "",
      "00:02:10.000 --> 00:02:14.000",
      "Out of order late cue",
      "",
      "00:00:05.000 --> 00:00:08.000",
      "Early cue",
    ].join("\n");

    const preserved = sliceVttSegment(unsortedVtt, 0, 60, { ensureTimestampMap: true });
    expect(preserved.startsWith("WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n")).toBe(true);
    expect(preserved).toContain("Early cue");
    expect(preserved).not.toContain("Out of order late cue");

    const overridden = sliceVttSegment(unsortedVtt, 120, 180, {
      ensureTimestampMap: true,
      mpegts: 450000,
    });
    expect(overridden.startsWith("WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:450000\n\n")).toBe(true);
    expect(overridden).toContain("Out of order late cue");
    expect(overridden).not.toContain("Early cue");

    // Repeated slices on same VTT string remain deterministic across warm cache hits
    const warm1 = sliceVttSegment(unsortedVtt, 0, 60, { ensureTimestampMap: true, mpegts: 100 });
    const warm2 = sliceVttSegment(unsortedVtt, 0, 60, { ensureTimestampMap: true, mpegts: 200 });
    expect(warm1).toContain("MPEGTS:100");
    expect(warm2).toContain("MPEGTS:200");
    expect(warm1).toContain("Early cue");
    expect(warm2).toContain("Early cue");
  });
});
