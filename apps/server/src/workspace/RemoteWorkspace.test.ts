import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { FetchHttpClient } from "effect/http";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RemoteWorkspace from "./RemoteWorkspace.ts";

const first = ThreadId.make("thread:first");
const second = ThreadId.make("thread:second");
const unbound = ThreadId.make("thread:unbound");
const authority = { providerInstanceId: ProviderInstanceId.make("fixture") };
const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-workspace-" });
const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const withWorkspace = <E>(
  test: Effect.Effect<void, E, RemoteWorkspace.RemoteWorkspace>,
  fetch: typeof globalThis.fetch,
  modes?: {
    current?: RuntimeMode;
    started?: { runtimeMode: RuntimeMode; interactionMode: "plan" | "default" } | null;
  },
  symlink = false,
) =>
  Effect.gen(function* () {
    const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bindingFile = path.join(stateDir, "remote-workspace.json");
    const configFile = symlink ? path.join(stateDir, "fixture.json") : bindingFile;
    yield* fs.writeFileString(
      configFile,
      JSON.stringify({
        url: ["https:", "", "webcodex.invalid"].join("/"),
        projects: { [first]: "agent:runner:first", [second]: "agent:runner:second" },
      }),
      { mode: 0o600 },
    );
    if (symlink) yield* fs.symlink(configFile, bindingFile);
    yield* fs.makeDirectory(secretsDir, { recursive: true });
    yield* fs.writeFileString(path.join(secretsDir, "remote-workspace-pat.bin"), "fixture-value", {
      mode: 0o600,
    });
    const thread = (id: ThreadId) =>
      ({
        projectId: ProjectId.make(id),
        deletedAt: null,
        interactionMode: "default",
        runtimeMode: modes?.current ?? "full-access",
      }) as OrchestrationV2AppThread;
    yield* test.pipe(
      Effect.provide(
        RemoteWorkspace.layer.pipe(
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              findThread: (id) => Effect.succeed(thread(id)),
              getActiveTurnAuthority: (id) =>
                Effect.succeed({
                  thread: thread(id),
                  startedModes:
                    modes?.started === null
                      ? undefined
                      : (modes?.started ?? {
                          runtimeMode: "full-access",
                          interactionMode: "default",
                        }),
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerSecretStore)({
              get: () => Effect.succeedSome(new TextEncoder().encode("fixture-value")),
              getOrCreateRandom: () => Effect.succeed(new Uint8Array(32).fill(7)),
            }),
          ),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(nodeLayer))));

it.effect("scopes and flattens remote reads and translates the continuation", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      assert.isFalse(yield* workspace.isThreadBound(unbound));
      const missing = yield* workspace.call(unbound, "read_files", {}).pipe(Effect.flip);
      assert.equal(missing.reason, "unbound");
      assert.isTrue(yield* workspace.isThreadBound(first));
      const result = yield* workspace.call(first, "read_files", {
        project: "agent:runner:second",
        items: [{ path: "notes.txt" }],
      });
      assert.deepEqual(result.output, {
        items: [{ path: "notes.txt", index: 0, success: true, text: "notes", read_revision: 42 }],
        suggested_call: {
          tool: "remote_read_files",
          arguments: { items: [{ path: "notes.txt", start_line: 2, expected_read_revision: 42 }] },
        },
        recovery: {
          tool: "remote_read_files",
          follow_up_kind: "mechanically_followable",
          arguments: { items: [{ path: "notes.txt" }] },
        },
      });
    }),
    async (url, init) => {
      assert.equal(new URL(String(url)).pathname, "/api/tools/call");
      assert.equal(init?.redirect, "error");
      assert.isNull(new Headers(init?.headers).get("traceparent"));
      assert.deepEqual(JSON.parse(String(init?.body)), {
        tool: "read_files",
        params: { project: "agent:runner:first", items: [{ path: "notes.txt" }] },
      });
      return Response.json({
        success: true,
        output: {
          project: "agent:runner:first",
          job_project: "agent:runner:second",
          candidates: [{ name: "another checkout" }],
          items: [
            {
              path: "notes.txt",
              index: 0,
              success: true,
              output: { text: "notes", read_revision: 42 },
            },
          ],
          suggested_call: {
            tool: "read_files",
            arguments: {
              project: "agent:runner:first",
              items: [{ path: "notes.txt", start_line: 2, expected_read_revision: 42 }],
            },
          },
          recovery: {
            tool: "read_files",
            follow_up_kind: "mechanically_followable",
            arguments: { project: "agent:runner:first", items: [{ path: "notes.txt" }] },
          },
        },
      });
    },
  ),
);

