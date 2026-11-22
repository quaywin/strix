import { CONFIG } from "../config";
import { logger } from "../logger";

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

const MAX_CURL_HEADER_BYTES = 128 * 1024;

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

  try {
    const res = await fetch(url, {
      headers,
      signal: options.signal,
    });
    // If upstream returns 2xx or 3xx, return immediately
    if (res.ok || (res.status >= 300 && res.status < 400)) {
      return res;
    }
    // If upstream returned something other than 403 / 502, don't fallback to curl
    if (res.status !== 403 && res.status !== 502) {
      return res;
    }
  } catch (e) {
    if (options.signal?.aborted) {
      throw e;
    }
  }

  if (options.signal?.aborted) {
    throw (
      options.signal.reason ||
      new DOMException("The operation was aborted", "AbortError")
    );
  }

  return curlFetch(url, headers, options.signal);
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

  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "ignore" });
  let cleanedUp = false;
  const onAbort = () => {
    try {
      proc.kill();
    } catch (_) {}
  };
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
  };

  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const reader = proc.stdout.getReader();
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
