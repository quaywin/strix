import { describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { app } from "../index";
import {
  CONFIG,
  hasSubtitleLlmConfigured,
  normalizeOpenAiCompletionsUrl,
  TIMEOUTS,
} from "../src/config";
import {
  buildMasterPlaylistWithSubtitles,
  extractDurationFromMediaPlaylist,
  extractPlaylistDuration,
  extractFirstSegmentUrl,
  isOverMaxResolution,
  proxyChunkUrl,
} from "../src/utils/m3u8";
import {
  buildLlmSubtitleUrl,
  clearTmdbMediaHintCache,
  fetchTmdbMediaHint,
  isLlmSubtitleUrl,
  splitIntoSceneBatches,
  translateVttWithGemini,
} from "../src/utils/llmSubtitle";
import {
  applyVttTimestampMap,
  assessSubtitleContentQuality,
  inferSubtitleMetadata,
  normalizeSubtitleTracks,
  sliceVttSegment,
  srtToVtt,
  extractDurationFromVtt,
  type RawSubtitleCandidate,
} from "../src/utils/subtitles";
import { PlaylistHarvesterService, playlistHarvesterService } from "../src/services/playlistHarvester.service";
import { videoScraperService } from "../src/services/videoScraper.service";
import { scraperEngine } from "../src/scraper/ScraperEngine";
import { scraperService } from "../src/services/scraper.service";
import { SubtitleService, subtitleService } from "../src/services/subtitle.service";
import { DEFAULT_USER_AGENT } from "../src/utils/http";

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
    expect(result).toContain(
      'CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog"',
    );
    expect(result).not.toContain("describes-music-and-sound");
    expect(result).toContain("https://cdn.example.com/movies/media.m3u8");
  });

  it("enforces AVPlayer master rules: unique NAMEs, version >= 6, CLOSED-CAPTIONS=NONE, and spoken-dialog characteristics", () => {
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

    expect(out).toContain(
      'CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog"',
    );
    expect(out).not.toContain("describes-music-and-sound");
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

  it("returns single-segment VOD media playlist with fallback duration by default and 60s segments when segmented=1", async () => {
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
    expect(text).toContain("#EXT-X-TARGETDURATION:14400");
    expect(text).toContain("#EXTINF:14400.000,");
    expect(text).toContain("/proxy-sub/caption.vtt?");
    expect(text).not.toContain("/proxy-sub/seg-0.vtt?");
    expect(text).toContain("#EXT-X-ENDLIST");

    const segRes = await app.handle(
      new Request(
        "http://localhost/proxy-sub?url=https%3A%2F%2Fexample.com%2Fsub.vtt&playlist=1&segmented=1",
      ),
    );
    expect(segRes.status).toBe(200);
    const segText = await segRes.text();
    expect(segText).toContain("#EXT-X-TARGETDURATION:60");
    expect(segText).toContain("#EXTINF:60.000,");
    expect(segText).toContain("/proxy-sub/seg-0.vtt?");
    expect(segText).toContain("/proxy-sub/seg-239.vtt?");
    expect(segText).not.toContain("/proxy-sub/seg-240.vtt?");
    const lines = segText.split("\n");
    const lastSegUrl = lines[lines.length - 2]!;
    expect(lastSegUrl).toContain("start=14340");
    expect(lastSegUrl).not.toContain("end=");
    expect(segText).toContain("#EXT-X-ENDLIST");
  });

  it("returns single-segment VOD media playlist matching exact duration when duration query is provided", async () => {
    const res = await app.handle(
      new Request(
        "http://localhost/proxy-sub?url=https%3A%2F%2Fexample.com%2Fsub.vtt&playlist=1&duration=7140",
      ),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("#EXT-X-TARGETDURATION:7140");
    expect(text).toContain("#EXTINF:7140.000,");
    expect(text).toContain("/proxy-sub/caption.vtt?");
    expect(text).toContain("#EXT-X-ENDLIST");

    const segRes = await app.handle(
      new Request(
        "http://localhost/proxy-sub?url=https%3A%2F%2Fexample.com%2Fsub.vtt&playlist=1&segmented=1&duration=7140",
      ),
    );
    expect(segRes.status).toBe(200);
    const segText = await segRes.text();
    expect(segText).toContain("#EXT-X-TARGETDURATION:60");
    expect(segText).toContain("/proxy-sub/seg-0.vtt?");
    expect(segText).toContain("/proxy-sub/seg-118.vtt?");
    expect(segText).not.toContain("/proxy-sub/seg-119.vtt?");
    const extInfs = [...segText.matchAll(/#EXTINF:([0-9.]+),/g)].map((m) => parseFloat(m[1]!));
    expect(extInfs.length).toBe(119);
    expect(extInfs.reduce((a, b) => a + b, 0)).toBeCloseTo(7140, 2);
  });

  it("returns single-segment VOD media playlist when requested via /proxy-sub/subs.m3u8 even without playlist=1", async () => {
    const res = await app.handle(
      new Request(
        "http://localhost/proxy-sub/subs.m3u8?url=https%3A%2F%2Fexample.com%2Fsub.vtt&duration=7140&mpegts=126000",
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/vnd.apple.mpegurl");
    const text = await res.text();
    expect(text).toContain("#EXT-X-TARGETDURATION:7140");
    expect(text).toContain("#EXTINF:7140.000,");
    expect(text).toContain("/proxy-sub/caption.vtt?");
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
      videoScraperService.invalidateCache("https://vidnest.fun/movie/157336");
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
      videoScraperService.invalidateCache("https://vidnest.fun/movie/157336");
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
      expect(masterText).toContain(
        'CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog"',
      );
      expect(masterText).not.toContain("describes-music-and-sound");
      expect(masterText).toContain("CLOSED-CAPTIONS=NONE");
      const subUriMatch = masterText.match(/#EXT-X-MEDIA:TYPE=SUBTITLES[^\n]*URI="([^"]+)"/);
      expect(subUriMatch?.[1]).toBeDefined();
      expect(subUriMatch![1]).toContain("mpegts=900000");

      const subsPlaylistUrl = subUriMatch![1]!.replace(/^https?:\/\/[^/]+/, "http://localhost");
      const subsPlRes = await app.handle(new Request(subsPlaylistUrl));
      expect(subsPlRes.status).toBe(200);
      const subsPlText = await subsPlRes.text();
      expect(subsPlText).toContain("#EXT-X-TARGETDURATION:120");
      const captionLine = subsPlText.split("\n").find((l) => l.includes("/proxy-sub/caption.vtt"))!;
      expect(captionLine).toContain("mpegts=900000");

      const captionRes = await app.handle(
        new Request(captionLine.replace(/^https?:\/\/[^/]+/, "http://localhost")),
      );
      expect(captionRes.status).toBe(200);
      const captionText = await captionRes.text();
      expect(captionText.startsWith("WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n")).toBe(
        true,
      );
      expect(captionText).toContain("Hello iSTB!");
    } finally {
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("claims only a single PTS GET probe across concurrent top-2 variants and extracts PTS from disguised padded images", async () => {
    const buildPktWithPts = (pts: number): Uint8Array => {
      const p = new Uint8Array(188).fill(0xff);
      p[0] = 0x47;
      p[1] = 0x41;
      p[2] = 0x00;
      p[3] = 0x10;
      p[4] = 0x00;
      p[5] = 0x00;
      p[6] = 0x01;
      p[7] = 0xe0;
      p[10] = 0x80;
      p[11] = 0x80;
      p[12] = 0x05;
      p[13] = 0x21 | ((Math.floor(pts / 0x40000000) & 0x07) << 1);
      p[14] = Math.floor(pts / 0x400000) & 0xff;
      p[15] = ((Math.floor(pts / 0x8000) & 0x7f) << 1) | 0x01;
      p[16] = Math.floor(pts / 0x80) & 0xff;
      p[17] = ((pts & 0x7f) << 1) | 0x01;
      return p;
    };
    const pkt = buildPktWithPts(270000);
    // 70-byte fake PNG header + 2 MPEG-TS packets with PTS=9090 (TikTok CDN pattern)
    const disguisedBytes = new Uint8Array(
      Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"),
        new Uint8Array(62).fill(0x00),
        buildPktWithPts(9090),
        buildPktWithPts(9090),
      ]),
    );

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
          if (req.method === "GET") {
            pngGetCount++;
            return new Response(disguisedBytes as BodyInit, {
              headers: { "Content-Type": "image/png" },
            });
          }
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
      expect(disguisedPayload.firstPts).toBe(9090);
      expect(pngGetCount).toBe(1);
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

  it("calibrates sparse MPEGTS:900000 HLS rendition without double-shift, forwards CDN headers, and awaits sync in getSubtitle", async () => {
    const svc = new SubtitleService();
    let seenRefReferer = null as string | null;
    let seenSegReferer = null as string | null;
    const fmt = (sec: number) => {
      const totalMs = Math.max(0, Math.round(sec * 1000));
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}.${ms}`;
    };

    const segCues: Array<[number, number]> = [];
    // 100 segments (>80 sparse threshold), dialogue starting every ~25s across 2500s
    for (let i = 0; i < 100; i++) {
      const startSec = 10 + i * 25 + ((i * 7) % 5);
      segCues.push([startSec, startSec + 2]);
    }

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/subs/ref.m3u8") {
          seenRefReferer = req.headers.get("referer");
          const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:25"];
          for (let i = 0; i < 100; i++) {
            lines.push("#EXTINF:25.0,", `/subs/s-${i}.vtt`);
          }
          return new Response(lines.join("\n"));
        }
        if (p.startsWith("/subs/s-")) {
          seenSegReferer = req.headers.get("referer");
          const idx = Number(p.slice(8, -4));
          const [startSec] = segCues[idx]!;
          // Upstream HLS VTT carries MPEGTS:900000 (+10s) and local timestamps; after rebase = startSec
          return new Response(
            `WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n${fmt(startSec)} --> ${fmt(startSec + 2)}\nRef ${idx}\n`,
          );
        }
        if (p === "/ext-wyzie.srt") {
          // Intentionally shifted +4s late so target_t = movie_t + 4; expect offset ≈ -4s (NOT +6s!)
          await Bun.sleep(25);
          const blocks = segCues.map(
            ([s, e], i) =>
              `${i + 1}\n${fmt(s + 4).replace(".", ",")} --> ${fmt(e + 4).replace(".", ",")}\nDòng thoại tiếng Việt ${i}`,
          );
          return new Response(blocks.join("\n\n"));
        }
        return new Response("not found", { status: 404 });
      },
    });

    const realFetch = globalThis.fetch;
    const localExtUrl = "https://sub.wyzie.io/c/ext-wyzie.srt";
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === localExtUrl) {
        return realFetch(`http://localhost:${srv.port}/ext-wyzie.srt`, init);
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      const refUrl = `http://localhost:${srv.port}/subs/ref.m3u8`;

      svc.calibrateWyzieSubtitles(
        [
          { url: refUrl, language: "en", format: "m3u8", isRendition: true },
          { url: localExtUrl, language: "vi", format: "srt" },
        ],
        "https://vidnest.fun/movie/100",
        {
          videoHeaders: { referer: "https://cdn-player.example.com/" },
          firstPts: 900000,
        },
      );

      // Immediately request subtitle — getSubtitle awaits bounded calibration so first fetch is synced!
      const syncedVtt = await svc.getSubtitle(localExtUrl);
      expect(seenRefReferer).toBe("https://cdn-player.example.com/");
      expect(seenSegReferer).toBe("https://cdn-player.example.com/");
      expect(svc.hasSubtitleSync(localExtUrl)).toBe(true);
      // Cue 0 was at startSec+4 (14s) and must shift back by -4s to ~10s (not +6s -> 20s)
      expect(syncedVtt).toContain("00:00:10.000 --> 00:00:12.000");
    } finally {
      globalThis.fetch = realFetch;
      srv.stop(true);
    }
  });

  it("falls back cleanly to backupUrls when primary subtitle fails or is a short forced stub", async () => {
    const svc = new SubtitleService();
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/primary-stub.srt") {
          return new Response("1\n00:00:05,000 --> 00:00:07,000\nOnly forced line");
        }
        if (p === "/backup-full.srt") {
          const cues = Array.from(
            { length: 8 },
            (_, i) => `${i + 1}\n00:00:${String(i * 5 + 1).padStart(2, "0")},000 --> 00:00:${String(i * 5 + 3).padStart(2, "0")},000\nBackup line ${i + 1}`,
          ).join("\n\n");
          return new Response(cues);
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const primaryUrl = `http://localhost:${srv.port}/primary-stub.srt`;
      const backupUrl = `http://localhost:${srv.port}/backup-full.srt`;
      svc.normalizeCandidates(
        [{ url: primaryUrl, language: "vi", format: "srt", backupUrls: [backupUrl] }],
        "http://localhost:5005",
      );
      const out = await svc.getSubtitle(primaryUrl);
      expect(out).toContain("Backup line 1");
      expect(out).toContain("Backup line 8");
      expect(out).not.toContain("Only forced line");
    } finally {
      srv.stop(true);
    }
  });

  it("prioritizes native player subtitles ahead of vdrk and calibrates vdrk against native track", async () => {
    const cues = Array.from({ length: 40 }, (_, i) => [15 + i * 20 + (i % 3) * 2, 17 + i * 20 + (i % 3) * 2] as const);
    const fmt = (sec: number) => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}.${ms}`;
    };

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v1.m3u8\n");
        if (p === "/v1.m3u8") return new Response("#EXTM3U\n#EXTINF:60.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]) as BodyInit);
        if (p === "/native-en.vtt") {
          return new Response(
            `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s)} --> ${fmt(e)}\nNative ${i}`).join("\n\n")}\n`,
          );
        }
        if (p === "/native-vi.vtt") {
          return new Response("WEBVTT\n\n00:00:10.000 --> 00:00:12.000\nNative Vietnamese\n");
        }
        if (p === "/vdrk-vi.vtt") {
          // Shifted +3s late vs native EN
          return new Response(
            `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s + 3)} --> ${fmt(e + 3)}\nVdrk ${i}`).join("\n\n")}\n`,
          );
        }
        return new Response("ok");
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/movie/424242`;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    videoScraperService.invalidateCache(pageUrl);

    try {
      // 1. Native Vietnamese takes priority over vdrk Vietnamese (vdrk 'vi' deduplicated out)
      scraperEngine.collectVideo = (async () => ({
        url: `http://localhost:${cdn.port}/master.m3u8`,
        method: "GET",
        headers: { referer: pageUrl },
        resource_type: "xhr",
        post_data: null,
        body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v1.m3u8\n",
        subtitles: [
          { url: `http://localhost:${cdn.port}/native-en.vtt`, label: "English", language: "en", format: "vtt" },
          { url: `http://localhost:${cdn.port}/native-vi.vtt`, label: "Vietnamese", language: "vi", format: "vtt", isDefault: true },
        ],
      })) as typeof scraperEngine.collectVideo;
      subtitleService.probeVdrkSubtitleCache = async () => [
        { url: `https://cache.vdrk.site/v2/movie/424242/Vietnamese.vtt`, label: "Vietnamese", language: "vi", format: "vtt", isDefault: false },
      ];

      const resNative = await videoScraperService.extractVideo(pageUrl, "http://localhost:5005");
      expect(resNative.subtitles.map((s) => s.url)).toEqual([
        `http://localhost:${cdn.port}/native-en.vtt`,
        `http://localhost:${cdn.port}/native-vi.vtt`,
      ]);
      expect(resNative.subtitles.find((s) => s.language === "vi")?.default).toBe(true);

      // 2. When player has only native EN, vdrk VI (tagged cache.vdrk.site) gets calibrated against native EN!
      const svc = new SubtitleService();
      const vdrkMockUrl = `https://cache.vdrk.site/v2/movie/424242/Vietnamese.vtt`;
      const realFetch = globalThis.fetch;
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const u = typeof input === "string" ? input : input.toString();
        if (u === vdrkMockUrl) {
          return realFetch(`http://localhost:${cdn.port}/vdrk-vi.vtt`, init);
        }
        return realFetch(input, init);
      }) as typeof fetch;
      try {
        svc.calibrateWyzieSubtitles(
          [
            { url: `http://localhost:${cdn.port}/native-en.vtt`, language: "en", format: "vtt" },
            { url: vdrkMockUrl, language: "vi", format: "vtt" },
          ],
          pageUrl,
        );
        const syncedVdrk = await svc.getSubtitle(vdrkMockUrl);
        expect(svc.hasSubtitleSync(vdrkMockUrl)).toBe(true);
        // Cue 0 was at 15+3 = 18s -> calibrated back to ~15s!
        expect(syncedVdrk).toContain("00:00:15.000 --> 00:00:17.000");
      } finally {
        globalThis.fetch = realFetch;
      }
    } finally {
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      videoScraperService.invalidateCache(pageUrl);
    }
  });

  it("marks already_synced tracks as settled (skipping redundant vdrk/retry) and resolves vi calibration before slower tracks", async () => {
    const svc = new SubtitleService();
    const fmt = (sec: number) => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}.${ms}`;
    };
    const cues = Array.from({ length: 40 }, (_, i) => [15 + i * 20 + (i % 3) * 2, 17 + i * 20 + (i % 3) * 2] as const);
    const refBody = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s)} --> ${fmt(e)}\nRef ${i}`).join("\n\n")}\n`;
    const shiftedEnBody = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s + 3)} --> ${fmt(e + 3)}\nSlow ${i}`).join("\n\n")}\n`;

    let vdrkCalled = false;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/ref-en.vtt") return new Response(refBody);
        if (p === "/fast-vi.srt") return new Response(refBody); // already in sync!
        if (p === "/slow-en.srt") {
          await Bun.sleep(500);
          return new Response(shiftedEnBody);
        }
        return new Response("not found", { status: 404 });
      },
    });

    const realFetch = globalThis.fetch;
    const viUrl = "https://sub.wyzie.io/c/fast-vi.srt";
    const slowUrl = "https://sub.wyzie.io/c/slow-en.srt";
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === viUrl) return realFetch(`http://localhost:${srv.port}/fast-vi.srt`, init);
      if (u === slowUrl) return realFetch(`http://localhost:${srv.port}/slow-en.srt`, init);
      if (u.includes("cache.vdrk.site")) {
        vdrkCalled = true;
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      const refUrl = `http://localhost:${srv.port}/ref-en.vtt`;
      const candidates = [
        { url: refUrl, language: "en", format: "vtt" as const },
        // Put slow EN first in input to verify priority sorting checks VI first!
        { url: slowUrl, language: "es", format: "srt" as const },
        { url: viUrl, language: "vi", format: "srt" as const },
      ];

      const t0 = performance.now();
      svc.calibrateWyzieSubtitles(candidates, "https://vidnest.fun/movie/77777");

      // Fast VI (already_synced) must resolve well before 500ms slow-en completes!
      const viOut = await svc.getSubtitle(viUrl);
      const elapsedVi = performance.now() - t0;
      expect(elapsedVi).toBeLessThan(350);
      expect(viOut).toContain("Ref 0");
      expect(svc.hasSubtitleSync(viUrl)).toBe(true);

      // Slow track eventually finishes too, and verifiedSyncedCache prevents vdrk fallback
      const slowOut = await svc.getSubtitle(slowUrl);
      expect(slowOut).toContain("00:00:15.000 --> 00:00:17.000");
      expect(vdrkCalled).toBe(false);

      // maybeRetryCalibration is a no-op once both tracks are settled
      svc.maybeRetryCalibration("gate-check", "https://vidnest.fun/movie/77777", candidates);
      await Bun.sleep(20);
      expect(vdrkCalled).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      srv.stop(true);
    }
  });

  it("retries transient vdrk 521/522 without poisoning cache and uses vdrk English reference even when Wyzie provides English too", async () => {
    const svc = new SubtitleService();
    const fmt = (sec: number) => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}.${ms}`;
    };
    const cues = Array.from({ length: 40 }, (_, i) => [60 + i * 25 + (i % 3) * 2, 62 + i * 25 + (i % 3) * 2] as const);
    // Reference on vdrk sits +10.4s later than Wyzie releases
    const vdrkEnBody = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s + 10.4)} --> ${fmt(e + 10.4)}\nRef ${i}`).join("\n\n")}\n`;
    const wyzieBody = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s)} --> ${fmt(e)}\nCue ${i}`).join("\n\n")}\n`;

    let vdrkEnAttempts = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === "https://cache.vdrk.site/v2/movie/687163/English.vtt") {
        vdrkEnAttempts++;
        // First two calls (probe + retry or initial transient 521) return 521, then succeed!
        if (vdrkEnAttempts === 1) {
          return Promise.resolve(new Response("Origin down", { status: 521 }));
        }
        return Promise.resolve(new Response(vdrkEnBody, { status: 200 }));
      }
      if (u.startsWith("https://cache.vdrk.site/")) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      if (u.startsWith("https://sub.wyzie.io/")) {
        return Promise.resolve(new Response(wyzieBody, { status: 200 }));
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    }) as typeof fetch;

    try {
      // Transient 521 on attempt 1 retries internally and succeeds on attempt 2, not poisoning vdrkProbeCache
      const probed = await svc.probeVdrkSubtitleCache("https://vidnest.fun/movie/687163", undefined, ["en"]);
      expect(vdrkEnAttempts).toBe(2);
      expect(probed.map((c) => c.language)).toEqual(["en"]);

      // Now simulate fresh service where probe failed on 521 twice -> must NOT cache empty miss for 15m,
      // and calibrateWyzieSubtitles with BOTH Wyzie vi AND Wyzie en must still probe vdrk/English.vtt!
      const svc2 = new SubtitleService();
      vdrkEnAttempts = 0;
      globalThis.fetch = ((input: RequestInfo | URL) => {
        const u = typeof input === "string" ? input : input.toString();
        if (u === "https://cache.vdrk.site/v2/movie/687163/English.vtt") {
          vdrkEnAttempts++;
          if (vdrkEnAttempts <= 2) {
            return Promise.resolve(new Response("Timeout", { status: 522 }));
          }
          return Promise.resolve(new Response(vdrkEnBody, { status: 200 }));
        }
        if (u.startsWith("https://cache.vdrk.site/")) {
          return Promise.resolve(new Response("Not Found", { status: 404 }));
        }
        if (u.startsWith("https://sub.wyzie.io/")) {
          return Promise.resolve(new Response(wyzieBody, { status: 200 }));
        }
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }) as typeof fetch;

      const failedProbe = await svc2.probeVdrkSubtitleCache("https://vidnest.fun/movie/687163", undefined, ["vi", "en"]);
      expect(failedProbe).toEqual([]);

      const wyzieVi = "https://sub.wyzie.io/c/vi.srt";
      const wyzieEn = "https://sub.wyzie.io/c/en.srt";
      svc2.calibrateWyzieSubtitles(
        [
          { url: wyzieVi, language: "vi", format: "srt" },
          { url: wyzieEn, language: "en", format: "srt" },
        ],
        "https://vidnest.fun/movie/687163",
      );

      const calibratedVi = await svc2.getSubtitle(wyzieVi);
      expect(svc2.hasSubtitleSync(wyzieVi)).toBe(true);
      // Cue 0 shifted from 60s (00:01:00.000) forward by +10.4s -> 00:01:10.400
      expect(calibratedVi).toContain("00:01:10.400 --> 00:01:12.400");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("preserves .vtt for VTT segments and .mp4 for disguised fMP4 in proxyChunkUrl and /proxy-chunk", async () => {
    expect(
      proxyChunkUrl(
        "http://localhost:5005",
        "https://cdn.example.com/subs/seg-0.vtt?tok=1",
        "url=test&unwrap=1",
      ),
    ).toBe("http://localhost:5005/proxy-chunk/segment.vtt?url=test&unwrap=1");

    expect(
      proxyChunkUrl(
        "http://localhost:5005",
        "https://lightspeed.st/hls/1/1080p/seg-v0.png",
        "url=test&unwrap=1",
        { isFmp4: true },
      ),
    ).toBe("http://localhost:5005/proxy-chunk/segment.mp4?url=test&unwrap=1");

    const fmp4Moof = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x6d, 0x6f, 0x6f, 0x66,
      ...new Array(16).fill(0),
    ]);
    const sampleVtt = "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello VTT\n";

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/seg-v0.png") {
          return new Response(fmp4Moof as BodyInit, {
            headers: { "Content-Type": "image/png" },
          });
        }
        if (p === "/seg-0.vtt") {
          return new Response(sampleVtt, {
            headers: { "Content-Type": "application/octet-stream" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const mp4Res = await app.handle(
        new Request(
          `http://localhost/proxy-chunk/segment.mp4?url=${encodeURIComponent(`http://localhost:${cdn.port}/seg-v0.png`)}&unwrap=1`,
        ),
      );
      expect(mp4Res.status).toBe(200);
      expect(mp4Res.headers.get("Content-Type")).toBe("video/mp4");
      expect(new Uint8Array(await mp4Res.arrayBuffer())).toEqual(fmp4Moof);

      const vttRes = await app.handle(
        new Request(
          `http://localhost/proxy-chunk/segment.vtt?url=${encodeURIComponent(`http://localhost:${cdn.port}/seg-0.vtt`)}&unwrap=1`,
        ),
      );
      expect(vttRes.status).toBe(200);
      expect(vttRes.headers.get("Content-Type")).toBe("text/vtt; charset=utf-8");
      expect(await vttRes.text()).toBe(sampleVtt);
    } finally {
      cdn.stop(true);
    }
  });

  it("normalizes BCP-47 language codes like vi-VN cleanly in inferSubtitleMetadata", () => {
    const track = inferSubtitleMetadata(
      { url: "https://cdn.example.com/captions/track.vtt", language: "vi-VN" },
      0,
      "http://localhost:5005",
    );
    expect(track.language).toBe("vi");
    expect(track.label).toBe("Vietnamese");
  });

  it("drops dead 404 upstream TYPE=SUBTITLES renditions and falls back to working subtitles", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response(
            [
              "#EXTM3U",
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="vi",DEFAULT=NO,LANGUAGE="vi",URI="/dead-vi.m3u8"',
              '#EXT-X-STREAM-INF:BANDWIDTH=2000000,SUBTITLES="subs"',
              "/v1.m3u8",
            ].join("\n"),
          );
        }
        if (p === "/v1.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.ts\n");
        }
        if (p === "/seg0.ts") {
          const ts = new Uint8Array(188).fill(0xff);
          ts[0] = 0x47;
          return new Response(ts as BodyInit, { headers: { "Content-Type": "video/mp2t" } });
        }
        if (p === "/dead-vi.m3u8") {
          return new Response("Not Found", { status: 404 });
        }
        if (p === "/working-vi.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nXin chao\n", {
            headers: { "Content-Type": "text/vtt" },
          });
        }
        return new Response("ok");
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/watch/dead-upstream-sub`;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    videoScraperService.invalidateCache(pageUrl);
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: [
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="vi",DEFAULT=NO,LANGUAGE="vi",URI="/dead-vi.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,SUBTITLES="subs"',
        "/v1.m3u8",
      ].join("\n"),
      subtitles: [
        {
          url: `http://localhost:${cdn.port}/working-vi.vtt`,
          label: "Vietnamese",
          language: "vi",
          format: "vtt",
          isDefault: true,
        },
      ],
    })) as typeof scraperEngine.collectVideo;

    try {
      const res = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      expect(res.masterPlaylist).toBeDefined();
      expect(res.masterPlaylist).not.toContain("dead-vi.m3u8");
      expect(res.masterPlaylist).not.toContain('NAME="vi"');
      expect(res.masterPlaylist).toContain('NAME="Vietnamese",DEFAULT=YES');
      expect(res.masterPlaylist).toContain("working-vi");
    } finally {
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("probes fair per-language renditions, retries 403 without Referer, caches valid .m3u8, ignores transient errors, and serves .srt MIME", async () => {
    const validEnM3u8 = "#EXTM3U\n#EXTINF:6.0,\nseg0.vtt\n";
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        const ref = req.headers.get("referer");
        if (p === "/master.m3u8") {
          return new Response(
            [
              "#EXTM3U",
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en1",LANGUAGE="en",URI="/en1.m3u8"',
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en2",LANGUAGE="en",URI="/en2.m3u8"',
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en3",LANGUAGE="en",URI="/en3.m3u8"',
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en4",LANGUAGE="en",URI="/en4.m3u8"',
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="vi",LANGUAGE="vi",URI="/dead-vi.m3u8"',
              '#EXT-X-STREAM-INF:BANDWIDTH=2000000,SUBTITLES="subs"',
              "/v1.m3u8",
            ].join("\n"),
          );
        }
        if (p === "/v1.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.ts\n");
        }
        if (p === "/seg0.ts") {
          const ts = new Uint8Array(188).fill(0xff);
          ts[0] = 0x47;
          return new Response(ts as BodyInit, { headers: { "Content-Type": "video/mp2t" } });
        }
        if (p === "/en1.m3u8") {
          // 403 when Referer is sent, 200 when Referer is stripped
          if (ref) return new Response("Forbidden", { status: 403 });
          return new Response(validEnM3u8, {
            headers: { "Content-Type": "application/vnd.apple.mpegurl" },
          });
        }
        if (p === "/en2.m3u8") {
          return new Response(validEnM3u8);
        }
        if (p === "/en3.m3u8" || p === "/en4.m3u8") {
          return new Response(validEnM3u8);
        }
        if (p === "/dead-vi.m3u8") {
          return new Response("Not Found", { status: 404 });
        }
        if (p === "/working-vi.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nXin chao\n");
        }
        if (p === "/sub.srt") {
          return new Response("1\n00:00:01,000 --> 00:00:02,000\nHello SRT\n", {
            headers: { "Content-Type": "application/octet-stream" },
          });
        }
        return new Response("ok");
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/watch/fair-sub-probe`;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    videoScraperService.invalidateCache(pageUrl);
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: [
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en1",LANGUAGE="en",URI="/en1.m3u8"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en2",LANGUAGE="en",URI="/en2.m3u8"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en3",LANGUAGE="en",URI="/en3.m3u8"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en4",LANGUAGE="en",URI="/en4.m3u8"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="vi",LANGUAGE="vi",URI="/dead-vi.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,SUBTITLES="subs"',
        "/v1.m3u8",
      ].join("\n"),
      subtitles: [
        {
          url: `http://localhost:${cdn.port}/working-vi.vtt`,
          label: "Vietnamese",
          language: "vi",
          format: "vtt",
          isDefault: true,
        },
      ],
    })) as typeof scraperEngine.collectVideo;

    try {
      const res = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      // Dead vi rendition was probed despite 4 preceding en tracks, dropped, and replaced by working-vi.vtt
      expect(res.masterPlaylist).not.toContain("dead-vi.m3u8");
      expect(res.masterPlaylist).toContain("working-vi");
      // en1 recovered via retry without Referer and its body was cached in PlaylistHarvester
      expect(res.masterPlaylist).toContain("/playlist/subs.m3u8?");
      expect(res.masterPlaylist).toContain("en1%2Em3u8");
      expect(playlistHarvesterService.getVariantBody(`http://localhost:${cdn.port}/en1.m3u8`)).toBe(
        validEnM3u8,
      );

      // Transient network error (unreachable closed port) must NOT drop the upstream rendition
      const deadPortUrl = `http://localhost:59999/transient-sub.m3u8`;
      const transientPageUrl = `http://localhost:${cdn.port}/watch/transient-sub-probe`;
      videoScraperService.invalidateCache(transientPageUrl);
      scraperEngine.collectVideo = (async () => ({
        url: `http://localhost:${cdn.port}/master.m3u8`,
        method: "GET",
        headers: { referer: transientPageUrl },
        resource_type: "xhr",
        post_data: null,
        body: [
          "#EXTM3U",
          `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="vi",LANGUAGE="vi",URI="${deadPortUrl}"`,
          '#EXT-X-STREAM-INF:BANDWIDTH=2000000,SUBTITLES="subs"',
          "/v1.m3u8",
        ].join("\n"),
      })) as typeof scraperEngine.collectVideo;
      const transientRes = await videoScraperService.extractVideo(
        transientPageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      expect(transientRes.masterPlaylist).toContain("transient-sub%2Em3u8");
      expect(transientRes.masterPlaylist).toContain('NAME="Vietnamese"');

      // /proxy-chunk returns application/x-subrip; charset=utf-8 for .srt missing Content-Type
      const srtRes = await app.handle(
        new Request(
          `http://localhost/proxy-chunk/sub.srt?url=${encodeURIComponent(`http://localhost:${cdn.port}/sub.srt`)}`,
        ),
      );
      expect(srtRes.status).toBe(200);
      expect(srtRes.headers.get("Content-Type")).toBe("application/x-subrip; charset=utf-8");
    } finally {
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      videoScraperService.invalidateCache(`http://localhost:${cdn.port}/watch/transient-sub-probe`);
      scraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(`http://localhost:${cdn.port}/watch/transient-sub-probe`);
      cdn.stop(true);
    }
  });

  it("serves audio fMP4 as audio/mp4, normalizes media=sub VTT timestamps, routes extensionless direct sub, drops dead sub segments, and dedupes captured subs", async () => {
    const fmp4Moof = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x6d, 0x6f, 0x6f, 0x66,
      ...new Array(16).fill(0),
    ]);
    const fmp4Init = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x69, 0x73, 0x6f, 0x35, ...new Array(12).fill(0),
    ]);

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response(
            [
              "#EXTM3U",
              '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="/audio.m3u8"',
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="es",LANGUAGE="es",URI="/direct-es-no-ext"',
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="fr",LANGUAGE="fr",URI="/sub-fr-dead-seg.m3u8"',
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="de",LANGUAGE="de",URI="/sub-de-live.m3u8"',
              '#EXT-X-STREAM-INF:BANDWIDTH=3000000,AUDIO="aud",SUBTITLES="subs"',
              "/video.m3u8",
            ].join("\n"),
          );
        }
        if (p === "/audio.m3u8") {
          return new Response(
            '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-MAP:URI="/a-init.png"\n#EXTINF:6.0,\n/a-seg0.png\n',
          );
        }
        if (p === "/video.m3u8") {
          return new Response(
            '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-MAP:URI="/v-init.png"\n#EXTINF:6.0,\n/v-seg0.png\n',
          );
        }
        if (p === "/a-init.png" || p === "/v-init.png") {
          return new Response(fmp4Init as BodyInit, {
            headers: { "Content-Type": "image/png" },
          });
        }
        if (p === "/a-seg0.png" || p === "/v-seg0.png") {
          return new Response(fmp4Moof as BodyInit, {
            headers: { "Content-Type": "image/png" },
          });
        }
        if (p === "/direct-es-no-ext") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHola\n");
        }
        if (p === "/sub-fr-dead-seg.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:6.0,\n/fr-missing.vtt\n");
        }
        if (p === "/fr-missing.vtt") {
          return new Response("Not Found", { status: 404 });
        }
        if (p === "/sub-de-live.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:6.0,\n/de-seg0\n");
        }
        if (p === "/de-seg0") {
          return new Response("WEBVTT\n\n00:00:02.000 --> 00:00:04.000\nHallo\n", {
            headers: { "Content-Type": "text/plain" },
          });
        }
        if (p === "/sub/VGhlLkhvdXNlbWFpZC4yMDI1LjEwODBwLlRTLlYyLkVOLVJHQi5zcnQ") {
          return new Response("1\n00:00:01,000 --> 00:00:02,000\nTS rip\n");
        }
        if (p === "/sub/VGhlLkhvdXNlbWFpZC4yMDI1LjEwODBwLldFQlJpcC5OZW9Ob2lyLmVuLnNydA") {
          return new Response("1\n00:00:01,000 --> 00:00:02,000\nWEBRip clean\n");
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/watch/istb-4fixes`;
    const prevSubLangs = CONFIG.SUBTITLE_LANGUAGES;
    CONFIG.SUBTITLE_LANGUAGES = "*";
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    videoScraperService.invalidateCache(pageUrl);
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: [
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="/audio.m3u8"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="es",LANGUAGE="es",URI="/direct-es-no-ext"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="fr",LANGUAGE="fr",URI="/sub-fr-dead-seg.m3u8"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="de",LANGUAGE="de",URI="/sub-de-live.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=3000000,AUDIO="aud",SUBTITLES="subs"',
        "/video.m3u8",
      ].join("\n"),
      subtitles: [
        {
          url: `http://localhost:${cdn.port}/sub/VGhlLkhvdXNlbWFpZC4yMDI1LjEwODBwLlRTLlYyLkVOLVJHQi5zcnQ`,
          label: "English",
          language: "en",
          format: "srt",
        },
        {
          url: `http://localhost:${cdn.port}/sub/VGhlLkhvdXNlbWFpZC4yMDI1LjEwODBwLldFQlJpcC5OZW9Ob2lyLmVuLnNydA`,
          label: "English",
          language: "en",
          format: "srt",
        },
      ],
    })) as typeof scraperEngine.collectVideo;

    try {
      const res = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      const master = res.masterPlaylist || "";

      // Captured TS vs WEBRip deduplicated to WEBRip only
      const enCaptured = res.subtitles.filter((s) => s.language === "en");
      expect(enCaptured.length).toBe(1);
      expect(enCaptured[0]!.url).toContain("LldFQlJpcC5OZW9Ob2ly");

      // Dead first segment sub rendition dropped
      expect(master).not.toContain("sub-fr-dead-seg");
      // Extensionless direct VTT routed via /proxy-sub/subs.m3u8
      expect(master).toContain("proxy-sub/subs.m3u8?url=");
      expect(master).toContain("direct-es-no-ext");

      // Audio playlist carries media=audio and serves audio/mp4 chunks; video keeps video/mp4
      const audioPlMatch = master.match(/TYPE=AUDIO[^\n]*URI="([^"]+)"/);
      expect(audioPlMatch?.[1]).toContain("media=audio");
      const audioPlRes = await app.handle(
        new Request(audioPlMatch![1]!.replace("http://localhost:5005", "http://localhost")),
      );
      expect(audioPlRes.status).toBe(200);
      const audioPlBody = await audioPlRes.text();
      const audioMapMatch = audioPlBody.match(/#EXT-X-MAP:URI="([^"]+)"/);
      expect(audioMapMatch?.[1]).toContain("media=audio");
      const audioSegLine = audioPlBody
        .split("\n")
        .find((l) => l.startsWith("http://") && l.includes("/proxy-chunk/segment.mp4"))!;
      expect(audioSegLine).toContain("media=audio");
      const audioInitRes = await app.handle(
        new Request(audioMapMatch![1]!.replace("http://localhost:5005", "http://localhost")),
      );
      expect(audioInitRes.status).toBe(200);
      expect(audioInitRes.headers.get("Content-Type")).toBe("audio/mp4");
      const audioSegRes = await app.handle(
        new Request(audioSegLine.replace("http://localhost:5005", "http://localhost")),
      );
      expect(audioSegRes.status).toBe(200);
      expect(audioSegRes.headers.get("Content-Type")).toBe("audio/mp4");

      const videoPlLine = master.split("\n").find((l) => l.startsWith("http://") && (l.includes("video%2Em3u8") || l.includes("video.m3u8")))!;
      const videoPlRes = await app.handle(
        new Request(videoPlLine.replace("http://localhost:5005", "http://localhost")),
      );
      const videoPlBody = await videoPlRes.text();
      const videoSegLine = videoPlBody
        .split("\n")
        .find((l) => l.startsWith("http://") && l.includes("/proxy-chunk/segment.mp4"))!;
      const videoSegRes = await app.handle(
        new Request(videoSegLine.replace("http://localhost:5005", "http://localhost")),
      );
      expect(videoSegRes.status).toBe(200);
      expect(videoSegRes.headers.get("Content-Type")).toBe("video/mp4");

      // Upstream subtitle playlist routes via /playlist/subs.m3u8 and segments get X-TIMESTAMP-MAP
      const deSubMatch = master.match(/NAME="German"[^\n]*URI="([^"]+)"/);
      expect(deSubMatch?.[1]).toContain("/playlist/subs.m3u8?");
      const dePlRes = await app.handle(
        new Request(deSubMatch![1]!.replace("http://localhost:5005", "http://localhost")),
      );
      expect(dePlRes.status).toBe(200);
      const dePlBody = await dePlRes.text();
      const deSegLine = dePlBody
        .split("\n")
        .find((l) => l.startsWith("http://") && l.includes("/proxy-chunk/segment.vtt"))!;
      expect(deSegLine).toContain("media=sub");
      const deSegRes = await app.handle(
        new Request(deSegLine.replace("http://localhost:5005", "http://localhost")),
      );
      expect(deSegRes.status).toBe(200);
      expect(deSegRes.headers.get("Content-Type")).toBe("text/vtt; charset=utf-8");
      const deSegText = await deSegRes.text();
      expect(deSegText).toContain("X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:0");
      expect(deSegText).toContain("Hallo");
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevSubLangs;
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("preserves network-captured multi-language/opaque subtitles with backupUrls, audio/mp4 on generic .m4s, reversed MPEGTS map, and 502 on HTML 200 sub segments", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        }
        if (p === "/v.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:6.0,\n/seg.ts\n");
        }
        if (p === "/seg.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        if (p === "/subs/en.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nEnglish line\n");
        }
        if (p === "/subs/vi.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nTiếng Việt\n");
        }
        if (p === "/subs/WEBRip.en.srt") {
          return new Response("Not Found", { status: 404 });
        }
        if (p === "/subs/BluRay.en.srt") {
          return new Response("1\n00:00:01,000 --> 00:00:02,000\nFallback BluRay\n");
        }
        if (p === "/track-a.vtt" || p === "/track-b.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nOpaque track\n");
        }
        if (p === "/audio-octet.m4s") {
          return new Response(new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66]) as BodyInit, {
            headers: { "Content-Type": "application/octet-stream" },
          });
        }
        if (p === "/audio-empty-ct.m4s") {
          return new Response(new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66]) as BodyInit);
        }
        if (p === "/reversed-sub-seg") {
          return new Response(
            "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:02.000\nSynced\n",
            { headers: { "Content-Type": "text/plain" } },
          );
        }
        if (p === "/html-200-sub-seg") {
          return new Response("<!DOCTYPE html><html><body>Access denied</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        return new Response("ok");
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/watch/p0-p1-regression`;
    const prevSubLangs = CONFIG.SUBTITLE_LANGUAGES;
    CONFIG.SUBTITLE_LANGUAGES = "*";
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    videoScraperService.invalidateCache(pageUrl);
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
      subtitles: [
        // Network-captured subtitles without label or language
        { url: `http://localhost:${cdn.port}/subs/WEBRip.en.srt`, format: "srt" },
        { url: `http://localhost:${cdn.port}/subs/BluRay.en.srt`, format: "srt" },
        { url: `http://localhost:${cdn.port}/subs/vi.vtt`, format: "vtt" },
        { url: `http://localhost:${cdn.port}/track-a.vtt`, format: "vtt" },
        { url: `http://localhost:${cdn.port}/track-b.vtt`, format: "vtt" },
      ],
    })) as typeof scraperEngine.collectVideo;

    try {
      const res = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );

      // Inferred vi + en plus both distinct opaque unknown tracks preserved
      expect(res.subtitles.some((s) => s.language === "vi")).toBe(true);
      expect(res.subtitles.some((s) => s.language === "en")).toBe(true);
      expect(res.subtitles.some((s) => s.url.endsWith("/track-a.vtt"))).toBe(true);
      expect(res.subtitles.some((s) => s.url.endsWith("/track-b.vtt"))).toBe(true);

      // Primary WEBRip returns 404, backupUrls falls back to BluRay cleanly
      const enSub = res.subtitles.find((s) => s.language === "en")!;
      expect(enSub.url).toContain("WEBRip.en.srt");
      const fallbackVtt = await videoScraperService.getSubtitle(enSub.url, pageUrl);
      expect(fallbackVtt).toContain("Fallback BluRay");

      // Generic octet-stream and empty Content-Type on .m4s audio serve audio/mp4
      const octetRes = await app.handle(
        new Request(
          `http://localhost/proxy-chunk/segment.mp4?url=${encodeURIComponent(`http://localhost:${cdn.port}/audio-octet.m4s`)}&media=audio`,
        ),
      );
      expect(octetRes.status).toBe(200);
      expect(octetRes.headers.get("Content-Type")).toBe("audio/mp4");

      const emptyCtRes = await app.handle(
        new Request(
          `http://localhost/proxy-chunk/segment.mp4?url=${encodeURIComponent(`http://localhost:${cdn.port}/audio-empty-ct.m4s`)}&media=audio`,
        ),
      );
      expect(emptyCtRes.status).toBe(200);
      expect(emptyCtRes.headers.get("Content-Type")).toBe("audio/mp4");

      // Reversed X-TIMESTAMP-MAP preserves MPEGTS:900000; HTML 200 sub returns 502
      const revSubRes = await app.handle(
        new Request(
          `http://localhost/proxy-chunk/segment.vtt?url=${encodeURIComponent(`http://localhost:${cdn.port}/reversed-sub-seg`)}&media=sub`,
        ),
      );
      expect(revSubRes.status).toBe(200);
      expect(revSubRes.headers.get("Content-Type")).toBe("text/vtt; charset=utf-8");
      const revSubText = await revSubRes.text();
      expect(revSubText).toContain("X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000");

      const htmlSubRes = await app.handle(
        new Request(
          `http://localhost/proxy-chunk/segment.vtt?url=${encodeURIComponent(`http://localhost:${cdn.port}/html-200-sub-seg`)}&media=sub`,
        ),
      );
      expect(htmlSubRes.status).toBe(502);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevSubLangs;
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("selects default subtitle track from CONFIG.SUBTITLE_LANGUAGES or CONFIG.SUBTITLE_DEFAULT_LANGUAGE", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        }
        if (p === "/v.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:6.0,\n/seg.ts\n");
        }
        if (p === "/seg.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        if (p === "/en.vtt" || p === "/es.vtt" || p === "/vi.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n");
        }
        return new Response("ok");
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/watch/custom-sub-default`;
    const prevSubLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevDefaultLang = CONFIG.SUBTITLE_DEFAULT_LANGUAGE;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
      subtitles: [
        { url: `http://localhost:${cdn.port}/en.vtt`, label: "English", language: "en", format: "vtt" },
        { url: `http://localhost:${cdn.port}/es.vtt`, label: "Spanish", language: "es", format: "vtt" },
        { url: `http://localhost:${cdn.port}/vi.vtt`, label: "Vietnamese", language: "vi", format: "vtt" },
      ],
    })) as typeof scraperEngine.collectVideo;

    try {
      CONFIG.SUBTITLE_LANGUAGES = ["es", "en"];
      CONFIG.SUBTITLE_DEFAULT_LANGUAGE = "";
      videoScraperService.invalidateCache(pageUrl);
      const resOrdered = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      expect(resOrdered.subtitles.map((s) => s.language)).toEqual(["en", "es"]);
      expect(resOrdered.subtitles.find((s) => s.language === "es")?.default).toBe(true);
      expect(resOrdered.subtitles.find((s) => s.language === "en")?.default).toBe(false);
      expect(resOrdered.masterPlaylist).toMatch(
        /#EXT-X-MEDIA:TYPE=SUBTITLES[^\n]*NAME="Spanish",DEFAULT=YES[^\n]*LANGUAGE="es"/,
      );
      expect(resOrdered.masterPlaylist).toMatch(
        /#EXT-X-MEDIA:TYPE=SUBTITLES[^\n]*NAME="English",DEFAULT=NO[^\n]*LANGUAGE="en"/,
      );

      CONFIG.SUBTITLE_LANGUAGES = "*";
      CONFIG.SUBTITLE_DEFAULT_LANGUAGE = "es";
      videoScraperService.invalidateCache(pageUrl);
      const resWildcard = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      expect(resWildcard.subtitles.length).toBe(3);
      expect(resWildcard.subtitles.find((s) => s.language === "es")?.default).toBe(true);
      expect(resWildcard.subtitles.find((s) => s.language === "vi")?.default).toBe(false);
      expect(resWildcard.masterPlaylist).toMatch(
        /#EXT-X-MEDIA:TYPE=SUBTITLES[^\n]*NAME="Spanish",DEFAULT=YES[^\n]*LANGUAGE="es"/,
      );
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevSubLangs;
      CONFIG.SUBTITLE_DEFAULT_LANGUAGE = prevDefaultLang;
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("awaits subtitle prefetch and calibration before cold extractVideo returns so first caption.vtt request serves calibrated max-age=21600 immediately", async () => {
    const cues: Array<[number, number]> = [];
    for (let i = 0; i < 30; i++) {
      const s = 10 + i * 25;
      cues.push([s, s + 2]);
    }
    const fmtVtt = (sec: number) => {
      const totalMs = Math.max(0, Math.round(sec * 1000));
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}.${ms}`;
    };
    const fmtSrt = (sec: number) => fmtVtt(sec).replace(".", ",");

    const vdrkEnUrl = "https://cache.vdrk.site/v2/movie/765432/English.vtt";
    const wyzieViUrl = "https://sub.wyzie.io/c/load1-ready/vi.srt";
    const vdrkVtt = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmtVtt(s)} --> ${fmtVtt(e)}\nLine ${i}`).join("\n\n")}\n`;
    const shiftedSrt = cues
      .map(([s, e], i) => `${i + 1}\n${fmtSrt(s + 10)} --> ${fmtSrt(e + 10)}\nDòng ${i}`)
      .join("\n\n");

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        }
        if (p === "/v.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:60.0,\n/seg0.ts\n");
        }
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("ok");
      },
    });

    const pageUrl = `https://vidnest.fun/movie/765432`;
    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi", "en"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBTITLE_AUTO_SYNC = true;
    CONFIG.SUBTITLE_READY_WAIT_MS = 5000;
    videoScraperService.invalidateCache(pageUrl);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === vdrkEnUrl) {
        return new Response(vdrkVtt, { headers: { "Content-Type": "text/vtt" } });
      }
      if (u === wyzieViUrl) {
        await Bun.sleep(20);
        return new Response(shiftedSrt, { headers: { "Content-Type": "text/plain" } });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
    })) as typeof scraperEngine.collectVideo;
    subtitleService.probeVdrkSubtitleCache = async () => [
      { url: vdrkEnUrl, label: "English", language: "en", format: "vtt", isDefault: false },
    ];
    subtitleService.probeWyzieSubtitles = async () => [
      { url: wyzieViUrl, language: "vi", format: "srt", isDefault: false },
    ];
    subtitleService.probeSubdlSubtitles = async () => [];

    try {
      const res = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );

      const viSub = res.subtitles.find((s) => s.language === "vi")!;
      expect(viSub).toBeDefined();
      const capUrl = viSub.proxyUrl
        .replace("/proxy-sub/subs.m3u8?", "/proxy-sub/caption.vtt?")
        .replace("http://localhost:5005", "http://localhost");
      const capRes = await app.handle(new Request(capUrl));
      expect(capRes.status).toBe(200);
      expect(videoScraperService.hasSubtitleSync(wyzieViUrl, pageUrl)).toBe(true);
      expect(videoScraperService.isCalibrationPending(wyzieViUrl, pageUrl)).toBe(false);
      expect(capRes.headers.get("Cache-Control")).toBe("public, max-age=21600");
      const capText = await capRes.text();
      // Shifted +10s cues were aligned back to ~00:00:10.000 immediately on first load
      expect(capText).toContain("00:00:10.000 --> 00:00:12.000");
      expect(capText).toContain("Dòng 0");
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("unwraps disguised .html?url=...bigtits.m3u8 PNG tsDa segments via /proxy-chunk into video/mp2t", async () => {
    const ts = new Uint8Array(188 * 3);
    ts[0] = 0x47;
    ts[188] = 0x47;
    ts[376] = 0x47;
    const makePngChunk = (type: string, data: Uint8Array) => {
      const out = new Uint8Array(12 + data.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(data, 8);
      return out;
    };
    const ihdr = new Uint8Array(13);
    ihdr[3] = 1;
    ihdr[7] = 1;
    ihdr[8] = 8;
    ihdr[9] = 2;
    const disguisedPng = new Uint8Array(
      Buffer.concat([
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
        makePngChunk("IHDR", ihdr),
        makePngChunk("tsDa", ts),
        makePngChunk("IEND", new Uint8Array(0)),
      ]),
    );

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/f/seg0.html") {
          return new Response(disguisedPng as BodyInit, {
            headers: { "Content-Type": "image/png" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const targetUrl = `http://localhost:${cdn.port}/f/seg0.html?url=https%3A%2F%2Fvercetti.org%2Fbigtits.m3u8&type=/index.m3u8`;
      const res = await app.handle(
        new Request(
          `http://localhost/proxy-chunk/segment.ts?url=${encodeURIComponent(targetUrl)}&unwrap=1`,
        ),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("video/mp2t");
      const outBytes = new Uint8Array(await res.arrayBuffer());
      expect(outBytes).toEqual(ts);
    } finally {
      cdn.stop(true);
    }
  });

  it("caches fallback alias across /scrape-video calls, honors ?fresh=1, recovers when fallback dies, and guards self-fallback", async () => {
    const origExtract = videoScraperService.extractVideo.bind(videoScraperService);
    const primary = "https://primary.example.com/embed/movie/888888";
    const fallback = "https://fallback.example.com/movie/888888";
    let primaryShouldFail = true;
    let fallbackShouldFail = false;
    const calls: Array<{ url: string; forceFresh: boolean }> = [];

    videoScraperService.extractVideo = (async (
      url: string,
      _origin: string,
      _isEmbed: boolean = false,
      _signal?: AbortSignal,
      forceFresh: boolean = false,
    ) => {
      calls.push({ url, forceFresh });
      if (url === primary) {
        if (primaryShouldFail) {
          throw new Error("No playable video source found on page");
        }
        return {
          video: { url: "https://cdn.example.com/primary.m3u8", format: "m3u8", headers: {} },
          subtitles: [],
          masterPlaylist: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nhttps://cdn.example.com/p.m3u8",
          extractedAt: Date.now(),
        };
      }
      if (url === fallback) {
        if (fallbackShouldFail) {
          throw new Error("No playable video source found on page");
        }
        return {
          video: { url: "https://cdn.example.com/fallback.m3u8", format: "m3u8", headers: {} },
          subtitles: [],
          masterPlaylist: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nhttps://cdn.example.com/f.m3u8",
          extractedAt: Date.now(),
        };
      }
      throw new Error("Unexpected URL");
    }) as typeof videoScraperService.extractVideo;

    const reqUrl = `http://localhost/scrape-video?url=${encodeURIComponent(primary)}&fallback=${encodeURIComponent(fallback)}&json=1`;

    try {
      // 1. Primary fails -> falls back and records alias
      const res1 = await app.handle(new Request(reqUrl));
      expect(res1.status).toBe(200);
      expect(calls).toEqual([
        { url: primary, forceFresh: false },
        { url: fallback, forceFresh: false },
      ]);

      // 2. Subsequent call skips dead primary and resolves directly via fallback alias
      calls.length = 0;
      const res2 = await app.handle(new Request(reqUrl));
      expect(res2.status).toBe(200);
      expect(calls).toEqual([{ url: fallback, forceFresh: false }]);

      // 3. invalidateCache(fallback) clears the alias pointing to it
      videoScraperService.invalidateCache(fallback);
      calls.length = 0;
      const res3 = await app.handle(new Request(reqUrl));
      expect(res3.status).toBe(200);
      expect(calls).toEqual([
        { url: primary, forceFresh: false },
        { url: fallback, forceFresh: false },
      ]);

      // 4. invalidateCache(primary) clears the alias from primary side too
      videoScraperService.invalidateCache(primary);
      expect(videoScraperService.getFallbackAlias(primary)).toBeUndefined();

      // Re-seed alias, then test ?fresh=1 clears alias and retries primary
      await app.handle(new Request(reqUrl));
      calls.length = 0;
      primaryShouldFail = false;
      const resFresh = await app.handle(new Request(`${reqUrl}&fresh=1`));
      expect(resFresh.status).toBe(200);
      expect(calls).toEqual([{ url: primary, forceFresh: true }]);
      expect(videoScraperService.getFallbackAlias(primary)).toBeUndefined();

      // 5. Re-seed alias, then simulate fallback failing later -> clears alias and recovers via primary
      primaryShouldFail = true;
      await app.handle(new Request(reqUrl));
      primaryShouldFail = false;
      fallbackShouldFail = true;
      calls.length = 0;
      const resRecover = await app.handle(new Request(reqUrl));
      expect(resRecover.status).toBe(200);
      expect(calls).toEqual([
        { url: fallback, forceFresh: false },
        { url: primary, forceFresh: false },
      ]);
      expect(videoScraperService.getFallbackAlias(primary)).toBeUndefined();

      // 6. Self-fallback (url === fallback) fails once without double-calling extractVideo
      primaryShouldFail = true;
      calls.length = 0;
      const resSelf = await app.handle(
        new Request(
          `http://localhost/scrape-video?url=${encodeURIComponent(primary)}&fallback=${encodeURIComponent(primary)}`,
        ),
      );
      expect(resSelf.status).toBe(404);
      expect(calls).toEqual([{ url: primary, forceFresh: false }]);
    } finally {
      videoScraperService.extractVideo = origExtract;
      videoScraperService.invalidateCache(primary);
      videoScraperService.invalidateCache(fallback);
    }
  });

  it("caches and coalesces Wyzie/Subdl probes so failover reuses tokens instead of double-querying", async () => {
    const svc = new SubtitleService();
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevSubdlKey = CONFIG.SUBDL_API_KEY;
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBDL_API_KEY = "test-subdl-key";

    let wyzieSearchCalls = 0;
    let subdlSearchCalls = 0;
    const realFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://sub.wyzie.io/search?")) {
        wyzieSearchCalls++;
        const token = `tok-${wyzieSearchCalls}`;
        await Bun.sleep(15);
        return new Response(
          JSON.stringify([
            {
              url: `https://sub.wyzie.io/c/${token}/vi.srt?id=934287&lang=vi`,
              language: "vi",
              format: "srt",
              release: "WEB-DL",
            },
          ]),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.startsWith("https://api.subdl.com/api/v1/subtitles?")) {
        subdlSearchCalls++;
        const idx = subdlSearchCalls;
        await Bun.sleep(15);
        return new Response(
          JSON.stringify({
            status: true,
            subtitles: [
              {
                url: `/subtitle/${idx}.zip`,
                language: "Vietnamese",
                lang: "VI",
                release_name: "BluRay",
              },
            ],
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      const [w1, w2] = await Promise.all([
        svc.probeWyzieSubtitles({ tmdbId: "934287" }, ["vi"]),
        svc.probeWyzieSubtitles({ tmdbId: "934287" }, ["vi"]),
      ]);
      const w3 = await svc.probeWyzieSubtitles({ tmdbId: "934287" }, ["vi"]);
      expect(wyzieSearchCalls).toBe(1);
      expect(w1.length).toBe(1);
      expect(w2[0]!.url).toBe(w1[0]!.url);
      expect(w3[0]!.url).toBe(w1[0]!.url);

      const [s1, s2] = await Promise.all([
        svc.probeSubdlSubtitles({ kind: "movie", tmdbId: "934287" }, ["vi"]),
        svc.probeSubdlSubtitles({ kind: "movie", tmdbId: "934287" }, ["vi"]),
      ]);
      const s3 = await svc.probeSubdlSubtitles({ kind: "movie", tmdbId: "934287" }, ["vi"]);
      expect(subdlSearchCalls).toBe(1);
      expect(s1.length).toBe(1);
      expect(s2[0]!.url).toBe(s1[0]!.url);
      expect(s3[0]!.url).toBe(s1[0]!.url);
    } finally {
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBDL_API_KEY = prevSubdlKey;
      globalThis.fetch = realFetch;
    }
  });

  it("auto-refreshes expired HTTP 401 Wyzie links and sends clean headers to public subtitle hosts", async () => {
    const svc = new SubtitleService();
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";

    const expiredUrl =
      "https://sub.wyzie.io/translate?id=934287&tk=expired-tk&target=Vietnamese";
    const freshUrl =
      "https://sub.wyzie.io/translate?id=934287&tk=fresh-tk&target=Vietnamese";
    const vdrkUrl = "https://cache.vdrk.site/v2/movie/934287/English.vtt";

    let searchCount = 0;
    let expiredHits = 0;
    let freshHits = 0;
    const seenHeaders: Array<{ url: string; ua: string | null; referer: string | null }> = [];
    const realFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      const hdrs = new Headers(init?.headers);
      if (u === expiredUrl || u === freshUrl || u === vdrkUrl) {
        seenHeaders.push({
          url: u,
          ua: hdrs.get("user-agent"),
          referer: hdrs.get("referer"),
        });
      }
      if (u.startsWith("https://sub.wyzie.io/search?")) {
        searchCount++;
        const link = searchCount === 1 ? expiredUrl : freshUrl;
        return new Response(
          JSON.stringify([
            {
              url: link,
              language: "vi",
              format: "srt",
              release: "WEB-DL",
            },
          ]),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      if (u === expiredUrl) {
        expiredHits++;
        return new Response(
          JSON.stringify({ code: 401, message: "Invalid download link" }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u === freshUrl) {
        freshHits++;
        return new Response(
          "1\n00:00:02,000 --> 00:00:04,000\nXin chào từ link mới\n",
          { status: 200 },
        );
      }
      if (u === vdrkUrl) {
        return new Response("WEBVTT\n\n00:00:02.000 --> 00:00:04.000\nHello VDRK\n");
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      const candidates = await svc.probeWyzieSubtitles({ tmdbId: "934287" }, ["vi"]);
      expect(candidates[0]!.url).toBe(expiredUrl);

      const stbUa =
        "Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG200 stbapp ver: 2 rev: 250 Safari/533.3";
      const pageRef = "https://vidnest.pro/movie/934287";

      // First fetch gets 401 on expiredUrl -> auto-refreshes Wyzie search -> serves fresh VTT
      const vtt1 = await svc.getSubtitle(expiredUrl, pageRef, stbUa);
      expect(vtt1).toContain("Xin chào từ link mới");
      expect(searchCount).toBe(2);
      expect(expiredHits).toBe(1);
      expect(freshHits).toBe(1);

      // Cached under old URL too, so repeated request hits memory immediately
      const vtt2 = await svc.getSubtitle(expiredUrl, pageRef, stbUa);
      expect(vtt2).toBe(vtt1);
      expect(searchCount).toBe(2);
      expect(freshHits).toBe(1);

      // Public vdrk fetch must also replace QtEmbedded UA with DEFAULT_USER_AGENT and strip embed referer
      const vdrkOut = await svc.getSubtitle(vdrkUrl, pageRef, stbUa);
      expect(vdrkOut).toContain("Hello VDRK");

      for (const h of seenHeaders) {
        expect(h.ua).toBe(DEFAULT_USER_AGENT);
        expect(h.referer).toBeNull();
      }
    } finally {
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      globalThis.fetch = realFetch;
    }
  });

  it("re-extracts and probes subtitles cleanly when altServer recovery switches streams", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/primary/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/primary/dead.m3u8\n");
        }
        if (p === "/primary/dead.m3u8") {
          return new Response("Not Found", { status: 404 });
        }
        if (p === "/alfa/master.m3u8") {
          return new Response(
            [
              "#EXTM3U",
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="French",LANGUAGE="fr",URI="/alfa/dead-fr.m3u8"',
              '#EXT-X-STREAM-INF:BANDWIDTH=3000000,SUBTITLES="subs"',
              "/alfa/video.m3u8",
            ].join("\n"),
          );
        }
        if (p === "/alfa/dead-fr.m3u8") {
          return new Response("Gone", { status: 404 });
        }
        if (p === "/alfa/video.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:10.0,\n/alfa/seg0.ts\n");
        }
        if (p === "/alfa/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        if (p === "/alfa/native-en.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nAlfa English\n");
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/movie/555123`;
    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi", "en", "fr"];
    videoScraperService.invalidateCache(pageUrl);

    const vdrkViUrl = "https://cache.vdrk.site/v2/movie/555123/Vietnamese.vtt";
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === vdrkViUrl) {
        return Promise.resolve(
          new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nTiếng Việt vdrk\n"),
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [
      { url: vdrkViUrl, label: "Vietnamese", language: "vi", format: "vtt", isDefault: false },
    ];
    subtitleService.probeWyzieSubtitles = async () => [];
    subtitleService.probeSubdlSubtitles = async () => [];

    scraperEngine.collectVideo = (async (
      _url: string,
      _timeout: number,
      _isEmbed: boolean,
      _signal?: AbortSignal,
      srv?: string,
    ) => {
      if (!srv) {
        return {
          url: `http://localhost:${cdn.port}/primary/master.m3u8`,
          method: "GET",
          headers: { referer: pageUrl },
          resource_type: "xhr",
          post_data: null,
          hasServerMenu: true,
          body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/primary/dead.m3u8\n",
        };
      }
      if (srv === "alfa") {
        return {
          url: `http://localhost:${cdn.port}/alfa/master.m3u8`,
          method: "GET",
          headers: { referer: pageUrl },
          resource_type: "xhr",
          post_data: null,
          hasServerMenu: true,
          body: [
            "#EXTM3U",
            '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="French",LANGUAGE="fr",URI="/alfa/dead-fr.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=3000000,SUBTITLES="subs"',
            "/alfa/video.m3u8",
          ].join("\n"),
          subtitles: [
            {
              url: `http://localhost:${cdn.port}/alfa/native-en.vtt`,
              label: "English",
              language: "en",
              format: "vtt",
            },
          ],
        };
      }
      return null;
    }) as typeof scraperEngine.collectVideo;

    try {
      const res = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      expect(res.video.url).toContain("/alfa/master.m3u8");
      // Dead fr rendition on alfa was probed and dropped; fresh alfa native en + preserved vdrk vi are present
      expect(res.masterPlaylist).not.toContain("dead-fr.m3u8");
      expect(res.subtitles.some((s) => s.language === "en" && s.url.includes("/alfa/native-en.vtt"))).toBe(true);
      expect(res.subtitles.some((s) => s.language === "vi" && s.url === vdrkViUrl)).toBe(true);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("does not evict prefix-sharing VOD or fallback alias entries when invalidateCache targets a shorter URL", async () => {
    const shorterUrl = "https://example.com/watch/prefix-93";
    const longerUrl = "https://example.com/watch/prefix-934287";
    const backupUrl = "https://backup.example.com/watch/prefix-934287";

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        }
        if (p === "/v.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:6.0,\n/seg0.ts\n");
        }
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("ok");
      },
    });

    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: longerUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
    })) as typeof scraperEngine.collectVideo;

    try {
      const first = await videoScraperService.extractVideo(
        longerUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      expect(first.fromCache).toBe(false);
      videoScraperService.setFallbackAlias(longerUrl, backupUrl);

      // Invalidating prefix-sharing /watch/prefix-93 must NOT wipe /watch/prefix-934287
      videoScraperService.invalidateCache(shorterUrl);
      expect(videoScraperService.getFallbackAlias(longerUrl)).toBe(backupUrl);

      const second = await videoScraperService.extractVideo(
        longerUrl,
        "http://localhost:5005",
      );
      expect(second.fromCache).toBe(true);

      // Exact invalidation clears both cached VOD and fallback alias
      videoScraperService.invalidateCache(longerUrl);
      expect(videoScraperService.getFallbackAlias(longerUrl)).toBeUndefined();
    } finally {
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(shorterUrl);
      videoScraperService.invalidateCache(longerUrl);
      cdn.stop(true);
    }
  });

  it("sets a short provisional fallback alias during scrape and only promotes to full TTL on success", async () => {
    const primary = "https://primary.example.com/embed/movie/777999";
    const fallback = "https://fallback.example.com/movie/777999";
    const origExtract = videoScraperService.extractVideo.bind(videoScraperService);
    const origSetAlias = videoScraperService.setFallbackAlias.bind(videoScraperService);

    const calls: Array<{ url: string }> = [];
    const setCalls: Array<{ ttlMs: number; provisional: boolean }> = [];
    videoScraperService.setFallbackAlias = ((p, f, e, s, ttlMs, provisional = false) => {
      setCalls.push({ ttlMs: ttlMs ?? CONFIG.VOD_CACHE_TTL_MS, provisional });
      return origSetAlias(p, f, e, s, ttlMs, provisional);
    }) as typeof videoScraperService.setFallbackAlias;

    let abortFallback = true;
    videoScraperService.extractVideo = (async (url: string) => {
      calls.push({ url });
      if (url === primary) {
        throw new Error("No playable video source found on page");
      }
      if (abortFallback) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      return {
        video: { url: "https://cdn.example.com/fb.m3u8", format: "m3u8", headers: {} },
        subtitles: [],
        masterPlaylist: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nhttps://cdn.example.com/f.m3u8",
        extractedAt: Date.now(),
      };
    }) as typeof videoScraperService.extractVideo;

    const reqUrl = `http://localhost/scrape-video?url=${encodeURIComponent(primary)}&fallback=${encodeURIComponent(fallback)}&json=1`;

    try {
      // 1. Caller 1 disconnects (AbortError) during fallback -> provisional alias set (not promoted)
      const abortRes = await app.handle(new Request(reqUrl));
      expect(abortRes.status).toBe(499);
      expect(setCalls).toEqual([
        { ttlMs: CONFIG.VOD_CACHE_TTL_MS, provisional: true },
      ]);

      // 2. Caller 2 retries immediately via active provisional alias -> skips primary & promotes alias
      setCalls.length = 0;
      calls.length = 0;
      abortFallback = false;
      const retryRes = await app.handle(new Request(reqUrl));
      expect(retryRes.status).toBe(200);
      expect(calls).toEqual([{ url: fallback }]);
      expect(setCalls).toEqual([
        { ttlMs: CONFIG.VOD_CACHE_TTL_MS, provisional: false },
      ]);

      // 3. Fresh failover where Caller 1 succeeds directly -> sets provisional first, then promotes
      videoScraperService.clearFallbackAlias(primary);
      setCalls.length = 0;
      const okRes = await app.handle(new Request(reqUrl));
      expect(okRes.status).toBe(200);
      expect(setCalls).toEqual([
        { ttlMs: CONFIG.VOD_CACHE_TTL_MS, provisional: true },
        { ttlMs: CONFIG.VOD_CACHE_TTL_MS, provisional: false },
      ]);
    } finally {
      videoScraperService.extractVideo = origExtract;
      videoScraperService.setFallbackAlias = origSetAlias;
      videoScraperService.invalidateCache(primary);
      videoScraperService.invalidateCache(fallback);
    }
  });

  it("does not poison wyzieMissCache on transient HTTP 429/500 responses", async () => {
    const svc = new SubtitleService();
    const prevKey = CONFIG.WYZIE_API_KEY;
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";

    let searchCalls = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://sub.wyzie.io/search?")) {
        searchCalls++;
        if (searchCalls === 1) {
          return new Response("rate limited", { status: 429 });
        }
        return new Response(
          JSON.stringify([
            {
              url: "https://sub.wyzie.io/c/retry-ok/vi.srt?id=934287&lang=vi",
              language: "vi",
              format: "srt",
              release: "WEB-DL",
            },
          ]),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      const first = await svc.probeWyzieSubtitles({ tmdbId: "934287" }, ["vi"]);
      expect(first).toEqual([]);

      // Second probe retries instead of hitting a poisoned miss cache
      const second = await svc.probeWyzieSubtitles({ tmdbId: "934287" }, ["vi"]);
      expect(searchCalls).toBe(2);
      expect(second.length).toBe(1);
      expect(second[0]!.url).toContain("/retry-ok/");
    } finally {
      CONFIG.WYZIE_API_KEY = prevKey;
      globalThis.fetch = realFetch;
    }
  });

  it("clears stale sync cache and short-circuits doomed Wyzie backup URLs when refreshing 401 links", async () => {
    const svc = new SubtitleService();
    const prevKey = CONFIG.WYZIE_API_KEY;
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";

    const fmt = (sec: number) => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s},${ms}`;
    };
    const cues = Array.from({ length: 30 }, (_, i) => [10 + i * 25 + (i % 3) * 2, 12 + i * 25 + (i % 3) * 2] as const);
    const refVtt = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s).replace(",", ".")} --> ${fmt(e).replace(",", ".")}\nRef ${i}`).join("\n\n")}\n`;
    const shiftedSrt = cues.map(([s, e], i) => `${i + 1}\n${fmt(s + 10)} --> ${fmt(e + 10)}\nOld ${i}`).join("\n\n");
    const freshAlignedSrt = `1\n00:00:10,000 --> 00:00:12,000\nFresh already synced\n`;

    const refUrl = "https://cdn.example.com/native-ref.vtt";
    const expiredPrimary = "https://sub.wyzie.io/c/old-primary/vi.srt?id=934287&lang=vi";
    const expiredBackup = "https://sub.wyzie.io/c/old-backup/vi.srt?id=934287&lang=vi";
    const freshUrl = "https://sub.wyzie.io/c/new-fresh/vi.srt?id=934287&lang=vi";
    const scope = "https://vidnest.pro/movie/934287";

    let primaryExpired = false;
    let backupCalls = 0;
    let searchCalls = 0;
    const realFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === refUrl) {
        return new Response(refVtt);
      }
      if (u === expiredPrimary) {
        if (!primaryExpired) return new Response(shiftedSrt);
        return new Response(JSON.stringify({ code: 401, message: "Invalid download link" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u === expiredBackup) {
        backupCalls++;
        return new Response(JSON.stringify({ code: 401, message: "Invalid download link" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.startsWith("https://sub.wyzie.io/search?")) {
        searchCalls++;
        return new Response(
          JSON.stringify([
            {
              url: searchCalls === 1 ? expiredPrimary : freshUrl,
              language: "vi",
              format: "srt",
              release: "WEB-DL",
            },
            ...(searchCalls === 1
              ? [
                  {
                    url: expiredBackup,
                    language: "vi",
                    format: "srt",
                    release: "BluRay",
                  },
                ]
              : []),
          ]),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      if (u === freshUrl) {
        return new Response(freshAlignedSrt);
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      const candidates = await svc.probeWyzieSubtitles({ tmdbId: "934287" }, ["vi"]);
      // 1. Seed sync transform (-10s) and syncedVttCache on expiredPrimary
      await svc.calibrateWyzieSubtitles([...candidates, { url: refUrl, language: "en", format: "vtt" }], scope, {
        audioSyncMode: "off",
      });
      const calibratedOld = await svc.getSubtitle(expiredPrimary, scope);
      expect(calibratedOld).toContain("00:00:10.000 --> 00:00:12.000\nOld 0");
      expect(svc.hasSubtitleSync(expiredPrimary, scope)).toBe(true);

      // 2. Evict raw subCache entry (simulating cache miss after Wyzie token expiry)
      primaryExpired = true;
      (svc as unknown as { subCache: { delete: (k: string) => void } }).subCache.delete(expiredPrimary);

      const refreshedOut = await svc.getSubtitle(expiredPrimary, scope);
      // Backup URL from same expired Wyzie batch was short-circuited (0 RTTs wasted)
      expect(backupCalls).toBe(0);
      // Sync state for expiredPrimary was cleared, so fresh aligned cues stay at 00:00:10.000 (not shifted by -10s to 00:00:00.000)
      expect(refreshedOut).toContain("00:00:10.000 --> 00:00:12.000\nFresh already synced");
      expect(svc.hasSubtitleSync(expiredPrimary, scope)).toBe(false);
    } finally {
      CONFIG.WYZIE_API_KEY = prevKey;
      globalThis.fetch = realFetch;
    }
  });

  it("backfills missing external subtitles during altServer recovery when the primary server had native coverage", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/primary/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/primary/dead.m3u8\n");
        }
        if (p === "/primary/dead.m3u8") {
          return new Response("Not Found", { status: 404 });
        }
        if (p === "/primary/native-en.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nPrimary EN\n");
        }
        if (p === "/alfa/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000\n/alfa/video.m3u8\n");
        }
        if (p === "/alfa/video.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:10.0,\n/alfa/seg0.ts\n");
        }
        if (p === "/alfa/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/movie/555456`;
    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi", "en"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    videoScraperService.invalidateCache(pageUrl);

    const vdrkViUrl = "https://cache.vdrk.site/v2/movie/555456/Vietnamese.vtt";
    const wyzieEnUrl = "https://sub.wyzie.io/c/backfill-en/en.srt?id=555456&lang=en";
    const wyzieMissingCalls: string[][] = [];

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === vdrkViUrl) {
        return Promise.resolve(new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nVDRK VI\n"));
      }
      if (u === wyzieEnUrl) {
        return Promise.resolve(new Response("1\n00:00:01,000 --> 00:00:03,000\nWyzie EN\n"));
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [
      { url: vdrkViUrl, label: "Vietnamese", language: "vi", format: "vtt", isDefault: false },
    ];
    subtitleService.probeWyzieSubtitles = async (_id, missing) => {
      wyzieMissingCalls.push([...missing]);
      if (missing.includes("en")) {
        return [{ url: wyzieEnUrl, language: "en", format: "srt", isDefault: false }];
      }
      return [];
    };
    subtitleService.probeSubdlSubtitles = async () => [];

    scraperEngine.collectVideo = (async (
      _url: string,
      _timeout: number,
      _isEmbed: boolean,
      _signal?: AbortSignal,
      srv?: string,
    ) => {
      if (!srv) {
        return {
          url: `http://localhost:${cdn.port}/primary/master.m3u8`,
          method: "GET",
          headers: { referer: pageUrl },
          resource_type: "xhr",
          post_data: null,
          hasServerMenu: true,
          body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/primary/dead.m3u8\n",
          subtitles: [
            {
              url: `http://localhost:${cdn.port}/primary/native-en.vtt`,
              label: "English",
              language: "en",
              format: "vtt",
            },
          ],
        };
      }
      if (srv === "alfa") {
        // alfa has NO subtitles natively, so "en" (previously covered by primary) must be backfilled
        return {
          url: `http://localhost:${cdn.port}/alfa/master.m3u8`,
          method: "GET",
          headers: { referer: pageUrl },
          resource_type: "xhr",
          post_data: null,
          hasServerMenu: true,
          body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000\n/alfa/video.m3u8\n",
        };
      }
      return null;
    }) as typeof scraperEngine.collectVideo;

    try {
      const res = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      expect(res.video.url).toContain("/alfa/master.m3u8");
      // Initial discoverSubtitles skipped Wyzie (vdrk had vi + primary had native en),
      // then altServer recovery detected missing "en" and backfilled it from Wyzie.
      expect(wyzieMissingCalls).toEqual([["en"]]);
      expect(res.subtitles.some((s) => s.language === "vi" && s.url === vdrkViUrl)).toBe(true);
      expect(res.subtitles.some((s) => s.language === "en" && s.url === wyzieEnUrl)).toBe(true);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("drops dead/HTML native captured subtitles and backfills working external tracks identically for direct and fallback scrapes", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        }
        if (p === "/v.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.ts\n");
        }
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        if (p === "/dead-native-vi.vtt") {
          return new Response("Not Found", { status: 404 });
        }
        if (p === "/html-native-en.vtt") {
          return new Response("<!DOCTYPE html><html><body>Access Denied</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const directUrl = "https://direct.example.com/movie/711001";
    const deadPrimary = "https://dead-primary.example.com/movie/711002";
    const fallbackUrl = "https://fallback.example.com/movie/711002";

    const wyzieUrlFor = (id: string, lang: string) =>
      `https://sub.wyzie.io/c/backfill-${id}/${lang}.srt?id=${id}&lang=${lang}`;

    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi", "en"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBTITLE_AUTO_SYNC = false;
    CONFIG.SUBTITLE_READY_WAIT_MS = 5000;
    videoScraperService.invalidateCache(directUrl);
    videoScraperService.invalidateCache(deadPrimary);
    videoScraperService.invalidateCache(fallbackUrl);

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://sub.wyzie.io/c/backfill-")) {
        return Promise.resolve(
          new Response("1\n00:00:01,000 --> 00:00:03,000\nWorking Backfill Sub\n"),
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [];
    subtitleService.probeWyzieSubtitles = async (id, missing) =>
      missing.map((lang) => ({
        url: wyzieUrlFor(id.tmdbId, lang),
        language: lang,
        format: "srt" as const,
        isDefault: false,
      }));
    subtitleService.probeSubdlSubtitles = async () => [];

    scraperEngine.collectVideo = (async (targetUrl: string) => {
      if (targetUrl === deadPrimary) return null;
      return {
        url: `http://localhost:${cdn.port}/master.m3u8`,
        method: "GET",
        headers: { referer: targetUrl },
        resource_type: "xhr",
        post_data: null,
        body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
        subtitles: [
          {
            url: `http://localhost:${cdn.port}/dead-native-vi.vtt`,
            label: "Vietnamese",
            language: "vi",
            format: "vtt",
          },
          {
            url: `http://localhost:${cdn.port}/html-native-en.vtt`,
            label: "English",
            language: "en",
            format: "vtt",
          },
        ],
      };
    }) as typeof scraperEngine.collectVideo;

    try {
      // 1. Direct URL drops both dead native subs and preloads working Wyzie vi+en before returning
      const resDirect = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(directUrl)}`),
      );
      expect(resDirect.status).toBe(200);
      const directMaster = await resDirect.text();
      expect(directMaster).not.toContain("dead-native-vi");
      expect(directMaster).not.toContain("html-native-en");
      expect(directMaster).toContain("backfill-711001");
      expect(subtitleService.isSubtitleCached(wyzieUrlFor("711001", "vi"))).toBe(true);
      expect(subtitleService.isSubtitleCached(wyzieUrlFor("711001", "en"))).toBe(true);

      // 2. Fallback URL follows the exact same behavior before /scrape-video returns
      const resFallback = await app.handle(
        new Request(
          `http://localhost/scrape-video?url=${encodeURIComponent(deadPrimary)}&fallback=${encodeURIComponent(fallbackUrl)}`,
        ),
      );
      expect(resFallback.status).toBe(200);
      const fallbackMaster = await resFallback.text();
      expect(fallbackMaster).not.toContain("dead-native-vi");
      expect(fallbackMaster).not.toContain("html-native-en");
      expect(fallbackMaster).toContain("backfill-711002");
      expect(subtitleService.isSubtitleCached(wyzieUrlFor("711002", "vi"))).toBe(true);
      expect(subtitleService.isSubtitleCached(wyzieUrlFor("711002", "en"))).toBe(true);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(directUrl);
      videoScraperService.invalidateCache(deadPrimary);
      videoScraperService.invalidateCache(fallbackUrl);
      scraperService.invalidateCache(directUrl);
      scraperService.invalidateCache(fallbackUrl);
      cdn.stop(true);
    }
  });

  it("drops failing Wyzie downloads to trigger Subdl L3 backfill and excludes dead Subdl archives", async () => {
    const validSrtBytes = Buffer.from("1\n00:00:02,000 --> 00:00:04,000\nSubdl L3 Working\n", "utf8");
    const validComp = zlib.deflateRawSync(validSrtBytes);
    const name = Buffer.from("sub.srt", "utf8");
    const validHdr = Buffer.alloc(30);
    validHdr.writeUInt32LE(0x04034b50, 0);
    validHdr.writeUInt16LE(20, 4);
    validHdr.writeUInt16LE(8, 8);
    validHdr.writeUInt32LE(validComp.length, 18);
    validHdr.writeUInt32LE(validSrtBytes.length, 22);
    validHdr.writeUInt16LE(name.length, 26);
    const validZipBytes = Buffer.concat([validHdr, name, validComp]);

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        }
        if (p === "/v.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.ts\n");
        }
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageA = "https://fallback-a.example.com/movie/722001";
    const pageB = "https://fallback-b.example.com/movie/722002";
    const wyzieBad500 = "https://sub.wyzie.io/c/wyzie-500/vi.srt?id=722001&lang=vi";
    const wyzieDead404 = "https://sub.wyzie.io/c/wyzie-404/vi.srt?id=722002&lang=vi";
    const subdlOkUrl = "https://dl.subdl.com/subtitle/working-722001.zip";
    const subdlDeadUrl = "https://dl.subdl.com/subtitle/dead-722002.zip";

    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevSubdlKey = CONFIG.SUBDL_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBDL_API_KEY = "test-subdl-key";
    CONFIG.SUBTITLE_AUTO_SYNC = false;
    CONFIG.SUBTITLE_READY_WAIT_MS = 5000;
    videoScraperService.invalidateCache(pageA);
    videoScraperService.invalidateCache(pageB);

    const subdlCalls: string[] = [];

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === wyzieBad500) {
        return Promise.resolve(new Response("Upstream error", { status: 500 }));
      }
      if (u === wyzieDead404) {
        return Promise.resolve(new Response("Not found", { status: 404 }));
      }
      if (u === subdlOkUrl) {
        return Promise.resolve(new Response(validZipBytes, { headers: { "Content-Type": "application/zip" } }));
      }
      if (u === subdlDeadUrl) {
        return Promise.resolve(new Response("Not found", { status: 404 }));
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [];
    subtitleService.probeWyzieSubtitles = async (id, missing) => {
      if (!missing.includes("vi")) return [];
      const u = id.tmdbId === "722001" ? wyzieBad500 : wyzieDead404;
      return [{ url: u, language: "vi", format: "srt", isDefault: false }];
    };
    subtitleService.probeSubdlSubtitles = async (id, missing) => {
      subdlCalls.push(`${id.tmdbId}:${missing.join(",")}`);
      if (!missing.includes("vi")) return [];
      const u = id.tmdbId === "722001" ? subdlOkUrl : subdlDeadUrl;
      return [{ url: u, language: "vi", format: "srt", isDefault: false }];
    };

    scraperEngine.collectVideo = (async (targetUrl: string) => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: targetUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
    })) as typeof scraperEngine.collectVideo;

    try {
      // A: Wyzie HTTP 500 dropped -> Subdl L3 queried, downloaded, and cached before returning
      const resA = await videoScraperService.extractVideo(pageA, "http://localhost:5005", false, undefined, true);
      expect(subdlCalls).toContain("722001:vi");
      expect(resA.masterPlaylist).not.toContain("wyzie-500");
      expect(resA.masterPlaylist).toContain("working-722001");
      expect(subtitleService.isSubtitleCached(subdlOkUrl)).toBe(true);

      // B: Both Wyzie 404 and Subdl 404 dropped -> broken tracks excluded from master playlist
      const resB = await videoScraperService.extractVideo(pageB, "http://localhost:5005", false, undefined, true);
      expect(subdlCalls).toContain("722002:vi");
      expect(resB.masterPlaylist).not.toContain("wyzie-404");
      expect(resB.masterPlaylist).not.toContain("dead-722002");
      expect(resB.subtitles.length).toBe(0);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBDL_API_KEY = prevSubdlKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageA);
      videoScraperService.invalidateCache(pageB);
      scraperService.invalidateCache(pageA);
      scraperService.invalidateCache(pageB);
      cdn.stop(true);
    }
  });

  it("propagates TMDB identity from primary URL to a non-TMDB fallback mirror URL so external subtitles load and calibrate", async () => {
    const cues = Array.from({ length: 30 }, (_, i) => [15 + i * 25 + (i % 3) * 2, 17 + i * 25 + (i % 3) * 2] as const);
    const fmt = (sec: number, sep: "." | ",") => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}${sep}${ms}`;
    };
    const vdrkEnVtt = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s, ".")} --> ${fmt(e, ".")}\nRef ${i}`).join("\n\n")}\n`;
    const wyzieViSrt = cues.map(([s, e], i) => `${i + 1}\n${fmt(s + 10, ",")} --> ${fmt(e + 10, ",")}\nPhu de ${i}`).join("\n\n");

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        if (p === "/v.m3u8") return new Response("#EXTM3U\n#EXTINF:60.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const primaryWithTmdb = "https://cinezo.example/embed/movie/733001";
    const nonTmdbMirror = `http://localhost:${cdn.port}/mirror/opaque-slug-abc`;
    const vdrkEnUrl = "https://cache.vdrk.site/v2/movie/733001/English.vtt";
    const wyzieViUrl = "https://sub.wyzie.io/c/mirror-sync/vi.srt?id=733001&lang=vi";

    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi", "en"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBTITLE_AUTO_SYNC = true;
    CONFIG.SUBTITLE_READY_WAIT_MS = 5000;
    videoScraperService.invalidateCache(primaryWithTmdb);
    videoScraperService.invalidateCache(nonTmdbMirror);

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === vdrkEnUrl) return Promise.resolve(new Response(vdrkEnVtt));
      if (u.startsWith("https://cache.vdrk.site/v2/movie/733001/")) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      if (u.startsWith("https://sub.wyzie.io/search?")) {
        return Promise.resolve(
          new Response(
            JSON.stringify([{ url: wyzieViUrl, language: "vi", format: "srt", release: "WEB-DL" }]),
            { headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (u === wyzieViUrl) return Promise.resolve(new Response(wyzieViSrt));
      return realFetch(input, init);
    }) as typeof fetch;

    scraperEngine.collectVideo = (async (targetUrl: string) => {
      if (targetUrl === primaryWithTmdb) return null;
      return {
        url: `http://localhost:${cdn.port}/master.m3u8`,
        method: "GET",
        headers: { referer: nonTmdbMirror },
        resource_type: "xhr",
        post_data: null,
        body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
      };
    }) as typeof scraperEngine.collectVideo;

    try {
      const res = await app.handle(
        new Request(
          `http://localhost/scrape-video?url=${encodeURIComponent(primaryWithTmdb)}&fallback=${encodeURIComponent(nonTmdbMirror)}`,
        ),
      );
      expect(res.status).toBe(200);
      const master = await res.text();
      expect(master).toContain("English%2Evtt");
      expect(master).toContain("mirror-sync");
      expect(subtitleService.isSubtitleCached(vdrkEnUrl)).toBe(true);
      expect(subtitleService.isSubtitleCached(wyzieViUrl)).toBe(true);
      // Calibrated synchronously before returning even though mirror URL lacked TMDB id
      expect(videoScraperService.hasSubtitleSync(wyzieViUrl, nonTmdbMirror)).toBe(true);
      const synced = await subtitleService.getSubtitle(wyzieViUrl, nonTmdbMirror);
      expect(synced).toContain("00:00:15.000 --> 00:00:17.000");
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(primaryWithTmdb);
      videoScraperService.invalidateCache(nonTmdbMirror);
      scraperService.invalidateCache(nonTmdbMirror);
      cdn.stop(true);
    }
  });

  it("re-warms evicted/expired subtitles on cached direct and fallback-alias /scrape-video hits", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        if (p === "/v.m3u8") return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const primaryFail = "https://primary-rewarm.example.com/movie/744001";
    const fallbackOk = "https://fallback-rewarm.example.com/movie/744001";
    const directOk = "https://direct-rewarm.example.com/movie/744002";
    const fbExpiredUrl = "https://sub.wyzie.io/c/fb-old/vi.srt?id=744001&lang=vi";
    const fbFreshUrl = "https://sub.wyzie.io/c/fb-new/vi.srt?id=744001&lang=vi";
    const dirExpiredUrl = "https://sub.wyzie.io/c/dir-old/vi.srt?id=744002&lang=vi";
    const dirFreshUrl = "https://sub.wyzie.io/c/dir-new/vi.srt?id=744002&lang=vi";

    let expiredPhase = false;
    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBTITLE_AUTO_SYNC = false;
    CONFIG.SUBTITLE_READY_WAIT_MS = 5000;
    videoScraperService.invalidateCache(primaryFail);
    videoScraperService.invalidateCache(fallbackOk);
    videoScraperService.invalidateCache(directOk);

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://cache.vdrk.site/")) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      if (u.startsWith("https://sub.wyzie.io/search?")) {
        const id = new URL(u).searchParams.get("id");
        const link =
          id === "744001"
            ? expiredPhase
              ? fbFreshUrl
              : fbExpiredUrl
            : expiredPhase
              ? dirFreshUrl
              : dirExpiredUrl;
        return Promise.resolve(
          new Response(
            JSON.stringify([{ url: link, language: "vi", format: "srt", release: "WEB-DL" }]),
            { headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (u === fbExpiredUrl || u === dirExpiredUrl) {
        if (expiredPhase) {
          return Promise.resolve(new Response(JSON.stringify({ code: 401 }), { status: 401 }));
        }
        return Promise.resolve(new Response("1\n00:00:01,000 --> 00:00:02,000\nInitial\n"));
      }
      if (u === fbFreshUrl || u === dirFreshUrl) {
        return Promise.resolve(new Response("1\n00:00:01,000 --> 00:00:02,000\nRefreshed\n"));
      }
      return realFetch(input, init);
    }) as typeof fetch;

    scraperEngine.collectVideo = (async (targetUrl: string) => {
      if (targetUrl === primaryFail) return null;
      return {
        url: `http://localhost:${cdn.port}/master.m3u8`,
        method: "GET",
        headers: { referer: targetUrl },
        resource_type: "xhr",
        post_data: null,
        body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
      };
    }) as typeof scraperEngine.collectVideo;

    try {
      const fbReq = `http://localhost/scrape-video?url=${encodeURIComponent(primaryFail)}&fallback=${encodeURIComponent(fallbackOk)}`;
      const dirReq = `http://localhost/scrape-video?url=${encodeURIComponent(directOk)}`;
      expect((await app.handle(new Request(fbReq))).status).toBe(200);
      expect((await app.handle(new Request(dirReq))).status).toBe(200);

      // Evict subtitle RAM cache and expire both Wyzie tokens
      expiredPhase = true;
      const internalSubCache = (subtitleService as unknown as { subCache: { delete: (k: string) => void } }).subCache;
      internalSubCache.delete(fbExpiredUrl);
      internalSubCache.delete(dirExpiredUrl);
      expect(subtitleService.isSubtitleCached(fbExpiredUrl)).toBe(false);
      expect(subtitleService.isSubtitleCached(dirExpiredUrl)).toBe(false);

      // Cached /scrape-video calls re-warm & refresh both subtitles before returning
      expect((await app.handle(new Request(fbReq))).status).toBe(200);
      expect((await app.handle(new Request(dirReq))).status).toBe(200);
      expect(subtitleService.isSubtitleCached(fbExpiredUrl)).toBe(true);
      expect(subtitleService.isSubtitleCached(dirExpiredUrl)).toBe(true);
      expect(await subtitleService.getSubtitle(fbExpiredUrl, fallbackOk)).toContain("Refreshed");
      expect(await subtitleService.getSubtitle(dirExpiredUrl, directOk)).toContain("Refreshed");
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(primaryFail);
      videoScraperService.invalidateCache(fallbackOk);
      videoScraperService.invalidateCache(directOk);
      scraperService.invalidateCache(fallbackOk);
      scraperService.invalidateCache(directOk);
      cdn.stop(true);
    }
  });

  it("coalesces concurrent probeVdrkSubtitleCache calls for the same TMDB id", async () => {
    const svc = new SubtitleService();
    let vdrkFetches = 0;
    const realFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://cache.vdrk.site/v2/movie/654321/")) {
        vdrkFetches++;
        await Bun.sleep(20);
        return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nLine 1\n");
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      const [c1, c2] = await Promise.all([
        svc.probeVdrkSubtitleCache("https://vidnest.fun/movie/654321", undefined, ["vi", "en"]),
        svc.probeVdrkSubtitleCache("https://vidnest.fun/movie/654321", undefined, ["vi", "en"]),
      ]);
      expect(vdrkFetches).toBe(2); // 1 fetch per language (vi + en), NOT 4
      expect(c1.map((c) => c.language)).toEqual(["vi", "en"]);
      expect(c2).toEqual(c1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("prunes dead tracks permanently from cached VOD subCandidates on cache-hit re-warm", async () => {
    let subAlive = true;
    let fetchesAfterDead = 0;
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        if (p === "/v.m3u8") return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        if (p === "/sub-evict.vtt") {
          if (!subAlive) {
            fetchesAfterDead++;
            return new Response("Not Found", { status: 404 });
          }
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nInitially live\n");
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = `http://localhost:${cdn.port}/watch/prune-dead-on-hit`;
    const subUrl = `http://localhost:${cdn.port}/sub-evict.vtt`;
    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);

    CONFIG.SUBTITLE_LANGUAGES = ["vi"];
    CONFIG.SUBTITLE_READY_WAIT_MS = 5000;
    videoScraperService.invalidateCache(pageUrl);

    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
      subtitles: [{ url: subUrl, label: "Vietnamese", language: "vi", format: "vtt" }],
    })) as typeof scraperEngine.collectVideo;

    try {
      const res1 = await app.handle(new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}`));
      expect(res1.status).toBe(200);
      expect(await res1.text()).toContain("sub-evict");

      // Evict subCache and make URL return 404
      subAlive = false;
      (subtitleService as unknown as { subCache: { delete: (k: string) => void } }).subCache.delete(subUrl);

      // Call 2 detects 404, prunes sub from cached payload + master playlist
      const res2 = await app.handle(new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}`));
      expect(res2.status).toBe(200);
      expect(await res2.text()).not.toContain("sub-evict");
      expect(fetchesAfterDead).toBe(1);

      // Call 3 issues 0 extra HTTP requests to the pruned dead track
      const res3 = await app.handle(new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}`));
      expect(res3.status).toBe(200);
      expect(await res3.text()).not.toContain("sub-evict");
      expect(fetchesAfterDead).toBe(1);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("does not abort in-flight subtitle downloads when verifyAndLoadDirectSubtitles waitTimeoutMs expires", async () => {
    const svc = new SubtitleService();
    let fetchCount = 0;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/slow.srt") {
          fetchCount++;
          await Bun.sleep(100);
          return new Response("1\n00:00:01,000 --> 00:00:03,000\nCompleted after cap\n");
        }
        return new Response("not found", { status: 404 });
      },
    });

    const slowUrl = `http://localhost:${srv.port}/slow.srt`;
    try {
      const t0 = performance.now();
      const { kept, dropped } = await svc.verifyAndLoadDirectSubtitles(
        [{ url: slowUrl, language: "vi", format: "srt" }],
        undefined,
        undefined,
        { waitTimeoutMs: 35 },
      );
      const elapsed = performance.now() - t0;
      expect(elapsed).toBeLessThan(85);
      expect(dropped.length).toBe(0);
      expect(kept.length).toBe(1);

      // Background download continued un-aborted and finished into subCache (total fetches stays 1)
      const vtt = await svc.getSubtitle(slowUrl);
      expect(vtt).toContain("Completed after cap");
      expect(fetchCount).toBe(1);
    } finally {
      srv.stop(true);
    }
  });

  it("prevents slow playlist harvesting from starving subtitle calibration budget", async () => {
    const cues = Array.from({ length: 30 }, (_, i) => [10 + i * 25 + (i % 3) * 2, 12 + i * 25 + (i % 3) * 2] as const);
    const fmt = (sec: number, sep: "." | ",") => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}${sep}${ms}`;
    };
    const vdrkEnVtt = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s, ".")} --> ${fmt(e, ".")}\nRef ${i}`).join("\n\n")}\n`;
    const wyzieViSrt = cues.map(([s, e], i) => `${i + 1}\n${fmt(s + 10, ",")} --> ${fmt(e + 10, ",")}\nSynced VI ${i}`).join("\n\n");

    const cdn = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        if (p === "/v.m3u8") {
          // Intentionally exceeds SUBTITLE_READY_WAIT_MS (80ms)
          await Bun.sleep(130);
          return new Response("#EXTM3U\n#EXTINF:60.0,\n/seg0.ts\n");
        }
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = "https://vidnest.fun/movie/755001";
    const vdrkEnUrl = "https://cache.vdrk.site/v2/movie/755001/English.vtt";
    const wyzieViUrl = "https://sub.wyzie.io/c/budget-isolated/vi.srt?id=755001&lang=vi";

    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi", "en"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBTITLE_AUTO_SYNC = true;
    CONFIG.SUBTITLE_READY_WAIT_MS = 80;
    videoScraperService.invalidateCache(pageUrl);

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === vdrkEnUrl) return Promise.resolve(new Response(vdrkEnVtt));
      if (u === wyzieViUrl) return Promise.resolve(new Response(wyzieViSrt));
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [
      { url: vdrkEnUrl, label: "English", language: "en", format: "vtt", isDefault: false },
    ];
    subtitleService.probeWyzieSubtitles = async () => [
      { url: wyzieViUrl, language: "vi", format: "srt", isDefault: false },
    ];
    subtitleService.probeSubdlSubtitles = async () => [];

    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
    })) as typeof scraperEngine.collectVideo;

    try {
      await videoScraperService.extractVideo(pageUrl, "http://localhost:5005", false, undefined, true);
      expect(videoScraperService.hasSubtitleSync(wyzieViUrl, pageUrl)).toBe(true);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("remembers confirmed dead subtitle URLs in deadSubtitleUrlCache to avoid repeat failed fetches", async () => {
    const svc = new SubtitleService();
    let hits = 0;
    const srv = Bun.serve({
      port: 0,
      fetch() {
        hits++;
        return new Response("Not Found", { status: 404 });
      },
    });

    const deadUrl = `http://localhost:${srv.port}/dead-cached-404.vtt`;
    try {
      const r1 = await svc.verifyAndLoadDirectSubtitles([
        { url: deadUrl, language: "vi", format: "vtt" },
      ]);
      expect(r1.dropped.length).toBe(1);
      expect(hits).toBe(1);

      const r2 = await svc.verifyAndLoadDirectSubtitles([
        { url: deadUrl, language: "vi", format: "vtt" },
      ]);
      expect(r2.dropped.length).toBe(1);
      expect(hits).toBe(1);
    } finally {
      srv.stop(true);
    }
  });

  it("drops HTTP 500 transient tracks when dropOnTransient=true but keeps slow-but-healthy tracks on waitTimeoutMs expiry", async () => {
    const svc = new SubtitleService();
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/slow-ok.srt") {
          await Bun.sleep(80);
          return new Response("1\n00:00:01,000 --> 00:00:03,000\nSlow but healthy\n");
        }
        if (p === "/fail-500.srt") {
          return new Response("Upstream error", { status: 500 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const slowUrl = `http://localhost:${srv.port}/slow-ok.srt`;
    const errUrl = `http://localhost:${srv.port}/fail-500.srt`;
    try {
      const { kept, dropped } = await svc.verifyAndLoadDirectSubtitles(
        [
          { url: slowUrl, language: "vi", format: "srt" },
          { url: errUrl, language: "en", format: "srt" },
        ],
        undefined,
        undefined,
        { dropOnTransient: true, waitTimeoutMs: 30 },
      );

      expect(dropped.map((c) => c.url)).toEqual([errUrl]);
      expect(kept.map((c) => c.url)).toEqual([slowUrl]);

      // Background download of slowUrl continues and populates subCache
      const vtt = await svc.getSubtitle(slowUrl);
      expect(vtt).toContain("Slow but healthy");
    } finally {
      srv.stop(true);
    }
  });

  it("coalesces HLS rendition reference fetches across parallel calibration targets", async () => {
    const cues = Array.from({ length: 30 }, (_, i) => [10 + i * 25 + (i % 3) * 2, 12 + i * 25 + (i % 3) * 2] as const);
    const fmt = (sec: number, sep: "." | ",") => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}${sep}${ms}`;
    };
    const refSegVtt = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s, ".")} --> ${fmt(e, ".")}\nRef ${i}`).join("\n\n")}\n`;
    const shiftedVi = cues.map(([s, e], i) => `${i + 1}\n${fmt(s + 10, ",")} --> ${fmt(e + 10, ",")}\nVI ${i}`).join("\n\n");
    const shiftedEs = cues.map(([s, e], i) => `${i + 1}\n${fmt(s + 10, ",")} --> ${fmt(e + 10, ",")}\nES ${i}`).join("\n\n");

    let refPlaylistFetches = 0;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/ref-sub.m3u8") {
          refPlaylistFetches++;
          await Bun.sleep(25);
          return new Response("#EXTM3U\n#EXTINF:600.0,\n/ref-seg0.vtt\n");
        }
        if (p === "/ref-seg0.vtt") {
          return new Response(refSegVtt);
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const svc = new SubtitleService();
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const realFetch = globalThis.fetch;
    CONFIG.SUBTITLE_AUTO_SYNC = true;

    const viUrl = "https://sub.wyzie.io/c/parallel-cal/vi.srt?id=911001&lang=vi";
    const esUrl = "https://sub.wyzie.io/c/parallel-cal/es.srt?id=911001&lang=es";
    const embedUrl = "https://embed.example/movie/911001";

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === viUrl) return Promise.resolve(new Response(shiftedVi));
      if (u === esUrl) return Promise.resolve(new Response(shiftedEs));
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      await svc.calibrateWyzieSubtitles(
        [
          { url: `http://localhost:${srv.port}/ref-sub.m3u8`, language: "en", format: "m3u8", isRendition: true },
          { url: viUrl, language: "vi", format: "srt" },
          { url: esUrl, language: "es", format: "srt" },
        ],
        embedUrl,
        { audioSyncMode: "off" },
      );

      expect(refPlaylistFetches).toBe(1);
      expect(svc.hasSubtitleSync(viUrl, embedUrl)).toBe(true);
      expect(svc.hasSubtitleSync(esUrl, embedUrl)).toBe(true);
      const [outVi, outEs] = await Promise.all([
        svc.getSubtitle(viUrl, embedUrl),
        svc.getSubtitle(esUrl, embedUrl),
      ]);
      expect(outVi).toContain("00:00:10.000 --> 00:00:12.000");
      expect(outEs).toContain("00:00:10.000 --> 00:00:12.000");
    } finally {
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      globalThis.fetch = realFetch;
      srv.stop(true);
    }
  });

  it("reuses speculative Wyzie results on first call without duplicate queries even when vdrk probe exceeds cap", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        if (p === "/v.m3u8") return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = "https://vidnest.fun/movie/912001";
    const wyzieViUrl = "https://sub.wyzie.io/c/vdrk-slow/vi.srt?id=912001&lang=vi";
    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    let wyzieCalls = 0;
    CONFIG.SUBTITLE_LANGUAGES = ["vi"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBTITLE_AUTO_SYNC = false;
    CONFIG.SUBTITLE_READY_WAIT_MS = 5000;
    videoScraperService.invalidateCache(pageUrl);

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === wyzieViUrl) {
        return Promise.resolve(new Response("1\n00:00:01,000 --> 00:00:03,000\nWyzie Ready\n"));
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => {
      await Bun.sleep(3200);
      return [];
    };
    subtitleService.probeWyzieSubtitles = async () => {
      wyzieCalls++;
      return [{ url: wyzieViUrl, language: "vi", format: "srt", isDefault: false }];
    };
    subtitleService.probeSubdlSubtitles = async () => [];
    scraperEngine.collectVideo = (async () => {
      await Bun.sleep(50);
      return {
        url: `http://localhost:${cdn.port}/master.m3u8`,
        method: "GET",
        headers: { referer: pageUrl },
        resource_type: "xhr",
        post_data: null,
        body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
      };
    }) as typeof scraperEngine.collectVideo;

    try {
      const first = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      expect(wyzieCalls).toBe(1);
      expect(first.subtitles.some((s) => s.url === wyzieViUrl)).toBe(true);
      expect(subtitleService.isSubtitleCached(wyzieViUrl)).toBe(true);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  }, 10000);

  it("offloads slow subtitle downloading and calibration from /scrape-video to /proxy-sub when SUBTITLE_READY_WAIT_MS=0", async () => {
    const cues = Array.from({ length: 30 }, (_, i) => [10 + i * 25 + (i % 3) * 2, 12 + i * 25 + (i % 3) * 2] as const);
    const fmt = (sec: number, sep: "." | ",") => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}${sep}${ms}`;
    };
    const vdrkEnVtt = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s, ".")} --> ${fmt(e, ".")}\nRef ${i}`).join("\n\n")}\n`;
    const wyzieViSrt = cues.map(([s, e], i) => `${i + 1}\n${fmt(s + 10, ",")} --> ${fmt(e + 10, ",")}\nLazy VI ${i}`).join("\n\n");

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        if (p === "/v.m3u8") return new Response("#EXTM3U\n#EXTINF:60.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = "https://vidnest.fun/movie/913001";
    const vdrkEnUrl = "https://cache.vdrk.site/v2/movie/913001/English.vtt";
    const wyzieViUrl = "https://sub.wyzie.io/c/option-a/vi.srt?id=913001&lang=vi";

    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi", "en"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBTITLE_AUTO_SYNC = true;
    CONFIG.SUBTITLE_READY_WAIT_MS = 0;
    videoScraperService.invalidateCache(pageUrl);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === vdrkEnUrl) return new Response(vdrkEnVtt);
      if (u === wyzieViUrl) {
        await Bun.sleep(220);
        return new Response(wyzieViSrt);
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [
      { url: vdrkEnUrl, label: "English", language: "en", format: "vtt", isDefault: false },
    ];
    subtitleService.probeWyzieSubtitles = async () => [
      { url: wyzieViUrl, language: "vi", format: "srt", isDefault: false },
    ];
    subtitleService.probeSubdlSubtitles = async () => [];
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
    })) as typeof scraperEngine.collectVideo;

    try {
      const t0 = performance.now();
      const res = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      const extractElapsed = performance.now() - t0;
      expect(extractElapsed).toBeLessThan(150);
      expect(res.masterPlaylist).toContain("option-a");

      // /proxy-sub handles loading & waiting for calibration on demand
      const viSub = res.subtitles.find((s) => s.language === "vi")!;
      const capUrl = viSub.proxyUrl
        .replace("/proxy-sub/subs.m3u8?", "/proxy-sub/caption.vtt?")
        .replace("http://localhost:5005", "http://localhost");
      const capRes = await app.handle(new Request(capUrl));
      expect(capRes.status).toBe(200);
      const capText = await capRes.text();
      expect(capText).toContain("00:00:10.000 --> 00:00:12.000");
      expect(capText).toContain("Lazy VI 0");
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("falls back from failing Wyzie track to Subdl L3 inside /proxy-sub when unverified", async () => {
    const validSrtBytes = Buffer.from("1\n00:00:03,000 --> 00:00:05,000\nSubdl Rescued Inside ProxySub\n", "utf8");
    const validComp = zlib.deflateRawSync(validSrtBytes);
    const name = Buffer.from("sub.srt", "utf8");
    const validHdr = Buffer.alloc(30);
    validHdr.writeUInt32LE(0x04034b50, 0);
    validHdr.writeUInt16LE(20, 4);
    validHdr.writeUInt16LE(8, 8);
    validHdr.writeUInt32LE(validComp.length, 18);
    validHdr.writeUInt32LE(validSrtBytes.length, 22);
    validHdr.writeUInt16LE(name.length, 26);
    const validZipBytes = Buffer.concat([validHdr, name, validComp]);

    const wyzieDeadUrl = "https://sub.wyzie.io/c/dead-lazy/vi.srt?id=914001&lang=vi";
    const subdlOkUrl = "https://dl.subdl.com/subtitle/rescued-914001.zip";
    const pageUrl = "https://vidnest.fun/movie/914001";

    const prevSubdlKey = CONFIG.SUBDL_API_KEY;
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBDL_API_KEY = "test-subdl-key";
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === wyzieDeadUrl) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      if (u === subdlOkUrl) {
        return Promise.resolve(
          new Response(validZipBytes, { headers: { "Content-Type": "application/zip" } }),
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeSubdlSubtitles = async (_id, missing) => {
      if (!missing.includes("vi")) return [];
      return [{ url: subdlOkUrl, language: "vi", format: "srt", isDefault: false }];
    };

    try {
      const res = await app.handle(
        new Request(
          `http://localhost/proxy-sub/caption.vtt?url=${encodeURIComponent(wyzieDeadUrl)}&referer=${encodeURIComponent(pageUrl)}`,
        ),
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("Subdl Rescued Inside ProxySub");
      expect(subtitleService.isSubtitleCached(wyzieDeadUrl)).toBe(true);
    } finally {
      CONFIG.SUBDL_API_KEY = prevSubdlKey;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
    }
  });

  it("rescues dead native captured subtitles on non-TMDB fallback mirrors via Wyzie inside /proxy-sub", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        if (p === "/v.m3u8") return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        if (p === "/opaque-dead-track.vtt") {
          return new Response("Not Found", { status: 404 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const primaryWithTmdb = "https://primary-native-rescue.example/movie/915001";
    const mirrorUrl = `http://localhost:${cdn.port}/mirror/opaque-slug-915`;
    const deadNativeUrl = `http://localhost:${cdn.port}/opaque-dead-track.vtt`;
    const wyzieViUrl = "https://sub.wyzie.io/c/native-rescue/vi.srt?id=915001&lang=vi";

    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBTITLE_AUTO_SYNC = false;
    CONFIG.SUBTITLE_READY_WAIT_MS = 0;
    videoScraperService.invalidateCache(primaryWithTmdb);
    videoScraperService.invalidateCache(mirrorUrl);

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === wyzieViUrl) {
        return Promise.resolve(
          new Response("1\n00:00:02,000 --> 00:00:04,000\nRescued Native via Wyzie\n"),
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [];
    subtitleService.probeWyzieSubtitles = async (id, missing) => {
      if (id.tmdbId !== "915001" || !missing.includes("vi")) return [];
      return [{ url: wyzieViUrl, language: "vi", format: "srt", isDefault: false }];
    };
    subtitleService.probeSubdlSubtitles = async () => [];
    scraperEngine.collectVideo = (async (targetUrl: string) => {
      if (targetUrl === primaryWithTmdb) return null;
      return {
        url: `http://localhost:${cdn.port}/master.m3u8`,
        method: "GET",
        headers: { referer: mirrorUrl },
        resource_type: "xhr",
        post_data: null,
        body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
        subtitles: [
          {
            url: deadNativeUrl,
            label: "Vietnamese",
            format: "vtt",
          },
        ],
      };
    }) as typeof scraperEngine.collectVideo;

    try {
      const scrapeRes = await app.handle(
        new Request(
          `http://localhost/scrape-video?url=${encodeURIComponent(primaryWithTmdb)}&fallback=${encodeURIComponent(mirrorUrl)}&json=1`,
        ),
      );
      expect(scrapeRes.status).toBe(200);
      const data = await scrapeRes.json();
      expect(data.subtitles.length).toBe(1);

      const capUrl = data.subtitles[0].proxyUrl
        .replace("/proxy-sub/subs.m3u8?", "/proxy-sub/caption.vtt?")
        .replace(/http:\/\/[^/]+/, "http://localhost");
      const subRes = await app.handle(new Request(capUrl));
      expect(subRes.status).toBe(200);
      expect(await subRes.text()).toContain("Rescued Native via Wyzie");
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(primaryWithTmdb);
      videoScraperService.invalidateCache(mirrorUrl);
      scraperService.invalidateCache(mirrorUrl);
      cdn.stop(true);
    }
  });

  it("calibrates Subdl track rescued from a failing Wyzie link inside /proxy-sub", async () => {
    const cues = Array.from({ length: 30 }, (_, i) => [10 + i * 25 + (i % 3) * 2, 12 + i * 25 + (i % 3) * 2] as const);
    const fmt = (sec: number, sep: "." | ",") => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}${sep}${ms}`;
    };
    const vdrkEnVtt = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s, ".")} --> ${fmt(e, ".")}\nRef ${i}`).join("\n\n")}\n`;
    const shiftedSubdlSrt = cues.map(([s, e], i) => `${i + 1}\n${fmt(s + 10, ",")} --> ${fmt(e + 10, ",")}\nSubdl Synced ${i}`).join("\n\n");
    const srtBytes = Buffer.from(shiftedSubdlSrt, "utf8");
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

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        if (p === "/v.m3u8") return new Response("#EXTM3U\n#EXTINF:60.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = "https://vidnest.fun/movie/916001";
    const vdrkEnUrl = "https://cache.vdrk.site/v2/movie/916001/English.vtt";
    const wyzieDeadUrl = "https://sub.wyzie.io/c/cal-rescue/vi.srt?id=916001&lang=vi";
    const subdlOkUrl = "https://dl.subdl.com/subtitle/cal-rescued-916001.zip";

    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevSubdlKey = CONFIG.SUBDL_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi", "en"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBDL_API_KEY = "test-subdl-key";
    CONFIG.SUBTITLE_AUTO_SYNC = true;
    CONFIG.SUBTITLE_READY_WAIT_MS = 0;
    videoScraperService.invalidateCache(pageUrl);

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === vdrkEnUrl) return Promise.resolve(new Response(vdrkEnVtt));
      if (u === wyzieDeadUrl) return Promise.resolve(new Response("Not Found", { status: 404 }));
      if (u === subdlOkUrl) {
        return Promise.resolve(
          new Response(zipBytes, { headers: { "Content-Type": "application/zip" } }),
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [
      { url: vdrkEnUrl, label: "English", language: "en", format: "vtt", isDefault: false },
    ];
    subtitleService.probeWyzieSubtitles = async () => [
      { url: wyzieDeadUrl, language: "vi", format: "srt", isDefault: false },
    ];
    subtitleService.probeSubdlSubtitles = async (_id, missing) => {
      if (!missing.includes("vi")) return [];
      return [{ url: subdlOkUrl, language: "vi", format: "srt", isDefault: false }];
    };
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
    })) as typeof scraperEngine.collectVideo;

    try {
      const res = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      const viSub = res.subtitles.find((s) => s.language === "vi")!;
      const capUrl = viSub.proxyUrl
        .replace("/proxy-sub/subs.m3u8?", "/proxy-sub/caption.vtt?")
        .replace("http://localhost:5005", "http://localhost");

      const capRes = await app.handle(new Request(capUrl));
      expect(capRes.status).toBe(200);
      const capText = await capRes.text();
      expect(capText).toContain("00:00:10.000 --> 00:00:12.000");
      expect(capText).toContain("Subdl Synced 0");
      expect(videoScraperService.hasSubtitleSync(wyzieDeadUrl, pageUrl)).toBe(true);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBDL_API_KEY = prevSubdlKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("forwards lang query parameter through /proxy-sub/subs.m3u8 onto caption.vtt and seg-*.vtt for stateless fallback", async () => {
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    const pageUrl = "https://vidnest.fun/movie/917001";
    const deadOpaqueUrl = "https://mirror.example.com/opaque-stateless-sub.vtt";
    const wyzieViUrl = "https://sub.wyzie.io/c/stateless-ok/vi.srt?id=917001&lang=vi";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === deadOpaqueUrl) {
        return new Response("Not Found", { status: 404 });
      }
      if (u === wyzieViUrl) {
        return new Response("1\n00:00:02,000 --> 00:00:04,000\nStateless Rescue VI\n");
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const probed: Array<{ tmdbId: string; missing: string[] }> = [];
    subtitleService.probeWyzieSubtitles = async (id, missing) => {
      probed.push({ tmdbId: id.tmdbId, missing: [...missing] });
      if (id.tmdbId === "917001" && missing.includes("vi")) {
        return [{ url: wyzieViUrl, language: "vi", format: "srt", isDefault: false }];
      }
      return [];
    };

    try {
      const segPlRes = await app.handle(
        new Request(
          `http://localhost/proxy-sub/subs.m3u8?url=${encodeURIComponent(deadOpaqueUrl)}&referer=${encodeURIComponent(pageUrl)}&lang=vi&segmented=1&duration=120`,
        ),
      );
      expect(segPlRes.status).toBe(200);
      const segPlText = await segPlRes.text();
      expect(segPlText).toContain("/proxy-sub/seg-0.vtt?");
      expect(segPlText).toContain("lang=vi");

      const plRes = await app.handle(
        new Request(
          `http://localhost/proxy-sub/subs.m3u8?url=${encodeURIComponent(deadOpaqueUrl)}&referer=${encodeURIComponent(pageUrl)}&lang=vi`,
        ),
      );
      expect(plRes.status).toBe(200);
      const plText = await plRes.text();
      const capUrl = plText
        .split(/\r?\n/)
        .find((l) => l.includes("/proxy-sub/caption.vtt"))!
        .trim();
      expect(capUrl).toContain("lang=vi");

      const capRes = await app.handle(new Request(capUrl));
      expect(capRes.status).toBe(200);
      expect(await capRes.text()).toContain("Stateless Rescue VI");
      expect(probed).toEqual([{ tmdbId: "917001", missing: ["vi"] }]);
    } finally {
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      globalThis.fetch = realFetch;
    }
  });

  it("includes slow vdrk probe results (>3000ms) on the first /scrape-video call when SUBTITLE_READY_WAIT_MS=0", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        if (p === "/v.m3u8") return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = "https://vidnest.fun/movie/918001";
    const vdrkViUrl = "https://cache.vdrk.site/v2/movie/918001/Vietnamese.vtt";
    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevSubdlKey = CONFIG.SUBDL_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);

    CONFIG.SUBTITLE_LANGUAGES = ["vi"];
    CONFIG.WYZIE_API_KEY = "";
    CONFIG.SUBDL_API_KEY = "";
    CONFIG.SUBTITLE_AUTO_SYNC = false;
    CONFIG.SUBTITLE_READY_WAIT_MS = 0;
    videoScraperService.invalidateCache(pageUrl);

    subtitleService.probeVdrkSubtitleCache = async () => {
      await Bun.sleep(3300);
      return [{ url: vdrkViUrl, label: "Vietnamese", language: "vi", format: "vtt", isDefault: false }];
    };
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
    })) as typeof scraperEngine.collectVideo;

    try {
      const first = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      expect(first.subtitles.some((s) => s.url === vdrkViUrl)).toBe(true);
      expect(first.masterPlaylist).toContain("Vietnamese%2Evtt");
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBDL_API_KEY = prevSubdlKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  }, 10000);

  it("waits past 500ms for in-flight vdrk calibration inside /proxy-sub so first playback is synced", async () => {
    const cues = Array.from({ length: 30 }, (_, i) => [10 + i * 25 + (i % 3) * 2, 12 + i * 25 + (i % 3) * 2] as const);
    const fmt = (sec: number) => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}.${ms}`;
    };
    const refVtt = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s)} --> ${fmt(e)}\nRef ${i}`).join("\n\n")}\n`;
    const shiftedVdrkVtt = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s + 10)} --> ${fmt(e + 10)}\nVDRK VI ${i}`).join("\n\n")}\n`;

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/ref.m3u8") {
          await Bun.sleep(650);
          return new Response("#EXTM3U\n#EXTINF:600.0,\n/ref0.vtt\n");
        }
        if (new URL(req.url).pathname === "/ref0.vtt") {
          return new Response(refVtt);
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const svc = new SubtitleService();
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevProxyCalWait = CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS;
    CONFIG.SUBTITLE_AUTO_SYNC = true;
    CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS = 5000;

    const vdrkViUrl = "https://cache.vdrk.site/v2/movie/919001/Vietnamese.vtt";
    const embedUrl = "https://vidnest.fun/movie/919001";
    svc.subCache.set(vdrkViUrl, shiftedVdrkVtt, 60_000);

    try {
      void svc.calibrateWyzieSubtitles(
        [
          { url: `http://localhost:${srv.port}/ref.m3u8`, language: "en", format: "m3u8", isRendition: true },
          { url: vdrkViUrl, language: "vi", format: "vtt", isDefault: true },
        ],
        embedUrl,
        { audioSyncMode: "off" },
      );

      const out = await svc.getSubtitle(vdrkViUrl, embedUrl);
      expect(out).toContain("00:00:10.000 --> 00:00:12.000");
      expect(out).toContain("VDRK VI 0");
      expect(svc.hasSubtitleSync(vdrkViUrl, embedUrl)).toBe(true);
    } finally {
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS = prevProxyCalWait;
      srv.stop(true);
    }
  });

  it("calibrates a dead native captured subtitle track rescued by Wyzie inside /proxy-sub on first load", async () => {
    const cues = Array.from({ length: 30 }, (_, i) => [10 + i * 25 + (i % 3) * 2, 12 + i * 25 + (i % 3) * 2] as const);
    const fmt = (sec: number, sep: "." | ",") => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}${sep}${ms}`;
    };
    const vdrkEnVtt = `WEBVTT\n\n${cues.map(([s, e], i) => `${fmt(s, ".")} --> ${fmt(e, ".")}\nRef ${i}`).join("\n\n")}\n`;
    const shiftedWyzieVi = cues.map(([s, e], i) => `${i + 1}\n${fmt(s + 10, ",")} --> ${fmt(e + 10, ",")}\nRescued Synced VI ${i}`).join("\n\n");

    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n");
        if (p === "/v.m3u8") return new Response("#EXTM3U\n#EXTINF:60.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        if (p === "/dead-native-vi.vtt") return new Response("Not Found", { status: 404 });
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = "https://vidnest.fun/movie/920001";
    const deadNativeUrl = `http://localhost:${cdn.port}/dead-native-vi.vtt`;
    const vdrkEnUrl = "https://cache.vdrk.site/v2/movie/920001/English.vtt";
    const wyzieViUrl = "https://sub.wyzie.io/c/native-cal/vi.srt?id=920001&lang=vi";

    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_LANGUAGES = ["vi", "en"];
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBTITLE_AUTO_SYNC = true;
    CONFIG.SUBTITLE_READY_WAIT_MS = 0;
    videoScraperService.invalidateCache(pageUrl);

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === vdrkEnUrl) return Promise.resolve(new Response(vdrkEnVtt));
      if (u === wyzieViUrl) return Promise.resolve(new Response(shiftedWyzieVi));
      return realFetch(input, init);
    }) as typeof fetch;

    subtitleService.probeVdrkSubtitleCache = async () => [
      { url: vdrkEnUrl, label: "English", language: "en", format: "vtt", isDefault: false },
    ];
    subtitleService.probeWyzieSubtitles = async (_id, missing) => {
      if (!missing.includes("vi")) return [];
      return [{ url: wyzieViUrl, language: "vi", format: "srt", isDefault: false }];
    };
    subtitleService.probeSubdlSubtitles = async () => [];
    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/master.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v.m3u8\n",
      subtitles: [{ url: deadNativeUrl, label: "Vietnamese", language: "vi", format: "vtt" }],
    })) as typeof scraperEngine.collectVideo;

    try {
      const res = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      const viSub = res.subtitles.find((s) => s.language === "vi")!;
      const capUrl = viSub.proxyUrl
        .replace("/proxy-sub/subs.m3u8?", "/proxy-sub/caption.vtt?")
        .replace("http://localhost:5005", "http://localhost");

      const capRes = await app.handle(new Request(capUrl));
      expect(capRes.status).toBe(200);
      const capText = await capRes.text();
      expect(capText).toContain("00:00:10.000 --> 00:00:12.000");
      expect(capText).toContain("Rescued Synced VI 0");
      expect(videoScraperService.hasSubtitleSync(deadNativeUrl, pageUrl)).toBe(true);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      globalThis.fetch = realFetch;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("discovers HLS subtitle renditions from nested or unattached master playlists on first scrape", async () => {
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/outer.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\n/inner.m3u8\n");
        }
        if (p === "/inner.m3u8") {
          return new Response(
            [
              "#EXTM3U",
              '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Vietnamese",LANGUAGE="vi",DEFAULT=YES,AUTOSELECT=YES,URI="/sub-vi.m3u8"',
              '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080,SUBTITLES="subs"',
              "/v.m3u8",
            ].join("\n"),
          );
        }
        if (p === "/sub-vi.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:10.0,\n/sub0.vtt\n");
        }
        if (p === "/sub0.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nNested HLS VI\n");
        }
        if (p === "/v.m3u8") return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.ts\n");
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const pageUrl = "https://opaque-nested-subs.example/watch/921";
    const prevLangs = CONFIG.SUBTITLE_LANGUAGES;
    const prevReadyWait = CONFIG.SUBTITLE_READY_WAIT_MS;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);

    CONFIG.SUBTITLE_LANGUAGES = ["vi"];
    CONFIG.SUBTITLE_READY_WAIT_MS = 0;
    videoScraperService.invalidateCache(pageUrl);

    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${cdn.port}/outer.m3u8`,
      method: "GET",
      headers: { referer: pageUrl },
      resource_type: "xhr",
      post_data: null,
      // Omit body to also simulate DOM/unattached master playlist capture
    })) as typeof scraperEngine.collectVideo;

    try {
      const first = await videoScraperService.extractVideo(
        pageUrl,
        "http://localhost:5005",
        false,
        undefined,
        true,
      );
      expect(first.subtitles.length).toBe(1);
      expect(first.subtitles[0]!.language).toBe("vi");
      expect(first.subtitles[0]!.isRendition).toBe(true);
    } finally {
      CONFIG.SUBTITLE_LANGUAGES = prevLangs;
      CONFIG.SUBTITLE_READY_WAIT_MS = prevReadyWait;
      scraperEngine.collectVideo = origCollect;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      cdn.stop(true);
    }
  });

  it("does not wait twice on SUBTITLE_PROXY_CALIBRATION_WAIT_MS when a rescued Wyzie track has slow in-flight calibration", async () => {
    const svc = new SubtitleService();
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevProxyCalWait = CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS;
    const prevSubdlKey = CONFIG.SUBDL_API_KEY;
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_AUTO_SYNC = true;
    CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS = 120;
    CONFIG.SUBDL_API_KEY = "test-subdl-key";

    const wyzieDeadUrl = "https://sub.wyzie.io/c/double-wait/vi.srt?id=922001&lang=vi";
    const subdlOkUrl = "https://dl.subdl.com/subtitle/double-wait-922001.zip";
    const embedUrl = "https://vidnest.fun/movie/922001";

    const validSrtBytes = Buffer.from(
      "1\n00:00:01,000 --> 00:00:03,000\nSingle Wait Subdl\n",
      "utf8",
    );
    const comp = zlib.deflateRawSync(validSrtBytes);
    const name = Buffer.from("sub.srt", "utf8");
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50, 0);
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt16LE(8, 8);
    hdr.writeUInt32LE(comp.length, 18);
    hdr.writeUInt32LE(validSrtBytes.length, 22);
    hdr.writeUInt16LE(name.length, 26);
    const zipBytes = Buffer.concat([hdr, name, comp]);

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/slow-ref.m3u8") {
          await Bun.sleep(450);
          return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg0.vtt\n");
        }
        return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nRef\n");
      },
    });

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === wyzieDeadUrl) return Promise.resolve(new Response("Not Found", { status: 404 }));
      if (u === subdlOkUrl) {
        return Promise.resolve(
          new Response(zipBytes, { headers: { "Content-Type": "application/zip" } }),
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    svc.probeSubdlSubtitles = async () => [
      { url: subdlOkUrl, language: "vi", format: "srt", isDefault: false },
    ];

    try {
      void svc.calibrateWyzieSubtitles(
        [
          { url: `http://localhost:${srv.port}/slow-ref.m3u8`, language: "en", format: "m3u8", isRendition: true },
          { url: wyzieDeadUrl, language: "vi", format: "srt" },
        ],
        embedUrl,
        { audioSyncMode: "off" },
      );

      const t0 = performance.now();
      const out = await svc.getSubtitle(wyzieDeadUrl, embedUrl);
      const elapsed = performance.now() - t0;

      expect(out).toContain("Single Wait Subdl");
      // Must wait at most ~1x SUBTITLE_PROXY_CALIBRATION_WAIT_MS (120ms), not 2x (240ms+)
      expect(elapsed).toBeLessThan(210);
    } finally {
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS = prevProxyCalWait;
      CONFIG.SUBDL_API_KEY = prevSubdlKey;
      globalThis.fetch = realFetch;
      srv.stop(true);
    }
  });

  it("remembers HEAD-rejecting hosts and skips repeat HEAD probes on subsequent segments", async () => {
    let headCount = 0;
    let rangeGetCount = 0;
    const cdn = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response(
            [
              "#EXTM3U",
              "#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080",
              "/v1.m3u8",
              "#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720",
              "/v2.m3u8",
            ].join("\n"),
          );
        }
        if (p === "/v1.m3u8") return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg1.ts\n");
        if (p === "/v2.m3u8") return new Response("#EXTM3U\n#EXTINF:10.0,\n/seg2.ts\n");
        if (p === "/seg1.ts" || p === "/seg2.ts") {
          if (req.method === "HEAD") {
            headCount++;
            return new Response(null, { status: 405 });
          }
          if (req.headers.get("range")) {
            rangeGetCount++;
          }
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            status: 206,
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const harvester = new PlaylistHarvesterService();
      const payload = {
        video: {
          url: `http://localhost:${cdn.port}/master.m3u8`,
          format: "m3u8",
          headers: {},
          body: [
            "#EXTM3U",
            "#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080",
            "/v1.m3u8",
            "#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720",
            "/v2.m3u8",
          ].join("\n"),
        },
      };
      // Harvest once without probePts so both v1 and v2 go through probeSegmentPlayable sequentially/cached
      await harvester.harvestVariantPlaylists({
        video: {
          url: `http://localhost:${cdn.port}/v1.m3u8`,
          format: "m3u8",
          headers: {},
        },
      });
      await harvester.harvestVariantPlaylists(payload);
      // Only the very first probe should send HEAD (and cache 405 host); v1/v2 in second harvest skip HEAD
      expect(headCount).toBe(1);
      expect(rangeGetCount).toBeGreaterThanOrEqual(3);
    } finally {
      cdn.stop(true);
    }
  });

  it("retries without Range when upstream subtitle segment rejects Range probe with 416", async () => {
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/sub-vi.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:10.0,\n/sub0.vtt\n");
        }
        if (p === "/sub0.vtt") {
          if (req.headers.get("range")) {
            return new Response("Range Not Satisfiable", { status: 416 });
          }
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nValid VTT\n");
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const svc = new SubtitleService();
      const res = await svc.probeUpstreamSubtitles(
        [{ url: `http://localhost:${srv.port}/sub-vi.m3u8`, language: "vi", format: "m3u8", isRendition: true }],
        {},
        `http://localhost:${srv.port}/watch/1`,
      );
      expect(res.deadSubUrls.size).toBe(0);
      expect(res.cachedRenditionUrls).toContain(`http://localhost:${srv.port}/sub-vi.m3u8`);
    } finally {
      srv.stop(true);
    }
  });

  it("keeps slow subtitle fetches alive briefly across caller abort grace window and caps proxy calibration wait", async () => {
    expect(CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS).toBeLessThanOrEqual(10_000);
    expect(TIMEOUTS.SCRAPER.SUBTITLE_GRACE_MS).toBeGreaterThanOrEqual(2_000);

    let fetchCount = 0;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/slow-vi.vtt") {
          fetchCount++;
          await Bun.sleep(60);
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nXin chào chậm\n");
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const prevGrace = CONFIG.VOD_SCRAPE_ABORT_GRACE_MS;
    CONFIG.VOD_SCRAPE_ABORT_GRACE_MS = 300;
    try {
      const svc = new SubtitleService();
      const subUrl = `http://localhost:${srv.port}/slow-vi.vtt`;
      const controller = new AbortController();
      const firstPromise = svc.getSubtitle(subUrl, undefined, undefined, controller.signal, "vi", false);
      setTimeout(() => controller.abort(), 15);
      await expect(firstPromise).rejects.toThrow();

      // Grace window lets the in-flight subtitle fetch settle into subCache
      await Bun.sleep(80);
      const second = await svc.getSubtitle(subUrl, undefined, undefined, undefined, "vi", false);
      expect(second).toContain("Xin chào chậm");
      expect(fetchCount).toBe(1);
    } finally {
      CONFIG.VOD_SCRAPE_ABORT_GRACE_MS = prevGrace;
      srv.stop(true);
    }
  });

  it("discovers late embed TMDB identity from captured iframe frameUrl on first scrape", async () => {
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v1.m3u8\n");
        }
        if (p === "/v1.m3u8") {
          return new Response("#EXTM3U\n#EXTINF:6.0,\n/seg0.ts\n#EXT-X-ENDLIST\n");
        }
        if (p === "/seg0.ts") {
          return new Response(new Uint8Array(188).fill(0x47) as BodyInit, {
            headers: { "Content-Type": "video/mp2t" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const pageUrl = `https://wrapper.example/watch/phim-cham-${Date.now()}`;
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origProbeWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origProbeSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const probedUrls: string[] = [];

    scraperEngine.collectVideo = (async () => ({
      url: `http://localhost:${srv.port}/master.m3u8`,
      method: "GET",
      headers: { referer: "https://player-cdn.example/" },
      frameUrl: "https://vidnest.fun/movie/991234",
      resource_type: "xhr",
      post_data: null,
      body: "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/v1.m3u8\n",
    })) as typeof scraperEngine.collectVideo;
    subtitleService.probeWyzieSubtitles = async () => [];
    subtitleService.probeSubdlSubtitles = async () => [];
    subtitleService.probeVdrkSubtitleCache = async (idUrl: string) => {
      probedUrls.push(idUrl);
      return [
        {
          url: "https://cache.vdrk.site/v2/movie/991234/Vietnamese.vtt",
          label: "Vietnamese",
          language: "vi",
          format: "vtt",
        },
      ];
    };

    try {
      const res = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}`),
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(probedUrls).toContain("https://vidnest.fun/movie/991234");
      expect(text).toContain('NAME="Vietnamese",DEFAULT=YES');
    } finally {
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      srv.stop(true);
    }
  });

  it(
    "waits for >2.2s in-flight subtitle XHR on first Chromium scrape and also captures JWPlayer JS tracks",
    async () => {
      const srv = Bun.serve({
        port: 0,
        async fetch(req) {
          const p = new URL(req.url).pathname;
          if (p === "/player-slow-sub") {
            return new Response(
              `<!doctype html><html><body>
              <script>
                // Fire slow subtitle XHR (2.6s > fixed 2.2s SUBTITLE_GRACE_MS) concurrently with fast m3u8
                fetch(location.origin + "/slow-en.vtt").catch(() => {});
                fetch(location.origin + "/master.m3u8").catch(() => {});
              </script>
              </body></html>`,
              { headers: { "Content-Type": "text/html; charset=utf-8" } },
            );
          }
          if (p === "/player-jw-tracks") {
            return new Response(
              `<!doctype html><html><body>
              <script>
                window.jwplayer = function() {
                  return {
                    getState: () => "playing",
                    play: () => {},
                    getPlaylistItem: () => ({
                      tracks: [{ file: location.origin + "/jw-vi.vtt", label: "Vietnamese", kind: "captions", srclang: "vi", default: true }]
                    })
                  };
                };
                fetch(location.origin + "/master.m3u8").catch(() => {});
              </script>
              </body></html>`,
              { headers: { "Content-Type": "text/html; charset=utf-8" } },
            );
          }
          if (p === "/master.m3u8") {
            return new Response(
              "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080\n/v1.m3u8\n",
              { headers: { "Content-Type": "application/vnd.apple.mpegurl" } },
            );
          }
          if (p === "/slow-en.vtt") {
            await Bun.sleep(2600);
            return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello slow\n", {
              headers: { "Content-Type": "text/vtt" },
            });
          }
          return new Response("Not Found", { status: 404 });
        },
      });

      try {
        const slowCaptured = await scraperEngine.collectVideo(
          `http://localhost:${srv.port}/player-slow-sub`,
          15,
          true,
        );
        expect(slowCaptured).not.toBeNull();
        expect((slowCaptured!.subtitles || []).map((s) => s.url)).toContain(
          `http://localhost:${srv.port}/slow-en.vtt`,
        );

        const jwCaptured = await scraperEngine.collectVideo(
          `http://localhost:${srv.port}/player-jw-tracks`,
          15,
          true,
        );
        expect(jwCaptured).not.toBeNull();
        expect((jwCaptured!.subtitles || []).map((s) => s.url)).toContain(
          `http://localhost:${srv.port}/jw-vi.vtt`,
        );
      } finally {
        srv.stop(true);
      }
    },
    20000,
  );
});

