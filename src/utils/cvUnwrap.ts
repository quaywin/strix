import { promisify } from "node:util";
import zlib from "node:zlib";

export const MAX_UNWRAP_OUTPUT_BYTES = 25 * 1024 * 1024;

type ZlibWithZstd = typeof zlib & {
  zstdDecompressSync?: (
    buf: zlib.InputType,
    options?: zlib.ZlibOptions,
  ) => Buffer;
  zstdDecompress?: (
    buf: zlib.InputType,
    options: zlib.ZlibOptions,
    cb: (err: Error | null, result: Buffer) => void,
  ) => void;
};

const zlibExt = zlib as ZlibWithZstd;
const inflateAsync = promisify(zlib.inflate);
const gunzipAsync = promisify(zlib.gunzip);

function decompressZstdSync(buf: Uint8Array): Uint8Array | null {
  if (typeof zlibExt.zstdDecompressSync !== "function") return null;
  try {
    return new Uint8Array(
      zlibExt.zstdDecompressSync(buf, { maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES }),
    );
  } catch (_) {
    return null;
  }
}

async function decompressZstdAsync(buf: Uint8Array): Promise<Uint8Array | null> {
  if (typeof zlibExt.zstdDecompress !== "function") {
    return decompressZstdSync(buf);
  }
  try {
    return await new Promise<Uint8Array>((resolve, reject) => {
      zlibExt.zstdDecompress!(
        buf,
        { maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES },
        (err, result) => {
          if (err) reject(err);
          else resolve(new Uint8Array(result));
        },
      );
    });
  } catch (_) {
    return null;
  }
}

// Markers used by Cinevid / TikTok-CDN packing
const MARKER_KWP1 = new Uint8Array([75, 87, 80, 49]); // "KWP1"
const MARKER_TIKTIKPX = new Uint8Array([84, 73, 75, 84, 73, 75, 80, 88]); // "TIKTIKPX"
const MARKER_TIKTIKRAW = new Uint8Array([84, 73, 75, 84, 73, 75, 82, 65, 87]); // "TIKTIKRAW"
const MARKER_TIKTIKTSGZ = new Uint8Array([84, 73, 75, 84, 73, 75, 84, 83, 71, 90]); // "TIKTIKTSGZ"
const GZIP_DEFLATE_MAGIC = new Uint8Array([0x1f, 0x8b, 0x08]);
const ZSTD_MAGIC = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]);
const MAX_FALLBACK_COMPRESSED_CANDIDATES = 8;
const EXIF_HEADER = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"

const WEBP_SKIP_CHUNKS = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF"]);
const MAX_PREFIX_SCAN_BYTES = 4096;

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
export const TS_SYNC_BYTE = 0x47;
export const TS_PACKET_SIZE = 188;

/**
 * Big-endian 32-bit unsigned integer reader (zero-allocation).
 */
export function readUInt32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) >>> 0) +
    (buf[offset + 1]! << 16) +
    (buf[offset + 2]! << 8) +
    buf[offset + 3]!
  );
}

/**
 * Little-endian 32-bit unsigned integer reader (zero-allocation).
 */
export function readUInt32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      ((buf[offset + 3]! << 24) >>> 0)) >>> 0
  );
}

/**
 * Checks if a byte buffer starts with the PNG file signature.
 */
export function isPng(buf: Uint8Array): boolean {
  if (buf.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

/**
 * Checks if a byte buffer starts with the WebP (RIFF....WEBP) signature.
 */
export function isWebP(buf: Uint8Array): boolean {
  if (buf.length < 12) return false;
  return (
    buf[0] === 82 && // 'R'
    buf[1] === 73 && // 'I'
    buf[2] === 70 && // 'F'
    buf[3] === 70 && // 'F'
    buf[8] === 87 && // 'W'
    buf[9] === 69 && // 'E'
    buf[10] === 66 && // 'B'
    buf[11] === 80 // 'P'
  );
}

/**
 * Checks if a byte buffer starts with the JPEG (FF D8 FF) signature.
 */
export function isJpeg(buf: Uint8Array): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

/**
 * Checks if a byte buffer starts with the GIF87a or GIF89a signature.
 */
export function isGif(buf: Uint8Array): boolean {
  return (
    buf.length >= 6 &&
    buf[0] === 0x47 && // 'G'
    buf[1] === 0x49 && // 'I'
    buf[2] === 0x46 && // 'F'
    buf[3] === 0x38 && // '8'
    (buf[4] === 0x37 || buf[4] === 0x39) && // '7' or '9'
    buf[5] === 0x61 // 'a'
  );
}

/**
 * Checks if a byte buffer starts with the BMP ("BM") header.
 * Requires standard BMP reserved zero bytes (offset 6..9) unless a bare `BM`
 * magic prefix wraps valid MPEG-TS/fMP4 directly to avoid 2-byte false positives.
 */
export function isBmp(buf: Uint8Array): boolean {
  if (buf.length < 14 || buf[0] !== 0x42 || buf[1] !== 0x4d) return false;
  if (buf[6] === 0 && buf[7] === 0 && buf[8] === 0 && buf[9] === 0) {
    return true;
  }
  return extractPlayableMedia(buf.subarray(2)) !== null;
}

/**
 * Checks if a byte buffer starts with a raw gzip stream header (1f 8b 08).
 */
export function isGzip(buf: Uint8Array): boolean {
  return buf.length >= 10 && buf[0] === 0x1f && buf[1] === 0x8b && buf[2] === 0x08;
}

/**
 * Checks if a byte buffer starts with a Zstandard frame magic header (28 b5 2f fd).
 */
export function isZstd(buf: Uint8Array): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === 0x28 &&
    buf[1] === 0xb5 &&
    buf[2] === 0x2f &&
    buf[3] === 0xfd
  );
}

/**
 * Robustly checks if a byte buffer represents a valid MPEG-TS stream by verifying
 * sync bytes across consecutive 188-byte packets (up to 4 packets).
 */
export function isMpegTsStream(buf: Uint8Array, offset: number = 0): boolean {
  if (buf.length - offset < TS_PACKET_SIZE || buf[offset] !== TS_SYNC_BYTE) {
    return false;
  }
  const availablePackets = Math.floor((buf.length - offset) / TS_PACKET_SIZE);
  const checkCount = Math.min(availablePackets, 4);
  for (let p = 1; p < checkCount; p++) {
    if (buf[offset + p * TS_PACKET_SIZE] !== TS_SYNC_BYTE) {
      return false;
    }
  }
  return true;
}

/**
 * Strict MPEG-TS check requiring at least 2 consecutive 188-byte sync bytes,
 * used when scanning arbitrary unknown data for polyglot/padded streams.
 */
