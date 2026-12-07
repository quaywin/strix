import { describe, expect, it } from "bun:test";
import { getSubtitleLanguagePriority } from "../src/config";
import {
  isLikelyHlsSegmentUrl,
  isNonDialogueSubtitleUrl,
} from "../src/scraper/ScraperEngine";
import {
  buildMasterPlaylistWithSubtitles,
  parseHlsSubtitleRenditions,
} from "../src/utils/m3u8";
import {
  buildVdrkSubtitleCandidates,
  parseEmbedVideoIdentity,
} from "../src/utils/embedSubtitles";
import {
  applyVttTimestampMap,
  canonicalizeLanguageCode,
  decodeSubtitleBuffer,
  inferLanguageFromUrl,
  maybeFixMojibake,
  mergeHlsVttSegments,
  filterTracksByLanguages,
  normalizeSubtitleTracks,
  secondsToVttTimestamp,
  srtToVtt,
  vttTimestampToSeconds,
  type SubtitleTrack,
} from "../src/utils/subtitles";

describe("filterTracksByLanguages", () => {
  const track = (lang: string): SubtitleTrack => ({
    url: `https://x/${lang}.vtt`,
    proxyUrl: `https://p/${lang}`,
    label: lang.toUpperCase(),
    language: lang,
    format: "vtt",
    default: false,
  });

  it("keeps only configured languages, case-insensitively", () => {
    const filtered = filterTracksByLanguages(
      [track("vi"), track("EN"), track("zh"), track("und")],
      ["vi", "en"],
    );
    expect(filtered.map((t) => t.language)).toEqual(["vi", "EN"]);
  });

  it("treats '*' and empty lists as keep-all", () => {
    const tracks = [track("vi"), track("zh")];
    expect(filterTracksByLanguages(tracks, "*").length).toBe(2);
    expect(filterTracksByLanguages(tracks, []).length).toBe(2);
  });
});

