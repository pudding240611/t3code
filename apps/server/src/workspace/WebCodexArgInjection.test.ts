import { describe, expect, it } from "vite-plus/test";
import { injectToolArguments, validateAndRewriteToolArguments } from "./WebCodexArgInjection.ts";

const project = "agent:bound-runner:project-a";
const injection = {
  toolName: "call_runtime_tool",
  effectiveToolName: "run_process",
  project,
  trustedSubpaths: ["src"],
  effectiveMeta: {
    hasEnvParam: true,
    hasProjectParam: false,
    hasProjectIdParam: true,
    additionalPropertiesFalse: true,
  },
  promoted: false,
  serverTimeZone: "Etc/UTC",
};

describe("WebCodex argument preparation", () => {
  it("injects project_id, trusted cwd and missing env defaults in a wrapped call", () => {
    const original = { tool: "run_process", arguments: { env: { FORCE_COLOR: "1" } } };
    expect(injectToolArguments(original, injection)).toMatchObject({
      ok: true,
      args: {
        tool: "run_process",
        arguments: { project_id: project, cwd: "src", env: { TZ: "Etc/UTC", FORCE_COLOR: "1" } },
      },
      effectiveArgs: { project_id: project, cwd: "src", env: { TZ: "Etc/UTC", FORCE_COLOR: "1" } },
    });
    expect(original.arguments.env).toEqual({ FORCE_COLOR: "1" });
    const noEnv = injectToolArguments(
      { tool: "run_process" },
      {
        ...injection,
        effectiveMeta: { ...injection.effectiveMeta, hasEnvParam: false },
      },
    );
    expect(noEnv).toMatchObject({ ok: true, effectiveArgs: { cwd: "src", project_id: project } });
    expect(noEnv).not.toHaveProperty("effectiveArgs.env");
    expect(
      injectToolArguments({}, { ...injection, trustedSubpaths: ["src", "test"] }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('explicit "cwd"'),
    });
  });

  it("binds project and runner aliases without mutating the caller's arguments", () => {
    const args = {
      payload: { project: "~p1", client_id: "[redacted-host]", path: "/workspace/src/main.ts" },
    };
    expect(
      validateAndRewriteToolArguments(args, "observe_browser", "read", project, ["src"]),
    ).toEqual({
      ok: true,
      args: { payload: { project, client_id: "bound-runner", path: "src/main.ts" } },
    });
    expect(args.payload.client_id).toBe("[redacted-host]");
    expect(
      validateAndRewriteToolArguments(
        { project: "agent:bound-runner:project-b" },
        "read_files",
        "read",
        project,
        undefined,
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("Cross-project") });
    expect(
      validateAndRewriteToolArguments(
        { client_id: "other-runner" },
        "observe_browser",
        "read",
        project,
        undefined,
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("Cross-runner") });
  });

  it("exports the server timezone when the shell schema has no env field", () => {
    expect(
      injectToolArguments(
        { command: "date" },
        {
          ...injection,
          toolName: "run_shell",
          effectiveToolName: "run_shell",
          effectiveMeta: { ...injection.effectiveMeta, hasEnvParam: false },
          serverTimeZone: "zone'with quote",
        },
      ),
    ).toMatchObject({
      ok: true,
      effectiveArgs: { command: "export TZ='zone'\\''with quote' NO_COLOR=1; date" },
    });
  });

  it.each([
    {
      platform: "unix",
      expected: { executable: "env", args: ["TZ=Etc/UTC", "NO_COLOR=1", "node", "a b", "--flag"] },
    },
    { platform: "windows", expected: { executable: "node", args: ["a b", "--flag"] } },
  ] as const)(
    "prepares literal process arguments on $platform without an env field",
    ({ platform, expected }) => {
      expect(
        injectToolArguments(
          { tool: "run_process", arguments: { executable: "node", args: ["a b", "--flag"] } },
          {
            ...injection,
            effectiveMeta: { ...injection.effectiveMeta, hasEnvParam: false },
            runnerPlatform: platform,
          },
        ),
      ).toMatchObject({ ok: true, effectiveArgs: expected });
    },
  );
});