function isMpegTsStreamStrict(buf: Uint8Array, offset: number = 0): boolean {
  return buf.length - offset >= TS_PACKET_SIZE * 2 && isMpegTsStream(buf, offset);
}

/**
 * Trims a TS payload to the nearest complete 188-byte packet boundary.
 */
export function trimToTsPackets(buf: Uint8Array): Uint8Array {
  const remainder = buf.length % TS_PACKET_SIZE;
  if (remainder === 0) return buf;
  return buf.subarray(0, buf.length - remainder);
}

/**
 * Checks if a byte buffer starts with an ISO BMFF / fMP4 box signature
 * (`ftyp`, `styp`, `moof`, `sidx`, `moov` at bytes 4..7) with a valid box size.
 */
export function isFmp4Segment(buf: Uint8Array): boolean {
  if (buf.length < 8) return false;
  const b4 = buf[4]!;
  const b5 = buf[5]!;
  const b6 = buf[6]!;
  const b7 = buf[7]!;
  const isBoxType =
    (b4 === 0x66 && b5 === 0x74 && b6 === 0x79 && b7 === 0x70) || // ftyp
    (b4 === 0x73 && b5 === 0x74 && b6 === 0x79 && b7 === 0x70) || // styp
    (b4 === 0x6d && b5 === 0x6f && b6 === 0x6f && b7 === 0x66) || // moof
    (b4 === 0x73 && b5 === 0x69 && b6 === 0x64 && b7 === 0x78) || // sidx
    (b4 === 0x6d && b5 === 0x6f && b6 === 0x6f && b7 === 0x76); // moov
  if (!isBoxType) return false;
  const boxSize = readUInt32BE(buf, 0);
  return boxSize === 1 || (boxSize >= 8 && boxSize <= 0x20000000);
}

/**
 * Normalizes a candidate unwrapped buffer into MPEG-TS (trimmed to 188B packets)
 * or fMP4 if valid, otherwise returns null.
 */
export function extractPlayableMedia(buf: Uint8Array): Uint8Array | null {
  if (isMpegTsStream(buf, 0)) {
    return trimToTsPackets(buf);
  }
  if (isFmp4Segment(buf)) {
    return buf;
  }
  return null;
}

/**
 * Parses the earliest 33-bit presentation timestamp (PTS, 90 kHz clock) from
 * the initial PES headers of an MPEG-TS buffer. Returns null if no valid TS
 * stream or PES PTS packet is found.
 */
export function extractFirstMpegTsPts(buf: Uint8Array): number | null {
  let startOffset = -1;
  if (isMpegTsStream(buf, 0)) {
    startOffset = 0;
  } else {
    const scanLimit = Math.min(buf.length - TS_PACKET_SIZE * 2, MAX_PREFIX_SCAN_BYTES);
    for (let i = 1; i <= scanLimit; i++) {
      if (isMpegTsStreamStrict(buf, i)) {
        startOffset = i;
        break;
      }
    }
  }
  if (startOffset === -1) return null;

  let minPts: number | null = null;
  let seenVideo = false;
  let seenAudio = false;

  for (let off = startOffset; off + TS_PACKET_SIZE <= buf.length; off += TS_PACKET_SIZE) {
    if (buf[off] !== TS_SYNC_BYTE) continue;
    const b1 = buf[off + 1]!;
    const b2 = buf[off + 2]!;
    const b3 = buf[off + 3]!;

    // Skip transport error indicator, scrambled packets, or non-PES-start packets
    if ((b1 & 0x80) !== 0 || (b3 & 0xc0) !== 0 || (b1 & 0x40) === 0) {
      continue;
    }

    const pid = ((b1 & 0x1f) << 8) | b2;
    if (pid === 0x0000 || pid === 0x1fff) continue;

    const afc = (b3 >> 4) & 0x03;
    let p: number;
    if (afc === 1) {
      p = off + 4;
    } else if (afc === 3) {
      p = off + 5 + buf[off + 4]!;
    } else {
      continue;
    }

    if (p + 14 > off + TS_PACKET_SIZE) continue;
    if (buf[p] !== 0x00 || buf[p + 1] !== 0x00 || buf[p + 2] !== 0x01) {
      continue;
    }

    const streamId = buf[p + 3]!;
    const isVideo = streamId >= 0xe0 && streamId <= 0xef;
    const isAudio = streamId >= 0xc0 && streamId <= 0xdf;
    if (!isVideo && !isAudio) continue;

    if ((buf[p + 6]! & 0xc0) !== 0x80) continue;
    const ptsDtsFlags = (buf[p + 7]! >> 6) & 0x03;
    if (ptsDtsFlags !== 2 && ptsDtsFlags !== 3) continue;
    if (buf[p + 8]! < 5) continue;

    const q = p + 9;
    if (
      (buf[q]! & 0xf1) !== ((ptsDtsFlags << 4) | 0x01) ||
      (buf[q + 2]! & 0x01) !== 1 ||
      (buf[q + 4]! & 0x01) !== 1
    ) {
      continue;
    }

    // 33-bit unsigned decoding via float multiplication avoids JS 32-bit shift overflow
    const pts =
      (buf[q]! & 0x0e) * 0x20000000 +
      buf[q + 1]! * 0x400000 +
      (buf[q + 2]! & 0xfe) * 0x4000 +
      buf[q + 3]! * 0x80 +
      ((buf[q + 4]! & 0xfe) >>> 1);

    if (minPts === null) {
      minPts = pts;
    } else if (pts < minPts && minPts - pts < 900000) {
      minPts = pts;
    }

    if (isVideo) seenVideo = true;
    if (isAudio) seenAudio = true;
    if (seenVideo && seenAudio) break;
  }

  return minPts;
}

/**
 * Probes container format and earliest PTS from the opening bytes of a media segment.
 */
export function probeMediaFirstPts(buf: Uint8Array): {
  container: "mpegts" | "fmp4" | "unknown";
  firstPts: number | null;
} {
  if (isFmp4Segment(buf)) {
    return { container: "fmp4", firstPts: 0 };
  }
  const firstPts = extractFirstMpegTsPts(buf);
  if (firstPts !== null) {
    return { container: "mpegts", firstPts };
  }
  if (isMpegTsStream(buf, 0)) {
    return { container: "mpegts", firstPts: null };
  }
  return { container: "unknown", firstPts: null };
}

function startsWithBytes(buf: Uint8Array, prefix: Uint8Array): boolean {
  if (buf.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (buf[i] !== prefix[i]) return false;
  }
  return true;
}

function extractFromExifOrRaw(payload: Uint8Array): Uint8Array | null {
  const direct = extractPlayableMedia(payload);
  if (direct) return direct;
  if (payload.length > EXIF_HEADER.length && startsWithBytes(payload, EXIF_HEADER)) {
    return extractPlayableMedia(payload.subarray(EXIF_HEADER.length));
  }
  return null;
}

