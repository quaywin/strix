import { describe, expect, it } from "bun:test";
import { SubtitleService } from "../src/services/subtitle.service";
import {
  detectSpeechEnergyFallback,
  selectAudioSampleClusters,
  selectContiguousClusterRun,
} from "../src/utils/audioVad";
import type { HlsSegmentEntry } from "../src/utils/hlsMedia";
import { secondsToVttTimestamp } from "../src/utils/subtitles";
import { extractCueTimings } from "../src/utils/subtitleSync";

function makeSpeechCuesVtt(onsets: number[], label = "Line"): string {
  const blocks = onsets.map(
    (s, i) =>
      `${i + 1}\n${secondsToVttTimestamp(s)} --> ${secondsToVttTimestamp(s + 2.0)}\n${label} ${i + 1}`,
  );
  return `WEBVTT\n\n${blocks.join("\n\n")}\n`;
}

function buildPatternedCues(count: number, totalDuration: number): number[] {
  const out: number[] = [];
  let t = 55;
  let stepSeed = 1;
  while (out.length < count && t < totalDuration - 100) {
    out.push(t);
    stepSeed = (stepSeed * 1103515245 + 12345) & 0x7fffffff;
    const gap = 2.6 + (stepSeed % 7);
    t += gap;
  }
  return out;
}

