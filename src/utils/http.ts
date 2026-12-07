import type { Impit as ImpitClient } from "impit";
import { CONFIG } from "../config";
import { logger } from "../logger";
import { Semaphore } from "./semaphore";
import { TtlCache } from "./ttlCache";

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

const MAX_CURL_HEADER_BYTES = 128 * 1024;

export const impitRequiredHosts = new TtlCache<boolean>(30 * 60 * 1000, 500);
export const curlRequiredHosts = new TtlCache<boolean>(30 * 60 * 1000, 500);
const curlSemaphore = new Semaphore(24);

let impitClient: ImpitClient | null = null;
let impitUnavailable = false;

function getImpitClient(): ImpitClient | null {
  if (impitClient) return impitClient;
  if (impitUnavailable) return null;
  try {
    // Dynamic require so missing native binaries degrade gracefully to curlFetch
    const { Impit } = require("impit") as typeof import("impit");
    impitClient = new Impit({
      browser: "chrome",
      ignoreTlsErrors: true,
      followRedirects: true,
    });
    return impitClient;
  } catch (err) {
    impitUnavailable = true;
    logger.warn(
      `impit native client unavailable, falling back to curl: ${(err as Error).message}`,
      "HttpUtil",
    );
    return null;
  }
}

/**
 * Combines a per-request timeout with an optional parent AbortSignal so
 * coalesced scrapes never disable upstream fetch timeouts.
 */
export function withTimeoutSignal(
  timeoutMs: number,
  signal?: AbortSignal,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

/**
 * Reads from a ReadableStream reader until at least `minBytes` are buffered or
 * EOF is reached, so magic-byte / header sniffing handles fragmented chunks.
 */
export async function readPeekChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  minBytes: number,
): Promise<{
  chunks: Uint8Array[];
  headBuf: Uint8Array;
  totalBytes: number;
  done: boolean;
}> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let done = false;
  while (totalBytes < minBytes) {
    const res = await reader.read();
    if (res.done) {
      done = true;
      break;
    }
    if (res.value && res.value.byteLength > 0) {
      chunks.push(res.value);
      totalBytes += res.value.byteLength;
    }
  }
  const headBuf = new Uint8Array(totalBytes);
  let pos = 0;
  for (const c of chunks) {
    headBuf.set(c, pos);
    pos += c.byteLength;
  }
  return { chunks, headBuf, totalBytes, done };
}

/**
 * Wraps already-peeked chunks plus the remaining stream reader into a
 * pass-through ReadableStream without buffering the full response.
 */
export function createReaderPassthroughStream(
  initialChunks: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  alreadyDone: boolean = false,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of initialChunks) controller.enqueue(c);
      if (alreadyDone) controller.close();
    },
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          controller.close();
        } else if (value && value.byteLength > 0) {
          controller.enqueue(value);
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
    },
  });
}

function concatUint8(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function findHeaderEnd(buf: Uint8Array): number {
  for (let i = 0; i < buf.length - 3; i++) {
    if (
      buf[i] === 13 &&
      buf[i + 1] === 10 &&
      buf[i + 2] === 13 &&
      buf[i + 3] === 10
    ) {
      return i;
    }
  }
  return -1;
}

function parseHeaderBlock(headerText: string): {
  statusCode: number;
  headers: Headers;
  hasLocation: boolean;
} {
  const headerLines = headerText.split("\r\n");
  const statusLine = headerLines[0] || "HTTP/1.1 200 OK";
  const statusCode = parseInt(statusLine.split(" ")[1] || "200", 10);

  const resHeaders = new Headers();
  let hasLocation = false;
  for (let i = 1; i < headerLines.length; i++) {
    const line = headerLines[i];
    if (!line) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx > 0) {
      const k = line.slice(0, colonIdx).trim().toLowerCase();
      const v = line.slice(colonIdx + 1).trim();
      if (k === "location") hasLocation = true;
      // Skip hop-by-hop headers (curl already decodes chunked transfer-encoding)
      if (k !== "connection" && k !== "transfer-encoding") {
        resHeaders.set(k, v);
      }
    }
  }
  return { statusCode, headers: resHeaders, hasLocation };
}

/**
 * Returns true if the given hostname points to a loopback, link-local,
 * RFC1918 private LAN, or internal metadata address (SSRF guard).
 */