/**
 * Searches for a subarray needle inside a haystack buffer using native Buffer.indexOf.
 */
function indexOfSubarray(haystack: Uint8Array, needle: Uint8Array): number {
  return Buffer.from(
    haystack.buffer,
    haystack.byteOffset,
    haystack.byteLength,
  ).indexOf(needle);
}

/**
 * PNG Paeth predictor filter reversal.
 */
function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const PNG_STANDARD_NON_MEDIA_CHUNKS = new Set([
  "IHDR", "PLTE", "IDAT", "IEND",
  "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "pHYs", "sBIT", "bKGD", "hIST", "tIME",
  "iTXt", "zTXt", "tEXt",
]);

/**
 * Inspects raw PNG chunks (`IDAT`, `eXIf`, and custom ancillary media chunks
 * like `tsDa`) for uncompressed MPEG-TS / fMP4 payloads.
 */
function unwrapPngChunks(data: Uint8Array): Uint8Array | null {
  if (!isPng(data) || data.length < 16) return null;

  let offset = 8;
  const idatChunks: Uint8Array[] = [];
  let totalIdatLength = 0;
  const customChunkGroups = new Map<
    string,
    { parts: Uint8Array[]; total: number }
  >();

  while (offset + 8 <= data.length) {
    const size = readUInt32BE(data, offset);
    if (offset + 12 + size > data.length) break;

    const tag = String.fromCharCode(
      data[offset + 4]!,
      data[offset + 5]!,
      data[offset + 6]!,
      data[offset + 7]!,
    );
    const payload = data.subarray(offset + 8, offset + 8 + size);

    if (tag === "IDAT") {
      idatChunks.push(payload);
      totalIdatLength += payload.length;
    } else if (tag === "IEND") {
      break;
    } else if (tag.toLowerCase() === "exif") {
      const media = extractFromExifOrRaw(payload);
      if (media) return media;
    } else if (!PNG_STANDARD_NON_MEDIA_CHUNKS.has(tag) && payload.length > 0) {
      const directCustom = extractFromExifOrRaw(payload);
      if (directCustom) return directCustom;
      let group = customChunkGroups.get(tag);
      if (!group) {
        group = { parts: [], total: 0 };
        customChunkGroups.set(tag, group);
      }
      if (group.total + payload.length <= MAX_UNWRAP_OUTPUT_BYTES) {
        group.parts.push(payload);
        group.total += payload.length;
      }
    }

    offset += 12 + size; // 4 (len) + 4 (type) + size + 4 (crc)
  }

  for (const group of customChunkGroups.values()) {
    if (group.parts.length <= 1 || group.total < 8) continue;
    const combined = new Uint8Array(group.total);
    let pos = 0;
    for (const chunk of group.parts) {
      combined.set(chunk, pos);
      pos += chunk.length;
    }
    const media = extractPlayableMedia(combined);
    if (media) return media;
  }

  // If IDAT chunks contain uncompressed raw MPEG-TS or fMP4
  if (idatChunks.length === 1) {
    const media = extractPlayableMedia(idatChunks[0]!);
    if (media) return media;
  } else if (idatChunks.length > 1) {
    if (idatChunks[0]![0] === TS_SYNC_BYTE || isFmp4Segment(idatChunks[0]!)) {
      const combined = new Uint8Array(totalIdatLength);
      let pos = 0;
      for (const chunk of idatChunks) {
        combined.set(chunk, pos);
        pos += chunk.length;
      }
      const media = extractPlayableMedia(combined);
      if (media) return media;
    }
  }

  return null;
}