describe("buildMasterPlaylistWithSubtitles passthrough", () => {
  it("routes variants, audio/subtitle renditions and I-frame playlists through the proxy", () => {
    const body = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="audio-en.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs-en.m3u8"',
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=80000,CODECS="avc1",URI="iframes-v1.txt"',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,SUBTITLES="subs"',
      "v1.m3u8",
    ].join("\n");

    const out = buildMasterPlaylistWithSubtitles(
      "https://cdn.example.com/hls/master.m3u8",
      [],
      {
        videoBody: body,
        proxySegmentUrl: (u) => `https://strix.test/playlist?url=${encodeURIComponent(u)}`,
      },
    );

    const wrap = (rel: string) =>
      `https://strix.test/playlist?url=${encodeURIComponent(`https://cdn.example.com/hls/${rel}`)}`;
    expect(out).toContain(`URI="${wrap("audio-en.m3u8")}"`);
    expect(out).toContain(`URI="${wrap("subs-en.m3u8")}"`);
    expect(out).toContain(`URI="${wrap("iframes-v1.txt")}"`);
    expect(out).toContain(wrap("v1.m3u8"));
    // No upstream URI is left relative (would resolve against strix's origin)
    expect(out).not.toContain('URI="audio-en.m3u8"');
    expect(out).not.toContain('URI="iframes-v1.txt"');
  });

  it("merges upstream subtitle renditions and injected subtitles into the same group without orphaning", () => {
    const body = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subtitles_en",NAME="English",DEFAULT=YES,LANGUAGE="en",URI="subs-en.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,SUBTITLES="subtitles_en"',
      "v1.m3u8",
    ].join("\n");

    const viTrack: SubtitleTrack = {
      url: "https://cache.vdrk.site/v2/movie/123/Vietnamese.vtt",
      proxyUrl: "https://strix.test/proxy-sub?url=vi",
      label: "Vietnamese",
      language: "vi",
      format: "vtt",
      default: true,
    };

    const out = buildMasterPlaylistWithSubtitles(
      "https://cdn.example.com/hls/master.m3u8",
      [viTrack],
      {
        videoBody: body,
        proxySegmentUrl: (u) => `https://strix.test/playlist?url=${encodeURIComponent(u)}`,
      },
    );

    // Both upstream English and injected Vietnamese are in GROUP-ID="subs"
    expect(out).toContain(
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",DEFAULT=NO,LANGUAGE="en"',
    );
    expect(out).toContain(
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Vietnamese",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,LANGUAGE="vi",CHARACTERISTICS="public.accessibility.transcribes-spoken-dialog",URI="https://strix.test/proxy-sub?url=vi&playlist=1"',
    );
    expect(out).not.toContain("describes-music-and-sound");
    // Variant references "subs" and CLOSED-CAPTIONS=NONE
    expect(out).toContain('SUBTITLES="subs",CLOSED-CAPTIONS=NONE');
  });

  it("avoids injecting duplicate subtitles if upstream master already declared that language", () => {
    const body = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",DEFAULT=YES,LANGUAGE="en",URI="subs-en.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,SUBTITLES="subs"',
      "v1.m3u8",
    ].join("\n");

    const enTrack: SubtitleTrack = {
      url: "https://cache.vdrk.site/v2/movie/123/English.vtt",
      proxyUrl: "https://strix.test/proxy-sub?url=en",
      label: "English",
      language: "en",
      format: "vtt",
      default: false,
    };

    const out = buildMasterPlaylistWithSubtitles(
      "https://cdn.example.com/hls/master.m3u8",
      [enTrack],
      {
        videoBody: body,
        proxySegmentUrl: (u) => `https://strix.test/playlist?url=${encodeURIComponent(u)}`,
      },
    );

    // Injected English is skipped because upstream already provides "en"
    expect(out).not.toContain("https://strix.test/proxy-sub?url=en&playlist=1");
    // Upstream English is retained
    expect(out).toContain('NAME="English"');
  });

  it("humanizes bare language-code NAME, enforces VERSION>=6 and CLOSED-CAPTIONS=NONE when only upstream subs exist", () => {
    const body = [
      "#EXTM3U",
      "#EXT-X-VERSION:4",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="vi",DEFAULT=NO,LANGUAGE="vi",URI="subs-vi.m3u8"',
      "#EXT-X-STREAM-INF:BANDWIDTH=5000000",
      "v1.m3u8",
    ].join("\n");

    const viTrack: SubtitleTrack = {
      url: "https://cache.vdrk.site/v2/movie/123/Vietnamese.vtt",
      proxyUrl: "https://strix.test/proxy-sub?url=vi",
      label: "Vietnamese",
      language: "vi",
      format: "vtt",
      default: true,
    };

    const out = buildMasterPlaylistWithSubtitles(
      "https://cdn.example.com/hls/master.m3u8",
      [viTrack],
      {
        videoBody: body,
        proxySegmentUrl: (u) => `https://strix.test/playlist?url=${encodeURIComponent(u)}`,
      },
    );

    expect(out).toContain("#EXT-X-VERSION:6");
    expect(out).toContain('NAME="Vietnamese"');
    expect(out).not.toContain('NAME="vi"');
    expect(out).toContain('SUBTITLES="sub",CLOSED-CAPTIONS=NONE');
    expect(out).not.toContain("https://strix.test/proxy-sub?url=vi&playlist=1");
  });

  it("routes direct .vtt/.srt upstream TYPE=SUBTITLES via proxySubtitleUrl instead of /playlist", () => {
    const body = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="vi",LANGUAGE="vi",URI="https://cdn.example.com/sub.vtt"',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,SUBTITLES="subs"',
      "v1.m3u8",
    ].join("\n");

    const out = buildMasterPlaylistWithSubtitles(
      "https://cdn.example.com/hls/master.m3u8",
      [],
      {
        videoBody: body,
        proxySegmentUrl: (u) => `https://strix.test/playlist?url=${encodeURIComponent(u)}`,
        proxySubtitleUrl: (u) => `https://strix.test/proxy-sub/subs.m3u8?url=${encodeURIComponent(u)}`,
      },
    );

    expect(out).toContain(
      `URI="https://strix.test/proxy-sub/subs.m3u8?url=${encodeURIComponent("https://cdn.example.com/sub.vtt")}"`,
    );
    expect(out).not.toContain("playlist?url=https%3A%2F%2Fcdn.example.com%2Fsub.vtt");
  });

  it("drops excludedSubtitleUrls and allows Strix's own Vietnamese track to be injected", () => {
    const body = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="vi",LANGUAGE="vi",URI="dead-vi.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,SUBTITLES="subs"',
      "v1.m3u8",
    ].join("\n");

    const viTrack: SubtitleTrack = {
      url: "https://cache.vdrk.site/v2/movie/123/Vietnamese.vtt",
      proxyUrl: "https://strix.test/proxy-sub/subs.m3u8?url=vi",
      label: "Vietnamese",
      language: "vi",
      format: "vtt",
      default: true,
    };

    const out = buildMasterPlaylistWithSubtitles(
      "https://cdn.example.com/hls/master.m3u8",
      [viTrack],
      {
        videoBody: body,
        proxySegmentUrl: (u) => `https://strix.test/playlist?url=${encodeURIComponent(u)}`,
        excludedSubtitleUrls: new Set(["https://cdn.example.com/hls/dead-vi.m3u8"]),
      },
    );

    expect(out).not.toContain("dead-vi.m3u8");
    expect(out).toContain('NAME="Vietnamese",DEFAULT=YES');
    expect(out).toContain('URI="https://strix.test/proxy-sub/subs.m3u8?url=vi"');
  });

  it("strips dangling SUBTITLES attribute from EXT-X-STREAM-INF when all upstream subs are excluded and no fallback exists", () => {
    const body = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="vi",LANGUAGE="vi",URI="dead-vi.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,SUBTITLES="subs",CLOSED-CAPTIONS=NONE',
      "v1.m3u8",
    ].join("\n");

    const out = buildMasterPlaylistWithSubtitles(
      "https://cdn.example.com/hls/master.m3u8",
      [],
      {
        videoBody: body,
        proxySegmentUrl: (u) => `https://strix.test/playlist?url=${encodeURIComponent(u)}`,
        excludedSubtitleUrls: new Set(["https://cdn.example.com/hls/dead-vi.m3u8"]),
      },
    );

    expect(out).not.toContain("TYPE=SUBTITLES");
    expect(out).not.toContain('SUBTITLES="subs"');
    expect(out).toContain("#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CLOSED-CAPTIONS=NONE");
  });

  it("upgrades VERSION>=6 and adds CLOSED-CAPTIONS=NONE when upstream TYPE=SUBTITLES omits LANGUAGE", () => {
    const body = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subgrp",NAME="Vietnamese",URI="subs-vi.m3u8"',
      "#EXT-X-STREAM-INF:BANDWIDTH=5000000",
      "v1.m3u8",
    ].join("\n");

    const out = buildMasterPlaylistWithSubtitles(
      "https://cdn.example.com/hls/master.m3u8",
      [],
      {
        videoBody: body,
        proxySegmentUrl: (u) => `https://strix.test/playlist?url=${encodeURIComponent(u)}`,
      },
    );

    expect(out).toContain("#EXT-X-VERSION:6");
    expect(out).toContain('SUBTITLES="subgrp",CLOSED-CAPTIONS=NONE');
  });
});