export function isPrivateOrReservedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }

  // IPv6 loopback / unspecified / ULA / link-local / IPv4-mapped
  if (host.includes(":")) {
    if (
      host === "::1" ||
      host === "::" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb")
    ) {
      return true;
    }
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped?.[1]) {
      return isPrivateOrReservedHost(mapped[1]);
    }
    return false;
  }

  // IPv4 literal check
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  return false;
}

/**
 * Validates that a user-supplied URL is a safe public http(s) URL.
 * Respects CONFIG.ALLOW_PRIVATE_PROXY for explicit self-hosted LAN deployments.
 */
export function validateProxyUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Invalid URL format" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `Unsupported URL protocol: ${parsed.protocol}` };
  }
  if (!CONFIG.ALLOW_PRIVATE_PROXY && isPrivateOrReservedHost(parsed.hostname)) {
    return { ok: false, error: "Access to private or loopback hosts is blocked" };
  }
  return { ok: true, url: parsed };
}

/**
 * Resolves the public origin of the incoming request, taking into account
 * reverse proxy headers (e.g. Nginx, Cloudflare, Traefik) and optional PUBLIC_URL override.
 */
export function getRequestOrigin(request: Request): string {
  if (process.env.PUBLIC_URL) {
    return process.env.PUBLIC_URL.replace(/\/+$/, "");
  }
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = request.headers.get("host")?.split(",")[0]?.trim();

  const targetHost = forwardedHost || host;
  if (targetHost) {
    const isPlainHttp =
      targetHost.includes("localhost") ||
      targetHost.includes("127.0.0.1") ||
      /^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/.test(targetHost);

    const proto = forwardedProto || (isPlainHttp ? "http" : "https");
    return `${proto}://${targetHost}`;
  }
  return new URL(request.url).origin;
}

/**
 * Case-insensitive lookup for headers stored in a Record<string, string>.
 */
