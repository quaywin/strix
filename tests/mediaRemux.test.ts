import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../index";
import { CONFIG } from "../src/config";
import { scraperEngine } from "../src/scraper/ScraperEngine";
import { playlistHarvesterService } from "../src/services/playlistHarvester.service";
import { UnwrappedChunkCache } from "../src/services/proxy.service";
import { remuxService } from "../src/services/remux.service";
import { scraperService } from "../src/services/scraper.service";
import { SubtitleService, subtitleService } from "../src/services/subtitle.service";
import { videoScraperService } from "../src/services/videoScraper.service";
import {
  buildKeyframeSegments,
  buildRemuxSegmentUrl,
  buildRemuxVariantUrl,
  decodeRemuxProxyMeta,
  encodeRemuxProxyMeta,
  isRemuxSegmentUrl,
  isRemuxVariantUrl,
  parseMp4MoovBuffer,
  parseRemuxSegmentUrl,
  parseRemuxVariantUrl,
  probeMkvContainerMeta,
  probeMp4ContainerMeta,
} from "../src/utils/mediaRemux";

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function makeFullBox(type: string, version: number, flags: number, body: Uint8Array): Uint8Array {
  const payload = new Uint8Array(4 + body.length);
  payload[0] = version;
  payload[1] = (flags >> 16) & 0xff;
  payload[2] = (flags >> 8) & 0xff;
  payload[3] = flags & 0xff;
  payload.set(body, 4);
  return makeBox(type, payload);
}

async function generateFixtureBytes(
  tempDir: string,
  ext: "mp4" | "mkv",
  args: string[],
): Promise<Uint8Array> {
  const outPath = join(
    tempDir,
    `fixture-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`,
  );
  const defaultAudio = ext === "mp4" ? ["-c:a", "aac", "-b:a", "96k"] : [];
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x180:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "14",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-g",
      "48",
      "-keyint_min",
      "48",
      "-sc_threshold",
      "0",
      ...defaultAudio,
      ...args,
      outPath,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  const [errText, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) {
    throw new Error(`ffmpeg ${ext} fixture failed (${code}): ${errText}`);
  }
  return new Uint8Array(readFileSync(outPath));
}

async function ffprobeMpegTsBytes(tsBytes: Uint8Array): Promise<{
  streams: Array<{ codec_type?: string; codec_name?: string; start_time?: string }>;
  format?: { start_time?: string; duration?: string };
}> {
  const proc = Bun.spawn(
    [
      "ffprobe",
      "-v",
      "error",
      "-show_streams",
      "-show_format",
      "-of",
      "json",
      "-f",
      "mpegts",
      "pipe:0",
    ],
    {
      stdin: tsBytes,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [outText, errText, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`ffprobe failed (${code}): ${errText}`);
  }
  return JSON.parse(outText);
}

function serveMediaWithRange(
  files: Record<string, { bytes: Uint8Array; contentType: string; ignoreRange?: boolean }>,
) {
  const rangeRequests: Array<{ path: string; range: string | null }> = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const entry = files[url.pathname];
      if (!entry) return new Response("Not Found", { status: 404 });

      const rangeHeader = req.headers.get("range");
      rangeRequests.push({ path: url.pathname, range: rangeHeader });

      if (req.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": entry.contentType,
            "Content-Length": String(entry.bytes.length),
            ...(entry.ignoreRange ? {} : { "Accept-Ranges": "bytes" }),
          },
        });
      }

      if (!entry.ignoreRange && rangeHeader) {
        const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
        if (match) {
          const start = Number(match[1]);
          const end = match[2] ? Math.min(Number(match[2]), entry.bytes.length - 1) : entry.bytes.length - 1;
          if (start >= entry.bytes.length || end < start) {
            return new Response("Range Not Satisfiable", {
              status: 416,
              headers: { "Content-Range": `bytes */${entry.bytes.length}` },
            });
          }
          const slice = entry.bytes.subarray(start, end + 1);
          return new Response(Buffer.from(slice), {
            status: 206,
            headers: {
              "Content-Type": entry.contentType,
              "Content-Length": String(slice.length),
              "Content-Range": `bytes ${start}-${end}/${entry.bytes.length}`,
              "Accept-Ranges": "bytes",
            },
          });
        }
      }

      return new Response(Buffer.from(entry.bytes), {
        status: 200,
        headers: {
          "Content-Type": entry.contentType,
          "Content-Length": String(entry.bytes.length),
        },
      });
    },
  });
  return { server, rangeRequests };
}

