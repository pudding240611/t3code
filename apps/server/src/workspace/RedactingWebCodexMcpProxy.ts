import {
  normalizeRemoteWorkspaceCapabilities,
  type ProviderInstanceId,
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
const MANIFEST_FETCH_TIMEOUT = "4 seconds";
const TRANSIENT_MANIFEST_NEGATIVE_TTL_MS = 30_000;
const CONTROL_OR_SCHEME_OR_BACKSLASH = /[\p{Cc}\\:]/u;

const PROMOTED_CODING_TOOLS = [
  "edit_project_files",
  "apply_patch",
  "get_git_status",
  "stop_job",
] as const;
type PromotedCodingToolName = (typeof PROMOTED_CODING_TOOLS)[number];
const PROMOTED_CODING_TOOL_SET = new Set<string>(PROMOTED_CODING_TOOLS);
const GATEWAY_FALLBACK_TOOLS = new Set<string>(["apply_patch", "get_git_status", "stop_job"]);
const MAX_TRACKED_TERMINAL_JOBS = 200;
const RUN_PROCESS_AUTO_WAIT_SECS = 20;
const RUN_PROCESS_AUTO_WAIT_TIMEOUT = "30 seconds";
const WEBCODEX_JOB_ID_PATTERN = /^wc_job_[A-Za-z0-9_-]+$/;
const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "failed",
  "stopped",
  "cancelled",
  "canceled",
  "timed_out",
  "timeout",
  "exited",
  "error",
]);
const REPO_WIDE_TOOLS_BLOCKED_WITH_TRUSTED_SUBPATHS = new Set<string>([
  "get_git_status",
  "work_on_project",
]);
// Tools whose optional path/cwd defaults to the repo root when omitted; under trustedSubpaths they
// must be scoped to a trusted subpath (auto-defaulted when only one exists, or explicitly required).
const TRUSTED_SUBPATH_DEFAULT_FIELD_BY_TOOL = new Map<string, "path" | "cwd">([
  ["read_project_overview", "path"],
  ["list_project_files", "path"],
  ["project_validate", "cwd"],
  ["project_build", "cwd"],
  ["run_process", "cwd"],
  ["run_shell", "cwd"],
  ["persistent_shell", "cwd"],
]);

const PROJECT_PARAM_SCHEMA_CONSTRAINTS = [
  "pattern",
  "enum",
  "const",
  "minLength",
  "maxLength",
  "format",
] as const;

const OPTIONAL_PROJECT_PARAM_DESCRIPTION =
  'Optional; automatically bound to this thread\'s workspace (omit or pass "workspace").';

const BLOCKED_ADMIN_TOOL_PATTERN =
  /^(?:register_project|unregister_project|remove_project|delete_project|create_project|update_project|list_projects|list_runners|ops_.*|admin_.*|pairing_.*|create_pairing.*|revoke_.*|create_token|delete_token|list_tokens|create_user|delete_user|manage_users|runner_tokens.*)$/i;

const READ_ONLY_TOOL_PATTERN =
  /^(?:read_|get_|list_|search_|find_|grep_|glob_|stat_|cat_|head_|tail_|view_|inspect_|review_|diff$|git_status|git_diff|git_log|git_show|git_branch$|observe_|wait_for_job_terminal$|job_status|project_info|list_files|file_tree|tree$|load_skill)/i;

const RUNNER_CLIENT_ID_TOOL_PATTERN =
  /^(?:observe_computer|control_computer|save_computer_snapshot|observe_browser|control_browser|plugin_tool)$/i;

const NO_PROJECT_INJECTION_TOOLS = new Set([
  "call_runtime_tool",
  "observe_jobs",
  "wait_for_job_terminal",
  "observe_computer",
  "control_computer",
  "save_computer_snapshot",
  "observe_browser",
  "control_browser",
  "get_runtime_status",
  "read_tool_manifest",
  "list_tools",
  "mcp_tool",
  "plugin_tool",
]);

const FILE_EDIT_TOOL_PATTERN =
  /^(?:edit_|write_|create_file|patch_|apply_patch|apply_diff|replace_|rename_|move_|delete_file|mkdir|update_file|insert_|append_file)/i;

const CODE_CONTENT_TOOL_NAMES = new Set([
  "read_files",
  "read_file",
  "get_file",
  "read_file_outline",
  "read_symbol",
  "search_project_texts",
  "review_changes",
]);

