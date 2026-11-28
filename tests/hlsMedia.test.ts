import { createCipheriv } from "node:crypto";
import { describe, expect, it } from "bun:test";
import { probeMediaFirstPts } from "../src/utils/cvUnwrap";
import {
  decryptAes128Cbc,
  deriveHlsAesIv,
  extractMasterVideoMeta,
  parseMediaPlaylistSegments,
  selectAudioPlaylistCandidate,
} from "../src/utils/hlsMedia";
import { PlaylistHarvesterService } from "../src/services/playlistHarvester.service";

function makeTsWithPts(pts: number): Uint8Array {
  const TS = 188;
  const pat = new Uint8Array(TS).fill(0xff);
  pat[0] = 0x47;
  pat[1] = 0x40;
  pat[2] = 0x00;
  pat[3] = 0x10;

  const pkt = new Uint8Array(TS).fill(0xff);
  pkt[0] = 0x47;
  pkt[1] = 0x41; // PUSI=1, pid=0x100
  pkt[2] = 0x00;
  pkt[3] = 0x10;
  pkt[4] = 0x00;
  pkt[5] = 0x00;
  pkt[6] = 0x01;
  pkt[7] = 0xe0;
  pkt[8] = 0x00;
  pkt[9] = 0x00;
  pkt[10] = 0x80;
  pkt[11] = 0x80;
  pkt[12] = 0x05;
  const q = 13;
  const top3 = Math.floor(pts / 0x40000000) & 0x07;
  pkt[q] = 0x21 | (top3 << 1);
  pkt[q + 1] = Math.floor(pts / 0x400000) & 0xff;
  pkt[q + 2] = ((Math.floor(pts / 0x8000) & 0x7f) << 1) | 0x01;
  pkt[q + 3] = Math.floor(pts / 0x80) & 0xff;
  pkt[q + 4] = ((pts & 0x7f) << 1) | 0x01;

  const stuffing = new Uint8Array(TS).fill(0xff);
  stuffing[0] = 0x47;
  stuffing[1] = 0x1f;
  stuffing[2] = 0xff;
  stuffing[3] = 0x10;

  const out = new Uint8Array(TS * 3);
  out.set(pat, 0);
  out.set(pkt, TS);
  out.set(stuffing, TS * 2);
  return out;
}

