import * as Schema from "effect/Schema";
import { ProjectId } from "./baseSchemas.ts";

const TRUSTED_SUBPATH_CONTROL = /[\p{Cc}\\:]/u;

function normalizeTrustedSubpath(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 256 ||
    TRUSTED_SUBPATH_CONTROL.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith("~")
  ) {
    return null;
  }
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return trimmed;
}

export function canonicalizeTrustedSubpaths(entries: ReadonlyArray<string>): string[] | null {
  const normalized: string[] = [];
  for (const entry of entries) {
    const next = normalizeTrustedSubpath(entry);
    if (next === null) return null;
    normalized.push(next);
  }
  normalized.sort();
  const result: string[] = [];
  for (const item of normalized) {
    if (result.some((prefix) => item === prefix || item.startsWith(`${prefix}/`))) {
      continue;
    }
    result.push(item);
  }
  return result;
}

export function trustedSubpathsEqual(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export const RemoteWorkspaceTrustedSubpath = Schema.String.check(
  Schema.makeFilter((value) => normalizeTrustedSubpath(value) === value, {
    expected: "a relative path inside the bound project without '..' or leading '/'",
  }),
);

export const RemoteWorkspaceTarget = Schema.String.check(
  Schema.isPattern(/^agent:[\w.-]+:[\w.-]+$/),
);

export const RemoteWorkspaceStatus = Schema.Struct({
  configured: Schema.Boolean,
  endpoint: Schema.NullOr(Schema.String),
  patConfigured: Schema.Boolean,
  configIssue: Schema.NullOr(Schema.String),
  bindings: Schema.Record(ProjectId, RemoteWorkspaceTarget),
  trustedSubpaths: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.Array(RemoteWorkspaceTrustedSubpath)),
  ),
});
export type RemoteWorkspaceStatus = typeof RemoteWorkspaceStatus.Type;

export const RemoteWorkspaceConfigureInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("update"),
    endpoint: Schema.optionalKey(Schema.String),
    expectedOrigin: Schema.optionalKey(Schema.NullOr(Schema.String)),
    pat: Schema.optionalKey(Schema.NullOr(Schema.RedactedFromValue(Schema.String))),
  }),
  Schema.Struct({ action: Schema.Literal("revoke") }),
]);
export type RemoteWorkspaceConfigureInput = typeof RemoteWorkspaceConfigureInput.Type;

export const RemoteWorkspaceSetProjectBindingInput = Schema.Struct({
  projectId: ProjectId,
  target: Schema.NullOr(RemoteWorkspaceTarget),
  expectedOrigin: Schema.optionalKey(Schema.NullOr(Schema.String)),
  trustedSubpaths: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
});
export type RemoteWorkspaceSetProjectBindingInput =
  typeof RemoteWorkspaceSetProjectBindingInput.Type;

export const RemoteWorkspaceListProjectJobsInput = Schema.Struct({
  projectId: ProjectId,
  expectedTarget: Schema.optionalKey(RemoteWorkspaceTarget),
});
export type RemoteWorkspaceListProjectJobsInput = typeof RemoteWorkspaceListProjectJobsInput.Type;

export const RemoteWorkspaceProjectJobs = Schema.Struct({
  jobs: Schema.Array(
    Schema.Struct({
      jobId: Schema.String,
      status: Schema.String,
      action: Schema.NullOr(Schema.String),
      createdAt: Schema.NullOr(Schema.Int),
      startedAt: Schema.NullOr(Schema.Int),
      endedAt: Schema.NullOr(Schema.Int),
    }),
  ),
  truncated: Schema.Boolean,
});
export type RemoteWorkspaceProjectJobs = typeof RemoteWorkspaceProjectJobs.Type;

export class RemoteWorkspaceRpcError extends Schema.TaggedError<
  RemoteWorkspaceRpcError,
  { readonly brand: unique symbol }
>()("RemoteWorkspaceRpcError", {
  reason: Schema.Literals([
    "invalid_endpoint",
    "invalid_pat",
    "invalid_target",
    "invalid_trusted_path",
    "endpoint_required",
    "origin_conflict",
    "binding_file",
    "pat_file",
    "unbound",
    "jobs_unavailable",
  ]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid_endpoint":
        return "Enter an HTTPS origin or a loopback HTTP origin.";
      case "invalid_pat":
        return "Enter a valid WebCodex personal access token.";
      case "invalid_target":
        return "Enter a WebCodex target in the form agent:<runner>:<project>.";
      case "invalid_trusted_path":
        return "Enter relative subdirectories inside the bound project, without '..' or leading '/'.";
      case "endpoint_required":
        return "Configure the WebCodex endpoint first.";
      case "origin_conflict":
        return "The WebCodex origin changed. Review the current endpoint and try again.";
      case "binding_file":
        return "The WebCodex binding file could not be saved safely.";
      case "pat_file":
        return "The WebCodex personal access token could not be saved or removed safely.";
      case "unbound":
        return "This project has no active WebCodex binding.";
      case "jobs_unavailable":
        return "WebCodex could not list validation jobs for this project.";
    }
  }
}
