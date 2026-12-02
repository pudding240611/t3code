// @effect-diagnostics nodeBuiltinImport:off -- Raw Git path bytes, no-follow file handles, and process groups need Node APIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import { ignoredCheckInputs, installCheckInputs } from "@t3tools/shared/checkChangedInputs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  GitRevision,
  VerificationRecipe,
  type VerificationRecord,
  type WorkspaceRevision,
} from "./verificationRecord.ts";

const isRecipe = Schema.is(VerificationRecipe);
const isGitRevision = Schema.is(GitRevision);
const executionFailed = () => new RevisionVerificationError({ reason: "execution_failed" });
const onHost = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: executionFailed });
const hashText = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const gitOptions = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const gitEnvironment = () =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const missingFile = (error: unknown) => {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
  throw error;
};
const gitRead = (cwd: string, args: readonly string[], signal: AbortSignal) =>
  new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      [...gitOptions, ...args],
      { cwd, signal, env: gitEnvironment(), maxBuffer: 8_000_000 },
      (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
    );
  });

export const legacyWorkspaceRevision = Effect.fn("RevisionVerification.legacyWorkspaceRevision")(
  function* (cwd: string, strict = false) {
    return yield* onHost(async (signal) => {
      const root = await NodeFSP.realpath(cwd);
      const workspace = await NodeFSP.stat(root, { bigint: true });
      const hash = NodeCrypto.createHash("sha256").update(
        `${root}\0${workspace.dev}\0${workspace.ino}\0`,
      );
      const git = async (
        args: string[],
        read: (stdout: NodeJS.ReadableStream) => Promise<void>,
      ) => {
        const child = NodeChildProcess.spawn(
          "git",
          [...gitOptions, ...(strict ? ["-c", "core.filemode=true"] : []), ...args],
          {
            cwd: root,
            env: strict ? gitEnvironment() : process.env,
            signal,
            stdio: ["ignore", "pipe", "ignore"],
          },
        );
        const closed = new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        const [code] = await Promise.all([closed, read(child.stdout)]);
        return code;
      };
      let head = "";
      const status = await git(["rev-parse", "--verify", "--quiet", "HEAD"], async (stdout) => {
        for await (const chunk of stdout) head += chunk.toString();
      });
      if (status !== 0 && status !== 1) throw new Error("Could not read the workspace HEAD.");
      for (const args of [[], ["--cached"]]) {
        const diff = NodeCrypto.createHash("sha256");
        const code = await git(
          [
            "diff",
            "--binary",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--ignore-submodules=none",
            "--submodule=diff",
            ...args,
            "--",
          ],
          async (stdout) => {
            for await (const chunk of stdout) diff.update(chunk);
          },
        );
        if (code !== 0) throw new Error("Could not read the workspace diff.");
        hash.update(diff.digest());
      }
      const code = await git(
        ["ls-files", "-z", "--others", "--exclude-standard"],
        async (stdout) => {
          let pending = Buffer.alloc(0);
          for await (const chunk of stdout) {
            pending = Buffer.concat([pending, Buffer.from(chunk)]);
            for (let end = pending.indexOf(0); end !== -1; end = pending.indexOf(0)) {
              signal.throwIfAborted();
              const name = pending.subarray(0, end);
              pending = pending.subarray(end + 1);
              const file = Buffer.concat([Buffer.from(root + NodePath.sep), name]);
              const content = NodeCrypto.createHash("sha256");
              const info = await NodeFSP.lstat(file);
              if (info.isSymbolicLink())
                content.update(await NodeFSP.readlink(file, { encoding: "buffer" }));
              else if (info.isFile()) {
                await using opened = await NodeFSP.open(
                  file,
                  NodeFS.constants.O_RDONLY |
                    NodeFS.constants.O_NOFOLLOW |
                    NodeFS.constants.O_NONBLOCK,
                );
                if (!(await opened.stat()).isFile())
                  throw new Error("Untracked workspace entry changed type.");
                for await (const data of opened.createReadStream({ autoClose: false, signal }))
                  content.update(data);
              } else throw new Error("Could not fingerprint an untracked workspace entry.");
              hash.update(name).update(`\0${info.mode}\0`).update(content.digest());
            }
          }
        },
      );
      if (code !== 0) throw new Error("Could not list untracked workspace files.");
      return { headCommit: head.trim() || null, dirtyFingerprint: hash.digest("hex") };
    }).pipe(
      Effect.timeout("30 seconds"),
      Effect.orElseSucceed(() => ({ headCommit: null, dirtyFingerprint: null })),
    );
  },
);