describe("maybeFixMojibake", () => {
  it("reverses Windows-1256 double-encoded Vietnamese captions", () => {
    const bad =
      "ؤگئ°ل»£c rل»“i, tل»« tل»« nhأ©. ؤگل»«ng bل؛¯n vل»™i.";
    expect(maybeFixMojibake(bad)).toBe(
      "Được rồi, từ từ nhé. Đừng bắn vội.",
    );
  });

  it("passes through clean Vietnamese and legit Arabic text untouched", () => {
    const cleanVtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nXin chào Việt Nam.";
    expect(maybeFixMojibake(cleanVtt)).toBe(cleanVtt);
    const arabic = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nمرحبا بالعالم";
    expect(maybeFixMojibake(arabic)).toBe(arabic);
  });
});

describe("parseEmbedVideoIdentity / buildVdrkSubtitleCandidates", () => {
  it("parses movie and tv identities from embed URLs", () => {
    expect(parseEmbedVideoIdentity("https://vidnest.fun/movie/299534")).toEqual({
      kind: "movie",
      tmdbId: "299534",
    });
    expect(
      parseEmbedVideoIdentity("https://vidnest.fun/tv/119051/1/1"),
    ).toEqual({ kind: "tv", tmdbId: "119051", season: 1, episode: 1 });
    expect(parseEmbedVideoIdentity("https://not-an-embed.example.com/foo")).toBeNull();
  });

  it("builds probe candidates against the static caption cache", () => {
    const movieSubs = buildVdrkSubtitleCandidates(
      "https://vidnest.fun/movie/299534",
    );
    expect(movieSubs.length).toBeGreaterThan(0);
    expect(movieSubs[0]!.url).toBe(
      "https://cache.vdrk.site/v2/movie/299534/Vietnamese.vtt",
    );
    expect(movieSubs[0]!.language).toBe("vi");

    const tvSubs = buildVdrkSubtitleCandidates(
      "https://vidnest.fun/tv/119051/2/3",
    );
    expect(tvSubs[0]!.url).toBe(
      "https://cache.vdrk.site/v2/tv/119051/2/3/Vietnamese.vtt",
    );
  });

  it("restricts probe candidates to configured language codes", () => {
    const subs = buildVdrkSubtitleCandidates(
      "https://vidnest.fun/movie/299534",
      ["vi", "en"],
    );
    expect(subs.length).toBe(2);
    expect(subs.map((s) => s.language)).toEqual(["vi", "en"]);
    expect(subs[0]!.url).toBe(
      "https://cache.vdrk.site/v2/movie/299534/Vietnamese.vtt",
    );
    expect(subs[1]!.url).toBe(
      "https://cache.vdrk.site/v2/movie/299534/English.vtt",
    );
  });
});