function encryptAes128Cbc(plain: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array {
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  return new Uint8Array(Buffer.concat([cipher.update(plain), cipher.final()]));
}

describe("hlsMedia", () => {
  it("parses EXT-X-MEDIA-SEQUENCE, AES-128 keys (explicit + sequence IV), EXT-X-MAP, and startTimes", () => {
    const playlist = [
      "#EXTM3U",
      "#EXT-X-VERSION:6",
      "#EXT-X-MEDIA-SEQUENCE:100",
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x0000000000000000000000000000002a',
      "#EXTINF:6.0,",
      "seg100.ts",
      "#EXTINF:6.5,",
      "seg101.ts",
      "#EXT-X-KEY:METHOD=NONE",
      "#EXTINF:5.0,",
      "seg102.ts",
    ].join("\n");

    const segments = parseMediaPlaylistSegments(
      playlist,
      "https://cdn.example.com/hls/v.m3u8?token=abc",
    );
    expect(segments.length).toBe(3);

    expect(segments[0]!).toMatchObject({
      url: "https://cdn.example.com/hls/seg100.ts?token=abc",
      duration: 6.0,
      startTime: 0,
      sequence: 100,
      mapUrl: "https://cdn.example.com/hls/init.mp4?token=abc",
    });
    expect(segments[0]!.key?.method).toBe("AES-128");
    expect(segments[0]!.key?.uri).toBe("https://cdn.example.com/hls/key.bin?token=abc");
    expect(segments[0]!.key?.iv?.[15]).toBe(0x2a);

    expect(segments[1]!.startTime).toBeCloseTo(6.0, 5);
    expect(segments[1]!.sequence).toBe(101);

    expect(segments[2]!.startTime).toBeCloseTo(12.5, 5);
    expect(segments[2]!.sequence).toBe(102);
    expect(segments[2]!.key).toBeUndefined();
  });

  it("derives RFC 8216 sequence IVs and decrypts full and partial AES-128 MPEG-TS segments", () => {
    const key = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    const seq = 17;
    const iv = deriveHlsAesIv(seq);
    expect(iv.length).toBe(16);
    expect(iv[15]).toBe(17);

    const ts = makeTsWithPts(909000);
    const encrypted = encryptAes128Cbc(ts, key, iv);

    const fullDec = decryptAes128Cbc(encrypted, key, iv, false);
    expect(fullDec).not.toBeNull();
    expect(probeMediaFirstPts(fullDec!).firstPts).toBe(909000);

    // Partial head slice (e.g. missing trailing bytes so not multiple of 16)
    const partialSlice = encrypted.subarray(0, encrypted.length - 7);
    const partialDec = decryptAes128Cbc(partialSlice, key, iv, true);
    expect(partialDec).not.toBeNull();
    expect(probeMediaFirstPts(partialDec!).firstPts).toBe(909000);
  });

  it("extracts FRAME-RATE from eligible variant in master playlist", () => {
    const master = [
      "#EXTM3U",
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,FRAME-RATE=23.976',
      "360p.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080,FRAME-RATE=24.000',
      "1080p.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=3840x2160,FRAME-RATE=29.970',
      "4k.m3u8",
    ].join("\n");

    expect(extractMasterVideoMeta(master)).toEqual({ frameRate: 24 });
  });

  it("selects demuxed AUDIO rendition first, otherwise lowest-bandwidth playable variant", () => {
    const demuxedMaster = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio_en.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Desc",CHARACTERISTICS="public.accessibility.describes-video",URI="audio_ad.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="aud"',
      "video_1080p.m3u8",
    ].join("\n");

    const pickedDemuxed = selectAudioPlaylistCandidate(
      demuxedMaster,
      "https://cdn.example.com/master.m3u8",
    );
    expect(pickedDemuxed).toEqual({
      url: "https://cdn.example.com/audio_en.m3u8",
      body: undefined,
      isAudioOnly: true,
    });

    const muxedMaster = [
      "#EXTM3U",
      '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080',
      "1080p.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=640x360',
      "360p.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720',
      "720p.m3u8",
    ].join("\n");

    const pickedMuxed = selectAudioPlaylistCandidate(
      muxedMaster,
      "https://cdn.example.com/master.m3u8",
    );
    expect(pickedMuxed?.url).toBe("https://cdn.example.com/360p.m3u8");
    expect(pickedMuxed?.isAudioOnly).toBe(false);

    const skippedUnplayable = selectAudioPlaylistCandidate(
      muxedMaster,
      "https://cdn.example.com/master.m3u8",
      { unplayableUrls: new Set(["https://cdn.example.com/360p.m3u8"]) },
    );
    expect(skippedUnplayable?.url).toBe("https://cdn.example.com/720p.m3u8");
  });

  it("PlaylistHarvesterService extracts firstPts from AES-128 encrypted seg-0", async () => {
    const key = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i);
    const seq = 5;
    const ts = makeTsWithPts(450000); // 5.00s
    const encSeg = encryptAes128Cbc(ts, key, deriveHlsAesIv(seq));

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/key.bin") return new Response(key);
        if (p === "/seg5.ts") return new Response(Buffer.from(encSeg));
        return new Response("Not found", { status: 404 });
      },
    });

    try {
      const origin = `http://localhost:${server.port}`;
      const playlist = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:6",
        `#EXT-X-MEDIA-SEQUENCE:${seq}`,
        `#EXT-X-KEY:METHOD=AES-128,URI="${origin}/key.bin"`,
        "#EXTINF:6.0,",
        `${origin}/seg5.ts`,
        "#EXT-X-ENDLIST",
      ].join("\n");

      const harvester = new PlaylistHarvesterService();
      const payload = {
        video: {
          url: `${origin}/v.m3u8`,
          format: "m3u8",
          headers: {},
          body: playlist,
        },
      };

      const okCount = await harvester.harvestVariantPlaylists(
        payload,
        undefined,
        { probePts: true },
      );
      expect(okCount).toBe(1);
      expect((payload as any).firstPts).toBe(450000);
    } finally {
      server.stop(true);
    }
  });
});
