import {
  type ProviderInstanceId,
  type ProjectId,
  type RemoteWorkspaceCapabilities,
  type RunAttemptId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { isObject } from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  compileWebCodexIdentity,
  getIdentityProbeCommand,
  IDENTITY_PROBE_ID,
  makeWebCodexIdentityPlaceholders,
  refreshWebCodexIdentity,
  webCodexIdentityFromProjectRoot,
  type IdentityKind,
  type WebCodexIdentityCache,
} from "./WebCodexIdentityDictionary.ts";
import { parseWebCodexJson } from "./WebCodexReadRevision.ts";
import { RemoteWorkspace, type RemoteWorkspaceError } from "./RemoteWorkspace.ts";
import {
  collectPayloadRedactionHints,
  redactMcpResponsePayload,
  redactWebCodexText,
  type WebCodexRedactionContext,
} from "./WebCodexRedaction.ts";

import {
  extractProjectLeafFromTarget,
  extractRunnerIdFromTarget,
  injectToolArguments,
  rewriteResourceUri,
  toolAcceptsEnvironment,
  validateAndRewriteToolArguments,
} from "./WebCodexArgInjection.ts";
import {
  classifyToolAccess,
  toolBlockedByTrustedSubpaths,
  toolCapabilityError,
  validateToolCall,
} from "./WebCodexToolGating.ts";
import {
  collectMissingPromotedToolsFromPayload,
  extractManifestObjectFromToolResult,
  shapeToolCatalog,
  shapeWebCodexManifest,
  isWebCodexToolExposed,
  GATEWAY_FALLBACK_TOOLS,
  normalizePromotedToolFromManifest,
  PROMOTED_CODING_TOOL_SET,
  type CachedToolMeta,
  type PromotedCodingToolName,
} from "./WebCodexToolCatalog.ts";
import {
  acknowledgeTerminalJob,
  CODE_CONTENT_TOOL_NAMES,
  ensureTextContentForStructuredResult,
  extractPendingRunProcessJobId,
  extractTerminalObservedJobItem,
  mergeObservedTerminalJobIntoRunProcessPayload,
  pruneRepeatedJobAttentionInPayload,
  shapeWebCodexRuntimeStatus,
  shapeWebCodexToolResult,
  type SessionJobTracker,
} from "./WebCodexResponseShaping.ts";

const isRecord: (value: unknown) => value is Record<string, unknown> = isObject;

const MAX_PROXY_RESPONSE_BYTES = 8 * 1024 * 1024;
const PROXY_TIMEOUT = "140 seconds";
const IDENTITY_PROBE_WAIT = "2 seconds";
const IDENTITY_RESPONSE_WAIT = "10 seconds";
const IDENTITY_REQUIRED_TOOL_NAMES = new Set(["run_shell", "run_process"]);
const IDENTITY_PENDING_ERROR_TEXT =
  "Runner identity check is still running; retry this command in a few seconds.";

const isIdentityRequiredTool = (toolName: string | undefined): boolean =>
  toolName !== undefined && IDENTITY_REQUIRED_TOOL_NAMES.has(toolName);

const expectsJsonRpcResponse = (msg: unknown): boolean =>
  isRecord(msg) && typeof msg.method === "string" && msg.id !== undefined;

interface PreparedRpcMessageEntry {
  readonly message: unknown;
  readonly toolName?: string;
  readonly originalMessage?: unknown;
  readonly preparedPlatform?: "unix" | "windows" | undefined;
}

const partitionUnprobedIdentityRequiredMessages = (
  entries: ReadonlyArray<PreparedRpcMessageEntry>,
  probed: boolean,
): {
  readonly remaining: Array<PreparedRpcMessageEntry>;
  readonly blocked: Array<Record<string, Schema.Json>>;
} => {
  if (probed) return { remaining: [...entries], blocked: [] };
  const remaining: Array<PreparedRpcMessageEntry> = [];
  const blocked: Array<Record<string, Schema.Json>> = [];
  for (const entry of entries) {
    if (isIdentityRequiredTool(entry.toolName)) {
      if (expectsJsonRpcResponse(entry.message)) {
        blocked.push(
          identityPendingToolErrorPayload(isRecord(entry.message) ? entry.message.id : null),
        );
      }
    } else {
      remaining.push(entry);
    }
  }
  return { remaining, blocked };
};

const identityPendingToolErrorPayload = (id: unknown): Record<string, Schema.Json> => ({
  jsonrpc: "2.0",
  id: typeof id === "string" || typeof id === "number" || id === null ? (id as Schema.Json) : null,
  result: {
    isError: true,
    content: [{ type: "text", text: IDENTITY_PENDING_ERROR_TEXT }],
  },
});
const PROJECT_ROOT_RETRY_MS = 30_000;
const DEFAULT_STATE_IDLE_TTL_MS = 60 * 60_000;
const DEFAULT_MAX_TRACKED_SESSIONS = 512;
const DEFAULT_MAX_TRACKED_SCOPES = 256;
const DEFAULT_MAX_HINTS_PER_SCOPE = 4096;
const DEFAULT_MAX_PLACEHOLDERS_PER_SCOPE = 4096;

const addBoundedSetEntry = (set: Set<string>, value: string, maxEntries: number): void => {
  if (set.has(value)) {
    set.delete(value);
    set.add(value);
    return;
  }
  while (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  set.add(value);
};
const MANIFEST_FETCH_TIMEOUT = "4 seconds";
const TRANSIENT_MANIFEST_NEGATIVE_TTL_MS = 30_000;
const RUN_PROCESS_AUTO_WAIT_SECS = 20;
const RUN_PROCESS_AUTO_WAIT_TIMEOUT = "30 seconds";

const jsonRpcErrorObject = (
  id: unknown,
  code: number,
  message: string,
): Record<string, Schema.Json> => ({
  jsonrpc: "2.0",
  id: typeof id === "string" || typeof id === "number" || id === null ? (id as Schema.Json) : null,
  error: { code, message },
});

const jsonRpcErrorResponse = (id: unknown, code: number, message: string, status = 200) =>
  HttpServerResponse.jsonUnsafe(jsonRpcErrorObject(id, code, message), {
    status,
    headers: { "cache-control": "no-store" },
  });

const parseJsonRpcPayloadsFromText = (rawText: string, contentType: string): Array<unknown> => {
  const payloads: Array<unknown> = [];
  if (contentType.includes("text/event-stream")) {
    const blocks = rawText.split(/\r?\n\r?\n/);
    for (const block of blocks) {
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        dataLines.push(line.slice(5).trimStart());
      }
      const rawData = dataLines.join("\n").trim();
      if (rawData.length === 0 || rawData === "[DONE]") continue;
      try {
        const parsed = parseWebCodexJson(rawData);
        if (Array.isArray(parsed)) {
          payloads.push(...parsed);
        } else {
          payloads.push(parsed);
        }
      } catch {
        // Ignore malformed SSE event payload.
      }
    }
    return payloads;
  }
  try {
    const parsed = parseWebCodexJson(rawText);
    if (Array.isArray(parsed)) {
      payloads.push(...parsed);
    } else {
      payloads.push(parsed);
    }
  } catch {
    // Ignore non-JSON body.
  }
  return payloads;
};

const jsonRpcIdKey = (id: unknown): string | undefined => {
  if (typeof id === "string") return `s:${id}`;
  if (typeof id === "number") return `n:${id}`;
  return undefined;
};

const extractServerVersionFromPayload = (payload: unknown): string | undefined => {
  if (!isRecord(payload) || !isRecord(payload.result)) return undefined;
  const serverInfo = isRecord(payload.result.serverInfo) ? payload.result.serverInfo : undefined;
  const version = typeof serverInfo?.version === "string" ? serverInfo.version.trim() : "";
  return version.length > 0 ? version : undefined;
};

const extractToolMetaFromListPayload = (
  payload: unknown,
  origin: string,
  cache: Map<string, CachedToolMeta>,
  capabilities?: RemoteWorkspaceCapabilities,
  options?: {
    readonly nativeToolsByOrigin?: Map<string, Set<string>>;
    readonly trustedSubpaths?: ReadonlyArray<string>;
    readonly promotedTools?: ReadonlyArray<Record<string, unknown>>;
  },
): unknown => {
  const catalog = shapeToolCatalog(payload, capabilities, options);
  if (catalog === undefined) return payload;
  options?.nativeToolsByOrigin?.set(origin, catalog.nativeNames);
  for (const [name, meta] of catalog.meta) cache.set(`${origin}::${name}`, meta);
  return catalog.payload;
};

interface SessionJobState {
  current: SessionJobTracker;
}

const pruneJobAttention = (
  payload: unknown,
  toolName: string | undefined,
  state: SessionJobState | undefined,
  requestedStopJobId?: string,
): unknown => {
  if (state === undefined) return payload;
  const result = pruneRepeatedJobAttentionInPayload(
    payload,
    toolName,
    state.current,
    requestedStopJobId,
  );
  state.current = result.tracker;
  return result.payload;
};

interface ScopeRedactionMemory {
  readonly projectRoots: Set<string>;
  readonly hostnames: Set<string>;
  readonly usernames: Set<string>;
  identity: WebCodexIdentityCache;
  readonly placeholders: ReturnType<typeof makeWebCodexIdentityPlaceholders>;
  readonly token: string;
  projectRoot?: string;
  projectLookup?: Deferred.Deferred<void>;
  projectLookupRetryAt: number;
  projectLookupGeneration: number;
}

const makeBoundedIdleMap = <V>(options: {
  readonly maxSize: number;
  readonly idleTtlMs: number;
  readonly isActive: (key: string, value: V) => boolean;
  readonly onEvict?: (key: string, value: V) => void;
}) => {
  const entries = new Map<string, { value: V; lastAccessedAt: number }>();

  const evict = (now: number): void => {
    for (const [key, entry] of entries) {
      if (now - entry.lastAccessedAt <= options.idleTtlMs) break;
      if (options.isActive(key, entry.value)) continue;
      entries.delete(key);
      options.onEvict?.(key, entry.value);
    }
    while (entries.size > options.maxSize) {
      let evicted = false;
      for (const [key, entry] of entries) {
        if (options.isActive(key, entry.value)) continue;
        entries.delete(key);
        options.onEvict?.(key, entry.value);
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  };

  return {
    get: (key: string, now: number): V | undefined => {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (now - entry.lastAccessedAt > options.idleTtlMs && !options.isActive(key, entry.value)) {
        entries.delete(key);
        options.onEvict?.(key, entry.value);
        return undefined;
      }
      entry.lastAccessedAt = now;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set: (key: string, value: V, now: number): void => {
      entries.delete(key);
      entries.set(key, { value, lastAccessedAt: now });
      evict(now);
    },
    touch: (key: string, now: number): void => {
      const entry = entries.get(key);
      if (entry === undefined) return;
      entry.lastAccessedAt = now;
      entries.delete(key);
      entries.set(key, entry);
    },
    delete: (key: string): void => {
      entries.delete(key);
    },
    deleteByPrefix: (prefix: string): void => {
      for (const existingKey of entries.keys()) {
        if (existingKey.startsWith(prefix)) {
          entries.delete(existingKey);
        }
      }
    },
    evict,
  };
};

const rewriteSingleSseEventPayload = (
  rawSse: string,
  replacementPayload: unknown,
  context: WebCodexRedactionContext,
): string => {
  const replacementJson = JSON.stringify(replacementPayload);
  const blocks = rawSse.split(/\r?\n\r?\n/);
  let replaced = false;
  const rewrittenBlocks = blocks.map((block) => {
    if (block.length === 0) return block;
    const lines = block.split(/\r?\n/);
    if (!replaced) {
      const dataLines: string[] = [];
      const nonDataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice("data:".length).replace(/^ /, ""));
        } else {
          nonDataLines.push(redactWebCodexText(line, context));
        }
      }
      if (dataLines.length > 0) {
        const joinedData = dataLines.join("\n").trim();
        let isJsonPayload = false;
        if (joinedData.length > 0) {
          try {
            JSON.parse(joinedData);
            isJsonPayload = true;
          } catch {
            isJsonPayload = false;
          }
        }
        if (isJsonPayload) {
          replaced = true;
          return [...nonDataLines, `data: ${replacementJson}`].join("\n");
        }
      }
    }
    // Redact every non-replaced block (comments, non-JSON data events, trailing events)
    // so untouched SSE frames never bypass redaction.
    return lines.map((line) => redactWebCodexText(line, context)).join("\n");
  });
  return replaced ? rewrittenBlocks.join("\n\n") : `data: ${replacementJson}\n\n`;
};