const PROJECT_SCOPE_KEYS = new Set([
  "project",
  "project_id",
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

const COMPUTER_TOOL_PATTERN = /^(?:observe_computer|control_computer|save_computer_snapshot)$/i;
const BROWSER_TOOL_PATTERN = /^(?:observe_browser|control_browser)$/i;
const PLUGIN_TOOL_PATTERN = /^plugin_tool$/i;
const LOCAL_MCP_TOOL_PATTERN = /^mcp_tool$/i;

type ExtendedCapabilityKey = keyof RemoteWorkspaceCapabilities;

const requiredExtendedCapabilityForTool = (toolName: string): ExtendedCapabilityKey | undefined => {
  const trimmed = toolName.trim();
  if (COMPUTER_TOOL_PATTERN.test(trimmed)) return "computerUse";
  if (BROWSER_TOOL_PATTERN.test(trimmed)) return "browser";
  if (PLUGIN_TOOL_PATTERN.test(trimmed)) return "plugins";
  if (LOCAL_MCP_TOOL_PATTERN.test(trimmed)) return "localMcp";
  return undefined;
};

const disabledCapabilityMessage = (capability: ExtendedCapabilityKey): string => {
  switch (capability) {
    case "computerUse":
      return 'Computer Use is disabled for this WebCodex project. Enable "Computer Use" in Project Settings → WebCodex remote workspace.';
    case "browser":
      return 'Browser automation is disabled for this WebCodex project. Enable "Browser automation" in Project Settings → WebCodex remote workspace.';
    case "plugins":
      return 'WebCodex Plugins are disabled for this project. Enable "Plugins" in Project Settings → WebCodex remote workspace.';
    case "localMcp":
      return 'Runner Local MCP is disabled for this project. Enable "Local MCP" in Project Settings → WebCodex remote workspace.';
  }
};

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

const PROJECT_ALIASES = new Set([
  "",
  "workspace",
  "/workspace",
  "[remote project]",
  "~p1",
  "current",
  "bound",
]);

const RUNNER_ALIASES = new Set([
  "",
  "workspace",
  "[remote runner]",
  "[redacted-host]",
  "current",
  "bound",
]);

const WEBCODEX_RESOURCE_URI_PREFIX = /^webcodex-resource:\/\/(project|file)\/([^/\s]+)([\s\S]*)$/;

const encodeProjectBase64Url = (boundProject: string): string =>
  Buffer.from(boundProject, "utf8").toString("base64url");

const decodeProjectBase64Segment = (segment: string): string | undefined => {
  try {
    const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = Buffer.from(normalized, "base64").toString("utf8");
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
};

const isAcceptedProjectAlias = (
  raw: string,
  boundProject: string,
  boundLeaf: string | undefined,
): boolean => {
  const trimmed = raw.trim();
  if (trimmed === boundProject) return true;
  if (PROJECT_ALIASES.has(trimmed.toLowerCase())) return true;
  if (boundLeaf !== undefined && trimmed === boundLeaf) return true;
  return false;
};

const isAcceptedRunnerAlias = (raw: string, boundRunner: string): boolean => {
  const trimmed = raw.trim();
  return trimmed === boundRunner || RUNNER_ALIASES.has(trimmed.toLowerCase());
};

const normalizeWorkspaceVirtualPathEntry = (entry: string): string => {
  const trimmed = entry.trim();
  if (trimmed === "/workspace" || trimmed === "/workspace/") {
    return ".";
  }
  if (trimmed.startsWith("/workspace/")) {
    return trimmed.slice("/workspace/".length);
  }
  return entry;
};

const normalizeWorkspaceVirtualPathValue = (value: unknown): unknown => {
  if (typeof value === "string") {
    return normalizeWorkspaceVirtualPathEntry(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      typeof item === "string" ? normalizeWorkspaceVirtualPathEntry(item) : item,
    );
  }
  return value;
};

const extractApplyPatchPaths = (patchText: string): Array<string> => {
  const paths: Array<string> = [];
  for (const line of patchText.split(/\r?\n/)) {
    const match = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/.exec(line);
    if (match?.[1]) {
      paths.push(match[1].trim());
    }
  }
  return paths;
};

const rewriteResourceUri = (
  rawUri: string,
  boundProject: string,
  boundLeaf: string | undefined,
  trustedSubpaths?: ReadonlyArray<string>,
): { readonly ok: true; readonly uri: string } | { readonly ok: false; readonly error: string } => {
  const trimmed = rawUri.trim();
  const match = WEBCODEX_RESOURCE_URI_PREFIX.exec(trimmed);
  if (!match) return { ok: true, uri: rawUri };
  const kind = match[1] ?? "project";
  const segment = match[2] ?? "";
  const rest = match[3] ?? "";
  const encodedBound = encodeProjectBase64Url(boundProject);
  const projectMatches =
    segment === encodedBound ||
    isAcceptedProjectAlias(segment, boundProject, boundLeaf) ||
    decodeProjectBase64Segment(segment) === boundProject;
  if (!projectMatches) {
    return {
      ok: false,
      error: "Cross-project access denied: this thread is pinned to its bound WebCodex project.",
    };
  }
  if (rest.length > 0) {
    const rawPathPart = rest.split(/[?#]/, 1)[0] ?? "";
    const rawSegments = rawPathPart.split("/").filter((s) => s.length > 0);
    for (const seg of rawSegments) {
      let decodedSeg = seg;
      try {
        decodedSeg = decodeURIComponent(seg);
      } catch {
        return { ok: false, error: `Invalid resource URI path encoding: "${rawUri}"` };
      }
      if (
        decodedSeg === ".." ||
        decodedSeg.includes("..") ||
        decodedSeg.includes("\\") ||
        decodedSeg.includes("/")
      ) {
        return { ok: false, error: `Resource URI "${rawUri}" escapes the bound project root.` };
      }
    }
    if (trustedSubpaths !== undefined && trustedSubpaths.length > 0 && rawSegments.length > 0) {
      // Strip optional resource kind prefix (e.g. `files/<relpath>`).
      const candidateSegments =
        rawSegments[0] === "files" && rawSegments.length > 1 ? rawSegments.slice(1) : rawSegments;
      const relPath = candidateSegments.map((seg) => decodeURIComponent(seg)).join("/");
      if (!isWithinTrusted(relPath, trustedSubpaths, false)) {
        return {
          ok: false,
          error: `Resource URI "${rawUri}" is outside trusted subpaths.`,
        };
      }
    }
  }
  return { ok: true, uri: `webcodex-resource://${kind}/${encodedBound}${rest}` };
};

const rewriteAndValidateArguments = (
  value: unknown,
  boundProject: string,
  boundRunner: string | undefined,
  boundLeaf: string | undefined,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  enforceEditGitProtection: boolean,
  enforceClientIdRunnerScope: boolean,
  depth = 0,
): string | undefined => {
  if (depth > 8 || value === null || typeof value !== "object") {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (
        typeof item === "string" &&
        (item.includes("webcodex-resource://project/") ||
          item.includes("webcodex-resource://file/"))
      ) {
        const rewritten = rewriteResourceUri(item, boundProject, boundLeaf, trustedSubpaths);
        if (!rewritten.ok) return rewritten.error;
        value[i] = rewritten.uri;
        continue;
      }
      const error = rewriteAndValidateArguments(
        item,
        boundProject,
        boundRunner,
        boundLeaf,
        trustedSubpaths,
        enforceEditGitProtection,
        enforceClientIdRunnerScope,
        depth + 1,
      );
      if (error !== undefined) return error;
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  for (const [rawKey, child] of Object.entries(obj)) {
    const key = rawKey.toLowerCase();
    if (PROJECT_SCOPE_KEYS.has(key) && typeof child === "string") {
      // Avoid rewriting empty `project: ""` deep inside free-form plugin/edit payloads.
      if (child.trim().length === 0 && depth > 1) {
        continue;
      }
      if (isAcceptedProjectAlias(child, boundProject, boundLeaf)) {
        obj[rawKey] = boundProject;
      } else {
        return "Cross-project access denied: this thread is pinned to its bound WebCodex project.";
      }
      continue;
    }
    if (key === "target" && typeof child === "string") {
      const trimmed = child.trim();
      if (/^agent:/i.test(trimmed)) {
        if (trimmed !== boundProject) {
          return "Cross-project access denied: this thread is pinned to its bound WebCodex project.";
        }
        continue;
      }
      if (
        trimmed === "workspace" ||
        trimmed === "/workspace" ||
        trimmed === "[remote project]" ||
        trimmed === "~p1"
      ) {
        obj[rawKey] = boundProject;
        continue;
      }
    }
    const isRunnerKey =
      RUNNER_SCOPE_KEYS.has(key) || (enforceClientIdRunnerScope && key === "client_id");
    if (isRunnerKey && typeof child === "string") {
      if (boundRunner !== undefined) {
        if (isAcceptedRunnerAlias(child, boundRunner)) {
          obj[rawKey] = boundRunner;
        } else {
          return "Cross-runner access denied: this thread is pinned to its bound WebCodex runner.";
        }
      }
      continue;
    }
    if (
      typeof child === "string" &&
      (child.includes("webcodex-resource://project/") ||
        child.includes("webcodex-resource://file/"))
    ) {
      const rewritten = rewriteResourceUri(child, boundProject, boundLeaf, trustedSubpaths);
      if (!rewritten.ok) return rewritten.error;
      obj[rawKey] = rewritten.uri;
      if (!PATH_ARGUMENT_KEYS.has(key)) {
        continue;
      }
    }
    if (PATH_ARGUMENT_KEYS.has(key)) {
      const normalizedChild = normalizeWorkspaceVirtualPathValue(obj[rawKey]);
      obj[rawKey] = normalizedChild;
      const pathError = validatePathValue(
        key,
        normalizedChild,
        trustedSubpaths,
        enforceEditGitProtection,
      );
      if (pathError !== undefined) return pathError;
    }
    if (enforceEditGitProtection && key === "patch" && typeof child === "string") {
      for (const patchPath of extractApplyPatchPaths(child)) {
        const normalizedPatchPath = normalizeWorkspaceVirtualPathEntry(patchPath);
        const patchPathError = validatePathValue(
          "path",
          normalizedPatchPath,
          trustedSubpaths,
          true,
        );
        if (patchPathError !== undefined) return patchPathError;
      }
    }
    if (child !== null && typeof child === "object") {
      const nestedError = rewriteAndValidateArguments(
        child,
        boundProject,
        boundRunner,
        boundLeaf,
        trustedSubpaths,
        enforceEditGitProtection,
        enforceClientIdRunnerScope,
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
  // Keep file-edit tools pinned to "edit" regardless of upstream readOnlyHint metadata
  // so .git protection and apply_patch path checks always run.
  if (FILE_EDIT_TOOL_PATTERN.test(toolName)) return "edit";
  if (meta?.readOnlyHint === true) return "read";
  if (READ_ONLY_TOOL_PATTERN.test(toolName)) return "read";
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

const makeProjectOptionalInInputSchema = (
  rawSchema: Record<string, unknown>,
): Record<string, unknown> => {
  const cloned = structuredClone(rawSchema);
  if (!isRecord(cloned.properties)) return cloned;
  const props = cloned.properties;
  const hasProject = Object.hasOwn(props, "project");
  const hasProjectId = Object.hasOwn(props, "project_id");
  if (!hasProject && !hasProjectId) return cloned;

  if (Array.isArray(cloned.required)) {
    const filteredRequired = cloned.required.filter(
      (field) => field !== "project" && field !== "project_id",
    );
    if (filteredRequired.length === 0) {
      delete cloned.required;
    } else {
      cloned.required = filteredRequired;
    }
  }

  for (const key of ["project", "project_id"] as const) {
    const fieldSchema = props[key];
    if (!isRecord(fieldSchema)) continue;
    for (const constraint of PROJECT_PARAM_SCHEMA_CONSTRAINTS) {
      delete fieldSchema[constraint];
    }
    fieldSchema.description = OPTIONAL_PROJECT_PARAM_DESCRIPTION;
  }
  return cloned;
};

const SAFE_INTEGER_SCHEMA_BOUNDS: Record<string, number> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

const isNullJsonSchema = (value: unknown): boolean =>
  isRecord(value) && value.type === "null" && Object.keys(value).length === 1;

const resolveLocalSchemaRef = (
  ref: string,
  defs: Record<string, unknown>,
  seenRefs: ReadonlySet<string>,
): unknown => {
  if (seenRefs.has(ref)) return undefined;
  const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref);
  if (!match?.[1]) return undefined;
  const key = match[1].replace(/~1/g, "/").replace(/~0/g, "~");
  return Object.hasOwn(defs, key) ? defs[key] : undefined;
};

const unionTagValue = (branch: Record<string, unknown>, key: string): string | undefined => {
  const props = isRecord(branch.properties) ? branch.properties : undefined;
  const prop = props !== undefined && isRecord(props[key]) ? props[key] : undefined;
  if (prop === undefined) return undefined;
  if (typeof prop.const === "string") return prop.const;
  if (Array.isArray(prop.enum) && prop.enum.length === 1 && typeof prop.enum[0] === "string") {
    return prop.enum[0];
  }
  return undefined;
};

const hasPatternProperties = (schema: Record<string, unknown>): boolean =>
  isRecord(schema.patternProperties) && Object.keys(schema.patternProperties).length > 0;

const strictlyForbidsExtraKeys = (schema: Record<string, unknown>): boolean =>
  schema.additionalProperties === false && !hasPatternProperties(schema);

const mergeSharedUnionPropertySchema = (
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> => {
  if (JSON.stringify(existing) === JSON.stringify(incoming)) {
    return existing;
  }
  const sharedDescription =
    typeof existing.description === "string"
      ? existing.description
      : typeof incoming.description === "string"
        ? incoming.description
        : undefined;
  const descriptionField =
    sharedDescription !== undefined ? { description: sharedDescription } : {};
  if (depth > 8) {
    // At the recursion cap, drop array/object structure instead of fabricating a mismatched items type.
    if (
      typeof existing.type === "string" &&
      existing.type === incoming.type &&
      existing.type !== "array"
    ) {
      return {
        type: existing.type,
        ...descriptionField,
      };
    }
    return descriptionField;
  }
  if (
    existing.type === "string" &&
    incoming.type === "string" &&
    Array.isArray(existing.enum) &&
    Array.isArray(incoming.enum)
  ) {
    return {
      type: "string",
      enum: [...new Set([...existing.enum, ...incoming.enum])],
      ...descriptionField,
    };
  }
  if (existing.type === "array" && incoming.type === "array") {
    let mergedItems: Record<string, unknown>;
    if (isRecord(existing.items) && isRecord(incoming.items)) {
      const candidate = mergeSharedUnionPropertySchema(existing.items, incoming.items, depth + 1);
      mergedItems =
        typeof candidate.type === "string" || Array.isArray(candidate.anyOf)
          ? candidate
          : { anyOf: [existing.items, incoming.items] };
    } else if (isRecord(existing.items)) {
      mergedItems = {};
    } else if (isRecord(incoming.items)) {
      mergedItems = {};
    } else {
      mergedItems = {};
    }
    return {
      type: "array",
      items: mergedItems,
      ...descriptionField,
    };
  }
  if (
    existing.type === "object" &&
    incoming.type === "object" &&
    isRecord(existing.properties) &&
    isRecord(incoming.properties)
  ) {
    const mergedObject = mergeObjectUnionBranches([existing, incoming], depth + 1);
    if (mergedObject !== undefined) {
      return { ...mergedObject, ...descriptionField };
    }
  }
  if (typeof existing.type === "string" && existing.type === incoming.type) {
    // Same base type across branches, but different constraints: drop branch-specific
    // constraints (enum, pattern, min/max) so valid inputs for later branches are not rejected.
    return {
      type: existing.type,
      ...descriptionField,
    };
  }
  // Different types across branches: relax to avoid rejecting valid inputs from later branches.
  return descriptionField;
};

const mergeObjectUnionBranches = (
  branches: ReadonlyArray<unknown>,
  depth = 0,
): Record<string, unknown> | undefined => {
  if (depth > 8) return undefined;
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (
      branch,
    ): branch is Record<string, unknown> & { readonly properties: Record<string, unknown> } =>
      isRecord(branch) &&
      (branch.type === "object" || branch.type === undefined) &&
      isRecord(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;

  const firstKeys = Object.keys(objects[0]!.properties);
  const tagKey = firstKeys.find((key) => {
    const values = objects.map((obj) => unionTagValue(obj, key));
    return (
      values.every((val): val is string => val !== undefined) &&
      new Set(values).size === values.length
    );
  });

  const mergedProps: Record<string, unknown> = {};
  if (tagKey !== undefined) {
    mergedProps[tagKey] = {
      type: "string",
      enum: objects.map((obj) => unionTagValue(obj, tagKey)!),
    };
  }
  const allPropNames = new Set<string>();
  for (const obj of objects) {
    for (const propName of Object.keys(obj.properties)) {
      if (propName !== tagKey) allPropNames.add(propName);
    }
  }
  for (const propName of allPropNames) {
    const declaring: Array<unknown> = [];
    let allOmittingForbidExtra = true;
    for (const obj of objects) {
      if (Object.hasOwn(obj.properties, propName)) {
        declaring.push(obj.properties[propName]);
      } else if (!strictlyForbidsExtraKeys(obj)) {
        allOmittingForbidExtra = false;
      }
    }
    if (!allOmittingForbidExtra) {
      // A sibling branch omits this key without forbidding extra keys, so it accepts any value.
      const firstDesc = declaring.find(
        (entry): entry is Record<string, unknown> =>
          isRecord(entry) && typeof entry.description === "string",
      )?.description;
      mergedProps[propName] = typeof firstDesc === "string" ? { description: firstDesc } : {};
      continue;
    }
    let merged: unknown = declaring[0];
    for (let i = 1; i < declaring.length; i += 1) {
      const next = declaring[i];
      merged =
        isRecord(merged) && isRecord(next)
          ? mergeSharedUnionPropertySchema(merged, next, depth + 1)
          : {};
    }
    mergedProps[propName] = merged;
  }

  const requiredLists = objects.map((obj) =>
    Array.isArray(obj.required)
      ? obj.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const [firstRequired = [], ...otherRequired] = requiredLists;
  const finalRequired = firstRequired.filter((name) =>
    otherRequired.every((list) => list.includes(name)),
  );

  return {
    type: "object",
    properties: mergedProps,
    ...(finalRequired.length > 0 ? { required: finalRequired } : {}),
  };
};

// Normalize JSON Schemas (oneOf/anyOf unions, $ref/$defs, const, non-string enums) so strict
// MCP clients such as Gemini/Antigravity do not silently drop promoted tools like edit_project_files.
const sanitizeMcpToolInputSchema = (
  rawSchema: Record<string, unknown>,
): Record<string, unknown> => {
  const defs: Record<string, unknown> = {
    ...(isRecord(rawSchema.definitions) ? rawSchema.definitions : {}),
    ...(isRecord(rawSchema.$defs) ? rawSchema.$defs : {}),
  };

  const sanitizeArrayItems = (
    rawItems: unknown,
    rawAdditionalItems: unknown,
    seenRefs: ReadonlySet<string>,
    depth: number,
  ): { readonly items: Record<string, unknown>; readonly emptyOnly?: true } => {
    if (rawItems === false) {
      return { items: {}, emptyOnly: true };
    }
    if (isRecord(rawItems)) {
      const transformed = transform(rawItems, false, seenRefs, depth + 1);
      if (transformed === false) {
        return { items: {}, emptyOnly: true };
      }
      if (isRecord(transformed)) {
        return { items: transformed };
      }
      return { items: {} };
    }
    if (Array.isArray(rawItems)) {
      const resolvedAdditional =
        rawAdditionalItems === undefined
          ? undefined
          : transform(rawAdditionalItems, false, seenRefs, depth + 1);
      // Open tuples (additionalItems omitted or resolving to true) permit arbitrary trailing elements.
      if (resolvedAdditional === undefined || resolvedAdditional === true) {
        return { items: {} };
      }
      const resolvedEntries = rawItems.map((entry) => transform(entry, false, seenRefs, depth + 1));
      if (isRecord(resolvedAdditional)) {
        resolvedEntries.push(resolvedAdditional);
      }
      if (resolvedEntries.some((entry) => entry === true)) {
        return { items: {} };
      }
      const transformed = resolvedEntries.filter((entry): entry is Record<string, unknown> =>
        isRecord(entry),
      );
      const deduped: Array<Record<string, unknown>> = [];
      const seen = new Set<string>();
      for (const entry of transformed) {
        const key = JSON.stringify(entry);
        if (!seen.has(key)) {
          seen.add(key);
          deduped.push(entry);
        }
      }
      if (deduped.length === 0) {
        return resolvedAdditional === false ? { items: {}, emptyOnly: true } : { items: {} };
      }
      if (deduped.length === 1) return { items: deduped[0]! };
      return { items: { anyOf: deduped } };
    }
    return { items: {} };
  };

  const transform = (
    node: unknown,
    optional: boolean,
    seenRefs: ReadonlySet<string>,
    depth: number,
  ): unknown => {
    if (depth > 16) return { type: "object" };
    if (Array.isArray(node)) {
      return node.map((item) => transform(item, false, seenRefs, depth + 1));
    }
    if (!isRecord(node)) return node;

    if (typeof node.$ref === "string") {
      const target = resolveLocalSchemaRef(node.$ref, defs, seenRefs);
      if (target !== undefined) {
        const nextSeen = new Set(seenRefs);
        nextSeen.add(node.$ref);
        const resolved = transform(target, optional, nextSeen, depth + 1);
        if (isRecord(resolved)) {
          const description =
            typeof node.description === "string" ? node.description : resolved.description;
          return description !== undefined ? { ...resolved, description } : resolved;
        }
        return resolved;
      }
      return { type: "object" };
    }

    const requiredSet = new Set(
      Array.isArray(node.required)
        ? node.required.filter((entry): entry is string => typeof entry === "string")
        : [],
    );

    let out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === "$defs" || key === "definitions" || key === "$schema" || key === "$id") {
        continue;
      }
      if (key === "additionalProperties" && value === true) continue;
      if (SAFE_INTEGER_SCHEMA_BOUNDS[key] === value) continue;
      if (
        key === "enum" &&
        Array.isArray(value) &&
        value.some((item) => typeof item !== "string")
      ) {
        continue;
      }
      if (key === "const") {
        if (typeof value === "string") {
          out.type = "string";
          out.enum = [value];
        }
        continue;
      }
      if (key === "type" && Array.isArray(value)) {
        const hasNull = value.includes("null");
        const nonNullTypes = value.filter(
          (entry): entry is string => typeof entry === "string" && entry !== "null",
        );
        const keptTypes = !optional && hasNull ? [...nonNullTypes, "null"] : nonNullTypes;
        if (keptTypes.length === 1) {
          out.type = keptTypes[0];
        } else if (keptTypes.length > 1) {
          out.anyOf = keptTypes.map((branchType) => {
            if (branchType !== "array") {
              return { type: branchType };
            }
            const normalizedItems = sanitizeArrayItems(
              node.items,
              node.additionalItems,
              seenRefs,
              depth,
            );
            return {
              type: "array",
              items: normalizedItems.items,
              ...(normalizedItems.emptyOnly ? { maxItems: 0 } : {}),
            };
          });
        }
        continue;
      }
      if (key === "properties" && isRecord(value)) {
        const nextProps: Record<string, unknown> = {};
        for (const [propName, propVal] of Object.entries(value)) {
          if (propName === "_wc") continue;
          nextProps[propName] = transform(propVal, !requiredSet.has(propName), seenRefs, depth + 1);
        }
        out.properties = nextProps;
        continue;
      }
      if (key === "required" && Array.isArray(value)) {
        const filtered = value.filter(
          (entry): entry is string => typeof entry === "string" && entry !== "_wc",
        );
        if (filtered.length > 0) {
          out.required = filtered;
        }
        continue;
      }
      out[key] = transform(value, false, seenRefs, depth + 1);
    }

    if (Array.isArray(node.type) && Array.isArray(out.anyOf)) {
      delete out.items;
      delete out.additionalItems;
    }

    const unionKey = Array.isArray(out.oneOf)
      ? "oneOf"
      : Array.isArray(out.anyOf)
        ? "anyOf"
        : undefined;
    if (unionKey !== undefined) {
      const rawBranches = out[unionKey] as ReadonlyArray<unknown>;
      const flattened = rawBranches
        .flatMap((branch) => {
          if (isRecord(branch) && Array.isArray(branch.oneOf)) return branch.oneOf;
          if (isRecord(branch) && Array.isArray(branch.anyOf)) return branch.anyOf;
          return [branch];
        })
        .filter((branch) => !(optional && isNullJsonSchema(branch)));
      const { oneOf: _oneOf, anyOf: _anyOf, ...rest } = out;
      const merged = flattened.length === 1 ? flattened[0] : mergeObjectUnionBranches(flattened);
      if (isRecord(merged)) {
        const mergedProperties =
          isRecord(merged.properties) && isRecord(rest.properties)
            ? { ...merged.properties, ...rest.properties }
            : undefined;
        out = {
          ...merged,
          ...rest,
          ...(mergedProperties !== undefined ? { properties: mergedProperties } : {}),
        };
      } else if (flattened.length > 1) {
        // Preserve multi-type non-object unions (e.g. string | string[]) instead of dropping branches.
        out = { ...rest, anyOf: flattened };
      } else if (flattened.length === 1 && isRecord(flattened[0])) {
        out = { ...flattened[0], ...rest };
      } else {
        out = { ...rest, type: "string" };
      }
    }

    if (out.type === "array" && !isRecord(out.items)) {
      // Gemini FunctionDeclaration requires every array schema to declare a Schema object for items.
      const normalizedItems = sanitizeArrayItems(node.items, node.additionalItems, seenRefs, depth);
      out.items = normalizedItems.items;
      if (normalizedItems.emptyOnly) {
        out.maxItems = 0;
      }
      delete out.additionalItems;
    }

    return out;
  };

  const sanitized = transform(rawSchema, false, new Set<string>(), 0);
  const root = isRecord(sanitized) ? sanitized : { type: "object", properties: {} };
  if (typeof root.type !== "string") {
    root.type = "object";
  }
  if (!isRecord(root.properties)) {
    root.properties = {};
  }
  return root;
};

const normalizePromotedToolFromManifest = (
  toolName: PromotedCodingToolName,
  manifest: Record<string, unknown>,
): Record<string, unknown> | null => {
  const rawSchema = isRecord(manifest.input_schema)
    ? manifest.input_schema
    : isRecord(manifest.inputSchema)
      ? manifest.inputSchema
      : undefined;
  if (rawSchema === undefined) return null;

  const inputSchema = sanitizeMcpToolInputSchema(structuredClone(rawSchema));

  const description =
    typeof manifest.description === "string" && manifest.description.trim().length > 0
      ? manifest.description.trim()
      : `Invoke WebCodex ${toolName} tool.`;

  const annotations =
    toolName === "get_git_status"
      ? { readOnlyHint: true }
      : { readOnlyHint: false, destructiveHint: true };

  return {
    name: toolName,
    description,
    inputSchema,
    annotations,
  };
};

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
        payloads.push(JSON.parse(rawData));
      } catch {
        // Ignore malformed SSE event payload.
      }
    }
    return payloads;
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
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

const extractManifestObjectFromToolResult = (
  payload: unknown,
): Record<string, unknown> | undefined => {
  if (!isRecord(payload) || payload.error !== undefined || !isRecord(payload.result)) {
    return undefined;
  }
  if (payload.result.isError === true) return undefined;

  const structured = isRecord(payload.result.structuredContent)
    ? payload.result.structuredContent
    : undefined;
  if (structured !== undefined) {
    if (structured.success === false) return undefined;
    if (isRecord(structured.output)) return structured.output;
    if (isRecord(structured.input_schema) || isRecord(structured.inputSchema)) return structured;
  }

  if (Array.isArray(payload.result.content)) {
    for (const block of payload.result.content) {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(block.text);
        if (!isRecord(parsed)) continue;
        if (parsed.success === false) return undefined;
        if (isRecord(parsed.output)) return parsed.output;
        if (isRecord(parsed.input_schema) || isRecord(parsed.inputSchema)) return parsed;
      } catch {
        // Ignore non-JSON text blocks.
      }
    }
  }
  return undefined;
};

const collectMissingPromotedToolsFromPayload = (
  payload: unknown,
  trustedSubpaths: ReadonlyArray<string> | undefined,
): Array<PromotedCodingToolName> => {
  if (!isRecord(payload) || !isRecord(payload.result) || !Array.isArray(payload.result.tools)) {
    return [];
  }
  const nativeNames = new Set<string>();
  for (const entry of payload.result.tools) {
    if (isRecord(entry) && typeof entry.name === "string") {
      nativeNames.add(entry.name);
    }
  }
  if (!nativeNames.has("call_runtime_tool") || !nativeNames.has("read_tool_manifest")) {
    return [];
  }
  const hasTrustedSubpaths = trustedSubpaths !== undefined && trustedSubpaths.length > 0;
  return PROMOTED_CODING_TOOLS.filter((name) => {
    if (nativeNames.has(name)) return false;
    if (hasTrustedSubpaths && REPO_WIDE_TOOLS_BLOCKED_WITH_TRUSTED_SUBPATHS.has(name)) {
      return false;
    }
    return true;
  });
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
  if (!isRecord(payload) || !isRecord(payload.result) || !Array.isArray(payload.result.tools)) {
    return payload;
  }
  const normalizedCaps = normalizeRemoteWorkspaceCapabilities(capabilities);
  const hasTrustedSubpaths =
    options?.trustedSubpaths !== undefined && options.trustedSubpaths.length > 0;

  // Record raw upstream native tools before admin/capability filtering so call forwarding
  // accurately distinguishes native top-level tools from promoted runtime-gateway tools.
  const nativeNames = new Set<string>();
  for (const entry of payload.result.tools) {
    if (isRecord(entry) && typeof entry.name === "string") {
      nativeNames.add(entry.name);
    }
  }
  options?.nativeToolsByOrigin?.set(origin, nativeNames);

  const filteredTools: unknown[] = [];
  const emittedNames = new Set<string>();

  const resolveTypedLocalSchemaRef = (
    ref: string,
    rawRoot: Record<string, unknown>,
    seenRefs: ReadonlySet<string>,
  ): unknown => {
    if (seenRefs.has(ref)) return undefined;
    const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
    if (!match?.[1] || !match[2]) return undefined;
    const container = rawRoot[match[1]];
    if (!isRecord(container)) return undefined;
    const key = match[2].replace(/~1/g, "/").replace(/~0/g, "~");
    return Object.hasOwn(container, key) ? container[key] : undefined;
  };

  const upstreamSchemaAcceptsEnvObject = (
    schema: unknown,
    rawRoot: Record<string, unknown>,
    seenRefs: ReadonlySet<string>,
    depth = 0,
  ): boolean => {
    if (depth > 8 || !isRecord(schema)) return false;
    // Sibling `type` constrains all keywords conjunctively: if present and excluding "object", reject.
    const explicitTypeAllowsObject =
      schema.type === undefined
        ? undefined
        : schema.type === "object" ||
          (Array.isArray(schema.type) && schema.type.includes("object"));
    if (explicitTypeAllowsObject === false) {
      return false;
    }
    if (schema.additionalProperties === false) {
      return false;
    }
    if (typeof schema.$ref === "string") {
      const target = resolveTypedLocalSchemaRef(schema.$ref, rawRoot, seenRefs);
      if (target === undefined) return false;
      const nextSeen = new Set(seenRefs);
      nextSeen.add(schema.$ref);
      return upstreamSchemaAcceptsEnvObject(target, rawRoot, nextSeen, depth + 1);
    }
    const union = Array.isArray(schema.anyOf)
      ? schema.anyOf
      : Array.isArray(schema.oneOf)
        ? schema.oneOf
        : undefined;
    if (union !== undefined) {
      return union.some((branch) =>
        upstreamSchemaAcceptsEnvObject(branch, rawRoot, seenRefs, depth + 1),
      );
    }
    if (explicitTypeAllowsObject === true) return true;
    return isRecord(schema.properties) || schema.additionalProperties !== undefined;
  };

  const processToolEntry = (entry: Record<string, unknown>, name: string): void => {
    const annotations = isRecord(entry.annotations) ? entry.annotations : undefined;
    const inputSchema = isRecord(entry.inputSchema) ? entry.inputSchema : undefined;
    const rawProps = isRecord(inputSchema?.properties) ? inputSchema.properties : undefined;
    const rawEnvSchema = rawProps !== undefined ? rawProps.env : undefined;
    const hasEnvParam =
      inputSchema !== undefined &&
      upstreamSchemaAcceptsEnvObject(rawEnvSchema, inputSchema, new Set<string>());
    const sanitizedSchema =
      inputSchema !== undefined ? sanitizeMcpToolInputSchema(inputSchema) : undefined;
    const properties = isRecord(sanitizedSchema?.properties)
      ? sanitizedSchema.properties
      : rawProps;
    const hasProjectParam = properties !== undefined && Object.hasOwn(properties, "project");
    const hasProjectIdParam = properties !== undefined && Object.hasOwn(properties, "project_id");
    cache.set(`${origin}::${name}`, {
      readOnlyHint: annotations?.readOnlyHint === true,
      hasProjectParam,
      hasProjectIdParam,
      hasEnvParam,
      additionalPropertiesFalse: inputSchema?.additionalProperties === false,
    });
    const exposedEntry =
      sanitizedSchema !== undefined
        ? {
            ...entry,
            inputSchema:
              !NO_PROJECT_INJECTION_TOOLS.has(name) && (hasProjectParam || hasProjectIdParam)
                ? makeProjectOptionalInInputSchema(sanitizedSchema)
                : sanitizedSchema,
          }
        : entry;
    emittedNames.add(name);
    filteredTools.push(exposedEntry);
  };

  for (const entry of payload.result.tools) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    if (isBlockedAdminTool(entry.name)) continue;
    const requiredCap = requiredExtendedCapabilityForTool(entry.name);
    if (requiredCap !== undefined && !normalizedCaps[requiredCap]) continue;
    if (
      hasTrustedSubpaths &&
      REPO_WIDE_TOOLS_BLOCKED_WITH_TRUSTED_SUBPATHS.has(entry.name.toLowerCase())
    ) {
      continue;
    }
    processToolEntry(entry, entry.name);
  }

  if (options?.promotedTools !== undefined) {
    for (const promoted of options.promotedTools) {
      if (!isRecord(promoted) || typeof promoted.name !== "string") continue;
      if (nativeNames.has(promoted.name) || emittedNames.has(promoted.name)) continue;
      if (isBlockedAdminTool(promoted.name)) continue;
      if (
        hasTrustedSubpaths &&
        REPO_WIDE_TOOLS_BLOCKED_WITH_TRUSTED_SUBPATHS.has(promoted.name.toLowerCase())
      ) {
        continue;
      }
      processToolEntry(promoted, promoted.name);
    }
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

const LARGE_BINARY_FIELD_KEYS = new Set([
  "data",
  "blob",
  "screenshot",
  "image",
  "image_base64",
  "png_base64",
  "jpeg_base64",
]);

const compactStructuredForTextSummary = (value: unknown, depth = 0): unknown => {
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => compactStructuredForTextSummary(item, depth + 1));
  }
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (
      typeof child === "string" &&
      child.length > 4096 &&
      LARGE_BINARY_FIELD_KEYS.has(key.toLowerCase())
    ) {
      next[key] = `[binary omitted: ${child.length} chars]`;
      continue;
    }
    next[key] = compactStructuredForTextSummary(child, depth + 1);
  }
  return next;
};

const isRedundantStructuredTextBlock = (
  text: string,
  structured: unknown,
  serializedStructured: string,
): boolean => {
  const trimmed = text.trim();
  if (trimmed.length === 0 || PLACEHOLDER_CONTENT_TEXT.test(trimmed)) return true;
  if (trimmed === serializedStructured) return true;
  if (!isRecord(structured)) return false;

  // Avoid duplicating WebCodex JSON summaries ONLY when every key in the parsed JSON block
  // matches an identical value already present in structuredContent (or structuredContent.output).
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const entries = Object.entries(parsed);
        const structuredOut = isRecord(structured.output) ? structured.output : undefined;
        const isSubsetOf = (target: Record<string, unknown> | undefined): boolean =>
          target !== undefined &&
          entries.length > 0 &&
          entries.every(
            ([k, v]) => Object.hasOwn(target, k) && JSON.stringify(target[k]) === JSON.stringify(v),
          );
        if (isSubsetOf(structured) || isSubsetOf(structuredOut)) {
          return true;
        }
      }
    } catch {
      // Fall through to substring checks for non-JSON text blocks.
    }
  }

  const errorText = typeof structured.error === "string" ? structured.error.trim() : "";
  if (errorText.length > 0 && trimmed === errorText) {
    return true;
  }
  const outputObj = isRecord(structured.output) ? structured.output : undefined;
  const stdoutTail = typeof outputObj?.stdout_tail === "string" ? outputObj.stdout_tail.trim() : "";
  const stderrTail = typeof outputObj?.stderr_tail === "string" ? outputObj.stderr_tail.trim() : "";
  if (stdoutTail.length > 0 && trimmed === stdoutTail) {
    return true;
  }
  if (stderrTail.length > 0 && trimmed === stderrTail) {
    return true;
  }
  // WebCodex formats non-zero command failures as `<error>\n\nstderr_tail:\n<stderr_tail>`
  // (and/or `stdout_tail:\n<stdout_tail>`). Drop the summary ONLY when every section matches its
  // exact corresponding structured field, preserving stream attribution and repeated lines.
  const normalizeBlock = (value: string): string => value.replace(/\r\n/g, "\n").trim();
  const normError = normalizeBlock(errorText);
  const normStdout = normalizeBlock(stdoutTail);
  const normStderr = normalizeBlock(stderrTail);
  if (normError.length > 0 || normStdout.length > 0 || normStderr.length > 0) {
    const headerPattern = /^(stdout_tail|stderr_tail|stdout|stderr|error):$/i;
    const rawLines = normalizeBlock(trimmed).split("\n");
    const sections: Array<{ readonly kind: string; readonly lines: Array<string> }> = [];
    let currentKind = "preamble";
    let currentLines: Array<string> = [];
    let sawSectionHeader = false;
    for (const line of rawLines) {
      const headerMatch = headerPattern.exec(line.trim());
      if (headerMatch?.[1] !== undefined) {
        if (currentKind !== "preamble" || currentLines.some((entry) => entry.trim().length > 0)) {
          sections.push({ kind: currentKind, lines: currentLines });
        }
        sawSectionHeader = true;
        currentKind = headerMatch[1].toLowerCase();
        currentLines = [];
      } else {
        currentLines.push(line);
      }
    }
    if (currentKind !== "preamble" || currentLines.some((entry) => entry.trim().length > 0)) {
      sections.push({ kind: currentKind, lines: currentLines });
    }
    if (sawSectionHeader && sections.length > 0) {
      const seenSlots = new Set<"error" | "stdout" | "stderr">();
      const matchesUniqueSlot = (kind: string, body: string): boolean => {
        if (kind === "preamble" || kind === "error") {
          if (seenSlots.has("error") || normError.length === 0 || body !== normError) return false;
          seenSlots.add("error");
          return true;
        }
        if (kind === "stdout_tail" || kind === "stdout") {
          if (seenSlots.has("stdout") || normStdout.length === 0 || body !== normStdout) {
            return false;
          }
          seenSlots.add("stdout");
          return true;
        }
        if (kind === "stderr_tail" || kind === "stderr") {
          if (seenSlots.has("stderr") || normStderr.length === 0 || body !== normStderr) {
            return false;
          }
          seenSlots.add("stderr");
          return true;
        }
        return false;
      };
      if (
        sections.every((section) =>
          matchesUniqueSlot(section.kind, section.lines.join("\n").trim()),
        )
      ) {
        return true;
      }
    }
  }
  return false;
};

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

  const serializedStructured = JSON.stringify(compactStructuredForTextSummary(structured));
  const existingContent = Array.isArray(result.content) ? result.content : [];

  const textBlocks = existingContent.filter(
    (entry): entry is Record<string, unknown> & { readonly text: string } =>
      isRecord(entry) && entry.type === "text" && typeof entry.text === "string",
  );
  const alreadyContainsStructured = textBlocks.some(
    (block) => block.text.trim() === serializedStructured,
  );
  if (alreadyContainsStructured) {
    const deduped = (existingContent as Schema.Json[]).filter(
      (entry) =>
        !(
          isRecord(entry) &&
          entry.type === "text" &&
          typeof entry.text === "string" &&
          entry.text.trim() !== serializedStructured &&
          isRedundantStructuredTextBlock(entry.text, structured, serializedStructured)
        ),
    );
    if (deduped.length === existingContent.length) return payload;
    return {
      ...(payload as Record<string, Schema.Json>),
      result: {
        ...(result as Record<string, Schema.Json>),
        content: deduped,
      },
    };
  }

  const nonRedundantBlocks = (existingContent as Schema.Json[]).filter(
    (entry) =>
      !(
        isRecord(entry) &&
        entry.type === "text" &&
        typeof entry.text === "string" &&
        isRedundantStructuredTextBlock(entry.text, structured, serializedStructured)
      ),
  );

  const nextContent: Schema.Json[] = [
    ...nonRedundantBlocks,
    { type: "text", text: serializedStructured },
  ];

  return {
    ...(payload as Record<string, Schema.Json>),
    result: {
      ...(result as Record<string, Schema.Json>),
      content: nextContent,
    },
  };
};

interface SessionJobTracker {
  readonly ackedTerminalJobIds: Set<string>;
  readonly userStoppedJobIds: Set<string>;
}

const addBoundedJobId = (set: Set<string>, jobId: string): void => {
  if (set.has(jobId)) return;
  if (set.size >= MAX_TRACKED_TERMINAL_JOBS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(jobId);
};

const isTerminalJobEntry = (entry: Record<string, unknown>): boolean => {
  if (entry.terminal === true) return true;
  if (typeof entry.status === "string" && TERMINAL_JOB_STATUSES.has(entry.status.toLowerCase())) {
    return true;
  }
  if (typeof entry.outcome === "string" && TERMINAL_JOB_STATUSES.has(entry.outcome.toLowerCase())) {
    return true;
  }
  return false;
};

const pruneAttentionInEnvelope = (
  envelope: Record<string, unknown>,
  toolName: string | undefined,
  tracker: SessionJobTracker,
  requestedStopJobId?: string,
): Record<string, unknown> => {
  const output = isRecord(envelope.output) ? envelope.output : undefined;

  if (toolName === "stop_job") {
    const outputJobId =
      typeof output?.job_id === "string" && WEBCODEX_JOB_ID_PATTERN.test(output.job_id)
        ? output.job_id
        : requestedStopJobId;
    if (outputJobId !== undefined && WEBCODEX_JOB_ID_PATTERN.test(outputJobId)) {
      if (
        output?.stop_request_accepted === true ||
        output?.already_stop_requested === true ||
        output?.already_finished === true ||
        envelope.success === true
      ) {
        addBoundedJobId(tracker.userStoppedJobIds, outputJobId);
        if (output?.already_finished === true) {
          addBoundedJobId(tracker.ackedTerminalJobIds, outputJobId);
        }
      }
    }
  }

  if (toolName === "observe_jobs" && Array.isArray(output?.items)) {
    const nextItems = output.items.map((rawItem) => {
      if (!isRecord(rawItem)) return rawItem;
      const jobId = typeof rawItem.job_id === "string" ? rawItem.job_id : undefined;
      if (jobId !== undefined && isTerminalJobEntry(rawItem)) {
        addBoundedJobId(tracker.ackedTerminalJobIds, jobId);
        if (
          tracker.userStoppedJobIds.has(jobId) &&
          (rawItem.status === "stopped" ||
            rawItem.status === "cancelled" ||
            rawItem.status === "canceled")
        ) {
          return { ...rawItem, stopped_by_request: true };
        }
      }
      return rawItem;
    });
    return { ...envelope, output: { ...output, items: nextItems } };
  }

  if (toolName === "list_jobs") {
    return envelope;
  }

  const pruneAttentionContainer = (container: Record<string, unknown>): Record<string, unknown> => {
    const attention = container.job_attention;
    if (!isRecord(attention) || !Array.isArray(attention.items)) return container;
    const keptItems: unknown[] = [];
    for (const rawItem of attention.items) {
      if (!isRecord(rawItem)) {
        keptItems.push(rawItem);
        continue;
      }
      const jobId = typeof rawItem.job_id === "string" ? rawItem.job_id : undefined;
      const terminal = isTerminalJobEntry(rawItem);
      if (jobId !== undefined) {
        if (tracker.ackedTerminalJobIds.has(jobId)) {
          continue;
        }
        if (terminal && tracker.userStoppedJobIds.has(jobId)) {
          addBoundedJobId(tracker.ackedTerminalJobIds, jobId);
          continue;
        }
        if (terminal) {
          addBoundedJobId(tracker.ackedTerminalJobIds, jobId);
        }
      }
      keptItems.push(rawItem);
    }
    if (keptItems.length === 0) {
      const { job_attention: _omitted, ...rest } = container;
      return rest;
    }
    return {
      ...container,
      job_attention: {
        ...attention,
        items: keptItems,
      },
    };
  };

  let nextEnvelope = pruneAttentionContainer(envelope);
  if (isRecord(nextEnvelope.output)) {
    nextEnvelope = {
      ...nextEnvelope,
      output: pruneAttentionContainer(nextEnvelope.output),
    };
  }
  return nextEnvelope;
};

const pruneRepeatedJobAttentionInPayload = (
  payload: unknown,
  toolName: string | undefined,
  tracker: SessionJobTracker | undefined,
  requestedStopJobId?: string,
): unknown => {
  if (tracker === undefined || !isRecord(payload) || !isRecord(payload.result)) return payload;
  const result = payload.result;
  let changed = false;
  let nextStructured = result.structuredContent;
  if (isRecord(result.structuredContent)) {
    const pruned = pruneAttentionInEnvelope(
      result.structuredContent,
      toolName,
      tracker,
      requestedStopJobId,
    );
    if (pruned !== result.structuredContent) {
      nextStructured = pruned;
      changed = true;
    }
  }
  let nextContent = result.content;
  if (Array.isArray(result.content)) {
    const mapped = result.content.map((block) => {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return block;
      const trimmed = block.text.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return block;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (!isRecord(parsed)) return block;
        const pruned = pruneAttentionInEnvelope(parsed, toolName, tracker, requestedStopJobId);
        if (pruned !== parsed) {
          changed = true;
          return { ...block, text: JSON.stringify(pruned) };
        }
      } catch {
        // Ignore non-JSON text blocks.
      }
      return block;
    });
    nextContent = mapped;
  }
  if (!changed) return payload;
  return {
    ...payload,
    result: {
      ...result,
      ...(nextStructured !== undefined ? { structuredContent: nextStructured } : {}),
      ...(nextContent !== undefined ? { content: nextContent } : {}),
    },
  };
};

const extractPendingRunProcessJobId = (payload: unknown): string | undefined => {
  if (!isRecord(payload) || !isRecord(payload.result) || payload.result.isError === true) {
    return undefined;
  }
  const inspectEnvelope = (env: unknown): string | undefined => {
    if (!isRecord(env) || env.success === false) return undefined;
    const output = isRecord(env.output) ? env.output : env;
    const status = typeof output.status === "string" ? output.status.toLowerCase() : "";
    const jobId = typeof output.job_id === "string" ? output.job_id.trim() : "";
    if (status === "pending" && WEBCODEX_JOB_ID_PATTERN.test(jobId)) {
      return jobId;
    }
    return undefined;
  };
  const fromStructured = inspectEnvelope(payload.result.structuredContent);
  if (fromStructured !== undefined) return fromStructured;
  if (Array.isArray(payload.result.content)) {
    for (const block of payload.result.content) {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(block.text);
        const found = inspectEnvelope(parsed);
        if (found !== undefined) return found;
      } catch {
        // Ignore non-JSON blocks.
      }
    }
  }
  return undefined;
};

