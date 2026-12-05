import { isObject as isRecord } from "effect/Predicate";

import type { RemoteWorkspaceCapabilities } from "@t3tools/contracts";
import { acceptsProjectDefault } from "./WebCodexArgInjection.ts";
import {
  isBlockedAdminTool,
  toolBlockedByTrustedSubpaths,
  toolCapabilityError,
} from "./WebCodexToolGating.ts";
import {
  makeProjectOptionalInInputSchema,
  sanitizeMcpToolInputSchema,
  upstreamSchemaAcceptsEnvObject,
} from "./WebCodexSchemaSanitizer.ts";

const PROMOTED_CODING_TOOLS = [
  "edit_project_files",
  "apply_patch",
  "get_git_status",
  "stop_job",
] as const;
export type PromotedCodingToolName = (typeof PROMOTED_CODING_TOOLS)[number];
export const PROMOTED_CODING_TOOL_SET = new Set<string>(PROMOTED_CODING_TOOLS);
export const GATEWAY_FALLBACK_TOOLS = new Set<string>([
  "apply_patch",
  "get_git_status",
  "stop_job",
]);
export interface CachedToolMeta {
  readonly readOnlyHint: boolean;
  readonly hasProjectParam: boolean;
  readonly hasProjectIdParam: boolean;
  readonly hasEnvParam: boolean;
  readonly additionalPropertiesFalse: boolean;
}
export const normalizePromotedToolFromManifest = (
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

export const collectMissingPromotedToolsFromPayload = (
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
  return PROMOTED_CODING_TOOLS.filter((name) => {
    if (nativeNames.has(name)) return false;
    if (toolBlockedByTrustedSubpaths(name, trustedSubpaths)) {
      return false;
    }
    return true;
  });
};

export const shapeToolCatalog = (
  payload: unknown,
  capabilities?: RemoteWorkspaceCapabilities,
  options?: {
    readonly trustedSubpaths?: ReadonlyArray<string>;
    readonly promotedTools?: ReadonlyArray<Record<string, unknown>>;
  },
):
  | {
      readonly payload: unknown;
      readonly nativeNames: Set<string>;
      readonly meta: Map<string, CachedToolMeta>;
    }
  | undefined => {
  if (!isRecord(payload) || !isRecord(payload.result) || !Array.isArray(payload.result.tools)) {
    return undefined;
  }

  // Record raw upstream native tools before admin/capability filtering so call forwarding
  // accurately distinguishes native top-level tools from promoted runtime-gateway tools.
  const nativeNames = new Set<string>();
  for (const entry of payload.result.tools) {
    if (isRecord(entry) && typeof entry.name === "string") {
      nativeNames.add(entry.name);
    }
  }

  const filteredTools: unknown[] = [];
  const emittedNames = new Set<string>();
  const meta = new Map<string, CachedToolMeta>();

  const processToolEntry = (entry: Record<string, unknown>, name: string): void => {
    const annotations = isRecord(entry.annotations) ? entry.annotations : undefined;
    const inputSchema = isRecord(entry.inputSchema) ? entry.inputSchema : undefined;
    const rawProps = isRecord(inputSchema?.properties) ? inputSchema.properties : undefined;
    const rawEnvSchema = rawProps !== undefined ? rawProps.env : undefined;
    const hasEnvParam =
      inputSchema !== undefined && upstreamSchemaAcceptsEnvObject(rawEnvSchema, inputSchema);
    const sanitizedSchema =
      inputSchema !== undefined ? sanitizeMcpToolInputSchema(inputSchema) : undefined;
    const properties = isRecord(sanitizedSchema?.properties)
      ? sanitizedSchema.properties
      : rawProps;
    const hasProjectParam = properties !== undefined && Object.hasOwn(properties, "project");
    const hasProjectIdParam = properties !== undefined && Object.hasOwn(properties, "project_id");
    meta.set(name, {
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
              acceptsProjectDefault(name) && (hasProjectParam || hasProjectIdParam)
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
    if (toolCapabilityError(entry.name, entry.name, capabilities) !== undefined) continue;
    if (toolBlockedByTrustedSubpaths(entry.name, options?.trustedSubpaths)) {
      continue;
    }
    processToolEntry(entry, entry.name);
  }

  if (options?.promotedTools !== undefined) {
    for (const promoted of options.promotedTools) {
      if (!isRecord(promoted) || typeof promoted.name !== "string") continue;
      if (nativeNames.has(promoted.name) || emittedNames.has(promoted.name)) continue;
      if (isBlockedAdminTool(promoted.name)) continue;
      if (toolBlockedByTrustedSubpaths(promoted.name, options.trustedSubpaths)) {
        continue;
      }
      processToolEntry(promoted, promoted.name);
    }
  }

  return {
    nativeNames,
    meta,
    payload: {
      ...payload,
      result: { ...payload.result, tools: filteredTools },
    },
  };
};

export const extractManifestObjectFromToolResult = (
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
