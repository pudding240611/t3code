// @effect-diagnostics nodeBuiltinImport:off - guarded reads need the no-follow and nonblocking open flags.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import {
  ProjectId,
  RemoteWorkspaceRpcError,
  RemoteWorkspaceTarget,
  type ProviderInstanceId,
  type RemoteWorkspaceConfigureInput,
  type RemoteWorkspaceListProjectJobsInput,
  type RemoteWorkspaceProjectJobs,
  type RemoteWorkspaceSetProjectBindingInput,
  type RemoteWorkspaceStatus,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const Config = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    projects: Schema.Record(ProjectId, RemoteWorkspaceTarget),
  }),
);
const ToolResult = Schema.Struct({
  success: Schema.Boolean,
  output: Schema.Json,
  error: Schema.optionalKey(Schema.String),
});
const decodeConfig = Schema.decodeEffect(Config);
const encodeConfig = Schema.encodeEffect(Config);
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
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const isTarget = Schema.is(RemoteWorkspaceTarget);

const parseOrigin = (value: string): string | undefined => {
  const url = URL.parse(value);
  if (
    url === null ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
    !/^https?:\/\/[^/?#\\\s@]+\/?$/i.test(value) ||
    url.pathname !== "/"
  ) {
    return undefined;
  }
  return url.origin;
};

const isMissing = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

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
    readonly getStatus: () => Effect.Effect<RemoteWorkspaceStatus>;
    readonly configure: (
      input: RemoteWorkspaceConfigureInput,
    ) => Effect.Effect<RemoteWorkspaceStatus, RemoteWorkspaceRpcError>;
    readonly setProjectBinding: (
      input: RemoteWorkspaceSetProjectBindingInput,
    ) => Effect.Effect<RemoteWorkspaceStatus, RemoteWorkspaceRpcError>;
    readonly listProjectJobs: (
      input: RemoteWorkspaceListProjectJobsInput,
    ) => Effect.Effect<RemoteWorkspaceProjectJobs, RemoteWorkspaceRpcError>;
    readonly targetForProject: (
      projectId: ProjectId,
    ) => Effect.Effect<
      { readonly project: string; readonly originFingerprint: string } | undefined
    >;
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

const validationJobs = (entries: ReadonlyArray<Schema.Json>, project: string) =>
  entries.flatMap((entry) => {
    const row = asObject(entry);
    const validation = asObject(row?.validation);
    const jobId = row?.job_id;
    return row?.project === project &&
      row.session_id == null &&
      validation !== undefined &&
      typeof jobId === "string" &&
      jobIdPattern.test(jobId)
      ? [{ row, validation, jobId }]
      : [];
  });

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
  const mac = yield* Mac.Mac;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const secrets = yield* ServerSecretStore;
  const { stateDir, secretsDir } = yield* ServerConfig;
  const platform = yield* HostProcess.Platform;
  const bindingFile = path.join(stateDir, remoteWorkspaceBindingFile);
  const patFile = path.join(secretsDir, `${tokenSecretName}.bin`);
  const stateLock = yield* Semaphore.make(1);
  const bindingError = new RemoteWorkspaceRpcError({ reason: "binding_file" });
  const patError = new RemoteWorkspaceRpcError({ reason: "pat_file" });
  const statFile = (file: string) =>
    fs.lstat(file).pipe(
      Effect.asSome,
      Effect.catchIf(isMissing, () => Effect.succeedNone),
    );

  const readPrivateFile = Effect.fn("RemoteWorkspace.readPrivateFile")(function* (
    file: string,
    error: RemoteWorkspaceRpcError,
  ) {
    const info = yield* statFile(file).pipe(Effect.mapError(() => error));
    if (Option.isNone(info)) return undefined;
    if (info.value.type !== "File") return yield* error;
    // Validate the opened handle so an external replacement cannot bypass the path check.
    return yield* Effect.tryPromise({
      try: async () => {
        const handle = await NodeFSP.open(
          file,
          NodeFS.constants.O_RDONLY |
            (NodeFS.constants.O_NOFOLLOW ?? 0) |
            (NodeFS.constants.O_NONBLOCK ?? 0),
        );
        try {
          const opened = await handle.stat({ bigint: true });
          if (
            !opened.isFile() ||
            (platform !== "win32" && (opened.mode & 0o077n) !== 0n) ||
            opened.dev !== info.value.dev ||
            opened.ino !== Option.getOrUndefined(info.value.ino)
          ) {
            return undefined;
          }
          return decoder.decode(await handle.readFile());
        } finally {
          await handle.close();
        }
      },
      catch: () => error,
    }).pipe(
      Effect.filterOrFail(
        (contents) => contents !== undefined,
        () => error,
      ),
    );
  });
  const loadBinding = Effect.fn("RemoteWorkspace.loadBinding")(function* () {
    const contents = yield* readPrivateFile(bindingFile, bindingError);
    if (contents === undefined) return undefined;
    const config = yield* decodeConfig(contents).pipe(Effect.mapError(() => bindingError));
    const origin = parseOrigin(config.url);
    if (origin === undefined)
      return yield* new RemoteWorkspaceRpcError({ reason: "invalid_endpoint" });
    return { origin, projects: config.projects };
  });
  const loadPat = Effect.fn("RemoteWorkspace.loadPat")(function* () {
    const contents = yield* readPrivateFile(patFile, patError);
    if (contents === undefined) return undefined;
    const token = contents.trim();
    if (!tokenPattern.test(token))
      return yield* new RemoteWorkspaceRpcError({ reason: "invalid_pat" });
    return token;
  });
  const loadIdentity = Effect.fn("RemoteWorkspace.loadIdentity")(function* (origin: string) {
    return {
      origin,
      endpoint: new URL("/api/tools/call", origin).href,
      originFingerprint: yield* digest.digestHex(Digest.sha256, encoder.encode(origin)),
      signer: yield* PayloadSigner.fromSecret(
        yield* secrets.getOrCreateRandom("remote-workspace-signing", 32),
      ).pipe(Effect.provideService(Mac.Mac, mac)),
    };
  });

  let identity: Effect.Success<ReturnType<typeof loadIdentity>> | undefined;
  const loadState = Effect.fn("RemoteWorkspace.loadState")(function* () {
    const binding = yield* loadBinding().pipe(Effect.result);
    const pat = yield* loadPat().pipe(Effect.result);
    const saved = binding._tag === "Success" ? binding.success : undefined;
    const token = pat._tag === "Success" ? pat.success : undefined;
    let configIssue =
      binding._tag === "Failure"
        ? "The WebCodex binding file is invalid or cannot be read safely."
        : pat._tag === "Failure"
          ? "The WebCodex personal access token file is invalid or cannot be read safely."
          : null;
    let active;
    if (saved !== undefined && token !== undefined) {
      if (identity?.origin !== saved.origin) {
        identity = yield* loadIdentity(saved.origin).pipe(Effect.orElseSucceed(() => undefined));
      }
      if (identity === undefined) {
        configIssue = "The WebCodex job signing key is unavailable.";
      } else {
        active = { ...identity, token, projects: saved.projects };
      }
    }
    const status: RemoteWorkspaceStatus = {
      configured: active !== undefined,
      endpoint: saved?.origin ?? null,
      patConfigured: token !== undefined,
      configIssue,
      bindings: saved?.projects ?? {},
    };
    return { binding, pat, active, status };
  });
  let state = yield* loadState();
  if (state.status.configIssue !== null) yield* Effect.logWarning(state.status.configIssue);

  const refresh = Effect.fn("RemoteWorkspace.refresh")(function* () {
    state = yield* loadState();
    return state;
  });
  const current = stateLock.withPermits(1)(refresh());
  const getStatus = Effect.fn("RemoteWorkspace.getStatus")(function* () {
    return (yield* current).status;
  });

  const requireRegularFile = Effect.fn("RemoteWorkspace.requireRegularFile")(function* (
    file: string,
    error: RemoteWorkspaceRpcError,
  ) {
    const info = yield* statFile(file).pipe(Effect.mapError(() => error));
    if (Option.isSome(info) && info.value.type !== "File") return yield* error;
  });
  const syncDirectory = (directory: string) =>
    platform === "win32"
      ? Effect.void
      : Effect.scoped(fs.open(directory, { flag: "r" }).pipe(Effect.flatMap((file) => file.sync)));
  const writeBinding = Effect.fn("RemoteWorkspace.writeBinding")(
    function* (origin: string, projects: RemoteWorkspaceStatus["bindings"]) {
      const contents = yield* encodeConfig({ url: origin, projects });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({
            directory: stateDir,
            prefix: "remote-workspace-",
          });
          const temp = path.join(dir, "bindings.json");
          yield* Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fs.open(temp, { flag: "wx", mode: 0o600 });
              yield* file.writeAll(encoder.encode(contents));
              if (platform !== "win32") yield* fs.chmod(temp, 0o600);
              yield* file.sync;
            }),
          );
          yield* requireRegularFile(bindingFile, bindingError);
          yield* fs.rename(temp, bindingFile);
          yield* syncDirectory(stateDir);
        }),
      );
    },
    Effect.mapError(() => bindingError),
  );
  const removePat = secrets.remove(tokenSecretName).pipe(
    Effect.andThen(syncDirectory(secretsDir)),
    Effect.mapError(() => patError),
  );

  const configure = Effect.fn("RemoteWorkspace.configure")(
    function* (input: RemoteWorkspaceConfigureInput) {
      yield* requireRegularFile(bindingFile, bindingError);
      yield* requireRegularFile(patFile, patError);
      if (input.action === "revoke") {
        yield* removePat;
        yield* fs.remove(bindingFile).pipe(
          Effect.catchIf(isMissing, () => Effect.void),
          Effect.andThen(syncDirectory(stateDir)),
          Effect.mapError(() => bindingError),
        );
        return;
      }
      const { status, pat } = yield* refresh();
      const endpoint = input.endpoint === undefined ? undefined : parseOrigin(input.endpoint);
      if (input.endpoint !== undefined && endpoint === undefined) {
        return yield* new RemoteWorkspaceRpcError({ reason: "invalid_endpoint" });
      }
      const token = input.pat == null ? input.pat : Redacted.value(input.pat).trim();
      if (typeof token === "string" && !tokenPattern.test(token)) {
        return yield* new RemoteWorkspaceRpcError({ reason: "invalid_pat" });
      }
      if (typeof token === "string" && endpoint === undefined && status.endpoint === null) {
        return yield* new RemoteWorkspaceRpcError({ reason: "endpoint_required" });
      }
      const changeOrigin = endpoint !== undefined && endpoint !== status.endpoint;
      // A replacement origin must never receive a credential saved for the previous one.
      if (changeOrigin && token === undefined && (status.patConfigured || pat._tag === "Failure")) {
        return yield* new RemoteWorkspaceRpcError({ reason: "pat_required_for_origin_change" });
      }
      if (token === null || changeOrigin) yield* removePat;
      if (endpoint !== undefined) yield* writeBinding(endpoint, status.bindings);
      if (typeof token === "string") {
        yield* secrets.set(tokenSecretName, encoder.encode(token)).pipe(
          Effect.andThen(syncDirectory(secretsDir)),
          Effect.mapError(() => patError),
        );
      }
    },
    (effect) =>
      stateLock.withPermits(1)(
        effect.pipe(
          Effect.onExit(() => refresh()),
          Effect.map(() => state.status),
          Effect.uninterruptible,
        ),
      ),
  );

  const setProjectBinding = Effect.fn("RemoteWorkspace.setProjectBinding")(
    function* ({ projectId, target }: RemoteWorkspaceSetProjectBindingInput) {
      if (target !== null && !isTarget(target)) {
        return yield* new RemoteWorkspaceRpcError({ reason: "invalid_target" });
      }
      yield* requireRegularFile(bindingFile, bindingError);
      const { binding, status } = yield* refresh();
      if (binding._tag === "Failure") return yield* binding.failure;
      if (binding.success === undefined) {
        if (target === null) return;
        return yield* new RemoteWorkspaceRpcError({ reason: "endpoint_required" });
      }
      const projects: Record<ProjectId, string> = { ...status.bindings };
      const updated = target === null ? projects : { ...projects, [projectId]: target };
      if (target === null) delete projects[projectId];
      yield* writeBinding(binding.success.origin, updated);
    },
    (effect) =>
      stateLock.withPermits(1)(
        effect.pipe(
          Effect.onExit(() => refresh()),
          Effect.map(() => state.status),
          Effect.uninterruptible,
        ),
      ),
  );

  type ActiveConfig = NonNullable<typeof state.active>;
  const projectTarget = (config: ActiveConfig | undefined, projectId: ProjectId) =>
    config === undefined || !Object.hasOwn(config.projects, projectId)
      ? undefined
      : config.projects[projectId];

  const requestTool = Effect.fn("RemoteWorkspace.requestTool")(function* (
    config: ActiveConfig,
    tool: Tool,
    params: JsonObject,
  ) {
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
    return {
      status,
      result: {
        ...result,
        ...(result.error === undefined ? {} : { error: safeError(result.error) }),
      },
    };
  });

  const call = Effect.fn("RemoteWorkspace.call")(function* (
    threadId: ThreadId,
    tool: Tool,
    args: JsonObject,
    authority?: { readonly providerInstanceId: ProviderInstanceId; readonly ceiling?: RuntimeMode },
  ) {
    const mutates =
      tool === "edit_project_files" || tool === "project_validate" || tool === "stop_job";
    const { thread, startedModes } = yield* (
      mutates && authority !== undefined
        ? projections.getActiveTurnAuthority(threadId, authority.providerInstanceId)
        : projections
            .findThread(threadId)
            .pipe(Effect.map((thread) => ({ thread, startedModes: undefined })))
    ).pipe(Effect.mapError(() => new RemoteWorkspaceError({ reason: "unbound" })));
    const { active: config } = yield* current;
    const project =
      thread?.deletedAt === null ? projectTarget(config, thread.projectId) : undefined;
    if (thread === null || config === undefined || project === undefined) {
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
    const { result, status } = yield* requestTool(config, tool, params);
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
      const jobs = yield* Effect.forEach(validationJobs(payload.jobs, project), ({ row, jobId }) =>
        handleFor(jobId).pipe(Effect.map((job_handle) => ({ ...row, job_handle }))),
      );
      output = { jobs, truncated: payload.truncated === true };
    }
    return {
      success: result.success,
      output: translateOutput(output, job),
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  });

  const listProjectJobs = Effect.fn("RemoteWorkspace.listProjectJobs")(function* ({
    projectId,
  }: RemoteWorkspaceListProjectJobsInput) {
    const { active } = yield* current;
    const project = projectTarget(active, projectId);
    if (active === undefined || project === undefined) {
      return yield* new RemoteWorkspaceRpcError({ reason: "unbound" });
    }
    const unavailable = new RemoteWorkspaceRpcError({ reason: "jobs_unavailable" });
    const { result } = yield* requestTool(active, "list_jobs", { project }).pipe(
      Effect.mapError(() => unavailable),
    );
    const payload = asObject(result.output);
    if (!result.success || !Array.isArray(payload?.jobs)) return yield* unavailable;
    const snapshot = yield* current;
    if (
      snapshot.active?.origin !== active.origin ||
      snapshot.active.token !== active.token ||
      projectTarget(snapshot.active, projectId) !== project
    ) {
      return yield* unavailable;
    }
    const safeLabel = (value: Schema.Json | undefined) =>
      typeof value === "string" && jobIdPattern.test(value) && !value.includes(active.token)
        ? value
        : null;
    const timestamp = (value: Schema.Json | undefined) =>
      typeof value === "number" && Number.isSafeInteger(value) ? value : null;
    const jobs = validationJobs(payload.jobs, project).flatMap(({ row, validation, jobId }) => {
      const status = safeLabel(row.status);
      if (jobId.includes(active.token) || status === null) return [];
      return [
        {
          jobId,
          status,
          action: safeLabel(validation.action ?? validation.tool ?? validation.kind),
          createdAt: timestamp(row.created_at),
          startedAt: timestamp(row.started_at),
          endedAt: timestamp(row.ended_at),
        },
      ];
    });
    return { jobs, truncated: payload.truncated === true };
  });

  return RemoteWorkspace.of({
    getStatus,
    configure,
    setProjectBinding,
    listProjectJobs,
    targetForProject: Effect.fn("RemoteWorkspace.targetForProject")(function* (projectId) {
      const { active } = yield* current;
      const project = projectTarget(active, projectId);
      return active === undefined || project === undefined
        ? undefined
        : { project, originFingerprint: active.originFingerprint };
    }),
    isThreadBound: Effect.fn("RemoteWorkspace.isThreadBound")(function* (threadId) {
      if (!(yield* current).active) return false;
      const thread = yield* projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null));
      return (
        thread?.deletedAt === null && projectTarget(state.active, thread.projectId) !== undefined
      );
    }),
    call,
  });
});

export const layer = Layer.effect(RemoteWorkspace, make);