export function getHeader(
  headers?: Record<string, string>,
  name?: string,
): string | undefined {
  if (!headers || !name) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

/**
 * Detects whether a URL is a proxy wrapper (e.g. megacloud / Cloudflare workers / animanga proxy
 * that encodes the actual stream/key target in ?url=... and optional forwarded headers in &headers=...).
 * If found, returns the inner target URL and parsed headers.
 */
export function unwrapProxyUrl(rawUrl: string): {
  targetUrl: string;
  headers?: Record<string, string>;
} | null {
  try {
    const parsed = new URL(rawUrl);
    const innerUrl = parsed.searchParams.get("url");
    if (innerUrl && (innerUrl.startsWith("http://") || innerUrl.startsWith("https://"))) {
      let headers: Record<string, string> | undefined;
      const headersParam = parsed.searchParams.get("headers");
      if (headersParam) {
        try {
          const parsedHeaders = JSON.parse(headersParam);
          if (parsedHeaders && typeof parsedHeaders === "object") {
            headers = parsedHeaders;
          }
        } catch (_) {}
      }
      return { targetUrl: innerUrl, headers };
    }
  } catch (_) {}
  return null;
}

/**
 * Enhanced fetch helper that automatically falls back to system curl if
 * standard fetch gets blocked by upstream anti-bot/TLS-fingerprint systems
 * (e.g. Iron Dome / JA3 checks returning 403 on Bun/Node TLS ClientHello).
 */
export async function smartFetch(
  url: string,
  options: {
    headers?: Record<string, string> | Headers;
    signal?: AbortSignal;
    range?: string | null;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.headers instanceof Headers) {
    options.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
  } else if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      headers[key.toLowerCase()] = value;
    }
  }

  // Ensure default browser user-agent is present so upstream CDNs don't reject Bun/curl
  if (!headers["user-agent"]) {
    headers["user-agent"] = DEFAULT_USER_AGENT;
  }

  const isM3u8 = url.toLowerCase().includes(".m3u8");
  if (isM3u8) {
    // For HLS playlists, force uncompressed response, strip Range headers,
    // and bypass intermediary CDN/Cloudflare caches to prevent frozen/stalled playback.
    headers["accept-encoding"] = "identity";
    headers["cache-control"] = "no-cache, no-store";
    headers["pragma"] = "no-cache";
    delete headers["range"];
  } else if (options.range) {
    headers["range"] = options.range;
  }

  let hostname = "";
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch (_) {}

  if (hostname && impitRequiredHosts.get(hostname)) {
    try {
      const impitRes = await impitFetch(url, headers, options.signal);
      if (impitRes.status !== 403 && impitRes.status !== 502) {
        return impitRes;
      }
      impitRes.body?.cancel().catch(() => {});
    } catch (e) {
      if (options.signal?.aborted) {
        throw e;
      }
    }
    const curlRes = await curlFetch(url, headers, options.signal);
    if (curlRes.ok || (curlRes.status >= 300 && curlRes.status < 400)) {
      impitRequiredHosts.delete(hostname);
      curlRequiredHosts.set(hostname, true);
    }
    return curlRes;
  }

  if (hostname && curlRequiredHosts.get(hostname)) {
    return curlFetch(url, headers, options.signal);
  }

  let shouldLearnHost = false;
  try {
    const res = await fetch(url, {
      headers,
      signal: options.signal,
    });
    // If upstream returns 2xx or 3xx, return immediately
    if (res.ok || (res.status >= 300 && res.status < 400)) {
      return res;
    }
    // If upstream returned something other than 403 / 502, don't fallback
    if (res.status !== 403 && res.status !== 502) {
      return res;
    }
    // Only pin host to TLS impersonation on 403 (JA3/WAF rejection), never on transient 502s.
    shouldLearnHost = res.status === 403;
    res.body?.cancel().catch(() => {});
  } catch (e) {
    if (options.signal?.aborted) {
      throw e;
    }
    const errMsg = e instanceof Error ? e.message : String(e);
    if (/tls|ssl|cert|handshake|econnreset|socket/i.test(errMsg)) {
      shouldLearnHost = true;
    }
  }

  if (options.signal?.aborted) {
    throw (
      options.signal.reason ||
      new DOMException("The operation was aborted", "AbortError")
    );
  }

  // Tier 2: in-process Chrome TLS + HTTP/2 connection pool via impit (no subprocess spawn)
  if (getImpitClient()) {
    try {
      const impitRes = await impitFetch(url, headers, options.signal);
      if (impitRes.ok || (impitRes.status >= 300 && impitRes.status < 400)) {
        if (shouldLearnHost && hostname) {
          impitRequiredHosts.set(hostname, true);
        }
        return impitRes;
      }
      if (impitRes.status !== 403 && impitRes.status !== 502) {
        return impitRes;
      }
      impitRes.body?.cancel().catch(() => {});
    } catch (e) {
      if (options.signal?.aborted) {
        throw e;
      }
    }
  }

  // Tier 3: OS curl fallback
  const curlRes = await curlFetch(url, headers, options.signal);
  if (
    shouldLearnHost &&
    hostname &&
    (curlRes.ok || (curlRes.status >= 300 && curlRes.status < 400))
  ) {
    curlRequiredHosts.set(hostname, true);
  }
  return curlRes;
}

/**
 * In-process Chrome TLS/HTTP2 impersonation fetch with connection pooling and
 * streaming Response body. Falls back cleanly if `impit` cannot initialize.
 */
export async function impitFetch(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<Response> {
  if (signal?.aborted) {
    throw (
      signal.reason ||
      new DOMException("The operation was aborted", "AbortError")
    );
  }

  const client = getImpitClient();
  if (!client) {
    throw new Error("impit client unavailable");
  }

  const reqAbort = new AbortController();
  const onAbort = () => {
    reqAbort.abort(
      signal?.reason ||
        new DOMException("The operation was aborted", "AbortError"),
    );
  };
  const detachSignal = () => {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
  };

  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  let rawRes: Awaited<ReturnType<ImpitClient["fetch"]>>;
  try {
    rawRes = await client.fetch(url, {
      headers,
      signal: reqAbort.signal,
    });
  } catch (err) {
    detachSignal();
    if (signal?.aborted) {
      throw (
        signal.reason ||
        new DOMException("The operation was aborted", "AbortError")
      );
    }
    throw err;
  }

  const resHeaders = new Headers(rawRes.headers);
  // impit auto-decompresses compressed bodies without stripping Content-Encoding,
  // so remove stale encoding/length headers to prevent downstream double-decoding.
  const ce = (resHeaders.get("content-encoding") || "").toLowerCase();
  if (ce && ce !== "identity") {
    resHeaders.delete("content-encoding");
    resHeaders.delete("content-length");
  }

  const isNullBodyStatus =
    rawRes.status === 204 || rawRes.status === 205 || rawRes.status === 304;
  if (isNullBodyStatus || !rawRes.body) {
    detachSignal();
    try {
      rawRes.abort();
    } catch (_) {}
    return new Response(null, {
      status: rawRes.status,
      statusText: rawRes.statusText,
      headers: resHeaders,
    });
  }

  const reader = rawRes.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          detachSignal();
          controller.close();
        } else if (value && value.byteLength > 0) {
          controller.enqueue(value);
        }
      } catch (err) {
        detachSignal();
        if (signal?.aborted) {
          controller.error(
            signal.reason ||
              new DOMException("The operation was aborted", "AbortError"),
          );
        } else {
          controller.error(err);
        }
      }
    },
    cancel() {
      detachSignal();
      reader.cancel().catch(() => {});
      try {
        rawRes.abort();
      } catch (_) {}
    },
  });

  return new Response(stream, {
    status: rawRes.status,
    statusText: rawRes.statusText,
    headers: resHeaders,
  });
}