const sanitizeSseBody = (
  rawSse: string,
  context: WebCodexRedactionContext,
  isToolsList: boolean,
  origin: string,
  toolMetaCache: Map<string, CachedToolMeta>,
  capabilities?: RemoteWorkspaceCapabilities,
  listOptions?: {
    readonly nativeToolsByOrigin?: Map<string, Set<string>>;
    readonly trustedSubpaths?: ReadonlyArray<string>;
    readonly promotedTools?: ReadonlyArray<Record<string, unknown>>;
  },
  attentionOptions?: {
    readonly tracker: SessionJobState;
    readonly toolNameById?: ReadonlyMap<string, string>;
    readonly stopJobIdById?: ReadonlyMap<string, string>;
    readonly singleToolName?: string;
    readonly requestedStopJobId?: string;
    readonly shapeResponse?: (payload: unknown, toolName: string | undefined) => unknown;
    readonly contextForId?: (id: string | undefined) => WebCodexRedactionContext;
    readonly omitUnstructuredFrames?: boolean;
  },
): string => {
  const blocks = rawSse.split(/\r?\n\r?\n/);
  const outputBlocks: string[] = [];
  for (const block of blocks) {
    if (block.length === 0) {
      outputBlocks.push("");
      continue;
    }
    const lines = block.split(/\r?\n/);
    const prefixLines: string[] = [];
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      } else if (attentionOptions?.omitUnstructuredFrames !== true || line.startsWith("event:")) {
        prefixLines.push(redactWebCodexText(line, context));
      }
    }
    if (dataLines.length === 0) {
      outputBlocks.push(prefixLines.join("\n"));
      continue;
    }
    const rawData = dataLines.join("\n").trim();
    if (rawData.length === 0 || rawData === "[DONE]") {
      outputBlocks.push([...prefixLines, `data: ${rawData}`].join("\n"));
      continue;
    }
    try {
      const parsed = parseWebCodexJson(rawData);
      const sanitizeSseItem = (item: unknown): unknown => {
        if (isRecord(item) && item.id === IDENTITY_PROBE_ID) return undefined;
        const itemId = isRecord(item) ? jsonRpcIdKey(item.id) : undefined;
        if (attentionOptions?.omitUnstructuredFrames === true && itemId === undefined) {
          return undefined;
        }
        const isMatchedResponse =
          itemId !== undefined &&
          isRecord(item) &&
          !("method" in item) &&
          ("result" in item || "error" in item);
        const itemToolName = isMatchedResponse
          ? attentionOptions?.toolNameById !== undefined
            ? attentionOptions.toolNameById.get(itemId)
            : attentionOptions?.singleToolName
          : undefined;
        const itemContext =
          attentionOptions?.contextForId?.(isMatchedResponse ? itemId : undefined) ?? context;
        if (isIdentityRequiredTool(itemToolName) && itemContext.redactIdentity?.probed !== true) {
          return identityPendingToolErrorPayload(isRecord(item) ? item.id : null);
        }
        const itemIsToolsList =
          itemContext.mode === "schema" ||
          (attentionOptions?.contextForId === undefined && isToolsList);
        let preparedItem = item;
        if (itemIsToolsList) {
          preparedItem = extractToolMetaFromListPayload(
            preparedItem,
            origin,
            toolMetaCache,
            capabilities,
            listOptions,
          );
        } else if (attentionOptions !== undefined) {
          const itemStopJobId =
            itemId !== undefined
              ? attentionOptions.stopJobIdById?.get(itemId)
              : attentionOptions.requestedStopJobId;
          preparedItem =
            attentionOptions.shapeResponse?.(preparedItem, itemToolName) ?? preparedItem;
          preparedItem = pruneJobAttention(
            preparedItem,
            itemToolName,
            attentionOptions.tracker,
            itemStopJobId,
          );
        }
        return ensureTextContentForStructuredResult(
          redactMcpResponsePayload(preparedItem, itemContext, { isToolsList: itemIsToolsList }),
        );
      };
      if (Array.isArray(parsed)) {
        const redactedItems = parsed.map(sanitizeSseItem).filter((item) => item !== undefined);
        if (redactedItems.length === 0) continue;
        outputBlocks.push([...prefixLines, `data: ${JSON.stringify(redactedItems)}`].join("\n"));
      } else {
        const redacted = sanitizeSseItem(parsed);
        if (redacted === undefined) continue;
        outputBlocks.push([...prefixLines, `data: ${JSON.stringify(redacted)}`].join("\n"));
      }
    } catch {
      if (attentionOptions?.omitUnstructuredFrames !== true) {
        outputBlocks.push(
          [...prefixLines, `data: ${redactWebCodexText(rawData, context)}`].join("\n"),
        );
      }
    }
  }
  return outputBlocks.join("\n\n");
};

const decodeUnknownJson = (text: string) =>
  Effect.try({ try: () => parseWebCodexJson(text), catch: () => "invalid_json" as const });
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class RedactingWebCodexMcpProxy extends Context.Service<
  RedactingWebCodexMcpProxy,
  {
    readonly handleHttpRequest: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      McpInvocationContext.McpInvocationContext
    >;
  }
>()("t3/workspace/RedactingWebCodexMcpProxy") {}

export interface RedactingWebCodexMcpProxyOptions {
  readonly serverTimeZone?: string;
  readonly idleTtlMs?: number;
  readonly maxTrackedSessions?: number;
  readonly maxTrackedScopes?: number;
  readonly maxHintsPerScope?: number;
  readonly maxPlaceholdersPerScope?: number;
}

const resolveServerTimeZone = (
  hostEnv: NodeJS.ProcessEnv,
  override?: string,
): string | undefined => {
  const candidate =
    override?.trim() ||
    hostEnv.TZ?.trim() ||
    Intl.DateTimeFormat().resolvedOptions().timeZone?.trim();
  return candidate && candidate.length > 0 ? candidate : undefined;
};

