import type { EnvironmentId } from "@t3tools/contracts";
import { fetch as expoFetch } from "expo/fetch";
import { useEffect, useState, useSyncExternalStore } from "react";

import {
  getEnvironmentGatewayHeadersVersion,
  sameOriginHeadersForEnvironmentUrl,
  subscribeEnvironmentGatewayHeaders,
} from "./environmentGatewayHeaders";

const CACHE_DIR_NAME = "t3-gateway-assets";
const MAX_CACHED_ASSETS = 96;

interface CachedAssetEntry {
  readonly uri: string;
  readonly key: string;
}

const completedCache = new Map<string, CachedAssetEntry>();
const inFlightDownloads = new Map<string, Promise<string>>();

function safeHash(input: string): string {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function fileExtensionFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const dot = pathname.lastIndexOf(".");
    if (dot >= 0) {
      const ext = pathname.slice(dot).toLowerCase();
      if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return "";
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error("Aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Downloads via `expo/fetch` (`redirect: "manual"`) to a local file so native loaders never hold secrets, isolating shared in-flight downloads from per-caller aborts. */
export async function downloadGatewayAssetToLocalUri(input: {
  readonly environmentId: EnvironmentId;
  readonly url: string;
  readonly cacheKey?: string;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const headers = sameOriginHeadersForEnvironmentUrl(input.environmentId, input.url);
  if (headers === undefined || !/^https?:\/\//i.test(input.url)) {
    return input.url;
  }
  const version = getEnvironmentGatewayHeadersVersion();
  const entryKey = `${input.environmentId}:${version}:${input.cacheKey ?? input.url}`;
  const cached = completedCache.get(entryKey);
  if (cached !== undefined) {
    completedCache.delete(entryKey);
    completedCache.set(entryKey, cached);
    return cached.uri;
  }

  let downloadPromise = inFlightDownloads.get(entryKey);
  if (downloadPromise === undefined) {
    downloadPromise = (async () => {
      const response = await expoFetch(input.url, {
        headers: { ...headers },
        redirect: "manual",
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`Refused redirect (${response.status}) while loading gateway asset.`);
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} while loading gateway asset.`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const { Directory, File, Paths } = await import("expo-file-system");
      const directory = new Directory(Paths.cache, CACHE_DIR_NAME);
      if (!directory.exists) {
        directory.create();
      }
      const ext = fileExtensionFromUrl(input.url);
      const fileName = `gw-${safeHash(entryKey)}${ext}`;
      const file = new File(directory, fileName);
      await file.write(bytes);

      completedCache.set(entryKey, { uri: file.uri, key: entryKey });
      if (completedCache.size > MAX_CACHED_ASSETS) {
        const oldestKey = completedCache.keys().next().value;
        if (oldestKey !== undefined) {
          const evicted = completedCache.get(oldestKey);
          completedCache.delete(oldestKey);
          if (evicted !== undefined) {
            try {
              new File(evicted.uri).delete();
            } catch {
              // Ignore cache eviction errors.
            }
          }
        }
      }
      return file.uri;
    })().finally(() => {
      inFlightDownloads.delete(entryKey);
    });

    inFlightDownloads.set(entryKey, downloadPromise);
  }

  return awaitWithSignal(downloadPromise, input.signal);
}

/**
 * Resolves a remote URL to a local `file://` URI whenever Cloudflare Access gateway headers are
 * active for `environmentId`, returning the original URI synchronously when no gateway headers apply.
 */
export function useGatewaySafeUri(
  environmentId: EnvironmentId | null | undefined,
  uri: string | null,
  cacheKey?: string,
): { readonly uri: string | null; readonly loading: boolean; readonly error: string | null } {
  const gatewayVersion = useSyncExternalStore(
    subscribeEnvironmentGatewayHeaders,
    getEnvironmentGatewayHeadersVersion,
    getEnvironmentGatewayHeadersVersion,
  );
  const needsGatewayFetch =
    environmentId != null &&
    uri !== null &&
    /^https?:\/\//i.test(uri) &&
    sameOriginHeadersForEnvironmentUrl(environmentId, uri) !== undefined;
  const requestKey =
    needsGatewayFetch && uri !== null
      ? `${environmentId}:${gatewayVersion}:${cacheKey ?? uri}`
      : null;

  const [state, setState] = useState<{
    readonly key: string;
    readonly localUri: string | null;
    readonly error: string | null;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- downloads gateway-authenticated media with redirect:"manual" so native loaders never receive service-token headers
  useEffect(() => {
    if (!needsGatewayFetch || requestKey === null || environmentId == null || uri === null) {
      return;
    }
    const controller = new AbortController();
    void downloadGatewayAssetToLocalUri({
      environmentId,
      url: uri,
      ...(cacheKey === undefined ? {} : { cacheKey }),
      signal: controller.signal,
    }).then(
      (localUri) => {
        if (!controller.signal.aborted) {
          setState({ key: requestKey, localUri, error: null });
        }
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            key: requestKey,
            localUri: null,
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }
      },
    );
    return () => controller.abort();
  }, [needsGatewayFetch, requestKey, environmentId, uri, cacheKey]);

  if (!needsGatewayFetch) {
    return { uri, loading: false, error: null };
  }
  const active = state?.key === requestKey ? state : null;
  return {
    uri: active?.localUri ?? null,
    loading: active === null,
    error: active?.error ?? null,
  };
}