function parsePngIdatHeader(pngData: Uint8Array): {
  width: number;
  height: number;
  colorType: number;
  compressedIdat: Uint8Array;
} | null {
  if (!isPng(pngData)) return null;

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlaceMethod = 0;
  const idatChunks: Uint8Array[] = [];
  let totalIdatLength = 0;

  while (offset + 8 <= pngData.length) {
    const chunkLength = readUInt32BE(pngData, offset);
    if (offset + 12 + chunkLength > pngData.length) break;

    const chunkType = String.fromCharCode(
      pngData[offset + 4]!,
      pngData[offset + 5]!,
      pngData[offset + 6]!,
      pngData[offset + 7]!,
    );

    const chunkData = pngData.subarray(offset + 8, offset + 8 + chunkLength);
    offset += 12 + chunkLength; // 4 (len) + 4 (type) + chunkLength + 4 (crc)

    if (chunkType === "IHDR") {
      width = readUInt32BE(chunkData, 0);
      height = readUInt32BE(chunkData, 4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      interlaceMethod = chunkData[12]!;
    } else if (chunkType === "IDAT") {
      idatChunks.push(chunkData);
      totalIdatLength += chunkData.length;
    } else if (chunkType === "IEND") {
      break;
    }
  }

  // Support 8-bit Grayscale (0), RGB (2), Grayscale+Alpha (4), and RGBA (6) non-interlaced
  if (
    !width ||
    !height ||
    bitDepth !== 8 ||
    interlaceMethod !== 0 ||
    (colorType !== 0 && colorType !== 2 && colorType !== 4 && colorType !== 6)
  ) {
    return null;
  }

  const compressedIdat = new Uint8Array(totalIdatLength);
  let pos = 0;
  for (const chunk of idatChunks) {
    compressedIdat.set(chunk, pos);
    pos += chunk.length;
  }

  return { width, height, colorType, compressedIdat };
}

/**
 * Reverses PNG scanline filters in-place directly inside the freshly allocated
 * `inflated` buffer (eliminating a full second pixel-buffer allocation).
 * Row `r` writes to `r * stride` while reading from `r * (1 + stride) + 1`, so
 * output always trails unread input bytes by at least `r + 1`.
 */
function defilterInflatedPixelsInPlace(
  inflated: Uint8Array,
  width: number,
  height: number,
  colorType: number,
): Uint8Array | null {
  const bpp =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const expectedLength = height * (1 + stride);
  if (inflated.length < expectedLength) {
    return null;
  }

  for (let row = 0; row < height; row++) {
    const rowHeaderPos = row * (1 + stride);
    const filterType = inflated[rowHeaderPos]!;
    const inPos = rowHeaderPos + 1;
    const outPos = row * stride;
    const prevPos = (row - 1) * stride;

    switch (filterType) {
      case 0: // None — safe non-overlapping or left-shift copy
        inflated.copyWithin(outPos, inPos, inPos + stride);
        break;
      case 1: // Sub
        for (let x = 0; x < stride; x++) {
          const a = x >= bpp ? inflated[outPos + x - bpp]! : 0;
          inflated[outPos + x] = (inflated[inPos + x]! + a) & 0xff;
        }
        break;
      case 2: // Up
        if (row === 0) {
          inflated.copyWithin(outPos, inPos, inPos + stride);
        } else {
          for (let x = 0; x < stride; x++) {
            inflated[outPos + x] =
              (inflated[inPos + x]! + inflated[prevPos + x]!) & 0xff;
          }
        }
        break;
      case 3: // Average
        for (let x = 0; x < stride; x++) {
          const a = x >= bpp ? inflated[outPos + x - bpp]! : 0;
          const b = row > 0 ? inflated[prevPos + x]! : 0;
          inflated[outPos + x] = (inflated[inPos + x]! + ((a + b) >> 1)) & 0xff;
        }
        break;
      case 4: // Paeth
        for (let x = 0; x < stride; x++) {
          const a = x >= bpp ? inflated[outPos + x - bpp]! : 0;
          const b = row > 0 ? inflated[prevPos + x]! : 0;
          const c = row > 0 && x >= bpp ? inflated[prevPos + x - bpp]! : 0;
          inflated[outPos + x] =
            (inflated[inPos + x]! + paethPredictor(a, b, c)) & 0xff;
        }
        break;
      default:
        return null;
    }
  }

  return inflated.subarray(0, height * stride);
}

/**
 * Extracts and defilters pixel bytes from a PNG's IDAT chunks.
 */
function defilterPngIdat(pngData: Uint8Array): {
  pixels: Uint8Array;
  colorType: number;
} | null {
  const parsed = parsePngIdatHeader(pngData);
  if (!parsed) return null;

  let inflated: Uint8Array;
  try {
    inflated = zlib.inflateSync(parsed.compressedIdat, {
      maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES,
    });
  } catch (_) {
    return null;
  }

  const pixels = defilterInflatedPixelsInPlace(
    inflated,
    parsed.width,
    parsed.height,
    parsed.colorType,
  );
  return pixels ? { pixels, colorType: parsed.colorType } : null;
}

async function defilterPngIdatAsync(pngData: Uint8Array): Promise<{
  pixels: Uint8Array;
  colorType: number;
} | null> {
  const parsed = parsePngIdatHeader(pngData);
  if (!parsed) return null;

  let inflated: Uint8Array;
  try {
    inflated = new Uint8Array(
      await inflateAsync(parsed.compressedIdat, {
        maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES,
      }),
    );
  } catch (_) {
    return null;
  }

  const pixels = defilterInflatedPixelsInPlace(
    inflated,
    parsed.width,
    parsed.height,
    parsed.colorType,
  );
  return pixels ? { pixels, colorType: parsed.colorType } : null;
}

type PixelPayloadCandidate = {
  payload: Uint8Array;
  encoding: "none" | "gzip" | "zstd";
};

function findPixelMarkerPayload(
  pixels: Uint8Array | null,
  marker: Uint8Array,
): PixelPayloadCandidate | null {
  const headerLen = marker.length + 4;
  if (!pixels || pixels.length < headerLen + 2) return null;

  const buf = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  let pos = buf.indexOf(marker);
  while (pos >= 0 && pos + headerLen < pixels.length) {
    const payloadLen = readUInt32BE(pixels, pos + marker.length);
    if (payloadLen > 0 && pos + headerLen + payloadLen <= pixels.length) {
      const payload = pixels.subarray(pos + headerLen, pos + headerLen + payloadLen);
      if (payload.length >= 2 && payload[0] === 0x1f && payload[1] === 0x8b) {
        return { payload, encoding: "gzip" };
      }
      if (isZstd(payload)) {
        return { payload, encoding: "zstd" };
      }
      const direct = extractPlayableMedia(payload);
      if (direct) {
        return { payload: direct, encoding: "none" };
      }
    }
    pos = buf.indexOf(marker, pos + 1);
  }
  return null;
}

function parseKwp1Payload(
  pixels: Uint8Array | null,
): PixelPayloadCandidate | null {
  return findPixelMarkerPayload(pixels, MARKER_KWP1);
}

function parseTikTikPxPayload(
  pixels: Uint8Array | null,
): PixelPayloadCandidate | null {
  return findPixelMarkerPayload(pixels, MARKER_TIKTIKPX);
}

/**
 * Collects marker-agnostic payload candidates from defiltered PNG pixels so
 * renamed markers or bare compressed streams still unwrap cleanly:
 * - Gzip (`1f 8b 08`) and Zstd (`28 b5 2f fd`) streams (length-framed or bare)
 * - Length-framed raw MPEG-TS and fMP4 payloads (avoids matching unframed 0x47 noise)
 */
function collectMarkerlessPixelCandidates(
  pixels: Uint8Array,
): PixelPayloadCandidate[] {
  if (pixels.length < 18) return [];
  const buf = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const candidates: PixelPayloadCandidate[] = [];

  const collectCompressed = (
    magic: Uint8Array,
    encoding: "gzip" | "zstd",
    minFramedLen: number,
  ) => {
    let pos = buf.indexOf(magic);
    let hits = 0;
    while (pos >= 0 && hits < MAX_FALLBACK_COMPRESSED_CANDIDATES) {
      hits++;
      if (pos >= 4) {
        const prefixedLen = readUInt32BE(pixels, pos - 4);
        if (prefixedLen >= minFramedLen && pos + prefixedLen <= pixels.length) {
          candidates.push({
            payload: pixels.subarray(pos, pos + prefixedLen),
            encoding,
          });
        }
      }
      candidates.push({ payload: pixels.subarray(pos), encoding });
      pos = buf.indexOf(magic, pos + 1);
    }
  };

  collectCompressed(GZIP_DEFLATE_MAGIC, "gzip", 18);
  collectCompressed(ZSTD_MAGIC, "zstd", 12);

  // Length-framed raw MPEG-TS
  let tsPos = buf.indexOf(TS_SYNC_BYTE, 4);
  while (tsPos >= 4 && tsPos + TS_PACKET_SIZE * 2 <= pixels.length) {
    if (pixels[tsPos + TS_PACKET_SIZE] === TS_SYNC_BYTE) {
      const prefixedLen = readUInt32BE(pixels, tsPos - 4);
      if (
        prefixedLen >= TS_PACKET_SIZE * 2 &&
        prefixedLen % TS_PACKET_SIZE === 0 &&
        tsPos + prefixedLen <= pixels.length &&
        pixels[tsPos + prefixedLen - TS_PACKET_SIZE] === TS_SYNC_BYTE &&
        isMpegTsStreamStrict(pixels, tsPos)
      ) {
        candidates.push({
          payload: pixels.subarray(tsPos, tsPos + prefixedLen),
          encoding: "none",
        });
        break;
      }
    }
    tsPos = buf.indexOf(TS_SYNC_BYTE, tsPos + 1);
  }

  // Length-framed raw fMP4
  for (const boxType of ["ftyp", "moof"] as const) {
    let boxPos = buf.indexOf(boxType, 8);
    while (boxPos >= 8 && boxPos + 4 <= pixels.length) {
      const start = boxPos - 4;
      const prefixedLen = readUInt32BE(pixels, start - 4);
      const boxSize = readUInt32BE(pixels, start);
      if (
        prefixedLen >= 16 &&
        start + prefixedLen <= pixels.length &&
        boxSize >= 8 &&
        boxSize <= prefixedLen
      ) {
        const slice = pixels.subarray(start, start + prefixedLen);
        if (isFmp4Segment(slice)) {
          candidates.push({ payload: slice, encoding: "none" });
          break;
        }
      }
      boxPos = buf.indexOf(boxType, boxPos + 1);
    }
  }

  return candidates;
}

function decodePixelCandidateSync(
  candidate: PixelPayloadCandidate,
): Uint8Array | null {
  if (candidate.encoding === "none") {
    return candidate.payload;
  }
  if (candidate.encoding === "gzip") {
    try {
      const decompressed = zlib.gunzipSync(candidate.payload, {
        maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES,
      });
      return extractPlayableMedia(decompressed);
    } catch (_) {
      return null;
    }
  }
  const zstdOut = decompressZstdSync(candidate.payload);
  return zstdOut ? extractPlayableMedia(zstdOut) : null;
}

async function decodePixelCandidateAsync(
  candidate: PixelPayloadCandidate,
): Promise<Uint8Array | null> {
  if (candidate.encoding === "none") {
    return candidate.payload;
  }
  if (candidate.encoding === "gzip") {
    try {
      const decompressed = new Uint8Array(
        await gunzipAsync(candidate.payload, {
          maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES,
        }),
      );
      return extractPlayableMedia(decompressed);
    } catch (_) {
      return null;
    }
  }
  const zstdOut = await decompressZstdAsync(candidate.payload);
  return zstdOut ? extractPlayableMedia(zstdOut) : null;
}

function resolvePngPixelBufferSync(pixels: Uint8Array): Uint8Array | null {
  const known = parseKwp1Payload(pixels) ?? parseTikTikPxPayload(pixels);
  if (known) {
    const decoded = decodePixelCandidateSync(known);
    if (decoded) return decoded;
  }
  for (const candidate of collectMarkerlessPixelCandidates(pixels)) {
    const decoded = decodePixelCandidateSync(candidate);
    if (decoded) return decoded;
  }
  return null;
}

async function resolvePngPixelBufferAsync(
  pixels: Uint8Array,
): Promise<Uint8Array | null> {
  const known = parseKwp1Payload(pixels) ?? parseTikTikPxPayload(pixels);
  if (known) {
    const decoded = await decodePixelCandidateAsync(known);
    if (decoded) return decoded;
  }
  for (const candidate of collectMarkerlessPixelCandidates(pixels)) {
    const decoded = await decodePixelCandidateAsync(candidate);
    if (decoded) return decoded;
  }
  return null;
}

function stripRgbaAlphaInPlace(pixels: Uint8Array): Uint8Array {
  let outPos = 0;
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    pixels[outPos++] = pixels[i]!;
    pixels[outPos++] = pixels[i + 1]!;
    pixels[outPos++] = pixels[i + 2]!;
  }
  return pixels.subarray(0, outPos);
}