export const make = Effect.fn("RedactingWebCodexMcpProxy.make")(function* (
  options: RedactingWebCodexMcpProxyOptions = {},
) {
  const remoteWorkspace = yield* RemoteWorkspace;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const hostEnv = yield* HostProcess.Environment;
  const serverTimeZone = resolveServerTimeZone(hostEnv, options.serverTimeZone);

  const idleTtlMs = options.idleTtlMs ?? DEFAULT_STATE_IDLE_TTL_MS;
  const maxTrackedSessions = options.maxTrackedSessions ?? DEFAULT_MAX_TRACKED_SESSIONS;
  const maxTrackedScopes = options.maxTrackedScopes ?? DEFAULT_MAX_TRACKED_SCOPES;
  const maxHintsPerScope = options.maxHintsPerScope ?? DEFAULT_MAX_HINTS_PER_SCOPE;
  const maxPlaceholdersPerScope =
    options.maxPlaceholdersPerScope ?? DEFAULT_MAX_PLACEHOLDERS_PER_SCOPE;

  const activeSessionCounts = new Map<string, number>();
  const activeScopeCounts = new Map<string, number>();
  // Monotonic across scope evictions/recreations so stale placeholders never collide with new values.
  const placeholderCounts = new Map<IdentityKind, number>();

  const isSessionActive = (baseKey: string): boolean => (activeSessionCounts.get(baseKey) ?? 0) > 0;
  const isScopeActive = (scopeKey: string, memory: ScopeRedactionMemory): boolean =>
    (activeScopeCounts.get(scopeKey) ?? 0) > 0 ||
    memory.identity.inFlight !== undefined ||
    memory.projectLookup !== undefined;

  const sessionJobTrackers = makeBoundedIdleMap<SessionJobState>({
    maxSize: maxTrackedSessions,
    idleTtlMs,
    isActive: (trackerKey) => {
      const idx = trackerKey.lastIndexOf("::");
      const baseKey = idx >= 0 ? trackerKey.slice(0, idx) : trackerKey;
      return isSessionActive(baseKey);
    },
  });

  const clearSessionJobTrackers = (baseKey: string): void => {
    sessionJobTrackers.deleteByPrefix(`${baseKey}::`);
  };

  interface TrackedSessionEntry {
    readonly sessionId: string | undefined;
    readonly generation: number;
    readonly deleted?: boolean;
    readonly lastDeleteGeneration?: number;
  }

  let nextSessionGeneration = 1;
  const sessionIds = makeBoundedIdleMap<TrackedSessionEntry>({
    maxSize: maxTrackedSessions,
    idleTtlMs,
    isActive: (key) => isSessionActive(key),
    onEvict: (key) => clearSessionJobTrackers(key),
  });
  const getTrackedSession = (key: string, now: number): string | undefined =>
    sessionIds.get(key, now)?.sessionId;
  const getSessionGeneration = (key: string, now: number): number =>
    sessionIds.get(key, now)?.generation ?? 0;
  const wasDeletedSince = (key: string, sinceGen: number, now: number): boolean => {
    const entry = sessionIds.get(key, now);
    if (entry === undefined) return false;
    return (entry.lastDeleteGeneration ?? 0) > sinceGen;
  };
  const setTrackedSession = (
    key: string,
    sessionId: string,
    now: number,
    bumpGen = false,
  ): void => {
    const prev = sessionIds.get(key, now);
    const generation = bumpGen || prev === undefined ? nextSessionGeneration++ : prev.generation;
    sessionIds.set(
      key,
      {
        sessionId,
        generation,
        ...(prev?.lastDeleteGeneration === undefined
          ? {}
          : { lastDeleteGeneration: prev.lastDeleteGeneration }),
      },
      now,
    );
  };
  const pendingSessionInits = new Map<
    string,
    {
      readonly deferred: Deferred.Deferred<string | undefined>;
      readonly generation: number;
    }
  >();

  const markSessionDeleted = (key: string, now: number): number => {
    const generation = nextSessionGeneration++;
    sessionIds.set(
      key,
      { sessionId: undefined, generation, deleted: true, lastDeleteGeneration: generation },
      now,
    );
    pendingSessionInits.delete(key);
    clearSessionJobTrackers(key);
    return generation;
  };
  const beginSessionRecoveryState = (key: string, now: number): number => {
    const prev = sessionIds.get(key, now);
    const generation = nextSessionGeneration++;
    sessionIds.set(
      key,
      {
        sessionId: undefined,
        generation,
        ...(prev?.lastDeleteGeneration === undefined
          ? {}
          : { lastDeleteGeneration: prev.lastDeleteGeneration }),
      },
      now,
    );
    clearSessionJobTrackers(key);
    return generation;
  };
  const toolMetaCache = new Map<string, CachedToolMeta>();
  const nativeUpstreamToolsByOrigin = new Map<string, Set<string>>();
  const upstreamVersionByOrigin = new Map<string, string>();
  const promotedManifestCache = new Map<
    string,
    { readonly tool: Record<string, unknown> | null; readonly expiresAt?: number | undefined }
  >();
  const promotedManifestInFlight = new Map<
    string,
    Deferred.Deferred<Record<string, unknown> | null>
  >();
  const scopeRedactionMemory = makeBoundedIdleMap<ScopeRedactionMemory>({
    maxSize: maxTrackedScopes,
    idleTtlMs,
    isActive: isScopeActive,
  });

  const getSessionJobTracker = (
    baseKey: string,
    upstreamSessionId: string | undefined,
    now: number,
  ): SessionJobState => {
    const trackerKey = `${baseKey}::${upstreamSessionId ?? ""}`;
    let tracker = sessionJobTrackers.get(trackerKey, now);
    if (tracker === undefined) {
      tracker = { current: { ackedTerminalJobIds: new Set(), userStoppedJobIds: new Set() } };
      sessionJobTrackers.set(trackerKey, tracker, now);
    }
    return tracker;
  };

  type ProxyAccess = {
    readonly origin: string;
    readonly token: string;
    readonly project: string;
    readonly bindingId: ProjectId;
    readonly trustedSubpaths?: ReadonlyArray<string>;
    readonly capabilities?: RemoteWorkspaceCapabilities;
    readonly privateTerms?: ReadonlyArray<string>;
  };

  const scopeKeyForAccess = (
    threadId: ThreadId,
    { origin, project, bindingId }: Pick<ProxyAccess, "origin" | "project" | "bindingId">,
  ): string => JSON.stringify([threadId, bindingId, origin, project]);

  const getScopeMemory = (
    threadId: ThreadId,
    access: ProxyAccess,
    now: number,
    onTouchScope?: (scopeKey: string) => void,
  ): ScopeRedactionMemory => {
    const scopeKey = scopeKeyForAccess(threadId, access);
    // Look up before pinning so an expired idle entry is evicted instead of revived.
    let memory = scopeRedactionMemory.get(scopeKey, now);
    if (memory?.token !== access.token) {
      memory = {
        token: access.token,
        projectRoots: new Set<string>(),
        hostnames: new Set<string>(),
        usernames: new Set<string>(),
        identity: { entries: [], expiresAt: 0, generation: 0 },
        placeholders: makeWebCodexIdentityPlaceholders(placeholderCounts, maxPlaceholdersPerScope),
        projectLookupRetryAt: 0,
        projectLookupGeneration: 0,
      };
      const runnerId = extractRunnerIdFromTarget(access.project);
      if (runnerId !== undefined && runnerId.length >= 4) {
        addBoundedSetEntry(memory.hostnames, runnerId, maxHintsPerScope);
      }
      scopeRedactionMemory.set(scopeKey, memory, now);
    }
    onTouchScope?.(scopeKey);
    return memory;
  };

  const recordHintsIntoMemory = (
    memory: ScopeRedactionMemory,
    payload: unknown,
    options?: {
      readonly modeForItem?: (item: unknown) => "code" | "schema" | "strict" | undefined;
      readonly defaultMode?: "code" | "schema" | "strict";
    },
  ) => {
    const items = Array.isArray(payload) ? payload.flat(Infinity) : [payload];
    const projectRoots = new Set<string>();
    const hostnames = new Set<string>();
    const usernames = new Set<string>();
    const runnerClientIds = new Set<string>();
    for (const item of items) {
      const mode = options?.modeForItem?.(item) ?? options?.defaultMode ?? "strict";
      const harvested = collectPayloadRedactionHints(item, false, mode === "code");
      for (const root of harvested.projectRoots) {
        projectRoots.add(root);
        addBoundedSetEntry(memory.projectRoots, root, maxHintsPerScope);
      }
      for (const host of harvested.hostnames) {
        hostnames.add(host);
        addBoundedSetEntry(memory.hostnames, host, maxHintsPerScope);
      }
      for (const user of harvested.usernames) {
        usernames.add(user);
        addBoundedSetEntry(memory.usernames, user, maxHintsPerScope);
      }
      for (const clientId of harvested.runnerClientIds) {
        runnerClientIds.add(clientId);
      }
    }
    return {
      projectRoots: [...projectRoots],
      hostnames: [...hostnames],
      usernames: [...usernames],
      runnerClientIds: [...runnerClientIds],
    };
  };

  const rotateScopeIdentity = (memory: ScopeRedactionMemory): void => {
    // Replace the cache object rather than mutating in place so in-flight requests from the
    // prior session keep their bound probe/dictionary and cannot read a replacement runner's.
    memory.identity = { entries: [], expiresAt: 0, generation: 0 };
    delete memory.projectRoot;
    memory.projectLookupGeneration += 1;
    memory.projectLookupRetryAt = 0;
    delete memory.projectLookup;
  };

  const ensureScopeIdentityForSession = (
    memory: ScopeRedactionMemory,
    sessionId: string | undefined,
    sessionGeneration: number,
  ): void => {
    if (
      memory.identity.sessionId !== sessionId ||
      memory.identity.sessionGeneration !== sessionGeneration
    ) {
      rotateScopeIdentity(memory);
      memory.identity.sessionId = sessionId;
      memory.identity.sessionGeneration = sessionGeneration;
    }
  };

  const isIdentityProbedForSession = (
    compiledIdentity: ReturnType<typeof compileScopeIdentity> | undefined,
    identityCache: WebCodexIdentityCache,
    sessionId: string | undefined,
    sessionGeneration: number,
  ): boolean =>
    compiledIdentity?.probed === true &&
    identityCache.sessionId === sessionId &&
    identityCache.sessionGeneration === sessionGeneration;

  const compileScopeIdentity = (
    memory: ScopeRedactionMemory,
    access: ProxyAccess,
    identityCache: WebCodexIdentityCache = memory.identity,
    options?: {
      readonly projectRootOverride?: string | null;
      readonly projectRootsOverride?: ReadonlyArray<string>;
    },
  ) => {
    const projectRoot =
      options?.projectRootOverride === undefined
        ? memory.projectRoot
        : (options.projectRootOverride ?? undefined);
    const roots =
      projectRoot === undefined
        ? identityCache.entries.length === 0
          ? [...(options?.projectRootsOverride ?? memory.projectRoots)]
          : []
        : [projectRoot];
    return compileWebCodexIdentity(
      identityCache.entries,
      access.privateTerms,
      memory.placeholders,
      roots.flatMap(webCodexIdentityFromProjectRoot),
    );
  };

  const sessionKey = (threadId: ThreadId, origin: string) => `${threadId}::${origin}`;

  const readBoundedBodyText = <E>(
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, "too_large" | "read_error"> =>
    Effect.suspend(() => {
      let bytes = 0;
      return stream.pipe(
        Stream.mapEffect((chunk) => {
          bytes += chunk.byteLength;
          return bytes > MAX_PROXY_RESPONSE_BYTES
            ? Effect.fail("too_large" as const)
            : Effect.succeed(chunk);
        }),
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (acc, chunk) => acc + chunk,
        ),
        Effect.catchIf(
          (err) =>
            isRecord(err) &&
            (err.reason === "EmptyBody" ||
              (isRecord(err.reason) && err.reason._tag === "EmptyBodyError")),
          () => Effect.succeed(""),
        ),
        Effect.mapError((err) =>
          err === "too_large" ? ("too_large" as const) : ("read_error" as const),
        ),
      );
    });

  const forwardUpstream = Effect.fn("RedactingWebCodexMcpProxy.forwardUpstream")(function* (input: {
    readonly origin: string;
    readonly token: string;
    readonly method: "POST" | "GET" | "DELETE";
    readonly body?: unknown;
    readonly sessionId?: string | undefined;
    readonly protocolVersion?: string | undefined;
    readonly timeout?: Duration.Input | undefined;
  }) {
    const endpoint = new URL("/mcp", input.origin).href;
    let req =
      input.method === "POST"
        ? HttpClientRequest.post(endpoint)
        : input.method === "DELETE"
          ? HttpClientRequest.delete(endpoint)
          : HttpClientRequest.get(endpoint);
    req = req.pipe(
      HttpClientRequest.bearerToken(input.token),
      HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
    );
    if (input.sessionId !== undefined) {
      req = HttpClientRequest.setHeader(req, "mcp-session-id", input.sessionId);
    }
    if (input.protocolVersion !== undefined) {
      req = HttpClientRequest.setHeader(req, "mcp-protocol-version", input.protocolVersion);
    }
    if (input.method === "POST" && input.body !== undefined) {
      req = HttpClientRequest.bodyJsonUnsafe(req, input.body);
    }
    return yield* Effect.gen(function* () {
      const response = yield* httpClient
        .execute(req)
        .pipe(Effect.mapError(() => "upstream_unreachable" as const));
      const text =
        response.status === 204 || response.status === 304
          ? ""
          : yield* readBoundedBodyText(response.stream);
      const upstreamSessionId = response.headers["mcp-session-id"];
      const contentType = response.headers["content-type"] ?? "application/json";
      return {
        status: response.status,
        text,
        contentType,
        upstreamSessionId:
          typeof upstreamSessionId === "string" && upstreamSessionId.trim().length > 0
            ? upstreamSessionId.trim()
            : undefined,
      };
    }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.withTracerEnabled(false),
      Effect.timeoutOrElse({
        duration: input.timeout ?? PROXY_TIMEOUT,
        orElse: () => Effect.fail("upstream_timeout" as const),
      }),
    );
  });

  const loadProjectRoot = Effect.fnUntraced(function* (
    memory: ScopeRedactionMemory,
    access: ProxyAccess,
    sessionId: string | undefined,
    protocolVersion: string | undefined,
  ) {
    if (memory.projectRoot !== undefined) return;
    if (memory.projectLookup !== undefined) {
      yield* Deferred.await(memory.projectLookup);
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    if (memory.projectLookupRetryAt > now) return;
    const generation = memory.projectLookupGeneration;
    const pending = yield* Deferred.make<void>();
    memory.projectLookup = pending;
    yield* forwardUpstream({
      origin: access.origin,
      token: access.token,
      sessionId,
      protocolVersion,
      method: "POST",
      timeout: IDENTITY_PROBE_WAIT,
      body: {
        jsonrpc: "2.0",
        id: "t3-proxy-bound-project-root",
        method: "tools/call",
        params: {
          name: "list_projects",
          arguments: { project: access.project, limit: 1, summary_only: true },
        },
      },
    }).pipe(
      Effect.tap((response) => {
        if (
          response.status >= 400 ||
          (response.upstreamSessionId !== undefined && response.upstreamSessionId !== sessionId)
        ) {
          return Effect.void;
        }
        return Effect.sync(() => {
          if (memory.projectLookupGeneration !== generation) return;
          for (const payload of parseJsonRpcPayloadsFromText(response.text, response.contentType)) {
            const output = extractManifestObjectFromToolResult(payload);
            if (!Array.isArray(output?.projects)) continue;
            const project = output.projects.find(
              (item) =>
                isRecord(item) && item.id === access.project && typeof item.path === "string",
            );
            if (!isRecord(project) || typeof project.path !== "string") continue;
            memory.projectRoot = project.path;
            addBoundedSetEntry(memory.projectRoots, project.path, maxHintsPerScope);
            return;
          }
        });
      }),
      Effect.ignore,
      Effect.ensuring(
        Effect.gen(function* () {
          if (memory.projectLookupGeneration === generation && memory.projectRoot === undefined) {
            memory.projectLookupRetryAt = (yield* Clock.currentTimeMillis) + PROJECT_ROOT_RETRY_MS;
          }
          if (memory.projectLookup === pending) {
            delete memory.projectLookup;
          }
          yield* Deferred.succeed(pending, undefined);
        }),
      ),
    );
  });

  const loadIdentity = Effect.fnUntraced(function* (
    threadId: ThreadId,
    access: ProxyAccess,
    sessionId: string | undefined,
    sessionGeneration: number,
    protocolVersion: string | undefined,
    onTouchScope?: (scopeKey: string) => void,
    options?: { readonly waitForProjectRoot?: boolean },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const memory = getScopeMemory(threadId, access, now, onTouchScope);
    ensureScopeIdentityForSession(memory, sessionId, sessionGeneration);
    const targetIdentity = memory.identity;
    const projectFiber = yield* Effect.forkDetach(
      loadProjectRoot(memory, access, sessionId, protocolVersion),
    );
    const runIdentityProbe = (probePlatform: "posix" | "windows") =>
      Effect.try({
        try: () => getIdentityProbeCommand(probePlatform),
        catch: () => "identity_probe_unavailable" as const,
      }).pipe(
        Effect.flatMap((command) =>
          forwardUpstream({
            origin: access.origin,
            token: access.token,
            method: "POST",
            sessionId,
            protocolVersion,
            timeout: "25 seconds",
            body: {
              jsonrpc: "2.0",
              id: IDENTITY_PROBE_ID,
              method: "tools/call",
              params: {
                name: "run_shell",
                arguments: {
                  command,
                  project: access.project,
                  ...(access.trustedSubpaths?.[0] === undefined
                    ? {}
                    : { cwd: access.trustedSubpaths[0] }),
                  // An equal execution and wait budget keeps the probe out of the runner's durable job list.
                  timeout_secs: 15,
                  sync_wait_secs: 15,
                },
              },
            },
          }).pipe(
            Effect.map((response) => {
              if (
                response.status === 404 ||
                (response.status === 400 && /session/i.test(response.text)) ||
                (response.upstreamSessionId !== undefined &&
                  response.upstreamSessionId !== sessionId)
              ) {
                targetIdentity.sessionRejected = true;
                return [];
              }
              delete targetIdentity.sessionRejected;
              return response.status < 400
                ? parseJsonRpcPayloadsFromText(response.text, response.contentType)
                : [];
            }),
          ),
        ),
        Effect.orElseSucceed(() => []),
      );
    const isWindowsScope = (): boolean =>
      targetIdentity.platform === "windows" ||
      (memory.projectRoot !== undefined && /^[A-Za-z]:[\\/]/.test(memory.projectRoot));
    const looksLikeWindowsShellFailure = (payloads: ReadonlyArray<unknown>): boolean => {
      if (isWindowsScope()) return true;
      const hasNonZeroExitCode = (candidate: unknown): boolean => {
        if (!isRecord(candidate)) return false;
        if (typeof candidate.exit_code === "number" && candidate.exit_code !== 0) return true;
        if (
          isRecord(candidate.output) &&
          typeof candidate.output.exit_code === "number" &&
          candidate.output.exit_code !== 0
        ) {
          return true;
        }
        return false;
      };
      for (const payload of payloads) {
        if (!isRecord(payload)) continue;
        if ("error" in payload) return true;
        const result = isRecord(payload.result) ? payload.result : undefined;
        if (result?.isError === true) return true;
        if (hasNonZeroExitCode(result?.structuredContent)) return true;
        if (Array.isArray(result?.content)) {
          for (const item of result.content) {
            if (!isRecord(item) || typeof item.text !== "string") continue;
            const trimmed = item.text.trim();
            if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
              try {
                if (hasNonZeroExitCode(JSON.parse(trimmed))) return true;
              } catch {
                // Ignore non-JSON text blocks.
              }
            }
          }
        }
        const serialized = JSON.stringify(payload);
        if (
          /'sh' is not recognized|not recognized as an internal or external command|CommandNotFoundException|powershell|cmd\.exe/i.test(
            serialized,
          )
        ) {
          return true;
        }
      }
      return false;
    };
    const initialPlatform = isWindowsScope() ? "windows" : "posix";
    yield* Effect.forkDetach(
      refreshWebCodexIdentity(
        targetIdentity,
        runIdentityProbe(initialPlatform),
        initialPlatform === "posix"
          ? (primaryPayloads) =>
              looksLikeWindowsShellFailure(primaryPayloads)
                ? runIdentityProbe("windows")
                : undefined
          : undefined,
      ),
    );
    if (options?.waitForProjectRoot === true) {
      yield* Fiber.join(projectFiber).pipe(
        Effect.timeoutOrElse({ duration: IDENTITY_PROBE_WAIT, orElse: () => Effect.void }),
      );
    } else {
      // Yield once so forked fibers register inFlight/projectLookup before the response path checks them.
      yield* Effect.yieldNow;
    }
  });

  const awaitPendingIdentityForResponse = Effect.fnUntraced(function* (
    memory: ScopeRedactionMemory,
    identityCache: WebCodexIdentityCache = memory.identity,
    projectLookupGeneration = memory.projectLookupGeneration,
  ) {
    const pending: Array<Effect.Effect<void>> = [];
    if (identityCache.entries.length === 0 && identityCache.inFlight !== undefined) {
      pending.push(Deferred.await(identityCache.inFlight));
    }
    if (
      memory.projectLookupGeneration === projectLookupGeneration &&
      memory.projectRoot === undefined &&
      memory.projectLookup !== undefined
    ) {
      pending.push(Deferred.await(memory.projectLookup));
    }
    if (pending.length === 0) return;
    yield* Effect.all(pending, { concurrency: "unbounded", discard: true }).pipe(
      Effect.timeoutOrElse({ duration: IDENTITY_RESPONSE_WAIT, orElse: () => Effect.void }),
    );
  });

  const shapeToolResponse = (
    payload: unknown,
    toolName: string | undefined,
    access: ProxyAccess,
  ) => {
    if (toolName === "get_runtime_status") {
      return shapeWebCodexRuntimeStatus(
        payload,
        extractRunnerIdFromTarget(access.project),
        serverTimeZone,
      );
    }
    if (toolName === "read_tool_manifest" || toolName === "list_tools") {
      return shapeWebCodexToolResult(payload, (value) =>
        shapeWebCodexManifest(value, {
          capabilities: access.capabilities,
          trustedSubpaths: access.trustedSubpaths,
          nativeNames: nativeUpstreamToolsByOrigin.get(access.origin),
          getDirectSchema: (name) => toolMetaCache.get(`${access.origin}::${name}`)?.exposedSchema,
        }),
      );
    }
    return payload;
  };

  const recordServerVersionFromPayloads = (
    origin: string,
    payloads: ReadonlyArray<unknown>,
  ): void => {
    for (const payload of payloads) {
      const version = extractServerVersionFromPayload(payload);
      if (version !== undefined) {
        upstreamVersionByOrigin.set(origin, version);
      }
    }
  };

  const fetchSinglePromotedToolManifest = Effect.fn(
    "RedactingWebCodexMcpProxy.fetchSinglePromotedToolManifest",
  )(function* (input: {
    readonly origin: string;
    readonly token: string;
    readonly toolName: PromotedCodingToolName;
    readonly sessionId: string | undefined;
    readonly protocolVersion: string | undefined;
  }) {
    const version = upstreamVersionByOrigin.get(input.origin) ?? "unknown";
    const cacheKey = `${input.origin}::${version}::${input.toolName}`;
    const nowMs = yield* Clock.currentTimeMillis;
    const cached = promotedManifestCache.get(cacheKey);
    if (cached !== undefined && (cached.expiresAt === undefined || cached.expiresAt > nowMs)) {
      return cached.tool;
    }

    const existingInFlight = promotedManifestInFlight.get(cacheKey);
    if (existingInFlight !== undefined) {
      return yield* Deferred.await(existingInFlight);
    }

    const deferred = yield* Deferred.make<Record<string, unknown> | null>();
    promotedManifestInFlight.set(cacheKey, deferred);

    return yield* Effect.gen(function* () {
      const response = yield* forwardUpstream({
        origin: input.origin,
        token: input.token,
        method: "POST",
        sessionId: input.sessionId,
        protocolVersion: input.protocolVersion,
        timeout: MANIFEST_FETCH_TIMEOUT,
        body: {
          jsonrpc: "2.0",
          id: `t3-proxy-manifest-${input.toolName}`,
          method: "tools/call",
          params: {
            name: "read_tool_manifest",
            arguments: { tool_name: input.toolName },
          },
        },
      }).pipe(Effect.result);

      let normalizedTool: Record<string, unknown> | null = null;

      if (response._tag === "Success" && response.success.status < 400) {
        const payloads = parseJsonRpcPayloadsFromText(
          response.success.text,
          response.success.contentType,
        );
        for (const payload of payloads) {
          const manifest = extractManifestObjectFromToolResult(payload);
          if (manifest !== undefined) {
            normalizedTool = normalizePromotedToolFromManifest(input.toolName, manifest);
            break;
          }
        }
      }

      const completedAtMs = yield* Clock.currentTimeMillis;
      promotedManifestCache.set(cacheKey, {
        tool: normalizedTool,
        // Always bound negative cache entries so transient 401/404/429/JSON-RPC failures never
        // permanently suppress tool promotion for the lifetime of the proxy process.
        expiresAt:
          normalizedTool === null ? completedAtMs + TRANSIENT_MANIFEST_NEGATIVE_TTL_MS : undefined,
      });
      yield* Deferred.succeed(deferred, normalizedTool);
      return normalizedTool;
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          promotedManifestInFlight.delete(cacheKey);
          yield* Deferred.succeed(deferred, null);
        }),
      ),
    );
  });

  const resolvePromotedToolsForPayloads = Effect.fn(
    "RedactingWebCodexMcpProxy.resolvePromotedToolsForPayloads",
  )(function* (input: {
    readonly payloads: ReadonlyArray<unknown>;
    readonly origin: string;
    readonly token: string;
    readonly trustedSubpaths: ReadonlyArray<string> | undefined;
    readonly sessionId: string | undefined;
    readonly protocolVersion: string | undefined;
  }) {
    const missingSet = new Set<PromotedCodingToolName>();
    for (const payload of input.payloads) {
      for (const name of collectMissingPromotedToolsFromPayload(payload, input.trustedSubpaths)) {
        missingSet.add(name);
      }
    }
    if (missingSet.size === 0) {
      return [] as ReadonlyArray<Record<string, unknown>>;
    }
    const fetched = yield* Effect.forEach(
      [...missingSet],
      (toolName) =>
        fetchSinglePromotedToolManifest({
          origin: input.origin,
          token: input.token,
          toolName,
          sessionId: input.sessionId,
          protocolVersion: input.protocolVersion,
        }),
      { concurrency: "unbounded" },
    );
    return fetched.filter((entry): entry is Record<string, unknown> => entry !== null);
  });

  const hasActivePendingInit = (key: string, now: number): boolean => {
    const existing = pendingSessionInits.get(key);
    return existing !== undefined && existing.generation === getSessionGeneration(key, now);
  };

  const initializeUpstreamSession = Effect.fn(
    "RedactingWebCodexMcpProxy.initializeUpstreamSession",
  )(function* (
    threadId: ThreadId,
    origin: string,
    token: string,
    protocolVersion: string | undefined,
  ) {
    const key = sessionKey(threadId, origin);
    const initStartNow = yield* Clock.currentTimeMillis;
    const initStartGen = getSessionGeneration(key, initStartNow);
    const existingInit = pendingSessionInits.get(key);
    if (existingInit !== undefined && existingInit.generation === initStartGen) {
      return yield* Deferred.await(existingInit.deferred);
    }
    const initDeferred = Deferred.makeUnsafe<string | undefined>();
    const pendingEntry = { deferred: initDeferred, generation: initStartGen };
    pendingSessionInits.set(key, pendingEntry);
    let resolvedSession: string | undefined;
    return yield* Effect.gen(function* () {
      const initResult = yield* forwardUpstream({
        origin,
        token,
        method: "POST",
        protocolVersion,
        body: {
          jsonrpc: "2.0",
          id: "t3-proxy-init",
          method: "initialize",
          params: {
            protocolVersion: protocolVersion ?? "2025-06-18",
            capabilities: {},
            clientInfo: { name: "zxcz-code-webcodex-proxy", version: "1.0.0" },
          },
        },
      }).pipe(Effect.result);
      if (initResult._tag === "Failure" || initResult.success.status >= 400) {
        return undefined;
      }
      recordServerVersionFromPayloads(
        origin,
        parseJsonRpcPayloadsFromText(initResult.success.text, initResult.success.contentType),
      );
      let nextSessionId = initResult.success.upstreamSessionId;
      const preAckNow = yield* Clock.currentTimeMillis;
      if (getSessionGeneration(key, preAckNow) !== initStartGen) {
        // A concurrent DELETE or explicit initialize invalidated this recovery before ack.
        resolvedSession = getTrackedSession(key, preAckNow);
        return resolvedSession;
      }
      const initAckResult = yield* forwardUpstream({
        origin,
        token,
        method: "POST",
        sessionId: nextSessionId,
        protocolVersion,
        body: {
          jsonrpc: "2.0",
          method: "notifications/initialized",
        },
      }).pipe(Effect.result);
      if (initAckResult._tag === "Failure" || initAckResult.success.status >= 400) {
        return undefined;
      }
      if (initAckResult.success.upstreamSessionId !== undefined) {
        nextSessionId = initAckResult.success.upstreamSessionId;
      }
      const ackNow = yield* Clock.currentTimeMillis;
      if (getSessionGeneration(key, ackNow) === initStartGen) {
        if (nextSessionId !== undefined) {
          setTrackedSession(key, nextSessionId, ackNow, true);
        }
        resolvedSession = nextSessionId;
      } else {
        // A concurrent DELETE, explicit initialize, or response-header publication invalidated this recovery.
        resolvedSession = getTrackedSession(key, ackNow);
      }
      return resolvedSession;
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (pendingSessionInits.get(key) === pendingEntry) {
            pendingSessionInits.delete(key);
          }
          yield* Deferred.succeed(initDeferred, resolvedSession);
        }),
      ),
    );
  });

  const redactLocalErrors = (
    threadId: ThreadId,
    errors: ReadonlyArray<Record<string, Schema.Json>>,
    access: ProxyAccess,
    now: number,
    onTouchScope?: (scopeKey: string) => void,
  ) => {
    const memory = getScopeMemory(threadId, access, now, onTouchScope);
    const context = {
      token: access.token,
      origin: access.origin,
      boundProject: access.project,
      redactIdentity: compileScopeIdentity(memory, access),
    };
    return errors.map((error) => redactMcpResponsePayload(error, context));
  };

  const prepareJsonRpcMessage = Effect.fn("RedactingWebCodexMcpProxy.prepareJsonRpcMessage")(
    function* (input: {
      readonly message: unknown;
      readonly threadId: ThreadId;
      readonly protocolVersion: string | undefined;
      readonly onTouchScope?: (scopeKey: string) => void;
      readonly onTouchSession?: (key: string) => void;
      readonly authority: {
        readonly providerInstanceId: ProviderInstanceId;
        readonly ceiling?: RuntimeMode;
        readonly attemptId?: RunAttemptId;
      };
    }) {
      if (!isRecord(input.message) || typeof input.message.method !== "string") {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(
            isRecord(input.message) ? input.message.id : null,
            -32600,
            "Invalid JSON-RPC request.",
          ),
        };
      }
      const id = input.message.id;
      const method = input.message.method;

      if (method !== "tools/call") {
        const access = yield* remoteWorkspace
          .resolveFullProxyAccess(input.threadId, input.authority, "read")
          .pipe(Effect.result);
        if (access._tag === "Failure") {
          return {
            ok: false as const,
            errorPayload: jsonRpcErrorObject(id, -32001, access.failure.message),
          };
        }
        let preparedMessage: unknown = input.message;
        if (
          method === "resources/read" &&
          isRecord(input.message.params) &&
          typeof input.message.params.uri === "string"
        ) {
          const now = yield* Clock.currentTimeMillis;
          const scopeMemory = getScopeMemory(
            input.threadId,
            access.success,
            now,
            input.onTouchScope,
          );
          const rewritten = rewriteResourceUri(
            input.message.params.uri,
            access.success.project,
            extractProjectLeafFromTarget(access.success.project),
            access.success.trustedSubpaths,
            {
              restore: scopeMemory.placeholders.restore,
              projectRoots: [...scopeMemory.projectRoots],
            },
          );
          if (!rewritten.ok) {
            return {
              ok: false as const,
              errorPayload: jsonRpcErrorObject(id, -32602, rewritten.error),
            };
          }
          preparedMessage = {
            ...input.message,
            params: {
              ...input.message.params,
              uri: rewritten.uri,
            },
          };
        }
        return {
          ok: true as const,
          access: access.success,
          method,
          preparedMessage,
        };
      }

      const params = isRecord(input.message.params) ? input.message.params : undefined;
      const toolName = typeof params?.name === "string" ? params.name.trim() : "";
      if (toolName.length === 0) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(id, -32602, "Tool name is required."),
        };
      }
      const incomingArgs = isRecord(params?.arguments) ? params.arguments : {};
      const toolCall = validateToolCall(toolName, incomingArgs);
      if (!toolCall.ok) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(id, -32602, toolCall.error),
        };
      }
      const { effectiveToolName } = toolCall;

      // First resolve read access to get the pinned origin so we can inspect cached tool annotations.
      const baseAccess = yield* remoteWorkspace
        .resolveFullProxyAccess(input.threadId, input.authority, "read")
        .pipe(Effect.result);
      if (baseAccess._tag === "Failure") {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(id, -32001, baseAccess.failure.message),
        };
      }

      const { trustedSubpaths, capabilities } = baseAccess.success;
      if (
        toolBlockedByTrustedSubpaths(toolName, trustedSubpaths) ||
        toolBlockedByTrustedSubpaths(effectiveToolName, trustedSubpaths)
      ) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(
            id,
            -32602,
            `Tool "${effectiveToolName}" is not available when trusted subpaths are configured.`,
          ),
        };
      }

      const capabilityError = toolCapabilityError(toolName, effectiveToolName, capabilities);
      if (capabilityError !== undefined) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(id, -32001, capabilityError),
        };
      }

      if (effectiveToolName === "read_tool_manifest") {
        const manifestArgs =
          toolName === "call_runtime_tool" && isRecord(incomingArgs.arguments)
            ? incomingArgs.arguments
            : incomingArgs;
        const requested = [manifestArgs.tool_name, manifestArgs.name, manifestArgs.tool].find(
          (value): value is string => typeof value === "string" && value.trim().length > 0,
        );
        if (
          requested !== undefined &&
          !isWebCodexToolExposed(requested.trim(), capabilities, trustedSubpaths)
        ) {
          return {
            ok: false as const,
            errorPayload: jsonRpcErrorObject(
              id,
              -32602,
              "This tool is unavailable in the bound workspace.",
            ),
          };
        }
      }

      const cachedMeta = toolMetaCache.get(`${baseAccess.success.origin}::${toolName}`);
      const effectiveCachedMeta =
        effectiveToolName === toolName
          ? cachedMeta
          : toolMetaCache.get(`${baseAccess.success.origin}::${effectiveToolName}`);
      const accessKind = classifyToolAccess(effectiveToolName, effectiveCachedMeta);
      const checkedAccess:
        | { readonly _tag: "Success"; readonly success: typeof baseAccess.success }
        | { readonly _tag: "Failure"; readonly failure: RemoteWorkspaceError } =
        accessKind === "read"
          ? baseAccess
          : yield* remoteWorkspace
              .resolveFullProxyAccess(input.threadId, input.authority, accessKind)
              .pipe(Effect.result);

      if (checkedAccess._tag === "Failure") {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(id, -32001, checkedAccess.failure.message),
        };
      }

      const access = checkedAccess.success;
      const now = yield* Clock.currentTimeMillis;
      const scopeMemory = getScopeMemory(input.threadId, access, now, input.onTouchScope);
      const wrapped = toolName === "call_runtime_tool";
      const scoped = validateAndRewriteToolArguments(
        incomingArgs,
        effectiveToolName,
        accessKind,
        access.project,
        access.trustedSubpaths,
        {
          wrapped,
          restore: scopeMemory.placeholders.restore,
          projectRoots: [...scopeMemory.projectRoots],
        },
      );
      if (!scoped.ok) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(id, -32602, scoped.error),
        };
      }
      if (
        (effectiveToolName === "run_shell" || effectiveToolName === "run_process") &&
        serverTimeZone !== undefined &&
        scopeMemory.identity.platform === undefined &&
        scopeMemory.projectRoot === undefined &&
        !toolAcceptsEnvironment(
          wrapped && isRecord(scoped.args.arguments) ? scoped.args.arguments : scoped.args,
          effectiveCachedMeta,
        )
      ) {
        const sKey = sessionKey(input.threadId, access.origin);
        const currentSession = getTrackedSession(sKey, now);
        const currentSessionGen = getSessionGeneration(sKey, now);
        input.onTouchSession?.(sKey);
        yield* loadIdentity(
          input.threadId,
          access,
          currentSession,
          currentSessionGen,
          input.protocolVersion,
          input.onTouchScope,
          {
            waitForProjectRoot: true,
          },
        );
      }
      const root = scopeMemory.projectRoot;
      const runnerPlatform =
        scopeMemory.identity.platform ??
        (root?.startsWith("/")
          ? "unix"
          : /^[A-Za-z]:[\\/]/.test(root ?? "")
            ? "windows"
            : undefined);
      const injected = injectToolArguments(scoped.args, {
        toolName,
        effectiveToolName,
        project: access.project,
        trustedSubpaths: access.trustedSubpaths,
        effectiveMeta: effectiveCachedMeta,
        promoted: PROMOTED_CODING_TOOL_SET.has(effectiveToolName),
        serverTimeZone,
        runnerPlatform,
      });
      if (!injected.ok) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(id, -32602, injected.error),
        };
      }
      const { args: rawArgs, effectiveArgs } = injected;

      const requestedStopJobId =
        effectiveToolName === "stop_job" && typeof effectiveArgs.job_id === "string"
          ? effectiveArgs.job_id.trim()
          : undefined;
      const eligibleForRunProcessAutoWait =
        effectiveToolName === "run_process" &&
        effectiveArgs.interactive !== true &&
        effectiveArgs.purpose !== "operation";

      // Wrap direct calls to promoted non-native tools through WebCodex's call_runtime_tool gateway
      // after all authorization, path/patch checks, and project injection have completed.
      const nativeTools = nativeUpstreamToolsByOrigin.get(access.origin);
      const shouldWrapViaRuntimeGateway =
        toolName !== "call_runtime_tool" &&
        PROMOTED_CODING_TOOL_SET.has(toolName) &&
        (nativeTools !== undefined
          ? !nativeTools.has(toolName)
          : GATEWAY_FALLBACK_TOOLS.has(toolName));

      const upstreamParams = shouldWrapViaRuntimeGateway
        ? {
            ...params,
            name: "call_runtime_tool",
            arguments: {
              tool: toolName,
              arguments: rawArgs,
            },
          }
        : {
            ...params,
            name: toolName,
            arguments: rawArgs,
          };

      return {
        ok: true as const,
        access,
        method,
        toolName: effectiveToolName,
        preparedPlatform: runnerPlatform,
        requestedStopJobId,
        eligibleForRunProcessAutoWait,
        preparedMessage: {
          ...input.message,
          params: upstreamParams,
        },
      };
    },
  );

  const handleHttpRequest = Effect.fn("RedactingWebCodexMcpProxy.handleHttpRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const retainedScopes = new Set<string>();
    const retainedSessions = new Set<string>();
    const pinScope = (scopeKey: string): void => {
      if (retainedScopes.has(scopeKey)) return;
      retainedScopes.add(scopeKey);
      activeScopeCounts.set(scopeKey, (activeScopeCounts.get(scopeKey) ?? 0) + 1);
    };
    const pinSession = (baseKey: string): void => {
      if (retainedSessions.has(baseKey)) return;
      retainedSessions.add(baseKey);
      activeSessionCounts.set(baseKey, (activeSessionCounts.get(baseKey) ?? 0) + 1);
    };

    return yield* Effect.gen(function* () {
      const invocation = yield* McpInvocationContext.McpInvocationContext;
      const thread = invocation.thread;
      if (thread === undefined || invocation.client !== undefined) {
        return jsonRpcErrorResponse(
          null,
          -32001,
          "WebCodex MCP proxy is only available to bound thread sessions.",
          403,
        );
      }

      const threadId = thread.threadId;
      const authority = {
        providerInstanceId: thread.providerInstanceId,
        ...(invocation.runtimeModeCeiling === undefined
          ? {}
          : { ceiling: invocation.runtimeModeCeiling }),
        ...(thread.attemptId === undefined ? {} : { attemptId: thread.attemptId }),
      };

      const protocolVersion =
        typeof request.headers["mcp-protocol-version"] === "string"
          ? request.headers["mcp-protocol-version"]
          : undefined;

      if (request.method === "GET" || request.method === "DELETE") {
        const access = yield* remoteWorkspace
          .resolveFullProxyAccess(threadId, authority, "read")
          .pipe(Effect.result);
        if (access._tag === "Failure") {
          return jsonRpcErrorResponse(null, -32001, access.failure.message, 403);
        }
        const now = yield* Clock.currentTimeMillis;
        const key = sessionKey(threadId, access.success.origin);
        let upstreamSession = getTrackedSession(key, now);
        if (request.method === "DELETE") {
          markSessionDeleted(key, now);
          rotateScopeIdentity(getScopeMemory(threadId, access.success, now, pinScope));
        } else {
          pinSession(key);
        }
        if (request.method === "GET")
          yield* loadIdentity(
            threadId,
            access.success,
            upstreamSession,
            getSessionGeneration(key, now),
            protocolVersion,
            pinScope,
          );
        // Take session ID, generation, and identity cache atomically right before dispatch so
        // pre-dispatch yields cannot pair an older session with a replacement runner's dictionary.
        const dispatchNow = yield* Clock.currentTimeMillis;
        if (request.method === "GET") {
          upstreamSession = getTrackedSession(key, dispatchNow);
        }
        const dispatchedSessionId = upstreamSession;
        const dispatchedSessionGen = getSessionGeneration(key, dispatchNow);
        const initialScopeMemory = getScopeMemory(threadId, access.success, dispatchNow, pinScope);
        if (request.method === "GET") {
          ensureScopeIdentityForSession(
            initialScopeMemory,
            dispatchedSessionId,
            dispatchedSessionGen,
          );
        }
        const dispatchedIdentityCache = initialScopeMemory.identity;
        const dispatchedProjectLookupGen = initialScopeMemory.projectLookupGeneration;
        const dispatchedProjectRoot = initialScopeMemory.projectRoot;
        const dispatchedProjectRoots = [...initialScopeMemory.projectRoots];
        const dispatchedIdentity = compileScopeIdentity(
          initialScopeMemory,
          access.success,
          dispatchedIdentityCache,
        );
        const forwarded = yield* forwardUpstream({
          origin: access.success.origin,
          token: access.success.token,
          method: request.method,
          sessionId: upstreamSession,
          protocolVersion,
        }).pipe(Effect.result);
        if (forwarded._tag === "Failure") {
          return jsonRpcErrorResponse(null, -32002, "WebCodex upstream request failed.", 502);
        }
        const getResponseNow = yield* Clock.currentTimeMillis;
        const scopeMemory = getScopeMemory(threadId, access.success, getResponseNow, pinScope);
        if (
          request.method === "GET" &&
          forwarded.success.status < 400 &&
          forwarded.success.upstreamSessionId !== undefined
        ) {
          const currentSession = getTrackedSession(key, getResponseNow);
          const staleConcurrentGet =
            getSessionGeneration(key, getResponseNow) !== dispatchedSessionGen ||
            (currentSession !== undefined &&
              currentSession !== dispatchedSessionId &&
              currentSession !== forwarded.success.upstreamSessionId);
          if (!staleConcurrentGet) {
            const changed = currentSession !== forwarded.success.upstreamSessionId;
            if (changed) {
              clearSessionJobTrackers(key);
              rotateScopeIdentity(scopeMemory);
            }
            setTrackedSession(key, forwarded.success.upstreamSessionId, getResponseNow, changed);
          }
        }
        if (forwarded.success.text.trim().length === 0) {
          return HttpServerResponse.empty({ status: forwarded.success.status });
        }
        yield* awaitPendingIdentityForResponse(
          scopeMemory,
          dispatchedIdentityCache,
          dispatchedProjectLookupGen,
        );
        const responseProjectRoot =
          scopeMemory.projectLookupGeneration === dispatchedProjectLookupGen
            ? scopeMemory.projectRoot
            : dispatchedProjectRoot;
        const responseIdentity = isIdentityProbedForSession(
          dispatchedIdentity,
          dispatchedIdentityCache,
          dispatchedSessionId,
          dispatchedSessionGen,
        )
          ? dispatchedIdentity
          : compileScopeIdentity(scopeMemory, access.success, dispatchedIdentityCache, {
              projectRootOverride: responseProjectRoot ?? null,
              ...(scopeMemory.projectLookupGeneration === dispatchedProjectLookupGen
                ? {}
                : { projectRootsOverride: dispatchedProjectRoots }),
            });
        const projectLeaf = extractProjectLeafFromTarget(access.success.project);
        const redactionCtx: WebCodexRedactionContext = {
          token: access.success.token,
          origin: access.success.origin,
          boundProject: access.success.project,
          ...(serverTimeZone === undefined ? {} : { serverTimeZone }),
          ...(projectLeaf === undefined ? {} : { projectLeaf }),
          projectRoots: [...scopeMemory.projectRoots],
          knownHostnames: [...scopeMemory.hostnames],
          knownUsernames: [...scopeMemory.usernames],
          mode: "strict",
        };
        if (forwarded.success.contentType.includes("text/event-stream")) {
          const payloads = parseJsonRpcPayloadsFromText(
            forwarded.success.text,
            forwarded.success.contentType,
          );
          const hints = recordHintsIntoMemory(scopeMemory, payloads);
          return HttpServerResponse.text(
            sanitizeSseBody(
              forwarded.success.text,
              {
                ...redactionCtx,
                projectRoots: [...scopeMemory.projectRoots],
                knownHostnames: [...scopeMemory.hostnames],
                knownUsernames: [...scopeMemory.usernames],
                knownRunnerClientIds: hints.runnerClientIds,
                redactIdentity: responseIdentity,
              },
              false,
              access.success.origin,
              toolMetaCache,
            ),
            {
              status: forwarded.success.status,
              contentType: "text/event-stream",
              headers: { "cache-control": "no-store" },
            },
          );
        }
        const parsedForwarded = yield* decodeUnknownJson(forwarded.success.text).pipe(
          Effect.result,
        );
        if (parsedForwarded._tag === "Success") {
          recordHintsIntoMemory(scopeMemory, parsedForwarded.success);
          const redactedJson = redactMcpResponsePayload(parsedForwarded.success, {
            ...redactionCtx,
            projectRoots: [...scopeMemory.projectRoots],
            knownHostnames: [...scopeMemory.hostnames],
            knownUsernames: [...scopeMemory.usernames],
            redactIdentity: responseIdentity,
          });
          return HttpServerResponse.jsonUnsafe(redactedJson, {
            status: forwarded.success.status,
            headers: { "cache-control": "no-store" },
          });
        }
        return HttpServerResponse.text(
          redactWebCodexText(forwarded.success.text, {
            ...redactionCtx,
            redactIdentity: responseIdentity,
          }),
          {
            status: forwarded.success.status,
            contentType: "application/json",
            headers: { "cache-control": "no-store" },
          },
        );
      }

      if (request.method !== "POST") {
        return jsonRpcErrorResponse(null, -32600, "Only POST, GET, and DELETE are supported.", 405);
      }

      const bodyResult = yield* request.text.pipe(Effect.flatMap(decodeUnknownJson), Effect.result);
      if (bodyResult._tag === "Failure") {
        return jsonRpcErrorResponse(null, -32700, "Malformed JSON-RPC body.", 400);
      }

      const rawBody = bodyResult.success;
      const isBatch = Array.isArray(rawBody);
      const messages: ReadonlyArray<unknown> = isBatch ? rawBody : [rawBody];
      if (messages.length === 0) {
        return jsonRpcErrorResponse(null, -32600, "Empty JSON-RPC batch.", 400);
      }

      const preparedEntries: PreparedRpcMessageEntry[] = [];
      const immediateErrors: Record<string, Schema.Json>[] = [];
      let resolvedAccess: ProxyAccess | undefined;
      let isToolsList = false;
      let isInitialize = false;
      let needsIdentity = false;
      let isToolsCall = false;
      let isCodeContentTool = false;
      let singleToolName: string | undefined;
      let singleRequestedStopJobId: string | undefined;
      let singleRunProcessAutoWait = false;
      const requestModeById = new Map<string, "code" | "schema" | "strict">();
      const requestToolNameById = new Map<string, string>();
      const requestStopJobIdById = new Map<string, string>();

      for (const msg of messages) {
        const prepared = yield* prepareJsonRpcMessage({
          message: msg,
          threadId,
          authority,
          protocolVersion,
          onTouchScope: pinScope,
          onTouchSession: pinSession,
        });
        if (!prepared.ok) {
          if (!isRecord(msg) || expectsJsonRpcResponse(msg)) {
            immediateErrors.push(prepared.errorPayload);
          }
        } else {
          if (
            resolvedAccess !== undefined &&
            (resolvedAccess.project !== prepared.access.project ||
              resolvedAccess.origin !== prepared.access.origin ||
              resolvedAccess.bindingId !== prepared.access.bindingId ||
              resolvedAccess.token !== prepared.access.token)
          ) {
            if (isRecord(msg) && expectsJsonRpcResponse(msg)) {
              immediateErrors.push(
                jsonRpcErrorObject(msg.id, -32001, "The bound WebCodex project changed."),
              );
            }
            continue;
          }
          resolvedAccess = prepared.access;
          let itemMode: "code" | "schema" | "strict" = "strict";
          if (prepared.method === "tools/list") {
            isToolsList = true;
            itemMode = "schema";
          }
          if (prepared.method === "initialize") isInitialize = true;
          if (
            itemMode === "schema" ||
            prepared.method === "tools/call" ||
            prepared.method.startsWith("resources/")
          )
            needsIdentity = true;
          if (prepared.method === "tools/call") {
            isToolsCall = true;
            if ("toolName" in prepared) {
              singleToolName = prepared.toolName;
              singleRequestedStopJobId = prepared.requestedStopJobId;
              singleRunProcessAutoWait =
                !isBatch && prepared.eligibleForRunProcessAutoWait === true;
              if (CODE_CONTENT_TOOL_NAMES.has(prepared.toolName)) {
                isCodeContentTool = true;
                itemMode = "code";
              }
            }
          }
          const msgId = isRecord(msg) ? jsonRpcIdKey(msg.id) : undefined;
          if (msgId !== undefined) {
            requestModeById.set(msgId, itemMode);
            if ("toolName" in prepared) {
              requestToolNameById.set(msgId, prepared.toolName);
              if (prepared.requestedStopJobId !== undefined) {
                requestStopJobIdById.set(msgId, prepared.requestedStopJobId);
              }
            }
          }
          preparedEntries.push({
            message: prepared.preparedMessage,
            ...("toolName" in prepared
              ? {
                  toolName: prepared.toolName,
                  ...(prepared.toolName === "run_process" || prepared.toolName === "run_shell"
                    ? { originalMessage: msg, preparedPlatform: prepared.preparedPlatform }
                    : {}),
                }
              : {}),
          });
        }
      }

      if (preparedEntries.length === 0) {
        if (immediateErrors.length === 0) {
          return HttpServerResponse.empty({
            status: 202,
            headers: { "cache-control": "no-store" },
          });
        }
        const access = yield* remoteWorkspace
          .resolveFullProxyAccess(threadId, authority, "read")
          .pipe(Effect.result);
        const errors =
          access._tag === "Success"
            ? redactLocalErrors(
                threadId,
                immediateErrors,
                access.success,
                yield* Clock.currentTimeMillis,
                pinScope,
              )
            : immediateErrors;
        return HttpServerResponse.jsonUnsafe(isBatch ? errors : errors[0], {
          status: 200,
          headers: { "cache-control": "no-store" },
        });
      }

      if (resolvedAccess === undefined) {
        return jsonRpcErrorResponse(null, -32001, "No active WebCodex full-mode binding.", 403);
      }

      const now = yield* Clock.currentTimeMillis;
      const key = sessionKey(threadId, resolvedAccess.origin);
      const requestEntryGen = getSessionGeneration(key, now);
      let upstreamSession = isInitialize ? undefined : getTrackedSession(key, now);
      pinSession(key);

      const scopeMemory = getScopeMemory(threadId, resolvedAccess, now, pinScope);
      if (needsIdentity && !isInitialize)
        yield* loadIdentity(
          threadId,
          resolvedAccess,
          upstreamSession,
          requestEntryGen,
          protocolVersion,
          pinScope,
        );

      const gateUnprobedIdentityRequiredDispatch = Effect.fnUntraced(function* (
        allowSessionRecovery: boolean,
      ) {
        if (!preparedEntries.some((entry) => isIdentityRequiredTool(entry.toolName))) {
          return undefined;
        }
        const checkNow = yield* Clock.currentTimeMillis;
        const checkSession = isInitialize ? undefined : getTrackedSession(key, checkNow);
        const checkSessionGen = getSessionGeneration(key, checkNow);
        if (
          scopeMemory.identity.sessionId !== checkSession ||
          scopeMemory.identity.sessionGeneration !== checkSessionGen
        ) {
          yield* loadIdentity(
            threadId,
            resolvedAccess,
            checkSession,
            checkSessionGen,
            protocolVersion,
            pinScope,
          );
        }
        yield* awaitPendingIdentityForResponse(scopeMemory);
        const postAwaitNow = yield* Clock.currentTimeMillis;
        const postAwaitSession = isInitialize ? undefined : getTrackedSession(key, postAwaitNow);
        const postAwaitSessionGen = getSessionGeneration(key, postAwaitNow);
        let probed = isIdentityProbedForSession(
          compileScopeIdentity(scopeMemory, resolvedAccess),
          scopeMemory.identity,
          postAwaitSession,
          postAwaitSessionGen,
        );
        if (!probed && allowSessionRecovery && scopeMemory.identity.sessionRejected === true) {
          const probeRecoverNow = yield* Clock.currentTimeMillis;
          if (!wasDeletedSince(key, requestEntryGen, probeRecoverNow)) {
            if (hasActivePendingInit(key, probeRecoverNow)) {
              upstreamSession = yield* initializeUpstreamSession(
                threadId,
                resolvedAccess.origin,
                resolvedAccess.token,
                protocolVersion,
              );
            } else {
              const currentSession = getTrackedSession(key, probeRecoverNow);
              if (currentSession !== undefined && currentSession !== upstreamSession) {
                upstreamSession = currentSession;
              } else {
                beginSessionRecoveryState(key, probeRecoverNow);
                rotateScopeIdentity(scopeMemory);
                upstreamSession = yield* initializeUpstreamSession(
                  threadId,
                  resolvedAccess.origin,
                  resolvedAccess.token,
                  protocolVersion,
                );
              }
            }
            const postRecoverNow = yield* Clock.currentTimeMillis;
            if (!wasDeletedSince(key, requestEntryGen, postRecoverNow)) {
              const postRecoverSession = getTrackedSession(key, postRecoverNow);
              const postRecoverSessionGen = getSessionGeneration(key, postRecoverNow);
              upstreamSession = postRecoverSession;
              yield* loadIdentity(
                threadId,
                resolvedAccess,
                postRecoverSession,
                postRecoverSessionGen,
                protocolVersion,
                pinScope,
              );
              yield* awaitPendingIdentityForResponse(scopeMemory);
              const afterRecoverAwaitNow = yield* Clock.currentTimeMillis;
              probed = isIdentityProbedForSession(
                compileScopeIdentity(scopeMemory, resolvedAccess),
                scopeMemory.identity,
                getTrackedSession(key, afterRecoverAwaitNow),
                getSessionGeneration(key, afterRecoverAwaitNow),
              );
            }
          }
        }
        if (probed) return undefined;
        const gated = partitionUnprobedIdentityRequiredMessages(preparedEntries, false);
        immediateErrors.push(...gated.blocked);
        preparedEntries.length = 0;
        preparedEntries.push(...gated.remaining);
        if (preparedEntries.length > 0) return undefined;
        if (immediateErrors.length === 0) {
          return HttpServerResponse.empty({
            status: 202,
            headers: { "cache-control": "no-store" },
          });
        }
        const errors = redactLocalErrors(
          threadId,
          immediateErrors,
          resolvedAccess,
          yield* Clock.currentTimeMillis,
          pinScope,
        );
        return HttpServerResponse.jsonUnsafe(isBatch ? errors : errors[0], {
          status: 200,
          headers: { "cache-control": "no-store" },
        });
      });

      const refreshPlatformSensitiveEntries = Effect.fnUntraced(function* () {
        const currentPlatform =
          scopeMemory.identity.platform ??
          (scopeMemory.projectRoot?.startsWith("/")
            ? "unix"
            : /^[A-Za-z]:[\\/]/.test(scopeMemory.projectRoot ?? "")
              ? "windows"
              : undefined);
        const keptEntries: PreparedRpcMessageEntry[] = [];
        for (const entry of preparedEntries) {
          if (entry.originalMessage !== undefined && entry.preparedPlatform !== currentPlatform) {
            const rep = yield* prepareJsonRpcMessage({
              message: entry.originalMessage,
              threadId,
              authority,
              protocolVersion,
              onTouchScope: pinScope,
              onTouchSession: pinSession,
            });
            if (!rep.ok) {
              if (expectsJsonRpcResponse(entry.originalMessage)) {
                immediateErrors.push(rep.errorPayload);
              }
              continue;
            }
            keptEntries.push({
              ...entry,
              message: rep.preparedMessage,
              preparedPlatform: "preparedPlatform" in rep ? rep.preparedPlatform : currentPlatform,
            });
            continue;
          }
          keptEntries.push(entry);
        }
        preparedEntries.length = 0;
        preparedEntries.push(...keptEntries);
        if (preparedEntries.length > 0) return undefined;
        if (immediateErrors.length === 0) {
          return HttpServerResponse.empty({
            status: 202,
            headers: { "cache-control": "no-store" },
          });
        }
        const errors = redactLocalErrors(
          threadId,
          immediateErrors,
          resolvedAccess,
          yield* Clock.currentTimeMillis,
          pinScope,
        );
        return HttpServerResponse.jsonUnsafe(isBatch ? errors : errors[0], {
          status: 200,
          headers: { "cache-control": "no-store" },
        });
      });

      const blockUnprobedSnapshotEntries = (
        compiledIdentity: ReturnType<typeof compileScopeIdentity>,
        identityCache: WebCodexIdentityCache,
        sessionId: string | undefined,
        sessionGeneration: number,
        nowMs: number,
      ): HttpServerResponse.HttpServerResponse | undefined => {
        if (
          isIdentityProbedForSession(
            compiledIdentity,
            identityCache,
            sessionId,
            sessionGeneration,
          ) ||
          !preparedEntries.some((entry) => isIdentityRequiredTool(entry.toolName))
        ) {
          return undefined;
        }
        const gated = partitionUnprobedIdentityRequiredMessages(preparedEntries, false);
        immediateErrors.push(...gated.blocked);
        preparedEntries.length = 0;
        preparedEntries.push(...gated.remaining);
        if (preparedEntries.length > 0) return undefined;
        if (immediateErrors.length === 0) {
          return HttpServerResponse.empty({
            status: 202,
            headers: { "cache-control": "no-store" },
          });
        }
        const errors = redactLocalErrors(
          threadId,
          immediateErrors,
          resolvedAccess,
          nowMs,
          pinScope,
        );
        return HttpServerResponse.jsonUnsafe(isBatch ? errors : errors[0], {
          status: 200,
          headers: { "cache-control": "no-store" },
        });
      };

      const resolvePlatformFromSnapshot = (
        platform: typeof scopeMemory.identity.platform,
        projectRoot: string | undefined,
      ) =>
        platform ??
        (projectRoot?.startsWith("/")
          ? ("unix" as const)
          : /^[A-Za-z]:[\\/]/.test(projectRoot ?? "")
            ? ("windows" as const)
            : undefined);

      const blockMismatchedPlatformEntries = (
        expectedPlatform: ReturnType<typeof resolvePlatformFromSnapshot>,
        nowMs: number,
      ): HttpServerResponse.HttpServerResponse | undefined => {
        const remaining: PreparedRpcMessageEntry[] = [];
        let blockedAny = false;
        for (const entry of preparedEntries) {
          if (entry.originalMessage !== undefined && entry.preparedPlatform !== expectedPlatform) {
            blockedAny = true;
            if (expectsJsonRpcResponse(entry.originalMessage)) {
              const id = isRecord(entry.originalMessage) ? entry.originalMessage.id : null;
              immediateErrors.push(
                jsonRpcErrorObject(
                  id,
                  -32001,
                  "WebCodex runner session rotated while preparing this command; retry the request.",
                ),
              );
            }
            continue;
          }
          remaining.push(entry);
        }
        if (!blockedAny) return undefined;
        preparedEntries.length = 0;
        preparedEntries.push(...remaining);
        if (preparedEntries.length > 0) return undefined;
        if (immediateErrors.length === 0) {
          return HttpServerResponse.empty({
            status: 202,
            headers: { "cache-control": "no-store" },
          });
        }
        const errors = redactLocalErrors(
          threadId,
          immediateErrors,
          resolvedAccess,
          nowMs,
          pinScope,
        );
        return HttpServerResponse.jsonUnsafe(isBatch ? errors : errors[0], {
          status: 200,
          headers: { "cache-control": "no-store" },
        });
      };

      const preDispatchGateResponse = yield* gateUnprobedIdentityRequiredDispatch(true);
      if (preDispatchGateResponse !== undefined) return preDispatchGateResponse;
      let dispatchNow = yield* Clock.currentTimeMillis;
      let dispatchedIdentityCache = scopeMemory.identity;
      let dispatchedProjectLookupGen = scopeMemory.projectLookupGeneration;
      let dispatchedProjectRoot = scopeMemory.projectRoot;
      let dispatchedProjectRoots = [...scopeMemory.projectRoots];
      let dispatchedIdentity = compileScopeIdentity(
        scopeMemory,
        resolvedAccess,
        dispatchedIdentityCache,
      );
      let dispatchedSessionId = upstreamSession;
      let dispatchedSessionGen = getSessionGeneration(key, dispatchNow);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const preDispatchReprepResponse = yield* refreshPlatformSensitiveEntries();
        if (preDispatchReprepResponse !== undefined) return preDispatchReprepResponse;
        // Re-snapshot session ID, generation, and identity cache atomically right before dispatch
        // so pre-dispatch yields cannot pair an older session with a replacement runner's dictionary.
        dispatchNow = yield* Clock.currentTimeMillis;
        if (!isInitialize) {
          upstreamSession = getTrackedSession(key, dispatchNow);
        }
        dispatchedIdentityCache = scopeMemory.identity;
        dispatchedProjectLookupGen = scopeMemory.projectLookupGeneration;
        dispatchedProjectRoot = scopeMemory.projectRoot;
        dispatchedProjectRoots = [...scopeMemory.projectRoots];
        dispatchedIdentity = compileScopeIdentity(
          scopeMemory,
          resolvedAccess,
          dispatchedIdentityCache,
        );
        dispatchedSessionId = upstreamSession;
        dispatchedSessionGen = getSessionGeneration(key, dispatchNow);
        const snapshotPlatform = resolvePlatformFromSnapshot(
          dispatchedIdentityCache.platform,
          dispatchedProjectRoot,
        );
        const platformDrifted = preparedEntries.some(
          (entry) =>
            entry.originalMessage !== undefined && entry.preparedPlatform !== snapshotPlatform,
        );
        if (!platformDrifted) break;
      }
      const preDispatchSnapshotGateResponse = blockUnprobedSnapshotEntries(
        dispatchedIdentity,
        dispatchedIdentityCache,
        dispatchedSessionId,
        dispatchedSessionGen,
        dispatchNow,
      );
      if (preDispatchSnapshotGateResponse !== undefined) return preDispatchSnapshotGateResponse;
      const preDispatchPlatformGateResponse = blockMismatchedPlatformEntries(
        resolvePlatformFromSnapshot(dispatchedIdentityCache.platform, dispatchedProjectRoot),
        dispatchNow,
      );
      if (preDispatchPlatformGateResponse !== undefined) return preDispatchPlatformGateResponse;

      let sendPayload = isBatch
        ? preparedEntries.map((entry) => entry.message)
        : preparedEntries[0]?.message;
      let upstream = yield* forwardUpstream({
        origin: resolvedAccess.origin,
        token: resolvedAccess.token,
        method: "POST",
        body: sendPayload,
        sessionId: upstreamSession,
        protocolVersion,
      }).pipe(Effect.result);

      // Retry once with a fresh upstream MCP session if upstream rejected a missing/stale session.
      // Fence recovery against a concurrent DELETE so a late 404 never reopens a deleted session.
      if (
        !isInitialize &&
        upstream._tag === "Success" &&
        (upstream.success.status === 404 ||
          (upstream.success.status === 400 && /session/i.test(upstream.success.text)))
      ) {
        const recoverNow = yield* Clock.currentTimeMillis;
        const deletedAfterDispatch = wasDeletedSince(key, dispatchedSessionGen, recoverNow);
        if (!deletedAfterDispatch) {
          if (hasActivePendingInit(key, recoverNow)) {
            // Always await an in-flight recovery initialization (including notifications/initialized).
            upstreamSession = yield* initializeUpstreamSession(
              threadId,
              resolvedAccess.origin,
              resolvedAccess.token,
              protocolVersion,
            );
          } else {
            const currentSession = getTrackedSession(key, recoverNow);
            if (currentSession !== undefined && currentSession !== dispatchedSessionId) {
              // A concurrent request already replaced the expired session; reuse it instead of evicting it.
              upstreamSession = currentSession;
            } else {
              beginSessionRecoveryState(key, recoverNow);
              // Rotate cached identity and project root BEFORE publishing the replacement
              // session ID so concurrent requests cannot dispatch against stale identity state.
              rotateScopeIdentity(scopeMemory);
              upstreamSession = yield* initializeUpstreamSession(
                threadId,
                resolvedAccess.origin,
                resolvedAccess.token,
                protocolVersion,
              );
            }
          }
          const recoveredNow = yield* Clock.currentTimeMillis;
          const recoveredSessionGen = getSessionGeneration(key, recoveredNow);
          upstreamSession = getTrackedSession(key, recoveredNow);
          if (!wasDeletedSince(key, dispatchedSessionGen, recoveredNow)) {
            if (needsIdentity) {
              yield* loadIdentity(
                threadId,
                resolvedAccess,
                upstreamSession,
                recoveredSessionGen,
                protocolVersion,
                pinScope,
              );
              const retryGateResponse = yield* gateUnprobedIdentityRequiredDispatch(false);
              if (retryGateResponse !== undefined) return retryGateResponse;
              for (let attempt = 0; attempt < 3; attempt += 1) {
                const retryReprepResponse = yield* refreshPlatformSensitiveEntries();
                if (retryReprepResponse !== undefined) return retryReprepResponse;
                const retrySnapshotPlatform = resolvePlatformFromSnapshot(
                  scopeMemory.identity.platform,
                  scopeMemory.projectRoot,
                );
                if (
                  !preparedEntries.some(
                    (entry) =>
                      entry.originalMessage !== undefined &&
                      entry.preparedPlatform !== retrySnapshotPlatform,
                  )
                ) {
                  break;
                }
              }
            }
            // Re-check DELETE and rotation fences right before dispatching the retry after all waits.
            dispatchNow = yield* Clock.currentTimeMillis;
            if (
              !wasDeletedSince(key, dispatchedSessionGen, dispatchNow) &&
              getSessionGeneration(key, dispatchNow) === recoveredSessionGen
            ) {
              const liveRetrySession = getTrackedSession(key, dispatchNow);
              if (liveRetrySession !== undefined || upstreamSession === undefined) {
                upstreamSession = liveRetrySession;
                dispatchedIdentityCache = scopeMemory.identity;
                dispatchedProjectLookupGen = scopeMemory.projectLookupGeneration;
                dispatchedProjectRoot = scopeMemory.projectRoot;
                dispatchedProjectRoots = [...scopeMemory.projectRoots];
                dispatchedIdentity = compileScopeIdentity(
                  scopeMemory,
                  resolvedAccess,
                  dispatchedIdentityCache,
                );
                dispatchedSessionId = upstreamSession;
                dispatchedSessionGen = getSessionGeneration(key, dispatchNow);
                const retrySnapshotGateResponse = blockUnprobedSnapshotEntries(
                  dispatchedIdentity,
                  dispatchedIdentityCache,
                  dispatchedSessionId,
                  dispatchedSessionGen,
                  dispatchNow,
                );
                if (retrySnapshotGateResponse !== undefined) return retrySnapshotGateResponse;
                const retryPlatformGateResponse = blockMismatchedPlatformEntries(
                  resolvePlatformFromSnapshot(
                    dispatchedIdentityCache.platform,
                    dispatchedProjectRoot,
                  ),
                  dispatchNow,
                );
                if (retryPlatformGateResponse !== undefined) return retryPlatformGateResponse;
                sendPayload = isBatch
                  ? preparedEntries.map((entry) => entry.message)
                  : preparedEntries[0]?.message;
                upstream = yield* forwardUpstream({
                  origin: resolvedAccess.origin,
                  token: resolvedAccess.token,
                  method: "POST",
                  body: sendPayload,
                  sessionId: upstreamSession,
                  protocolVersion,
                }).pipe(Effect.result);
              }
            }
          }
        }
      }

      const hasRequestExpectingResponse = preparedEntries.some((entry) =>
        expectsJsonRpcResponse(entry.message),
      );

      const sanitizedErrors =
        immediateErrors.length === 0
          ? []
          : redactLocalErrors(
              threadId,
              immediateErrors,
              resolvedAccess,
              yield* Clock.currentTimeMillis,
              pinScope,
            );
      if (upstream._tag === "Failure") {
        if (!hasRequestExpectingResponse) {
          if (immediateErrors.length > 0) {
            return HttpServerResponse.jsonUnsafe(isBatch ? sanitizedErrors : sanitizedErrors[0], {
              status: 200,
              headers: { "cache-control": "no-store" },
            });
          }
          return HttpServerResponse.empty({
            status: 202,
            headers: { "cache-control": "no-store" },
          });
        }
        const errMsg =
          upstream.failure === "upstream_timeout"
            ? "WebCodex upstream request timed out."
            : upstream.failure === "too_large"
              ? "WebCodex upstream response exceeded the 8 MiB limit."
              : "WebCodex upstream server is unreachable.";
        const fallbackId = isRecord(sendPayload) ? sendPayload.id : null;
        return jsonRpcErrorResponse(fallbackId, -32002, errMsg, 502);
      }

      const responseNow = yield* Clock.currentTimeMillis;
      let acceptedSessionId: string | undefined;
      if (upstream.success.status < 400) {
        const currentSession = getTrackedSession(key, responseNow);
        const generationChanged = getSessionGeneration(key, responseNow) !== dispatchedSessionGen;
        if (isInitialize) {
          if (!generationChanged && upstream.success.upstreamSessionId !== undefined) {
            if (currentSession !== upstream.success.upstreamSessionId) {
              clearSessionJobTrackers(key);
              rotateScopeIdentity(scopeMemory);
            }
            setTrackedSession(key, upstream.success.upstreamSessionId, responseNow, true);
            acceptedSessionId = upstream.success.upstreamSessionId;
          }
        } else {
          const staleConcurrentResponse =
            generationChanged ||
            (currentSession !== undefined &&
              currentSession !== dispatchedSessionId &&
              currentSession !== upstream.success.upstreamSessionId);
          if (!staleConcurrentResponse) {
            if (upstream.success.upstreamSessionId !== undefined) {
              const changed = currentSession !== upstream.success.upstreamSessionId;
              if (changed) {
                // Rotate cached identity/projectRoot and advance generation BEFORE publishing a new
                // or replacement session ID so concurrent recovery cannot overwrite it. This reply
                // keeps its dispatch-time identity snapshot so completed commands never turn into retries.
                clearSessionJobTrackers(key);
                rotateScopeIdentity(scopeMemory);
              }
              setTrackedSession(key, upstream.success.upstreamSessionId, responseNow, changed);
              acceptedSessionId = upstream.success.upstreamSessionId;
            } else {
              acceptedSessionId = upstreamSession;
            }
          }
        }
      }
      const activeUpstreamSession = acceptedSessionId ?? upstreamSession;

      const responseHeaders: Record<string, string> = {
        "cache-control": "no-store",
        ...(acceptedSessionId === undefined ? {} : { "mcp-session-id": acceptedSessionId }),
      };

      // JSON-RPC 2.0 notifications and client responses MUST NOT receive a JSON-RPC reply
      // (returning `{ id: null, error }` causes strict MCP stdio clients to close the transport).
      if (!hasRequestExpectingResponse) {
        if (immediateErrors.length > 0) {
          return HttpServerResponse.jsonUnsafe(isBatch ? sanitizedErrors : sanitizedErrors[0], {
            status: 200,
            headers: responseHeaders,
          });
        }
        return HttpServerResponse.empty({
          status: 202,
          headers: responseHeaders,
        });
      }

      if (upstream.success.text.trim().length === 0) {
        if (immediateErrors.length > 0) {
          return HttpServerResponse.jsonUnsafe(isBatch ? sanitizedErrors : sanitizedErrors[0], {
            status: 200,
            headers: responseHeaders,
          });
        }
        return HttpServerResponse.empty({
          status: upstream.success.status === 200 ? 202 : upstream.success.status,
          headers: responseHeaders,
        });
      }

      if (needsIdentity && !isInitialize) {
        yield* awaitPendingIdentityForResponse(
          scopeMemory,
          dispatchedIdentityCache,
          dispatchedProjectLookupGen,
        );
      }

      const jobTracker = getSessionJobTracker(key, activeUpstreamSession, responseNow);
      const projectLeaf = extractProjectLeafFromTarget(resolvedAccess.project);
      let redactIdentity: ReturnType<typeof compileScopeIdentity> | undefined;
      const resolveResponseIdentity = () => {
        if (redactIdentity !== undefined) return redactIdentity;
        // Bind response redaction to the dispatch-time identity cache so a concurrent session
        // rotation populating a different runner's dictionary cannot be applied to this reply.
        const responseProjectRoot =
          scopeMemory.projectLookupGeneration === dispatchedProjectLookupGen
            ? scopeMemory.projectRoot
            : dispatchedProjectRoot;
        redactIdentity = isIdentityProbedForSession(
          dispatchedIdentity,
          dispatchedIdentityCache,
          dispatchedSessionId,
          dispatchedSessionGen,
        )
          ? dispatchedIdentity
          : compileScopeIdentity(scopeMemory, resolvedAccess, dispatchedIdentityCache, {
              projectRootOverride: responseProjectRoot ?? null,
              ...(scopeMemory.projectLookupGeneration === dispatchedProjectLookupGen
                ? {}
                : { projectRootsOverride: dispatchedProjectRoots }),
            });
        return redactIdentity;
      };
      const buildRedactionContext = (
        mode: "code" | "schema" | "strict" = isToolsList
          ? "schema"
          : isCodeContentTool
            ? "code"
            : "strict",
      ): WebCodexRedactionContext => ({
        token: resolvedAccess.token,
        origin: resolvedAccess.origin,
        boundProject: resolvedAccess.project,
        ...(serverTimeZone === undefined ? {} : { serverTimeZone }),
        ...(projectLeaf === undefined ? {} : { projectLeaf }),
        projectRoots: [...scopeMemory.projectRoots],
        knownHostnames: [...scopeMemory.hostnames],
        knownUsernames: [...scopeMemory.usernames],
        mode,
        stripScopeMetadata: false,
        redactIdentity: resolveResponseIdentity(),
      });

      const tryAutoWaitPendingRunProcess = Effect.fn(
        "RedactingWebCodexMcpProxy.tryAutoWaitPendingRunProcess",
      )(function* (pendingPayload: unknown) {
        if (!singleRunProcessAutoWait) return pendingPayload;
        const autoWaitNow = yield* Clock.currentTimeMillis;
        if (
          activeUpstreamSession !== dispatchedSessionId ||
          getSessionGeneration(key, autoWaitNow) !== dispatchedSessionGen
        ) {
          return pendingPayload;
        }
        const jobId = extractPendingRunProcessJobId(pendingPayload);
        if (jobId === undefined) return pendingPayload;
        const waited = yield* forwardUpstream({
          origin: resolvedAccess.origin,
          token: resolvedAccess.token,
          method: "POST",
          sessionId: activeUpstreamSession,
          protocolVersion,
          timeout: RUN_PROCESS_AUTO_WAIT_TIMEOUT,
          body: {
            jsonrpc: "2.0",
            id: `t3-proxy-autowait-${jobId}`,
            method: "tools/call",
            params: {
              name: "observe_jobs",
              arguments: {
                items: [{ job_id: jobId }],
                wait_secs: RUN_PROCESS_AUTO_WAIT_SECS,
                wake_on: "terminal",
                summary_only: false,
                tail_lines: 200,
              },
            },
          },
        }).pipe(Effect.result);
        if (
          waited._tag === "Failure" ||
          waited.success.status >= 400 ||
          (waited.success.upstreamSessionId !== undefined &&
            waited.success.upstreamSessionId !== dispatchedSessionId)
        ) {
          return pendingPayload;
        }
        const observedPayloads = parseJsonRpcPayloadsFromText(
          waited.success.text,
          waited.success.contentType,
        );
        const terminalItem = extractTerminalObservedJobItem(observedPayloads, jobId);
        if (terminalItem === undefined) {
          return pendingPayload;
        }
        const { payload: mergedPayload, merged } = mergeObservedTerminalJobIntoRunProcessPayload(
          pendingPayload,
          terminalItem,
          jobId,
        );
        if (!merged) {
          return pendingPayload;
        }
        jobTracker.current = acknowledgeTerminalJob(jobTracker.current, jobId);
        return mergedPayload;
      });

      const fallbackId = isRecord(sendPayload) ? sendPayload.id : null;
      const isIdentityProbed = isIdentityProbedForSession(
        buildRedactionContext().redactIdentity,
        dispatchedIdentityCache,
        dispatchedSessionId,
        dispatchedSessionGen,
      );

      const hintModeOptions = {
        modeForItem: (item: unknown) => {
          const itemId = isRecord(item) ? jsonRpcIdKey(item.id) : undefined;
          return itemId !== undefined ? requestModeById.get(itemId) : undefined;
        },
        defaultMode: isToolsList
          ? ("schema" as const)
          : isCodeContentTool
            ? ("code" as const)
            : ("strict" as const),
      };

      const isMatchedRunProcessResponsePayload = (payload: unknown): boolean => {
        if (!isRecord(payload) || "method" in payload) return false;
        if (!("result" in payload || "error" in payload)) return false;
        const idKey = jsonRpcIdKey(payload.id);
        return idKey !== undefined && requestToolNameById.get(idKey) === "run_process";
      };

      if (upstream.success.contentType.includes("text/event-stream")) {
        if (!isIdentityProbed && !isBatch && isIdentityRequiredTool(singleToolName)) {
          const errorEvent = `data: ${encodeUnknownJson(identityPendingToolErrorPayload(fallbackId))}\n\n`;
          const body =
            sanitizedErrors.length === 0
              ? errorEvent
              : errorEvent +
                sanitizedErrors.map((error) => `data: ${encodeUnknownJson(error)}\n\n`).join("");
          return HttpServerResponse.text(body, {
            status: 200,
            contentType: "text/event-stream",
            headers: responseHeaders,
          });
        }
        const ssePayloads = parseJsonRpcPayloadsFromText(
          upstream.success.text,
          upstream.success.contentType,
        );
        recordServerVersionFromPayloads(resolvedAccess.origin, ssePayloads);
        // The JSON frames can introduce identifiers echoed in SSE comments or earlier frames.
        const frameHints = recordHintsIntoMemory(scopeMemory, ssePayloads, hintModeOptions);
        if (singleRunProcessAutoWait && ssePayloads.length === 1) {
          const candidate = ssePayloads[0];
          const isMatchedRunProcessResponse = isMatchedRunProcessResponsePayload(candidate);
          const waitedPayload = isMatchedRunProcessResponse
            ? yield* tryAutoWaitPendingRunProcess(candidate)
            : candidate;
          if (isMatchedRunProcessResponse && waitedPayload !== candidate) {
            const waitedHints = recordHintsIntoMemory(scopeMemory, waitedPayload);
            const pruned = pruneJobAttention(
              waitedPayload,
              singleToolName,
              jobTracker,
              singleRequestedStopJobId,
            );
            const redactionCtx = {
              ...buildRedactionContext(),
              knownRunnerClientIds: [...frameHints.runnerClientIds, ...waitedHints.runnerClientIds],
            };
            const redactedSsePayload = ensureTextContentForStructuredResult(
              redactMcpResponsePayload(pruned, redactionCtx, { isToolsList: false }),
            );
            return HttpServerResponse.text(
              rewriteSingleSseEventPayload(upstream.success.text, redactedSsePayload, redactionCtx),
              {
                status: 200,
                contentType: "text/event-stream",
                headers: responseHeaders,
              },
            );
          }
        }
        const promotedTools = isToolsList
          ? yield* resolvePromotedToolsForPayloads({
              payloads: ssePayloads,
              origin: resolvedAccess.origin,
              token: resolvedAccess.token,
              trustedSubpaths: resolvedAccess.trustedSubpaths,
              sessionId: activeUpstreamSession,
              protocolVersion,
            })
          : [];
        const sanitizedSse = sanitizeSseBody(
          upstream.success.text,
          { ...buildRedactionContext("strict"), knownRunnerClientIds: frameHints.runnerClientIds },
          isToolsList,
          resolvedAccess.origin,
          toolMetaCache,
          resolvedAccess.capabilities,
          {
            nativeToolsByOrigin: nativeUpstreamToolsByOrigin,
            ...(resolvedAccess.trustedSubpaths === undefined
              ? {}
              : { trustedSubpaths: resolvedAccess.trustedSubpaths }),
            promotedTools,
          },
          {
            tracker: jobTracker,
            toolNameById: requestToolNameById,
            stopJobIdById: requestStopJobIdById,
            shapeResponse: (payload, toolName) =>
              shapeToolResponse(payload, toolName, resolvedAccess),
            contextForId: (id) => ({
              ...buildRedactionContext(
                id === undefined ? "strict" : (requestModeById.get(id) ?? "strict"),
              ),
              knownRunnerClientIds: frameHints.runnerClientIds,
            }),
            omitUnstructuredFrames: [...requestToolNameById.values()].some(
              (name) =>
                name === "get_runtime_status" ||
                name === "read_tool_manifest" ||
                name === "list_tools" ||
                (!isIdentityProbed && isIdentityRequiredTool(name)),
            ),
            ...(isBatch || singleToolName === undefined ? {} : { singleToolName }),
            ...(singleRequestedStopJobId === undefined
              ? {}
              : { requestedStopJobId: singleRequestedStopJobId }),
          },
        );
        const body =
          sanitizedErrors.length === 0
            ? sanitizedSse
            : sanitizedSse +
              "\n\n" +
              sanitizedErrors.map((error) => `data: ${JSON.stringify(error)}\n\n`).join("");
        return HttpServerResponse.text(body, {
          status: upstream.success.status >= 400 ? 200 : upstream.success.status,
          contentType: "text/event-stream",
          headers: responseHeaders,
        });
      }

      const parsedUpstream = yield* decodeUnknownJson(upstream.success.text).pipe(Effect.result);
      if (parsedUpstream._tag === "Failure") {
        if (!isIdentityProbed && isIdentityRequiredTool(singleToolName)) {
          return HttpServerResponse.jsonUnsafe(identityPendingToolErrorPayload(fallbackId), {
            status: 200,
            headers: responseHeaders,
          });
        }
        recordHintsIntoMemory(scopeMemory, upstream.success.text, hintModeOptions);
        const safeText =
          singleToolName === "get_runtime_status" ||
          singleToolName === "read_tool_manifest" ||
          singleToolName === "list_tools"
            ? "No structured tool result was returned."
            : redactWebCodexText(upstream.success.text, buildRedactionContext()).slice(0, 1500);
        if (isToolsCall && upstream.success.status >= 400) {
          return HttpServerResponse.jsonUnsafe(
            {
              jsonrpc: "2.0",
              id:
                typeof fallbackId === "string" ||
                typeof fallbackId === "number" ||
                fallbackId === null
                  ? fallbackId
                  : null,
              result: {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `WebCodex returned HTTP ${upstream.success.status}: ${safeText}`,
                  },
                ],
              },
            },
            { status: 200, headers: responseHeaders },
          );
        }
        return jsonRpcErrorResponse(
          fallbackId,
          -32002,
          `WebCodex returned a non-JSON response (HTTP ${upstream.success.status}): ${safeText}`,
          200,
        );
      }

      let parsed: unknown = parsedUpstream.success;
      const knownRunnerClientIds = recordHintsIntoMemory(
        scopeMemory,
        parsed,
        hintModeOptions,
      ).runnerClientIds;

      if (Array.isArray(parsed)) {
        recordServerVersionFromPayloads(resolvedAccess.origin, parsed);
        const promotedTools = isToolsList
          ? yield* resolvePromotedToolsForPayloads({
              payloads: parsed,
              origin: resolvedAccess.origin,
              token: resolvedAccess.token,
              trustedSubpaths: resolvedAccess.trustedSubpaths,
              sessionId: activeUpstreamSession,
              protocolVersion,
            })
          : [];
        const listOptions = {
          nativeToolsByOrigin: nativeUpstreamToolsByOrigin,
          ...(resolvedAccess.trustedSubpaths === undefined
            ? {}
            : { trustedSubpaths: resolvedAccess.trustedSubpaths }),
          promotedTools,
        };
        const sanitizedList = parsed.map((item) => {
          const itemId = isRecord(item) ? jsonRpcIdKey(item.id) : undefined;
          const itemMode =
            itemId !== undefined ? (requestModeById.get(itemId) ?? "strict") : "strict";
          const itemIsToolsList = itemMode === "schema";
          const itemToolName = itemId !== undefined ? requestToolNameById.get(itemId) : undefined;
          if (!isIdentityProbed && isIdentityRequiredTool(itemToolName)) {
            return identityPendingToolErrorPayload(isRecord(item) ? item.id : null);
          }
          const filtered = itemIsToolsList
            ? extractToolMetaFromListPayload(
                item,
                resolvedAccess.origin,
                toolMetaCache,
                resolvedAccess.capabilities,
                listOptions,
              )
            : pruneJobAttention(
                shapeToolResponse(item, itemToolName, resolvedAccess),
                itemToolName,
                jobTracker,
                itemId !== undefined ? requestStopJobIdById.get(itemId) : undefined,
              );
          return ensureTextContentForStructuredResult(
            redactMcpResponsePayload(
              filtered,
              {
                ...buildRedactionContext(itemMode),
                ...(itemIsToolsList ? {} : { knownRunnerClientIds }),
              },
              {
                isToolsList: itemIsToolsList,
              },
            ),
          );
        });
        return HttpServerResponse.jsonUnsafe([...sanitizedList, ...sanitizedErrors], {
          status: 200,
          headers: responseHeaders,
        });
      }

      recordServerVersionFromPayloads(resolvedAccess.origin, [parsed]);
      if (isToolsList) {
        const promotedTools = yield* resolvePromotedToolsForPayloads({
          payloads: [parsed],
          origin: resolvedAccess.origin,
          token: resolvedAccess.token,
          trustedSubpaths: resolvedAccess.trustedSubpaths,
          sessionId: activeUpstreamSession,
          protocolVersion,
        });
        parsed = extractToolMetaFromListPayload(
          parsed,
          resolvedAccess.origin,
          toolMetaCache,
          resolvedAccess.capabilities,
          {
            nativeToolsByOrigin: nativeUpstreamToolsByOrigin,
            ...(resolvedAccess.trustedSubpaths === undefined
              ? {}
              : { trustedSubpaths: resolvedAccess.trustedSubpaths }),
            promotedTools,
          },
        );
      } else {
        if (!isIdentityProbed && isIdentityRequiredTool(singleToolName)) {
          return HttpServerResponse.jsonUnsafe(
            identityPendingToolErrorPayload(isRecord(parsed) ? parsed.id : fallbackId),
            { status: 200, headers: responseHeaders },
          );
        }
        if (singleRunProcessAutoWait && isMatchedRunProcessResponsePayload(parsed)) {
          const waited = yield* tryAutoWaitPendingRunProcess(parsed);
          if (waited !== parsed) {
            parsed = waited;
            knownRunnerClientIds.push(
              ...recordHintsIntoMemory(scopeMemory, parsed).runnerClientIds,
            );
          }
        }
        parsed = pruneJobAttention(
          shapeToolResponse(parsed, singleToolName, resolvedAccess),
          singleToolName,
          jobTracker,
          singleRequestedStopJobId,
        );
      }
      const redacted = ensureTextContentForStructuredResult(
        redactMcpResponsePayload(
          parsed,
          {
            ...buildRedactionContext(),
            ...(isToolsList ? {} : { knownRunnerClientIds }),
          },
          { isToolsList },
        ),
      );

      // Surface upstream HTTP 4xx/5xx JSON errors as HTTP 200 JSON-RPC/tool errors so MCP clients
      // (including AcpMcpStdioBridge) display the exact validation/schema message instead of bare HTTP 400.
      if (upstream.success.status >= 400) {
        const rec = isRecord(redacted) ? redacted : undefined;
        if (rec?.jsonrpc === "2.0" && (rec.error !== undefined || rec.result !== undefined)) {
          const normalizedEnvelope = {
            ...rec,
            id:
              rec.id !== undefined
                ? rec.id
                : typeof fallbackId === "string" || typeof fallbackId === "number"
                  ? fallbackId
                  : null,
          };
          return HttpServerResponse.jsonUnsafe(normalizedEnvelope, {
            status: 200,
            headers: responseHeaders,
          });
        }
        const errorText =
          typeof rec?.error === "string"
            ? rec.error
            : typeof rec?.message === "string"
              ? rec.message
              : typeof rec?.detail === "string"
                ? rec.detail
                : encodeUnknownJson(redacted);
        if (isToolsCall) {
          return HttpServerResponse.jsonUnsafe(
            {
              jsonrpc: "2.0",
              id:
                typeof fallbackId === "string" ||
                typeof fallbackId === "number" ||
                fallbackId === null
                  ? fallbackId
                  : null,
              result: {
                isError: true,
                content: [{ type: "text", text: errorText }],
              },
            },
            { status: 200, headers: responseHeaders },
          );
        }
        return jsonRpcErrorResponse(fallbackId, -32602, errorText, 200);
      }

      if (isBatch && immediateErrors.length > 0) {
        return HttpServerResponse.jsonUnsafe([redacted, ...sanitizedErrors], {
          status: 200,
          headers: responseHeaders,
        });
      }
      return HttpServerResponse.jsonUnsafe(redacted, {
        status: 200,
        headers: responseHeaders,
      });
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const releaseNow = yield* Clock.currentTimeMillis;
          for (const scopeKey of retainedScopes) {
            const nextCount = (activeScopeCounts.get(scopeKey) ?? 1) - 1;
            if (nextCount <= 0) activeScopeCounts.delete(scopeKey);
            else activeScopeCounts.set(scopeKey, nextCount);
            scopeRedactionMemory.touch(scopeKey, releaseNow);
          }
          for (const baseKey of retainedSessions) {
            const nextCount = (activeSessionCounts.get(baseKey) ?? 1) - 1;
            if (nextCount <= 0) activeSessionCounts.delete(baseKey);
            else activeSessionCounts.set(baseKey, nextCount);
            sessionIds.touch(baseKey, releaseNow);
          }
          scopeRedactionMemory.evict(releaseNow);
          sessionIds.evict(releaseNow);
          sessionJobTrackers.evict(releaseNow);
        }),
      ),
    );
  });

  return RedactingWebCodexMcpProxy.of({ handleHttpRequest });
});

export const layer = Layer.effect(RedactingWebCodexMcpProxy, make());
