import { CONFIG } from "../config";
import { getHeader } from "../utils/http";
import { TtlCache } from "../utils/ttlCache";

interface CookieEntry {
  streamUrl: string;
  cookie: string;
}

/**
 * Stores upstream session cookies indexed by source page URL, scoping
 * lookups to matching stream hosts or base domains so cookies never leak.
 */
export class CookieStoreService {
  private cookieBySource = new TtlCache<CookieEntry | null>(CONFIG.CACHE_TTL_MS);

  /** Records the Cookie header (or an explicit null sentinel) for `sourceUrl`. */
  record(
    sourceUrl: string,
    streamUrl: string,
    headers?: Record<string, string>,
  ): void {
    const cookie = getHeader(headers, "cookie");
    this.cookieBySource.set(
      sourceUrl,
      cookie && streamUrl ? { streamUrl, cookie } : null,
    );
  }

  /** Deletes any indexed cookie for `sourceUrl`. */
  delete(sourceUrl: string): void {
    this.cookieBySource.delete(sourceUrl);
  }

  /**
   * Returns the cached Cookie header for `sourceUrl` when `targetUrl` shares
   * the same host or registrable base domain as the extracted stream URL.
   */
  get(
    sourceUrl: string,
    targetUrl: string,
    fallbackLookup?: () => { url?: string; headers?: Record<string, string> } | undefined,
  ): string | undefined {
    const indexed = this.cookieBySource.get(sourceUrl);
    if (indexed === null) return undefined;

    let streamUrl: string | undefined;
    let cookie: string | undefined;
    if (indexed) {
      streamUrl = indexed.streamUrl;
      cookie = indexed.cookie;
    } else if (fallbackLookup) {
      const cached = fallbackLookup();
      streamUrl = cached?.url;
      cookie = cached?.headers?.cookie;
    }
    if (!cookie || !streamUrl) return undefined;

    try {
      const streamHost = new URL(streamUrl).hostname.toLowerCase();
      const targetHost = new URL(targetUrl).hostname.toLowerCase();
      if (targetHost === streamHost) return cookie;
      const streamParts = streamHost.split(".");
      const secondToLast = streamParts[streamParts.length - 2];
      const isMultiPartTld =
        streamParts.length >= 3 &&
        Boolean(
          secondToLast &&
            ["co", "com", "net", "org", "gov", "edu"].includes(secondToLast),
        );
      const baseDomain = isMultiPartTld
        ? streamParts.slice(-3).join(".")
        : streamParts.slice(-2).join(".");
      if (targetHost === baseDomain || targetHost.endsWith(`.${baseDomain}`)) {
        return cookie;
      }
    } catch {}
    return undefined;
  }
}

export const cookieStore = new CookieStoreService();