/**
 * Extracts KWP1, TIKTIKPX, or marker-agnostic MPEG-TS/fMP4 payloads from
 * defiltered PNG IDAT pixels using a single inflate+in-place-defilter pass.
 */
function extractPngPixelPayload(pngData: Uint8Array): Uint8Array | null {
  const defiltered = defilterPngIdat(pngData);
  if (!defiltered) return null;

  const direct = resolvePngPixelBufferSync(defiltered.pixels);
  if (direct) return direct;

  if (defiltered.colorType === 6 && defiltered.pixels.length >= 16) {
    return resolvePngPixelBufferSync(stripRgbaAlphaInPlace(defiltered.pixels));
  }
  return null;
}

async function extractPngPixelPayloadAsync(
  pngData: Uint8Array,
): Promise<Uint8Array | null> {
  const defiltered = await defilterPngIdatAsync(pngData);
  if (!defiltered) return null;

  const direct = await resolvePngPixelBufferAsync(defiltered.pixels);
  if (direct) return direct;

  if (defiltered.colorType === 6 && defiltered.pixels.length >= 16) {
    return resolvePngPixelBufferAsync(stripRgbaAlphaInPlace(defiltered.pixels));
  }
  return null;
}

type PngTextTag = "iTXt" | "zTXt" | "tEXt";

interface PngTextEntry {
  tag: PngTextTag;
  keyword: string;
  compFlag: number;
  textBytes: Uint8Array;
}

const PNG_TEXT_TAGS: readonly PngTextTag[] = ["iTXt", "zTXt", "tEXt"];
const latin1Decoder = new TextDecoder("latin1");

function parsePngTextEntries(pngData: Uint8Array): PngTextEntry[] {
  if (!isPng(pngData) || pngData.length < 16) return [];

  let offset = 8;
  const entries: PngTextEntry[] = [];

  while (offset + 8 <= pngData.length) {
    const size = readUInt32BE(pngData, offset);
    if (offset + 12 + size > pngData.length) break;

    const tag = String.fromCharCode(
      pngData[offset + 4]!,
      pngData[offset + 5]!,
      pngData[offset + 6]!,
      pngData[offset + 7]!,
    );

    if (tag === "iTXt" || tag === "zTXt" || tag === "tEXt") {
      const payload = pngData.subarray(offset + 8, offset + 8 + size);
      let p = 0;
      while (p < payload.length && payload[p] !== 0) p++;
      if (p < payload.length) {
        const keyword = latin1Decoder.decode(payload.subarray(0, p));
        p++; // Skip null byte

        if (tag === "iTXt") {
          // Format: keyword\0, compFlag(1), compMethod(1), langTag\0, transKeyword\0, text
          if (p + 2 <= payload.length) {
            const compFlag = payload[p++]!;
            p++; // Skip compMethod
            while (p < payload.length && payload[p] !== 0) p++;
            if (p < payload.length) p++;
            while (p < payload.length && payload[p] !== 0) p++;
            if (p < payload.length) p++;
            entries.push({ tag, keyword, compFlag, textBytes: payload.subarray(p) });
          }
        } else if (tag === "zTXt") {
          // Format: keyword\0, compMethod(1), compressed text
          if (p + 1 <= payload.length) {
            p++; // Skip compMethod
            entries.push({ tag, keyword, compFlag: 1, textBytes: payload.subarray(p) });
          }
        } else {
          // Format: keyword\0, uncompressed text
          entries.push({ tag, keyword, compFlag: 0, textBytes: payload.subarray(p) });
        }
      }
    } else if (tag === "IEND") {
      break;
    }

    offset += 12 + size; // 4 (len) + 4 (type) + size + 4 (crc)
  }

  return entries;
}