/**
 * Fetch via spawned curl — the OS-native TLS stack passes JA3 / Iron Dome
 * fingerprint checks that Bun's fetch fails on some anti-bot CDNs. Also the
 * escape hatch when a proxy answers a soft block with HTTP 200 + garbage
 * instead of a real error status (smartFetch's status-based fallback never
 * triggers there).
 */
export async function curlFetch(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<Response> {
  if (signal?.aborted) {
    throw (
      signal.reason ||
      new DOMException("The operation was aborted", "AbortError")
    );
  }

  await curlSemaphore.acquire(signal);

  const args = [
    "curl",
    "-s",
    "-i",
    "-k",
    "-L",
    "--connect-timeout",
    "15",
    "--speed-limit",
    "1024",
    "--speed-time",
    "30",
  ];
  for (const [k, v] of Object.entries(headers)) {
    args.push("-H", `${k}: ${v}`);
  }
  args.push("--", url);

  let cleanedUp = false;
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  const onAbort = () => {
    try {
      proc?.kill();
    } catch (_) {}
  };
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    curlSemaphore.release();
  };

  try {
    proc = Bun.spawn(args, { stdout: "pipe", stderr: "ignore" });
  } catch (err) {
    cleanup();
    throw err;
  }

  proc.exited.finally(cleanup).catch(() => {});

  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();

  try {
    let pending: Uint8Array = new Uint8Array(0);
    let parsed: { statusCode: number; headers: Headers; hasLocation: boolean } | null = null;
    let eof = false;

    // Incrementally read only until the final HTTP header block is complete,
    // skipping intermediate 1xx / 3xx redirect header blocks produced by -L.
    while (true) {
      const splitIdx = findHeaderEnd(pending);
      if (splitIdx !== -1) {
        const headerText = decoder.decode(pending.subarray(0, splitIdx));
        const candidate = parseHeaderBlock(headerText);
        pending = pending.subarray(splitIdx + 4);
        parsed = candidate;

        const isIntermediate =
          (candidate.statusCode >= 100 && candidate.statusCode < 200) ||
          (candidate.statusCode >= 300 &&
            candidate.statusCode < 400 &&
            candidate.hasLocation);
        if (!isIntermediate) {
          break;
        }
        continue;
      }

      if (pending.byteLength > MAX_CURL_HEADER_BYTES) {
        onAbort();
        cleanup();
        return new Response("Upstream response headers too large", { status: 502 });
      }

      const { value, done } = await reader.read();
      if (done) {
        eof = true;
        break;
      }
      if (value && value.byteLength > 0) {
        pending = concatUint8(pending, value);
      }
    }

    if (!parsed) {
      reader.cancel().catch(() => {});
      onAbort();
      cleanup();
      return new Response("Upstream error via curl fallback", { status: 502 });
    }

    const initialChunk = pending;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (initialChunk.byteLength > 0) {
          controller.enqueue(initialChunk);
        }
        if (eof) {
          controller.close();
          cleanup();
        }
      },
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            controller.close();
            cleanup();
            return;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
          }
        } catch (err) {
          cleanup();
          controller.error(err);
        }
      },
      cancel() {
        reader.cancel().catch(() => {});
        onAbort();
        cleanup();
      },
    });

    return new Response(stream, {
      status: parsed.statusCode,
      headers: parsed.headers,
    });
  } catch (err) {
    reader.cancel().catch(() => {});
    onAbort();
    cleanup();
    if (signal?.aborted) {
      throw (
        signal.reason ||
        new DOMException("The operation was aborted", "AbortError")
      );
    }
    logger.error("Curl fallback failed", "HttpUtil", err);
    return new Response("Upstream fetch failed", { status: 502 });
  }
}