it.effect("accepts a validation job handle only in the project that issued it", () => {
  const jobId = "wc_job_fixture";
  const calls: string[] = [];
  return withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const started = yield* workspace.call(
        first,
        "project_validate",
        { action: "check" },
        authority,
      );
      assert.isObject(started.output);
      const jobHandle = Reflect.get(started.output as object, "job_handle");
      assert.isString(jobHandle);
      assert.deepEqual(Reflect.get(started.output as object, "continuation"), {
        follow_up_kind: "fallback_recovery",
        tool: "remote_observe_job",
        arguments: {
          job_handle: jobHandle,
          after_observation_token: "fixture-cursor",
          wait_secs: 45,
        },
      });
      for (const [thread, handle] of [
        [second, jobHandle],
        [first, jobId],
      ] as const) {
        const error = yield* workspace
          .call(thread, "observe_jobs", { job_handle: handle })
          .pipe(Effect.flip);
        assert.equal(error.reason, "job");
      }
      yield* workspace.call(first, "observe_jobs", { job_handle: jobHandle, wait_secs: 5 });
      yield* workspace.call(first, "stop_job", { job_handle: jobHandle }, authority);
      assert.deepEqual(calls, ["project_validate", "observe_jobs", "stop_job"]);
    }),
    async (_url, init) => {
      const { tool, params } = JSON.parse(String(init?.body));
      calls.push(tool);
      if (tool === "project_validate") {
        assert.deepEqual(params, { project: "agent:runner:first", action: "check" });
        return Response.json({
          success: true,
          output: {
            execution_state: "pending",
            continuation: {
              follow_up_kind: "fallback_recovery",
              tool: "observe_jobs",
              arguments: {
                items: [{ job_id: jobId, after_observation_token: "fixture-cursor" }],
                wait_secs: 55,
                wake_on: "terminal",
              },
            },
          },
        });
      }
      assert.deepEqual(
        params,
        tool === "stop_job"
          ? { project: "agent:runner:first", job_id: jobId, confirm: true }
          : { items: [{ job_id: jobId }], wait_secs: 5 },
      );
      return Response.json({ success: true, output: {} });
    },
  );
});

it.effect("rejects an async handoff that names another project", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const error = yield* workspace
        .call(first, "project_validate", { action: "check" }, authority)
        .pipe(Effect.flip);
      assert.equal(error.reason, "response");
    }),
    async () =>
      Response.json({
        success: true,
        output: {
          project: "agent:runner:second",
          execution_state: "pending",
          continuation: {
            tool: "observe_jobs",
            arguments: { items: [{ job_id: "job_from_another_project" }] },
          },
        },
      }),
  ),
);

it.effect.each([
  { current: "approval-required" },
  { started: { runtimeMode: "approval-required", interactionMode: "default" } },
  { started: { runtimeMode: "full-access", interactionMode: "plan" } },
  { started: null },
  { ceiling: "approval-required" },
] as const)("blocks remote effects above the authorized modes (%o)", (modes) =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const caller = "ceiling" in modes ? { ...authority, ceiling: modes.ceiling } : authority;
      const edit = yield* workspace.call(first, "edit_project_files", {}, caller).pipe(Effect.flip);
      assert.equal(edit.reason, "read_only");
      const run = yield* workspace
        .call(first, "project_validate", { action: "check" }, caller)
        .pipe(Effect.flip);
      assert.equal(run.reason, "full_access_required");
    }),
    () => Promise.reject(new Error("Unexpected WebCodex request")),
    "ceiling" in modes ? undefined : modes,
  ),
);