describe("MP4/MKV on-demand HLS remuxing", () => {
  let tempDir = "";
  let mp4Faststart: Uint8Array;
  let mp4MoovAtEnd: Uint8Array;
  let mkvAac: Uint8Array;
  let mkvOpus: Uint8Array;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "strix-remux-test-"));
    [mp4Faststart, mp4MoovAtEnd, mkvAac, mkvOpus] = await Promise.all([
      generateFixtureBytes(tempDir, "mp4", ["-movflags", "+faststart"]),
      generateFixtureBytes(tempDir, "mp4", []),
      generateFixtureBytes(tempDir, "mkv", ["-c:a", "aac", "-b:a", "96k"]),
      generateFixtureBytes(tempDir, "mkv", ["-c:a", "libopus", "-b:a", "96k"]),
    ]);
  });

  afterAll(() => {
    remuxService.clearCache();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("aligns keyframe segments cleanly and round-trips proxy tokens & synthetic URLs", () => {
    const segs = buildKeyframeSegments([0, 2, 4, 6, 8, 10, 12], 14, 7);
    expect(segs.length).toBeGreaterThanOrEqual(2);
    expect(segs[0]!.startSec).toBe(0);
    // All intermediate boundaries must match keyframe timestamps.
    for (let i = 1; i < segs.length; i++) {
      expect([2, 4, 6, 8, 10, 12]).toContain(segs[i]!.startSec);
      expect(segs[i]!.startSec).toBe(segs[i - 1]!.endSec);
    }
    expect(segs[segs.length - 1]!.endSec).toBe(14);
    expect(buildKeyframeSegments([0], 10, 7)).toEqual([{ index: 0, startSec: 0, endSec: 10, durationSec: 10 }]);
    expect(buildKeyframeSegments([], 0.2, 7)).toEqual([]);

    const meta = {
      u: "https://cdn.example.com/movie.mkv?token=1",
      r: "https://player.example.com/",
      vc: "hevc" as const,
      ca: false,
      s: "session-1",
    };
    const token = encodeRemuxProxyMeta(meta);
    expect(decodeRemuxProxyMeta(token)).toEqual({
      u: meta.u,
      r: meta.r,
      vc: "hevc",
      ca: false,
      s: "session-1",
    });
    expect(decodeRemuxProxyMeta("not-valid-base64!")).toBeNull();
    expect(
      decodeRemuxProxyMeta(
        Buffer.from(JSON.stringify({ u: "ftp://bad.example/file.mp4", vc: "h264", ca: true })).toString("base64url"),
      ),
    ).toBeNull();

    const varUrl = buildRemuxVariantUrl("https://cdn.example.com/movie.mp4?id=9", "main");
    expect(isRemuxVariantUrl(varUrl)).toBe(true);
    expect(isRemuxVariantUrl("https://cdn.example.com/movie.mp4?id=9")).toBe(false);

    const segUrl = buildRemuxSegmentUrl("https://cdn.example.com/movie.mp4?id=9", 3, 20.5, 28.25);
    expect(isRemuxSegmentUrl(segUrl)).toBe(true);
    expect(parseRemuxSegmentUrl(segUrl)).toEqual({
      sourceUrl: "https://cdn.example.com/movie.mp4?id=9",
      index: 3,
      startSec: 20.5,
      endSec: 28.25,
    });
  });

  it("rejects fragmented mvex MP4s and unsupported codecs in moov parser", () => {
    const mvhdBody = new Uint8Array(96);
    const mvhdView = new DataView(mvhdBody.buffer);
    mvhdView.setUint32(8, 1000, false); // timescale
    mvhdView.setUint32(12, 14000, false); // duration
    const mvhd = makeFullBox("mvhd", 0, 0, mvhdBody);
    const mvex = makeBox("mvex", new Uint8Array(0));
    const fragmentedMoov = makeBox("moov", concatBytes(mvhd, mvex));
    expect(parseMp4MoovBuffer(fragmentedMoov)).toBeNull();

    // Unsupported VP9 video codec without mvex should also return null.
    const hdlrPayload = new Uint8Array(24);
    hdlrPayload[4] = "v".charCodeAt(0);
    hdlrPayload[5] = "i".charCodeAt(0);
    hdlrPayload[6] = "d".charCodeAt(0);
    hdlrPayload[7] = "e".charCodeAt(0);
    const hdlr = makeFullBox("hdlr", 0, 0, hdlrPayload);
    const mdhdBody = new Uint8Array(16);
    new DataView(mdhdBody.buffer).setUint32(8, 24000, false);
    new DataView(mdhdBody.buffer).setUint32(12, 240000, false);
    const mdhd = makeFullBox("mdhd", 0, 0, mdhdBody);
    const vp09Entry = makeBox("vp09", new Uint8Array(16));
    const stsdPayload = new Uint8Array(4 + vp09Entry.length);
    new DataView(stsdPayload.buffer).setUint32(0, 1, false);
    stsdPayload.set(vp09Entry, 4);
    const stsd = makeFullBox("stsd", 0, 0, stsdPayload);
    const stts = makeFullBox("stts", 0, 0, new Uint8Array(4));
    const stbl = makeBox("stbl", concatBytes(stsd, stts));
    const minf = makeBox("minf", stbl);
    const mdia = makeBox("mdia", concatBytes(mdhd, hdlr, minf));
    const trak = makeBox("trak", mdia);
    const vp9Moov = makeBox("moov", concatBytes(mvhd, trak));
    expect(parseMp4MoovBuffer(vp9Moov)).toBeNull();
  });

  it("parses both faststart and moov-at-end MP4s via HTTP Range and remuxes keyframe MPEG-TS segments", async () => {
    const { server, rangeRequests } = serveMediaWithRange({
      "/faststart.mp4": { bytes: mp4Faststart, contentType: "video/mp4" },
      "/moov-end.mp4": { bytes: mp4MoovAtEnd, contentType: "video/mp4" },
      "/no-range.mp4": { bytes: mp4Faststart, contentType: "video/mp4", ignoreRange: true },
    });

    const origCollect = scraperEngine.collectVideo;
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache;
    const origProbeWyzie = subtitleService.probeWyzieSubtitles;
    const origProbeSubdl = subtitleService.probeSubdlSubtitles;

    subtitleService.probeVdrkSubtitleCache = async () => [];
    subtitleService.probeWyzieSubtitles = async () => [];
    subtitleService.probeSubdlSubtitles = async () => [];

    const fastUrl = `http://127.0.0.1:${server.port}/faststart.mp4`;
    const moovEndUrl = `http://127.0.0.1:${server.port}/moov-end.mp4`;
    const noRangeUrl = `http://127.0.0.1:${server.port}/no-range.mp4`;

    try {
      // Direct metadata probe verification (faststart vs moov-at-end)
      const [probeFast, probeEnd, probeNoRange] = await Promise.all([
        probeMp4ContainerMeta(fastUrl, {}),
        probeMp4ContainerMeta(moovEndUrl, {}),
        probeMp4ContainerMeta(noRangeUrl, {}),
      ]);
      expect(probeFast).not.toBeNull();
      expect(probeFast!.meta.videoCodec).toBe("h264");
      expect(probeFast!.meta.copyAudio).toBe(true);
      expect(probeFast!.meta.durationSec).toBeCloseTo(14, 0);
      expect(probeFast!.meta.keyframesSec.length).toBeGreaterThanOrEqual(6);

      expect(probeEnd).not.toBeNull();
      expect(probeEnd!.meta.videoCodec).toBe("h264");
      expect(probeEnd!.meta.copyAudio).toBe(true);
      expect(probeEnd!.meta.durationSec).toBeCloseTo(14, 0);
      expect(probeNoRange).toBeNull();

      // Ensure range requests fetched small headers/moov, not unbounded multi-hundred-MB downloads
      expect(rangeRequests.some((r) => r.path === "/moov-end.mp4" && r.range?.startsWith("bytes="))).toBe(true);

      // End-to-end /scrape-video -> /playlist -> /proxy-remux-seg flow on moov-at-end MP4
      const pageUrl = `https://example.com/watch-mp4-remux-${Date.now()}`;
      scraperEngine.collectVideo = (async () => ({
        url: moovEndUrl,
        method: "GET",
        headers: { referer: "https://player.example.com/" },
        resource_type: "media",
        post_data: null,
      })) as typeof scraperEngine.collectVideo;

      // 1) JSON + proxy=1 returns masterPlaylistUrl as streamUrl
      const jsonRes = await app.handle(
        new Request(
          `http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}&json=1&proxy=1`,
        ),
      );
      expect(jsonRes.status).toBe(200);
      const jsonBody = (await jsonRes.json()) as {
        format: string;
        streamUrl: string;
        masterPlaylistUrl?: string;
      };
      expect(jsonBody.format).toBe("m3u8");
      expect(jsonBody.masterPlaylistUrl).toContain("/scrape-video");
      expect(jsonBody.streamUrl).toBe(jsonBody.masterPlaylistUrl!);

      // 2) Master playlist points to /playlist with remux variant URL
      const masterRes = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}`),
      );
      expect(masterRes.status).toBe(200);
      expect(masterRes.headers.get("Content-Type")).toContain("application/vnd.apple.mpegurl");
      const masterText = await masterRes.text();
      expect(masterText).toContain("#EXT-X-STREAM-INF:");

      const variantLine = masterText
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.includes("/playlist?"));
      expect(variantLine).toBeDefined();

      // 3) Cached payload check must treat remux variant as alive via 16-byte Range probe
      const beforeAliveCount = rangeRequests.length;
      const alive = await playlistHarvesterService.isPayloadAlive(
        {
          url: moovEndUrl,
          format: "m3u8",
          headers: { referer: "https://player.example.com/" },
          body: masterText,
        },
        0,
      );
      expect(alive).toBe(true);
      expect(
        rangeRequests.slice(beforeAliveCount).some((r) => r.path === "/moov-end.mp4" && r.range === "bytes=0-15"),
      ).toBe(true);

      // 4) Fetch media playlist and verify /proxy-remux-seg/ rewriting
      const mediaRes = await app.handle(new Request(variantLine!));
      expect(mediaRes.status).toBe(200);
      const mediaText = await mediaRes.text();
      expect(mediaText).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
      expect(mediaText).toContain("#EXT-X-ENDLIST");

      const segUrls = mediaText
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.includes("/proxy-remux-seg/"));
      expect(segUrls.length).toBeGreaterThanOrEqual(2);

      // 5) Fetch seg-0 and seeked seg-1 and probe both via ffprobe
      const seg0Res = await app.handle(new Request(segUrls[0]!));
      expect(seg0Res.status).toBe(200);
      expect(seg0Res.headers.get("Content-Type")).toBe("video/mp2t");
      const seg0Bytes = new Uint8Array(await seg0Res.arrayBuffer());
      expect(seg0Bytes.length).toBeGreaterThan(1000);
      expect(seg0Bytes[0]).toBe(0x47); // MPEG-TS sync byte

      const probe0 = await ffprobeMpegTsBytes(seg0Bytes);
      expect(probe0.streams.some((s) => s.codec_type === "video" && s.codec_name === "h264")).toBe(true);
      expect(probe0.streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac")).toBe(true);

      const seg1UrlObj = new URL(segUrls[1]!);
      const expectedStartSec = Number(seg1UrlObj.searchParams.get("s"));
      expect(expectedStartSec).toBeGreaterThan(2);

      const seg1Res = await app.handle(new Request(segUrls[1]!));
      expect(seg1Res.status).toBe(200);
      const seg1Bytes = new Uint8Array(await seg1Res.arrayBuffer());
      expect(seg1Bytes[0]).toBe(0x47);
      const probe1 = await ffprobeMpegTsBytes(seg1Bytes);
      expect(probe1.streams.some((s) => s.codec_type === "video" && s.codec_name === "h264")).toBe(true);
      expect(probe1.streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac")).toBe(true);
      const videoStart1 = Number(
        probe1.streams.find((s) => s.codec_type === "video")?.start_time ||
          probe1.format?.start_time ||
          0,
      );
      expect(Math.abs(videoStart1 - expectedStartSec)).toBeLessThan(0.5);

      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);

      // 6) Non-Range upstream must cleanly fall back to direct MP4 (302 / format: "mp4")
      const noRangePage = `https://example.com/watch-mp4-norange-${Date.now()}`;
      scraperEngine.collectVideo = (async () => ({
        url: noRangeUrl,
        method: "GET",
        headers: {},
        resource_type: "media",
        post_data: null,
      })) as typeof scraperEngine.collectVideo;

      const noRangeJsonRes = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(noRangePage)}&json=1`),
      );
      expect(noRangeJsonRes.status).toBe(200);
      const noRangeJson = (await noRangeJsonRes.json()) as { format: string; streamUrl: string };
      expect(noRangeJson.format).toBe("mp4");
      expect(noRangeJson.streamUrl).toBe(noRangeUrl);

      videoScraperService.invalidateCache(noRangePage);
      scraperService.invalidateCache(noRangePage);
    } finally {
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      server.stop(true);
    }
  });

  it("parses MKV Info+Tracks+Cues and transcodes Opus audio to AAC while copying H.264 video", async () => {
    const { server } = serveMediaWithRange({
      "/aac.mkv": { bytes: mkvAac, contentType: "video/x-matroska" },
      "/opus.mkv": { bytes: mkvOpus, contentType: "video/x-matroska" },
    });

    const origCollect = scraperEngine.collectVideo;
    const origProbeVdrk = subtitleService.probeVdrkSubtitleCache;
    const origProbeWyzie = subtitleService.probeWyzieSubtitles;
    const origProbeSubdl = subtitleService.probeSubdlSubtitles;

    subtitleService.probeVdrkSubtitleCache = async () => [];
    subtitleService.probeWyzieSubtitles = async () => [];
    subtitleService.probeSubdlSubtitles = async () => [];

    const aacMkvUrl = `http://127.0.0.1:${server.port}/aac.mkv`;
    const opusMkvUrl = `http://127.0.0.1:${server.port}/opus.mkv`;
    const pageUrl = `https://example.com/watch-mkv-opus-${Date.now()}`;

    try {
      const [probeAac, probeOpus] = await Promise.all([
        probeMkvContainerMeta(aacMkvUrl, {}),
        probeMkvContainerMeta(opusMkvUrl, {}),
      ]);
      expect(probeAac).not.toBeNull();
      expect(probeAac!.meta.videoCodec).toBe("h264");
      expect(probeAac!.meta.copyAudio).toBe(true);
      expect(probeAac!.meta.durationSec).toBeCloseTo(14, 0);
      expect(probeAac!.meta.keyframesSec.length).toBeGreaterThanOrEqual(6);

      expect(probeOpus).not.toBeNull();
      expect(probeOpus!.meta.videoCodec).toBe("h264");
      expect(probeOpus!.meta.copyAudio).toBe(false);
      expect(probeOpus!.meta.durationSec).toBeCloseTo(14, 0);

      scraperEngine.collectVideo = (async () => ({
        url: opusMkvUrl,
        method: "GET",
        headers: {},
        resource_type: "media",
        post_data: null,
      })) as typeof scraperEngine.collectVideo;

      const masterRes = await app.handle(
        new Request(`http://localhost/scrape-video?url=${encodeURIComponent(pageUrl)}`),
      );
      expect(masterRes.status).toBe(200);
      const masterText = await masterRes.text();
      const variantLine = masterText
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.includes("/playlist?"));
      expect(variantLine).toBeDefined();

      const mediaRes = await app.handle(new Request(variantLine!));
      expect(mediaRes.status).toBe(200);
      const mediaText = await mediaRes.text();
      const segUrls = mediaText
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.includes("/proxy-remux-seg/"));
      expect(segUrls.length).toBeGreaterThanOrEqual(2);

      const segRes = await app.handle(new Request(segUrls[0]!));
      expect(segRes.status).toBe(200);
      expect(segRes.headers.get("Content-Type")).toBe("video/mp2t");
      const segBytes = new Uint8Array(await segRes.arrayBuffer());
      const probe = await ffprobeMpegTsBytes(segBytes);
      expect(probe.streams.some((s) => s.codec_type === "video" && s.codec_name === "h264")).toBe(true);
      // Opus MKV must have its audio transcoded to HLS-compatible AAC
      expect(probe.streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac")).toBe(true);

      const seg1UrlObj = new URL(segUrls[1]!);
      const expectedStartSec = Number(seg1UrlObj.searchParams.get("s"));
      const seg1Res = await app.handle(new Request(segUrls[1]!));
      expect(seg1Res.status).toBe(200);
      const seg1Probe = await ffprobeMpegTsBytes(new Uint8Array(await seg1Res.arrayBuffer()));
      expect(seg1Probe.streams.some((s) => s.codec_type === "video" && s.codec_name === "h264")).toBe(true);
      expect(seg1Probe.streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac")).toBe(true);
      const mkvVidStart = Number(seg1Probe.streams.find((s) => s.codec_type === "video")?.start_time || 0);
      const mkvAudStart = Number(seg1Probe.streams.find((s) => s.codec_type === "audio")?.start_time || 0);
      expect(Math.abs(mkvVidStart - expectedStartSec)).toBeLessThan(0.5);
      expect(Math.abs(mkvAudStart - expectedStartSec)).toBeLessThan(0.5);
    } finally {
      scraperEngine.collectVideo = origCollect;
      subtitleService.probeVdrkSubtitleCache = origProbeVdrk;
      subtitleService.probeWyzieSubtitles = origProbeWyzie;
      subtitleService.probeSubdlSubtitles = origProbeSubdl;
      videoScraperService.invalidateCache(pageUrl);
      scraperService.invalidateCache(pageUrl);
      server.stop(true);
    }
  });

  it("rejects private/invalid /proxy-remux-seg URLs and honours AbortSignal", async () => {
    const prevAllow = CONFIG.ALLOW_PRIVATE_PROXY;
    CONFIG.ALLOW_PRIVATE_PROXY = false;
    try {
      const badMeta = encodeRemuxProxyMeta({
        u: "http://169.254.169.254/latest/meta-data.mp4",
        vc: "h264",
        ca: true,
      });
      const res = await app.handle(
        new Request(`http://localhost/proxy-remux-seg/${badMeta}/seg-0.ts?i=0&s=0&e=7`),
      );
      expect(res.status).toBe(400);

      const badTokenRes = await app.handle(
        new Request("http://localhost/proxy-remux-seg/invalid-token/seg-0.ts?i=0&s=0&e=7"),
      );
      expect(badTokenRes.status).toBe(400);
    } finally {
      CONFIG.ALLOW_PRIVATE_PROXY = prevAllow;
    }

    const controller = new AbortController();
    controller.abort();
    await expect(
      remuxService.getRemuxedSegment({
        meta: { u: "https://cdn.example.com/movie.mp4", vc: "h264", ca: true },
        index: 0,
        startSec: 0,
        endSec: 7,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });

  it("releases expired remux cache memory automatically while idle without further get/set calls", async () => {
    const cache = new UnwrappedChunkCache(1024, 60, 512);
    try {
      cache.set("seg-0", {
        bytes: new Uint8Array(256).fill(1),
        contentType: "video/mp2t",
        cacheControl: null,
      });
      cache.set("seg-1", {
        bytes: new Uint8Array(256).fill(2),
        contentType: "video/mp2t",
        cacheControl: null,
      });
      expect(cache.size).toBe(2);
      expect(cache.currentBytes).toBe(512);

      // Idle wait past TTL (60ms) + timer jitter without calling get() or set()
      await Bun.sleep(180);
      expect(cache.size).toBe(0);
      expect(cache.currentBytes).toBe(0);
    } finally {
      cache.destroy();
    }
  });

  it("rebuilds expired remux playlists, skips ffmpeg on HEAD, rejects 200 HTML liveness, normalizes hev1->hvc1, and prioritizes vi over 6+ English subs", async () => {
    expect(parseRemuxVariantUrl("https://cdn.example.com/movie?__strix_remux_rep=mkv")).toEqual({
      sourceUrl: "https://cdn.example.com/movie",
      repKey: "mkv",
      format: "mkv",
    });

    // hev1 in MP4 moov normalizes to hvc1.1.6.L120.90 for HLS compatibility
    const mvhdBody = new Uint8Array(96);
    new DataView(mvhdBody.buffer).setUint32(8, 1000, false);
    new DataView(mvhdBody.buffer).setUint32(12, 10000, false);
    const mvhd = makeFullBox("mvhd", 0, 0, mvhdBody);
    const hdlrPayload = new Uint8Array(24);
    hdlrPayload[4] = "v".charCodeAt(0);
    hdlrPayload[5] = "i".charCodeAt(0);
    hdlrPayload[6] = "d".charCodeAt(0);
    hdlrPayload[7] = "e".charCodeAt(0);
    const hdlr = makeFullBox("hdlr", 0, 0, hdlrPayload);
    const mdhdBody = new Uint8Array(16);
    new DataView(mdhdBody.buffer).setUint32(8, 24000, false);
    new DataView(mdhdBody.buffer).setUint32(12, 240000, false);
    const mdhd = makeFullBox("mdhd", 0, 0, mdhdBody);
    const hev1Entry = makeBox("hev1", new Uint8Array(78));
    const stsdPayload = new Uint8Array(4 + hev1Entry.length);
    new DataView(stsdPayload.buffer).setUint32(0, 1, false);
    stsdPayload.set(hev1Entry, 4);
    const stsd = makeFullBox("stsd", 0, 0, stsdPayload);
    const sttsBody = new Uint8Array(12);
    new DataView(sttsBody.buffer).setUint32(0, 1, false);
    new DataView(sttsBody.buffer).setUint32(4, 240, false);
    new DataView(sttsBody.buffer).setUint32(8, 1000, false);
    const stts = makeFullBox("stts", 0, 0, sttsBody);
    const stbl = makeBox("stbl", concatBytes(stsd, stts));
    const minf = makeBox("minf", stbl);
    const mdia = makeBox("mdia", concatBytes(mdhd, hdlr, minf));
    const trak = makeBox("trak", mdia);
    const hev1Meta = parseMp4MoovBuffer(makeBox("moov", concatBytes(mvhd, trak)));
    expect(hev1Meta).not.toBeNull();
    expect(hev1Meta!.videoCodec).toBe("hevc");
    expect(hev1Meta!.videoCodecsAttr).toBe("hvc1.1.6.L120.90");

    // HEAD /proxy-remux-seg must succeed cleanly without invoking ffmpeg on unreachable URLs
    const headToken = encodeRemuxProxyMeta({
      u: "https://unreachable.invalid/video.mp4",
      vc: "h264",
      ca: true,
    });
    const headRes = await app.handle(
      new Request(`http://localhost/proxy-remux-seg/${headToken}/seg-0.ts?i=0&s=0&e=7`, {
        method: "HEAD",
      }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Type")).toBe("video/mp2t");

    // Serve real MKV with Range + an expired-link 200 HTML endpoint + 7 English & 1 Vietnamese VTT
    const { server } = serveMediaWithRange({
      "/rebuild.mkv": { bytes: mkvAac, contentType: "video/x-matroska" },
    });
    const htmlSrv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/expired.mp4") {
          return new Response("<html>Expired</html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSub\n", {
          status: 200,
          headers: { "Content-Type": "text/vtt" },
        });
      },
    });

    try {
      const rebuildMkvUrl = `http://127.0.0.1:${server.port}/rebuild.mkv`;
      const variantUrl = buildRemuxVariantUrl(rebuildMkvUrl, "mkv");

      // Purge cache (simulating LRU eviction / server restart) -> getProxiedPlaylist rebuilds automatically
      playlistHarvesterService.deleteVariantBodies([variantUrl]);
      const rebuiltPlaylist = await playlistHarvesterService.getProxiedPlaylist(
        variantUrl,
        "https://example.com/",
        "http://localhost:5005",
      );
      expect(rebuiltPlaylist).toContain("/proxy-remux-seg/");
      expect(rebuiltPlaylist).toContain("#EXT-X-ENDLIST");

      // Liveness check must reject a 200 text/html error page on a remux source
      const htmlAlive = await playlistHarvesterService.isPayloadAlive(
        {
          url: `http://127.0.0.1:${htmlSrv.port}/expired.mp4`,
          format: "m3u8",
          headers: {},
          body: `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nhttp://127.0.0.1:${htmlSrv.port}/expired.mp4?__strix_remux_rep=mp4`,
        },
        0,
      );
      expect(htmlAlive).toBe(false);

      // 7 English subs followed by 1 Vietnamese sub must still verify & keep the Vietnamese sub
      const subSvc = new SubtitleService();
      const manyCandidates = [
        ...Array.from({ length: 7 }, (_, i) => ({
          url: `http://127.0.0.1:${htmlSrv.port}/en-${i}.vtt`,
          language: "en",
          label: `English ${i}`,
          format: "vtt" as const,
        })),
        {
          url: `http://127.0.0.1:${htmlSrv.port}/vi.vtt`,
          language: "vi",
          label: "Vietnamese",
          format: "vtt" as const,
        },
      ];
      const verified = await subSvc.verifyAndLoadDirectSubtitles(
        manyCandidates,
        "https://example.com/",
      );
      expect(verified.kept.some((c) => c.language === "vi")).toBe(true);
    } finally {
      server.stop(true);
      htmlSrv.stop(true);
    }
  });
});
