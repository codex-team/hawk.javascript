export interface FetchDetails {
  args: Parameters<typeof fetch>;
  url: string;
  baseUrl: string;
  method: string;
  durationMs: number;
  response?: Response;
  error?: unknown;
  duringTransportSend: boolean;
}

export type FetchListener = (details: FetchDetails) => void;

interface FetchPatch {
  listeners: Set<FetchListener>;
  restore: () => void;
}

let patch: FetchPatch | undefined;
const pendingSends = new Set<{ endpoint?: URL }>();

/**
 * Resolve HTTP collector addresses, falling back to the recursion guard for unknown transports.
 *
 * @param endpoint - configured collector or request URL
 */
function resolveEndpoint(endpoint?: string): URL | undefined {
  if (endpoint) {
    try {
      const url = new URL(endpoint, document.baseURI);

      if (url.protocol === 'https:' || url.protocol === 'http:') {
        return url;
      }
    } catch {
      // Invalid endpoint or no browser document.
    }
  }
}

/**
 * Check the collector origin and path independently of query parameters.
 *
 * @param requestUrl - observed fetch URL
 */
function isTransportRequest(requestUrl: string): boolean {
  if (!pendingSends.size) {
    return false;
  }

  const url = resolveEndpoint(requestUrl);

  for (const { endpoint } of pendingSends) {
    if (!endpoint || (url?.origin === endpoint.origin && url.pathname === endpoint.pathname)) {
      return true;
    }
  }

  return false;
}

/**
 * Tracks custom transport sends until their promises settle, including fetches after an await.
 *
 * @param send - transport's send call
 * @param collectorEndpoint - HTTP endpoint used by the custom transport
 */
export async function trackTransportSend<T>(send: () => Promise<T>, collectorEndpoint?: string): Promise<T> {
  const entry = { endpoint: resolveEndpoint(collectorEndpoint) };

  pendingSends.add(entry);
  try {
    return await send();
  } finally {
    pendingSends.delete(entry);
  }
}

/**
 * Reads request metadata without changing how fetch handles invalid inputs.
 *
 * @param args - original fetch arguments
 */
function readRequest(args: Parameters<typeof fetch>): Pick<FetchDetails, 'url' | 'method' | 'baseUrl'> | undefined {
  try {
    const [input, init] = args;
    const request = typeof input !== 'string' && 'url' in input ? input : undefined;
    const url = typeof input === 'string' ? input : request?.url ?? (input as URL).href;

    if (typeof url === 'string') {
      return { url,
        method: init?.method ?? request?.method ?? 'GET',
        baseUrl: document.baseURI };
    }
  } catch {
    // Let the original fetch handle inputs whose metadata could not be read.
  }
}

/**
 * Installs one fetch wrapper for all subscriptions.
 */
function installPatch(): FetchPatch {
  const originalFetch = window.fetch;
  const listeners = new Set<FetchListener>();

  const wrappedFetch: typeof fetch = function (this: Window | undefined, ...args) {
    if (listeners.size === 0) {
      return originalFetch.apply(this ?? window, args);
    }

    const startTime = performance.now();
    const subscribedAtStart = [ ...listeners ];
    const pending = originalFetch.apply(this ?? window, args);
    const request = readRequest(args);

    if (!request || typeof pending?.then !== 'function') {
      return pending;
    }

    const duringTransportSend = isTransportRequest(request.url);
    const notify = (result: Pick<FetchDetails, 'response' | 'error'>): void => {
      const details: FetchDetails = {
        ...request,
        ...result,
        args,
        durationMs: performance.now() - startTime,
        duringTransportSend,
      };

      for (const listener of subscribedAtStart) {
        if (listeners.has(listener)) {
          try {
            listener(details);
          } catch {
            // A telemetry failure must not change the result of the request.
          }
        }
      }
    };

    return pending.then((response) => {
      notify({ response });

      return response;
    }, (error: unknown) => {
      notify({ error });
      throw error;
    });
  };

  window.fetch = wrappedFetch;

  return {
    listeners,
    restore(): void {
      if (window.fetch === wrappedFetch) {
        window.fetch = originalFetch;
      }
    },
  };
}

/**
 * Observes fetch calls that start while subscribed. Removing the last listener restores fetch.
 *
 * @param listener - callback receiving fetch details when the request settles
 */
export function onFetch(listener: FetchListener): () => void {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
    return () => {};
  }

  const currentPatch = patch ??= installPatch();

  currentPatch.listeners.add(listener);

  return () => {
    if (currentPatch.listeners.delete(listener) && currentPatch.listeners.size === 0) {
      currentPatch.restore();
      patch = undefined;
    }
  };
}
