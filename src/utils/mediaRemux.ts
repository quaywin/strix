import { TIMEOUTS } from "../config";
import { cookieStore } from "../services/cookieStore.service";
import { fetchWith403Fallback, withTimeoutSignal } from "./http";

export const REMUX_VARIANT_QUERY_PARAM = "__strix_remux_rep";
export const REMUX_SEG_QUERY_PARAM = "__strix_remux_seg";

const MAX_METADATA_BOX_BYTES = 16 * 1024 * 1024;
const MAX_REMUX_SEGMENTS = 25_000;
const TARGET_SEGMENT_SEC = 7;

export type RemuxVideoCodec = "h264" | "hevc";

export interface RemuxProxyMeta {
  /** Upstream MP4/MKV URL. */
  u: string;
  r?: string;
  o?: string;
  s?: string;
  ua?: string;
  /** Video codec for MPEG-TS bitstream filter selection. */
  vc: RemuxVideoCodec;
  /** True when audio stream can be copied as-is (AAC); false transcodes audio to AAC. */
  ca: boolean;
}

export interface RemuxSegmentDescriptor {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface RemuxToHlsResult {
  masterPlaylist: string;
  mediaPlaylists: Map<string, string>;
  durationSec: number;
  frameRate?: number;
  width?: number;
  height?: number;
  videoCodec: RemuxVideoCodec;
  copyAudio: boolean;
  segmentCount: number;
}

export interface ParsedRemuxSegmentUrl {
  sourceUrl: string;
  index: number;
  startSec: number;
  endSec: number;
}

export interface ParsedMediaContainerMeta {
  videoCodec: RemuxVideoCodec;
  videoCodecsAttr: string;
  copyAudio: boolean;
  audioCodecsAttr?: string;
  hasAudio: boolean;
  durationSec: number;
  width?: number;
  height?: number;
  frameRate?: number;
  keyframesSec: number[];
}

export function encodeRemuxProxyMeta(meta: RemuxProxyMeta): string {
  const clean: RemuxProxyMeta = {
    u: meta.u,
    vc: meta.vc,
    ca: meta.ca,
  };
  if (meta.r) clean.r = meta.r;
  if (meta.o) clean.o = meta.o;
  if (meta.s) clean.s = meta.s;
  if (meta.ua) clean.ua = meta.ua;
  return Buffer.from(JSON.stringify(clean), "utf8").toString("base64url");
}

export function decodeRemuxProxyMeta(token: string): RemuxProxyMeta | null {
  try {
    const raw = Buffer.from(token, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as Partial<RemuxProxyMeta>;
    if (!parsed || typeof parsed.u !== "string" || !parsed.u.startsWith("http")) {
      return null;
    }
    if (parsed.vc !== "h264" && parsed.vc !== "hevc") {
      return null;
    }
    return {
      u: parsed.u,
      vc: parsed.vc,
      ca: Boolean(parsed.ca),
      ...(typeof parsed.r === "string" ? { r: parsed.r } : {}),
      ...(typeof parsed.o === "string" ? { o: parsed.o } : {}),
      ...(typeof parsed.s === "string" ? { s: parsed.s } : {}),
      ...(typeof parsed.ua === "string" ? { ua: parsed.ua } : {}),
    };
  } catch {
    return null;
  }
}

export function buildRemuxVariantUrl(sourceUrl: string, repKey = "main"): string {
  const u = new URL(sourceUrl);
  u.searchParams.set(REMUX_VARIANT_QUERY_PARAM, repKey);
  return u.toString();
}

export function isRemuxVariantUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).searchParams.has(REMUX_VARIANT_QUERY_PARAM);
  } catch {
    return rawUrl.includes(`${REMUX_VARIANT_QUERY_PARAM}=`);
  }
}

