export interface InFlightEntry<T> {
  promise: Promise<T>;
  controller: AbortController;
  subscribers: number;
  graceTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Runs a scrape under Thundering-Herd protection: concurrent callers asking
 * for the same `key` share one in-flight promise instead of launching
 * parallel browser scrapes.
 *
 * Abort semantics: each caller may pass its own `signal`. When a caller
 * disconnects, its subscription is released; if no subscribers remain, the
 * underlying scrape's controller is aborted (immediately, or after `abortGraceMs`
 * if specified so fast retries can coalesce) and the map entry is dropped.
 */
export async function runCoalesced<T>(
  map: Map<string, InFlightEntry<T>>,
  key: string,
  factory: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
  onCoalesce?: () => void,
  options?: { abortGraceMs?: number },
): Promise<T> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted", "AbortError");
  }

  let inFlight = map.get(key);
  if (inFlight) {
    onCoalesce?.();
    if (inFlight.graceTimer !== undefined) {
      clearTimeout(inFlight.graceTimer);
      inFlight.graceTimer = undefined;
    }
    inFlight.subscribers++;
  } else {
    const controller = new AbortController();
    const promise = factory(controller.signal).finally(() => {
      const current = map.get(key);
      if (current && current.promise === promise) {
        if (current.graceTimer !== undefined) {
          clearTimeout(current.graceTimer);
          current.graceTimer = undefined;
        }
        map.delete(key);
      }
    });
    // Prevent unhandled rejections if all callers disconnect during abortGraceMs.
    promise.catch(() => {});
    inFlight = { promise, controller, subscribers: 1 };
    map.set(key, inFlight);
  }

  let onAbort: (() => void) | undefined;
  let abortPromise: Promise<never> | undefined;

  if (signal) {
    abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        if (inFlight) {
          inFlight.subscribers--;
          if (inFlight.subscribers <= 0) {
            const graceMs = options?.abortGraceMs ?? 0;
            if (graceMs > 0) {
              if (inFlight.graceTimer !== undefined) {
                clearTimeout(inFlight.graceTimer);
              }
              const entry = inFlight;
              entry.graceTimer = setTimeout(() => {
                entry.graceTimer = undefined;
                if (entry.subscribers <= 0) {
                  entry.controller.abort();
                  if (map.get(key) === entry) {
                    map.delete(key);
                  }
                }
              }, graceMs);
              (entry.graceTimer as { unref?: () => void }).unref?.();
            } else {
              inFlight.controller.abort();
              if (map.get(key) === inFlight) {
                map.delete(key);
              }
            }
          }
        }
        reject(new DOMException("The operation was aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  try {
    return await (abortPromise
      ? Promise.race([inFlight.promise, abortPromise])
      : inFlight.promise);
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