it.effect("recovers an admitted check after a lost reply without redispatching", () => {
  const calls: string[] = [];
  const project = "agent:runner:first";
  const id = "wc_job_recovery_fixture";
  return withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const error = yield* workspace
        .call(first, "project_validate", { action: "check" }, authority)
        .pipe(Effect.flip);
      assert.equal(error.reason, "request");
      assert.include(error.message, "remote_list_jobs");
      const result = yield* workspace.call(first, "list_jobs", {});
      assert.isObject(result.output);
      const jobs = Reflect.get(result.output as object, "jobs");
      assert.lengthOf(jobs, 1);
      const jobHandle = jobs[0].job_handle;
      assert.isString(jobHandle);
      assert.deepEqual(jobs, [{ status: "running", job_handle: jobHandle, validation: {} }]);
      yield* workspace.call(first, "observe_jobs", { job_handle: jobHandle });
      yield* workspace.call(first, "stop_job", { job_handle: jobHandle }, authority);
      assert.deepEqual(calls, ["project_validate", "list_jobs", "observe_jobs", "stop_job"]);
    }),
    async (_url, init) => {
      const { tool, params } = JSON.parse(String(init?.body));
      calls.push(tool);
      if (tool === "project_validate") {
        assert.equal(params.project, project);
        throw new Error("Fixture connection dropped after job admission");
      }
      if (tool === "list_jobs") {
        assert.deepEqual(params, { project });
        return Response.json({
          success: true,
          output: {
            jobs: [
              { project, job_id: id, status: "running", validation: {} },
              { project, session_id: "different-session", job_id: "session_job", validation: {} },
              { project, job_id: "non_validation_job" },
              { project: "agent:runner:second", job_id: "other_project_job", validation: {} },
            ],
          },
        });
      }
      return Response.json({ success: true, output: {} });
    },
  );
});

it.effect("distinguishes malformed replies from safe request rejections", () =>
  withWorkspace(
    Effect.gen(function* () {
      const workspace = yield* RemoteWorkspace.RemoteWorkspace;
      const fail = workspace.call(first, "read_files", {}).pipe(Effect.flip);
      const invalid = yield* fail;
      assert.equal(invalid.reason, "response");
      assert.include(invalid.message, "invalid tool response");
      const badInput = yield* fail;
      assert.equal(badInput.reason, "rejected");
      assert.include(badInput.message, "path is required");
      const denied = yield* fail;
      assert.equal(denied.reason, "rejected");
      assert.include(denied.message, "Tool permission denied");
      assert.notInclude(denied.message, "agent:runner:second");
      const unauthorized = yield* fail;
      assert.equal(unauthorized.reason, "response");
      assert.notInclude(unauthorized.message, "opaque fixture");
      const unavailable = yield* fail;
      assert.equal(unavailable.reason, "response");
      assert.notInclude(unavailable.message, "opaque fixture");
    }),
    (() => {
      const responses = [
        new Response("not JSON"),
        Response.json({ status: 400, error: "path is required" }, { status: 400 }),
        Response.json(
          { status: 403, error: "Tool permission denied for agent:runner:second" },
          { status: 403 },
        ),
        Response.json({ status: 401, error: "opaque fixture" }, { status: 401 }),
        Response.json({ status: 500, error: "opaque fixture" }, { status: 500 }),
      ];
      return async () => responses.shift()!;
    })(),
  ),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses a binding symlink even when its target is a private regular file",
  () =>
    withWorkspace(
      Effect.gen(function* () {
        const workspace = yield* RemoteWorkspace.RemoteWorkspace;
        assert.isUndefined(workspace.targetForProject(ProjectId.make(first)));
      }),
      () => Promise.reject(new Error("Unexpected WebCodex request")),
      undefined,
      true,
    ),
);