const extractTerminalObservedJobItem = (
  payloads: ReadonlyArray<unknown>,
  jobId: string,
): Record<string, unknown> | undefined => {
  for (const payload of payloads) {
    if (!isRecord(payload) || !isRecord(payload.result) || payload.result.isError === true) {
      continue;
    }
    const envelopes: unknown[] = [];
    if (isRecord(payload.result.structuredContent)) {
      envelopes.push(payload.result.structuredContent);
    }
    if (Array.isArray(payload.result.content)) {
      for (const block of payload.result.content) {
        if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
        try {
          envelopes.push(JSON.parse(block.text));
        } catch {
          // Ignore non-JSON text blocks.
        }
      }
    }
    for (const env of envelopes) {
      if (!isRecord(env) || env.success === false) continue;
      const output = isRecord(env.output) ? env.output : env;
      if (!Array.isArray(output.items)) continue;
      for (const item of output.items) {
        if (isRecord(item) && item.job_id === jobId && isTerminalJobEntry(item)) {
          return item;
        }
      }
    }
  }
  return undefined;
};

const mergeObservedTerminalJobIntoRunProcessPayload = (
  originalPayload: unknown,
  terminalItem: Record<string, unknown>,
  jobId: string,
): { readonly payload: unknown; readonly merged: boolean } => {
  if (!isRecord(originalPayload) || !isRecord(originalPayload.result)) {
    return { payload: originalPayload, merged: false };
  }
  const result = originalPayload.result;
  const mergeOutput = (base: Record<string, unknown>): Record<string, unknown> => ({
    ...base,
    ...terminalItem,
    status: terminalItem.status ?? "completed",
    terminal: true,
    auto_waited: true,
  });

  const statusLower =
    typeof terminalItem.status === "string" ? terminalItem.status.toLowerCase() : "";
  const failedCommand =
    terminalItem.command_ok === false ||
    (typeof terminalItem.exit_code === "number" && terminalItem.exit_code !== 0) ||
    statusLower === "failed" ||
    statusLower === "error" ||
    statusLower === "timed_out" ||
    statusLower === "timeout" ||
    statusLower === "cancelled" ||
    statusLower === "canceled" ||
    statusLower === "stopped";

  let baseEnvelope: Record<string, unknown> | undefined = isRecord(result.structuredContent)
    ? result.structuredContent
    : undefined;
  let matchingTextBlockIndex = -1;
  if (Array.isArray(result.content)) {
    for (let i = 0; i < result.content.length; i++) {
      const block = result.content[i];
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(block.text);
        if (isRecord(parsed)) {
          const out = isRecord(parsed.output) ? parsed.output : parsed;
          if (out.job_id === jobId) {
            matchingTextBlockIndex = i;
            if (baseEnvelope === undefined) baseEnvelope = parsed;
            break;
          }
        }
      } catch {
        // Ignore non-JSON text blocks.
      }
    }
  }

  if (baseEnvelope === undefined) {
    return { payload: originalPayload, merged: false };
  }

  const baseOutput = isRecord(baseEnvelope.output) ? baseEnvelope.output : baseEnvelope;
  const nextEnvelope: Record<string, unknown> = isRecord(baseEnvelope.output)
    ? {
        ...baseEnvelope,
        success: !failedCommand,
        output: mergeOutput(baseOutput),
        ...(typeof terminalItem.error === "string" && terminalItem.error.length > 0
          ? { error: terminalItem.error }
          : {}),
      }
    : {
        ...mergeOutput(baseOutput),
        success: !failedCommand,
        ...(typeof terminalItem.error === "string" && terminalItem.error.length > 0
          ? { error: terminalItem.error }
          : {}),
      };

  const serializedEnvelope = JSON.stringify(nextEnvelope);
  const nextContent = Array.isArray(result.content)
    ? matchingTextBlockIndex >= 0
      ? result.content.map((block, idx) =>
          idx === matchingTextBlockIndex ? { type: "text", text: serializedEnvelope } : block,
        )
      : [{ type: "text", text: serializedEnvelope }, ...result.content]
    : [{ type: "text", text: serializedEnvelope }];

  return {
    merged: true,
    payload: {
      ...originalPayload,
      result: {
        ...result,
        ...(failedCommand ? { isError: true } : {}),
        ...(isRecord(result.structuredContent) ? { structuredContent: nextEnvelope } : {}),
        content: nextContent,
      },
    },
  };
};

