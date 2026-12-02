import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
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