function finalizeTextParts(
  parts: Uint8Array[],
  totalPartsLength: number,
): Uint8Array | null {
  if (parts.length === 0 || totalPartsLength === 0) {
    return null;
  }

  try {
    const combined = new Uint8Array(totalPartsLength);
    let cur = 0;
    for (const part of parts) {
      combined.set(part, cur);
      cur += part.length;
    }

    // Combined payload may be raw MPEG-TS/fMP4 or Base64-encoded MPEG-TS/fMP4
    const directMedia = extractPlayableMedia(combined);
    if (directMedia) {
      return directMedia;
    }

    const base64String = new TextDecoder().decode(combined);
    const decoded = Buffer.from(base64String, "base64");
    if (decoded.length >= 8) {
      const mediaArray = new Uint8Array(
        decoded.buffer,
        decoded.byteOffset,
        decoded.byteLength,
      );
      const media = extractPlayableMedia(mediaArray);
      if (media) {
        return media;
      }
    }
  } catch (_) {}

  return null;
}

function resolveTextGroupCandidates(
  resolvedParts: Array<{ keyword: string; bytes: Uint8Array }>,
): Uint8Array | null {
  if (resolvedParts.length === 0) return null;

  // 1. Try concatenating all parts of the same PNG chunk tag
  let totalLen = 0;
  const allBytes: Uint8Array[] = [];
  for (const item of resolvedParts) {
    allBytes.push(item.bytes);
    totalLen += item.bytes.length;
  }
  const fullGroup = finalizeTextParts(allBytes, totalLen);
  if (fullGroup) return fullGroup;

  // 2. If benign metadata entries share the same tag, isolate sequential keyword prefixes
  //    (e.g. "payload-0001" + "payload-0002" -> "payload") so unrelated metadata cannot corrupt Base64.
  const byBaseKeyword = new Map<string, { parts: Uint8Array[]; total: number }>();
  for (const item of resolvedParts) {
    const base = item.keyword.replace(/[-_.\s]*\d+$/, "").toLowerCase();
    let bucket = byBaseKeyword.get(base);
    if (!bucket) {
      bucket = { parts: [], total: 0 };
      byBaseKeyword.set(base, bucket);
    }
    bucket.parts.push(item.bytes);
    bucket.total += item.bytes.length;
  }
  if (byBaseKeyword.size > 1) {
    for (const bucket of byBaseKeyword.values()) {
      const grouped = finalizeTextParts(bucket.parts, bucket.total);
      if (grouped) return grouped;
    }
  }

  // 3. Last resort within this tag: check single entries individually
  if (resolvedParts.length > 1) {
    for (const item of resolvedParts) {
      const single = finalizeTextParts([item.bytes], item.bytes.length);
      if (single) return single;
    }
  }

  return null;
}

/**
 * Extracts MPEG-TS / fMP4 segments disguised in PNG text chunks (`iTXt`, `zTXt`, `tEXt`),
 * isolated by chunk type and keyword family so normal image metadata never corrupts payloads.
 */
function unwrapPngTextChunks(pngData: Uint8Array): Uint8Array | null {
  const entries = parsePngTextEntries(pngData);
  if (entries.length === 0) return null;

  for (const tag of PNG_TEXT_TAGS) {
    const tagEntries = entries.filter((e) => e.tag === tag);
    if (tagEntries.length === 0) continue;

    const resolvedParts: Array<{ keyword: string; bytes: Uint8Array }> = [];
    let cumulativeBytes = 0;
    for (const entry of tagEntries) {
      let bytes: Uint8Array | null = entry.textBytes;
      if (entry.compFlag === 1) {
        try {
          bytes = zlib.inflateSync(entry.textBytes, {
            maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES,
          });
        } catch (_) {
          bytes = null;
        }
      }
      if (bytes && bytes.length > 0) {
        cumulativeBytes += bytes.length;
        if (cumulativeBytes > MAX_UNWRAP_OUTPUT_BYTES) break;
        resolvedParts.push({ keyword: entry.keyword, bytes });
      }
    }

    const media = resolveTextGroupCandidates(resolvedParts);
    if (media) return media;
  }

  return null;
}

async function unwrapPngTextChunksAsync(
  pngData: Uint8Array,
): Promise<Uint8Array | null> {
  const entries = parsePngTextEntries(pngData);
  if (entries.length === 0) return null;

  for (const tag of PNG_TEXT_TAGS) {
    const tagEntries = entries.filter((e) => e.tag === tag);
    if (tagEntries.length === 0) continue;

    const decoded = await Promise.all(
      tagEntries.map(async (entry) => {
        if (entry.compFlag === 1) {
          try {
            const bytes = new Uint8Array(
              await inflateAsync(entry.textBytes, {
                maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES,
              }),
            );
            return { keyword: entry.keyword, bytes };
          } catch (_) {
            return null;
          }
        }
        return { keyword: entry.keyword, bytes: entry.textBytes };
      }),
    );

    const resolvedParts: Array<{ keyword: string; bytes: Uint8Array }> = [];
    let cumulativeBytes = 0;
    for (const item of decoded) {
      if (item && item.bytes.length > 0) {
        cumulativeBytes += item.bytes.length;
        if (cumulativeBytes > MAX_UNWRAP_OUTPUT_BYTES) break;
        resolvedParts.push(item);
      }
    }

    const media = resolveTextGroupCandidates(resolvedParts);
    if (media) return media;
  }

  return null;
}

/**
 * Unwraps MPEG-TS or fMP4 embedded in WebP non-pixel chunks (`EXIF`, `XMP `, `ICCP`, custom tags).
 */
function unwrapWebP(data: Uint8Array): Uint8Array | null {
  if (!isWebP(data) || data.length < 16) return null;

  let offset = 12;
  while (offset + 8 <= data.length) {
    const tag = String.fromCharCode(
      data[offset]!,
      data[offset + 1]!,
      data[offset + 2]!,
      data[offset + 3]!,
    );
    const size = readUInt32LE(data, offset + 4);
    offset += 8;

    if (offset + size > data.length) return null;

    if (!WEBP_SKIP_CHUNKS.has(tag)) {
      const payload = data.subarray(offset, offset + size);
      const media = extractFromExifOrRaw(payload);
      if (media) return media;
    }

    offset += size + (size & 1); // Pad to even byte boundary
  }

  return null;
}

/**
 * Unwraps MPEG-TS or fMP4 hidden inside JPEG `COM` (`FF FE`) or `APP1..APP15` (`FF E1..EF`) segments.
 */