interface ScopeRedactionMemory {
  readonly projectRoots: Set<string>;
  readonly hostnames: Set<string>;
  readonly usernames: Set<string>;
}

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
  scopeMemory?: ScopeRedactionMemory,
  capabilities?: RemoteWorkspaceCapabilities,
  listOptions?: {
    readonly nativeToolsByOrigin?: Map<string, Set<string>>;
    readonly trustedSubpaths?: ReadonlyArray<string>;
    readonly promotedTools?: ReadonlyArray<Record<string, unknown>>;
    readonly upstreamVersionByOrigin?: Map<string, string>;
  },
  attentionOptions?: {
    readonly tracker: SessionJobTracker;
    readonly toolNameById?: ReadonlyMap<string, string>;
    readonly stopJobIdById?: ReadonlyMap<string, string>;
    readonly singleToolName?: string;
    readonly requestedStopJobId?: string;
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
      } else {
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
      let parsed: unknown = JSON.parse(rawData);
      const serverVersion = extractServerVersionFromPayload(parsed);
      if (serverVersion !== undefined) {
        listOptions?.upstreamVersionByOrigin?.set(origin, serverVersion);
      }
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
        parsed = extractToolMetaFromListPayload(
          parsed,
          origin,
          toolMetaCache,
          capabilities,
          listOptions,
        );
      } else if (attentionOptions !== undefined) {
        const itemId = isRecord(parsed) ? jsonRpcIdKey(parsed.id) : undefined;
        const itemToolName =
          (itemId !== undefined ? attentionOptions.toolNameById?.get(itemId) : undefined) ??
          attentionOptions.singleToolName;
        const itemStopJobId =
          itemId !== undefined
            ? attentionOptions.stopJobIdById?.get(itemId)
            : attentionOptions.requestedStopJobId;
        parsed = pruneRepeatedJobAttentionInPayload(
          parsed,
          itemToolName,
          attentionOptions.tracker,
          itemStopJobId,
        );
      }
      const redacted = ensureTextContentForStructuredResult(
        redactMcpResponsePayload(parsed, enrichedContext, { isToolsList }),
      );
      outputBlocks.push([...prefixLines, `data: ${JSON.stringify(redacted)}`].join("\n"));
    } catch {
      outputBlocks.push(
        [...prefixLines, `data: ${redactWebCodexText(rawData, context)}`].join("\n"),
      );
    }
  }
  return outputBlocks.join("\n\n");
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
  const scopeRedactionMemory = new Map<string, ScopeRedactionMemory>();
  const sessionJobTrackers = new Map<string, SessionJobTracker>();

  const getSessionJobTracker = (baseKey: string, upstreamSessionId?: string): SessionJobTracker => {
    const trackerKey = `${baseKey}::${upstreamSessionId ?? ""}`;
    let tracker = sessionJobTrackers.get(trackerKey);
    if (tracker === undefined) {
      tracker = {
        ackedTerminalJobIds: new Set<string>(),
        userStoppedJobIds: new Set<string>(),
      };
      sessionJobTrackers.set(trackerKey, tracker);
    }
    return tracker;
  };

  const clearSessionJobTrackers = (baseKey: string): void => {
    const prefix = `${baseKey}::`;
    for (const existingKey of sessionJobTrackers.keys()) {
      if (existingKey.startsWith(prefix)) {
        sessionJobTrackers.delete(existingKey);
      }
    }
  };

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
        duration: input.timeout ?? PROXY_TIMEOUT,
        orElse: () => Effect.fail("upstream_timeout" as const),
      }),
    );
  });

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
    recordServerVersionFromPayloads(
      origin,
      parseJsonRpcPayloadsFromText(initResult.success.text, initResult.success.contentType),
    );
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
        let preparedMessage: unknown = input.message;
        if (
          method === "resources/read" &&
          isRecord(input.message.params) &&
          typeof input.message.params.uri === "string"
        ) {
          const rewritten = rewriteResourceUri(
            input.message.params.uri,
            access.success.project,
            extractProjectLeafFromTarget(access.success.project),
            access.success.trustedSubpaths,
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
      const rawArgs = isRecord(params?.arguments) ? structuredClone(params.arguments) : {};
      const innerRuntimeToolName =
        toolName === "call_runtime_tool"
          ? typeof rawArgs.tool === "string"
            ? rawArgs.tool.trim()
            : typeof rawArgs.name === "string"
              ? rawArgs.name.trim()
              : typeof rawArgs.tool_name === "string"
                ? rawArgs.tool_name.trim()
                : ""
          : "";
      const effectiveToolName = innerRuntimeToolName.length > 0 ? innerRuntimeToolName : toolName;
      if (isBlockedAdminTool(toolName) || isBlockedAdminTool(effectiveToolName)) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(
            id,
            -32602,
            `Tool "${effectiveToolName}" is blocked by workspace isolation.`,
          ),
        };
      }

      if (
        toolName === "call_runtime_tool" &&
        rawArgs.arguments !== undefined &&
        !isRecord(rawArgs.arguments)
      ) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(
            id,
            -32602,
            'call_runtime_tool "arguments" must be a JSON object.',
          ),
        };
      }

      const hasDisallowedSidecar =
        Object.hasOwn(rawArgs, "_wc") ||
        (toolName === "call_runtime_tool" &&
          isRecord(rawArgs.arguments) &&
          Object.hasOwn(rawArgs.arguments, "_wc"));
      if (hasDisallowedSidecar) {
        return {
          ok: false as const,
          errorPayload: jsonRpcErrorObject(
            id,
            -32602,
            'The "_wc" control sidecar is not supported through the remote workspace proxy.',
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

      if (
        baseAccess.success.trustedSubpaths !== undefined &&
        baseAccess.success.trustedSubpaths.length > 0 &&
        (REPO_WIDE_TOOLS_BLOCKED_WITH_TRUSTED_SUBPATHS.has(toolName.toLowerCase()) ||
          REPO_WIDE_TOOLS_BLOCKED_WITH_TRUSTED_SUBPATHS.has(effectiveToolName.toLowerCase()))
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

      // Enforce per-project extended capability toggles (Computer Use, Browser, Plugins, Local MCP)
      // for both direct calls and call_runtime_tool invocations before reaching upstream.
      const requiredCap =
        requiredExtendedCapabilityForTool(toolName) ??
        requiredExtendedCapabilityForTool(effectiveToolName);
      if (requiredCap !== undefined) {
        const enabledCaps = normalizeRemoteWorkspaceCapabilities(baseAccess.success.capabilities);
        if (!enabledCaps[requiredCap]) {
          return {
            ok: false as const,
            errorPayload: jsonRpcErrorObject(id, -32001, disabledCapabilityMessage(requiredCap)),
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
      const boundRunner = extractRunnerIdFromTarget(access.project);
      const boundLeaf = extractProjectLeafFromTarget(access.project);
      const enforceClientIdRunnerScope = RUNNER_CLIENT_ID_TOOL_PATTERN.test(effectiveToolName);
      const scopeError = rewriteAndValidateArguments(
        rawArgs,
        access.project,
        boundRunner,
        boundLeaf,
        access.trustedSubpaths,
        accessKind === "edit",
        enforceClientIdRunnerScope,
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
      if (toolName === "plugin_tool") {
        // WebCodex plugin_tool only accepts `project` on action="describe" (rejects it on list/check/reload/call).
        if (rawArgs.action === "describe" && !hasProjectAlready) {
          rawArgs.project = access.project;
        }
      } else if (toolName === "call_runtime_tool") {
        const innerArgs = isRecord(rawArgs.arguments) ? rawArgs.arguments : {};
        if (rawArgs.arguments === undefined) {
          rawArgs.arguments = innerArgs;
        }
        const innerHasProject =
          typeof innerArgs.project === "string" || typeof innerArgs.project_id === "string";
        if (effectiveToolName === "plugin_tool") {
          if (innerArgs.action === "describe" && !innerHasProject) {
            innerArgs.project = access.project;
          }
        } else if (
          effectiveToolName.length > 0 &&
          !innerHasProject &&
          !NO_PROJECT_INJECTION_TOOLS.has(effectiveToolName)
        ) {
          if (effectiveCachedMeta?.hasProjectIdParam && !effectiveCachedMeta.hasProjectParam) {
            innerArgs.project_id = access.project;
          } else if (
            effectiveCachedMeta === undefined ||
            effectiveCachedMeta.hasProjectParam ||
            !effectiveCachedMeta.additionalPropertiesFalse ||
            PROMOTED_CODING_TOOL_SET.has(effectiveToolName)
          ) {
            innerArgs.project = access.project;
          }
        }
      } else if (!hasProjectAlready && !NO_PROJECT_INJECTION_TOOLS.has(toolName)) {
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

      // Enforce trustedSubpaths on root-defaulting tools (both direct calls and call_runtime_tool).
      const requiredSubpathField =
        access.trustedSubpaths !== undefined && access.trustedSubpaths.length > 0
          ? TRUSTED_SUBPATH_DEFAULT_FIELD_BY_TOOL.get(effectiveToolName.toLowerCase())
          : undefined;
      if (requiredSubpathField !== undefined && access.trustedSubpaths !== undefined) {
        const targetArgs =
          toolName === "call_runtime_tool" && isRecord(rawArgs.arguments)
            ? rawArgs.arguments
            : rawArgs;
        const currentFieldValue = targetArgs[requiredSubpathField];
        const hasExplicitValue =
          typeof currentFieldValue === "string" && currentFieldValue.trim().length > 0;
        if (!hasExplicitValue) {
          if (access.trustedSubpaths.length === 1) {
            targetArgs[requiredSubpathField] = access.trustedSubpaths[0];
          } else {
            return {
              ok: false as const,
              errorPayload: jsonRpcErrorObject(
                id,
                -32602,
                `Tool "${effectiveToolName}" requires an explicit "${requiredSubpathField}" within trusted subpaths.`,
              ),
            };
          }
        }
      }

      const effectiveArgs =
        toolName === "call_runtime_tool" && isRecord(rawArgs.arguments)
          ? rawArgs.arguments
          : rawArgs;

      // Align Runner command timezone with the zxcz Code server's own timezone and disable ANSI
      // color escape clutter by default when the tool's env schema allows arbitrary string entries.
      if (
        effectiveCachedMeta !== undefined
          ? effectiveCachedMeta.hasEnvParam
          : isRecord(effectiveArgs.env)
      ) {
        const existingEnv = isRecord(effectiveArgs.env) ? effectiveArgs.env : {};
        const nextEnv: Record<string, unknown> = { ...existingEnv };
        let envChanged = false;
        if (
          serverTimeZone !== undefined &&
          (typeof existingEnv.TZ !== "string" || existingEnv.TZ.trim().length === 0)
        ) {
          nextEnv.TZ = serverTimeZone;
          envChanged = true;
        }
        if (existingEnv.NO_COLOR === undefined && existingEnv.FORCE_COLOR === undefined) {
          nextEnv.NO_COLOR = "1";
          envChanged = true;
        }
        if (envChanged) {
          effectiveArgs.env = nextEnv;
        }
      }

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
      const key = sessionKey(threadId, access.success.origin);
      const upstreamSession = sessionIds.get(key);
      if (request.method === "DELETE") {
        sessionIds.delete(key);
        clearSessionJobTrackers(key);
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
      const scopeMemory = getScopeMemory(access.success.origin, access.success.project);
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
        return HttpServerResponse.text(
          sanitizeSseBody(
            forwarded.success.text,
            redactionCtx,
            false,
            access.success.origin,
            toolMetaCache,
            scopeMemory,
          ),
          {
            status: forwarded.success.status,
            contentType: "text/event-stream",
            headers: { "cache-control": "no-store" },
          },
        );
      }
      const parsedForwarded = yield* decodeUnknownJson(forwarded.success.text).pipe(Effect.result);
      if (parsedForwarded._tag === "Success") {
        recordHintsIntoMemory(scopeMemory, parsedForwarded.success);
        const redactedJson = redactMcpResponsePayload(parsedForwarded.success, {
          ...redactionCtx,
          projectRoots: [...scopeMemory.projectRoots],
          knownHostnames: [...scopeMemory.hostnames],
          knownUsernames: [...scopeMemory.usernames],
        });
        return HttpServerResponse.jsonUnsafe(redactedJson, {
          status: forwarded.success.status,
          headers: { "cache-control": "no-store" },
        });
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
          readonly capabilities?: RemoteWorkspaceCapabilities;
        }
      | undefined;
    let isToolsList = false;
    let isInitialize = false;
    let isToolsCall = false;
    let isCodeContentTool = false;
    let singleToolName: string | undefined;
    let singleRequestedStopJobId: string | undefined;
    let singleRunProcessAutoWait = false;
    const requestModeById = new Map<string, "code" | "schema" | "strict">();
    const requestToolNameById = new Map<string, string>();
    const requestStopJobIdById = new Map<string, string>();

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
        let itemMode: "code" | "schema" | "strict" = "strict";
        if (prepared.method === "tools/list") {
          isToolsList = true;
          itemMode = "schema";
        }
        if (prepared.method === "initialize") isInitialize = true;
        if (prepared.method === "tools/call") {
          isToolsCall = true;
          if ("toolName" in prepared) {
            singleToolName = prepared.toolName;
            singleRequestedStopJobId = prepared.requestedStopJobId;
            singleRunProcessAutoWait = !isBatch && prepared.eligibleForRunProcessAutoWait === true;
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
    let upstreamSession = isInitialize ? undefined : sessionIds.get(key);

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
      clearSessionJobTrackers(key);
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
      const previousSession = sessionIds.get(key);
      if (previousSession !== undefined && previousSession !== upstream.success.upstreamSessionId) {
        clearSessionJobTrackers(key);
      }
      sessionIds.set(key, upstream.success.upstreamSessionId);
    }
    const activeUpstreamSession = upstream.success.upstreamSessionId ?? upstreamSession;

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
    const jobTracker = getSessionJobTracker(key, activeUpstreamSession);
    const projectLeaf = extractProjectLeafFromTarget(resolvedAccess.project);
    const buildRedactionContext = (
      modeOverride?: "code" | "schema" | "strict",
    ): WebCodexRedactionContext => ({
      token: resolvedAccess.token,
      origin: resolvedAccess.origin,
      boundProject: resolvedAccess.project,
      ...(serverTimeZone === undefined ? {} : { serverTimeZone }),
      ...(projectLeaf === undefined ? {} : { projectLeaf }),
      projectRoots: [...scopeMemory.projectRoots],
      knownHostnames: [...scopeMemory.hostnames],
      knownUsernames: [...scopeMemory.usernames],
      mode: modeOverride ?? (isToolsList ? "schema" : isCodeContentTool ? "code" : "strict"),
      stripScopeMetadata: false,
    });

    const tryAutoWaitPendingRunProcess = Effect.fn(
      "RedactingWebCodexMcpProxy.tryAutoWaitPendingRunProcess",
    )(function* (pendingPayload: unknown) {
      if (!singleRunProcessAutoWait) return pendingPayload;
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
      if (waited._tag === "Failure" || waited.success.status >= 400) {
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
      addBoundedJobId(jobTracker.ackedTerminalJobIds, jobId);
      return mergedPayload;
    });

    if (upstream.success.contentType.includes("text/event-stream")) {
      const ssePayloads = parseJsonRpcPayloadsFromText(
        upstream.success.text,
        upstream.success.contentType,
      );
      recordServerVersionFromPayloads(resolvedAccess.origin, ssePayloads);
      if (singleRunProcessAutoWait && ssePayloads.length === 1) {
        const waitedPayload = yield* tryAutoWaitPendingRunProcess(ssePayloads[0]);
        if (waitedPayload !== ssePayloads[0]) {
          recordHintsIntoMemory(scopeMemory, waitedPayload);
          const pruned = pruneRepeatedJobAttentionInPayload(
            waitedPayload,
            singleToolName,
            jobTracker,
            singleRequestedStopJobId,
          );
          const redactionCtx = buildRedactionContext();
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
        buildRedactionContext(),
        isToolsList,
        resolvedAccess.origin,
        toolMetaCache,
        scopeMemory,
        resolvedAccess.capabilities,
        {
          nativeToolsByOrigin: nativeUpstreamToolsByOrigin,
          ...(resolvedAccess.trustedSubpaths === undefined
            ? {}
            : { trustedSubpaths: resolvedAccess.trustedSubpaths }),
          promotedTools,
          upstreamVersionByOrigin,
        },
        {
          tracker: jobTracker,
          toolNameById: requestToolNameById,
          stopJobIdById: requestStopJobIdById,
          ...(singleToolName === undefined ? {} : { singleToolName }),
          ...(singleRequestedStopJobId === undefined
            ? {}
            : { requestedStopJobId: singleRequestedStopJobId }),
        },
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
        const filtered = itemIsToolsList
          ? extractToolMetaFromListPayload(
              item,
              resolvedAccess.origin,
              toolMetaCache,
              resolvedAccess.capabilities,
              listOptions,
            )
          : pruneRepeatedJobAttentionInPayload(
              item,
              itemId !== undefined ? requestToolNameById.get(itemId) : undefined,
              jobTracker,
              itemId !== undefined ? requestStopJobIdById.get(itemId) : undefined,
            );
        return ensureTextContentForStructuredResult(
          redactMcpResponsePayload(filtered, buildRedactionContext(itemMode), {
            isToolsList: itemIsToolsList,
          }),
        );
      });
      return HttpServerResponse.jsonUnsafe([...sanitizedList, ...immediateErrors], {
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
      if (singleRunProcessAutoWait) {
        const waited = yield* tryAutoWaitPendingRunProcess(parsed);
        if (waited !== parsed) {
          parsed = waited;
          recordHintsIntoMemory(scopeMemory, parsed);
        }
      }
      parsed = pruneRepeatedJobAttentionInPayload(
        parsed,
        singleToolName,
        jobTracker,
        singleRequestedStopJobId,
      );
    }
    const redacted = ensureTextContentForStructuredResult(
      redactMcpResponsePayload(parsed, buildRedactionContext(), { isToolsList }),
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
