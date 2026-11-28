import { createDecipheriv } from "node:crypto";
import {
  flattenMasterChain,
  isOverMaxResolution,
  resolveUrlWithBaseParams,
} from "./m3u8";

export interface HlsKeyInfo {
  method: "NONE" | "AES-128" | "OTHER";
  uri?: string;
  iv?: Uint8Array;
}

export interface HlsSegmentEntry {
  url: string;
  duration: number;
  startTime: number;
  sequence: number;
  key?: HlsKeyInfo;
  mapUrl?: string;
}

function parseHlsAttr(line: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|,)${name}=(?:\\"([^\\"]*)\\"|'([^']*)'|([^,]*))`, "i");
  const match = line.match(re);
  if (!match) return undefined;
  return match[1] ?? match[2] ?? match[3];
}

function parseHexIv(rawIv: string | undefined): Uint8Array | undefined {
  if (!rawIv) return undefined;
  const cleaned = rawIv.trim().replace(/^0x/i, "");
  if (!/^[0-9a-f]+$/i.test(cleaned) || cleaned.length > 32) return undefined;
  const padded = cleaned.padStart(32, "0");
  return Uint8Array.from(Buffer.from(padded, "hex"));
}

/**
 * Parses an HLS media playlist into timed segment entries with active key and
 * fMP4 initialization map metadata for PTS probing and Audio-VAD sampling.
 */
export function parseMediaPlaylistSegments(
  body: string,
  baseUrl: string,
): HlsSegmentEntry[] {
  if (!body) return [];

  let mediaSequence = 0;
  let currentKey: HlsKeyInfo | undefined;
  let currentMapUrl: string | undefined;
  let pendingDuration: number | null = null;
  let elapsed = 0;
  let index = 0;
  const segments: HlsSegmentEntry[] = [];

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const seq = parseInt(line.slice("#EXT-X-MEDIA-SEQUENCE:".length), 10);
      if (Number.isFinite(seq) && seq >= 0) {
        mediaSequence = seq;
      }
      continue;
    }

    if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = line.slice("#EXT-X-KEY:".length);
      const methodRaw = (parseHlsAttr(attrs, "METHOD") || "NONE").toUpperCase();
      if (methodRaw === "NONE") {
        currentKey = { method: "NONE" };
      } else if (methodRaw === "AES-128") {
        const uriRaw = parseHlsAttr(attrs, "URI");
        let resolvedKeyUrl: string | undefined;
        if (uriRaw) {
          try {
            resolvedKeyUrl = resolveUrlWithBaseParams(uriRaw, baseUrl);
          } catch {}
        }
        currentKey = {
          method: "AES-128",
          uri: resolvedKeyUrl,
          iv: parseHexIv(parseHlsAttr(attrs, "IV")),
        };
      } else {
        currentKey = { method: "OTHER" };
      }
      continue;
    }

    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = line.slice("#EXT-X-MAP:".length);
      const uriRaw = parseHlsAttr(attrs, "URI");
      if (uriRaw) {
        try {
          currentMapUrl = resolveUrlWithBaseParams(uriRaw, baseUrl);
        } catch {}
      }
      continue;
    }

    if (line.startsWith("#EXTINF:")) {
      const dur = parseFloat(line.slice("#EXTINF:".length).split(",")[0] ?? "0");
      pendingDuration = Number.isFinite(dur) && dur > 0 ? dur : 0;
      continue;
    }

    if (line.startsWith("#")) continue;

    let segUrl: string;
    try {
      segUrl = resolveUrlWithBaseParams(line, baseUrl);
    } catch {
      pendingDuration = null;
      continue;
    }

    const dur = pendingDuration ?? 0;
    segments.push({
      url: segUrl,
      duration: dur,
      startTime: elapsed,
      sequence: mediaSequence + index,
      key: currentKey && currentKey.method !== "NONE" ? currentKey : undefined,
      mapUrl: currentMapUrl,
    });
    elapsed += dur;
    index++;
    pendingDuration = null;
  }

  return segments;
}