describe("Subtitle content quality assessment and automatic upgrade", () => {
  const buildVtt = (lines: string[], stepSec = 4, offsetSec = 5): string => {
    const fmt = (sec: number) => {
      const totalMs = Math.round(sec * 1000);
      const h = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
      const m = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
      const s = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
      const ms = String(totalMs % 1000).padStart(3, "0");
      return `${h}:${m}:${s}.${ms}`;
    };
    return (
      "WEBVTT\n\n" +
      lines
        .map((line, i) => {
          const s = offsetSec + i * stepSec;
          return `${fmt(s)} --> ${fmt(s + 2.5)}\n${line}`;
        })
        .join("\n\n") +
      "\n"
    );
  };

  it("distinguishes natural Vietnamese dialogue from stiff tôi/bạn translations, wrong languages, leaks, truncation, garbled text, and ads", () => {
    const naturalViLines = [
      "Anh ăn cơm tối chưa, để em hâm nóng lại canh nhé?",
      "Mình vừa mới về tới nhà thôi, trời hôm nay lạnh quá.",
      "Em thấy cậu bạn thân của anh gọi điện suốt từ chiều.",
      "Các bạn ở công ty cũ cũng hỏi thăm chuyện của anh đấy.",
      "Đừng lo lắng quá, ngày mai anh sẽ giải quyết ổn thỏa.",
      "Em đã chuẩn bị sẵn hồ sơ để sáng mai tụi mình đi nộp.",
      "Bố mẹ có nhắn tin hỏi cuối tuần này hai đứa có về không.",
      "Để em gọi lại cho mẹ báo là chiều thứ bảy mình ghé.",
      "Cậu nhớ mang theo chìa khóa dự phòng kẻo quên nữa nhé.",
      "Hôm qua tôi với thằng bạn đi uống cà phê gần cầu Rồng.",
      "Chuyện đó anh đã dặn em từ tuần trước rồi mà.",
      "Ừ, em nhớ rồi, lần sau em sẽ kiểm tra kỹ hơn nữa.",
      "Ngoài trời đang bắt đầu mưa to rồi, anh đóng cửa sổ đi.",
      "Con mèo nhà hàng xóm lại chạy sang ban công tìm đồ ăn kìa.",
      "Anh lấy cho em cái áo khoác mỏng ở trên ghế với nhé.",
      "Xong việc sớm thì tụi mình đi xem phim buổi tối luôn.",
      "Cháu chào bác, hôm nay bác thấy trong người khỏe hơn chưa ạ?",
      "May quá, nhờ bác sĩ dặn dò nên tuần này đỡ đau hẳn rồi.",
      "Chú bảo chiều nay giao hàng qua kho trước năm giờ chiều.",
      "Tụi nhỏ ở trường học rất ngoan, cô giáo khen suốt thôi.",
      "Lát nữa anh ghé tiệm bánh mua thêm ít sữa tươi cho con.",
      "Được rồi, anh đi một lát rồi về ngay, em nghỉ ngơi đi.",
    ];
    const naturalQuality = assessSubtitleContentQuality(buildVtt(naturalViLines), "vi");
    expect(naturalQuality.isAcceptable).toBe(true);
    expect(naturalQuality.issues).toEqual([]);
    expect(naturalQuality.score).toBeGreaterThanOrEqual(80);

    const stiffMtLines = Array.from({ length: 24 }, (_, i) =>
      i % 3 === 0
        ? "Tôi xin lỗi bạn rất nhiều vì sự chậm trễ này."
        : i % 3 === 1
          ? "Bạn có chắc chắn muốn rời khỏi căn phòng này của tôi không?"
          : "Tôi yêu bạn và tôi cần sự giúp đỡ của bạn ngay bây giờ.",
    );
    const stiffQuality = assessSubtitleContentQuality(buildVtt(stiffMtLines), "vi");
    expect(stiffQuality.isAcceptable).toBe(false);
    expect(stiffQuality.issues).toContain("stiff_machine_pronouns");

    const englishLinesInVi = Array.from(
      { length: 24 },
      (_, i) =>
        `Episode dialogue number ${i + 1}, we must leave the building before the security arrives tonight.`,
    );
    const wrongViLang = assessSubtitleContentQuality(buildVtt(englishLinesInVi), "vi");
    expect(wrongViLang.isAcceptable).toBe(false);
    expect(wrongViLang.issues).toContain("wrong_language");

    const wrongEnLang = assessSubtitleContentQuality(buildVtt(naturalViLines), "en");
    expect(wrongEnLang.isAcceptable).toBe(false);
    expect(wrongEnLang.issues).toContain("wrong_language");

    const mixedLeakLines = [
      ...naturalViLines.slice(0, 14),
      ...Array.from(
        { length: 10 },
        (_, i) =>
          `Look carefully at what they are doing with the suitcase number ${i + 1} right there.`,
      ),
    ];
    const leakQuality = assessSubtitleContentQuality(buildVtt(mixedLeakLines), "vi");
    expect(leakQuality.isAcceptable).toBe(false);
    expect(leakQuality.issues).toContain("untranslated_leak");

    // Severe MT failure where <35% of lines are Vietnamese and >=35% are multi-word English sentences
    // (observed in Wyzie /translate batch failures) is classified as wrong_language.
    const severeEnLeakLines = [
      ...naturalViLines.slice(0, 7),
      ...Array.from(
        { length: 18 },
        (_, i) =>
          `We need to talk about what happened at the castle before they catch us line ${i + 1}.`,
      ),
    ];
    const severeQuality = assessSubtitleContentQuality(buildVtt(severeEnLeakLines), "vi");
    expect(severeQuality.isAcceptable).toBe(false);
    expect(severeQuality.issues).toContain("wrong_language");

    const shortFeatureVtt = buildVtt(naturalViLines.slice(0, 12), 5, 10);
    const tooFewQuality = assessSubtitleContentQuality(shortFeatureVtt, "vi", {
      videoDurationSec: 2700,
    });
    expect(tooFewQuality.isAcceptable).toBe(false);
    expect(tooFewQuality.issues).toContain("too_few_cues");

    const earlyEndVtt = buildVtt(
      Array.from({ length: 44 }, (_, i) => naturalViLines[i % naturalViLines.length]!),
      4,
      5,
    );
    const shortCoverageQuality = assessSubtitleContentQuality(earlyEndVtt, "vi", {
      videoDurationSec: 2700,
    });
    expect(shortCoverageQuality.isAcceptable).toBe(false);
    expect(shortCoverageQuality.issues).toContain("short_coverage");

    const garbledVtt = buildVtt(
      Array.from({ length: 12 }, () => "{\\an8}Xin chÃ¡o báº¡n, hÃ´m nay tháº¿ nÃ o \uFFFD"),
    );
    const garbledQuality = assessSubtitleContentQuality(garbledVtt, "vi");
    expect(garbledQuality.isAcceptable).toBe(false);
    expect(garbledQuality.issues).toContain("mojibake_or_garbled");

    const adSpamLines = [
      ...naturalViLines.slice(0, 14),
      "Subtitles by https://spam-casino.example.com - Telegram @subvip",
      "Visit www.bet88promo.example.com for free bonus now",
      "Download more subtitles at http://opensub-spam.example.org/join",
      "Liên hệ telegram @quangcaosub để nhận ưu đãi cá cược",
    ];
    const adQuality = assessSubtitleContentQuality(buildVtt(adSpamLines), "vi");
    expect(adQuality.isAcceptable).toBe(false);
    expect(adQuality.issues).toContain("ad_spam");
  });

  it("upgrades low-quality primary subtitle via backup track or Subdl fallback without ever dropping subtitles if no better source exists", async () => {
    const naturalViVtt = buildVtt(
      Array.from({ length: 24 }, (_, i) =>
        i % 2 === 0
          ? `Anh xem xong tài liệu số ${i + 1} chưa, để em mang sang phòng họp nhé.`
          : `Mình kiểm tra kỹ hết rồi, lát nữa tụi mình cùng đi gặp đối tác luôn.`,
      ),
    );
    const englishInViVtt = buildVtt(
      Array.from(
        { length: 24 },
        (_, i) =>
          `This track was mistakenly tagged Vietnamese but line ${i + 1} is entirely in English.`,
      ),
    );
    const stiffMtVtt = buildVtt(
      Array.from(
        { length: 24 },
        (_, i) =>
          `Tôi cần nói chuyện với bạn về kế hoạch của bạn ngày mai lần ${i + 1}.`,
      ),
    );

    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/primary-wrong-lang.vtt") {
          return new Response(englishInViVtt, { headers: { "Content-Type": "text/vtt" } });
        }
        if (p === "/backup-good-vi.vtt") {
          return new Response(naturalViVtt, { headers: { "Content-Type": "text/vtt" } });
        }
        if (p === "/primary-stiff-mt.vtt") {
          return new Response(stiffMtVtt, { headers: { "Content-Type": "text/vtt" } });
        }
        if (p === "/subdl-human-vi.vtt") {
          return new Response(naturalViVtt, { headers: { "Content-Type": "text/vtt" } });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const svc = new SubtitleService();
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevSubdlKey = CONFIG.SUBDL_API_KEY;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevGeminiKey = CONFIG.GEMINI_API_KEY;
    CONFIG.SUBTITLE_AUTO_SYNC = false;
    CONFIG.SUBDL_API_KEY = "test-subdl-key";
    CONFIG.WYZIE_API_KEY = "";
    CONFIG.GEMINI_API_KEY = "";

    try {
      // 1) Wrong-language track upgrades automatically from its registered backup track.
      const wrongPrimaryUrl = `http://localhost:${srv.port}/primary-wrong-lang.vtt`;
      const goodBackupUrl = `http://localhost:${srv.port}/backup-good-vi.vtt`;
      svc.normalizeCandidates(
        [
          {
            url: wrongPrimaryUrl,
            language: "vi",
            format: "vtt",
            backupUrls: [goodBackupUrl],
          },
        ],
        `http://localhost:${srv.port}`,
      );
      const upgradedFromBackup = await svc.getSubtitle(
        wrongPrimaryUrl,
        undefined,
        undefined,
        undefined,
        "vi",
        false,
      );
      expect(upgradedFromBackup).toContain("Anh xem xong tài liệu");
      expect(upgradedFromBackup).not.toContain("mistakenly tagged Vietnamese");

      // 2) Stiff tôi/bạn machine translation triggers external Subdl fallback upgrade.
      const embedUrl = "https://vidnest.fun/movie/777123";
      const stiffPrimaryUrl = `http://localhost:${srv.port}/primary-stiff-mt.vtt`;
      const subdlHumanUrl = `http://localhost:${srv.port}/subdl-human-vi.vtt`;
      svc.registerPageIdentity(embedUrl, "https://www.themoviedb.org/movie/777123");
      svc.probeSubdlSubtitles = async () => [
        { url: subdlHumanUrl, language: "vi", format: "vtt", isDefault: false },
      ];
      const upgradedFromExternal = await svc.getSubtitle(
        stiffPrimaryUrl,
        embedUrl,
        undefined,
        undefined,
        "vi",
        true,
      );
      expect(upgradedFromExternal).toContain("Anh xem xong tài liệu");
      expect(upgradedFromExternal).not.toContain("Tôi cần nói chuyện với bạn");

      // 3) When external fallback returns nothing better, keep the low-quality primary instead of failing empty.
      const embedNoBetter = "https://vidnest.fun/movie/777124";
      svc.registerPageIdentity(embedNoBetter, "https://www.themoviedb.org/movie/777124");
      svc.probeSubdlSubtitles = async () => [];
      const keptWhenNoBetter = await svc.getSubtitle(
        `http://localhost:${srv.port}/primary-stiff-mt.vtt?fallback=none`,
        embedNoBetter,
        undefined,
        undefined,
        "vi",
        true,
      );
      expect(keptWhenNoBetter).toContain("Tôi cần nói chuyện với bạn");

      // 4) Background prefetchDefaultSubtitles(allowProviderFallback=false) must NOT lock poor tracks in subCache
      //    against later quality upgrade when player requests /proxy-sub(allowProviderFallback=true).
      const embedPrefetch = "https://vidnest.fun/movie/777125";
      const prefetchedStiffUrl = `http://localhost:${srv.port}/primary-stiff-mt.vtt?prefetch=1`;
      svc.registerPageIdentity(embedPrefetch, "https://www.themoviedb.org/movie/777125");
      let subdlCalls = 0;
      svc.probeSubdlSubtitles = async () => {
        subdlCalls++;
        return [{ url: subdlHumanUrl, language: "vi", format: "vtt", isDefault: false }];
      };
      await svc.prefetchDefaultSubtitles(
        [{ url: prefetchedStiffUrl, language: "vi", format: "vtt", isDefault: true }],
        embedPrefetch,
      );
      expect(subdlCalls).toBe(0);
      expect(svc.subCache.get(prefetchedStiffUrl)).toContain("Tôi cần nói chuyện với bạn");

      const upgradedAfterPrefetch = await svc.getSubtitle(
        prefetchedStiffUrl,
        embedPrefetch,
        undefined,
        undefined,
        "vi",
        true,
      );
      expect(subdlCalls).toBe(1);
      expect(upgradedAfterPrefetch).toContain("Anh xem xong tài liệu");

      // Subsequent playback call hits upgraded subCache without re-probing Subdl.
      const secondHit = await svc.getSubtitle(
        prefetchedStiffUrl,
        embedPrefetch,
        undefined,
        undefined,
        "vi",
        true,
      );
      expect(subdlCalls).toBe(1);
      expect(secondHit).toContain("Anh xem xong tài liệu");

      // 5) Hopelessly wrong-language "vi" track with no better replacement gets clearly annotated
      //    and yields default selection to a healthy track (e.g. clean English) when normalized.
      const brokenViOnlyUrl = `http://localhost:${srv.port}/primary-wrong-lang.vtt?as-vi=1`;
      const cleanEnUrl = `http://localhost:${srv.port}/primary-wrong-lang.vtt?as-en=1`;
      svc.probeSubdlSubtitles = async () => [];
      await svc.prefetchDefaultSubtitles(
        [{ url: brokenViOnlyUrl, language: "vi", format: "vtt" }],
        "https://vidnest.fun/movie/777126",
      );
      const normalized = svc.normalizeCandidates(
        [
          { url: brokenViOnlyUrl, language: "vi", format: "vtt" },
          { url: cleanEnUrl, language: "en", format: "vtt" },
        ],
        `http://localhost:${srv.port}`,
      );
      const viNorm = normalized.find((t) => t.language === "vi");
      const enNorm = normalized.find((t) => t.language === "en");
      expect(viNorm).toBeDefined();
      expect(enNorm).toBeDefined();
      expect(viNorm!.label).toContain("Lỗi ngôn ngữ");
      expect(viNorm!.default).toBe(false);
      expect(enNorm!.default).toBe(true);
    } finally {
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBDL_API_KEY = prevSubdlKey;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.GEMINI_API_KEY = prevGeminiKey;
      srv.stop(true);
    }
  });

  it("keeps Subdl enabled when Wyzie only returns /translate machine-translated subtitles", async () => {
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevSubdlKey = CONFIG.SUBDL_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    CONFIG.WYZIE_API_KEY = "test-wyzie-key";
    CONFIG.SUBDL_API_KEY = "test-subdl-key";
    CONFIG.SUBTITLE_AUTO_SYNC = false;

    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/888444/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/888444/v1.m3u8\n");
        }
        if (p === "/888444/v1.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\n/888444/seg0.ts\n#EXT-X-ENDLIST\n");
        }
        if (p === "/888444/en.vtt") {
          return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello world\n");
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const pageUrl = "https://vidnest.fun/movie/888444";
    const wyzieMtUrl = "https://sub.wyzie.io/translate?id=888444&tk=mt-only&target=Vietnamese";
    const subdlHumanUrl = "https://dl.subdl.com/subtitle/888444-human.zip";
    let subdlQueried = false;

    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const origPrefetch = subtitleService.prefetchDefaultSubtitles.bind(subtitleService);
    const realFetch = globalThis.fetch;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.includes("vdrk")) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      return realFetch(input, init);
    }) as typeof fetch;

    scraperEngine.collectVideo = async () => ({
      url: `http://localhost:${srv.port}/888444/master.m3u8`,
      method: "GET",
      resource_type: "xhr",
      post_data: null,
      type: "hls",
      headers: { referer: pageUrl },
      pageUrl,
      discoveredTmdbId: "888444",
      subtitles: [{ url: `http://localhost:${srv.port}/888444/en.vtt`, language: "en", format: "vtt" }],
    });
    subtitleService.probeWyzieSubtitles = async () => [
      { url: wyzieMtUrl, language: "vi", format: "srt", release: "WEB-DL" },
    ];
    subtitleService.probeSubdlSubtitles = async () => {
      subdlQueried = true;
      return [{ url: subdlHumanUrl, language: "vi", format: "srt", release: "BluRay" }];
    };
    subtitleService.prefetchDefaultSubtitles = async () => {};

    try {
      const res = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}&json=1`),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        subtitles: Array<{ language: string; url: string; rawUrl?: string; backupUrls?: string[] }>;
      };
      expect(subdlQueried).toBe(true);
      const viTracks = data.subtitles.filter((s) => s.language === "vi");
      expect(viTracks.length).toBe(1);
      const viTrack = viTracks[0]!;
      expect(viTrack.rawUrl ?? viTrack.url).toBe(subdlHumanUrl);
      expect((viTrack as { default?: boolean }).default).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeWyzieSubtitles = origWyzie;
      subtitleService.probeSubdlSubtitles = origSubdl;
      subtitleService.prefetchDefaultSubtitles = origPrefetch;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBDL_API_KEY = prevSubdlKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      srv.stop(true);
    }
  });

  it("translates English subtitles via Gemini with 503 fallback, disk caching, L4 upgrade, and synthetic Vietnamese (AI) track creation", async () => {
    const tmpCacheDir = await mkdtemp(path.join(tmpdir(), "strix-llm-sub-"));
    const prevGeminiKey = CONFIG.GEMINI_API_KEY;
    const prevModel = CONFIG.SUBTITLE_LLM_MODEL;
    const prevFallbackModel = CONFIG.SUBTITLE_LLM_FALLBACK_MODEL;
    const prevCacheDir = CONFIG.SUBTITLE_LLM_CACHE_DIR;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevSubdlKey = CONFIG.SUBDL_API_KEY;
    const realFetch = globalThis.fetch;

    CONFIG.GEMINI_API_KEY = "test-gemini-key";
    CONFIG.SUBTITLE_LLM_MODEL = "gemini-3.5-flash-lite";
    CONFIG.SUBTITLE_LLM_FALLBACK_MODEL = "gemini-2.5-flash";
    CONFIG.SUBTITLE_LLM_CACHE_DIR = tmpCacheDir;
    CONFIG.SUBTITLE_AUTO_SYNC = false;
    CONFIG.WYZIE_API_KEY = "";
    CONFIG.SUBDL_API_KEY = "";

    const sampleEnVtt =
      "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:90000\n\n" +
      "00:00:05.000 --> 00:00:07.500\n<i>♪ ♪</i>\n\n" +
      Array.from(
        { length: 22 },
        (_, i) =>
          `00:00:${String(10 + i * 2).padStart(2, "0")}.000 --> 00:00:${String(11 + i * 2).padStart(2, "0")}.500\n` +
          (i === 0 ? "<i>- Previously on The Traitors...</i>" : `- Are you coming tonight, brother line ${i + 1}?`),
      ).join("\n\n") +
      "\n\n00:01:20.000 --> 00:01:22.000\nLet us meet in the castle.\n";

    let geminiCalls = 0;
    const modelsHit: string[] = [];
    const seenSystems: string[] = [];
    const seenPrompts: string[] = [];
    const seenPayloads: Array<Record<string, string>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) {
        geminiCalls++;
        modelsHit.push(u);
        // Simulate transient 503 overload on 3.5-flash-lite attempts -> fallback model recovers cleanly
        if (u.includes("gemini-3.5-flash-lite")) {
          return new Response(JSON.stringify({ error: { code: 503, message: "High demand" } }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        const parsedBody = JSON.parse(String(init?.body || "{}")) as {
          systemInstruction?: { parts?: Array<{ text?: string }> };
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const sysText = parsedBody.systemInstruction?.parts?.[0]?.text || "";
        const rawPrompt = parsedBody.contents?.[0]?.parts?.[0]?.text || "{}";
        seenSystems.push(sysText);
        seenPrompts.push(rawPrompt);
        const jsonStart = rawPrompt.indexOf("{");
        const inputMap = JSON.parse(rawPrompt.slice(jsonStart)) as Record<string, string>;
        seenPayloads.push(inputMap);
        const outMap: Record<string, string> = {};
        for (const [k] of Object.entries(inputMap)) {
          outMap[k] =
            k === "1"
              ? "<i>- Tối nay anh có qua không\n\nVà A --> B? "
              : `- Tối nay anh có qua không, dòng ${Number(k) + 1}?`;
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(outMap) }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/999111/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n/999111/v1.m3u8\n");
        }
        if (p === "/999111/v1.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\n/999111/seg0.ts\n#EXT-X-ENDLIST\n");
        }
        if (p === "/999111/en.vtt") {
          return new Response(sampleEnVtt, { headers: { "Content-Type": "text/vtt" } });
        }
        if (p === "/999111/broken-vi.vtt") {
          return new Response(sampleEnVtt, { headers: { "Content-Type": "text/vtt" } });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const pageUrlNoVi = "https://vidnest.fun/movie/999111";
    const origCollect = scraperEngine.collectVideo.bind(scraperEngine);
    const origWyzie = subtitleService.probeWyzieSubtitles.bind(subtitleService);
    const origSubdl = subtitleService.probeSubdlSubtitles.bind(subtitleService);
    const origVdrk = subtitleService.probeVdrkSubtitleCache.bind(subtitleService);
    const origPrefetch = subtitleService.prefetchDefaultSubtitles.bind(subtitleService);

    try {
      // 1) Direct translator: preserves non-verbal cues & <i> tags, detects scene breaks, passes mediaHint, recovers from 503, caches to disk
      const r1 = await translateVttWithGemini(sampleEnVtt, {
        targetLang: "vi",
        mediaHint: "The Traitors S04E02",
      });
      expect(r1).not.toBeNull();
      expect(r1!.isPartial).toBe(false);
      expect(r1!.fromDiskCache).toBe(false);
      expect(r1!.vtt).toContain("X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:90000");
      expect(r1!.vtt).toContain("<i>♪ ♪</i>");
      expect(r1!.vtt).toContain("Tối nay anh có qua không");
      expect(r1!.vtt).toContain("<i>- Tối nay anh có qua không\nVà A → B?</i>");
      expect(assessSubtitleContentQuality(r1!.vtt, "vi").cueCount).toBe(24);
      expect(modelsHit.some((u) => u.includes("gemini-2.5-flash"))).toBe(true);
      expect(seenSystems.some((s) => s.includes("The Traitors S04E02"))).toBe(true);
      expect(seenPrompts.some((p) => p.includes("chuyển cảnh") && p.includes("23"))).toBe(true);
      expect(seenPayloads.some((m) => Object.values(m).some((v) => v.includes("<i>- Previously")))).toBe(true);

      const callsAfterFirst = geminiCalls;
      const r2 = await translateVttWithGemini(sampleEnVtt, { targetLang: "vi" });
      expect(r2).not.toBeNull();
      expect(r2!.fromDiskCache).toBe(true);
      expect(geminiCalls).toBe(callsAfterFirst);

      // 2) SubtitleService L4 upgrade: broken "vi" track upgrades via Gemini translating registered "en" track
      const svc = new SubtitleService();
      const l4Page = "https://vidnest.fun/movie/999112";
      const brokenViUrl = `http://localhost:${srv.port}/999111/broken-vi.vtt`;
      const enSourceUrl = `http://localhost:${srv.port}/999111/en.vtt`;
      svc.registerPageCandidates(l4Page, [
        { url: brokenViUrl, language: "vi", format: "vtt" },
        { url: enSourceUrl, language: "en", format: "vtt" },
      ]);
      const l4Out = await svc.getSubtitle(brokenViUrl, l4Page, undefined, undefined, "vi", true);
      expect(l4Out).toContain("Tối nay anh có qua không");

      // 3) When /scrape-video finds ONLY English subtitles and Gemini key is configured, it synthesizes "Vietnamese (AI)"
      scraperEngine.collectVideo = async () => ({
        url: `http://localhost:${srv.port}/999111/master.m3u8`,
        method: "GET",
        resource_type: "xhr",
        post_data: null,
        type: "hls",
        headers: { referer: pageUrlNoVi },
        pageUrl: pageUrlNoVi,
        subtitles: [{ url: enSourceUrl, language: "en", format: "vtt", isDefault: true }],
      });
      subtitleService.probeWyzieSubtitles = async () => [];
      subtitleService.probeSubdlSubtitles = async () => [];
      subtitleService.probeVdrkSubtitleCache = async () => [];
      subtitleService.prefetchDefaultSubtitles = async () => {};

      const scrapeRes = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrlNoVi)}&json=1`),
      );
      expect(scrapeRes.status).toBe(200);
      const scrapeJson = (await scrapeRes.json()) as {
        subtitles: Array<{ language: string; label: string; rawUrl?: string; url: string; default?: boolean }>;
      };
      const aiTrack = scrapeJson.subtitles.find((s) => s.language === "vi");
      expect(aiTrack).toBeDefined();
      expect(aiTrack!.label).toBe("Vietnamese (AI)");
      expect(aiTrack!.default).toBe(true);
      expect(isLlmSubtitleUrl(aiTrack!.rawUrl ?? aiTrack!.url)).toBe(true);

      // Verify HLS master playlist marks the AI subtitle track with segmented=1
      const m3u8Res = await app.handle(
        new Request(`http://localhost/scrape-video/master.m3u8?url=${encodeURIComponent(pageUrlNoVi)}`),
      );
      expect(m3u8Res.status).toBe(200);
      const m3u8Text = await m3u8Res.text();
      expect(m3u8Text).toContain("segmented=1");
    } finally {
      globalThis.fetch = realFetch;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeWyzieSubtitles = origWyzie;
      subtitleService.probeSubdlSubtitles = origSubdl;
      subtitleService.probeVdrkSubtitleCache = origVdrk;
      subtitleService.prefetchDefaultSubtitles = origPrefetch;
      videoScraperService.invalidateCache(pageUrlNoVi);
      scraperService.invalidateCache(pageUrlNoVi);
      CONFIG.GEMINI_API_KEY = prevGeminiKey;
      CONFIG.SUBTITLE_LLM_MODEL = prevModel;
      CONFIG.SUBTITLE_LLM_FALLBACK_MODEL = prevFallbackModel;
      CONFIG.SUBTITLE_LLM_CACHE_DIR = prevCacheDir;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBDL_API_KEY = prevSubdlKey;
      srv.stop(true);
      await rm(tmpCacheDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("aligns batches to scene pauses, injects 1-pass global glossary, rotates 429 keys, inherits AI track sync, and guards quiet seg-0", async () => {
    // 1) Scene-boundary chunking breaks right at a >=2.5s scene silence around cue #25
    const mockCues = Array.from({ length: 240 }, (_, i) => {
      const start = i < 25 ? i * 2 : 80 + (i - 25) * 2; // +30s silence gap between cue 24 and cue 25
      return {
        startSec: start,
        endSec: start + 1.5,
        textStartLine: i,
        textEndLine: i + 1,
        rawText: `Line ${i}`,
        modelText: `Line ${i}`,
        plainText: i === 24 ? "End scene." : `Line ${i}.`,
        skip: false,
      };
    });
    const idxAll = mockCues.map((_, i) => i);
    const sceneBatches = splitIntoSceneBatches(mockCues, idxAll);
    expect(sceneBatches[0]!.length).toBe(25);
    // Remaining 215 cues (> max 110) splits cleanly into ~90 + ~90 + ~35 = 4 batches total.
    expect(sceneBatches.length).toBe(4);

    // 2) Global glossary + multi-key 429 rotation
    const tmpDir = await mkdtemp(path.join(tmpdir(), "strix-v3-llm-"));
    const prevGeminiKey = CONFIG.GEMINI_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const realFetch = globalThis.fetch;

    const longVtt =
      "WEBVTT\n\n" +
      Array.from({ length: 80 }, (_, i) => {
        const s = (i < 42 ? i * 2 : 100 + (i - 42) * 2);
        const fmt = (sec: number) => {
          const whole = Math.floor(sec);
          const ms = Math.round((sec - whole) * 1000);
          const h = String(Math.floor(whole / 3600)).padStart(2, "0");
          const m = String(Math.floor((whole % 3600) / 60)).padStart(2, "0");
          const ss = String(whole % 60).padStart(2, "0");
          return `${h}:${m}:${ss}.${String(ms).padStart(3, "0")}`;
        };
        return `${fmt(s)} --> ${fmt(s + 1.5)}\nLine dialogue with Alan line ${i}`;
      }).join("\n\n") +
      "\n";

    const seenKeys: string[] = [];
    const phase2Prompts: string[] = [];
    let glossaryCalled = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) {
        const hdrs = new Headers(init?.headers);
        const usedKey = hdrs.get("x-goog-api-key") || "";
        seenKeys.push(usedKey);
        if (usedKey === "bad-429-key") {
          return new Response(JSON.stringify({ error: { code: 429, message: "Rate limit" } }), {
            status: 429,
            headers: { "Content-Type": "application/json" },
          });
        }
        const body = JSON.parse(String(init?.body || "{}")) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const prompt = body.contents?.[0]?.parts?.[0]?.text || "";
        if (prompt.includes("sổ tay ngắn gọn")) {
          glossaryCalled = true;
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          tone: "Hài hước thân mật",
                          characters: ["Alan: tôi/cậu"],
                          terms: ["Castle: Lâu đài"],
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (prompt.includes("Sổ tay nhân vật")) {
          phase2Prompts.push(prompt);
        }
        const jsonStart = prompt.indexOf("{");
        const inputMap = JSON.parse(prompt.slice(jsonStart)) as Record<string, string>;
        const outMap: Record<string, string> = {};
        for (const k of Object.keys(inputMap)) {
          outMap[k] = `Anh vừa nói câu số ${Number(k) + 1} đấy.`;
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(outMap) }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      const v3Res = await translateVttWithGemini(longVtt, {
        apiKey: "bad-429-key,good-backup-key",
        cacheDir: tmpDir,
        targetLang: "vi",
        waitBudgetMs: 10_000,
      });
      expect(v3Res).not.toBeNull();
      expect(glossaryCalled).toBe(true);
      expect(seenKeys).toContain("bad-429-key");
      expect(seenKeys).toContain("good-backup-key");
      expect(phase2Prompts.some((p) => p.includes("Hài hước thân mật") && p.includes("Castle: Lâu đài"))).toBe(true);

      // 3) Sync inheritance: AI subtitle inherits offset calibrated on its source Wyzie EN track
      const srvSync = Bun.serve({
        port: 0,
        fetch(req) {
          const p = new URL(req.url).pathname;
          if (p === "/ref.vtt") {
            return new Response(
              "WEBVTT\n\n" +
                Array.from({ length: 30 }, (_, i) => {
                  const s = 10 + i * 20;
                  const fmt = (sec: number) =>
                    `00:${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}.000`;
                  return `${fmt(s)} --> ${fmt(s + 2)}\nRef line ${i}`;
                }).join("\n\n") +
                "\n",
            );
          }
          if (p === "/quiet-intro.vtt") {
            return new Response("WEBVTT\n\n00:01:15.000 --> 00:01:17.000\nLate speech line\n");
          }
          return new Response("Not Found", { status: 404 });
        },
      });
      try {
        const svc = new SubtitleService();
        CONFIG.SUBTITLE_AUTO_SYNC = true;
        CONFIG.GEMINI_API_KEY = "good-backup-key";
        const wyzieEnUrl = "https://sub.wyzie.io/c/en-shifted-4s/en.srt?id=555777&lang=en";
        const refUrl = `http://localhost:${srvSync.port}/ref.vtt`;
        const shiftedEnSrt = Array.from({ length: 30 }, (_, i) => {
          const s = 14 + i * 20; // +4s offset vs ref
          const fmt = (sec: number) =>
            `00:${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")},000`;
          return `${i + 1}\n${fmt(s)} --> ${fmt(s + 2)}\nEnglish line ${i}`;
        }).join("\n\n");
        svc.subCache.set(wyzieEnUrl, `WEBVTT\n\n${shiftedEnSrt.replace(/,/g, ".")}\n`, 60_000);
        const aiUrl = buildLlmSubtitleUrl(wyzieEnUrl, "vi");
        const scope = "https://vidnest.fun/movie/555777";

        await svc.calibrateWyzieSubtitles(
          [
            { url: refUrl, language: "en", format: "vtt" },
            { url: wyzieEnUrl, language: "en", format: "srt" },
          ],
          scope,
          { audioSyncMode: "off" },
        );
        expect(svc.hasSubtitleSync(aiUrl, scope)).toBe(true);
        const syncedAi = await svc.getSubtitle(aiUrl, scope, undefined, undefined, "vi", true);
        expect(syncedAi).toContain("00:00:10.000 --> 00:00:12.000");

        // 4) seg-0 empty quiet intro guard prevents track deactivation on segmented playlists
        const quietUrl = `http://localhost:${srvSync.port}/quiet-intro.vtt`;
        const seg0Res = await app.handle(
          new Request(
            `http://localhost/proxy-sub/seg-0.vtt?url=${encodeURIComponent(quietUrl)}&start=0&end=60`,
          ),
        );
        expect(seg0Res.status).toBe(200);
        const seg0Body = await seg0Res.text();
        expect(seg0Body).toContain("-->");
        expect(seg0Body).toContain("\u200B");
      } finally {
        srvSync.stop(true);
      }
    } finally {
      globalThis.fetch = realFetch;
      CONFIG.GEMINI_API_KEY = prevGeminiKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("retries glossary on primary model across keys, guards 98% disk cache, enriches TMDB mediaHint, and serves non-stale segmented snapshots", async () => {
    clearTmdbMediaHintCache();
    const tmpDir = await mkdtemp(path.join(tmpdir(), "strix-v4-llm-"));
    const prevGeminiKey = CONFIG.GEMINI_API_KEY;
    const prevTmdbKey = CONFIG.TMDB_API_KEY;
    const prevModel = CONFIG.SUBTITLE_LLM_MODEL;
    const prevFallbackModel = CONFIG.SUBTITLE_LLM_FALLBACK_MODEL;
    const realFetch = globalThis.fetch;

    const makeFmt = (sec: number) => {
      const whole = Math.floor(sec);
      const ms = Math.round((sec - whole) * 1000);
      const h = String(Math.floor(whole / 3600)).padStart(2, "0");
      const m = String(Math.floor((whole % 3600) / 60)).padStart(2, "0");
      const ss = String(whole % 60).padStart(2, "0");
      return `${h}:${m}:${ss}.${String(ms).padStart(3, "0")}`;
    };

    // 90 cues spaced by 2s (0..180s): seg-0 [0..60] falls inside Batch 0 (~45 cues), seg-2 [120..180] in Phase 2.
    const vtt90 =
      "WEBVTT\n\n" +
      Array.from({ length: 90 }, (_, i) => {
        const s = i * 2;
        return `${makeFmt(s)} --> ${makeFmt(s + 1.5)}\nOriginal dialogue line ${i}`;
      }).join("\n\n") +
      "\n";

    try {
      CONFIG.TMDB_API_KEY = "tmdb-test-v3-key";
      CONFIG.SUBTITLE_LLM_MODEL = "gemini-3.5-flash-lite";
      CONFIG.SUBTITLE_LLM_FALLBACK_MODEL = "gemini-2.5-flash";

      const glossaryModelsTried: string[] = [];
      const seenSystemPrompts: string[] = [];
      let omitFractionMode = true;
      let phase2DelayMs = 0;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = typeof input === "string" ? input : input.toString();
        if (u.startsWith("https://api.themoviedb.org/3/tv/215943")) {
          expect(u).toContain("api_key=tmdb-test-v3-key");
          return new Response(
            JSON.stringify({
              name: "The Traitors",
              first_air_date: "2023-01-12",
              genres: [{ name: "Reality" }, { name: "Mystery" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) {
          const hdrs = new Headers(init?.headers);
          const usedKey = hdrs.get("x-goog-api-key") || "";
          const modelMatch = /models\/([^:]+):generateContent/.exec(u);
          const model = modelMatch?.[1] || "";
          const body = JSON.parse(String(init?.body || "{}")) as {
            systemInstruction?: { parts?: Array<{ text?: string }> };
            contents?: Array<{ parts?: Array<{ text?: string }> }>;
          };
          const prompt = body.contents?.[0]?.parts?.[0]?.text || "";
          if (body.systemInstruction?.parts?.[0]?.text) {
            seenSystemPrompts.push(body.systemInstruction.parts[0].text);
          }

          if (prompt.includes("sổ tay ngắn gọn")) {
            glossaryModelsTried.push(`${model}:${usedKey}`);
            if (usedKey.startsWith("bad-429")) {
              return new Response(JSON.stringify({ error: { code: 429 } }), {
                status: 429,
                headers: { "Content-Type": "application/json" },
              });
            }
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            tone: "Kịch tính",
                            characters: ["Host: tôi/các bạn"],
                            terms: ["Traitors: Kẻ Phản Bội"],
                          }),
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }

          if (usedKey.startsWith("bad-429")) {
            return new Response(JSON.stringify({ error: { code: 429 } }), {
              status: 429,
              headers: { "Content-Type": "application/json" },
            });
          }

          const jsonStart = prompt.indexOf("{");
          const inputMap = JSON.parse(prompt.slice(jsonStart)) as Record<string, string>;
          const keys = Object.keys(inputMap);
          const isPhase2OrLater = prompt.includes("Sổ tay nhân vật");
          if (isPhase2OrLater && phase2DelayMs > 0) {
            await new Promise((r) => setTimeout(r, phase2DelayMs));
          }

          const outMap: Record<string, string> = {};
          keys.forEach((k, idx) => {
            // In omitFractionMode, drop ~10% of cues even during recovery so ratio ends at ~90% (<98%)
            if (omitFractionMode && Number(k) % 10 === 9) return;
            if (!omitFractionMode && isPhase2OrLater && keys.length > 40 && idx < 3) {
              // Simulate transient omission on large batch so Phase 3 small recovery rescues it cleanly
              return;
            }
            outMap[k] = `Câu thoại Việt hóa số ${Number(k) + 1}.`;
          });
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify(outMap) }] } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return realFetch(input, init);
      }) as typeof fetch;

      // 1) Under 98% threshold (~90% translated) must NOT write persistent disk cache
      const underThreshold = await translateVttWithGemini(vtt90, {
        apiKey: "good-key",
        cacheDir: tmpDir,
        targetLang: "vi",
        waitBudgetMs: 10_000,
      });
      expect(underThreshold).not.toBeNull();
      expect(underThreshold!.isPartial).toBe(true);
      expect((await readdir(tmpDir)).filter((f) => f.endsWith(".vtt"))).toEqual([]);

      // 2) Glossary rotates 429 key staying on primaryModel + Phase 3 rescues 100% -> disk=true
      //    + segmentRange early-wakeup for seg-0 & non-stale join for seg-2
      clearTmdbMediaHintCache();
      omitFractionMode = false;
      phase2DelayMs = 220;
      const vtt90Segmented =
        vtt90 + "\n00:03:02.000 --> 00:03:04.000\nBonus unique closing line\n";

      let resolveFullReady!: () => void;
      const fullReadyDone = new Promise<void>((r) => {
        resolveFullReady = r;
      });
      const pSeg0 = translateVttWithGemini(vtt90Segmented, {
        apiKey: "bad-429-first,bad-429-key,good-backup-key",
        cacheDir: tmpDir,
        targetLang: "vi",
        waitBudgetMs: 8_000,
        segmentRange: { startSec: 0, endSec: 60 },
        onFullReady: () => resolveFullReady(),
      });
      // Give job microtask a tick to create inFlightJobs, then join with seg-2 [120..184]
      await new Promise((r) => setTimeout(r, 40));
      const pSeg2 = translateVttWithGemini(vtt90Segmented, {
        apiKey: "bad-429-first,bad-429-key,good-backup-key",
        cacheDir: tmpDir,
        targetLang: "vi",
        waitBudgetMs: 2_500,
        segmentRange: { startSec: 120, endSec: 184 },
      });

      const [resSeg0, resSeg2] = await Promise.all([pSeg0, pSeg2]);
      expect(resSeg0).not.toBeNull();
      expect(resSeg0!.segmentComplete).toBe(true);
      expect(resSeg0!.vtt).toContain("Câu thoại Việt hóa số 1.");
      expect(resSeg2).not.toBeNull();
      expect(resSeg2!.vtt).toContain("Câu thoại Việt hóa số 91.");
      expect(glossaryModelsTried).toContain("gemini-3.5-flash-lite:bad-429-key");
      expect(glossaryModelsTried).toContain("gemini-3.5-flash-lite:good-backup-key");

      // Wait for Phase 3 small recovery + disk cache write at 100% completion
      await fullReadyDone;
      const cachedFiles = await readdir(tmpDir);
      expect(cachedFiles.some((f) => f.endsWith(".vtt"))).toBe(true);

      // 3) TMDB enrichment injects exact show name, year & genres into SubtitleService mediaHint
      const tmdbHint = await fetchTmdbMediaHint({ kind: "tv", tmdbId: "215943" });
      expect(tmdbHint).toBe("The Traitors (2023) [Reality, Mystery]");

      const svcTmdb = new SubtitleService();
      CONFIG.GEMINI_API_KEY = "good-backup-key";
      const page215943 = "https://vidnest.fun/tv/215943/4/2";
      const srcEnUrl = "https://sub.wyzie.io/c/215943-en.srt?id=215943&lang=en";
      svcTmdb.subCache.set(srcEnUrl, vtt90.slice(0, 800), 60_000);
      svcTmdb.registerPageCandidates(page215943, [
        { url: srcEnUrl, language: "en", format: "vtt" },
      ]);
      const aiUrl = buildLlmSubtitleUrl(srcEnUrl, "vi");
      const outTmdb = await svcTmdb.getSubtitle(aiUrl, page215943, undefined, undefined, "vi", true);
      expect(outTmdb).toContain("Câu thoại Việt hóa số 1.");
      expect(
        seenSystemPrompts.some(
          (p) => p.includes("The Traitors (2023) [Reality, Mystery]") && p.includes("S04E02"),
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
      CONFIG.GEMINI_API_KEY = prevGeminiKey;
      CONFIG.TMDB_API_KEY = prevTmdbKey;
      CONFIG.SUBTITLE_LLM_MODEL = prevModel;
      CONFIG.SUBTITLE_LLM_FALLBACK_MODEL = prevFallbackModel;
      clearTmdbMediaHintCache();
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("overrides Wyzie /translate machine subtitles with Vietnamese (AI) and unblocks Load-1 seg-0 during prefetch", async () => {
    clearTmdbMediaHintCache();
    const prevGeminiKey = CONFIG.GEMINI_API_KEY;
    const prevTmdbKey = CONFIG.TMDB_API_KEY;
    const prevWyzieKey = CONFIG.WYZIE_API_KEY;
    const prevSubdlKey = CONFIG.SUBDL_API_KEY;
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const realFetch = globalThis.fetch;
    const origCollect = scraperEngine.collectVideo;
    const origWyzie = subtitleService.probeWyzieSubtitles;
    const origSubdl = subtitleService.probeSubdlSubtitles;
    const origVdrk = subtitleService.probeVdrkSubtitleCache;
    const origPrefetch = subtitleService.prefetchDefaultSubtitles;

    const pageUrl = "https://player.cinezo.live/embed/tv/215943001/4/2";
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/master.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\n/v1.m3u8\n");
        }
        if (p === "/v1.m3u8") {
          return new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\n/seg.ts\n#EXT-X-ENDLIST\n");
        }
        if (p === "/seg.ts") {
          return new Response(new Uint8Array([0x47, 0x40, 0x00, 0x10]).buffer);
        }
        if (p === "/en.vtt") {
          return new Response(
            "WEBVTT\n\n" +
              Array.from({ length: 85 }, (_, i) => {
                const s = i * 2;
                const fmt = (sec: number) => {
                  const whole = Math.floor(sec);
                  const ms = Math.round((sec - whole) * 1000);
                  return `00:${String(Math.floor(whole / 60)).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
                };
                return `${fmt(s)} --> ${fmt(s + 1.5)}\nEnglish dialogue cue ${i + 1}`;
              }).join("\n\n") +
              "\n",
          );
        }
        if (p === "/translate") {
          return new Response(
            "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nDịch máy của Wyzie\n",
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const wyzieMtUrl = `http://localhost:${srv.port}/translate?id=215943001&season=4&episode=2&tk=abc`;
    const enUrl = `http://localhost:${srv.port}/en.vtt`;

    try {
      CONFIG.GEMINI_API_KEY = "test-mt-override-key";
      CONFIG.TMDB_API_KEY = "";
      CONFIG.WYZIE_API_KEY = "wyzie-key";
      CONFIG.SUBDL_API_KEY = "";
      CONFIG.SUBTITLE_AUTO_SYNC = false;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = typeof input === "string" ? input : input.toString();
        if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) {
          const body = JSON.parse(String(init?.body || "{}")) as {
            contents?: Array<{ parts?: Array<{ text?: string }> }>;
          };
          const prompt = body.contents?.[0]?.parts?.[0]?.text || "";
          if (prompt.includes("sổ tay ngắn gọn")) {
            return new Response(
              JSON.stringify({
                candidates: [{ content: { parts: [{ text: JSON.stringify({ tone: "Kịch tính", characters: [], terms: [] }) }] } }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          const isPhase2 = prompt.includes("Sổ tay nhân vật");
          if (isPhase2) {
            // Simulate slow background Phase 2: seg-0 [0..60s] must NOT wait for Phase 2 or 7s timeout!
            await new Promise((r) => setTimeout(r, 600));
          }
          const jsonStart = prompt.indexOf("{");
          const inputMap = JSON.parse(prompt.slice(jsonStart)) as Record<string, string>;
          const outMap: Record<string, string> = {};
          for (const k of Object.keys(inputMap)) {
            outMap[k] = `Bản dịch Gemini số ${Number(k) + 1}`;
          }
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify(outMap) }] } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return realFetch(input, init);
      }) as typeof fetch;

      scraperEngine.collectVideo = async () => ({
        url: `http://localhost:${srv.port}/master.m3u8`,
        method: "GET",
        resource_type: "xhr",
        post_data: null,
        type: "hls",
        headers: { referer: pageUrl },
        pageUrl,
        discoveredTmdbId: "215943001",
      });
      subtitleService.probeWyzieSubtitles = async () => [
        { url: enUrl, language: "en", format: "vtt" },
        { url: wyzieMtUrl, language: "vi", format: "srt" },
      ];
      subtitleService.probeSubdlSubtitles = async () => [];
      subtitleService.probeVdrkSubtitleCache = async () => [];

      const res = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}&json=1`),
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        subtitles: Array<{ label: string; language: string; rawUrl?: string; url: string; default?: boolean }>;
      };
      const viTracks = data.subtitles.filter((s) => s.language === "vi");
      expect(viTracks.length).toBe(1);
      expect(viTracks[0]!.label).toBe("Vietnamese (AI)");
      expect(viTracks[0]!.default).toBe(true);
      const aiUrl = viTracks[0]!.rawUrl ?? viTracks[0]!.url;
      expect(isLlmSubtitleUrl(aiUrl)).toBe(true);

      // Concurrent Load-1 request for seg-0 while prefetch is active finishes well under 400ms (never 7s)
      const t0 = Date.now();
      const seg0Res = await app.handle(
        new Request(
          `http://localhost/proxy-sub/seg-0.vtt?url=${encodeURIComponent(aiUrl)}&referer=${encodeURIComponent(pageUrl)}&lang=vi&start=0&end=60`,
        ),
      );
      const seg0Ms = Date.now() - t0;
      expect(seg0Res.status).toBe(200);
      const seg0Text = await seg0Res.text();
      expect(seg0Text).toContain("Bản dịch Gemini số 1");
      expect(seg0Ms).toBeLessThan(400);
    } finally {
      globalThis.fetch = realFetch;
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeWyzieSubtitles = origWyzie;
      subtitleService.probeSubdlSubtitles = origSubdl;
      subtitleService.probeVdrkSubtitleCache = origVdrk;
      subtitleService.prefetchDefaultSubtitles = origPrefetch;
      CONFIG.GEMINI_API_KEY = prevGeminiKey;
      CONFIG.TMDB_API_KEY = prevTmdbKey;
      CONFIG.WYZIE_API_KEY = prevWyzieKey;
      CONFIG.SUBDL_API_KEY = prevSubdlKey;
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      clearTmdbMediaHintCache();
      srv.stop(true);
    }
  });

  it("prioritizes mid-episode seeks immediately in Phase 1 and Phase 2 queue", async () => {
    clearTmdbMediaHintCache();
    const realFetch = globalThis.fetch;

    const makeFmt = (sec: number) => {
      const whole = Math.floor(sec);
      const ms = Math.round((sec - whole) * 1000);
      const h = String(Math.floor(whole / 3600)).padStart(2, "0");
      const m = String(Math.floor((whole % 3600) / 60)).padStart(2, "0");
      const ss = String(whole % 60).padStart(2, "0");
      return `${h}:${m}:${ss}.${String(ms).padStart(3, "0")}`;
    };

    // 450 cues (~900s = 15 min) => ~4-5 scene batches
    const vttLong =
      "WEBVTT\n\n" +
      Array.from({ length: 450 }, (_, i) => {
        const s = i * 2;
        return `${makeFmt(s)} --> ${makeFmt(s + 1.5)}\nLong dialogue cue ${i + 1}`;
      }).join("\n\n") +
      "\n";

    const batchOrder: number[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) {
        const body = JSON.parse(String(init?.body || "{}")) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const prompt = body.contents?.[0]?.parts?.[0]?.text || "";
        if (prompt.includes("sổ tay ngắn gọn")) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify({ tone: "Hành động", characters: [], terms: [] }) }] } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const jsonStart = prompt.indexOf("{");
        const inputMap = JSON.parse(prompt.slice(jsonStart)) as Record<string, string>;
        const firstIdx = Math.min(...Object.keys(inputMap).map(Number));
        batchOrder.push(firstIdx);
        await new Promise((r) => setTimeout(r, 80));
        const outMap: Record<string, string> = {};
        for (const k of Object.keys(inputMap)) {
          outMap[k] = `Phụ đề giữa tập số ${Number(k) + 1}`;
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(outMap) }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      // 1) Cold seek straight to ~13m (780..840s -> cue indices 390..420) executes in Phase 1 immediately
      let resolveColdSeekFull!: () => void;
      const coldSeekDone = new Promise<void>((r) => {
        resolveColdSeekFull = r;
      });
      const resMid = await translateVttWithGemini(vttLong, {
        apiKey: "seek-key-1",
        cacheDir: "",
        targetLang: "vi",
        waitBudgetMs: 12_000,
        segmentRange: { startSec: 780, endSec: 840 },
        onFullReady: () => resolveColdSeekFull(),
      });
      expect(resMid).not.toBeNull();
      expect(resMid!.segmentComplete).toBe(true);
      expect(resMid!.vtt).toContain("Phụ đề giữa tập số 400");
      // The very first 2 batches started at t=0 must be Batch 0 (idx 0) and the mid-episode seek batch (>250),
      // jumping straight over earlier Phase 2 batches (~31..250)!
      expect(batchOrder.slice(0, 2).some((idx) => idx >= 250)).toBe(true);
      await coldSeekDone;
    } finally {
      globalThis.fetch = realFetch;
      clearTmdbMediaHintCache();
    }
  });

  it("supports lazy lookahead buffering under 15 RPM, fast opening timeout failover, and completed-batch release", async () => {
    clearTmdbMediaHintCache();
    const realFetch = globalThis.fetch;
    const prevOpenTimeout = TIMEOUTS.SUBTITLE.LLM_OPENING_BATCH_MS;

    const makeFmt = (sec: number) => {
      const whole = Math.floor(sec);
      const ms = Math.round((sec - whole) * 1000);
      const h = String(Math.floor(whole / 3600)).padStart(2, "0");
      const m = String(Math.floor((whole % 3600) / 60)).padStart(2, "0");
      const ss = String(whole % 60).padStart(2, "0");
      return `${h}:${m}:${ss}.${String(ms).padStart(3, "0")}`;
    };

    // 500 cues (~1000s => ~6 scene batches)
    const vttLazy =
      "WEBVTT\n\n" +
      Array.from({ length: 500 }, (_, i) => {
        const s = i * 2;
        return `${makeFmt(s)} --> ${makeFmt(s + 1.5)}\nLazy dialogue line ${i + 1}`;
      }).join("\n\n") +
      "\n";

    let batchCalls = 0;
    const keysTriedOnOpen: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) {
        const hdrs = new Headers(init?.headers);
        const usedKey = hdrs.get("x-goog-api-key") || "";
        const body = JSON.parse(String(init?.body || "{}")) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const prompt = body.contents?.[0]?.parts?.[0]?.text || "";
        if (prompt.includes("sổ tay ngắn gọn")) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify({ tone: "Hài hước", characters: [], terms: [] }) }] } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        batchCalls++;
        const jsonStart = prompt.indexOf("{");
        const inputMap = JSON.parse(prompt.slice(jsonStart)) as Record<string, string>;
        const keys = Object.keys(inputMap);

        // Simulate slow stalled socket on slow-key-1 during opening Batch 0 to test LLM_OPENING_BATCH_MS failover
        if (usedKey === "slow-key-1" && keys.includes("0")) {
          keysTriedOnOpen.push(usedKey);
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 1_500);
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new DOMException("Aborted", "AbortError"));
            }, { once: true });
          });
        }
        if (keys.includes("0")) keysTriedOnOpen.push(usedKey);

        const outMap: Record<string, string> = {};
        for (const k of keys) {
          // Permanently omit cue #450 even during recovery so completedBatches release is exercised
          if (k === "450") continue;
          outMap[k] = `Phụ đề lazy dòng ${Number(k) + 1}`;
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(outMap) }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      (TIMEOUTS.SUBTITLE as { LLM_OPENING_BATCH_MS: number }).LLM_OPENING_BATCH_MS = 120;

      // 1) Open seg-0 [0..60s] with lazyLookahead: true -> slow-key-1 fails over in ~120ms to fast-key-2;
      //    only Batch 0 + Batch 1 (lookahead buffer) translate and then worker pauses idle!
      let fullResolved = false;
      const seg0 = await translateVttWithGemini(vttLazy, {
        apiKey: "slow-key-1,fast-key-2",
        cacheDir: "",
        targetLang: "vi",
        waitBudgetMs: 8_000,
        segmentRange: { startSec: 0, endSec: 60 },
        lazyLookahead: true,
        onFullReady: () => {
          fullResolved = true;
        },
      });
      expect(seg0).not.toBeNull();
      expect(seg0!.isPartial).toBe(true);
      expect(seg0!.segmentComplete).toBe(true);
      expect(seg0!.vtt).toContain("Phụ đề lazy dòng 1");
      expect(keysTriedOnOpen).toContain("slow-key-1");
      expect(keysTriedOnOpen).toContain("fast-key-2");

      // Wait 120ms: lazy mode MUST pause after Batch 0 + 1 lookahead batch (<< 6 total batches)
      await new Promise((r) => setTimeout(r, 120));
      expect(batchCalls).toBeLessThanOrEqual(4);
      expect(fullResolved).toBe(false);

      // 2) Jump to minute 15 (900..960s containing stubborn omitted cue #450):
      //    completedBatches releases immediately (<250ms) instead of hanging up to 10s!
      const tSeek = Date.now();
      const segFar = await translateVttWithGemini(vttLazy, {
        apiKey: "fast-key-2",
        cacheDir: "",
        targetLang: "vi",
        waitBudgetMs: 10_000,
        segmentRange: { startSec: 900, endSec: 960 },
        lazyLookahead: true,
      });
      expect(Date.now() - tSeek).toBeLessThan(800);
      expect(segFar).not.toBeNull();
      expect(segFar!.segmentComplete).toBe(true);
      expect(segFar!.vtt).toContain("Phụ đề lazy dòng 460");
      expect(fullResolved).toBe(false);

      // 3) Calling without segmentRange triggers wakeAll() and completes the remaining untouched batches
      const eagerFull = await translateVttWithGemini(vttLazy, {
        apiKey: "fast-key-2",
        cacheDir: "",
        targetLang: "vi",
        waitBudgetMs: 10_000,
      });
      expect(eagerFull).not.toBeNull();
      expect(eagerFull!.vtt).toContain("Phụ đề lazy dòng 200");
      expect(fullResolved).toBe(true);
    } finally {
      (TIMEOUTS.SUBTITLE as { LLM_OPENING_BATCH_MS: number }).LLM_OPENING_BATCH_MS = prevOpenTimeout;
      globalThis.fetch = realFetch;
      clearTmdbMediaHintCache();
    }
  });

  it("preempts busy lookahead batch for urgent mid-episode seeks with fast timeout failover, and resumes from partial disk checkpoints", async () => {
    clearTmdbMediaHintCache();
    const tmpDir = await mkdtemp(path.join(tmpdir(), "strix-partial-cp-"));
    const realFetch = globalThis.fetch;
    const prevUrgentTimeout = TIMEOUTS.SUBTITLE.LLM_URGENT_BATCH_MS;
    const prevLazyIdle = TIMEOUTS.SUBTITLE.LLM_LAZY_IDLE_MS;

    const makeFmt = (sec: number) => {
      const whole = Math.floor(sec);
      const ms = Math.round((sec - whole) * 1000);
      const h = String(Math.floor(whole / 3600)).padStart(2, "0");
      const m = String(Math.floor((whole % 3600) / 60)).padStart(2, "0");
      const ss = String(whole % 60).padStart(2, "0");
      return `${h}:${m}:${ss}.${String(ms).padStart(3, "0")}`;
    };

    const vttCp =
      "WEBVTT\n\n" +
      Array.from({ length: 420 }, (_, i) => {
        const s = i * 2;
        return `${makeFmt(s)} --> ${makeFmt(s + 1.5)}\nCheckpoint dialogue line ${i + 1}`;
      }).join("\n\n") +
      "\n";

    let slowLookaheadDoneAt = 0;
    let urgentSeekDoneAt = 0;
    const keysTriedOnUrgent: string[] = [];
    const seenBatchStarts: number[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) {
        const hdrs = new Headers(init?.headers);
        const usedKey = hdrs.get("x-goog-api-key") || "";
        const body = JSON.parse(String(init?.body || "{}")) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const prompt = body.contents?.[0]?.parts?.[0]?.text || "";
        if (prompt.includes("sổ tay ngắn gọn")) {
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify({ tone: "Hành động", characters: [], terms: [] }) }] } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const jsonStart = prompt.indexOf("{");
        const inputMap = JSON.parse(prompt.slice(jsonStart)) as Record<string, string>;
        const keys = Object.keys(inputMap);
        const firstIdx = Math.min(...keys.map(Number));
        seenBatchStarts.push(firstIdx);

        // Simulate slow Batch 1 lookahead (350ms) while urgent seek to Batch 4+ (cue >= 250) arrives
        if (firstIdx >= 25 && firstIdx < 120) {
          await new Promise((r) => setTimeout(r, 350));
          slowLookaheadDoneAt = Date.now();
        }
        if (firstIdx >= 250) {
          keysTriedOnUrgent.push(usedKey);
          if (usedKey === "slow-urgent-1") {
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, 1_500);
              init?.signal?.addEventListener("abort", () => {
                clearTimeout(t);
                reject(new DOMException("Aborted", "AbortError"));
              }, { once: true });
            });
          }
          urgentSeekDoneAt = Date.now();
        }

        const outMap: Record<string, string> = {};
        for (const k of keys) {
          outMap[k] = `Đã dịch checkpoint câu ${Number(k) + 1}`;
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(outMap) }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      (TIMEOUTS.SUBTITLE as { LLM_URGENT_BATCH_MS: number }).LLM_URGENT_BATCH_MS = 100;
      (TIMEOUTS.SUBTITLE as { LLM_LAZY_IDLE_MS: number }).LLM_LAZY_IDLE_MS = 250;

      // 1) Open seg-0 (Batch 0 fast, Batch 1 lookahead takes 350ms). While Batch 1 is still running at 50ms,
      //    jump to [700..760s] -> urgent slot preempts AND fails over in 100ms, finishing BEFORE Batch 1 (350ms)!
      const seg0Res = await translateVttWithGemini(vttCp, {
        apiKey: "slow-urgent-1,fast-urgent-2",
        cacheDir: tmpDir,
        targetLang: "vi",
        waitBudgetMs: 8_000,
        segmentRange: { startSec: 0, endSec: 60 },
        lazyLookahead: true,
      });
      expect(seg0Res).not.toBeNull();
      await new Promise((r) => setTimeout(r, 40));

      const seekRes = await translateVttWithGemini(vttCp, {
        apiKey: "slow-urgent-1,fast-urgent-2",
        cacheDir: tmpDir,
        targetLang: "vi",
        waitBudgetMs: 8_000,
        segmentRange: { startSec: 700, endSec: 760 },
        lazyLookahead: true,
      });
      expect(seekRes).not.toBeNull();
      expect(seekRes!.segmentComplete).toBe(true);
      expect(seekRes!.vtt).toContain("Đã dịch checkpoint câu 360");
      expect(keysTriedOnUrgent).toContain("slow-urgent-1");
      expect(keysTriedOnUrgent).toContain("fast-urgent-2");
      expect(urgentSeekDoneAt).toBeGreaterThan(0);
      if (slowLookaheadDoneAt > 0) {
        expect(urgentSeekDoneAt).toBeLessThan(slowLookaheadDoneAt);
      }

      // 2) Wait past lazy idle timeout (~250ms after Batch 1 finishes at ~350ms) so inFlightJobs clears -> .partial.json persists
      await new Promise((r) => setTimeout(r, 700));
      const filesMid = await readdir(tmpDir);
      expect(filesMid.some((f) => f.endsWith(".partial.json"))).toBe(true);
      expect(filesMid.some((f) => f.endsWith(".vtt"))).toBe(false);

      // 3) Resume after restart/idle: seg-0 hydrates directly from .partial.json with 0 new Gemini calls!
      const callsBeforeResume = seenBatchStarts.length;
      const resumedSeg0 = await translateVttWithGemini(vttCp, {
        apiKey: "fast-urgent-2",
        cacheDir: tmpDir,
        targetLang: "vi",
        waitBudgetMs: 8_000,
        segmentRange: { startSec: 0, endSec: 60 },
        lazyLookahead: true,
      });
      expect(resumedSeg0).not.toBeNull();
      expect(resumedSeg0!.vtt).toContain("Đã dịch checkpoint câu 1");
      // Batch 0 and Batch 1 were already hydrated from checkpoint -> never re-requested!
      expect(seenBatchStarts.slice(callsBeforeResume).some((idx) => idx === 0)).toBe(false);

      // 4) Eager finish writes full .vtt and deletes .partial.json
      const fullDone = await translateVttWithGemini(vttCp, {
        apiKey: "fast-urgent-2",
        cacheDir: tmpDir,
        targetLang: "vi",
        waitBudgetMs: 10_000,
      });
      expect(fullDone).not.toBeNull();
      expect(fullDone!.isPartial).toBe(false);
      const filesEnd = await readdir(tmpDir);
      expect(filesEnd.some((f) => f.endsWith(".vtt"))).toBe(true);
      expect(filesEnd.some((f) => f.endsWith(".partial.json"))).toBe(false);
    } finally {
      (TIMEOUTS.SUBTITLE as { LLM_URGENT_BATCH_MS: number }).LLM_URGENT_BATCH_MS = prevUrgentTimeout;
      (TIMEOUTS.SUBTITLE as { LLM_LAZY_IDLE_MS: number }).LLM_LAZY_IDLE_MS = prevLazyIdle;
      globalThis.fetch = realFetch;
      clearTmdbMediaHintCache();
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("translateVttWithGemini puts 503/timed-out models on cooldown and retries failed batches instead of marking them completed", async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), "strix-llm-cooldown-"));
    const realFetch = globalThis.fetch;
    const prevBatchTimeout = TIMEOUTS.SUBTITLE.LLM_BATCH_MS;
    const prevUrgentTimeout = TIMEOUTS.SUBTITLE.LLM_URGENT_BATCH_MS;
    const prevOpenTimeout = TIMEOUTS.SUBTITLE.LLM_OPENING_BATCH_MS;
    const prevLazyIdle = TIMEOUTS.SUBTITLE.LLM_LAZY_IDLE_MS;

    clearTmdbMediaHintCache();

    // Build 260 cues spanning 0..390s so Batch 0 covers opening [0..~54s],
    // Batch 1 (lookahead) covers [~54..180s], and later batches sit beyond the initial lookahead horizon.
    const cueLines: string[] = ["WEBVTT", ""];
    for (let i = 0; i < 260; i++) {
      const startSec = i * 1.5;
      const endSec = startSec + 1.1;
      const fmt = (s: number) => {
        const hh = String(Math.floor(s / 3600)).padStart(2, "0");
        const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
        const ss = (s % 60).toFixed(3).padStart(6, "0");
        return `${hh}:${mm}:${ss}`;
      };
      cueLines.push(String(i + 1), `${fmt(startSec)} --> ${fmt(endSec)}`, `Line ${i + 1}`, "");
    }
    const vttText = cueLines.join("\n");

    const modelCalls: Array<{ model: string; keys: string[] }> = [];
    let targetBatchKey: number | null = null;
    let batch1Attempts = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://generativelanguage.googleapis.com/")) {
        const modelMatch = url.match(/models\/([^:]+):generateContent/);
        const model = decodeURIComponent(modelMatch?.[1] ?? "unknown");
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const promptText = body.contents?.[0]?.parts?.[0]?.text ?? "";
        const marker = "Dịch JSON sau sang tiếng Việt:\n";
        const idx = promptText.indexOf(marker);
        const payload = idx >= 0 ? (JSON.parse(promptText.slice(idx + marker.length)) as Record<string, string>) : {};
        const payloadKeys = Object.keys(payload);
        if (idx >= 0) {
          modelCalls.push({ model, keys: payloadKeys });
        }

        // Skip glossary calls cleanly with 503 on overloaded models
        if (idx < 0) {
          return new Response(JSON.stringify({ error: { code: 503 } }), { status: 503 });
        }

        const firstKeyNum = Number(payloadKeys[0] ?? 0);
        if (firstKeyNum >= 25) {
          targetBatchKey ??= firstKeyNum;
        }
        const isBatch1 = targetBatchKey !== null && firstKeyNum === targetBatchKey;
        if (isBatch1) {
          batch1Attempts++;
          // First complete translateBatchWithFallback pass (4 attempts: 3 models + 1 recovery) fails with 503
          if (batch1Attempts <= 4) {
            return new Response(JSON.stringify({ error: { code: 503 } }), { status: 503 });
          }
        }

        // Otherwise 3.5-flash-lite & 2.5-flash are overloaded (503), only gemini-3-flash-preview succeeds
        if (model === "gemini-3.5-flash-lite" || model === "gemini-2.5-flash") {
          return new Response(JSON.stringify({ error: { code: 503 } }), { status: 503 });
        }

        const out: Record<string, string> = {};
        for (const k of payloadKeys) {
          out[k] = `Việt ${payload[k]}`;
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      (TIMEOUTS.SUBTITLE as { LLM_BATCH_MS: number }).LLM_BATCH_MS = 200;
      (TIMEOUTS.SUBTITLE as { LLM_URGENT_BATCH_MS: number }).LLM_URGENT_BATCH_MS = 200;
      (TIMEOUTS.SUBTITLE as { LLM_OPENING_BATCH_MS: number }).LLM_OPENING_BATCH_MS = 200;
      (TIMEOUTS.SUBTITLE as { LLM_LAZY_IDLE_MS: number }).LLM_LAZY_IDLE_MS = 2_500;

      // 1) Request seg-0 [0..30s]: Batch 0 fails over 3.5 -> 2.5 -> 3-flash-preview, putting 3.5 & 2.5 on cooldown.
      const seg0 = await translateVttWithGemini(vttText, {
        apiKey: "cooldown-test-key",
        cacheDir: tmpDir,
        targetLang: "vi",
        waitBudgetMs: 1_500,
        segmentRange: { startSec: 0, endSec: 30 },
        lazyLookahead: true,
      });
      expect(seg0).not.toBeNull();
      expect(seg0!.vtt).toContain("Việt Line 1");

      // Wait deterministically for lookahead Batch 1 to finish its first 4-attempt 503 pass (0 cues)
      const waitDeadline = Date.now() + 3_000;
      while (batch1Attempts < 4 && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 80));
      expect(batch1Attempts).toBe(4);

      // Verify cooldown routed Batch 1 straight to gemini-3-flash-preview first!
      const firstBatch1AttemptIdx = modelCalls.findIndex(
        (c) => targetBatchKey !== null && Number(c.keys[0] ?? 0) === targetBatchKey,
      );
      expect(firstBatch1AttemptIdx).toBeGreaterThan(-1);
      expect(modelCalls[firstBatch1AttemptIdx]!.model).toBe("gemini-3-flash-preview");

      // 2) Request seg-1 [60..120s]: because Batch 1 failed with 0 cues, it MUST NOT be marked completed;
      //    it must retry Batch 1 cleanly and return real Vietnamese translation for Line 50+ (around 75s).
      const seg1 = await translateVttWithGemini(vttText, {
        apiKey: "cooldown-test-key",
        cacheDir: tmpDir,
        targetLang: "vi",
        waitBudgetMs: 3_000,
        segmentRange: { startSec: 60, endSec: 120 },
        lazyLookahead: true,
      });
      expect(seg1).not.toBeNull();
      expect(seg1!.segmentComplete).toBe(true);
      expect(seg1!.vtt).toContain("Việt Line 50");
      expect(seg1!.vtt).toContain("Việt Line 75");
    } finally {
      (TIMEOUTS.SUBTITLE as { LLM_BATCH_MS: number }).LLM_BATCH_MS = prevBatchTimeout;
      (TIMEOUTS.SUBTITLE as { LLM_URGENT_BATCH_MS: number }).LLM_URGENT_BATCH_MS = prevUrgentTimeout;
      (TIMEOUTS.SUBTITLE as { LLM_OPENING_BATCH_MS: number }).LLM_OPENING_BATCH_MS = prevOpenTimeout;
      (TIMEOUTS.SUBTITLE as { LLM_LAZY_IDLE_MS: number }).LLM_LAZY_IDLE_MS = prevLazyIdle;
      globalThis.fetch = realFetch;
      clearTmdbMediaHintCache();
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("supports OpenAI-compatible proxy translation with model failover, Gemini thought-part fallback, and URL normalization", async () => {
    expect(normalizeOpenAiCompletionsUrl("https://aiproxy.quaywin.com/")).toBe(
      "https://aiproxy.quaywin.com/v1/chat/completions",
    );
    expect(normalizeOpenAiCompletionsUrl("https://aiproxy.quaywin.com/v1")).toBe(
      "https://aiproxy.quaywin.com/v1/chat/completions",
    );
    expect(
      normalizeOpenAiCompletionsUrl("https://aiproxy.quaywin.com/v1/chat/completions"),
    ).toBe("https://aiproxy.quaywin.com/v1/chat/completions");

    const prevOpenAiUrl = CONFIG.SUBTITLE_OPENAI_BASE_URL;
    const prevOpenAiKey = CONFIG.SUBTITLE_OPENAI_API_KEY;
    const prevGeminiKey = CONFIG.GEMINI_API_KEY;
    const realFetch = globalThis.fetch;

    try {
      (CONFIG as { SUBTITLE_OPENAI_BASE_URL: string }).SUBTITLE_OPENAI_BASE_URL =
        "https://aiproxy.quaywin.com";
      (CONFIG as { SUBTITLE_OPENAI_API_KEY: string }).SUBTITLE_OPENAI_API_KEY = "subasa";
      (CONFIG as { GEMINI_API_KEY: string }).GEMINI_API_KEY = "";
      expect(hasSubtitleLlmConfigured()).toBe(true);

      const sampleVtt =
        "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nPreviously on The Traitors...\n\n00:00:04.000 --> 00:00:06.000\nReady to play?\n";

      const seenRequests: Array<{
        url: string;
        model?: string;
        auth?: string;
        reasoningEffort?: string;
      }> = [];

      // Case 1: Primary OpenAI model emits truncated invalid JSON -> fails over cleanly to second OpenAI model
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = typeof input === "string" ? input : input.toString();
        if (u === "https://aiproxy.quaywin.com/v1/chat/completions") {
          const hdrs = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body || "{}")) as {
            model?: string;
            reasoning_effort?: string;
          };
          seenRequests.push({
            url: u,
            model: body.model,
            auth: hdrs.get("authorization") || "",
            reasoningEffort: body.reasoning_effort,
          });
          if (body.model === "gemini-3.5-flash-lite") {
            // Simulate malformed/truncated JSON output
            return new Response(
              JSON.stringify({
                choices: [{ message: { content: "{\"0\": \"Unterminated" } }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content:
                      "```json\n{\"0\": \"Trước đó trong The Traitors...\", \"1\": \"Sẵn sàng chơi chưa?\"}\n```",
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return realFetch(input, init);
      }) as typeof fetch;

      clearTmdbMediaHintCache();
      const openAiRes = await translateVttWithGemini(sampleVtt, {
        cacheDir: "",
        targetLang: "vi",
        openaiBaseUrl: "https://aiproxy.quaywin.com/",
        openaiApiKey: "subasa",
        openaiModel: "gemini-3.5-flash-lite",
        openaiFallbackModels: ["gemini-3.8-flash-tiered"],
      });
      expect(openAiRes).not.toBeNull();
      expect(openAiRes!.vtt).toContain("Trước đó trong The Traitors...");
      expect(openAiRes!.vtt).toContain("Sẵn sàng chơi chưa?");
      expect(seenRequests.map((r) => r.model)).toEqual([
        "gemini-3.5-flash-lite",
        "gemini-3.8-flash-tiered",
      ]);
      expect(seenRequests[0]!.auth).toBe("Bearer subasa");
      expect(seenRequests[0]!.reasoningEffort).toBe("minimal");
      expect(seenRequests[1]!.reasoningEffort).toBe("minimal");

      // Non-Gemini OpenAI models should not receive Gemini-specific `reasoning_effort`
      clearTmdbMediaHintCache();
      seenRequests.length = 0;
      const nonGeminiRes = await translateVttWithGemini(sampleVtt, {
        cacheDir: "",
        targetLang: "vi",
        openaiBaseUrl: "https://aiproxy.quaywin.com/v1",
        openaiApiKey: "subasa",
        openaiModel: "gpt-4o-mini",
        openaiFallbackModels: [],
      });
      expect(nonGeminiRes).not.toBeNull();
      expect(seenRequests[0]!.model).toBe("gpt-4o-mini");
      expect(seenRequests[0]!.reasoningEffort).toBeUndefined();

      // Case 2: OpenAI proxy returns 503 -> falls back cleanly to Gemini Direct and ignores `thought: true` part
      clearTmdbMediaHintCache();
      let hitGeminiFallback = false;
      globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
        const u = typeof input === "string" ? input : input.toString();
        if (u.startsWith("https://aiproxy.quaywin.com/")) {
          return new Response(JSON.stringify({ error: "proxy down" }), { status: 503 });
        }
        if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) {
          hitGeminiFallback = true;
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      { thought: true, text: "" },
                      {
                        text: JSON.stringify({
                          "0": "Bản dự phòng Gemini 0",
                          "1": "Bản dự phòng Gemini 1",
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return realFetch(input);
      }) as typeof fetch;

      const geminiBackupRes = await translateVttWithGemini(sampleVtt, {
        cacheDir: "",
        targetLang: "vi",
        openaiBaseUrl: "https://aiproxy.quaywin.com/v1",
        openaiApiKey: "subasa",
        openaiModel: "gemini-3-flash",
        openaiFallbackModels: [],
        apiKey: "gemini-backup-key",
        model: "gemini-3-flash-preview",
        fallbackModel: "gemini-3-flash-preview",
      });
      expect(hitGeminiFallback).toBe(true);
      expect(geminiBackupRes).not.toBeNull();
      expect(geminiBackupRes!.vtt).toContain("Bản dự phòng Gemini 0");
      expect(geminiBackupRes!.vtt).toContain("Bản dự phòng Gemini 1");
    } finally {
      (CONFIG as { SUBTITLE_OPENAI_BASE_URL: string }).SUBTITLE_OPENAI_BASE_URL = prevOpenAiUrl;
      (CONFIG as { SUBTITLE_OPENAI_API_KEY: string }).SUBTITLE_OPENAI_API_KEY = prevOpenAiKey;
      (CONFIG as { GEMINI_API_KEY: string }).GEMINI_API_KEY = prevGeminiKey;
      globalThis.fetch = realFetch;
      clearTmdbMediaHintCache();
    }
  });

  it("caps Load-1 seg-0 calibration wait for AI tracks and coalesces concurrent English source fetches", async () => {
    const svc = new SubtitleService();
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevProxyCalWait = CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS;
    const prevCalCap = TIMEOUTS.SUBTITLE.CALIBRATION_WAIT_CAP_MS;
    const prevGeminiKey = CONFIG.GEMINI_API_KEY;
    const prevTmdbKey = CONFIG.TMDB_API_KEY;
    const prevOpenAiUrl = CONFIG.SUBTITLE_OPENAI_BASE_URL;
    const prevOpenAiKey = CONFIG.SUBTITLE_OPENAI_API_KEY;
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_AUTO_SYNC = true;
    CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS = 2_000;
    (TIMEOUTS.SUBTITLE as { CALIBRATION_WAIT_CAP_MS: number }).CALIBRATION_WAIT_CAP_MS = 80;
    CONFIG.GEMINI_API_KEY = "test-cap-key";
    (CONFIG as { TMDB_API_KEY: string }).TMDB_API_KEY = "";
    (CONFIG as { SUBTITLE_OPENAI_BASE_URL: string }).SUBTITLE_OPENAI_BASE_URL = "";
    (CONFIG as { SUBTITLE_OPENAI_API_KEY: string }).SUBTITLE_OPENAI_API_KEY = "";

    const fmt = (sec: number) => {
      const h = String(Math.floor(sec / 3600)).padStart(2, "0");
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
      const s = String(sec % 60).padStart(2, "0");
      return `${h}:${m}:${s}.000`;
    };
    const buildVtt = (shiftSec: number) =>
      "WEBVTT\n\n" +
      Array.from({ length: 30 }, (_, i) => {
        // Irregular dialogue spacing so onset cross-correlation uniquely locks onto +10s
        const start = i * 5 + (i % 4) * 2 + (i % 7) + 5 + shiftSec;
        return `${fmt(start)} --> ${fmt(start + 2)}\nDialogue cue ${i}`;
      }).join("\n\n") +
      "\n";

    let enFetchCount = 0;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/slow-ref.m3u8") {
          await Bun.sleep(600);
          return new Response("#EXTM3U\n#EXTINF:200.0,\n/ref.vtt\n");
        }
        return new Response(buildVtt(10), { headers: { "Content-Type": "text/vtt" } });
      },
    });

    const embedUrl = "https://vidnest.fun/movie/923001";
    const enUrl = "https://sub.wyzie.io/c/cap-seg0/en.srt?id=923001&lang=en";
    const aiUrl = buildLlmSubtitleUrl(enUrl, "vi");

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === enUrl) {
        enFetchCount++;
        await Bun.sleep(20);
        return new Response(buildVtt(0), { headers: { "Content-Type": "text/vtt" } });
      }
      if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) {
        const body = JSON.parse(String(init?.body || "{}")) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const promptText = body.contents?.[0]?.parts?.[0]?.text || "";
        const m = promptText.match(/(\{[\s\S]*\})\s*$/);
        const payload = m ? (JSON.parse(m[1]!) as Record<string, string>) : {};
        const out: Record<string, string> = {};
        for (const k of Object.keys(payload)) {
          out[k] = `Câu Việt ${k}`;
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      clearTmdbMediaHintCache();
      const candidates: RawSubtitleCandidate[] = [
        { url: `http://localhost:${srv.port}/slow-ref.m3u8`, language: "en", format: "m3u8", isRendition: true },
        { url: aiUrl, language: "vi", label: "Vietnamese (AI)", format: "vtt", isDefault: true },
        { url: enUrl, language: "en", format: "vtt" },
      ];

      void svc.calibrateWyzieSubtitles(candidates, embedUrl, { audioSyncMode: "off" });
      const prefetchP = svc.prefetchDefaultSubtitles(candidates, embedUrl);

      const t0 = performance.now();
      const seg0Vtt = await svc.getSubtitle(aiUrl, embedUrl, undefined, undefined, "vi", true, {
        startSec: 0,
        endSec: 60,
      });
      const seg0Ms = performance.now() - t0;

      // seg-0 must not stall behind the 600ms calibration / 2000ms proxy calibration wait
      expect(seg0Ms).toBeLessThan(300);
      expect(seg0Vtt).toContain("Câu Việt 0");
      await prefetchP;
      // Concurrent AI + English prefetch + calibration coalesced the English source download
      expect(enFetchCount).toBe(1);

      // Once background calibration settles, seg-1 picks up the +10s offset cleanly
      await Bun.sleep(650);
      expect(svc.hasSubtitleSync(aiUrl, embedUrl)).toBe(true);
      const seg1Vtt = await svc.getSubtitle(aiUrl, embedUrl, undefined, undefined, "vi", true, {
        startSec: 60,
        endSec: 120,
      });
      expect(seg1Vtt).toContain("Câu Việt");
      expect(seg1Vtt).toContain("00:01:");
    } finally {
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.SUBTITLE_PROXY_CALIBRATION_WAIT_MS = prevProxyCalWait;
      (TIMEOUTS.SUBTITLE as { CALIBRATION_WAIT_CAP_MS: number }).CALIBRATION_WAIT_CAP_MS = prevCalCap;
      CONFIG.GEMINI_API_KEY = prevGeminiKey;
      (CONFIG as { TMDB_API_KEY: string }).TMDB_API_KEY = prevTmdbKey;
      (CONFIG as { SUBTITLE_OPENAI_BASE_URL: string }).SUBTITLE_OPENAI_BASE_URL = prevOpenAiUrl;
      (CONFIG as { SUBTITLE_OPENAI_API_KEY: string }).SUBTITLE_OPENAI_API_KEY = prevOpenAiKey;
      globalThis.fetch = realFetch;
      clearTmdbMediaHintCache();
      srv.stop(true);
    }
  });

  it("does not serve stale seg-0 partial snapshot from syncedVttCache when seeking mid-movie after early calibration", async () => {
    const svc = new SubtitleService();
    const prevAutoSync = CONFIG.SUBTITLE_AUTO_SYNC;
    const prevGeminiKey = CONFIG.GEMINI_API_KEY;
    const prevTmdbKey = CONFIG.TMDB_API_KEY;
    const prevOpenAiUrl = CONFIG.SUBTITLE_OPENAI_BASE_URL;
    const prevOpenAiKey = CONFIG.SUBTITLE_OPENAI_API_KEY;
    const realFetch = globalThis.fetch;

    CONFIG.SUBTITLE_AUTO_SYNC = true;
    CONFIG.GEMINI_API_KEY = "test-seek-sync-key";
    (CONFIG as { TMDB_API_KEY: string }).TMDB_API_KEY = "";
    (CONFIG as { SUBTITLE_OPENAI_BASE_URL: string }).SUBTITLE_OPENAI_BASE_URL = "";
    (CONFIG as { SUBTITLE_OPENAI_API_KEY: string }).SUBTITLE_OPENAI_API_KEY = "";

    const fmt = (sec: number) => {
      const h = String(Math.floor(sec / 3600)).padStart(2, "0");
      const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
      const s = String(sec % 60).padStart(2, "0");
      return `${h}:${m}:${s}.000`;
    };
    const buildLongVtt = (shiftSec: number) =>
      "WEBVTT\n\n" +
      Array.from({ length: 420 }, (_, i) => {
        // Irregular dialogue pacing so +10s onset alignment beats identity cleanly
        const start = i * 2 + (i % 5 === 0 ? 3 : 0) + (i % 11 === 0 ? 4 : 0) + 2 + shiftSec;
        return `${fmt(start)} --> ${fmt(start + 1)}\nMidSeek English line ${i}`;
      }).join("\n\n") +
      "\n";

    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/en.vtt") {
          return new Response(buildLongVtt(0), { headers: { "Content-Type": "text/vtt" } });
        }
        return new Response(buildLongVtt(10), { headers: { "Content-Type": "text/vtt" } });
      },
    });

    const embedUrl = "https://vidnest.fun/movie/924001";
    const enUrl = "https://sub.wyzie.io/c/mid-seek/en.srt?id=924001&lang=en";
    const refUrl = `http://localhost:${srv.port}/ref.vtt`;
    const aiUrl = buildLlmSubtitleUrl(enUrl, "vi");

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === enUrl) {
        return new Response(buildLongVtt(0), { headers: { "Content-Type": "text/vtt" } });
      }
      if (u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) {
        const body = JSON.parse(String(init?.body || "{}")) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const promptText = body.contents?.[0]?.parts?.[0]?.text || "";
        // Stall glossary slightly so job remains partial after seg-0 and mid-seek
        if (promptText.includes("Thoại mẫu:")) {
          await Bun.sleep(150);
          return new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: "{\"tone\":\"drama\"}" }] } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const m = promptText.match(/(\{[\s\S]*\})\s*$/);
        const payload = m ? (JSON.parse(m[1]!) as Record<string, string>) : {};
        const out: Record<string, string> = {};
        for (const k of Object.keys(payload)) {
          out[k] = `Dịch MidSeek ${k}`;
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      clearTmdbMediaHintCache();
      const candidates: RawSubtitleCandidate[] = [
        { url: refUrl, language: "en", format: "vtt" },
        { url: aiUrl, language: "vi", label: "Vietnamese (AI)", format: "vtt", isDefault: true },
        { url: enUrl, language: "en", format: "vtt" },
      ];

      // Settle +10s calibration BEFORE seg-0 AI translation runs
      await svc.calibrateWyzieSubtitles(candidates, embedUrl, { audioSyncMode: "off" });
      expect(svc.hasSubtitleSync(aiUrl, embedUrl)).toBe(true);

      // 1) Opening seg-0 [0..60s] returns partial VTT (synced +10s)
      const seg0Vtt = await svc.getSubtitle(aiUrl, embedUrl, undefined, undefined, "vi", true, {
        startSec: 0,
        endSec: 60,
      });
      expect(seg0Vtt).toContain("Dịch MidSeek 0");
      expect(seg0Vtt).toContain("00:00:19.000 --> 00:00:20.000");

      // 2) Seeking mid-movie [700..760s] while job is still partial must return fresh Vietnamese cues +10s,
      //    never the stale seg-0 snapshot from syncedVttCache (where line 350 was still English)
      const midVtt = await svc.getSubtitle(aiUrl, embedUrl, undefined, undefined, "vi", true, {
        startSec: 700,
        endSec: 760,
      });
      expect(midVtt).toContain("Dịch MidSeek 350");
      expect(midVtt).not.toContain("MidSeek English line 350");
      // Line 350: 350*2 + 3 + 0 + 2 = 705s + 10s sync offset = 715s (00:11:55.000)
      expect(midVtt).toContain("00:11:55.000 --> 00:11:56.000");
    } finally {
      CONFIG.SUBTITLE_AUTO_SYNC = prevAutoSync;
      CONFIG.GEMINI_API_KEY = prevGeminiKey;
      (CONFIG as { TMDB_API_KEY: string }).TMDB_API_KEY = prevTmdbKey;
      (CONFIG as { SUBTITLE_OPENAI_BASE_URL: string }).SUBTITLE_OPENAI_BASE_URL = prevOpenAiUrl;
      (CONFIG as { SUBTITLE_OPENAI_API_KEY: string }).SUBTITLE_OPENAI_API_KEY = prevOpenAiKey;
      globalThis.fetch = realFetch;
      clearTmdbMediaHintCache();
      srv.stop(true);
    }
  });
});