export function parseRemuxVariantUrl(rawUrl: string): {
  sourceUrl: string;
  repKey: string;
  format?: "mp4" | "mkv";
} | null {
  try {
    const u = new URL(rawUrl);
    const repKey = u.searchParams.get(REMUX_VARIANT_QUERY_PARAM);
    if (!repKey) return null;
    u.searchParams.delete(REMUX_VARIANT_QUERY_PARAM);
    const sourceUrl = u.toString();
    const lowerRep = repKey.toLowerCase();
    let format: "mp4" | "mkv" | undefined;
    if (lowerRep === "mp4" || lowerRep === "mkv") {
      format = lowerRep;
    } else if (/\.mkv($|[?#])/i.test(sourceUrl)) {
      format = "mkv";
    } else if (/\.mp4($|[?#])/i.test(sourceUrl)) {
      format = "mp4";
    }
    return { sourceUrl, repKey, format };
  } catch {
    return null;
  }
}

export function buildRemuxSegmentUrl(
  sourceUrl: string,
  index: number,
  startSec: number,
  endSec: number,
): string {
  const u = new URL(sourceUrl);
  u.searchParams.set(
    REMUX_SEG_QUERY_PARAM,
    `${index}:${startSec.toFixed(6)}:${endSec.toFixed(6)}`,
  );
  return u.toString();
}

export function parseRemuxSegmentUrl(rawUrl: string): ParsedRemuxSegmentUrl | null {
  try {
    const u = new URL(rawUrl);
    const val = u.searchParams.get(REMUX_SEG_QUERY_PARAM);
    if (!val) return null;
    const parts = val.split(":");
    if (parts.length !== 3) return null;
    const index = Number(parts[0]);
    const startSec = Number(parts[1]);
    const endSec = Number(parts[2]);
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      !Number.isFinite(startSec) ||
      !Number.isFinite(endSec) ||
      endSec <= startSec
    ) {
      return null;
    }
    u.searchParams.delete(REMUX_SEG_QUERY_PARAM);
    return {
      sourceUrl: u.toString(),
      index,
      startSec,
      endSec,
    };
  } catch {
    return null;
  }
}

export function isRemuxSegmentUrl(rawUrl: string): boolean {
  return rawUrl.includes(`${REMUX_SEG_QUERY_PARAM}=`);
}

/**
 * Merges keyframe timestamps into ~`targetSegSec` segments whose boundaries
 * always sit on exact keyframe timestamps.
 */
export function buildKeyframeSegments(
  keyframesSec: number[],
  durationSec: number,
  targetSegSec: number = TARGET_SEGMENT_SEC,
): RemuxSegmentDescriptor[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0.5) return [];

  const sorted = keyframesSec
    .filter((t) => Number.isFinite(t) && t >= 0 && t < durationSec - 0.1)
    .sort((a, b) => a - b);

  // Dedupe timestamps closer than 50ms
  const clean: number[] = [];
  for (const t of sorted) {
    if (clean.length === 0 || t - clean[clean.length - 1]! >= 0.05) {
      clean.push(t);
    }
  }
  if (clean.length === 0) return [];
  if (clean[0]! <= 0.5) {
    clean[0] = 0;
  } else {
    clean.unshift(0);
  }

  const minSegSec = Math.max(2, targetSegSec * 0.55);
  const boundaries: number[] = [0];
  let lastStart = 0;

  for (let i = 1; i < clean.length; i++) {
    const kf = clean[i]!;
    if (kf - lastStart >= targetSegSec && durationSec - kf >= 1.5) {
      boundaries.push(kf);
      lastStart = kf;
      if (boundaries.length >= MAX_REMUX_SEGMENTS) break;
    } else if (
      kf - lastStart >= minSegSec &&
      i + 1 < clean.length &&
      clean[i + 1]! - lastStart > targetSegSec * 1.8 &&
      durationSec - kf >= 1.5
    ) {
      // Split before an unusually sparse GOP gap
      boundaries.push(kf);
      lastStart = kf;
      if (boundaries.length >= MAX_REMUX_SEGMENTS) break;
    }
  }

  const out: RemuxSegmentDescriptor[] = [];
  for (let i = 0; i < boundaries.length; i++) {
    const startSec = boundaries[i]!;
    const endSec = i + 1 < boundaries.length ? boundaries[i + 1]! : durationSec;
    const dur = endSec - startSec;
    if (dur > 0.05) {
      out.push({
        index: out.length,
        startSec,
        endSec,
        durationSec: dur,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// MP4 ISO-BMFF moov parser
// ---------------------------------------------------------------------------

interface IsoBox {
  type: string;
  start: number;
  contentStart: number;
  contentEnd: number;
  size: number;
}

function readUint64AsNumber(buf: Uint8Array, offset: number): number {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const hi = view.getUint32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * 0x100000000 + lo;
}

function readAscii(buf: Uint8Array, start: number, len: number): string {
  let out = "";
  for (let i = 0; i < len && start + i < buf.length; i++) {
    out += String.fromCharCode(buf[start + i]!);
  }
  return out;
}

function iterIsoBoxes(
  buf: Uint8Array,
  start: number = 0,
  end: number = buf.length,
): IsoBox[] {
  const boxes: IsoBox[] = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    const size32 = view.getUint32(pos, false);
    const type = readAscii(buf, pos + 4, 4);
    let headerSize = 8;
    let size = size32;
    if (size32 === 1) {
      if (pos + 16 > end) break;
      size = readUint64AsNumber(buf, pos + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - pos;
    }
    if (!Number.isFinite(size) || size < headerSize) break;
    const boxEnd = Math.min(end, pos + size);
    boxes.push({
      type,
      start: pos,
      contentStart: pos + headerSize,
      contentEnd: boxEnd,
      size,
    });
    if (pos + size > end) break;
    pos = boxEnd;
  }
  return boxes;
}

function findIsoBox(
  buf: Uint8Array,
  type: string,
  start: number,
  end: number,
): IsoBox | undefined {
  for (const b of iterIsoBoxes(buf, start, end)) {
    if (b.type === type) return b;
  }
  return undefined;
}

function findIsoBoxPath(
  buf: Uint8Array,
  path: string[],
  start: number,
  end: number,
): IsoBox | undefined {
  let curStart = start;
  let curEnd = end;
  let found: IsoBox | undefined;
  for (const seg of path) {
    found = findIsoBox(buf, seg, curStart, curEnd);
    if (!found) return undefined;
    curStart = found.contentStart;
    curEnd = found.contentEnd;
  }
  return found;
}

function parseAvcProfileCodecsAttr(buf: Uint8Array, entryStart: number, entryEnd: number): string {
  // VisualSampleEntry fixed fields = 78 bytes after size(4)+fourCC(4) = 86 bytes total
  const avcC = findIsoBox(buf, "avcC", entryStart + 86, entryEnd);
  if (avcC && avcC.contentStart + 4 <= avcC.contentEnd) {
    const p = buf[avcC.contentStart + 1]!.toString(16).padStart(2, "0");
    const c = buf[avcC.contentStart + 2]!.toString(16).padStart(2, "0");
    const l = buf[avcC.contentStart + 3]!.toString(16).padStart(2, "0");
    return `avc1.${p}${c}${l}`;
  }
  return "avc1.640028";
}

export function parseMp4MoovBuffer(
  moovBuf: Uint8Array,
  moovContentStart: number = 8,
  moovContentEnd: number = moovBuf.length,
): ParsedMediaContainerMeta | null {
  const view = new DataView(moovBuf.buffer, moovBuf.byteOffset, moovBuf.byteLength);

  // Fragmented MP4 (mvex) lacks full sample tables in moov; bail cleanly
  if (findIsoBox(moovBuf, "mvex", moovContentStart, moovContentEnd)) {
    return null;
  }

  let mvhdDurationSec = 0;
  const mvhd = findIsoBox(moovBuf, "mvhd", moovContentStart, moovContentEnd);
  if (mvhd && mvhd.contentStart + 20 <= mvhd.contentEnd) {
    const version = moovBuf[mvhd.contentStart]!;
    if (version === 0 && mvhd.contentStart + 20 <= mvhd.contentEnd) {
      const ts = view.getUint32(mvhd.contentStart + 12, false);
      const dur = view.getUint32(mvhd.contentStart + 16, false);
      if (ts > 0 && dur > 0) mvhdDurationSec = dur / ts;
    } else if (version === 1 && mvhd.contentStart + 32 <= mvhd.contentEnd) {
      const ts = view.getUint32(mvhd.contentStart + 20, false);
      const dur = readUint64AsNumber(moovBuf, mvhd.contentStart + 24);
      if (ts > 0 && dur > 0) mvhdDurationSec = dur / ts;
    }
  }

  let videoCodec: RemuxVideoCodec | undefined;
  let videoCodecsAttr = "avc1.640028";
  let width: number | undefined;
  let height: number | undefined;
  let frameRate: number | undefined;
  let videoDurationSec = 0;
  let keyframesSec: number[] = [];

  let hasAudio = false;
  let copyAudio = true;
  let audioCodecsAttr: string | undefined;

  for (const trak of iterIsoBoxes(moovBuf, moovContentStart, moovContentEnd)) {
    if (trak.type !== "trak") continue;
    const hdlr = findIsoBoxPath(
      moovBuf,
      ["mdia", "hdlr"],
      trak.contentStart,
      trak.contentEnd,
    );
    if (!hdlr || hdlr.contentStart + 12 > hdlr.contentEnd) continue;
    const handlerType = readAscii(moovBuf, hdlr.contentStart + 8, 4);

    if (handlerType === "soun" && !hasAudio) {
      const stsd = findIsoBoxPath(
        moovBuf,
        ["mdia", "minf", "stbl", "stsd"],
        trak.contentStart,
        trak.contentEnd,
      );
      if (stsd && stsd.contentStart + 16 <= stsd.contentEnd) {
        hasAudio = true;
        const audioFourCc = readAscii(moovBuf, stsd.contentStart + 12, 4);
        if (audioFourCc === "mp4a") {
          copyAudio = true;
          audioCodecsAttr = "mp4a.40.2";
        } else {
          // AC-3 / E-AC-3 / Opus / FLAC in MP4 -> transcode audio to AAC for universal HLS playback
          copyAudio = false;
          audioCodecsAttr = "mp4a.40.2";
        }
      }
      continue;
    }

    if (handlerType !== "vide" || videoCodec) continue;

    const mdhd = findIsoBoxPath(
      moovBuf,
      ["mdia", "mdhd"],
      trak.contentStart,
      trak.contentEnd,
    );
    let timescale = 0;
    let mdhdDur = 0;
    if (mdhd && mdhd.contentStart + 20 <= mdhd.contentEnd) {
      const version = moovBuf[mdhd.contentStart]!;
      if (version === 0 && mdhd.contentStart + 20 <= mdhd.contentEnd) {
        timescale = view.getUint32(mdhd.contentStart + 12, false);
        mdhdDur = view.getUint32(mdhd.contentStart + 16, false);
      } else if (version === 1 && mdhd.contentStart + 32 <= mdhd.contentEnd) {
        timescale = view.getUint32(mdhd.contentStart + 20, false);
        mdhdDur = readUint64AsNumber(moovBuf, mdhd.contentStart + 24);
      }
      if (timescale > 0 && mdhdDur > 0) {
        videoDurationSec = mdhdDur / timescale;
      }
    }
    if (timescale <= 0) continue;

    const stbl = findIsoBoxPath(
      moovBuf,
      ["mdia", "minf", "stbl"],
      trak.contentStart,
      trak.contentEnd,
    );
    if (!stbl) continue;

    const stsd = findIsoBox(moovBuf, "stsd", stbl.contentStart, stbl.contentEnd);
    if (!stsd || stsd.contentStart + 16 > stsd.contentEnd) continue;
    const entrySize = view.getUint32(stsd.contentStart + 8, false);
    const entryStart = stsd.contentStart + 8;
    const entryEnd = Math.min(stsd.contentEnd, entryStart + entrySize);
    const fourCc = readAscii(moovBuf, entryStart + 4, 4);

    if (fourCc === "avc1" || fourCc === "avc3") {
      videoCodec = "h264";
      videoCodecsAttr = parseAvcProfileCodecsAttr(moovBuf, entryStart, entryEnd);
    } else if (fourCc === "hvc1" || fourCc === "hev1") {
      videoCodec = "hevc";
      // Normalize hev1 -> hvc1 in HLS CODECS for broader AVPlayer / iSTB compatibility
      videoCodecsAttr = "hvc1.1.6.L120.90";
    } else {
      // Unsupported video codec (e.g. vp09, av01, mp4v) — keep direct MP4
      return null;
    }

    if (entryStart + 36 <= entryEnd) {
      const w = view.getUint16(entryStart + 32, false);
      const h = view.getUint16(entryStart + 34, false);
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
    }

    const stts = findIsoBox(moovBuf, "stts", stbl.contentStart, stbl.contentEnd);
    if (!stts || stts.contentStart + 8 > stts.contentEnd) continue;
    const sttsCount = view.getUint32(stts.contentStart + 4, false);
    const runs: Array<{ count: number; delta: number }> = [];
    let totalSamples = 0;
    let totalTicks = 0;
    for (let i = 0; i < sttsCount; i++) {
      const off = stts.contentStart + 8 + i * 8;
      if (off + 8 > stts.contentEnd) break;
      const count = view.getUint32(off, false);
      const delta = view.getUint32(off + 4, false);
      if (count > 0) {
        runs.push({ count, delta });
        totalSamples += count;
        totalTicks += count * delta;
      }
    }
    if (totalSamples === 0 || totalTicks <= 0) return null;

    const computedDur = totalTicks / timescale;
    if (computedDur > 0) videoDurationSec = computedDur;
    const avgFps = totalSamples / computedDur;
    if (Number.isFinite(avgFps) && avgFps >= 5 && avgFps <= 240) {
      frameRate = Math.round(avgFps * 1000) / 1000;
    }

    const stss = findIsoBox(moovBuf, "stss", stbl.contentStart, stbl.contentEnd);
    if (stss && stss.contentStart + 8 <= stss.contentEnd) {
      const stssCount = view.getUint32(stss.contentStart + 4, false);
      const keyIndices: number[] = [];
      for (let i = 0; i < stssCount; i++) {
        const off = stss.contentStart + 8 + i * 4;
        if (off + 4 > stss.contentEnd) break;
        const sampleNum = view.getUint32(off, false);
        if (sampleNum >= 1 && sampleNum <= totalSamples) {
          keyIndices.push(sampleNum);
        }
      }
      keyIndices.sort((a, b) => a - b);

      let kPtr = 0;
      let cumSamples = 0;
      let cumTicks = 0;
      for (const run of runs) {
        const runEnd = cumSamples + run.count;
        while (kPtr < keyIndices.length && keyIndices[kPtr]! <= runEnd) {
          const sampleNum = keyIndices[kPtr]!;
          const ticks = cumTicks + (sampleNum - 1 - cumSamples) * run.delta;
          keyframesSec.push(ticks / timescale);
          kPtr++;
        }
        cumSamples = runEnd;
        cumTicks += run.count * run.delta;
        if (kPtr >= keyIndices.length) break;
      }
    } else {
      // No stss: all-intra stream -> generate uniform 7s boundaries
      for (let t = 0; t < videoDurationSec; t += TARGET_SEGMENT_SEC) {
        keyframesSec.push(t);
      }
    }
  }

  const durationSec = videoDurationSec > 0 ? videoDurationSec : mvhdDurationSec;
  if (!videoCodec || durationSec < 5 || durationSec > 24 * 3600 || keyframesSec.length === 0) {
    return null;
  }

  return {
    videoCodec,
    videoCodecsAttr,
    copyAudio,
    audioCodecsAttr,
    hasAudio,
    durationSec,
    width,
    height,
    frameRate,
    keyframesSec,
  };
}

// ---------------------------------------------------------------------------
// MKV EBML Info + Tracks + Cues parser
// ---------------------------------------------------------------------------

interface EbmlElement {
  id: number;
  size: number; // -1 for unknown size
  start: number;
  dataStart: number;
  dataEnd: number;
}

function readEbmlVintId(
  buf: Uint8Array,
  pos: number,
): { value: number; len: number } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos]!;
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    len++;
    mask >>= 1;
  }
  if (len > 4 || pos + len > buf.length) return null;
  let value = 0;
  for (let i = 0; i < len; i++) {
    value = value * 256 + buf[pos + i]!;
  }
  return { value, len };
}

function readEbmlVintSize(
  buf: Uint8Array,
  pos: number,
): { value: number; len: number } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos]!;
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    len++;
    mask >>= 1;
  }
  if (len > 8 || pos + len > buf.length) return null;
  const firstVal = first & (mask - 1);
  let value = firstVal;
  let allOnes = firstVal === mask - 1;
  for (let i = 1; i < len; i++) {
    const b = buf[pos + i]!;
    if (b !== 0xff) allOnes = false;
    value = value * 256 + b;
  }
  return { value: allOnes ? -1 : value, len };
}

function readEbmlElement(
  buf: Uint8Array,
  pos: number,
  end: number = buf.length,
): EbmlElement | null {
  if (pos >= end) return null;
  const idRes = readEbmlVintId(buf, pos);
  if (!idRes) return null;
  const sizeRes = readEbmlVintSize(buf, pos + idRes.len);
  if (!sizeRes) return null;
  const dataStart = pos + idRes.len + sizeRes.len;
  const dataEnd =
    sizeRes.value < 0 ? end : Math.min(end, dataStart + sizeRes.value);
  return {
    id: idRes.value,
    size: sizeRes.value,
    start: pos,
    dataStart,
    dataEnd,
  };
}

function readEbmlUint(buf: Uint8Array, start: number, end: number): number {
  let val = 0;
  for (let i = start; i < end && i < buf.length; i++) {
    val = val * 256 + buf[i]!;
  }
  return val;
}

function readEbmlFloat(buf: Uint8Array, start: number, end: number): number {
  const len = end - start;
  const view = new DataView(buf.buffer, buf.byteOffset + start, len);
  if (len === 4) return view.getFloat32(0, false);
  if (len === 8) return view.getFloat64(0, false);
  return 0;
}

function iterEbmlChildren(
  buf: Uint8Array,
  start: number,
  end: number,
): EbmlElement[] {
  const out: EbmlElement[] = [];
  let pos = start;
  while (pos < end) {
    const el = readEbmlElement(buf, pos, end);
    if (!el || el.size < 0 || el.dataEnd <= el.dataStart && el.size !== 0) {
      break;
    }
    out.push(el);
    if (el.dataEnd <= pos) break;
    pos = el.dataEnd;
  }
  return out;
}

function parseMkvInfoAndTracks(
  segBuf: Uint8Array,
  segDataOffset: number,
  segBufOffset: number,
  segEndLimit: number,
): {
  timestampScale: number;
  durationSec: number;
  videoCodec: RemuxVideoCodec;
  videoCodecsAttr: string;
  videoTrackNum: number;
  width?: number;
  height?: number;
  frameRate?: number;
  hasAudio: boolean;
  copyAudio: boolean;
  audioCodecsAttr?: string;
  cuesFileOffset?: number;
} | null {
  let timestampScale = 1_000_000;
  let durationSec = 0;
  let videoCodec: RemuxVideoCodec | undefined;
  let videoCodecsAttr = "avc1.640028";
  let videoTrackNum = 1;
  let width: number | undefined;
  let height: number | undefined;
  let frameRate: number | undefined;
  let hasAudio = false;
  let copyAudio = true;
  let audioCodecsAttr: string | undefined;
  let cuesFileOffset: number | undefined;

  let pos = segDataOffset - segBufOffset;
  const end = Math.min(segBuf.length, segEndLimit - segBufOffset);

  while (pos < end) {
    const el = readEbmlElement(segBuf, pos, end);
    if (!el) break;
    // Stop scanning once we hit the first Cluster
    if (el.id === 0x1f43b675) break;
    if (el.size < 0 || el.dataStart + el.size > segBuf.length) break;

    if (el.id === 0x114d9b74) {
      // SeekHead
      for (const seek of iterEbmlChildren(segBuf, el.dataStart, el.dataEnd)) {
        if (seek.id !== 0x4dbb) continue;
        let seekId = 0;
        let seekPos = -1;
        for (const f of iterEbmlChildren(segBuf, seek.dataStart, seek.dataEnd)) {
          if (f.id === 0x53ab) seekId = readEbmlUint(segBuf, f.dataStart, f.dataEnd);
          else if (f.id === 0x53ac) seekPos = readEbmlUint(segBuf, f.dataStart, f.dataEnd);
        }
        if (seekId === 0x1c53bb6b && seekPos >= 0) {
          cuesFileOffset = segDataOffset + seekPos;
        }
      }
    } else if (el.id === 0x1549a966) {
      // Info
      let rawDur = 0;
      for (const f of iterEbmlChildren(segBuf, el.dataStart, el.dataEnd)) {
        if (f.id === 0x2ad7b1) {
          const ts = readEbmlUint(segBuf, f.dataStart, f.dataEnd);
          if (ts > 0) timestampScale = ts;
        } else if (f.id === 0x4489) {
          rawDur = readEbmlFloat(segBuf, f.dataStart, f.dataEnd);
        }
      }
      if (rawDur > 0) {
        durationSec = (rawDur * timestampScale) / 1e9;
      }
    } else if (el.id === 0x1654ae6b) {
      // Tracks
      for (const entry of iterEbmlChildren(segBuf, el.dataStart, el.dataEnd)) {
        if (entry.id !== 0xae) continue;
        let trackNum = 0;
        let trackType = 0;
        let codecId = "";
        let defaultDur = 0;
        let pw = 0;
        let ph = 0;
        for (const f of iterEbmlChildren(segBuf, entry.dataStart, entry.dataEnd)) {
          if (f.id === 0xd7) trackNum = readEbmlUint(segBuf, f.dataStart, f.dataEnd);
          else if (f.id === 0x83) trackType = readEbmlUint(segBuf, f.dataStart, f.dataEnd);
          else if (f.id === 0x86) {
            codecId = readAscii(segBuf, f.dataStart, f.dataEnd - f.dataStart).replace(/\0/g, "");
          } else if (f.id === 0x23e383) {
            defaultDur = readEbmlUint(segBuf, f.dataStart, f.dataEnd);
          } else if (f.id === 0xe0) {
            for (const vf of iterEbmlChildren(segBuf, f.dataStart, f.dataEnd)) {
              if (vf.id === 0xb0) pw = readEbmlUint(segBuf, vf.dataStart, vf.dataEnd);
              else if (vf.id === 0xba) ph = readEbmlUint(segBuf, vf.dataStart, vf.dataEnd);
            }
          }
        }
        if (trackType === 1 && !videoCodec) {
          if (codecId === "V_MPEG4/ISO/AVC") {
            videoCodec = "h264";
            videoCodecsAttr = "avc1.640028";
          } else if (codecId === "V_MPEGH/ISO/HEVC") {
            videoCodec = "hevc";
            videoCodecsAttr = "hvc1.1.6.L120.90";
          } else {
            return null;
          }
          if (trackNum > 0) videoTrackNum = trackNum;
          if (pw > 0 && ph > 0) {
            width = pw;
            height = ph;
          }
          if (defaultDur > 0) {
            const fps = 1e9 / defaultDur;
            if (Number.isFinite(fps) && fps >= 5 && fps <= 240) {
              frameRate = Math.round(fps * 1000) / 1000;
            }
          }
        } else if (trackType === 2 && !hasAudio) {
          hasAudio = true;
          copyAudio = codecId.startsWith("A_AAC");
          audioCodecsAttr = "mp4a.40.2";
        }
      }
    } else if (el.id === 0x1c53bb6b) {
      // Cues directly present before Clusters
      cuesFileOffset = segBufOffset + el.start;
    }

    pos = el.dataEnd;
  }

  if (!videoCodec || durationSec < 5 || durationSec > 24 * 3600) {
    return null;
  }

  return {
    timestampScale,
    durationSec,
    videoCodec,
    videoCodecsAttr,
    videoTrackNum,
    width,
    height,
    frameRate,
    hasAudio,
    copyAudio,
    audioCodecsAttr,
    cuesFileOffset,
  };
}

function parseMkvCuesKeyframes(
  cuesBuf: Uint8Array,
  cuesStartInBuf: number,
  timestampScale: number,
  videoTrackNum: number,
): number[] {
  const cuesEl = readEbmlElement(cuesBuf, cuesStartInBuf, cuesBuf.length);
  if (!cuesEl || cuesEl.id !== 0x1c53bb6b) return [];
  const out: number[] = [];
  for (const cp of iterEbmlChildren(cuesBuf, cuesEl.dataStart, cuesEl.dataEnd)) {
    if (cp.id !== 0xbb) continue; // CuePoint
    let cueTime = -1;
    let matchesVideo = false;
    let hasTrackPos = false;
    for (const f of iterEbmlChildren(cuesBuf, cp.dataStart, cp.dataEnd)) {
      if (f.id === 0xb3) {
        cueTime = readEbmlUint(cuesBuf, f.dataStart, f.dataEnd);
      } else if (f.id === 0xb7) {
        hasTrackPos = true;
        for (const tp of iterEbmlChildren(cuesBuf, f.dataStart, f.dataEnd)) {
          if (tp.id === 0xf7 && readEbmlUint(cuesBuf, tp.dataStart, tp.dataEnd) === videoTrackNum) {
            matchesVideo = true;
          }
        }
      }
    }
    if (cueTime >= 0 && (!hasTrackPos || matchesVideo)) {
      out.push((cueTime * timestampScale) / 1e9);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Remote HTTP Range probing + HLS playlist generation
// ---------------------------------------------------------------------------

interface RangeFetchResult {
  bytes: Uint8Array;
  totalSize?: number;
}

function parseTotalSizeFromRangeResponse(res: Response): number | undefined {
  const cr = res.headers.get("content-range") || "";
  const m = cr.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (m?.[1]) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

async function readBoundedBytes(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const cl = Number(res.headers.get("content-length") || 0);
  if (cl > maxBytes) {
    res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) {
    const ab = await res.arrayBuffer();
    return ab.byteLength <= maxBytes ? new Uint8Array(ab) : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (total + value.byteLength > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

async function fetchHttpByteRange(
  url: string,
  headers: Record<string, string>,
  start: number,
  end: number,
  signal?: AbortSignal,
  maxBytes: number = MAX_METADATA_BOX_BYTES,
): Promise<RangeFetchResult | null> {
  const reqHeaders = new Headers(headers);
  reqHeaders.delete("range");
  const res = await fetchWith403Fallback(url, {
    headers: reqHeaders,
    range: `bytes=${start}-${end}`,
    timeoutMs: TIMEOUTS.REMUX.PROBE_MS,
    signal,
  });
  // Must honor Range requests (`206 Partial Content`); otherwise seeking viaRange fails
  if (res.status !== 206) {
    res.body?.cancel().catch(() => {});
    return null;
  }
  const totalSize = parseTotalSizeFromRangeResponse(res);
  const bytes = await readBoundedBytes(res, maxBytes);
  if (!bytes) return null;
  return { bytes, totalSize };
}

export async function probeMp4ContainerMeta(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ meta: ParsedMediaContainerMeta; totalBytes?: number } | null> {
  const head = await fetchHttpByteRange(url, headers, 0, 65535, signal, 131072);
  if (!head || head.bytes.length < 16) return null;
  const totalSize = head.totalSize;

  let cursor = 0;
  let currentOffset = 0;
  let currentBuf = head.bytes;

  for (let hop = 0; hop < 12; hop++) {
    if (cursor < currentOffset || cursor + 16 > currentOffset + currentBuf.length) {
      if (totalSize !== undefined && cursor >= totalSize) return null;
      const fetchEnd =
        totalSize !== undefined
          ? Math.min(totalSize - 1, cursor + 65535)
          : cursor + 65535;
      const chunk = await fetchHttpByteRange(url, headers, cursor, fetchEnd, signal, 131072);
      if (!chunk || chunk.bytes.length < 8) return null;
      currentOffset = cursor;
      currentBuf = chunk.bytes;
    }

    const localPos = cursor - currentOffset;
    const view = new DataView(
      currentBuf.buffer,
      currentBuf.byteOffset,
      currentBuf.byteLength,
    );
    const size32 = view.getUint32(localPos, false);
    const type = readAscii(currentBuf, localPos + 4, 4);
    let headerSize = 8;
    let boxSize = size32;
    if (size32 === 1) {
      if (localPos + 16 > currentBuf.length) return null;
      boxSize = readUint64AsNumber(currentBuf, localPos + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      if (totalSize === undefined) return null;
      boxSize = totalSize - cursor;
    }
    if (!Number.isFinite(boxSize) || boxSize < headerSize) return null;

    if (type === "moov") {
      if (boxSize > MAX_METADATA_BOX_BYTES) return null;
      let moovBuf: Uint8Array;
      const boxEndInCurrent = localPos + boxSize;
      if (boxEndInCurrent <= currentBuf.length) {
        moovBuf = currentBuf.subarray(localPos, boxEndInCurrent);
      } else {
        const fetched = await fetchHttpByteRange(
          url,
          headers,
          cursor,
          cursor + boxSize - 1,
          signal,
          MAX_METADATA_BOX_BYTES,
        );
        if (!fetched || fetched.bytes.length < boxSize) return null;
        moovBuf = fetched.bytes;
      }
      const parsed = parseMp4MoovBuffer(moovBuf, headerSize, moovBuf.length);
      return parsed ? { meta: parsed, totalBytes: totalSize } : null;
    }

    cursor += boxSize;
  }
  return null;
}

export async function probeMkvContainerMeta(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ meta: ParsedMediaContainerMeta; totalBytes?: number } | null> {
  // Fetch initial 262KB (covers EBML header, SeekHead, Info, and Tracks in almost all MKVs)
  const head = await fetchHttpByteRange(url, headers, 0, 262_143, signal, 524_288);
  if (!head || head.bytes.length < 32) return null;
  const totalSize = head.totalSize;

  const ebml = readEbmlElement(head.bytes, 0, head.bytes.length);
  if (!ebml || ebml.id !== 0x1a45dfa3) return null;
  const seg = readEbmlElement(head.bytes, ebml.dataEnd, head.bytes.length);
  if (!seg || seg.id !== 0x18538067) return null;

  const segEndLimit =
    seg.size < 0
      ? totalSize ?? head.bytes.length
      : Math.min(totalSize ?? Number.MAX_SAFE_INTEGER, seg.dataStart + seg.size);

  const infoTracks = parseMkvInfoAndTracks(
    head.bytes,
    seg.dataStart,
    0,
    segEndLimit,
  );
  if (!infoTracks) return null;

  let keyframesSec: number[] = [];

  if (infoTracks.cuesFileOffset !== undefined) {
    const offset = infoTracks.cuesFileOffset;
    if (offset >= 0 && offset + 16 < head.bytes.length) {
      const cuesEl = readEbmlElement(head.bytes, offset, head.bytes.length);
      if (cuesEl && cuesEl.id === 0x1c53bb6b && cuesEl.dataEnd <= head.bytes.length) {
        keyframesSec = parseMkvCuesKeyframes(
          head.bytes,
          offset,
          infoTracks.timestampScale,
          infoTracks.videoTrackNum,
        );
      }
    }
    if (keyframesSec.length === 0) {
      const cueHeader = await fetchHttpByteRange(
        url,
        headers,
        offset,
        totalSize !== undefined ? Math.min(totalSize - 1, offset + 262_143) : offset + 262_143,
        signal,
        MAX_METADATA_BOX_BYTES,
      );
      if (cueHeader && cueHeader.bytes.length >= 8) {
        const cuesEl = readEbmlElement(cueHeader.bytes, 0, cueHeader.bytes.length);
        if (cuesEl && cuesEl.id === 0x1c53bb6b && cuesEl.size > 0 && cuesEl.size <= MAX_METADATA_BOX_BYTES) {
          let fullCueBuf = cueHeader.bytes;
          if (cuesEl.dataEnd > fullCueBuf.length) {
            const fullEnd = offset + (cuesEl.dataStart - cuesEl.start) + cuesEl.size - 1;
            const fullRes = await fetchHttpByteRange(
              url,
              headers,
              offset,
              fullEnd,
              signal,
              MAX_METADATA_BOX_BYTES,
            );
            if (fullRes) fullCueBuf = fullRes.bytes;
          }
          keyframesSec = parseMkvCuesKeyframes(
            fullCueBuf,
            0,
            infoTracks.timestampScale,
            infoTracks.videoTrackNum,
          );
        }
      }
    }
  }

  // Fallback: scan last 512KB (or tail of already-fetched head) for Cues when SeekHead was omitted or placed at tail
  if (keyframesSec.length === 0) {
    let tailBuf: Uint8Array | undefined;
    if (totalSize !== undefined && totalSize <= head.bytes.length) {
      tailBuf = head.bytes;
    } else if (totalSize && totalSize > head.bytes.length) {
      const tailStart = Math.max(head.bytes.length, totalSize - 524_288);
      const tail = await fetchHttpByteRange(
        url,
        headers,
        tailStart,
        totalSize - 1,
        signal,
        1_048_576,
      );
      tailBuf = tail?.bytes;
    }
    if (tailBuf) {
      for (let i = 0; i + 12 < tailBuf.length; i++) {
        if (
          tailBuf[i] === 0x1c &&
          tailBuf[i + 1] === 0x53 &&
          tailBuf[i + 2] === 0xbb &&
          tailBuf[i + 3] === 0x6b
        ) {
          const cand = parseMkvCuesKeyframes(
            tailBuf,
            i,
            infoTracks.timestampScale,
            infoTracks.videoTrackNum,
          );
          if (cand.length >= 2) {
            keyframesSec = cand;
            break;
          }
        }
      }
    }
  }

  if (keyframesSec.length < 2) {
    return null;
  }

  return {
    totalBytes: totalSize,
    meta: {
      videoCodec: infoTracks.videoCodec,
      videoCodecsAttr: infoTracks.videoCodecsAttr,
      copyAudio: infoTracks.copyAudio,
      audioCodecsAttr: infoTracks.audioCodecsAttr,
      hasAudio: infoTracks.hasAudio,
      durationSec: infoTracks.durationSec,
      width: infoTracks.width,
      height: infoTracks.height,
      frameRate: infoTracks.frameRate,
      keyframesSec,
    },
  };
}

/**
 * Probes an HTTP Range-capable MP4 or MKV stream and builds an on-demand
 * keyframe-aligned HLS master + media playlist pair so single-URL HLS players
 * receive calibrated subtitles seamlessly. Returns `null` to fall back to
 * direct/proxy streaming when the upstream lacks Range support, keyframes/Cues,
 * or HLS-compatible video codecs.
 */
export async function buildRemuxHlsFromMediaUrl(opts: {
  url: string;
  format: "mp4" | "mkv";
  headers: Record<string, string>;
  pageUrl?: string;
  signal?: AbortSignal;
}): Promise<RemuxToHlsResult | null> {
  const { url, format, headers, pageUrl, signal } = opts;
  const probeHeaders: Record<string, string> = { ...headers };
  if (!probeHeaders["cookie"] && pageUrl) {
    const cookie = cookieStore.get(pageUrl, url);
    if (cookie) probeHeaders["cookie"] = cookie;
  }

  const probeSignal = withTimeoutSignal(TIMEOUTS.REMUX.PROBE_MS, signal);
  const probed =
    format === "mp4"
      ? await probeMp4ContainerMeta(url, probeHeaders, probeSignal).catch(() => null)
      : await probeMkvContainerMeta(url, probeHeaders, probeSignal).catch(() => null);
  if (!probed) return null;

  const { meta, totalBytes } = probed;
  const segments = buildKeyframeSegments(meta.keyframesSec, meta.durationSec);
  if (segments.length === 0) return null;

  const targetDuration = Math.max(
    1,
    Math.ceil(Math.max(...segments.map((s) => s.durationSec))),
  );

  const mediaLines: string[] = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
  ];
  for (const seg of segments) {
    mediaLines.push(
      `#EXTINF:${seg.durationSec.toFixed(6)},`,
      buildRemuxSegmentUrl(url, seg.index, seg.startSec, seg.endSec),
    );
  }
  mediaLines.push("#EXT-X-ENDLIST");

  const variantUrl = buildRemuxVariantUrl(url, format);
  const mediaPlaylists = new Map<string, string>([[variantUrl, mediaLines.join("\n")]]);

  const bandwidth =
    totalBytes && meta.durationSec > 0
      ? Math.max(250_000, Math.round((totalBytes * 8) / meta.durationSec))
      : 3_000_000;
  const streamInfAttrs: string[] = [`BANDWIDTH=${bandwidth}`];
  if (meta.width && meta.height) {
    streamInfAttrs.push(`RESOLUTION=${meta.width}x${meta.height}`);
  }
  if (meta.frameRate) {
    streamInfAttrs.push(`FRAME-RATE=${meta.frameRate}`);
  }
  const codecs = [
    meta.videoCodecsAttr,
    meta.hasAudio ? meta.audioCodecsAttr : undefined,
  ].filter(Boolean);
  if (codecs.length > 0) {
    streamInfAttrs.push(`CODECS="${codecs.join(",")}"`);
  }

  const masterPlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-STREAM-INF:${streamInfAttrs.join(",")}`,
    variantUrl,
  ].join("\n");

  return {
    masterPlaylist,
    mediaPlaylists,
    durationSec: Math.round(meta.durationSec),
    frameRate: meta.frameRate,
    width: meta.width,
    height: meta.height,
    videoCodec: meta.videoCodec,
    copyAudio: meta.copyAudio,
    segmentCount: segments.length,
  };
}