/**
 * Derives a 16-byte AES-128-CBC initialization vector per RFC 8216 §5.2:
 * explicit `#EXT-X-KEY` IV if present, else big-endian 128-bit media sequence number.
 */
export function deriveHlsAesIv(
  sequence: number,
  explicitIv?: Uint8Array,
): Uint8Array {
  if (explicitIv && explicitIv.length === 16) {
    return explicitIv;
  }
  const iv = new Uint8Array(16);
  let seq = BigInt(Math.max(0, Math.trunc(sequence)));
  for (let i = 15; i >= 8 && seq > 0n; i--) {
    iv[i] = Number(seq & 0xffn);
    seq >>= 8n;
  }
  return iv;
}

/**
 * Decrypts AES-128-CBC HLS bytes. When `partial` is true (head byte-range probe),
 * truncates to full 16-byte blocks and disables PKCS#7 padding validation.
 */
export function decryptAes128Cbc(
  ciphertext: Uint8Array,
  key: Uint8Array,
  iv: Uint8Array,
  partial: boolean = false,
): Uint8Array | null {
  if (key.length !== 16 || iv.length !== 16 || ciphertext.length < 16) {
    return null;
  }

  const alignedLen = ciphertext.length - (ciphertext.length % 16);
  if (alignedLen < 16) return null;
  const input =
    alignedLen === ciphertext.length
      ? ciphertext
      : ciphertext.subarray(0, alignedLen);

  const runDecipher = (autoPadding: boolean): Uint8Array => {
    const decipher = createDecipheriv("aes-128-cbc", key, iv);
    decipher.setAutoPadding(autoPadding);
    const out = Buffer.concat([decipher.update(input), decipher.final()]);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  };

  if (partial) {
    try {
      return runDecipher(false);
    } catch {
      return null;
    }
  }

  try {
    return runDecipher(true);
  } catch {
    try {
      return runDecipher(false);
    } catch {
      return null;
    }
  }
}

/**
 * Extracts video frame rate metadata from an HLS master playlist, preferring the
 * highest-ranked eligible variant under MAX_RESOLUTION bounds.
 */
export function extractMasterVideoMeta(body: string): { frameRate?: number } {
  if (!body || !body.includes("#EXT-X-STREAM-INF")) return {};

  let bestEligible: { fps: number; score: number } | null = null;
  let bestFallback: { fps: number; score: number } | null = null;

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const fpsMatch = line.match(/FRAME-RATE=([0-9]+(?:\.[0-9]+)?)/i);
    if (!fpsMatch?.[1]) continue;
    const fps = parseFloat(fpsMatch[1]);
    if (!Number.isFinite(fps) || fps < 10 || fps > 120) continue;

    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const width = resMatch?.[1] ? parseInt(resMatch[1], 10) : 0;
    const height = resMatch?.[2] ? parseInt(resMatch[2], 10) : 0;
    const bw = bwMatch?.[1] ? parseInt(bwMatch[1], 10) : 0;
    const score = width > 0 ? width * 10_000_000 + bw : bw;

    if (!isOverMaxResolution(width, height)) {
      if (!bestEligible || score > bestEligible.score) {
        bestEligible = { fps, score };
      }
    }
    if (!bestFallback || score > bestFallback.score) {
      bestFallback = { fps, score };
    }
  }

  const winner = bestEligible ?? bestFallback;
  return winner ? { frameRate: winner.fps } : {};
}

/**
 * Selects the lowest-bandwidth HLS playlist containing the main audio track so
 * Audio-VAD minimizes VPS bandwidth (demuxed AUDIO rendition first, else lowest-bitrate muxed).
 */
