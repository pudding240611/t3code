import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";
import * as RevisionVerification from "./RevisionVerification.ts";

const git = (cwd: string, args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner
      .exitCode(ChildProcess.make("git", args, { cwd }))
      .pipe(Effect.tap((code) => Effect.sync(() => assert.equal(Number(code), 0)))),
  );

it.effect("binds a checked recipe to staged, unstaged, untracked and symlink changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const service = yield* RevisionVerification.RevisionVerification;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-revision-verification-test-" });
    yield* git(root, ["init", "-q"]);
    yield* git(root, ["config", "user.name", "Verification Test"]);
    yield* git(root, ["config", "user.email", "verification@example.test"]);
    const tracked = path.join(root, "tracked.txt");
    const untracked = path.join(root, "untracked.bin");
    yield* fs.writeFileString(tracked, "base\n");
    yield* git(root, ["add", "--", "tracked.txt"]);
    yield* git(root, ["commit", "-qm", "initial"]);
    const base = yield* service.snapshot(root);
    assert.isNotNull(base);
    assert.isNull(yield* service.snapshot(path.dirname(root)));
    yield* fs.writeFileString(tracked, "staged\n");
    yield* git(root, ["add", "--", "tracked.txt"]);
    const staged = yield* service.snapshot(root);
    assert.isFalse(RevisionVerification.isSameRevision(base, staged));
    yield* fs.writeFileString(tracked, "unstaged\n");
    const unstaged = yield* service.snapshot(root);
    assert.isFalse(RevisionVerification.isSameRevision(staged, unstaged));
    yield* fs.writeFile(untracked, new Uint8Array([0, 1, 255]));
    const withBinary = yield* service.snapshot(root);
    assert.isFalse(RevisionVerification.isSameRevision(unstaged, withBinary));
    yield* fs.writeFile(untracked, new Uint8Array([0, 2, 255]));
    const changedBinary = yield* service.snapshot(root);
    assert.isFalse(RevisionVerification.isSameRevision(withBinary, changedBinary));
    const link = path.join(root, "link");
    yield* fs.symlink("tracked.txt", link);
    const withLink = yield* service.snapshot(root);
    yield* fs.remove(link);
    yield* fs.symlink("untracked.bin", link);
    const expected = yield* service.snapshot(root);
    assert.isFalse(RevisionVerification.isSameRevision(withLink, expected));
    assert.isNotNull(expected);
    if (expected === null || base === null) return;

    const input = {
      cwd: root,
      recipe: "git-diff-check",
      expected,
      baseRevision: base.head,
      attempt: 1,
      runId: "revision-test",
      environmentId: "test",
      projectId: "fixture",
      proposalId: "proposal",
      proposalRevision: 2,
      tree: base.head,
    } as const;
    const passed = yield* service.verify(input);
    assert.equal(passed.outcome, "passed");
    assert.deepEqual(passed.before, passed.after);
    assert.notProperty(passed, "logPath");
    yield* fs.writeFileString(tracked, "whitespace error \n");
    const stale = yield* service.verify(input);
    assert.equal(stale.outcome, "stale");
    assert.isNull(stale.exitCode);
    const current = yield* service.snapshot(root);
    assert.isNotNull(current);
    if (current === null) return;
    const red = yield* service.verify({ ...input, expected: current });
    assert.equal(red.outcome, "failed");
    assert.isAbove(red.exitCode ?? 0, 0);
  }).pipe(Effect.provide([NodeServices.layer, RevisionVerification.layer])),
);

it.live("binds check-changed to the ignored inputs it reads around execution", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const service = yield* RevisionVerification.RevisionVerification;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ignored-verification-test-" });
    yield* git(root, ["init", "-q"]);
    yield* git(root, ["config", "user.name", "Verification Test"]);
    yield* git(root, ["config", "user.email", "verification@example.test"]);
    yield* fs.writeFileString(path.join(root, ".gitignore"), ".env*\n.generated/\ncache/\n");
    yield* git(root, ["add", ".gitignore"]);
    yield* git(root, ["commit", "-qm", "initial"]);
    const env = path.join(root, ".env.local");
    const cache = path.join(root, "cache");
    const generated = path.join(root, ".generated");
    yield* fs.makeDirectory(cache);
    yield* fs.makeDirectory(generated);
    yield* fs.writeFileString(env, "IGNORED=1\n");
    const declaration = path.join(generated, "schema.d.ts");
    yield* fs.writeFileString(declaration, "export type Version = 1;\n");
    const expected = yield* service.snapshot(root, "check-changed");
    const ordinary = yield* service.snapshot(root, "git-diff-check");
    assert.isNotNull(expected);
    assert.isNotNull(ordinary);
    if (expected === null || ordinary === null) return;
    yield* fs.writeFileString(path.join(cache, "data.txt"), "unrelated ignored file\n");
    assert.deepEqual(yield* service.snapshot(root, "check-changed"), expected);
    yield* fs.writeFileString(declaration, "export type Version = 2;\n");
    assert.deepEqual(yield* service.snapshot(root, "git-diff-check"), ordinary);
    const input = {
      cwd: root,
      recipe: "check-changed",
      expected,
      baseRevision: expected.head,
      attempt: 1,
      runId: "ignored-revision-test",
      environmentId: "test",
      projectId: "fixture",
      proposalId: "proposal",
      proposalRevision: 1,
      tree: expected.head,
    } as const;
    const staleBefore = yield* service.verify(input);
    assert.equal(staleBefore.outcome, "stale");
    assert.isNull(staleBefore.exitCode);
    assert.notDeepEqual(staleBefore.before, expected);

    if ((yield* HostProcess.Platform) === "win32") return;
    const bin = path.join(root, ".git");
    const vp = path.join(bin, "vp");
    yield* fs.writeFileString(vp, "#!/bin/sh\nprintf 'IGNORED=2\\n' > .env.local\n");
    yield* fs.chmod(vp, 0o700);
    const hostPath = yield* Config.String("PATH");
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubEnv("PATH", `${bin}:${hostPath}`)),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    assert.isNotNull(staleBefore.before);
    if (staleBefore.before === null) return;
    const staleAfter = yield* service.verify({ ...input, expected: ordinary });
    assert.equal(staleAfter.exitCode, 0);
    assert.equal(staleAfter.outcome, "stale");
    assert.deepEqual(staleAfter.before, staleBefore.before);
    assert.notDeepEqual(staleAfter.before, staleAfter.after);
  }).pipe(Effect.provide([NodeServices.layer, RevisionVerification.layer])),
);
