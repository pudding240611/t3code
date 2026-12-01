import * as Schema from "effect/Schema";
import { ProjectId } from "./baseSchemas.ts";

export const RemoteWorkspaceTarget = Schema.String.check(
  Schema.isPattern(/^agent:[\w.-]+:[\w.-]+$/),
);

export const RemoteWorkspaceStatus = Schema.Struct({
  configured: Schema.Boolean,
  endpoint: Schema.NullOr(Schema.String),
  patConfigured: Schema.Boolean,
  configIssue: Schema.NullOr(Schema.String),
  bindings: Schema.Record(ProjectId, RemoteWorkspaceTarget),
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