export const isSameRevision = (
  expected: WorkspaceRevision | null,
  current: WorkspaceRevision | null,
) =>
  expected !== null &&
  current !== null &&
  expected.head === current.head &&
  expected.identity === current.identity &&
  expected.fingerprint === current.fingerprint &&
  expected.checkInputsFingerprint === current.checkInputsFingerprint;

// Existing workflow definitions stage without a recipe. The proof still binds the inputs it reads.
export const isExpectedRevision = (
  expected: WorkspaceRevision,
  current: WorkspaceRevision | null,
) =>
  isSameRevision(
    expected.checkInputsFingerprint === undefined && current?.checkInputsFingerprint !== undefined
      ? { ...expected, checkInputsFingerprint: current.checkInputsFingerprint }
      : expected,
    current,
  );

const fingerprintCheckInputs = Effect.fn("RevisionVerification.fingerprintCheckInputs")(function* (
  root: string,
) {
  const names = yield* ignoredCheckInputs((args) =>
    onHost(async (signal) => {
      const listed = await gitRead(root, args, signal);
      if (listed.includes("\uFFFD")) throw new Error("Cannot fingerprint a non-UTF-8 check input.");
      return listed;
    }),
  );
  return yield* onHost(async (signal) => {
    const hash = NodeCrypto.createHash("sha256");
    for (const name of [...names, ...installCheckInputs]) {
      signal.throwIfAborted();
      hash.update(`\0${name}\0`);
      if (name.endsWith("/")) continue;
      const file = NodePath.join(root, name);
      const real = await NodeFSP.realpath(file).catch(missingFile);
      if (real === null) continue;
      const info = await NodeFSP.stat(real);
      hash.update(stableStringify([real, info.mode]));
      if (info.isDirectory()) continue;
      if (!info.isFile()) throw new Error("Expected a regular check input.");
      await using opened = await NodeFSP.open(
        real,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | NodeFS.constants.O_NOFOLLOW,
      );
      if (!(await opened.stat()).isFile()) throw new Error("Check input changed type.");
      const content = NodeCrypto.createHash("sha256");
      for await (const data of opened.createReadStream({ autoClose: false, signal }))
        content.update(data);
      hash.update(content.digest());
    }
    return hash.digest("hex");
  });
});

const snapshot = Effect.fn("RevisionVerification.snapshot")(function* (
  cwd: string,
  recipe?: typeof VerificationRecipe.Type,
) {
  const read: (
    path: string,
    depth: number,
  ) => Effect.Effect<WorkspaceRevision | null, RevisionVerificationError> = Effect.fn(
    "RevisionVerification.readCheckout",
  )(function* (path: string, depth: number) {
    if (depth > 8) return null;
    const location = yield* onHost(async (signal) => {
      const real = await NodeFSP.realpath(path);
      const stat = await NodeFSP.stat(real, { bigint: true });
      const top = (await gitRead(real, ["rev-parse", "--show-toplevel"], signal)).trimEnd();
      if ((await NodeFSP.realpath(top)) !== real) throw new Error("Expected a checkout root.");
      const flags = await gitRead(real, ["ls-files", "-v", "-z"], signal);
      if (flags.split("\0").some((entry) => entry !== "" && !entry.startsWith("H ")))
        throw new Error("The checkout has hidden or unmerged index entries.");
      const index = await gitRead(real, ["ls-files", "--stage", "-z"], signal);
      const submodules = index.split("\0").flatMap((entry) => {
        if (!entry.startsWith("160000 ")) return [];
        const tab = entry.indexOf("\t");
        if (tab < 0 || entry.includes("\uFFFD") || !entry.slice(0, tab).endsWith(" 0"))
          throw new Error("Unmerged submodule.");
        return [entry.slice(tab + 1)];
      });
      return { real, identity: hashText(`${real}\0${stat.dev}\0${stat.ino}`), submodules };
    });
    const revision = yield* legacyWorkspaceRevision(location.real, true);
    if (!isGitRevision(revision.headCommit) || revision.dirtyFingerprint === null) return null;
    const fingerprint = NodeCrypto.createHash("sha256").update(revision.dirtyFingerprint);
    for (const name of location.submodules) {
      const child = yield* read(NodePath.join(location.real, name), depth + 1);
      if (child === null) return null;
      fingerprint.update(stableStringify([name, child.head, child.identity, child.fingerprint]));
    }
    return {
      head: revision.headCommit,
      identity: location.identity,
      fingerprint: fingerprint.digest("hex"),
      ...(depth === 0 && recipe === "check-changed"
        ? { checkInputsFingerprint: yield* fingerprintCheckInputs(location.real) }
        : {}),
    } satisfies WorkspaceRevision;
  });
  return yield* read(cwd, 0).pipe(
    Effect.timeout("30 seconds"),
    Effect.orElseSucceed(() => null),
  );
});

