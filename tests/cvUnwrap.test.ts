import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import zlib from "node:zlib";
import { app } from "../index";
import {
  DISGUISED_SEGMENT_REGEX,
  extractFirstMpegTsPts,
  hasDisguisedMediaSegments,
  isBmp,
  isFmp4Segment,
  isPng,
  isWebP,
  needsUnwrap,
  probeMediaFirstPts,
  unwrapChunk,
  unwrapChunkAsync,
} from "../src/utils/cvUnwrap";
import { proxyChunkUrl, resolveUrlWithBaseParams } from "../src/utils/m3u8";

describe("cvUnwrap", () => {
  const TS_SYNC = 0x47;
  const TS_PACKET = 188;

  it("identifies PNG and WebP headers", () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(isPng(png)).toBe(true);
    expect(isWebP(png)).toBe(false);

    const webp = new Uint8Array([
      82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80,
    ]);
    expect(isWebP(webp)).toBe(true);
    expect(isPng(webp)).toBe(false);
  });

  it("returns false for raw MPEG-TS segments", () => {
    // 2 valid 188-byte packets starting with 0x47
    const rawTs = new Uint8Array(TS_PACKET * 2);
    rawTs[0] = TS_SYNC;
    rawTs[TS_PACKET] = TS_SYNC;

    expect(needsUnwrap(rawTs)).toBe(false);
    const result = unwrapChunk(rawTs);
    expect(result).toBe(rawTs);
  });

  it("unwraps Cinevid TikTok-CDN disguised PNG chunk to valid MPEG-TS", () => {
    if (!fs.existsSync("/tmp/test_chunk.png")) {
      return;
    }

    const disguised = new Uint8Array(fs.readFileSync("/tmp/test_chunk.png"));
    expect(needsUnwrap(disguised)).toBe(true);

    const unwrapped = unwrapChunk(disguised);
    expect(unwrapped.length).toBeGreaterThan(0);
    expect(unwrapped[0]).toBe(TS_SYNC);
    expect(unwrapped[TS_PACKET]).toBe(TS_SYNC);
    expect(unwrapped.length % TS_PACKET).toBe(0);

    // If expected file exists, verify exact match
    if (fs.existsSync("/tmp/test_unwrapped.ts")) {
      const expected = new Uint8Array(fs.readFileSync("/tmp/test_unwrapped.ts"));
      expect(unwrapped.length).toBe(expected.length);
      expect(Buffer.from(unwrapped).equals(Buffer.from(expected))).toBe(true);
    }
  });

  it("leaves normal PNG image untouched if it contains no video", () => {
    // A minimal 1x1 valid PNG image
    const minimalPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const pngBytes = new Uint8Array(minimalPng);
    const result = unwrapChunk(pngBytes);
    // Should be returned as-is (not corrupted)
    expect(Buffer.from(result).equals(minimalPng)).toBe(true);
  });

  it("unwraps disguised chunks through /proxy-chunk endpoint", async () => {
    if (!fs.existsSync("/tmp/test_chunk.png")) {
      return;
    }

    // Mock an upstream server delivering the disguised PNG chunk
    const testChunk = fs.readFileSync("/tmp/test_chunk.png");
    const mockServer = Bun.serve({
      port: 0,
      fetch(req) {
        return new Response(testChunk, {
          headers: {
            "Content-Type": "image/png",
            "Content-Length": testChunk.length.toString(),
          },
        });
      },
    });

    try {
      const chunkUrl = `http://localhost:${mockServer.port}/segment-0.png`;
      const res = await app.handle(
        new Request(
          `http://localhost/proxy-chunk?url=${encodeURIComponent(chunkUrl)}`,
        ),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("video/mp2t");

      const body = new Uint8Array(await res.arrayBuffer());
      expect(body[0]).toBe(TS_SYNC);
      expect(body[TS_PACKET]).toBe(TS_SYNC);
      expect(body.length % TS_PACKET).toBe(0);
    } finally {
      mockServer.stop();
    }
  });

  it("unwraps Matchora disguised PNG chunk using iTXt compressed metadata into MPEG-TS", () => {
    // Build a mock TS buffer of 2 packets
    const mockTs = new Uint8Array(TS_PACKET * 2);
    mockTs[0] = TS_SYNC;
    mockTs[1] = 0x10;
    mockTs[TS_PACKET] = TS_SYNC;
    mockTs[TS_PACKET + 1] = 0x20;

    const base64Ts = Buffer.from(mockTs).toString("base64");
    const compressedText = zlib.deflateSync(Buffer.from(base64Ts, "utf8"));

    // Construct valid PNG with IHDR, iTXt, and IEND
    const keyword = Buffer.from("payload-0001\0", "utf8");
    const itxtData = Buffer.concat([
      keyword,
      Buffer.from([1, 0, 0]), // compFlag=1, compMethod=0, langTag="" (null)
      Buffer.from([0]), // transKeyword="" (null)
      compressedText,
    ]);

    // PNG signature (8) + IHDR (25) + iTXt chunk + IEND (12)
    const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = Buffer.from([
      0, 0, 0, 13, // length 13
      73, 72, 68, 82, // IHDR
      0, 0, 0, 1, // w=1
      0, 0, 0, 1, // h=1
      8, 6, 0, 0, 0, // 8-bit RGBA
      0x1f, 0x15, 0xc4, 0x89, // CRC
    ]);

    const itxtLen = Buffer.alloc(4);
    itxtLen.writeUInt32BE(itxtData.length, 0);
    const itxtTag = Buffer.from("iTXt", "ascii");
    const itxtCrc = Buffer.alloc(4); // Dummy CRC

    const iend = Buffer.from([
      0, 0, 0, 0,
      73, 69, 78, 68,
      0xae, 0x42, 0x60, 0x82,
    ]);

    const pngWithItxt = Buffer.concat([
      pngSig,
      ihdr,
      itxtLen,
      itxtTag,
      itxtData,
      itxtCrc,
      iend,
    ]);

    const result = unwrapChunk(new Uint8Array(pngWithItxt));
    expect(result.length).toBe(mockTs.length);
    expect(result[0]).toBe(TS_SYNC);
    expect(result[TS_PACKET]).toBe(TS_SYNC);
    expect(Buffer.from(result).equals(Buffer.from(mockTs))).toBe(true);
  });

  describe("hasDisguisedMediaSegments", () => {
    it("identifies playlists with TikTok-CDN and disguised image segments", () => {
      const tiktokPlaylist = `#EXTM3U
#EXT-X-VERSION:3
#EXTINF:6.0,
https://p19-common-sign.tiktokcdn-us.com/tiktok-obj-tx/abc~tplv-tiktokx-origin.image?dr=9636
`;
      expect(hasDisguisedMediaSegments(tiktokPlaylist)).toBe(true);

      const pngPlaylist = `#EXTM3U
#EXTINF:4.0,
chunk-001.png
`;
      expect(hasDisguisedMediaSegments(pngPlaylist)).toBe(true);

      const webpPlaylist = `#EXTM3U
#EXTINF:4.0,
https://example.com/hls/chunk.webp?token=123
`;
      expect(hasDisguisedMediaSegments(webpPlaylist)).toBe(true);
    });

    it("returns false for standard MPEG-TS and fMP4 playlists", () => {
      const standardTs = `#EXTM3U
#EXT-X-VERSION:3
#EXTINF:4.0,
chunk-001.ts
`;
      expect(hasDisguisedMediaSegments(standardTs)).toBe(false);

      const fmp4 = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
chunk-001.m4s
`;
      expect(hasDisguisedMediaSegments(fmp4)).toBe(false);
    });

    it("returns false for master playlists without #EXTINF", () => {
      const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000
chunk.image.m3u8
`;
      expect(hasDisguisedMediaSegments(master)).toBe(false);
    });
  });

  describe("Auto-proxy and auto-unwrap disguised streams", () => {
    it("automatically proxies and unwraps disguised chunks on /scrape-stream when proxy=1", async () => {
      const { handleScrapeStream } = await import("../src/routes/stream.route");
      const { scraperService } = await import("../src/services/scraper.service");

      const playlistBody = `#EXTM3U
#EXT-X-VERSION:3
#EXTINF:6.0,
https://p19-common-sign.tiktokcdn-us.com/tiktok-obj-tx/test~tplv-tiktokx-origin.image?token=xyz
`;
      const origExtract = scraperService.extractStream.bind(scraperService);
      scraperService.extractStream = async () => ({
        url: "https://example.com/stream.m3u8",
        body: playlistBody,
        headers: { referer: "https://damitv.st/" },
        fromCache: false,
        extractedAt: Date.now(),
      });

      try {
        const req = new Request("http://localhost:5005/scrape-stream?url=https%3A%2F%2Fdamitv.st%2Fplayer&proxy=1");
        const res = await handleScrapeStream(
          {
            url: "https://damitv.st/player",
            proxy: "1",
            // Notice: proxy_segments and unwrap are NOT provided!
          },
          req,
        );

        expect(res.status).toBe(200);
        const bodyText = await res.text();
        // Segments should be automatically routed through /proxy-chunk with unwrap=1
        expect(bodyText).toContain("/proxy-chunk/");
        expect(bodyText).toContain("unwrap=1");
        expect(bodyText).toContain("referer=https%3A%2F%2Fdamitv.st%2F");
      } finally {
        scraperService.extractStream = origExtract;
      }
    });
  });

  describe("KWP1 PNG pixel packing and Step-5 container guard", () => {
    function makePngChunk(type: string, data: Uint8Array): Uint8Array {
      const out = new Uint8Array(12 + data.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(data, 8);
      dv.setUint32(8 + data.length, 0); // dummy CRC (parsers do not validate CRC)
      return out;
    }

    function encodeRgbPng(
      pixels: Uint8Array,
      width: number,
      height: number,
      rowFilters: number[] = [0, 1, 2, 3, 4],
      deflateLevel: number = 6,
    ): Uint8Array {
      const bpp = 3;
      const stride = width * bpp;
      const filtered = new Uint8Array(height * (1 + stride));

      const paeth = (a: number, b: number, c: number) => {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        if (pa <= pb && pa <= pc) return a;
        if (pb <= pc) return b;
        return c;
      };

      for (let row = 0; row < height; row++) {
        const ft = rowFilters[row % rowFilters.length] ?? 0;
        const rowOff = row * (1 + stride);
        filtered[rowOff] = ft;
        const currStart = row * stride;
        const prevStart = (row - 1) * stride;

        for (let x = 0; x < stride; x++) {
          const val = pixels[currStart + x] ?? 0;
          const a = x >= bpp ? (pixels[currStart + x - bpp] ?? 0) : 0;
          const b = row > 0 ? (pixels[prevStart + x] ?? 0) : 0;
          const c = row > 0 && x >= bpp ? (pixels[prevStart + x - bpp] ?? 0) : 0;
          let enc = val;
          if (ft === 1) enc = val - a;
          else if (ft === 2) enc = val - b;
          else if (ft === 3) enc = val - ((a + b) >> 1);
          else if (ft === 4) enc = val - paeth(a, b, c);
          filtered[rowOff + 1 + x] = enc & 0xff;
        }
      }

      const pngSig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const ihdrData = new Uint8Array(13);
      const ihdrDv = new DataView(ihdrData.buffer);
      ihdrDv.setUint32(0, width);
      ihdrDv.setUint32(4, height);
      ihdrData[8] = 8; // bit depth
      ihdrData[9] = 2; // RGB
      const compressedIdat = new Uint8Array(
        zlib.deflateSync(filtered, { level: deflateLevel }),
      );

      const parts = [
        pngSig,
        makePngChunk("IHDR", ihdrData),
        makePngChunk("IDAT", compressedIdat),
        makePngChunk("IEND", new Uint8Array(0)),
      ];
      const totalLen = parts.reduce((sum, p) => sum + p.length, 0);
      const out = new Uint8Array(totalLen);
      let pos = 0;
      for (const p of parts) {
        out.set(p, pos);
        pos += p.length;
      }
      return out;
    }

    function buildValidTsPackets(packetCount: number): Uint8Array {
      const ts = new Uint8Array(packetCount * TS_PACKET);
      for (let p = 0; p < packetCount; p++) {
        const base = p * TS_PACKET;
        ts[base] = TS_SYNC;
        ts[base + 1] = 0x40;
        ts[base + 2] = p & 0xff;
        ts[base + 3] = 0x10;
        for (let i = 4; i < TS_PACKET; i++) {
          ts[base + i] = (p * 37 + i) & 0xff;
        }
      }
      return ts;
    }

    it("unwraps KWP1 pixel-packed PNGs via unwrapChunk, unwrapChunkAsync, and /proxy-chunk", async () => {
      const mockTs = buildValidTsPackets(6); // 1128 bytes
      // 8-byte KWP1 header + 1128 TS bytes = 1136 bytes; pack into 20x20 RGB = 1200 bytes
      const width = 20;
      const height = 20;
      const pixels = new Uint8Array(width * height * 3);
      pixels.fill(0xff); // trailing padding as seen in live segments
      pixels.set(Buffer.from("KWP1", "ascii"), 0);
      new DataView(pixels.buffer).setUint32(4, mockTs.length);
      pixels.set(mockTs, 8);

      const pngBytes = encodeRgbPng(pixels, width, height, [0, 1, 2, 3, 4]);
      expect(needsUnwrap(pngBytes)).toBe(true);

      const syncOut = unwrapChunk(pngBytes);
      expect(syncOut.length).toBe(mockTs.length);
      expect(Buffer.from(syncOut).equals(Buffer.from(mockTs))).toBe(true);

      const asyncOut = await unwrapChunkAsync(pngBytes);
      expect(asyncOut.length).toBe(mockTs.length);
      expect(Buffer.from(asyncOut).equals(Buffer.from(mockTs))).toBe(true);

      const mockServer = Bun.serve({
        port: 0,
        fetch() {
          return new Response(pngBytes as BodyInit, {
            headers: {
              "Content-Type": "image/png",
              "Content-Length": pngBytes.byteLength.toString(),
            },
          });
        },
      });

      try {
        const chunkUrl = `http://localhost:${mockServer.port}/abc~tplv-tiktokx-origin.image`;
        const res = await app.handle(
          new Request(
            `http://localhost/proxy-chunk/segment.ts?url=${encodeURIComponent(chunkUrl)}&unwrap=1`,
          ),
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("video/mp2t");
        expect(res.headers.get("Content-Length")).toBe(String(mockTs.length));
        const body = new Uint8Array(await res.arrayBuffer());
        expect(Buffer.from(body).equals(Buffer.from(mockTs))).toBe(true);
      } finally {
        mockServer.stop();
      }
    });

    it("does not false-match 0x47 patterns inside PNG IDAT in Step 5", async () => {
      // Build stored (level 0) PNG whose pixel bytes contain fake 0x47 at 188-byte steps,
      // prefixed by non-TS header bytes so PNG chunk/pixel extractors all reject it cleanly.
      const fakeTsInsidePixels = buildValidTsPackets(4);
      const width = 20;
      const height = 16; // 960 bytes RGB
      const pixels = new Uint8Array(width * height * 3);
      pixels.set([0xde, 0xad, 0xbe, 0xef, 0x00, 0x00, 0x00, 0x00], 0);
      pixels.set(fakeTsInsidePixels, 16);

      const pngBytes = encodeRgbPng(pixels, width, height, [0], 0);

      const syncOut = unwrapChunk(pngBytes);
      expect(syncOut).toBe(pngBytes);

      const asyncOut = await unwrapChunkAsync(pngBytes);
      expect(asyncOut).toBe(pngBytes);
    });

    it("still extracts trailing polyglot MPEG-TS appended after PNG IEND", async () => {
      const minimalPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const trailingTs = buildValidTsPackets(4);
      const polyglot = new Uint8Array(minimalPng.length + trailingTs.length);
      polyglot.set(minimalPng, 0);
      polyglot.set(trailingTs, minimalPng.length);

      const syncOut = unwrapChunk(polyglot);
      expect(syncOut.length).toBe(trailingTs.length);
      expect(Buffer.from(syncOut).equals(Buffer.from(trailingTs))).toBe(true);

      const asyncOut = await unwrapChunkAsync(polyglot);
      expect(asyncOut.length).toBe(trailingTs.length);
      expect(Buffer.from(asyncOut).equals(Buffer.from(trailingTs))).toBe(true);
    });

    it("emits segment.ts in proxyChunkUrl when unwrap=1 is set on disguised image URLs", () => {
      const unwrappedImgUrl = proxyChunkUrl(
        "http://localhost:5005",
        "https://p16-common-sign.tiktokcdn-us.com/tiktok-obj-tx/abc~tplv-tiktokx-origin.image?x=1",
        "url=test&unwrap=1",
      );
      expect(unwrappedImgUrl).toBe(
        "http://localhost:5005/proxy-chunk/segment.ts?url=test&unwrap=1",
      );

      const disguisedXmlUrl = proxyChunkUrl(
        "http://localhost:5005",
        "https://cdn.example.com/seg-1.xml?t=1",
        "url=test",
      );
      expect(disguisedXmlUrl).toBe(
        "http://localhost:5005/proxy-chunk/segment.mp4?url=test",
      );

      const nestedM3u8Url = proxyChunkUrl(
        "http://localhost:5005",
        "https://cdn.example.com/playlist.m3u8?t=1",
        "url=test&unwrap=1",
      );
      expect(nestedM3u8Url).toBe(
        "http://localhost:5005/proxy-chunk/segment.m3u8?url=test&unwrap=1",
      );
    });
  });

  describe("Extended containers, fMP4, PNG formats, and compressed chunks", () => {
    function makeChunk(type: string, data: Uint8Array): Uint8Array {
      const out = new Uint8Array(12 + data.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(data, 8);
      return out;
    }

    function encodePng(
      pixels: Uint8Array,
      width: number,
      height: number,
      colorType: 0 | 2 | 4 | 6,
      rowFilters: number[] = [0, 1, 2, 3, 4],
    ): Uint8Array {
      const bpp =
        colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
      const stride = width * bpp;
      const filtered = new Uint8Array(height * (1 + stride));

      const paeth = (a: number, b: number, c: number) => {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        if (pa <= pb && pa <= pc) return a;
        if (pb <= pc) return b;
        return c;
      };

      for (let row = 0; row < height; row++) {
        const ft = rowFilters[row % rowFilters.length] ?? 0;
        const rowOff = row * (1 + stride);
        filtered[rowOff] = ft;
        const currStart = row * stride;
        const prevStart = (row - 1) * stride;
        for (let x = 0; x < stride; x++) {
          const val = pixels[currStart + x] ?? 0;
          const a = x >= bpp ? (pixels[currStart + x - bpp] ?? 0) : 0;
          const b = row > 0 ? (pixels[prevStart + x] ?? 0) : 0;
          const c = row > 0 && x >= bpp ? (pixels[prevStart + x - bpp] ?? 0) : 0;
          let enc = val;
          if (ft === 1) enc = val - a;
          else if (ft === 2) enc = val - b;
          else if (ft === 3) enc = val - ((a + b) >> 1);
          else if (ft === 4) enc = val - paeth(a, b, c);
          filtered[rowOff + 1 + x] = enc & 0xff;
        }
      }

      const ihdr = new Uint8Array(13);
      const dv = new DataView(ihdr.buffer);
      dv.setUint32(0, width);
      dv.setUint32(4, height);
      ihdr[8] = 8;
      ihdr[9] = colorType;

      return new Uint8Array(
        Buffer.concat([
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          makeChunk("IHDR", ihdr),
          makeChunk("IDAT", new Uint8Array(zlib.deflateSync(filtered))),
          makeChunk("IEND", new Uint8Array(0)),
        ]),
      );
    }

    function makeTs(packetCount: number): Uint8Array {
      const ts = new Uint8Array(packetCount * TS_PACKET);
      for (let p = 0; p < packetCount; p++) {
        const base = p * TS_PACKET;
        ts[base] = TS_SYNC;
        ts[base + 1] = 0x41;
        ts[base + 2] = p & 0xff;
        ts[base + 3] = 0x10;
        for (let i = 4; i < TS_PACKET; i++) ts[base + i] = (p * 19 + i) & 0xff;
      }
      return ts;
    }

    function makeFmp4(): Uint8Array {
      const box = new Uint8Array(64);
      box.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0); // ftyp
      box.set([0, 0, 0, 40, 0x6d, 0x6f, 0x6f, 0x66], 24); // moof
      return box;
    }

    it("unwraps PNG grayscale (colorType=0) and RGBA 3-channel & 4-channel KWP1 payloads", async () => {
      const ts = makeTs(3);
      // 1. Grayscale colorType=0
      const grayPixels = new Uint8Array(25 * 25).fill(0xff);
      grayPixels.set(Buffer.from("KWP1"), 0);
      new DataView(grayPixels.buffer).setUint32(4, ts.length);
      grayPixels.set(ts, 8);
      const grayPng = encodePng(grayPixels, 25, 25, 0);
      expect(Buffer.from(unwrapChunk(grayPng)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(grayPng)).equals(Buffer.from(ts))).toBe(true);

      // 2. RGBA 3-channel RGB-packed (alpha byte = 0xff ignored)
      const rgbPacked = new Uint8Array(20 * 20 * 4).fill(0xff);
      const rawKwp = new Uint8Array(8 + ts.length);
      rawKwp.set(Buffer.from("KWP1"), 0);
      new DataView(rawKwp.buffer).setUint32(4, ts.length);
      rawKwp.set(ts, 8);
      for (let i = 0, p = 0; i < rawKwp.length; i += 3, p += 4) {
        rgbPacked[p] = rawKwp[i] ?? 0xff;
        rgbPacked[p + 1] = rawKwp[i + 1] ?? 0xff;
        rgbPacked[p + 2] = rawKwp[i + 2] ?? 0xff;
      }
      const rgba3chPng = encodePng(rgbPacked, 20, 20, 6);
      expect(Buffer.from(unwrapChunk(rgba3chPng)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(rgba3chPng)).equals(Buffer.from(ts))).toBe(true);

      // 3. RGBA 4-channel (data packed continuously across R,G,B,A bytes)
      const rgba4ch = new Uint8Array(15 * 15 * 4).fill(0xaa);
      rgba4ch.set(rawKwp, 0);
      const rgba4chPng = encodePng(rgba4ch, 15, 15, 6);
      expect(Buffer.from(unwrapChunk(rgba4chPng)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(rgba4chPng)).equals(Buffer.from(ts))).toBe(true);
    });

    it("unwraps PNG tEXt and zTXt metadata chunks", async () => {
      const ts = makeTs(2);
      const b64 = Buffer.from(ts).toString("base64");
      const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const ihdr = Buffer.from([
        0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
        0x90, 0x77, 0x53, 0xde,
      ]);
      const iend = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 0xae, 0x42, 0x60, 0x82]);

      const textPayload = Buffer.concat([Buffer.from("payload\0"), Buffer.from(b64)]);
      const textPng = new Uint8Array(
        Buffer.concat([pngSig, ihdr, makeChunk("tEXt", textPayload), iend]),
      );
      expect(Buffer.from(unwrapChunk(textPng)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(textPng)).equals(Buffer.from(ts))).toBe(true);

      const ztxtPayload = Buffer.concat([
        Buffer.from("payload\0"),
        Buffer.from([0]),
        zlib.deflateSync(Buffer.from(b64)),
      ]);
      const ztxtPng = new Uint8Array(
        Buffer.concat([pngSig, ihdr, makeChunk("zTXt", ztxtPayload), iend]),
      );
      expect(Buffer.from(unwrapChunk(ztxtPng)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(ztxtPng)).equals(Buffer.from(ts))).toBe(true);
    });

    it("unwraps KWP1 PNG containing fMP4 and serves video/mp4 via /proxy-chunk", async () => {
      const fmp4 = makeFmp4();
      const pixels = new Uint8Array(10 * 10 * 3).fill(0);
      pixels.set(Buffer.from("KWP1"), 0);
      new DataView(pixels.buffer).setUint32(4, fmp4.length);
      pixels.set(fmp4, 8);
      const pngBytes = encodePng(pixels, 10, 10, 2);

      expect(Buffer.from(unwrapChunk(pngBytes)).equals(Buffer.from(fmp4))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngBytes)).equals(Buffer.from(fmp4))).toBe(true);

      const srv = Bun.serve({
        port: 0,
        fetch() {
          return new Response(pngBytes as BodyInit, {
            headers: { "Content-Type": "image/png" },
          });
        },
      });
      try {
        const res = await app.handle(
          new Request(
            `http://localhost/proxy-chunk/segment.mp4?url=${encodeURIComponent(`http://localhost:${srv.port}/seg.image`)}&unwrap=1`,
          ),
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("video/mp4");
        expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(fmp4))).toBe(true);
      } finally {
        srv.stop(true);
      }
    });

    it("unwraps WebP XMP/custom chunks with MPEG-TS and fMP4", async () => {
      const fmp4 = makeFmp4();
      const chunkLen = Buffer.alloc(4);
      chunkLen.writeUInt32LE(fmp4.length, 0);
      const riffBody = Buffer.concat([Buffer.from("WEBP"), Buffer.from("XMP "), chunkLen, fmp4]);
      const riffLen = Buffer.alloc(4);
      riffLen.writeUInt32LE(riffBody.length, 0);
      const webp = new Uint8Array(Buffer.concat([Buffer.from("RIFF"), riffLen, riffBody]));

      expect(Buffer.from(unwrapChunk(webp)).equals(Buffer.from(fmp4))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(webp)).equals(Buffer.from(fmp4))).toBe(true);
    });

    it("unwraps JPEG COM/APP1 and polyglot trailing media while leaving plain JPEGs untouched", async () => {
      const ts = makeTs(3);
      // 1. JPEG COM (FF FE)
      const comLen = Buffer.alloc(2);
      comLen.writeUInt16BE(ts.length + 2, 0);
      const jpegCom = new Uint8Array(
        Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xfe]), comLen, ts, Buffer.from([0xff, 0xd9])]),
      );
      expect(Buffer.from(unwrapChunk(jpegCom)).equals(Buffer.from(ts))).toBe(true);

      // 2. Polyglot valid JPEG + trailing fMP4
      const fmp4 = makeFmp4();
      const fakeEntropy = new Uint8Array(500).fill(0x11);
      fakeEntropy[10] = TS_SYNC;
      fakeEntropy[10 + TS_PACKET] = TS_SYNC;
      const validJpegPrefix = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x04, 0x01, 0x00]),
        fakeEntropy,
        Buffer.from([0xff, 0xd9]),
      ]);
      const polyglotJpeg = new Uint8Array(Buffer.concat([validJpegPrefix, fmp4]));
      expect(Buffer.from(unwrapChunk(polyglotJpeg)).equals(Buffer.from(fmp4))).toBe(true);

      // 3. Normal JPEG without trailing payload stays untouched despite fake 0x47 in scan data
      const plainJpeg = new Uint8Array(validJpegPrefix);
      expect(unwrapChunk(plainJpeg)).toBe(plainJpeg);
      expect(await unwrapChunkAsync(plainJpeg)).toBe(plainJpeg);
    });

    it("unwraps GIF polyglot, BMP polyglot, and padded TS headers", async () => {
      const ts = makeTs(3);

      // GIF89a (minimal 1x1 + trailer 0x3B) + trailing TS
      const minimalGif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
      const gifPoly = new Uint8Array(Buffer.concat([minimalGif, ts]));
      expect(Buffer.from(unwrapChunk(gifPoly)).equals(Buffer.from(ts))).toBe(true);

      // BMP 14-byte header + pixel data + trailing TS
      const bmpHeader = new Uint8Array(20);
      bmpHeader[0] = 0x42;
      bmpHeader[1] = 0x4d;
      new DataView(bmpHeader.buffer).setUint32(2, 20, true);
      const bmpPoly = new Uint8Array(Buffer.concat([bmpHeader, ts]));
      expect(Buffer.from(unwrapChunk(bmpPoly)).equals(Buffer.from(ts))).toBe(true);

      // Leading 64-byte random garbage prefix + TS
      const prefix = new Uint8Array(64).fill(0xaa);
      const paddedTs = new Uint8Array(Buffer.concat([prefix, ts]));
      expect(needsUnwrap(paddedTs)).toBe(true);
      expect(Buffer.from(unwrapChunk(paddedTs)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(paddedTs)).equals(Buffer.from(ts))).toBe(true);
    });

    it("unwraps raw gzip and zstd disguised payloads", async () => {
      const ts = makeTs(4);
      const gz = new Uint8Array(zlib.gzipSync(ts));
      expect(needsUnwrap(gz)).toBe(true);
      expect(Buffer.from(unwrapChunk(gz)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(gz)).equals(Buffer.from(ts))).toBe(true);

      const fmp4 = makeFmp4();
      const zstdFn = (zlib as unknown as { zstdCompressSync?: (b: Uint8Array) => Buffer }).zstdCompressSync;
      if (typeof zstdFn === "function") {
        const zs = new Uint8Array(zstdFn(fmp4));
        expect(needsUnwrap(zs)).toBe(true);
        expect(Buffer.from(unwrapChunk(zs)).equals(Buffer.from(fmp4))).toBe(true);
        expect(Buffer.from(await unwrapChunkAsync(zs)).equals(Buffer.from(fmp4))).toBe(true);
      }
    });

    it("matches extended disguised image extensions without false-matching standard or VOD extensions", () => {
      for (const u of [
        "https://cdn.example.com/a.gif?x=1",
        "https://cdn.example.com/a.bmp",
        "https://cdn.example.com/a.ico?v=2",
        "https://cdn.example.com/a.avif",
      ]) {
        expect(DISGUISED_SEGMENT_REGEX.test(u)).toBe(true);
      }
      for (const u of [
        "https://cdn.example.com/seg1.js",
        "https://cdn.example.com/seg1.xml",
        "https://cdn.example.com/seg1.txt",
        "https://cdn.example.com/seg1.ts",
        "https://cdn.example.com/seg1.m4s",
      ]) {
        expect(DISGUISED_SEGMENT_REGEX.test(u)).toBe(false);
      }
    });

    it("isolates Matchora multi-chunk iTXt payloads from unrelated tEXt and iTXt metadata", async () => {
      const ts = makeTs(3);
      const b64 = Buffer.from(ts).toString("base64");
      const splitAt = Math.floor(b64.length / 2);
      const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const ihdr = Buffer.from([
        0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
        0x90, 0x77, 0x53, 0xde,
      ]);
      const iend = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 0xae, 0x42, 0x60, 0x82]);

      const mkITXt = (keyword: string, text: string, compress: boolean) =>
        makeChunk(
          "iTXt",
          Buffer.concat([
            Buffer.from(`${keyword}\0`),
            Buffer.from([compress ? 1 : 0, 0, 0, 0]),
            compress ? zlib.deflateSync(Buffer.from(text)) : Buffer.from(text),
          ]),
        );

      const png = new Uint8Array(
        Buffer.concat([
          pngSig,
          ihdr,
          makeChunk("tEXt", Buffer.from("Software\0Photoshop CS6")),
          mkITXt("Comment", "benign metadata ahead of payload", false),
          mkITXt("payload-0001", b64.slice(0, splitAt), true),
          mkITXt("payload-0002", b64.slice(splitAt), true),
          iend,
        ]),
      );

      expect(Buffer.from(unwrapChunk(png)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(png)).equals(Buffer.from(ts))).toBe(true);
    });

    it("rejects zip-bombs above MAX_UNWRAP_OUTPUT_BYTES without throwing or OOM", async () => {
      // 26 MB of zeros compresses to ~26 KB gzip, exceeding 25 MB MAX_UNWRAP_OUTPUT_BYTES
      const zipBomb = new Uint8Array(zlib.gzipSync(Buffer.alloc(26 * 1024 * 1024)));
      expect(unwrapChunk(zipBomb)).toBe(zipBomb);
      expect(await unwrapChunkAsync(zipBomb)).toBe(zipBomb);
    });

    it("handles JPEG APP1 Exif, bare GIF89a prefix, and strict isBmp/isFmp4Segment checks", () => {
      const ts = makeTs(3);

      // JPEG APP1 with Exif\0\0 prefix
      const exifPayload = Buffer.concat([Buffer.from("Exif\0\0"), ts]);
      const app1Len = Buffer.alloc(2);
      app1Len.writeUInt16BE(exifPayload.length + 2, 0);
      const jpegExif = new Uint8Array(
        Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), app1Len, exifPayload, Buffer.from([0xff, 0xd9])]),
      );
      expect(Buffer.from(unwrapChunk(jpegExif)).equals(Buffer.from(ts))).toBe(true);

      // Bare 6-byte GIF89a prefix
      const bareGif = new Uint8Array(Buffer.concat([Buffer.from("GIF89a"), ts]));
      expect(Buffer.from(unwrapChunk(bareGif)).equals(Buffer.from(ts))).toBe(true);

      // Strict isBmp: random encrypted buffer starting with "BM" and non-zero reserved bytes is rejected
      const fakeBm = new Uint8Array(64).fill(0x55);
      fakeBm[0] = 0x42;
      fakeBm[1] = 0x4d;
      expect(isBmp(fakeBm)).toBe(false);

      // Strict isFmp4Segment: "Exif" (0x45786966 > 0x20000000) before "ftyp" is rejected
      const badFmp4 = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0]);
      expect(isFmp4Segment(badFmp4)).toBe(false);
    });

    it("extracts 33-bit MPEG-TS firstPts and detects container format accurately", () => {
      function makeTsPesPacket(opts: {
        pid: number;
        streamId: number;
        pts: number;
        adaptationLen?: number;
      }): Uint8Array {
        const pkt = new Uint8Array(TS_PACKET).fill(0xff);
        pkt[0] = TS_SYNC;
        pkt[1] = 0x40 | ((opts.pid >> 8) & 0x1f); // PUSI=1
        pkt[2] = opts.pid & 0xff;
        const hasAdapt = opts.adaptationLen !== undefined && opts.adaptationLen > 0;
        pkt[3] = hasAdapt ? 0x30 : 0x10;
        let p = 4;
        if (hasAdapt) {
          pkt[4] = opts.adaptationLen! - 1;
          pkt.fill(0x00, 5, 4 + opts.adaptationLen!);
          p = 4 + opts.adaptationLen!;
        }
        pkt[p] = 0x00;
        pkt[p + 1] = 0x00;
        pkt[p + 2] = 0x01;
        pkt[p + 3] = opts.streamId;
        pkt[p + 4] = 0x00;
        pkt[p + 5] = 0x00;
        pkt[p + 6] = 0x80; // MPEG-2 PES marker
        pkt[p + 7] = 0x80; // PTS only (ptsDtsFlags = 2)
        pkt[p + 8] = 0x05; // PES header data length = 5

        const q = p + 9;
        const pts = opts.pts;
        const top3 = Math.floor(pts / 0x40000000) & 0x07;
        pkt[q] = 0x21 | (top3 << 1);
        pkt[q + 1] = Math.floor(pts / 0x400000) & 0xff;
        pkt[q + 2] = ((Math.floor(pts / 0x8000) & 0x7f) << 1) | 0x01;
        pkt[q + 3] = Math.floor(pts / 0x80) & 0xff;
        pkt[q + 4] = ((pts & 0x7f) << 1) | 0x01;
        return pkt;
      }

      const pat = new Uint8Array(TS_PACKET).fill(0xff);
      pat[0] = TS_SYNC;
      pat[1] = 0x40;
      pat[2] = 0x00; // PID 0x0000
      pat[3] = 0x10;

      // 1. PTS = 0
      const tsZero = Buffer.concat([pat, makeTsPesPacket({ pid: 0x100, streamId: 0xe0, pts: 0 })]);
      expect(extractFirstMpegTsPts(new Uint8Array(tsZero))).toBe(0);

      // 2. Non-zero typical PTS = 126000 (1.4s) & 900000 (10s)
      const ts126 = Buffer.concat([pat, makeTsPesPacket({ pid: 0x100, streamId: 0xe0, pts: 126000 })]);
      expect(probeMediaFirstPts(new Uint8Array(ts126))).toEqual({
        container: "mpegts",
        firstPts: 126000,
      });
      const ts900 = Buffer.concat([pat, makeTsPesPacket({ pid: 0x100, streamId: 0xe0, pts: 900000 })]);
      expect(extractFirstMpegTsPts(new Uint8Array(ts900))).toBe(900000);

      // 3. Large 33-bit PTS > 2^32 (5,000,000,000)
      const ts33Bit = Buffer.concat([
        pat,
        makeTsPesPacket({ pid: 0x100, streamId: 0xe0, pts: 5000000000, adaptationLen: 8 }),
      ]);
      expect(extractFirstMpegTsPts(new Uint8Array(ts33Bit))).toBe(5000000000);

      // 4. B-frame reordering / earlier audio packet: picks minimum (audio 126000 < video 133500)
      const tsReorder = Buffer.concat([
        pat,
        makeTsPesPacket({ pid: 0x100, streamId: 0xe0, pts: 133500 }),
        makeTsPesPacket({ pid: 0x101, streamId: 0xc0, pts: 126000 }),
      ]);
      expect(extractFirstMpegTsPts(new Uint8Array(tsReorder))).toBe(126000);

      // 5. Padded prefix before TS sync bytes
      const padded = Buffer.concat([new Uint8Array(32).fill(0xaa), pat, makeTsPesPacket({ pid: 0x100, streamId: 0xe0, pts: 180000 })]);
      expect(extractFirstMpegTsPts(new Uint8Array(padded))).toBe(180000);

      // 6. fMP4 & unknown bytes
      const fmp4 = makeFmp4();
      expect(probeMediaFirstPts(fmp4)).toEqual({ container: "fmp4", firstPts: 0 });
      expect(probeMediaFirstPts(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toEqual({
        container: "unknown",
        firstPts: null,
      });
    });

    it("unwraps TIKTIKPX gzipped MPEG-TS preceded by decoy rows (plus false marker recovery) and serves via /proxy-chunk", async () => {
      const ts = makeTs(4);
      const gzPayload = new Uint8Array(zlib.gzipSync(ts));
      const width = 64;
      const decoyRows = 4;
      const decoyBytes = width * decoyRows * 3;
      const totalPayload = 12 + gzPayload.length;
      const totalRows = decoyRows + Math.ceil(totalPayload / (width * 3));
      const pixels = new Uint8Array(width * totalRows * 3);

      // Fill decoy header rows with gradient pattern + a false TIKTIKPX marker with oversized length
      for (let i = 0; i < decoyBytes; i++) {
        pixels[i] = (i * 13) & 0xff;
      }
      pixels.set(Buffer.from("TIKTIKPX"), 12);
      new DataView(pixels.buffer).setUint32(20, 0x7fffffff);

      // Real TIKTIKPX header + gzipped MPEG-TS after decoy rows
      pixels.set(Buffer.from("TIKTIKPX"), decoyBytes);
      new DataView(pixels.buffer).setUint32(decoyBytes + 8, gzPayload.length);
      pixels.set(gzPayload, decoyBytes + 12);

      const pngBytes = encodePng(pixels, width, totalRows, 2);
      expect(needsUnwrap(pngBytes)).toBe(true);
      expect(Buffer.from(unwrapChunk(pngBytes)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngBytes)).equals(Buffer.from(ts))).toBe(true);

      const srv = Bun.serve({
        port: 0,
        fetch() {
          return new Response(pngBytes as BodyInit, {
            headers: {
              "Content-Type": "image/png",
              "Content-Length": pngBytes.byteLength.toString(),
            },
          });
        },
      });
      try {
        const chunkUrl = `http://localhost:${srv.port}/obj~tplv-tiktokx-origin.image`;
        const res = await app.handle(
          new Request(
            `http://localhost/proxy-chunk/segment.ts?url=${encodeURIComponent(chunkUrl)}&unwrap=1`,
          ),
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toBe("video/mp2t");
        const body = new Uint8Array(await res.arrayBuffer());
        expect(Buffer.from(body).equals(Buffer.from(ts))).toBe(true);
      } finally {
        srv.stop(true);
      }
    });

    it("unwraps TIKTIKPX uncompressed MPEG-TS and fMP4 at a non-zero pixel offset", async () => {
      const ts = makeTs(3);
      const offset = 300;
      const width = 40;
      const height = 25;
      const pixelsTs = new Uint8Array(width * height * 3).fill(0x11);
      pixelsTs.set(Buffer.from("TIKTIKPX"), offset);
      new DataView(pixelsTs.buffer).setUint32(offset + 8, ts.length);
      pixelsTs.set(ts, offset + 12);
      const pngTs = encodePng(pixelsTs, width, height, 2);

      expect(Buffer.from(unwrapChunk(pngTs)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngTs)).equals(Buffer.from(ts))).toBe(true);

      const fmp4 = makeFmp4();
      const pixelsMp4 = new Uint8Array(20 * 20 * 3).fill(0x22);
      pixelsMp4.set(Buffer.from("TIKTIKPX"), 96);
      new DataView(pixelsMp4.buffer).setUint32(96 + 8, fmp4.length);
      pixelsMp4.set(fmp4, 96 + 12);
      const pngMp4 = encodePng(pixelsMp4, 20, 20, 2);

      expect(Buffer.from(unwrapChunk(pngMp4)).equals(Buffer.from(fmp4))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngMp4)).equals(Buffer.from(fmp4))).toBe(true);
    });

    it("unwraps KWP1 preceded by decoy header rows", async () => {
      const ts = makeTs(3);
      const width = 32;
      const decoyBytes = width * 2 * 3;
      const height = 16;
      const pixels = new Uint8Array(width * height * 3).fill(0x33);
      pixels.set(Buffer.from("KWP1"), decoyBytes);
      new DataView(pixels.buffer).setUint32(decoyBytes + 4, ts.length);
      pixels.set(ts, decoyBytes + 8);
      const pngBytes = encodePng(pixels, width, height, 2);

      expect(Buffer.from(unwrapChunk(pngBytes)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngBytes)).equals(Buffer.from(ts))).toBe(true);
    });

    it("unwraps RGBA (colorType=6) 3-channel RGB-packed TIKTIKPX preceded by decoy rows", async () => {
      const ts = makeTs(3);
      const gzPayload = new Uint8Array(zlib.gzipSync(ts));
      const decoyRgbLen = 192;
      const rawRgb = new Uint8Array(decoyRgbLen + 12 + gzPayload.length).fill(0x44);
      rawRgb.set(Buffer.from("TIKTIKPX"), decoyRgbLen);
      new DataView(rawRgb.buffer).setUint32(decoyRgbLen + 8, gzPayload.length);
      rawRgb.set(gzPayload, decoyRgbLen + 12);

      const width = 20;
      const pixelCount = Math.ceil(rawRgb.length / 3);
      const height = Math.ceil(pixelCount / width);
      const rgbaPixels = new Uint8Array(width * height * 4).fill(0xff);
      for (let i = 0, p = 0; i < rawRgb.length; i += 3, p += 4) {
        rgbaPixels[p] = rawRgb[i] ?? 0xff;
        rgbaPixels[p + 1] = rawRgb[i + 1] ?? 0xff;
        rgbaPixels[p + 2] = rawRgb[i + 2] ?? 0xff;
      }

      const pngBytes = encodePng(rgbaPixels, width, height, 6);
      expect(Buffer.from(unwrapChunk(pngBytes)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngBytes)).equals(Buffer.from(ts))).toBe(true);
    });

    it("unwraps Grayscale+Alpha (colorType=4) PNG containing TIKTIKPX payload", async () => {
      const ts = makeTs(3);
      const gzPayload = new Uint8Array(zlib.gzipSync(ts));
      const width = 24;
      const decoyBytes = width * 2 * 2;
      const height = Math.ceil((decoyBytes + 12 + gzPayload.length) / (width * 2));
      const pixels = new Uint8Array(width * height * 2).fill(0x55);
      pixels.set(Buffer.from("TIKTIKPX"), decoyBytes);
      new DataView(pixels.buffer).setUint32(decoyBytes + 8, gzPayload.length);
      pixels.set(gzPayload, decoyBytes + 12);

      const pngBytes = encodePng(pixels, width, height, 4);
      expect(Buffer.from(unwrapChunk(pngBytes)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngBytes)).equals(Buffer.from(ts))).toBe(true);
    });

    it("unwraps PNG pixels with renamed marker (NEWMRK99) + gzipped TS and 0xff trailing padding", async () => {
      const ts = makeTs(4);
      const gzPayload = new Uint8Array(zlib.gzipSync(ts));
      const width = 48;
      const decoyBytes = width * 3 * 3;
      const height = Math.ceil((decoyBytes + 12 + gzPayload.length + 64) / (width * 3));
      const pixels = new Uint8Array(width * height * 3).fill(0xff);
      for (let i = 0; i < decoyBytes; i++) pixels[i] = (i * 7) & 0xff;
      pixels.set(Buffer.from("NEWMRK99"), decoyBytes);
      new DataView(pixels.buffer).setUint32(decoyBytes + 8, gzPayload.length);
      pixels.set(gzPayload, decoyBytes + 12);

      const pngBytes = encodePng(pixels, width, height, 2);
      expect(Buffer.from(unwrapChunk(pngBytes)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngBytes)).equals(Buffer.from(ts))).toBe(true);
    });

    it("unwraps markerless bare gzipped MPEG-TS inside PNG pixels with 0x00 trailing padding", async () => {
      const ts = makeTs(3);
      const gzPayload = new Uint8Array(zlib.gzipSync(ts));
      const width = 40;
      const decoyBytes = width * 2 * 3;
      const height = Math.ceil((decoyBytes + gzPayload.length + 64) / (width * 3));
      const pixels = new Uint8Array(width * height * 3).fill(0x00);
      for (let i = 0; i < decoyBytes; i++) pixels[i] = (i * 11) & 0xff;
      pixels.set(gzPayload, decoyBytes);

      const pngBytes = encodePng(pixels, width, height, 2);
      expect(Buffer.from(unwrapChunk(pngBytes)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngBytes)).equals(Buffer.from(ts))).toBe(true);
    });

    it("unwraps renamed-marker zstd-compressed MPEG-TS and fMP4 inside PNG pixels", async () => {
      const zstdFn = (zlib as unknown as { zstdCompressSync?: (b: Uint8Array) => Buffer }).zstdCompressSync;
      if (typeof zstdFn !== "function") return;

      const ts = makeTs(4);
      const zstdTs = new Uint8Array(zstdFn(ts));
      const width = 48;
      const decoyBytes = width * 2 * 3;
      const heightTs = Math.ceil((decoyBytes + 12 + zstdTs.length) / (width * 3));
      const pixelsTs = new Uint8Array(width * heightTs * 3).fill(0xff);
      pixelsTs.set(Buffer.from("ZSTDPX01"), decoyBytes);
      new DataView(pixelsTs.buffer).setUint32(decoyBytes + 8, zstdTs.length);
      pixelsTs.set(zstdTs, decoyBytes + 12);

      const pngTs = encodePng(pixelsTs, width, heightTs, 2);
      expect(Buffer.from(unwrapChunk(pngTs)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngTs)).equals(Buffer.from(ts))).toBe(true);

      const fmp4 = makeFmp4();
      const zstdMp4 = new Uint8Array(zstdFn(fmp4));
      const heightMp4 = Math.ceil((decoyBytes + 12 + zstdMp4.length) / (width * 3));
      const pixelsMp4 = new Uint8Array(width * heightMp4 * 3).fill(0xff);
      pixelsMp4.set(Buffer.from("ZSTDPX01"), decoyBytes);
      new DataView(pixelsMp4.buffer).setUint32(decoyBytes + 8, zstdMp4.length);
      pixelsMp4.set(zstdMp4, decoyBytes + 12);

      const pngMp4 = encodePng(pixelsMp4, width, heightMp4, 2);
      expect(Buffer.from(unwrapChunk(pngMp4)).equals(Buffer.from(fmp4))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngMp4)).equals(Buffer.from(fmp4))).toBe(true);
    });

    it("unwraps renamed-marker length-framed uncompressed MPEG-TS and fMP4 inside PNG pixels", async () => {
      const ts = makeTs(3);
      const width = 40;
      const decoyBytes = width * 2 * 3;
      const heightTs = Math.ceil((decoyBytes + 12 + ts.length) / (width * 3));
      const pixelsTs = new Uint8Array(width * heightTs * 3).fill(0x22);
      pixelsTs.set(Buffer.from("RAWMRK01"), decoyBytes);
      new DataView(pixelsTs.buffer).setUint32(decoyBytes + 8, ts.length);
      pixelsTs.set(ts, decoyBytes + 12);

      const pngTs = encodePng(pixelsTs, width, heightTs, 2);
      expect(Buffer.from(unwrapChunk(pngTs)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngTs)).equals(Buffer.from(ts))).toBe(true);

      const fmp4 = makeFmp4();
      const heightMp4 = Math.ceil((decoyBytes + 12 + fmp4.length) / (width * 3));
      const pixelsMp4 = new Uint8Array(width * heightMp4 * 3).fill(0x22);
      pixelsMp4.set(Buffer.from("RAWMRK01"), decoyBytes);
      new DataView(pixelsMp4.buffer).setUint32(decoyBytes + 8, fmp4.length);
      pixelsMp4.set(fmp4, decoyBytes + 12);

      const pngMp4 = encodePng(pixelsMp4, width, heightMp4, 2);
      expect(Buffer.from(unwrapChunk(pngMp4)).equals(Buffer.from(fmp4))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngMp4)).equals(Buffer.from(fmp4))).toBe(true);
    });

    it("unwraps RGBA (colorType=6) 3-channel RGB-packed PNG with renamed marker and decoy rows", async () => {
      const ts = makeTs(3);
      const gzPayload = new Uint8Array(zlib.gzipSync(ts));
      const decoyRgbLen = 192;
      const rawRgb = new Uint8Array(decoyRgbLen + 12 + gzPayload.length + 16).fill(0xff);
      for (let i = 0; i < decoyRgbLen; i++) rawRgb[i] = (i * 5) & 0xff;
      rawRgb.set(Buffer.from("ANYMRK99"), decoyRgbLen);
      new DataView(rawRgb.buffer).setUint32(decoyRgbLen + 8, gzPayload.length);
      rawRgb.set(gzPayload, decoyRgbLen + 12);

      const width = 20;
      const pixelCount = Math.ceil(rawRgb.length / 3);
      const height = Math.ceil(pixelCount / width);
      const rgbaPixels = new Uint8Array(width * height * 4).fill(0xff);
      for (let i = 0, p = 0; i < rawRgb.length; i += 3, p += 4) {
        rgbaPixels[p] = rawRgb[i] ?? 0xff;
        rgbaPixels[p + 1] = rawRgb[i + 1] ?? 0xff;
        rgbaPixels[p + 2] = rawRgb[i + 2] ?? 0xff;
      }

      const pngBytes = encodePng(rgbaPixels, width, height, 6);
      expect(Buffer.from(unwrapChunk(pngBytes)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngBytes)).equals(Buffer.from(ts))).toBe(true);
    });

    it("unwraps PNG custom ancillary chunk (tsDa) wrapping MPEG-TS packets", async () => {
      const ts = makeTs(4);
      const ihdr = new Uint8Array(13);
      ihdr[3] = 1;
      ihdr[7] = 1;
      ihdr[8] = 8;
      ihdr[9] = 2;
      const pngBytes = new Uint8Array(
        Buffer.concat([
          new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
          makeChunk("IHDR", ihdr),
          makeChunk("tsDa", ts),
          makeChunk("IEND", new Uint8Array(0)),
        ]),
      );
      expect(needsUnwrap(pngBytes)).toBe(true);
      expect(Buffer.from(unwrapChunk(pngBytes)).equals(Buffer.from(ts))).toBe(true);
      expect(Buffer.from(await unwrapChunkAsync(pngBytes)).equals(Buffer.from(ts))).toBe(true);
    });

    it("classifies disguised .html?url=...master.m3u8 segments as segment.ts and avoids copying proxy query onto child segments", () => {
      const disguisedHtml = proxyChunkUrl(
        "http://localhost:5005",
        "https://s1.flixcdn.cyou/f/seg0.html?url=https%3A%2F%2Fvercetti.org%2Fbigtits.m3u8&type=/index.m3u8",
        "url=test&unwrap=1",
      );
      expect(disguisedHtml).toBe(
        "http://localhost:5005/proxy-chunk/segment.ts?url=test&unwrap=1",
      );

      expect(
        resolveUrlWithBaseParams(
          "/f/seg0.html",
          "https://s1.flixcdn.cyou/proxy?url=https%3A%2F%2Fvercetti.org%2Fbigtits.m3u8&type=/index.m3u8",
        ),
      ).toBe("https://s1.flixcdn.cyou/f/seg0.html");

      expect(
        resolveUrlWithBaseParams(
          "seg0.ts",
          "https://cdn.example.com/hls/v1.m3u8?t=123&s=abc",
        ),
      ).toBe("https://cdn.example.com/hls/seg0.ts?t=123&s=abc");
    });
  });
});