describe("parseHlsSubtitleRenditions", () => {
  const masterUrl = "https://cdn.example.com/hls/master.m3u8";

  it("extracts SUBTITLES renditions with metadata and resolved URIs", () => {
    const body = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="audio-en.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="en",URI="https://cdn.example.com/hls/subs/en.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Vietnamese",DEFAULT=NO,LANGUAGE="vi",URI="subs/vi.m3u8"',
      "#EXT-X-STREAM-INF:BANDWIDTH=5000000,SUBTITLES=\"subs\"",
      "v1.m3u8",
    ].join("\n");

    const tracks = parseHlsSubtitleRenditions(body, masterUrl);
    expect(tracks.length).toBe(2);
    const en = tracks[0]!;
    const vi = tracks[1]!;
    expect(en.url).toBe("https://cdn.example.com/hls/subs/en.m3u8");
    expect(en.language).toBe("en");
    expect(en.label).toBe("English");
    expect(en.isDefault).toBe(true);
    // Relative rendition URI resolves against the master URL
    expect(vi.url).toBe("https://cdn.example.com/hls/subs/vi.m3u8");
    expect(vi.language).toBe("vi");
    expect(vi.isDefault).toBe(false);
  });

  it("ignores closed-caption tags and playlists without renditions", () => {
    expect(parseHlsSubtitleRenditions("#EXTM3U\nv1.m3u8", masterUrl)).toEqual([]);
    const cc = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="CC1",INSTREAM-ID="CC1"',
    ].join("\n");
    expect(parseHlsSubtitleRenditions(cc, masterUrl)).toEqual([]);
  });
});

describe("mergeHlsVttSegments", () => {
  it("merges segments, strips repeated headers, applies MPEGTS offsets", () => {
    const seg0 = [
      "WEBVTT",
      "X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000",
      "",
      "00:00:00.500 --> 00:00:02.000",
      "hello",
    ].join("\n");
    const seg1 = [
      "WEBVTT",
      "X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000",
      "",
      "00:00:02.000 --> 00:00:04.000",
      "world",
    ].join("\n");

    const merged = mergeHlsVttSegments([seg0, seg1]);
    expect(merged.startsWith("WEBVTT\n\n")).toBe(true);
    // Only one WEBVTT header survives the merge
    expect(merged.match(/WEBVTT/g)?.length).toBe(1);
    expect(merged).not.toContain("X-TIMESTAMP-MAP");
    // MPEGTS:900000 = 10s at 90kHz — cue times shift by +10s
    expect(merged).toContain("00:00:10.500 --> 00:00:12.000");
    expect(merged).toContain("00:00:12.000 --> 00:00:14.000");
    expect(merged).toContain("hello");
    expect(merged).toContain("world");
  });

  it("deduplicates identical cues duplicated across segment boundaries", () => {
    const cue = "00:00:05.000 --> 00:00:06.000\ndup";
    const merged = mergeHlsVttSegments([`WEBVTT\n\n${cue}`, `WEBVTT\n\n${cue}`]);
    expect(merged.match(/dup/g)?.length).toBe(1);
  });
});