function unwrapJpeg(data: Uint8Array): Uint8Array | null {
  if (!isJpeg(data) || data.length < 6) return null;

  let pos = 2;
  while (pos + 1 < data.length) {
    while (pos < data.length && data[pos] !== 0xff) pos++;
    while (pos < data.length && data[pos] === 0xff) pos++;
    if (pos >= data.length) break;

    const marker = data[pos++]!;
    if (marker === 0x00) continue;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS (scan data starts)
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue;

    if (pos + 2 > data.length) break;
    const segLen = (data[pos]! << 8) | data[pos + 1]!;
    if (segLen < 2 || pos + segLen > data.length) break;

    if (marker === 0xfe || (marker >= 0xe1 && marker <= 0xef)) {
      const payload = data.subarray(pos + 2, pos + segLen);
      const media = extractFromExifOrRaw(payload);
      if (media) return media;
    }
    pos += segLen;
  }

  return null;
}

/**
 * Returns the byte offset immediately after PNG `IEND` so trailing polyglot
 * payloads can still be scanned without false-matching inside compressed `IDAT` data.
 * If `IEND` is missing or chunks are malformed/truncated, returns `data.length`.
 */
function findPngEndOffset(data: Uint8Array): number {
  if (!isPng(data)) return 0;
  let offset = 8;
  while (offset + 12 <= data.length) {
    const size = readUInt32BE(data, offset);
    const next = offset + 12 + size;
    if (next > data.length) {
      return data.length;
    }
    const isIend =
      data[offset + 4] === 0x49 &&
      data[offset + 5] === 0x45 &&
      data[offset + 6] === 0x4e &&
      data[offset + 7] === 0x44;
    offset = next;
    if (isIend) {
      return offset;
    }
  }
  return data.length;
}

/**
 * Returns the byte offset immediately after the RIFF/WebP container so Step-5
 * raw TS/fMP4 scanning only inspects trailing polyglot bytes.
 */
function findWebPEndOffset(data: Uint8Array): number {
  if (!isWebP(data) || data.length < 12) return 0;
  return Math.min(data.length, 8 + readUInt32LE(data, 4));
}

/**
 * Returns the byte offset immediately after a JPEG's final `FF D9` EOI marker,
 * walking APPn/DQT/SOF headers up to SOS (`FF DA`) first so embedded thumbnail
 * `FF D9` bytes in EXIF cannot cause premature truncation.
 */
function findJpegEndOffset(data: Uint8Array): number {
  if (!isJpeg(data)) return 0;
  let pos = 2;
  let afterSosHeader = -1;

  while (pos + 1 < data.length) {
    while (pos < data.length && data[pos] !== 0xff) pos++;
    while (pos < data.length && data[pos] === 0xff) pos++;
    if (pos >= data.length) return data.length;

    const marker = data[pos++]!;
    if (marker === 0x00) continue;
    if (marker === 0xd9) return pos;
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue;

    if (pos + 2 > data.length) return data.length;
    const segLen = (data[pos]! << 8) | data[pos + 1]!;
    if (segLen < 2 || pos + segLen > data.length) return data.length;

    if (marker === 0xda) {
      afterSosHeader = pos + segLen;
      break;
    }
    pos += segLen;
  }

  if (afterSosHeader < 0) return data.length;
  for (let i = afterSosHeader; i + 1 < data.length; i++) {
    if (data[i] === 0xff && data[i + 1] === 0xd9) {
      return i + 2;
    }
  }
  return data.length;
}

/**
 * Returns the byte offset immediately after a GIF container (`0x3B` trailer),
 * or `6` when a bare 6-byte `GIF87a`/`GIF89a` magic prefix wraps media directly.
 */
function findGifEndOffset(data: Uint8Array): number {
  if (!isGif(data)) return 0;
  if (extractPlayableMedia(data.subarray(6))) {
    return 6;
  }
  if (data.length < 14) return data.length;

  let pos = 13;
  const packedGct = data[10]!;
  if ((packedGct & 0x80) !== 0) {
    pos += 3 * (1 << ((packedGct & 0x07) + 1));
  }

  while (pos < data.length) {
    const block = data[pos++]!;
    if (block === 0x3b) {
      return pos;
    }
    if (block === 0x21) {
      if (pos >= data.length) return data.length;
      pos++; // Extension label
      while (pos < data.length) {
        const subLen = data[pos++]!;
        if (subLen === 0) break;
        pos += subLen;
      }
    } else if (block === 0x2c) {
      if (pos + 9 > data.length) return data.length;
      const packedLct = data[pos + 8]!;
      pos += 9;
      if ((packedLct & 0x80) !== 0) {
        pos += 3 * (1 << ((packedLct & 0x07) + 1));
      }
      if (pos >= data.length) return data.length;
      pos++; // LZW minimum code size
      while (pos < data.length) {
        const subLen = data[pos++]!;
        if (subLen === 0) break;
        pos += subLen;
      }
    } else {
      return data.length;
    }
  }

  return data.length;
}

/**
 * Returns the byte offset after a BMP container using its LE file size header,
 * or `2` when a bare `BM` prefix wraps media directly.
 */
function findBmpEndOffset(data: Uint8Array): number {
  if (!isBmp(data)) return 0;
  if (extractPlayableMedia(data.subarray(2))) {
    return 2;
  }
  const fileSize = readUInt32LE(data, 2);
  if (fileSize >= 14 && fileSize <= data.length) {
    return fileSize;
  }
  return data.length;
}

function getContainerEndOffset(data: Uint8Array): number {
  if (isPng(data)) return findPngEndOffset(data);
  if (isWebP(data)) return findWebPEndOffset(data);
  if (isJpeg(data)) return findJpegEndOffset(data);
  if (isGif(data)) return findGifEndOffset(data);
  if (isBmp(data)) return findBmpEndOffset(data);
  if (isGzip(data) || isZstd(data)) return data.length;
  return 0;
}

function hasPaddedTsPrefix(
  data: Uint8Array,
  maxPrefix: number = MAX_PREFIX_SCAN_BYTES,
): boolean {
  const limit = Math.min(maxPrefix, data.length - TS_PACKET_SIZE * 2);
  for (let i = 1; i <= limit; i++) {
    if (isMpegTsStreamStrict(data, i)) {
      return true;
    }
  }
  return false;
}

function unwrapSyncCommon(data: Uint8Array): Uint8Array | null {
  const rawIdx = indexOfSubarray(data, MARKER_TIKTIKRAW);
  if (rawIdx >= 0) {
    const media = extractPlayableMedia(data.subarray(rawIdx + MARKER_TIKTIKRAW.length));
    if (media) return media;
  }

  const scanStart = getContainerEndOffset(data);
  if (scanStart > 0 && scanStart < data.length) {
    const tailMedia = extractPlayableMedia(data.subarray(scanStart));
    if (tailMedia) return tailMedia;
  }

  const minStrictBytes = TS_PACKET_SIZE * 2;
  if (data.length - scanStart >= minStrictBytes) {
    for (let i = scanStart; i + minStrictBytes <= data.length; i++) {
      if (isMpegTsStreamStrict(data, i)) {
        return trimToTsPackets(data.subarray(i));
      }
    }
  }
  return null;
}