export function selectAudioPlaylistCandidate(
  masterBody: string,
  masterUrl: string,
  opts?: {
    getVariantBody?: (url: string) => string | undefined;
    unplayableUrls?: Set<string>;
  },
): { url: string; body?: string; isAudioOnly: boolean } | null {
  if (!masterBody) return null;

  const getBody = opts?.getVariantBody;
  const unplayable = opts?.unplayableUrls;
  const flattened =
    getBody && masterBody.includes("#EXT-X-STREAM-INF")
      ? flattenMasterChain(masterBody, masterUrl, getBody)
      : null;
  const body = flattened || masterBody;

  const audioOptions: Array<{
    url: string;
    isDefault: boolean;
    autoSelect: boolean;
    describesVideo: boolean;
    order: number;
  }> = [];

  if (body.includes("#EXT-X-MEDIA:")) {
    let order = 0;
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("#EXT-X-MEDIA:") || !/TYPE=AUDIO/i.test(line)) {
        continue;
      }
      const attrs = line.slice("#EXT-X-MEDIA:".length);
      const uriRaw = parseHlsAttr(attrs, "URI");
      if (!uriRaw) continue;
      let resolved: string;
      try {
        resolved = resolveUrlWithBaseParams(uriRaw, masterUrl);
      } catch {
        continue;
      }
      if (unplayable?.has(resolved)) continue;
      const chars = parseHlsAttr(attrs, "CHARACTERISTICS") || "";
      audioOptions.push({
        url: resolved,
        isDefault: /\bDEFAULT=YES\b/i.test(attrs),
        autoSelect: /\bAUTOSELECT=YES\b/i.test(attrs),
        describesVideo: /describes-video/i.test(chars),
        order: order++,
      });
    }
  }

  if (audioOptions.length > 0) {
    audioOptions.sort((a, b) => {
      if (a.describesVideo !== b.describesVideo) {
        return a.describesVideo ? 1 : -1;
      }
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (a.autoSelect !== b.autoSelect) return a.autoSelect ? -1 : 1;
      return a.order - b.order;
    });
    const picked = audioOptions[0]!;
    return {
      url: picked.url,
      body: getBody?.(picked.url),
      isAudioOnly: true,
    };
  }

  if (body.includes("#EXTINF") && !body.includes("#EXT-X-STREAM-INF")) {
    return {
      url: masterUrl,
      body: masterBody,
      isAudioOnly: false,
    };
  }

  if (!body.includes("#EXT-X-STREAM-INF")) {
    return null;
  }

  const variants: Array<{
    url: string;
    bandwidth: number;
    hasBody: boolean;
    order: number;
  }> = [];
  let pendingBw = 0;
  let order = 0;

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
      pendingBw = bwMatch?.[1] ? parseInt(bwMatch[1], 10) : Number.MAX_SAFE_INTEGER;
      continue;
    }
    if (line.startsWith("#")) continue;

    let resolved: string;
    try {
      resolved = resolveUrlWithBaseParams(line, masterUrl);
    } catch {
      pendingBw = 0;
      continue;
    }

    if (!unplayable?.has(resolved)) {
      variants.push({
        url: resolved,
        bandwidth: pendingBw > 0 ? pendingBw : Number.MAX_SAFE_INTEGER,
        hasBody: Boolean(getBody?.(resolved)),
        order: order++,
      });
    }
    pendingBw = 0;
  }

  if (variants.length === 0) return null;

  variants.sort((a, b) => a.bandwidth - b.bandwidth || a.order - b.order);
  const lowest = variants[0]!;
  if (!lowest.hasBody && lowest.bandwidth < Number.MAX_SAFE_INTEGER) {
    const cachedNearLowest = variants.find(
      (v) => v.hasBody && v.bandwidth <= lowest.bandwidth * 1.5,
    );
    if (cachedNearLowest) {
      return {
        url: cachedNearLowest.url,
        body: getBody?.(cachedNearLowest.url),
        isAudioOnly: false,
      };
    }
  }

  return {
    url: lowest.url,
    body: getBody?.(lowest.url),
    isAudioOnly: false,
  };
}
