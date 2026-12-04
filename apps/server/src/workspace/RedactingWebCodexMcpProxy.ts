import type { ProviderInstanceId, RunAttemptId, RuntimeMode, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Schema from "effect/Schema";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { RemoteWorkspace, type RemoteWorkspaceError } from "./RemoteWorkspace.ts";
import {
  collectPayloadRedactionHints,
  redactMcpResponsePayload,
  redactWebCodexText,
  type WebCodexRedactionContext,
} from "./WebCodexRedaction.ts";

const MAX_PROXY_RESPONSE_BYTES = 8 * 1024 * 1024;
const PROXY_TIMEOUT = "140 seconds";
const CONTROL_OR_SCHEME_OR_BACKSLASH = /[\p{Cc}\\:]/u;

const BLOCKED_ADMIN_TOOL_PATTERN =
  /^(?:register_project|unregister_project|remove_project|delete_project|create_project|update_project|list_projects|list_runners|ops_.*|admin_.*|pairing_.*|create_pairing.*|revoke_.*|create_token|delete_token|list_tokens|create_user|delete_user|manage_users|runner_tokens.*)$/i;

const READ_ONLY_TOOL_PATTERN =
  /^(?:read_|get_|list_|search_|find_|grep_|glob_|stat_|cat_|head_|tail_|view_|inspect_|review_|diff$|git_status|git_diff|git_log|git_show|git_branch$|observe_job|observe_jobs|job_status|project_info|list_files|file_tree|tree$)/i;

const FILE_EDIT_TOOL_PATTERN =
  /^(?:edit_|write_|create_file|patch_|apply_patch|apply_diff|replace_|rename_|move_|delete_file|mkdir|update_file|insert_|append_file)/i;

const CODE_CONTENT_TOOL_NAMES = new Set([
  "read_files",
  "read_file",
  "get_file",
  "search_project_texts",
  "review_changes",
]);

const PROJECT_SCOPE_KEYS = new Set([
  "project",
  "project_id",
  "target",
  "project_target",
  "workspace_project",
]);

const RUNNER_SCOPE_KEYS = new Set(["runner", "runner_id", "agent_id"]);

const PATH_ARGUMENT_KEYS = new Set([
  "path",
  "paths",
  "to_path",
  "from_path",
  "file_path",
  "file_paths",
  "target_path",
  "source_path",
  "dir",
  "directory",
  "cwd",
  "workdir",
  "working_directory",
  "include_globs",
]);

type ProxyAccessKind = "read" | "edit" | "execute";

interface CachedToolMeta {
  readonly readOnlyHint: boolean;
  readonly hasProjectParam: boolean;
  readonly hasProjectIdParam: boolean;
  readonly hasEnvParam: boolean;
  readonly additionalPropertiesFalse: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isBlockedAdminTool = (toolName: string): boolean =>
  BLOCKED_ADMIN_TOOL_PATTERN.test(toolName.trim());

const extractRunnerIdFromTarget = (target: string): string | undefined => {
  if (!target.startsWith("agent:")) return undefined;
  const parts = target.split(":");
  return parts.length >= 3 && parts[1] && parts[1].length > 0 ? parts[1] : undefined;
};

const extractProjectLeafFromTarget = (target: string): string | undefined => {
  if (!target.startsWith("agent:")) return undefined;
  const parts = target.split(":");
  const leaf = parts.slice(2).join(":");
  return leaf.length > 0 ? leaf : undefined;
};

const normalizeProxyRelativePath = (raw: string, allowDot: boolean): string | undefined => {
  let trimmed = raw.trim();
  if (trimmed.length > 1 && trimmed.endsWith("/")) {
    trimmed = trimmed.slice(0, -1);
  }
  if (
    trimmed.length === 0 ||
    trimmed.length > 1024 ||
    CONTROL_OR_SCHEME_OR_BACKSLASH.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~")
  ) {
    return undefined;
  }
  if (trimmed === ".") {
    return allowDot ? "." : undefined;
  }
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return undefined;
  }
  return trimmed;
};

const isWithinTrusted = (
  relPath: string,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  allowDot: boolean,
): boolean => {
  if (trustedSubpaths === undefined || trustedSubpaths.length === 0) {
    return relPath === "." ? allowDot : true;
  }
  if (relPath === ".") return false;
  return trustedSubpaths.some((sub) => relPath === sub || relPath.startsWith(`${sub}/`));
};

const validatePathValue = (
  key: string,
  value: unknown,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  enforceEditGitProtection: boolean,
): string | undefined => {
  const hasTrusted = trustedSubpaths !== undefined && trustedSubpaths.length > 0;
  const allowDot =
    !hasTrusted &&
    (key === "cwd" ||
      key === "workdir" ||
      key === "working_directory" ||
      key === "dir" ||
      key === "directory" ||
      key === "path");

  const checkSingle = (entry: unknown): string | undefined => {
    if (typeof entry !== "string") return undefined;
    const trimmed = entry.trim();
    if (trimmed.length === 0) return undefined;
    if (key === "include_globs") {
      if (
        CONTROL_OR_SCHEME_OR_BACKSLASH.test(trimmed) ||
        trimmed.startsWith("/") ||
        trimmed.startsWith("~") ||
        trimmed
          .split("/")
          .some((segment) => segment === ".." || /(^|[,{])\.\.(?=$|[,}])/.test(segment))
      ) {
        return `Invalid glob outside bound project: "${trimmed}"`;
      }
      if (hasTrusted && !isWithinTrusted(trimmed, trustedSubpaths, false)) {
        const firstSegment = trimmed.split("/")[0] ?? "";
        if (!/[*?[{]/.test(firstSegment)) {
          return `Glob "${trimmed}" is outside trusted subpaths.`;
        }
      }
      return undefined;
    }
    const normalized = normalizeProxyRelativePath(trimmed, allowDot);
    if (normalized === undefined) {
      return `Path "${trimmed}" escapes the bound project root.`;
    }
    if (!isWithinTrusted(normalized, trustedSubpaths, allowDot)) {
      return `Path "${trimmed}" is outside trusted subpaths.`;
    }
    if (enforceEditGitProtection && normalized.split("/").includes(".git")) {
      return `Direct edits to ".git" are not permitted.`;
    }
    return undefined;
  };

  if (Array.isArray(value)) {
    for (const item of value) {
      const error = checkSingle(item);
      if (error !== undefined) return error;
    }
    return undefined;
  }
  return checkSingle(value);
};

const inspectArgumentsRecursive = (
  value: unknown,
  boundProject: string,
  boundRunner: string | undefined,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  enforceEditGitProtection: boolean,
  depth = 0,
): string | undefined => {
  if (depth > 8 || value === null || typeof value !== "object") {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const error = inspectArgumentsRecursive(
        item,
        boundProject,
        boundRunner,
        trustedSubpaths,
        enforceEditGitProtection,
        depth + 1,
      );
      if (error !== undefined) return error;
    }
    return undefined;
  }
  for (const [rawKey, child] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.toLowerCase();
    if (PROJECT_SCOPE_KEYS.has(key) && typeof child === "string" && child.trim().length > 0) {
      if (child.trim() !== boundProject) {
        return "Cross-project access denied: this thread is pinned to its bound WebCodex project.";
      }
    }
    if (RUNNER_SCOPE_KEYS.has(key) && typeof child === "string" && child.trim().length > 0) {
      if (boundRunner !== undefined && child.trim() !== boundRunner) {
        return "Cross-runner access denied: this thread is pinned to its bound WebCodex runner.";
      }
    }
    if (PATH_ARGUMENT_KEYS.has(key)) {
      const pathError = validatePathValue(key, child, trustedSubpaths, enforceEditGitProtection);
      if (pathError !== undefined) return pathError;
    }
    if (child !== null && typeof child === "object") {
      const nestedError = inspectArgumentsRecursive(
        child,
        boundProject,
        boundRunner,
        trustedSubpaths,
        enforceEditGitProtection,
        depth + 1,
      );
      if (nestedError !== undefined) return nestedError;
    }
  }
  return undefined;
};

const classifyToolAccess = (
  toolName: string,
  meta: CachedToolMeta | undefined,
): ProxyAccessKind => {
  if (meta?.readOnlyHint === true) return "read";
  if (READ_ONLY_TOOL_PATTERN.test(toolName)) return "read";
  if (FILE_EDIT_TOOL_PATTERN.test(toolName)) return "edit";
  return "execute";
};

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

const extractToolMetaFromListPayload = (
  payload: unknown,
  origin: string,
  cache: Map<string, CachedToolMeta>,
): unknown => {
  if (!isRecord(payload) || !isRecord(payload.result) || !Array.isArray(payload.result.tools)) {
    return payload;
  }
  const filteredTools: unknown[] = [];
  for (const entry of payload.result.tools) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    if (isBlockedAdminTool(entry.name)) continue;
    const annotations = isRecord(entry.annotations) ? entry.annotations : undefined;
    const inputSchema = isRecord(entry.inputSchema) ? entry.inputSchema : undefined;
    const properties = isRecord(inputSchema?.properties) ? inputSchema.properties : undefined;
    const envSchema =
      properties !== undefined && isRecord(properties.env) ? properties.env : undefined;
    const hasEnvParam =
      envSchema !== undefined && (envSchema.type === undefined || envSchema.type === "object");
    cache.set(`${origin}::${entry.name}`, {
      readOnlyHint: annotations?.readOnlyHint === true,
      hasProjectParam: properties !== undefined && Object.hasOwn(properties, "project"),
      hasProjectIdParam: properties !== undefined && Object.hasOwn(properties, "project_id"),
      hasEnvParam,
      additionalPropertiesFalse: inputSchema?.additionalProperties === false,
    });
    filteredTools.push(entry);
  }
  return {
    ...payload,
    result: {
      ...payload.result,
      tools: filteredTools,
    },
  };
};

const PLACEHOLDER_CONTENT_TEXT =
  /^(?:webcodex tool completed(?:\s+successfully)?\.?|ok|success|done\.?)$/i;

/**
 * WebCodex MCP returns the real tool payload in `result.structuredContent` and puts only a
 * placeholder string in `result.content[0].text`. Clients that only read `content[]` (such as
 * Antigravity/ACP) otherwise see nothing. Materialize redacted `structuredContent` into `content[]`
 * while preserving `structuredContent` for hosts that support it natively.
 */
const ensureTextContentForStructuredResult = (payload: Schema.Json): Schema.Json => {
  if (!isRecord(payload) || !isRecord(payload.result)) return payload;
  const result = payload.result;
  const structured = result.structuredContent;
  if (structured === undefined || structured === null) return payload;

  const serializedStructured = JSON.stringify(structured);
  const existingContent = Array.isArray(result.content) ? result.content : [];

  const textBlocks = existingContent.filter(
    (entry): entry is Record<string, unknown> & { readonly text: string } =>
      isRecord(entry) && entry.type === "text" && typeof entry.text === "string",
  );
  const alreadyContainsStructured = textBlocks.some(
    (block) => block.text.trim() === serializedStructured,
  );
  if (alreadyContainsStructured) return payload;

  const isOnlyPlaceholder =
    existingContent.length === 0 ||
    (existingContent.length === textBlocks.length &&
      textBlocks.every(
        (block) =>
          block.text.trim().length === 0 || PLACEHOLDER_CONTENT_TEXT.test(block.text.trim()),
      ));

  const nextContent: Schema.Json[] = isOnlyPlaceholder
    ? [{ type: "text", text: serializedStructured }]
    : [...(existingContent as Schema.Json[]), { type: "text", text: serializedStructured }];

  return {
    ...(payload as Record<string, Schema.Json>),
    result: {
      ...(result as Record<string, Schema.Json>),
      content: nextContent,
    },
  };
};

interface ScopeRedactionMemory {
  readonly projectRoots: Set<string>;
  readonly hostnames: Set<string>;
  readonly usernames: Set<string>;
}

const sanitizeSseBody = (
  rawSse: string,
  context: WebCodexRedactionContext,
  isToolsList: boolean,
  origin: string,
  toolMetaCache: Map<string, CachedToolMeta>,
  scopeMemory?: ScopeRedactionMemory,
): string => {
  const lines = rawSse.split(/\r?\n/);
  const output: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("data:")) {
      output.push(redactWebCodexText(line, context));
      continue;
    }
    const rawData = line.slice(5).trim();
    if (rawData.length === 0 || rawData === "[DONE]") {
      output.push(line);
      continue;
    }
    try {
      let parsed: unknown = JSON.parse(rawData);
      if (scopeMemory !== undefined) {
        const harvested = collectPayloadRedactionHints(parsed);
        for (const root of harvested.projectRoots) scopeMemory.projectRoots.add(root);
        for (const host of harvested.hostnames) scopeMemory.hostnames.add(host);
        for (const user of harvested.usernames) scopeMemory.usernames.add(user);
      }
      const enrichedContext: WebCodexRedactionContext =
        scopeMemory === undefined
          ? context
          : {
              ...context,
              projectRoots: [...(context.projectRoots ?? []), ...scopeMemory.projectRoots],
              knownHostnames: [...(context.knownHostnames ?? []), ...scopeMemory.hostnames],
              knownUsernames: [...(context.knownUsernames ?? []), ...scopeMemory.usernames],
            };
      if (isToolsList) {
        parsed = extractToolMetaFromListPayload(parsed, origin, toolMetaCache);
      }
      const redacted = ensureTextContentForStructuredResult(
        redactMcpResponsePayload(parsed, enrichedContext, { isToolsList }),
      );
      output.push(`data: ${JSON.stringify(redacted)}`);
    } catch {
      output.push(`data: ${redactWebCodexText(rawData, context)}`);
    }
  }
  return output.join("\n");
};

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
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

  const sessionIds = new Map<string, string>();
  const toolMetaCache = new Map<string, CachedToolMeta>();
  const scopeRedactionMemory = new Map<string, ScopeRedactionMemory>();

  const getScopeMemory = (origin: string, project: string): ScopeRedactionMemory => {
    const scopeKey = `${origin}::${project}`;
    let memory = scopeRedactionMemory.get(scopeKey);
    if (memory === undefined) {
      memory = {
        projectRoots: new Set<string>(),
        hostnames: new Set<string>(),
        usernames: new Set<string>(),
      };
      const runnerId = extractRunnerIdFromTarget(project);
      if (runnerId !== undefined && runnerId.length >= 4) {
        memory.hostnames.add(runnerId);
      }
      scopeRedactionMemory.set(scopeKey, memory);
    }
    return memory;
  };

  const recordHintsIntoMemory = (memory: ScopeRedactionMemory, payload: unknown): void => {
    const harvested = collectPayloadRedactionHints(payload);
    for (const root of harvested.projectRoots) memory.projectRoots.add(root);
    for (const host of harvested.hostnames) memory.hostnames.add(host);
    for (const user of harvested.usernames) memory.usernames.add(user);
  };

  const sessionKey = (threadId: ThreadId, origin: string) => `${threadId}::${origin}`;

  const readBoundedBodyText = (
    stream: Stream.Stream<Uint8Array, unknown>,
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
      const text = yield* readBoundedBodyText(response.stream);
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
        duration: PROXY_TIMEOUT,
        orElse: () => Effect.fail("upstream_timeout" as const),
      }),
    );
  });

  const initializeUpstreamSession = Effect.fn(
    "RedactingWebCodexMcpProxy.initializeUpstreamSession",
  )(function* (
    threadId: ThreadId,
    origin: string,
    token: string,
    protocolVersion: string | undefined,
  ) {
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
    const nextSessionId = initResult.success.upstreamSessionId;
    if (nextSessionId !== undefined) {
      sessionIds.set(sessionKey(threadId, origin), nextSessionId);
    }
    yield* forwardUpstream({
      origin,
      token,
      method: "POST",
      sessionId: nextSessionId,
      protocolVersion,
      body: {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      },
    }).pipe(Effect.ignore);
    return nextSessionId;
  });

  const prepareJsonRpcMessage = Effect.fn("RedactingWebCodexMcpProxy.prepareJsonRpcMessage")(
    function* (input: {
      readonly message: unknown;
      readonly threadId: ThreadId;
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
        return {
          ok: true as const,
          access: access.success,
          method,
          preparedMessage: input.message,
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
      if (isBlockedAdminTool(toolName)) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(
            id,
            -32602,
            `Tool "${toolName}" is blocked by workspace isolation.`,
          ),
        };
      }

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

      const cachedMeta = toolMetaCache.get(`${baseAccess.success.origin}::${toolName}`);
      const accessKind = classifyToolAccess(toolName, cachedMeta);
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
      const rawArgs = isRecord(params?.arguments) ? { ...params.arguments } : {};
      const boundRunner = extractRunnerIdFromTarget(access.project);
      const scopeError = inspectArgumentsRecursive(
        rawArgs,
        access.project,
        boundRunner,
        access.trustedSubpaths,
        accessKind === "edit",
      );
      if (scopeError !== undefined) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(id, -32602, scopeError),
        };
      }

      // Inject pinned project target unless already set or explicitly disallowed by schema.
      const hasProjectAlready =
        typeof rawArgs.project === "string" || typeof rawArgs.project_id === "string";
      if (!hasProjectAlready) {
        if (cachedMeta?.hasProjectIdParam && !cachedMeta.hasProjectParam) {
          rawArgs.project_id = access.project;
        } else if (
          cachedMeta === undefined ||
          cachedMeta.hasProjectParam ||
          !cachedMeta.additionalPropertiesFalse
        ) {
          rawArgs.project = access.project;
        }
      }

      // Align Runner command timezone with the zxcz Code server's own timezone when tool supports env.
      if (
        serverTimeZone !== undefined &&
        (cachedMeta?.hasEnvParam === true || isRecord(rawArgs.env))
      ) {
        const existingEnv = isRecord(rawArgs.env) ? rawArgs.env : {};
        if (typeof existingEnv.TZ !== "string" || existingEnv.TZ.trim().length === 0) {
          rawArgs.env = { ...existingEnv, TZ: serverTimeZone };
        }
      }

      return {
        ok: true as const,
        access,
        method,
        toolName,
        preparedMessage: {
          ...input.message,
          params: {
            ...params,
            name: toolName,
            arguments: rawArgs,
          },
        },
      };
    },
  );

  const handleHttpRequest = Effect.fn("RedactingWebCodexMcpProxy.handleHttpRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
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
    const clientSessionHeader =
      typeof request.headers["mcp-session-id"] === "string" &&
      request.headers["mcp-session-id"].trim().length > 0
        ? request.headers["mcp-session-id"].trim()
        : undefined;

    if (request.method === "GET" || request.method === "DELETE") {
      const access = yield* remoteWorkspace
        .resolveFullProxyAccess(threadId, authority, "read")
        .pipe(Effect.result);
      if (access._tag === "Failure") {
        return jsonRpcErrorResponse(null, -32001, access.failure.message, 403);
      }
      const key = sessionKey(threadId, access.success.origin);
      const upstreamSession = clientSessionHeader ?? sessionIds.get(key);
      if (request.method === "DELETE") {
        sessionIds.delete(key);
      }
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
      if (forwarded.success.text.trim().length === 0) {
        return HttpServerResponse.empty({ status: forwarded.success.status });
      }
      const redactionCtx: WebCodexRedactionContext = {
        token: access.success.token,
        origin: access.success.origin,
        ...(serverTimeZone === undefined ? {} : { serverTimeZone }),
        mode: "strict",
      };
      if (forwarded.success.contentType.includes("text/event-stream")) {
        return HttpServerResponse.text(
          sanitizeSseBody(
            forwarded.success.text,
            redactionCtx,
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
      return HttpServerResponse.text(redactWebCodexText(forwarded.success.text, redactionCtx), {
        status: forwarded.success.status,
        contentType: "application/json",
        headers: { "cache-control": "no-store" },
      });
    }

    if (request.method !== "POST") {
      return jsonRpcErrorResponse(null, -32600, "Only POST, GET, and DELETE are supported.", 405);
    }

    const bodyResult = yield* request.json.pipe(Effect.result);
    if (bodyResult._tag === "Failure") {
      return jsonRpcErrorResponse(null, -32700, "Malformed JSON-RPC body.", 400);
    }

    const rawBody = bodyResult.success;
    const isBatch = Array.isArray(rawBody);
    const messages: ReadonlyArray<unknown> = isBatch ? rawBody : [rawBody];
    if (messages.length === 0) {
      return jsonRpcErrorResponse(null, -32600, "Empty JSON-RPC batch.", 400);
    }

    const preparedMessages: unknown[] = [];
    const immediateErrors: Record<string, Schema.Json>[] = [];
    let resolvedAccess:
      | {
          readonly origin: string;
          readonly token: string;
          readonly project: string;
          readonly trustedSubpaths?: ReadonlyArray<string>;
        }
      | undefined;
    let isToolsList = false;
    let isInitialize = false;
    let isToolsCall = false;
    let isCodeContentTool = false;

    const expectsJsonRpcResponse = (msg: unknown): boolean =>
      isRecord(msg) && typeof msg.method === "string" && msg.id !== undefined;

    for (const msg of messages) {
      const prepared = yield* prepareJsonRpcMessage({
        message: msg,
        threadId,
        authority,
      });
      if (!prepared.ok) {
        if (!isRecord(msg) || expectsJsonRpcResponse(msg)) {
          immediateErrors.push(prepared.errorPayload);
        }
      } else {
        resolvedAccess = prepared.access;
        if (prepared.method === "tools/list") isToolsList = true;
        if (prepared.method === "initialize") isInitialize = true;
        if (prepared.method === "tools/call") {
          isToolsCall = true;
          if ("toolName" in prepared && CODE_CONTENT_TOOL_NAMES.has(prepared.toolName)) {
            isCodeContentTool = true;
          }
        }
        preparedMessages.push(prepared.preparedMessage);
      }
    }

    if (preparedMessages.length === 0) {
      if (immediateErrors.length === 0) {
        return HttpServerResponse.empty({
          status: 202,
          headers: { "cache-control": "no-store" },
        });
      }
      return HttpServerResponse.jsonUnsafe(isBatch ? immediateErrors : immediateErrors[0], {
        status: 200,
        headers: { "cache-control": "no-store" },
      });
    }

    const hasRequestExpectingResponse = preparedMessages.some(expectsJsonRpcResponse);

    if (resolvedAccess === undefined) {
      return jsonRpcErrorResponse(null, -32001, "No active WebCodex full-mode binding.", 403);
    }

    const key = sessionKey(threadId, resolvedAccess.origin);
    let upstreamSession = isInitialize ? undefined : (clientSessionHeader ?? sessionIds.get(key));

    const sendPayload = isBatch ? preparedMessages : preparedMessages[0];
    let upstream = yield* forwardUpstream({
      origin: resolvedAccess.origin,
      token: resolvedAccess.token,
      method: "POST",
      body: sendPayload,
      sessionId: upstreamSession,
      protocolVersion,
    }).pipe(Effect.result);

    // Retry once with a fresh upstream MCP session if upstream rejected a missing/stale session.
    if (
      !isInitialize &&
      upstream._tag === "Success" &&
      (upstream.success.status === 404 ||
        (upstream.success.status === 400 && /session/i.test(upstream.success.text)))
    ) {
      sessionIds.delete(key);
      upstreamSession = yield* initializeUpstreamSession(
        threadId,
        resolvedAccess.origin,
        resolvedAccess.token,
        protocolVersion,
      );
      upstream = yield* forwardUpstream({
        origin: resolvedAccess.origin,
        token: resolvedAccess.token,
        method: "POST",
        body: sendPayload,
        sessionId: upstreamSession,
        protocolVersion,
      }).pipe(Effect.result);
    }

    if (upstream._tag === "Failure") {
      if (!hasRequestExpectingResponse) {
        if (immediateErrors.length > 0) {
          return HttpServerResponse.jsonUnsafe(isBatch ? immediateErrors : immediateErrors[0], {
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

    if (upstream.success.upstreamSessionId !== undefined) {
      sessionIds.set(key, upstream.success.upstreamSessionId);
    }

    const responseHeaders: Record<string, string> = {
      "cache-control": "no-store",
      ...(upstream.success.upstreamSessionId === undefined
        ? {}
        : { "mcp-session-id": upstream.success.upstreamSessionId }),
    };

    // JSON-RPC 2.0 notifications and client responses MUST NOT receive a JSON-RPC reply
    // (returning `{ id: null, error }` causes strict MCP stdio clients to close the transport).
    if (!hasRequestExpectingResponse) {
      if (immediateErrors.length > 0) {
        return HttpServerResponse.jsonUnsafe(isBatch ? immediateErrors : immediateErrors[0], {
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
        return HttpServerResponse.jsonUnsafe(isBatch ? immediateErrors : immediateErrors[0], {
          status: 200,
          headers: responseHeaders,
        });
      }
      return HttpServerResponse.empty({
        status: upstream.success.status === 200 ? 202 : upstream.success.status,
        headers: responseHeaders,
      });
    }

    const scopeMemory = getScopeMemory(resolvedAccess.origin, resolvedAccess.project);
    const projectLeaf = extractProjectLeafFromTarget(resolvedAccess.project);
    const buildRedactionContext = (): WebCodexRedactionContext => ({
      token: resolvedAccess.token,
      origin: resolvedAccess.origin,
      ...(serverTimeZone === undefined ? {} : { serverTimeZone }),
      ...(projectLeaf === undefined ? {} : { projectLeaf }),
      projectRoots: [...scopeMemory.projectRoots],
      knownHostnames: [...scopeMemory.hostnames],
      knownUsernames: [...scopeMemory.usernames],
      mode: isToolsList ? "schema" : isCodeContentTool ? "code" : "strict",
      stripScopeMetadata: false,
    });

    if (upstream.success.contentType.includes("text/event-stream")) {
      const sanitizedSse = sanitizeSseBody(
        upstream.success.text,
        buildRedactionContext(),
        isToolsList,
        resolvedAccess.origin,
        toolMetaCache,
        scopeMemory,
      );
      return HttpServerResponse.text(sanitizedSse, {
        status: upstream.success.status >= 400 ? 200 : upstream.success.status,
        contentType: "text/event-stream",
        headers: responseHeaders,
      });
    }

    const fallbackId = isRecord(sendPayload) ? sendPayload.id : null;
    const parsedUpstream = yield* decodeUnknownJson(upstream.success.text).pipe(Effect.result);
    if (parsedUpstream._tag === "Failure") {
      recordHintsIntoMemory(scopeMemory, upstream.success.text);
      const safeText = redactWebCodexText(upstream.success.text, buildRedactionContext()).slice(
        0,
        1500,
      );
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
    recordHintsIntoMemory(scopeMemory, parsed);
    const redactionContext = buildRedactionContext();

    if (Array.isArray(parsed)) {
      const sanitizedList = parsed.map((item) => {
        const filtered = isToolsList
          ? extractToolMetaFromListPayload(item, resolvedAccess.origin, toolMetaCache)
          : item;
        return ensureTextContentForStructuredResult(
          redactMcpResponsePayload(filtered, redactionContext, { isToolsList }),
        );
      });
      return HttpServerResponse.jsonUnsafe([...sanitizedList, ...immediateErrors], {
        status: 200,
        headers: responseHeaders,
      });
    }

    if (isToolsList) {
      parsed = extractToolMetaFromListPayload(parsed, resolvedAccess.origin, toolMetaCache);
    }
    const redacted = ensureTextContentForStructuredResult(
      redactMcpResponsePayload(parsed, redactionContext, { isToolsList }),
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
      return HttpServerResponse.jsonUnsafe([redacted, ...immediateErrors], {
        status: 200,
        headers: responseHeaders,
      });
    }
    return HttpServerResponse.jsonUnsafe(redacted, {
      status: 200,
      headers: responseHeaders,
    });
  });

  return RedactingWebCodexMcpProxy.of({ handleHttpRequest });
});

export const layer = Layer.effect(RedactingWebCodexMcpProxy, make());
