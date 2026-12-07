import { isObject as isRecord, isObjectOrArray } from "effect/Predicate";
import {
  isWithinTrusted,
  RUNNER_CLIENT_ID_TOOL_PATTERN,
  trustedSubpathDefault,
  validatePathValue,
  type ProxyAccessKind,
} from "./WebCodexToolGating.ts";

import { rewriteReadRevisionArgument } from "./WebCodexReadRevision.ts";
import type { WebCodexRunnerPlatform } from "./WebCodexIdentityDictionary.ts";

const FILE_CONTENT_WRITE_TOOLS = new Set([
  "edit_project_files",
  "apply_patch",
  "apply_unified_diff",
  "write_project_file",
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

export const extractRunnerIdFromTarget = (target: string): string | undefined => {
  if (!target.startsWith("agent:")) return undefined;
  const parts = target.split(":");
  return parts.length >= 3 && parts[1] && parts[1].length > 0 ? parts[1] : undefined;
};

export const extractProjectLeafFromTarget = (target: string): string | undefined => {
  if (!target.startsWith("agent:")) return undefined;
  const parts = target.split(":");
  const leaf = parts.slice(2).join(":");
  return leaf.length > 0 ? leaf : undefined;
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

export const rewriteResourceUri = (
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
    if (key === "expected_read_revision" || key === "read_revision") {
      if (child === null) continue;
      const revision = rewriteReadRevisionArgument(child);
      if (revision === undefined)
        return `"${rawKey}" must be an exact nonnegative integer revision.`;
      obj[rawKey] = revision;
      continue;
    }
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

export const validateAndRewriteToolArguments = (
  args: Record<string, unknown>,
  toolName: string,
  accessKind: ProxyAccessKind,
  project: string,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  redaction?: {
    readonly wrapped: boolean;
    readonly restore: (text: string) => string | undefined;
  },
):
  | { readonly ok: true; readonly args: Record<string, unknown> }
  | { readonly ok: false; readonly error: string } => {
  const rewritten = structuredClone(args);
  if (redaction !== undefined && FILE_CONTENT_WRITE_TOOLS.has(toolName.toLowerCase())) {
    const effectiveArgs = redaction.wrapped ? rewritten.arguments : rewritten;
    if (isRecord(effectiveArgs) && !restoreFileWriteArguments(effectiveArgs, redaction.restore)) {
      return {
        ok: false,
        error:
          "File content contains redaction placeholders. Edit around them or use a targeted edit.",
      };
    }
  }
  const error = rewriteAndValidateArguments(
    rewritten,
    project,
    extractRunnerIdFromTarget(project),
    extractProjectLeafFromTarget(project),
    trustedSubpaths,
    accessKind === "edit",
    RUNNER_CLIENT_ID_TOOL_PATTERN.test(toolName),
  );
  return error === undefined ? { ok: true, args: rewritten } : { ok: false, error };
};

const restoreFileWriteArguments = (
  args: Record<string, unknown>,
  restore: (text: string) => string | undefined,
): boolean => {
  const pending: Array<Record<string, unknown> | Array<unknown>> = [args];
  for (const record of pending) {
    for (const [key, value] of Object.entries(record)) {
      if (restore(key) !== key) return false;
      if (typeof value === "string") {
        const restored = restore(value);
        if (restored === undefined) return false;
        if (Array.isArray(record)) record[Number(key)] = restored;
        else record[key] = restored;
      } else if (isObjectOrArray(value)) {
        pending.push(value);
      }
    }
  }
  return true;
};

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

export const acceptsProjectDefault = (toolName: string): boolean =>
  !NO_PROJECT_INJECTION_TOOLS.has(toolName);

interface ArgumentSchemaMeta {
  readonly hasEnvParam: boolean;
  readonly hasProjectParam: boolean;
  readonly hasProjectIdParam: boolean;
  readonly additionalPropertiesFalse: boolean;
}

const injectProject = (
  args: Record<string, unknown>,
  toolName: string,
  project: string,
  meta: ArgumentSchemaMeta | undefined,
  usePromotedDefault: boolean,
): Record<string, unknown> => {
  if (typeof args.project === "string" || typeof args.project_id === "string") return args;
  if (toolName === "plugin_tool") {
    return args.action === "describe" ? { ...args, project } : args;
  }
  if (!acceptsProjectDefault(toolName)) return args;
  if (meta?.hasProjectIdParam && !meta.hasProjectParam) return { ...args, project_id: project };
  return meta === undefined ||
    meta.hasProjectParam ||
    !meta.additionalPropertiesFalse ||
    usePromotedDefault
    ? { ...args, project }
    : args;
};

export const toolAcceptsEnvironment = (
  args: Record<string, unknown>,
  meta: ArgumentSchemaMeta | undefined,
): boolean => meta?.hasEnvParam ?? isRecord(args.env);

const injectEnvironment = (
  args: Record<string, unknown>,
  toolName: string,
  meta: ArgumentSchemaMeta | undefined,
  serverTimeZone: string | undefined,
  runnerPlatform: WebCodexRunnerPlatform | undefined,
): Record<string, unknown> => {
  if (!toolAcceptsEnvironment(args, meta)) {
    if (serverTimeZone === undefined) return args;
    if (toolName === "run_shell" && typeof args.command === "string") {
      const prefix =
        runnerPlatform === "windows" && args.shell !== "sh" && args.shell !== "bash"
          ? `$env:TZ = '${serverTimeZone.replaceAll("'", "''")}'; $env:NO_COLOR = '1'; `
          : `export TZ='${serverTimeZone.replaceAll("'", "'\\''")}' NO_COLOR=1; `;
      return { ...args, command: prefix + args.command };
    }
    if (
      toolName === "run_process" &&
      runnerPlatform === "unix" &&
      typeof args.executable === "string" &&
      (args.args === undefined || args.args === null || Array.isArray(args.args))
    ) {
      return {
        ...args,
        executable: "env",
        args: [`TZ=${serverTimeZone}`, "NO_COLOR=1", args.executable, ...(args.args ?? [])],
      };
    }
    return args;
  }
  const existingEnv = isRecord(args.env) ? args.env : {};
  const timezone =
    serverTimeZone !== undefined &&
    (typeof existingEnv.TZ !== "string" || existingEnv.TZ.trim().length === 0)
      ? { TZ: serverTimeZone }
      : undefined;
  const color =
    existingEnv.NO_COLOR === undefined && existingEnv.FORCE_COLOR === undefined
      ? { NO_COLOR: "1" }
      : undefined;
  return timezone !== undefined || color !== undefined
    ? { ...args, env: { ...existingEnv, ...timezone, ...color } }
    : args;
};

export const injectToolArguments = (
  args: Record<string, unknown>,
  input: {
    readonly toolName: string;
    readonly effectiveToolName: string;
    readonly project: string;
    readonly trustedSubpaths: ReadonlyArray<string> | undefined;
    readonly effectiveMeta: ArgumentSchemaMeta | undefined;
    readonly promoted: boolean;
    readonly serverTimeZone: string | undefined;
    readonly runnerPlatform?: WebCodexRunnerPlatform | undefined;
  },
):
  | {
      readonly ok: true;
      readonly args: Record<string, unknown>;
      readonly effectiveArgs: Record<string, unknown>;
    }
  | { readonly ok: false; readonly error: string } => {
  const wrapped = input.toolName === "call_runtime_tool";
  const effectiveArgs = wrapped ? (isRecord(args.arguments) ? args.arguments : {}) : args;
  const withProject = injectProject(
    effectiveArgs,
    input.effectiveToolName,
    input.project,
    input.effectiveMeta,
    wrapped && input.promoted,
  );
  const scoped = trustedSubpathDefault(withProject, input.effectiveToolName, input.trustedSubpaths);
  if (!scoped.ok) return scoped;
  let defaults = scoped.args;
  if (input.effectiveToolName === "read_files" && defaults.max_result_bytes === undefined) {
    defaults = { ...defaults, max_result_bytes: 24 * 1024 };
  }
  if (input.effectiveToolName === "get_runtime_status" && defaults.client_id === undefined) {
    const runner = extractRunnerIdFromTarget(input.project);
    if (runner !== undefined) defaults = { ...defaults, client_id: runner };
  }
  const injected = injectEnvironment(
    defaults,
    input.effectiveToolName,
    input.effectiveMeta,
    input.serverTimeZone,
    input.runnerPlatform,
  );
  return {
    ok: true,
    args: wrapped ? { ...args, arguments: injected } : injected,
    effectiveArgs: injected,
  };
};