type Argv = readonly [string, ...ReadonlyArray<string>];
const diffCheck = [
  "git",
  ...gitOptions,
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--check",
] as const;
const recipes = {
  "git-diff-check": diffCheck,
  typecheck: ["vp", "run", "--filter", "t3", "typecheck"],
  "targeted-tests": [
    "vp",
    "test",
    "run",
    "apps/server/src/workflows/Workflows.test.ts",
    "--maxWorkers",
    "1",
  ],
  "check-changed": ["vp", "run", "check:changed", "--concurrency", "1"],
} satisfies Record<typeof VerificationRecipe.Type, Argv>;
const legacyRecipes = {
  "git-diff-check": diffCheck,
  "workflow-tests": ["vp", "test", "run", "apps/server/src/workflows/Workflows.test.ts"],
  "server-typecheck": ["vp", "run", "--filter", "t3", "typecheck"],
} satisfies Record<string, Argv>;

const inside = (root: string, candidate: string) => {
  const relative = NodePath.relative(root, candidate);
  return (
    relative === "" ||
    (!NodePath.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`))
  );
};

interface CommandResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
}

const runRecipe = Effect.fn("RevisionVerification.runRecipe")(function* (
  cwd: string,
  argv: Argv,
  logPath: string,
  env: NodeJS.ProcessEnv,
) {
  const grouped = (yield* HostProcess.Platform) !== "win32";
  return yield* Effect.acquireUseRelease(
    onHost(() => NodeFSP.open(logPath, "wx", 0o600)),
    (log) =>
      Effect.callback<CommandResult, RevisionVerificationError>((resume) => {
        const [command, ...args] = argv;
        const child = NodeChildProcess.spawn(command, args, {
          cwd,
          detached: grouped,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const pid = child.pid;
        let exited = false;
        const killGroup = () => {
          if (pid === undefined || exited) return;
          try {
            if (grouped) process.kill(-pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
          }
        };

        // Keep draining the pipes once the cap is reached so child execution is unaffected.
        const chunks: Buffer[] = [];
        let remaining = 64 * 1024;
        const capture = (chunk: Buffer) => {
          if (remaining <= 0) return;
          const bounded = chunk.subarray(0, remaining);
          chunks.push(bounded);
          remaining -= bounded.length;
        };
        child.stdout.on("data", capture);
        child.stderr.on("data", capture);
        let timedOut = false;
        // @effect-diagnostics-next-line globalTimersInEffect:off -- An OS subprocess deadline uses wall time.
        const timer = NodeTimers.setTimeout(() => {
          timedOut = true;
          killGroup();
        }, 300_000);
        child.once("exit", () => {
          killGroup();
          exited = true;
        });
        const closed = new Promise<void>((resolve) => {
          child.once("error", () => {});
          child.once("close", (exitCode, signal) => {
            NodeTimers.clearTimeout(timer);
            void log
              .writeFile(Buffer.concat(chunks))
              .then(
                () => resume(Effect.succeed({ exitCode, signal, timedOut })),
                () => resume(Effect.fail(executionFailed())),
              )
              .finally(resolve);
          });
        });
        return Effect.promise(async () => {
          killGroup();
          await closed;
        });
      }),
    (log) => Effect.promise(() => log.close()),
  );
});

export const runLegacyRecipe = Effect.fn("RevisionVerification.runLegacyRecipe")(function* (
  cwd: string,
  tempRoot: string,
  recipe: keyof typeof legacyRecipes,
) {
  if (!Object.hasOwn(legacyRecipes, recipe))
    return yield* new RevisionVerificationError({ reason: "invalid_recipe" });
  const logPath = yield* onHost(async () => {
    const root = await NodeFSP.realpath(cwd);
    const temp = await NodeFSP.realpath(tempRoot);
    if (inside(root, temp)) throw new Error("Expected a log directory outside the checkout.");
    return NodePath.join(
      await NodeFSP.mkdtemp(NodePath.join(temp, "t3-personal-development-")),
      "verification.log",
    );
  });
  const result = yield* runRecipe(cwd, legacyRecipes[recipe], logPath, process.env);
  return {
    logPath,
    exitCode: result.exitCode,
    summary: result.timedOut
      ? "Verification timed out after five minutes."
      : result.signal !== null
        ? `Verification ended with ${result.signal}.`
        : result.exitCode === null
          ? "Verification could not start."
          : "",
  };
});

interface VerifyInput {
  readonly cwd: string;
  readonly recipe: typeof VerificationRecipe.Type;
  readonly expected: WorkspaceRevision;
  readonly baseRevision: string;
  readonly attempt: number;
  readonly runId: string;
  readonly environmentId: string;
  readonly projectId: string;
  readonly proposalId: string;
  readonly proposalRevision: number;
  readonly tree: string;
}

export class RevisionVerificationError extends Schema.TaggedError<RevisionVerificationError>()(
  "RevisionVerificationError",
  { reason: Schema.Literals(["invalid_recipe", "execution_failed"]) },
) {}

export class RevisionVerification extends Context.Service<
  RevisionVerification,
  {
    readonly snapshot: typeof snapshot;
    readonly verify: (
      input: VerifyInput,
    ) => Effect.Effect<VerificationRecord, RevisionVerificationError>;
  }
>()("t3/workflows/RevisionVerification") {}

const timestamp = Effect.map(DateTime.now, DateTime.formatIso);
const verify = Effect.fn("RevisionVerification.verify")(function* (input: VerifyInput) {
  if (!isRecipe(input.recipe))
    return yield* new RevisionVerificationError({ reason: "invalid_recipe" });
  if (!isGitRevision(input.baseRevision))
    return yield* new RevisionVerificationError({ reason: "invalid_recipe" });
  const argv =
    input.recipe === "check-changed"
      ? ([...recipes[input.recipe], input.baseRevision] as const)
      : input.recipe === "git-diff-check"
        ? ([...recipes[input.recipe], input.baseRevision, "--"] as const)
        : recipes[input.recipe];
  const startedAt = yield* timestamp;
  const before = yield* snapshot(input.cwd, input.recipe);
  const matches = isExpectedRevision(input.expected, before);
  const id = hashText(
    stableStringify([
      input.environmentId,
      input.runId,
      input.projectId,
      input.proposalId,
      input.proposalRevision,
      input.tree,
      input.recipe,
      input.attempt,
      before,
      startedAt,
    ]),
  );
  const result = matches
    ? yield* Effect.gen(function* () {
        const log = yield* onHost(async () => {
          const cwd = await NodeFSP.realpath(input.cwd);
          const root = await NodeFSP.realpath(NodeOS.tmpdir());
          if (inside(cwd, root)) throw new Error("Verification logs must be outside the checkout.");
          return NodePath.join(
            await NodeFSP.mkdtemp(NodePath.join(root, "t3-revision-verification-")),
            id + ".log",
          );
        });
        const env: NodeJS.ProcessEnv = {
          ...gitEnvironment(),
          T3CODE_HOME: NodePath.join(NodePath.dirname(log), "test-state"),
          GOMAXPROCS: "2",
          GOMEMLIMIT: "1800MiB",
        };
        delete env.T3_BOOT_SERVICE_UNIT;
        delete env[SERVICE_LAUNCHER_CONTEXT_ENV];
        return yield* runRecipe(input.cwd, argv, log, env);
      }).pipe(Effect.mapError(() => new RevisionVerificationError({ reason: "execution_failed" })))
    : null;
  const after = yield* snapshot(input.cwd, input.recipe);
  const endedAt = yield* timestamp;
  return {
    id,
    runId: input.runId,
    environmentId: input.environmentId,
    projectId: input.projectId,
    proposalId: input.proposalId,
    proposalRevision: input.proposalRevision,
    tree: input.tree,
    recipe: input.recipe,
    recipeVersion: 1,
    argvHash: hashText(stableStringify(argv)),
    attempt: input.attempt,
    baseRevision: input.baseRevision,
    before,
    after,
    startedAt,
    endedAt,
    exitCode: result?.exitCode ?? null,
    signal: result?.signal ?? null,
    outcome:
      !matches || !isSameRevision(before, after)
        ? "stale"
        : result?.exitCode === 0 && !result.timedOut
          ? "passed"
          : "failed",
  } satisfies VerificationRecord;
});

export const layer = Layer.succeed(RevisionVerification, { snapshot, verify });