export interface Fetch403FallbackOptions {
  headers?: HeadersInit;
  range?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  tryOriginStrip?: boolean;
  onStripReferer?: (host: string) => void;
  onStripOrigin?: (host: string) => void;
}

/**
 * Fetches `targetUrl` via `smartFetch` and retries HTTP 403 responses after
 * stripping `referer` (and optionally `origin`) to bypass hotlink checks.
 */
export async function fetchWith403Fallback(
  targetUrl: string,
  options: Fetch403FallbackOptions = {},
): Promise<Response> {
  const {
    headers,
    range,
    timeoutMs,
    signal,
    tryOriginStrip = true,
    onStripReferer,
    onStripOrigin,
  } = options;

  const makeSignal = () =>
    timeoutMs !== undefined && timeoutMs > 0
      ? withTimeoutSignal(timeoutMs, signal)
      : signal;

  const baseHeaders = new Headers(headers);
  let res = await smartFetch(targetUrl, {
    headers: baseHeaders,
    range,
    signal: makeSignal(),
  });

  if (res.status === 403 && baseHeaders.has("referer")) {
    const noRef = new Headers(baseHeaders);
    noRef.delete("referer");
    const retryRes = await smartFetch(targetUrl, {
      headers: noRef,
      range,
      signal: makeSignal(),
    });
    if (retryRes.ok) {
      res.body?.cancel().catch(() => {});
      try {
        onStripReferer?.(new URL(targetUrl).hostname.toLowerCase());
      } catch {}
      return retryRes;
    }
    retryRes.body?.cancel().catch(() => {});
  }

  if (res.status === 403 && tryOriginStrip && baseHeaders.has("origin")) {
    const noOrigin = new Headers(baseHeaders);
    noOrigin.delete("origin");
    noOrigin.delete("referer");
    const retryRes = await smartFetch(targetUrl, {
      headers: noOrigin,
      range,
      signal: makeSignal(),
    });
    if (retryRes.ok) {
      res.body?.cancel().catch(() => {});
      try {
        const host = new URL(targetUrl).hostname.toLowerCase();
        onStripOrigin?.(host);
        if (baseHeaders.has("referer")) {
          onStripReferer?.(host);
        }
      } catch {}
      return retryRes;
    }
    retryRes.body?.cancel().catch(() => {});
  }

  return res;
}

/**
 * Races `work` against `timeoutMs` (when > 0) and `signal` without aborting
 * `work`, returning `fallback` on timeout or abort. Uses an unref'd timer so
 * short waits do not pin the event loop.
 */
export async function raceWithTimeout<T, F = undefined>(
  work: Promise<T>,
  timeoutMs: number | undefined,
  fallback: F,
  signal?: AbortSignal,
): Promise<T | F> {
  if (signal?.aborted) return fallback;
  const hasTimeout = timeoutMs !== undefined && timeoutMs > 0;
  if (!hasTimeout && !signal) {
    return work;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<F>((resolve) => {
        if (hasTimeout) {
          timer = setTimeout(() => resolve(fallback), timeoutMs);
          (timer as { unref?: () => void }).unref?.();
        }
        if (signal) {
          onAbort = () => resolve(fallback);
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Formats an HTTP header map into a CRLF-delimited `-headers` block for ffmpeg
 * while stripping embedded newlines to prevent header injection.
 */
export function formatFfmpegHeaderBlock(headers: Record<string, string>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const key = k.replace(/[\r\n:]+/g, "").trim();
    const val = v.replace(/[\r\n]+/g, " ").trim();
    if (key && val) {
      lines.push(`${key}: ${val}`);
    }
  }
  return lines.length > 0 ? `${lines.join("\r\n")}\r\n` : "";
}