describe("timestamp helpers", () => {
  it("round-trips VTT timestamps", () => {
    expect(vttTimestampToSeconds("01:02:03.456")).toBeCloseTo(3723.456);
    expect(vttTimestampToSeconds("02:03.456")).toBeCloseTo(123.456);
    expect(vttTimestampToSeconds("bogus")).toBeNull();
    expect(secondsToVttTimestamp(3723.456)).toBe("01:02:03.456");
    expect(secondsToVttTimestamp(-5)).toBe("00:00:00.000");
  });
});

describe("SRT sanitization, language canonicalization & encoding detection", () => {
  it("strips SSA/ASS override tags and normalizes 1-2 digit milliseconds in srtToVtt", () => {
    const srt = [
      "1",
      "0:01:02,5 --> 0:01:04,25",
      "{\\an8}{\\i1}Top line {\\b1}bold{\\b0}",
      "",
      "2",
      "01:05,7 --> 01:08,123",
      "<font color=\"#fff\"><i>Italic keep</i></font>",
    ].join("\n");

    const vtt = srtToVtt(srt);
    expect(vtt).toContain("00:01:02.500 --> 00:01:04.250");
    expect(vtt).toContain("00:01:05.700 --> 00:01:08.123");
    expect(vtt).not.toContain("{\\an8}");
    expect(vtt).not.toContain("{\\i1}");
    expect(vtt).toContain("Top line bold");
    expect(vtt).toContain("<i>Italic keep</i>");
  });

  it("canonicalizes ISO-639-2 / regional tags and deduplicates upstream master renditions", () => {
    expect(canonicalizeLanguageCode("eng")).toBe("en");
    expect(canonicalizeLanguageCode("vie")).toBe("vi");
    expect(canonicalizeLanguageCode("pt-BR")).toBe("pt");
    expect(canonicalizeLanguageCode("Filipino")).toBe("fil");

    const master = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",DEFAULT=YES,LANGUAGE="eng",URI="subs-en.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,SUBTITLES="subs"',
      "v1.m3u8",
    ].join("\n");

    const enTrack: SubtitleTrack = {
      url: "https://cache.vdrk.site/v2/movie/123/English.vtt",
      proxyUrl: "https://strix.test/proxy-sub?url=en",
      label: "English",
      language: "en",
      format: "vtt",
      default: false,
    };
    const out = buildMasterPlaylistWithSubtitles("https://cdn.example.com/master.m3u8", [enTrack], {
      videoBody: master,
      proxySegmentUrl: (u) => `https://strix.test/playlist?url=${encodeURIComponent(u)}`,
    });
    expect(out).not.toContain("https://strix.test/proxy-sub?url=en&playlist=1");
  });

  it("decodes UTF-16 LE/BE, UTF-8 BOM, and Windows-1252 subtitle buffers", () => {
    const sample = "Tiếng Việt — test";
    const le = new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sample, "utf16le")]));
    expect(decodeSubtitleBuffer(le)).toBe(sample);

    const rawUtf16Le = Buffer.from(sample, "utf16le");
    const beBody = Buffer.alloc(rawUtf16Le.length);
    for (let i = 0; i + 1 < rawUtf16Le.length; i += 2) {
      beBody[i] = rawUtf16Le[i + 1]!;
      beBody[i + 1] = rawUtf16Le[i]!;
    }
    const be = new Uint8Array(Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]));
    expect(decodeSubtitleBuffer(be)).toBe(sample);

    const utf8Bom = new Uint8Array(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(sample, "utf8")]));
    expect(decodeSubtitleBuffer(utf8Bom)).toBe(sample);

    const cp1252 = new Uint8Array([0x43, 0x61, 0x66, 0xe9]); // "Café"
    expect(decodeSubtitleBuffer(cp1252)).toBe("Café");
  });

  it("rebases HLS WebVTT segments to zero-based movie time for sync calibration", () => {
    const seg0 = [
      "WEBVTT",
      "X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000", // 10s
      "",
      "00:00:00.500 --> 00:00:02.000",
      "First",
    ].join("\n");
    const seg1 = [
      "WEBVTT",
      "X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:1440000", // 16s (+6s)
      "",
      "00:00:01.000 --> 00:00:03.000",
      "Second",
    ].join("\n");

    const rebasedAuto = mergeHlsVttSegments([seg0, seg1], { rebaseToZero: true });
    expect(rebasedAuto).toContain("00:00:00.500 --> 00:00:02.000");
    expect(rebasedAuto).toContain("00:00:07.000 --> 00:00:09.000");

    const rebasedExplicit = mergeHlsVttSegments([seg0, seg1], { baseOffsetSec: 10 });
    expect(rebasedExplicit).toContain("00:00:00.500 --> 00:00:02.000");
    expect(rebasedExplicit).toContain("00:00:07.000 --> 00:00:09.000");
  });

  it("preserves reversed-order MPEGTS/LOCAL and non-zero LOCAL in applyVttTimestampMap when mpegts is omitted", () => {
    const reversed = [
      "WEBVTT",
      "X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000",
      "",
      "00:00:01.000 --> 00:00:02.000",
      "Hello",
    ].join("\n");
    expect(applyVttTimestampMap(reversed)).toBe(
      "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n\n00:00:01.000 --> 00:00:02.000\nHello",
    );
    expect(applyVttTimestampMap(reversed, 450000)).toBe(
      "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:450000\n\n00:00:01.000 --> 00:00:02.000\nHello",
    );

    const nonZeroLocal = [
      "WEBVTT",
      "X-TIMESTAMP-MAP=LOCAL:00:01:00.000,MPEGTS:5400000",
      "",
      "00:01:01.000 --> 00:01:02.000",
      "Later",
    ].join("\n");
    expect(applyVttTimestampMap(nonZeroLocal)).toBe(nonZeroLocal);
  });

  it("infers subtitle language from query params and filenames before directory tokens", () => {
    expect(
      inferLanguageFromUrl("https://sub.wyzie.io/c/abc/id/1962120?format=srt&lang=vi&id=1368166"),
    ).toEqual({ code: "vi", label: "Vietnamese" });
    expect(inferLanguageFromUrl("https://cdn.example.com/id/12345/en.vtt")).toEqual({
      code: "en",
      label: "English",
    });
    expect(inferLanguageFromUrl("https://cdn.example.com/subs/vietnamese.vtt")).toEqual({
      code: "vi",
      label: "Vietnamese",
    });
  });

  it("filters non-dialogue VTTs without false-positiving on Chapter/Preview movie titles", () => {
    expect(isNonDialogueSubtitleUrl("https://cdn.example.com/thumbnails.vtt")).toBe(true);
    expect(isNonDialogueSubtitleUrl("https://cdn.example.com/sprite_0.vtt")).toBe(true);
    expect(isNonDialogueSubtitleUrl("https://cdn.example.com/storyboard.vtt")).toBe(true);
    expect(isNonDialogueSubtitleUrl("https://cdn.example.com/trickplay.vtt")).toBe(true);
    expect(isNonDialogueSubtitleUrl("https://cdn.example.com/chapters.vtt")).toBe(true);
    expect(isNonDialogueSubtitleUrl("https://cdn.example.com/chapters/en.vtt")).toBe(true);
    expect(isNonDialogueSubtitleUrl("https://cdn.example.com/preview.vtt")).toBe(true);
    expect(isNonDialogueSubtitleUrl("https://cdn.example.com/John.Wick.Chapter.4.2023.WEBRip.vtt")).toBe(false);
    expect(isNonDialogueSubtitleUrl("https://cdn.example.com/It.Chapter.Two.en.vtt")).toBe(false);
    expect(isNonDialogueSubtitleUrl("https://cdn.example.com/The.Preview.2024.vi.vtt")).toBe(false);
  });

  it("derives subtitle priority from SUBTITLE_LANGUAGES and SUBTITLE_DEFAULT_LANGUAGE without hardcoding vi", () => {
    expect(getSubtitleLanguagePriority(["vi", "en"], "")).toEqual(["vi", "en"]);
    expect(getSubtitleLanguagePriority(["es", "en"], "")).toEqual(["es", "en"]);
    expect(getSubtitleLanguagePriority("*", "fr")).toEqual(["fr", "en"]);
    expect(getSubtitleLanguagePriority(["en", "es"], "es")).toEqual(["es", "en"]);
    expect(getSubtitleLanguagePriority("*", "")).toEqual(["vi", "en"]);

    const vdrkOrdered = buildVdrkSubtitleCandidates(
      "https://vidnest.fun/movie/299534",
      ["es", "en"],
    );
    expect(vdrkOrdered.map((c) => c.language)).toEqual(["es", "en"]);

    const vdrkAliased = buildVdrkSubtitleCandidates(
      "https://vidnest.fun/movie/299534",
      ["vn", "eng"],
    );
    expect(vdrkAliased.map((c) => c.language)).toEqual(["vi", "en"]);

    const customDefaultTracks = normalizeSubtitleTracks(
      [
        { url: "https://cdn.example.com/en.vtt", language: "en" },
        { url: "https://cdn.example.com/es.vtt", language: "es" },
      ],
      "http://localhost:5005",
      undefined,
      ["es", "en"],
    );
    expect(customDefaultTracks.find((t) => t.language === "es")?.default).toBe(true);
    expect(customDefaultTracks.find((t) => t.language === "en")?.default).toBe(false);
  });

  it("identifies wrapped HLS segment URLs without rejecting direct MP4 URLs", () => {
    expect(
      isLikelyHlsSegmentUrl(
        "https://proxy1.flikhub.net/api?url=https%3A%2F%2Fimg.hscow.com%2Fhls%2Fab8f%2F720%2Fs_0.jpg&sd=1",
      ),
    ).toBe(true);
    expect(isLikelyHlsSegmentUrl("https://cdn.example.com/seg_0.png")).toBe(true);
    expect(isLikelyHlsSegmentUrl("https://cdn.example.com/chunk-1.m4s?tok=1")).toBe(true);
    expect(
      isLikelyHlsSegmentUrl(
        "https://proxy.yenime.net/file?url=https%3A%2F%2Fbcdnxw.hakunaymatata.com%2Fconvert-h264%2Fb939.mp4",
      ),
    ).toBe(false);
  });

  it("overrides upstream English isDefault in favor of Vietnamese/configured priority across normalize and master build", () => {
    const tracks = normalizeSubtitleTracks(
      [
        { url: "https://cdn.example.com/en.vtt", language: "en", isDefault: true },
        { url: "https://cdn.example.com/vi.vtt", language: "vi", isDefault: false },
      ],
      "http://localhost:5005",
      undefined,
      ["vi", "en"],
    );
    expect(tracks.find((t) => t.language === "vi")?.default).toBe(true);
    expect(tracks.find((t) => t.language === "en")?.default).toBe(false);

    // Master playlist with both upstream English (DEFAULT=YES) and Vietnamese (DEFAULT=NO)
    const upstreamMaster = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",DEFAULT=YES,LANGUAGE="en",URI="subs-en.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Vietnamese",DEFAULT=NO,LANGUAGE="vi",URI="subs-vi.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,SUBTITLES="subs"',
      "v1.m3u8",
    ].join("\n");

    const promotedOut = buildMasterPlaylistWithSubtitles(
      "https://cdn.example.com/hls/master.m3u8",
      [],
      {
        videoBody: upstreamMaster,
        preferredLanguages: ["vi", "en"],
        proxySegmentUrl: (u) => `https://strix.test/playlist?url=${encodeURIComponent(u)}`,
      },
    );
    expect(promotedOut).toContain('NAME="English",DEFAULT=NO,LANGUAGE="en"');
    expect(promotedOut).toContain('NAME="Vietnamese",DEFAULT=YES,LANGUAGE="vi"');
  });
});