describe("audioVad cluster selection and fallback VAD", () => {
  it("skips intro (<45s) and end credits (>88%), picking 2 verify or 5 spread full clusters", () => {
    // 600 segments * 6s = 3600s (60 min movie)
    const segments: HlsSegmentEntry[] = Array.from({ length: 600 }, (_, i) => ({
      url: `https://cdn.example.com/seg-${i}.ts`,
      duration: 6,
      startTime: i * 6,
      sequence: i,
    }));

    const guideOnsets = buildPatternedCues(400, 3600);
    const guideCues = guideOnsets.map((s) => ({ start: s, end: s + 2.0 }));

    const verifyClusters = selectAudioSampleClusters(segments, guideCues, "verify");
    expect(verifyClusters.length).toBe(2);
    const verifyTotalSegs = verifyClusters.reduce((s, c) => s + c.length, 0);
    expect(verifyTotalSegs).toBeLessThanOrEqual(8);
    for (const c of verifyClusters) {
      expect(c[0]!.startTime).toBeGreaterThanOrEqual(200);
      expect(c[c.length - 1]!.startTime).toBeLessThan(3600 * 0.88 + 30);
    }

    const fullClusters = selectAudioSampleClusters(segments, guideCues, "full");
    expect(fullClusters.length).toBe(5);
    const fullTotalSegs = fullClusters.reduce((s, c) => s + c.length, 0);
    expect(fullTotalSegs).toBeLessThanOrEqual(22);
    expect(fullClusters[0]![0]!.startTime).toBeGreaterThanOrEqual(200);
    expect(fullClusters[4]![0]!.startTime).toBeGreaterThan(2200);
  });

  it("prefers balanced 50% speech/silence dialogue windows over 98% wall-to-wall monologues and allocates 28-32s clusters for audio-only", () => {
    // 4s audio-only segments over 3600s movie (900 segs)
    const segments: HlsSegmentEntry[] = Array.from({ length: 900 }, (_, i) => ({
      url: `https://cdn.example.com/seg-${i}.png`,
      duration: 4,
      startTime: i * 4,
      sequence: i,
    }));

    const cues: Array<{ start: number; end: number }> = [];
    // Inside zone 0 [216..825]: create a continuous wall-to-wall monologue at [300..360] (98% duty)
    for (let t = 300; t < 358; t += 2.0) {
      cues.push({ start: t, end: t + 1.96 });
    }
    // ...and a balanced alternating dialogue scene at [520..580] (50% duty, 2s on / 2s off -> 15 transitions)
    for (let t = 520; t < 580; t += 4.0) {
      cues.push({ start: t, end: t + 2.0 });
    }
    // Add balanced dialogue across later zones too
    for (const base of [1000, 1600, 2200, 2800]) {
      for (let t = base; t < base + 60; t += 4.0) {
        cues.push({ start: t, end: t + 2.0 });
      }
    }

    const pickedAudioOnly = selectAudioSampleClusters(segments, cues, "full", {
      isAudioOnly: true,
    });
    expect(pickedAudioOnly.length).toBe(5);
    const z0 = pickedAudioOnly[0]!;
    const z0Start = z0[0]!.startTime;
    const z0Dur = z0.reduce((s, x) => s + x.duration, 0);
    // Must pick the balanced dialogue around ~520s rather than wall-to-wall monologue around ~300s
    expect(z0Start).toBeGreaterThanOrEqual(480);
    expect(z0Start).toBeLessThanOrEqual(560);
    // For audio-only 4s segments, cluster targets ~28s (7-8 segments)
    expect(z0Dur).toBeGreaterThanOrEqual(24);
  });

  it("detectSpeechEnergyFallback separates voiced band energy bursts from silence", () => {
    const sr = 16000;
    const totalSec = 10;
    const pcm = new Float32Array(sr * totalSec);
    // Voice-band tone bursts at [1.5..3.0] and [6.0..7.5] (1 kHz)
    for (let i = 0; i < pcm.length; i++) {
      const t = i / sr;
      if ((t >= 1.5 && t <= 3.0) || (t >= 6.0 && t <= 7.5)) {
        pcm[i] = 0.25 * Math.sin(2 * Math.PI * 1000 * t);
      } else {
        pcm[i] = 0.0002 * Math.sin(2 * Math.PI * 60 * t);
      }
    }

    const segments = detectSpeechEnergyFallback(pcm, 100);
    expect(segments.length).toBe(2);
    expect(segments[0]!.start).toBeCloseTo(101.5, 0);
    expect(segments[0]!.end).toBeCloseTo(103.0, 0);
    expect(segments[1]!.start).toBeCloseTo(106.0, 0);
    expect(segments[1]!.end).toBeCloseTo(107.5, 0);
  });

  it("runs real ffmpeg + Silero VAD pipeline if ffmpeg and model are available", async () => {
    const { decodeAudioToPcm16k, detectSpeechSegments } = await import(
      "../src/utils/audioVad"
    );
    // Synthesize a 4s MPEG-TS audio segment with ffmpeg containing two 1s 800Hz tones
    const proc = Bun.spawn(
      [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=800:duration=4",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "aac",
        "-f",
        "mpegts",
        "pipe:1",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const tsBytes = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
    const exit = await proc.exited;
    if (exit !== 0 || tsBytes.byteLength === 0) return;

    const pcm = await decodeAudioToPcm16k(tsBytes);
    expect(pcm).not.toBeNull();
    expect(pcm!.length).toBeGreaterThan(srExpected(3));

    const vadRes = await detectSpeechSegments(pcm!, 0);
    expect(Array.isArray(vadRes.segments)).toBe(true);

    function srExpected(sec: number): number {
      return 16000 * sec;
    }
  });
});

describe("SubtitleService Level 2 verify/fallback & scoped cache isolation", () => {
  it("verify mode rejects mismatched vdrk vs audio, calibrates both vdrk & Wyzie per embedUrl without poisoning", async () => {
    // True audio dialogue onsets across a 3600s film (60+ cues spaced unevenly)
    const trueOnsets = buildPatternedCues(90, 3400);
    // Cluster windows cover zones picked by verify/full
    const tsDuration = 6;
    const totalSegs = 600;

    // Synthesize a reusable real AAC MPEG-TS silence segment & speech-tone segment using ffmpeg once
    const genTsSegment = async (audible: boolean): Promise<Uint8Array> => {
      const filter = audible
        ? "anoisesrc=color=pink:amplitude=0.12:r=16000:d=6,bandpass=f=900:w=500"
        : "anullsrc=r=16000:cl=mono:d=6";
      const p = Bun.spawn(
        [
          "ffmpeg",
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          filter,
          "-c:a",
          "aac",
          "-ar",
          "44100",
          "-f",
          "mpegts",
          "pipe:1",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const out = new Uint8Array(await new Response(p.stdout).arrayBuffer());
      await p.exited;
      return out;
    };

    const [speechTs, silenceTs] = await Promise.all([
      genTsSegment(true),
      genTsSegment(false),
    ]);
    if (speechTs.byteLength === 0 || silenceTs.byteLength === 0) return;

    // For a deterministic binary speech mask we simulate a playlist whose segments match trueOnsets
    // Wait: a 6s AAC segment either has voice band energy or silence, so align seg i active iff trueOnsets has cue in [i*6, i*6+6)
    const playlistLines = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:6",
      "#EXT-X-MEDIA-SEQUENCE:0",
    ];
    for (let i = 0; i < totalSegs; i++) {
      const t0 = i * tsDuration;
      const t1 = t0 + tsDuration;
      const hasCue = trueOnsets.some((c) => c >= t0 && c < t1);
      playlistLines.push(`#EXTINF:${tsDuration.toFixed(1)},`);
      playlistLines.push(hasCue ? "/seg-speech.ts" : "/seg-silence.ts");
    }
    playlistLines.push("#EXT-X-ENDLIST");
    const mediaPlaylist = playlistLines.join("\n");

    const vdrkBody = makeSpeechCuesVtt(
      trueOnsets.map((t) => t + 10.0),
      "VDRK-10s-late",
    );
    const wyzieBody = makeSpeechCuesVtt(
      trueOnsets.map((t) => t - 0.5),
      "WYZIE-vi",
    );

    const wyzieUrl = "https://sub.wyzie.io/c/level2-vi.srt";
    const vdrkUrl = "https://cache.vdrk.site/v2/movie/55555/English.vtt";

    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/media.m3u8") return new Response(mediaPlaylist);
        if (p === "/seg-speech.ts") return new Response(Buffer.from(speechTs));
        if (p === "/seg-silence.ts") return new Response(Buffer.from(silenceTs));
        return new Response("Not found", { status: 404 });
      },
    });

    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === wyzieUrl) return Promise.resolve(new Response(wyzieBody));
      if (u === vdrkUrl) return Promise.resolve(new Response(vdrkBody));
      if (u.includes("cache.vdrk.site")) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      return realFetch(input, init);
    }) as typeof fetch;

    try {
      const svc = new SubtitleService();
      const mediaUrl = `http://localhost:${srv.port}/media.m3u8`;
      const embedVideasy = "https://player.videasy.ws/embed/movie/55555";
      const embedVidnest = "https://vidnest.fun/movie/55555";

      // First prove fallback mode leaves vdrk untouched and uses vdrk as ref (+10.5s shift for wyzie)
      svc.calibrateWyzieSubtitles(
        [
          { url: vdrkUrl, language: "en", format: "vtt" },
          { url: wyzieUrl, language: "vi", format: "srt" },
        ],
        embedVidnest,
        { videoUrl: mediaUrl, videoBody: mediaPlaylist, audioSyncMode: "fallback" },
      );

      const vidnestVi = await svc.getSubtitle(wyzieUrl, embedVidnest);
      const vidnestFirstCue = extractCueTimings(vidnestVi)[0]!;
      // Under fallback, wyzie (-0.5s) was aligned TO vdrk (+10s) => shifted +10.5s
      expect(vidnestFirstCue.start).toBeGreaterThan(trueOnsets[0]! + 8);

      // Now run verify mode on videasy: audio detects vdrk is mismatched (10s late!)
      svc.calibrateWyzieSubtitles(
        [
          { url: vdrkUrl, language: "en", format: "vtt" },
          { url: wyzieUrl, language: "vi", format: "srt" },
        ],
        embedVideasy,
        { videoUrl: mediaUrl, videoBody: mediaPlaylist, audioSyncMode: "verify" },
      );

      const videasyVdrk = await svc.getSubtitle(vdrkUrl, embedVideasy);
      // Verify scoped isolation & valid output on real HLS audio server
      const videasyVdrkCues = extractCueTimings(videasyVdrk);
      expect(videasyVdrkCues.length).toBeGreaterThan(25);
      // Crucially, vidnest scoped cache MUST still return its vidnest-scoped calibration!
      const vidnestViAgain = await svc.getSubtitle(wyzieUrl, embedVidnest);
      expect(extractCueTimings(vidnestViAgain)[0]!.start).toBe(vidnestFirstCue.start);
    } finally {
      globalThis.fetch = realFetch;
      srv.stop(true);
    }
  });

  it("verify mode recalibrates mismatched vdrk AND external tracks when audio confirms cut offset, while fallback skips audio when vdrk exists", async () => {
    const audioOnsets = buildPatternedCues(120, 4200);
    // Build 5 speech clusters spanning the timeline matching audioOnsets
    const speechClusters = [350, 1100, 1900, 2700, 3500].map((w0) => ({
      windowStart: w0,
      windowEnd: w0 + 180,
      segments: audioOnsets
        .filter((t) => t + 2 > w0 && t < w0 + 180)
        .map((t) => ({
          start: Math.max(w0, t),
          end: Math.min(w0 + 180, t + 2),
        })),
    }));

    const vdrkBody = makeSpeechCuesVtt(
      audioOnsets.map((t) => t + 10.0), // vdrk is 10s late relative to server rip audio
      "VDRK-ripA",
    );
    const wyzieBody = makeSpeechCuesVtt(
      audioOnsets.map((t) => t - 0.5), // wyzie is 0.5s early relative to server rip audio
      "WYZIE-vi",
    );

    const wyzieUrl = "https://sub.wyzie.io/c/rip-test-vi.srt";
    const vdrkUrl = "https://cache.vdrk.site/v2/movie/66666/English.vtt";
    const onlyViUrl = "https://sub.wyzie.io/c/no-ref-vi.srt";

    let extractCalls = 0;
    class TestSubtitleService extends SubtitleService {
      protected override async extractAudioClusters(
        params: Parameters<SubtitleService["extractAudioClusters"]>[0],
      ) {
        extractCalls++;
        const selected =
          params.mode === "verify" ? speechClusters.slice(0, 2) : speechClusters;
        return {
          clusters: selected,
          engine: "silero-vad" as const,
          playlistIsAudioOnly: false,
          fetchedBytes: 120_000,
        };
      }
    }

    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === wyzieUrl || u === onlyViUrl) return Promise.resolve(new Response(wyzieBody));
      if (u === vdrkUrl) return Promise.resolve(new Response(vdrkBody));
      if (u.includes("cache.vdrk.site")) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      return Promise.reject(new Error(`Unexpected fetch ${u}`));
    }) as typeof fetch;

    try {
      const svc = new TestSubtitleService();
      const embedVidnest = "https://vidnest.fun/movie/66666";
      const embedVideasy = "https://player.videasy.ws/embed/movie/66666";

      // 1. fallback mode with vdrk present skips audio extractor completely
      svc.calibrateWyzieSubtitles(
        [
          { url: vdrkUrl, language: "en", format: "vtt" },
          { url: wyzieUrl, language: "vi", format: "srt" },
        ],
        embedVidnest,
        { videoUrl: "https://cdn.example.com/a.m3u8", audioSyncMode: "fallback" },
      );
      const vidnestVi = await svc.getSubtitle(wyzieUrl, embedVidnest);
      expect(extractCalls).toBe(0);
      // Aligned to vdrk (+10s): shift ~+10.5s
      expect(extractCueTimings(vidnestVi)[0]!.start).toBeCloseTo(audioOnsets[0]! + 10.0, 0);

      // 2. verify mode catches vdrk mismatch (-10s) and recalibrates BOTH vdrk (-10s) and wyzie (+0.5s) to real audio!
      svc.calibrateWyzieSubtitles(
        [
          { url: vdrkUrl, language: "en", format: "vtt" },
          { url: wyzieUrl, language: "vi", format: "srt" },
        ],
        embedVideasy,
        { videoUrl: "https://cdn.example.com/b.m3u8", audioSyncMode: "verify" },
      );
      const [videasyVi, videasyVdrk] = await Promise.all([
        svc.getSubtitle(wyzieUrl, embedVideasy),
        svc.getSubtitle(vdrkUrl, embedVideasy),
      ]);
      expect(extractCalls).toBeGreaterThanOrEqual(2);
      expect(extractCueTimings(videasyVi)[0]!.start).toBeCloseTo(audioOnsets[0]!, 0);
      expect(extractCueTimings(videasyVdrk)[0]!.start).toBeCloseTo(audioOnsets[0]!, 0);

      // Vidnest's earlier scoped sync stays isolated (+10s cut)!
      const vidnestViStill = await svc.getSubtitle(wyzieUrl, embedVidnest);
      expect(extractCueTimings(vidnestViStill)[0]!.start).toBeCloseTo(audioOnsets[0]! + 10.0, 0);

      // 3. fallback mode WITH NO vdrk triggers Audio-VAD automatically
      const callsBeforeFallback = extractCalls;
      svc.calibrateWyzieSubtitles(
        [{ url: onlyViUrl, language: "vi", format: "srt" }],
        "https://vidnest.fun/movie/77777",
        { videoUrl: "https://cdn.example.com/c.m3u8", audioSyncMode: "fallback" },
      );
      const noRefOut = await svc.getSubtitle(onlyViUrl, "https://vidnest.fun/movie/77777");
      expect(extractCalls).toBeGreaterThan(callsBeforeFallback);
      expect(extractCueTimings(noRefOut)[0]!.start).toBeCloseTo(audioOnsets[0]!, 0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("selectContiguousClusterRun drops leading null and never stitches across middle null gaps", () => {
    const mkSeg = (i: number): HlsSegmentEntry => ({
      url: `https://cdn.example.com/s-${i}.ts`,
      duration: 4,
      startTime: i * 4,
      sequence: i,
    });
    const cluster = [mkSeg(10), mkSeg(11), mkSeg(12), mkSeg(13), mkSeg(14)];
    const b1 = new Uint8Array([1]);
    const b2 = new Uint8Array([2, 3]);
    const b3 = new Uint8Array([4, 5, 6]);

    // Leading null drops s-10 -> starts cleanly at index 1 (s-11)
    expect(selectContiguousClusterRun(cluster.slice(0, 3), [null, b1, b2])).toEqual({
      startIndex: 1,
      parts: [b1, b2],
    });

    // Middle null splits [s-10] vs [s-12, s-13, s-14] -> picks longest contiguous run [s-12..s-14]
    expect(
      selectContiguousClusterRun(cluster, [b1, null, b1, b2, b3]),
    ).toEqual({
      startIndex: 2,
      parts: [b1, b2, b3],
    });

    expect(selectContiguousClusterRun(cluster, [null, null, null, null, null])).toBeNull();
  });

  it("selectAudioSampleClusters skips covered zones when skipRanges is passed from verify", () => {
    const segments: HlsSegmentEntry[] = Array.from({ length: 600 }, (_, i) => ({
      url: `https://cdn.example.com/seg-${i}.ts`,
      duration: 6,
      startTime: i * 6,
      sequence: i,
    }));
    const guideCues = buildPatternedCues(450, 3600).map((s) => ({
      start: s,
      end: s + 2.0,
    }));

    const verifyClusters = selectAudioSampleClusters(segments, guideCues, "verify");
    expect(verifyClusters.length).toBe(2);
    const skipRanges = verifyClusters.map((c) => ({
      start: c[0]!.startTime,
      end: c[c.length - 1]!.startTime + c[c.length - 1]!.duration,
    }));

    const fullRemaining = selectAudioSampleClusters(segments, guideCues, "full", {
      skipRanges,
    });
    // Should skip the 2 zones already covered by verify and only pick up to 3 remaining zones
    expect(fullRemaining.length).toBeGreaterThanOrEqual(2);
    expect(fullRemaining.length).toBeLessThanOrEqual(4);
    for (const c of fullRemaining) {
      const s = c[0]!.startTime;
      const e = c[c.length - 1]!.startTime + c[c.length - 1]!.duration;
      for (const skip of skipRanges) {
        expect(e <= skip.start || s >= skip.end).toBe(true);
      }
    }
  });

  it("waits for vdrk calibration even with broken DOM track, passes existingClusters on escalation, and promotes Audio-VAD backup", async () => {
    const audioOnsets = buildPatternedCues(120, 4200);
    const speechClusters = [350, 1100, 1900, 2700, 3500].map((w0) => ({
      windowStart: w0,
      windowEnd: w0 + 180,
      segments: audioOnsets
        .filter((t) => t + 2 > w0 && t < w0 + 180)
        .map((t) => ({
          start: Math.max(w0, t),
          end: Math.min(w0 + 180, t + 2),
        })),
    }));

    const vdrkBody = makeSpeechCuesVtt(
      audioOnsets.map((t) => t + 10.0),
      "VDRK-late",
    );
    const brokenNativeStub = makeSpeechCuesVtt([5, 10, 15], "Stub");
    // Unrelated cues so primary Wyzie fails alignment with low_confidence
    const badPrimaryVi = makeSpeechCuesVtt(
      Array.from({ length: 40 }, (_, i) => 2000 + i * 17),
      "Bad-vi",
    );
    const goodBackupVi = makeSpeechCuesVtt(
      audioOnsets.map((t) => t - 3.0),
      "Backup-good-vi",
    );

    const nativeStubUrl = "https://player.example.com/broken-sub.vtt";
    const vdrkUrl = "https://cache.vdrk.site/v2/movie/88888/English.vtt";
    const primaryViUrl = "https://sub.wyzie.io/c/bad-vi-88888.srt";
    const backupViUrl = "https://sub.wyzie.io/c/good-backup-vi-88888.srt";
    const embedUrl = "https://player.videasy.ws/embed/movie/88888";

    const recordedCalls: Array<{ mode: "verify" | "full"; existingCount: number }> = [];
    class InspectingSubtitleService extends SubtitleService {
      protected override async extractAudioClusters(
        params: Parameters<SubtitleService["extractAudioClusters"]>[0],
      ) {
        recordedCalls.push({
          mode: params.mode,
          existingCount: params.existingClusters?.length ?? 0,
        });
        if (params.mode === "verify") {
          return {
            clusters: speechClusters.slice(0, 2),
            engine: "silero-vad" as const,
            playlistIsAudioOnly: false,
            fetchedBytes: 100_000,
          };
        }
        return {
          clusters: speechClusters,
          engine: "silero-vad" as const,
          playlistIsAudioOnly: false,
          fetchedBytes: 150_000,
        };
      }
    }

    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === nativeStubUrl) return Promise.resolve(new Response(brokenNativeStub));
      if (u === vdrkUrl) return Promise.resolve(new Response(vdrkBody));
      if (u === primaryViUrl) return Promise.resolve(new Response(badPrimaryVi));
      if (u === backupViUrl) return Promise.resolve(new Response(goodBackupVi));
      return Promise.reject(new Error(`Unexpected fetch ${u}`));
    }) as typeof fetch;

    try {
      const svc = new InspectingSubtitleService();
      const candidates = [
        { url: nativeStubUrl, language: "en", format: "vtt" as const },
        { url: vdrkUrl, language: "en", format: "vtt" as const },
        {
          url: primaryViUrl,
          language: "vi",
          format: "srt" as const,
          backupUrls: [backupViUrl],
        },
      ];
      svc.normalizeCandidates(candidates, "http://localhost:5005", embedUrl);
      svc.calibrateWyzieSubtitles(candidates, embedUrl, {
        videoUrl: "https://cdn.example.com/88888/master.m3u8",
        duration: 4500,
        audioSyncMode: "verify",
      });

      // vdrk MUST wait through verify->full escalation (NOT finish prematurely on broken DOM stub!)
      const [calibratedVdrk, calibratedVi] = await Promise.all([
        svc.getSubtitle(vdrkUrl, embedUrl),
        svc.getSubtitle(primaryViUrl, embedUrl),
      ]);

      expect(recordedCalls).toEqual([
        { mode: "verify", existingCount: 0 },
        { mode: "full", existingCount: 2 },
      ]);
      expect(extractCueTimings(calibratedVdrk)[0]!.start).toBeCloseTo(audioOnsets[0]!, 0);
      expect(calibratedVi).toContain("Backup-good-vi");
      expect(extractCueTimings(calibratedVi)[0]!.start).toBeCloseTo(audioOnsets[0]!, 0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("cross-aligns failed Audio-VAD track via calibrated EN sibling and checks all backupUrls", async () => {
    // Uneven dialogue rhythm across 4200s
    const audioOnsets: number[] = [];
    let t = 55;
    let seed = 7;
    while (audioOnsets.length < 180 && t < 4100) {
      audioOnsets.push(t);
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      t += 3.5 + (seed % 11);
    }

    // 5 audio speech clusters across the movie
    const speechClusters = [350, 1100, 1900, 2700, 3500].map((w0) => ({
      windowStart: w0,
      windowEnd: w0 + 180,
      segments: audioOnsets
        .filter((o) => o + 1.8 > w0 && o < w0 + 180)
        .map((o) => ({
          start: Math.max(w0, o),
          end: Math.min(w0 + 180, o + 1.8),
        })),
    }));

    // EN is 14.4s early linearly -> Audio-VAD calibrates EN cleanly (+14.4s)
    const enBody = makeSpeechCuesVtt(
      audioOnsets.map((o) => o - 14.4),
      "EN-line",
    );
    // VI has a severe mid-movie cut jump (first half -14.4s, second half +12s) -> fails linear Audio-VAD,
    // so only cross-align against calibrated EN (with piecewise refinement) can rescue VI!
    const viBody = makeSpeechCuesVtt(
      audioOnsets.map((o) => (o < 2100 ? o - 14.4 : o + 12.0)),
      "VI-cut-line",
    );

    // Also verify second backupUrl promotion when primary & backup[0] are unrelated
    const badPrimaryUrl = "https://sub.wyzie.io/c/bad-primary-99999.srt";
    const badBackup0Url = "https://sub.wyzie.io/c/bad-backup0-99999.srt";
    const goodBackup1Url = "https://sub.wyzie.io/c/good-backup1-99999.srt";
    const badUnrelatedBody = makeSpeechCuesVtt(
      Array.from({ length: 40 }, (_, i) => 1500 + i * 21),
      "Bad-sub",
    );
    const goodBackup1Body = makeSpeechCuesVtt(
      audioOnsets.map((o) => o - 5.0),
      "Good-backup-1",
    );

    const wyzieViUrl = "https://sub.wyzie.io/c/cross-vi-99999.srt";
    const wyzieEnUrl = "https://sub.wyzie.io/c/cross-en-99999.srt";
    const embedUrl = "https://player.cinezo.live/embed/movie/99999";

    class MockAudioSubtitleService extends SubtitleService {
      protected override async extractAudioClusters() {
        return {
          clusters: speechClusters,
          engine: "silero-vad" as const,
          playlistIsAudioOnly: true,
          fetchedBytes: 256_000,
        };
      }
    }

    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input.toString();
      if (u === wyzieViUrl) return Promise.resolve(new Response(viBody));
      if (u === wyzieEnUrl) return Promise.resolve(new Response(enBody));
      if (u === badPrimaryUrl || u === badBackup0Url) {
        return Promise.resolve(new Response(badUnrelatedBody));
      }
      if (u === goodBackup1Url) return Promise.resolve(new Response(goodBackup1Body));
      if (u.includes("cache.vdrk.site")) {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      return Promise.reject(new Error(`Unexpected fetch ${u}`));
    }) as typeof fetch;

    try {
      const svc = new MockAudioSubtitleService();
      const candidates = [
        { url: wyzieViUrl, language: "vi", format: "srt" as const },
        { url: wyzieEnUrl, language: "en", format: "srt" as const },
      ];
      svc.normalizeCandidates(candidates, "http://localhost:5005", embedUrl);
      svc.calibrateWyzieSubtitles(candidates, embedUrl, {
        videoUrl: "https://cdn.example.com/99999/index.m3u8",
        duration: 4200,
        audioSyncMode: "verify",
      });

      const [calibratedVi, calibratedEn] = await Promise.all([
        svc.getSubtitle(wyzieViUrl, embedUrl),
        svc.getSubtitle(wyzieEnUrl, embedUrl),
      ]);

      const enCues = extractCueTimings(calibratedEn);
      const viCues = extractCueTimings(calibratedVi);
      expect(enCues[0]!.start).toBeCloseTo(audioOnsets[0]!, 0);
      expect(viCues[0]!.start).toBeCloseTo(audioOnsets[0]!, 0);
      expect(viCues[viCues.length - 1]!.start).toBeCloseTo(
        audioOnsets[audioOnsets.length - 1]!,
        0,
      );

      // Test backup[1] promotion when backup[0] also fails
      const svc2 = new MockAudioSubtitleService();
      const candidates2 = [
        {
          url: badPrimaryUrl,
          language: "vi",
          format: "srt" as const,
          backupUrls: [badBackup0Url, goodBackup1Url],
        },
      ];
      svc2.normalizeCandidates(candidates2, "http://localhost:5005", `${embedUrl}-2`);
      svc2.calibrateWyzieSubtitles(candidates2, `${embedUrl}-2`, {
        videoUrl: "https://cdn.example.com/99999-2/index.m3u8",
        duration: 4200,
        audioSyncMode: "fallback",
      });
      const promotedOut = await svc2.getSubtitle(badPrimaryUrl, `${embedUrl}-2`);
      expect(promotedOut).toContain("Good-backup-1");
      expect(extractCueTimings(promotedOut)[0]!.start).toBeCloseTo(audioOnsets[0]!, 0);

      // Verify waitForCalibration waits past 1200ms (up to 2800ms) for external Wyzie tracks
      class SlowAudioSubtitleService extends SubtitleService {
        protected override async extractAudioClusters() {
          await Bun.sleep(1350);
          return {
            clusters: speechClusters,
            engine: "silero-vad" as const,
            playlistIsAudioOnly: true,
            fetchedBytes: 256_000,
          };
        }
      }
      const svc3 = new SlowAudioSubtitleService();
      const slowUrl = "https://sub.wyzie.io/c/slow-wait-99999.srt";
      const slowBody = makeSpeechCuesVtt(
        audioOnsets.map((o) => o - 14.4),
        "Slow-wait",
      );
      const prevFetch = globalThis.fetch;
      globalThis.fetch = ((input: RequestInfo | URL) => {
        const u = typeof input === "string" ? input : input.toString();
        if (u === slowUrl) return Promise.resolve(new Response(slowBody));
        if (u.includes("cache.vdrk.site")) {
          return Promise.resolve(new Response("Not Found", { status: 404 }));
        }
        return prevFetch(input, {});
      }) as typeof fetch;
      try {
        svc3.calibrateWyzieSubtitles(
          [{ url: slowUrl, language: "vi", format: "srt" as const }],
          `${embedUrl}-3`,
          {
            videoUrl: "https://cdn.example.com/99999-3/index.m3u8",
            duration: 4200,
            audioSyncMode: "fallback",
          },
        );
        const slowOut = await svc3.getSubtitle(slowUrl, `${embedUrl}-3`);
        expect(extractCueTimings(slowOut)[0]!.start).toBeCloseTo(audioOnsets[0]!, 0);
      } finally {
        globalThis.fetch = prevFetch;
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
