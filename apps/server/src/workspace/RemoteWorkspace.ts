import type { ProjectId, ProviderInstanceId, RuntimeMode, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const Config = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    projects: Schema.Record(
      Schema.String,
      Schema.String.check(Schema.isPattern(/^agent:[\w.-]+:[\w.-]+$/)),
    ),
  }),
);
const ToolResult = Schema.Struct({
  success: Schema.Boolean,
  output: Schema.Json,
  error: Schema.optionalKey(Schema.String),
});
const decodeConfig = Schema.decodeEffect(Config);
const decodeToolResult = Schema.decodeUnknownEffect(ToolResult);
type ToolResult = typeof ToolResult.Type;
type JsonObject = { readonly [key: string]: Schema.Json };

const toolNames = {
  read_files: "remote_read_files",
  search_project_texts: "remote_search",
  edit_project_files: "remote_edit_files",
  review_changes: "remote_review_changes",
  project_validate: "remote_run",
  list_jobs: "remote_list_jobs",
  observe_jobs: "remote_observe_job",
  stop_job: "remote_stop_job",
} as const;
type Tool = keyof typeof toolNames;
const jobIdPattern = /^[\w-]{1,128}$/;
const tokenPattern = /^[!-~]+$/;
const tokenSecretName = "remote-workspace-pat";

export class RemoteWorkspaceError extends Schema.TaggedError<
  RemoteWorkspaceError,
  {
    readonly brand: unique symbol;
  }
>()("RemoteWorkspaceError", {
  reason: Schema.Literals([
    "unbound",
    "read_only",
    "full_access_required",
    "job",
    "request",
    "response",
    "rejected",
  ]),
  status: Schema.optionalKey(Schema.Int),
  detail: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unbound":
        return "This thread has no configured WebCodex project.";
      case "read_only":
        return "Remote edits need Auto-accept edits, Auto, or Full access in the default interaction mode.";
      case "full_access_required":
        return "Starting or stopping a remote check needs Full access in the default interaction mode.";
      case "job":
        return "Use a job handle returned by remote_run or remote_list_jobs for this project.";
      case "request":
        return "The WebCodex request failed. For edits, reread the files before retrying. For checks, use remote_list_jobs before starting another.";
      case "rejected":
        return `WebCodex rejected the request (HTTP ${this.status}): ${this.detail}`;
      case "response":
        return this.status === undefined
          ? "WebCodex returned an invalid tool response."
          : `WebCodex returned an invalid tool response (HTTP ${this.status}).`;
    }
  }
}

export const instructions = (target: string) =>
  `This thread's WebCodex target is "${target}". Use the t3-code remote_* tools for project reads, searches, edits, diffs and checks. If needed, use tool_search with the exact remote tool name. The local working directory is a placeholder. Use the read_revision from remote_read_files for guarded edits, and follow the returned job handle to observe long checks.`;

export class RemoteWorkspace extends Context.Service<
  RemoteWorkspace,
  {
    readonly targetForProject: (
      projectId: ProjectId,
    ) => { readonly project: string; readonly originFingerprint: string } | undefined;
    readonly isThreadBound: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly call: (
      threadId: ThreadId,
      tool: Tool,
      args: JsonObject,
      authority?: {
        readonly providerInstanceId: ProviderInstanceId;
        readonly ceiling?: RuntimeMode;
      },
    ) => Effect.Effect<ToolResult, RemoteWorkspaceError>;
  }
>()("t3/workspace/RemoteWorkspace") {}

const asObject = (value: Schema.Json | undefined): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;

const privateOutputFields = new Set([
  "project",
  "job_project",
  "job_id",
  "session_id",
  "job_session_id",
  "request_session_id",
  "candidates",
  "candidate_count",
  "candidates_truncated",
]);