export const DISGUISED_SEGMENT_REGEX =
  /(?:tiktok-obj|~tplv-|\.(?:image|png|webp|jpg|jpeg|gif|bmp|ico|avif|html)(?:$|\?))/i;

/**
 * Checks whether an M3U8 playlist contains media segments disguised as
 * images (e.g. Cinevid / TikTok-CDN chunks ending in .image or .png).
 */
export function hasDisguisedMediaSegments(m3u8Content: string): boolean {
  if (!m3u8Content || !m3u8Content.includes("#EXTINF")) return false;
  const lines = m3u8Content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line || line.startsWith("#")) continue;
    if (DISGUISED_SEGMENT_REGEX.test(line)) {
      return true;
    }
  }
  return false;
}

/**
 * Tests whether a chunk likely needs unwrapping (disguised as image, marker-wrapped,
 * raw compressed archive, or prefixed with leading garbage bytes before MPEG-TS).
 */
export function needsUnwrap(data: Uint8Array): boolean {
  if (data.length === 0) return false;
  // If it already starts with MPEG-TS sync byte 0x47 or fMP4 box, skip marker scans
  if (isMpegTsStream(data, 0) || isFmp4Segment(data)) {
    return false;
  }
  return (
    isPng(data) ||
    isWebP(data) ||
    isJpeg(data) ||
    isGif(data) ||
    isBmp(data) ||
    isGzip(data) ||
    isZstd(data) ||
    indexOfSubarray(data, MARKER_TIKTIKRAW) >= 0 ||
    indexOfSubarray(data, MARKER_TIKTIKTSGZ) >= 0 ||
    hasPaddedTsPrefix(data)
  );
}

/**
 * Unwraps an obfuscated or disguised chunk into valid MPEG-TS packets or fMP4 segments.
 * Returns the unwrapped buffer, or the original data if not obfuscated.
 */
export function unwrapChunk(data: Uint8Array): Uint8Array {
  if (!needsUnwrap(data)) {
    return data;
  }

  try {
    // 1. Image containers
    if (isWebP(data)) {
      const webpMedia = unwrapWebP(data);
      if (webpMedia) return webpMedia;
    }

    if (isPng(data)) {
      // 1a. Raw TS/fMP4 in PNG chunks (IDAT or eXIf)
      const pngChunkMedia = unwrapPngChunks(data);
      if (pngChunkMedia) return pngChunkMedia;

      // 1b. PNG text chunks (`iTXt`, `zTXt`, `tEXt`)
      const pngTextMedia = unwrapPngTextChunks(data);
      if (pngTextMedia) return pngTextMedia;

      // 1c. PNG IDAT pixel steganography (KWP1 / TIKTIKPX)
      const pngPxMedia = extractPngPixelPayload(data);
      if (pngPxMedia) return pngPxMedia;
    }

    if (isJpeg(data)) {
      const jpegMedia = unwrapJpeg(data);
      if (jpegMedia) return jpegMedia;
    }

    // 2. Raw compressed payloads disguised as image/binary without Content-Encoding
    if (isGzip(data)) {
      try {
        const media = extractPlayableMedia(
          zlib.gunzipSync(data, { maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES }),
        );
        if (media) return media;
      } catch (_) {}
    }

    if (isZstd(data)) {
      const zstdOut = decompressZstdSync(data);
      if (zstdOut) {
        const media = extractPlayableMedia(zstdOut);
        if (media) return media;
      }
    }

    // 3. Gzip marker search (TIKTIKTSGZ)
    const gzIdx = indexOfSubarray(data, MARKER_TIKTIKTSGZ);
    if (gzIdx >= 0) {
      const payload = data.subarray(gzIdx + MARKER_TIKTIKTSGZ.length);
      try {
        const decompressed = zlib.gunzipSync(payload, {
          maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES,
        });
        const media = extractPlayableMedia(decompressed);
        if (media) return media;
      } catch (_) {}
    }

    // 4 & 5. TIKTIKRAW + container-safe trailing polyglot / padded TS scan
    const fallbackMedia = unwrapSyncCommon(data);
    if (fallbackMedia) return fallbackMedia;
  } catch (_) {
    // If unwrapping fails for any reason, return the original data safely
  }

  return data;
}

/**
 * Async variant of `unwrapChunk` that offloads zlib/zstd decompression to libuv
 * worker threads so large disguised chunks do not stall the event loop.
 */
export async function unwrapChunkAsync(data: Uint8Array): Promise<Uint8Array> {
  if (!needsUnwrap(data)) {
    return data;
  }

  try {
    if (isWebP(data)) {
      const webpMedia = unwrapWebP(data);
      if (webpMedia) return webpMedia;
    }

    if (isPng(data)) {
      const pngChunkMedia = unwrapPngChunks(data);
      if (pngChunkMedia) return pngChunkMedia;

      const pngTextMedia = await unwrapPngTextChunksAsync(data);
      if (pngTextMedia) return pngTextMedia;

      const pngPxMedia = await extractPngPixelPayloadAsync(data);
      if (pngPxMedia) return pngPxMedia;
    }

    if (isJpeg(data)) {
      const jpegMedia = unwrapJpeg(data);
      if (jpegMedia) return jpegMedia;
    }

    if (isGzip(data)) {
      try {
        const decompressed = new Uint8Array(
          await gunzipAsync(data, { maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES }),
        );
        const media = extractPlayableMedia(decompressed);
        if (media) return media;
      } catch (_) {}
    }

    if (isZstd(data)) {
      const zstdOut = await decompressZstdAsync(data);
      if (zstdOut) {
        const media = extractPlayableMedia(zstdOut);
        if (media) return media;
      }
    }

    const gzIdx = indexOfSubarray(data, MARKER_TIKTIKTSGZ);
    if (gzIdx >= 0) {
      const payload = data.subarray(gzIdx + MARKER_TIKTIKTSGZ.length);
      try {
        const decompressed = new Uint8Array(
          await gunzipAsync(payload, { maxOutputLength: MAX_UNWRAP_OUTPUT_BYTES }),
        );
        const media = extractPlayableMedia(decompressed);
        if (media) return media;
      } catch (_) {}
    }

    const fallbackMedia = unwrapSyncCommon(data);
    if (fallbackMedia) return fallbackMedia;
  } catch (_) {}

  return data;
}