const translateOutput = (value: Schema.Json, job?: { id: string; handle: string }): Schema.Json => {
  if (Array.isArray(value)) return value.map((item) => translateOutput(item, job));
  const object = asObject(value);
  if (object === undefined) return value;
  return Object.fromEntries(
    Object.entries(object).flatMap(([key, child]) => {
      if (privateOutputFields.has(key)) return [];
      if (key === "items" && Array.isArray(child)) {
        return [
          [
            key,
            child.map((item) => {
              const record = asObject(item);
              const output = asObject(record?.output);
              if (record === undefined || output === undefined) return translateOutput(item, job);
              const { output: _output, ...metadata } = record;
              return translateOutput({ ...output, ...metadata }, job);
            }),
          ],
        ];
      }
      const call = asObject(child);
      if (
        key === "suggested_call" ||
        key === "next_call" ||
        ((key === "continuation" || key === "recovery") && call?.tool)
      ) {
        const name = call?.tool;
        const args = asObject(call?.arguments) ?? {};
        const followUp =
          typeof call?.follow_up_kind === "string" ? { follow_up_kind: call.follow_up_kind } : {};
        if (name === "observe_jobs" && job && Array.isArray(args.items)) {
          const item = asObject(args.items[0]);
          if (item?.job_id === job.id) {
            return [
              [
                key,
                {
                  ...followUp,
                  tool: toolNames.observe_jobs,
                  arguments: {
                    job_handle: job.handle,
                    ...(typeof args.wait_secs === "number"
                      ? { wait_secs: Math.min(args.wait_secs, 45) }
                      : {}),
                    ...(typeof args.tail_lines === "number"
                      ? { tail_lines: Math.min(args.tail_lines, 200) }
                      : {}),
                    ...(typeof item.after_observation_token === "string"
                      ? { after_observation_token: item.after_observation_token }
                      : {}),
                    ...(item.page === true ? { page: true } : {}),
                  },
                },
              ],
            ];
          }
        }
        if (name === "list_jobs") {
          return [[key, { ...followUp, tool: toolNames.list_jobs, arguments: {} }]];
        }
        if (name === "read_files" || name === "search_project_texts" || name === "review_changes") {
          return [[key, { ...followUp, tool: toolNames[name], arguments: translateOutput(args) }]];
        }
        return [];
      }
      return [[key, translateOutput(child, job)]];
    }),
  );
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const secrets = yield* ServerSecretStore;
  const { stateDir, secretsDir } = yield* ServerConfig;
  const platform = yield* HostProcess.Platform;
  const requirePrivateFile = Effect.fn("RemoteWorkspace.requirePrivateFile")(function* (
    file: string,
  ) {
    const stat = yield* fs.lstat(file);
    if (stat.type !== "File" || ((stat.mode & 0o077) !== 0 && platform !== "win32")) {
      return yield* Effect.fail("permissions");
    }
  });
  const bindingFile = path.join(stateDir, remoteWorkspaceBindingFile);
  const config = yield* Effect.gen(function* () {
    yield* requirePrivateFile(bindingFile);
    const config = yield* decodeConfig(yield* fs.readFileString(bindingFile));
    const url = URL.parse(config.url);
    if (url === null) return yield* Effect.fail("url");
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    ) {
      return yield* Effect.fail("url");
    }
    yield* requirePrivateFile(path.join(secretsDir, `${tokenSecretName}.bin`));
    const secret = yield* secrets.get(tokenSecretName);
    const token = Option.isSome(secret) ? new TextDecoder().decode(secret.value).trim() : "";
    if (!tokenPattern.test(token)) return yield* Effect.fail("token");
    return {
      endpoint: new URL("/api/tools/call", url).href,
      origin: url.origin,
      originFingerprint: yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(url.origin),
      ),
      token,
      projects: new Map(Object.entries(config.projects)),
      signer: yield* PayloadSigner.fromSecret(
        yield* secrets.getOrCreateRandom("remote-workspace-signing", 32),
      ),
    };
  }).pipe(
    Effect.catch((error) =>
      PlatformError.isPlatformError(error) &&
      error.reason._tag === "NotFound" &&
      error.reason.pathOrDescriptor === bindingFile
        ? Effect.undefined
        : Effect.logWarning(
            "Remote workspace configuration is unusable. Check the binding file and WebCodex PAT in the server state directory.",
          ).pipe(Effect.as(undefined)),
    ),
  );

  const call = Effect.fn("RemoteWorkspace.call")(function* (
    threadId: ThreadId,
    tool: Tool,
    args: JsonObject,
    authority?: { readonly providerInstanceId: ProviderInstanceId; readonly ceiling?: RuntimeMode },
  ) {
    if (config === undefined) return yield* new RemoteWorkspaceError({ reason: "unbound" });
    const mutates =
      tool === "edit_project_files" || tool === "project_validate" || tool === "stop_job";
    const { thread, startedModes } = yield* (
      mutates && authority !== undefined
        ? projections.getActiveTurnAuthority(threadId, authority.providerInstanceId)
        : projections
            .findThread(threadId)
            .pipe(Effect.map((thread) => ({ thread, startedModes: undefined })))
    ).pipe(Effect.mapError(() => new RemoteWorkspaceError({ reason: "unbound" })));
    const project = thread?.deletedAt === null ? config.projects.get(thread.projectId) : undefined;
    if (thread === null || project === undefined) {
      return yield* new RemoteWorkspaceError({ reason: "unbound" });
    }
    if (mutates) {
      const modes = [
        startedModes?.runtimeMode,
        thread.runtimeMode,
        authority?.ceiling ?? "full-access",
      ];
      const edit = tool === "edit_project_files";
      if (
        startedModes?.interactionMode !== "default" ||
        thread.interactionMode !== "default" ||
        (edit ? modes.includes("approval-required") : modes.some((mode) => mode !== "full-access"))
      ) {
        return yield* new RemoteWorkspaceError({
          reason: edit ? "read_only" : "full_access_required",
        });
      }
    }

    // WebCodex observes by job ID alone. Bind signed IDs to this configured project.
    const jobScope = (jobId: string) =>
      JSON.stringify(["t3-remote-job-v2", config.endpoint, thread.projectId, project, jobId]);
    const handleFor = (id: string) =>
      config.signer.sign(jobScope(id)).pipe(Effect.map((signature) => `${id}.${signature}`));
    let params: JsonObject = { ...args, project };
    if (tool === "list_jobs") {
      params = { project, ...(args.limit === undefined ? {} : { limit: args.limit }) };
    }
    let job: { id: string; handle: string } | undefined;
    if (tool === "observe_jobs" || tool === "stop_job") {
      const handle = typeof args.job_handle === "string" ? args.job_handle : "";
      const [id, signature] = handle.split(".");
      if (
        id === undefined ||
        !jobIdPattern.test(id) ||
        signature?.length !== 43 ||
        !/^[\w-]+$/.test(signature) ||
        handle !== `${id}.${signature}` ||
        !(yield* config.signer.verify(jobScope(id), signature))
      ) {
        return yield* new RemoteWorkspaceError({ reason: "job" });
      }
      job = { id, handle };
      params =
        tool === "stop_job"
          ? { project, job_id: id, confirm: true }
          : {
              items: [
                {
                  job_id: id,
                  ...(args.after_observation_token === undefined
                    ? {}
                    : { after_observation_token: args.after_observation_token }),
                  ...(args.page === undefined ? {} : { page: args.page }),
                },
              ],
              ...(args.wait_secs === undefined ? {} : { wait_secs: args.wait_secs }),
              ...(args.tail_lines === undefined ? {} : { tail_lines: args.tail_lines }),
            };
    }
    const safeError = (message: string) =>
      message
        .replaceAll(config.token, "[redacted]")
        .replaceAll(config.origin, "[redacted]")
        .replace(/agent:[^:\s"'<>]+:[^\s"'<>),;]+/g, "[remote project]")
        .slice(0, 600);
    const { body, status } = yield* Effect.gen(function* () {
      const response = yield* client
        .execute(
          HttpClientRequest.post(config.endpoint).pipe(
            HttpClientRequest.bearerToken(config.token),
            HttpClientRequest.bodyJsonUnsafe({ tool, params }),
          ),
        )
        .pipe(Effect.mapError(() => new RemoteWorkspaceError({ reason: "request" })));
      const { status } = response;
      const invalid = new RemoteWorkspaceError({ reason: "response", status });
      if (status !== 200 && status !== 400 && status !== 403) return yield* invalid;
      const body = yield* response.json.pipe(Effect.mapError(() => invalid));
      return { body, status };
    }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.withTracerEnabled(false),
      Effect.timeoutOrElse({
        duration: "140 seconds",
        orElse: () => Effect.fail(new RemoteWorkspaceError({ reason: "request" })),
      }),
    );
    const result = yield* decodeToolResult(body).pipe(
      Effect.catch(() => {
        const rejection = asObject(body as Schema.Json);
        return Effect.fail(
          (status === 400 || status === 403) &&
            rejection?.status === status &&
            typeof rejection.error === "string"
            ? new RemoteWorkspaceError({
                reason: "rejected",
                status,
                detail: safeError(rejection.error),
              })
            : new RemoteWorkspaceError({ reason: "response", status }),
        );
      }),
    );
    if (status === 403 || (status === 400 && result.success)) {
      return yield* new RemoteWorkspaceError({ reason: "response", status });
    }
    const payload = asObject(result.output);
    let output = result.output;
    if (tool === "project_validate" && payload) {
      const continuation = asObject(payload.continuation);
      const items = asObject(continuation?.arguments)?.items;
      // The REST model projection keeps only the server-generated observation call for a handoff.
      // A successful reply to this project-bound dispatch supplies its scope.
      const jobId =
        payload.execution_state === "pending" &&
        result.success &&
        continuation?.tool === "observe_jobs" &&
        Array.isArray(items) &&
        items.length === 1
          ? asObject(items[0])?.job_id
          : payload.execution_state !== "pending" &&
              payload.project === project &&
              (payload.terminal === false || payload.promoted_to_job === true)
            ? payload.job_id
            : undefined;
      if (
        payload.execution_state === "pending" &&
        (typeof jobId !== "string" ||
          !jobIdPattern.test(jobId) ||
          (payload.project !== undefined && payload.project !== project))
      ) {
        return yield* new RemoteWorkspaceError({ reason: "response", status });
      }
      if (typeof jobId === "string" && jobIdPattern.test(jobId)) {
        job = { id: jobId, handle: yield* handleFor(jobId) };
        output = { ...payload, job_handle: job.handle };
      }
    }
    if (tool === "list_jobs" && result.success) {
      if (!Array.isArray(payload?.jobs)) {
        return yield* new RemoteWorkspaceError({ reason: "response", status });
      }
      const jobs = yield* Effect.forEach(payload.jobs, (entry) => {
        const row = asObject(entry);
        return row?.project === project &&
          row.session_id == null &&
          asObject(row.validation) !== undefined &&
          typeof row.job_id === "string" &&
          jobIdPattern.test(row.job_id)
          ? handleFor(row.job_id).pipe(Effect.map((job_handle) => [{ ...row, job_handle }]))
          : Effect.succeed([]);
      });
      output = { jobs: jobs.flat(), truncated: payload.truncated === true };
    }
    return {
      success: result.success,
      output: translateOutput(output, job),
      ...(result.error === undefined ? {} : { error: safeError(result.error) }),
    };
  });

  return RemoteWorkspace.of({
    targetForProject: (projectId) => {
      if (config === undefined) return undefined;
      const project = config.projects.get(projectId);
      return project === undefined
        ? undefined
        : { project, originFingerprint: config.originFingerprint };
    },
    isThreadBound: Effect.fn("RemoteWorkspace.isThreadBound")(function* (threadId) {
      if (!config?.projects.size) return false;
      const thread = yield* projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
      return thread?.deletedAt === null && config.projects.has(thread.projectId);
    }),
    call,
  });
});

export const layer = Layer.effect(RemoteWorkspace, make);
