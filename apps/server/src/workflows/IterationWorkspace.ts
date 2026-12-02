// @effect-diagnostics nodeBuiltinImport:off -- Ownership checks use no-follow stats and exclusive file creation.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { stableStringify } from "@t3tools/shared/relaySigning";
import type { ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as RemoteWorkspace from "../workspace/RemoteWorkspace.ts";
import { isSameRevision, RevisionVerification } from "./RevisionVerification.ts";
import { Fingerprint, GitRevision, WorkspaceRevision } from "./verificationRecord.ts";

export const IterationCheckout = Schema.Struct({
  path: Schema.String.check(Schema.isMaxLength(4096)),
  branch: Schema.String.check(Schema.isMaxLength(120)),
});
const Reservation = Schema.Struct({
  root: Schema.String,
  common: Schema.String,
  base: GitRevision,
  identity: Schema.optionalKey(Fingerprint),
});
const readReservation = Schema.decodeUnknownSync(Schema.fromJsonString(Reservation));
const isFingerprint = Schema.is(Fingerprint);
const isGitRevision = Schema.is(GitRevision);

export const IterationCandidate = Schema.Struct({
  revision: WorkspaceRevision,
  tree: GitRevision,
});
type Candidate = typeof IterationCandidate.Type;
interface Key {
  readonly projectId: ProjectId;
  readonly runId: string;
  readonly baseRevision: string;
}
interface KeepInput extends Key {
  readonly candidate: Candidate;
  readonly verificationId: string;
}

export class IterationWorkspaceError extends Schema.TaggedError<IterationWorkspaceError>()(
  "IterationWorkspaceError",
  {
    reason: Schema.Literals([
      "project_unavailable",
      "ownership_uncertain",
      "revision_changed",
      "git_failed",
    ]),
  },
) {}

export class IterationWorkspace extends Context.Service<
  IterationWorkspace,
  {
    readonly base: (projectId: ProjectId) => Effect.Effect<string, IterationWorkspaceError>;
    readonly prepare: (
      input: Key,
    ) => Effect.Effect<typeof IterationCheckout.Type, IterationWorkspaceError>;
    readonly stage: (input: Key) => Effect.Effect<Candidate, IterationWorkspaceError>;
    readonly inspect: (input: Key) => Effect.Effect<Candidate, IterationWorkspaceError>;
    readonly finalize: (input: KeepInput) => Effect.Effect<Candidate, IterationWorkspaceError>;
    readonly target: (
      input: Key,
    ) => Effect.Effect<typeof IterationCheckout.Type, IterationWorkspaceError>;
    readonly rollback: (input: Key | KeepInput) => Effect.Effect<void, IterationWorkspaceError>;
  }
>()("t3/workflows/IterationWorkspace") {}

const fail = (reason: IterationWorkspaceError["reason"]) => new IterationWorkspaceError({ reason });
const ownership = fail("ownership_uncertain");
const stale = fail("revision_changed");
const onDisk = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({ try: read, catch: () => ownership });
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const statIfPresent = async (path: string) => {
  try {
    return await NodeFSP.lstat(path);
  } catch (error) {
    if (!missing(error)) throw error;
    return null;
  }
};
const localCommitMessage = (id: string) =>
  `fix: implement accepted optimization proposal\n\nVerification record: ${id}`;

export const layer = Layer.effect(
  IterationWorkspace,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const remote = yield* RemoteWorkspace.RemoteWorkspace;
    const vcs = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const verification = yield* RevisionVerification;
    const config = yield* ServerConfig.ServerConfig;

    const git = (cwd: string, args: readonly string[], allowNonZeroExit = false) =>
      vcs
        .run({
          operation: "IterationWorkspace.git",
          command: "git",
          args: [
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.filemode=true",
            ...args,
          ],
          cwd,
          allowNonZeroExit,
          outputMode: "error",
        })
        .pipe(Effect.mapError(() => fail("git_failed")));

    const projectRoot = Effect.fn("IterationWorkspace.projectRoot")(function* (
      projectId: ProjectId,
    ) {
      const project = Option.getOrUndefined(
        yield* projects.get(projectId).pipe(Effect.mapError(() => fail("project_unavailable"))),
      );
      if (
        project === undefined ||
        project.archivedAt !== null ||
        project.trackedFolders.length > 0 ||
        (yield* HostProcess.Platform) === "win32" ||
        (yield* remote.bindingStateForProject(projectId)).status !== "unbound"
      ) {
        return yield* fail("project_unavailable");
      }
      const root = yield* onDisk(() => NodeFSP.realpath(project.workspaceRoot));
      const top = (yield* git(root, ["rev-parse", "--show-toplevel"])).stdout.trimEnd();
      if (top !== root) return yield* fail("project_unavailable");
      return root;
    });

    const commonDir = (path: string) =>
      git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).pipe(
        Effect.flatMap(({ stdout }) => onDisk(() => NodeFSP.realpath(stdout.trimEnd()))),
      );

    const base = Effect.fn("IterationWorkspace.base")(function* (projectId: ProjectId) {
      const root = yield* projectRoot(projectId);
      const revision = (yield* git(root, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
      if (!isGitRevision(revision)) return yield* stale;
      const tree = yield* git(root, [
        "ls-tree",
        "--full-tree",
        "-r",
        "--format=%(objectmode)",
        revision,
      ]);
      if (tree.stdout.split("\n").includes("160000")) return yield* fail("project_unavailable");
      return revision;
    });

    const location = Effect.fn("IterationWorkspace.location")(function* (input: Key) {
      if (!isGitRevision(input.baseRevision)) return yield* ownership;
      const slug = NodeCrypto.createHash("sha256").update(input.runId).digest("hex").slice(0, 32);
      const root = yield* projectRoot(input.projectId);
      const common = yield* commonDir(root);
      const managed = yield* onDisk(() => NodeFSP.realpath(config.worktreesDir));
      const relative = NodePath.relative(root, managed);
      if (
        relative === "" ||
        (!NodePath.isAbsolute(relative) &&
          relative !== ".." &&
          !relative.startsWith(`..${NodePath.sep}`))
      )
        return yield* ownership;
      const folder = NodePath.join(managed, `iteration-${slug}`);
      return {
        root,
        common,
        folder,
        path: NodePath.join(folder, "checkout"),
        marker: NodePath.join(folder, "owner.json"),
        branch: `t3/iteration/${slug}`,
        base: input.baseRevision,
      };
    });
    type Location = Effect.Success<ReturnType<typeof location>>;

    const reservation = Effect.fn("IterationWorkspace.reservation")(function* (place: Location) {
      return yield* onDisk(async () => {
        const dir = await statIfPresent(place.folder);
        if (dir === null) return null;
        if (!dir.isDirectory()) throw new Error("Invalid worktree reservation.");
        const marker = await statIfPresent(place.marker);
        if (marker === null || !marker.isFile() || marker.size > 16_384)
          throw new Error("Invalid worktree owner.");
        const saved = readReservation(await NodeFSP.readFile(place.marker, "utf8"));
        if (saved.root !== place.root || saved.common !== place.common || saved.base !== place.base)
          throw new Error("Worktree owner changed.");
        return saved;
      });
    });

    const ref = (place: Location) => `refs/heads/${place.branch}`;
    const refHead = (place: Location) =>
      git(place.root, ["rev-parse", "--verify", "--quiet", ref(place)], true).pipe(
        Effect.flatMap(({ exitCode, stdout }) => {
          if (exitCode === 1) return Effect.succeed(null);
          const head = stdout.trim();
          return exitCode === 0 && isGitRevision(head)
            ? Effect.succeed(head)
            : Effect.fail(ownership);
        }),
      );

    const ownedRevision = Effect.fn("IterationWorkspace.ownedRevision")(function* (
      place: Location,
      saved: typeof Reservation.Type,
    ) {
      const real = yield* onDisk(() => NodeFSP.realpath(place.path));
      const revision = yield* verification.snapshot(place.path);
      const branch = (yield* git(place.path, ["symbolic-ref", "--quiet", "HEAD"])).stdout.trim();
      if (
        real !== place.path ||
        revision === null ||
        (saved.identity !== undefined && revision.identity !== saved.identity) ||
        (yield* commonDir(place.path)) !== place.common ||
        branch !== ref(place) ||
        (yield* refHead(place)) !== revision.head
      )
        return yield* ownership;
      return revision;
    });

    const prepare = Effect.fn("IterationWorkspace.prepare")(function* (input: Key) {
      const place = yield* location(input);
      let saved = yield* reservation(place);
      if (saved === null) {
        if ((yield* refHead(place)) !== null) return yield* ownership;
        saved = { root: place.root, common: place.common, base: place.base };
        const marker = stableStringify(saved);
        yield* onDisk(async () => {
          await NodeFSP.mkdir(place.folder, { mode: 0o700 });
          await NodeFSP.writeFile(place.marker, marker, { flag: "wx", mode: 0o600 });
        });
      }
      const exists = yield* onDisk(() => statIfPresent(place.path));
      if (exists === null) {
        if (saved.identity !== undefined || (yield* refHead(place)) !== null)
          return yield* ownership;
        yield* driver
          .createWorktree(
            {
              cwd: place.root,
              refName: place.base,
              newRefName: place.branch,
              path: place.path,
            },
            { submodules: "none" },
          )
          .pipe(Effect.mapError(() => ownership));
      }
      const revision = yield* ownedRevision(place, saved);
      if (revision.head !== place.base) return yield* stale;
      if (saved.identity === undefined) {
        const marker = stableStringify({ ...saved, identity: revision.identity });
        yield* onDisk(async () => {
          const temporary = place.marker + ".next";
          await NodeFSP.writeFile(temporary, marker, { mode: 0o600, flag: "wx" });
          await NodeFSP.rename(temporary, place.marker);
        });
      }
      return { path: place.path, branch: place.branch };
    });

    const checkout = Effect.fn("IterationWorkspace.checkout")(function* (input: Key) {
      const place = yield* location(input);
      const saved = yield* reservation(place);
      if (saved?.identity === undefined) return yield* ownership;
      return { place, saved, revision: yield* ownedRevision(place, saved) };
    });

    const treeOf = (place: Location) =>
      git(place.path, ["write-tree"]).pipe(
        Effect.flatMap(({ stdout }) => {
          const tree = stdout.trim();
          return isGitRevision(tree) ? Effect.succeed(tree) : Effect.fail(stale);
        }),
      );
    const inspect = Effect.fn("IterationWorkspace.inspect")(function* (input: Key) {
      const { place, revision } = yield* checkout(input);
      return { revision, tree: yield* treeOf(place) };
    });

    const stage = Effect.fn("IterationWorkspace.stage")(function* (input: Key) {
      const { place, revision } = yield* checkout(input);
      if (revision.head !== place.base) return yield* stale;
      yield* git(place.path, ["add", "--all", "--", "."]);
      const unstaged = yield* git(
        place.path,
        ["diff", "--quiet", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--"],
        true,
      );
      const untracked = yield* git(place.path, [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
      ]);
      if (unstaged.exitCode !== 0 || untracked.stdout !== "") return yield* stale;
      const candidate = yield* inspect(input);
      const baseTree = (yield* git(place.path, [
        "rev-parse",
        `${place.base}^{tree}`,
      ])).stdout.trim();
      const metadata = (yield* git(place.path, ["ls-files", "--stage", "-z"])).stdout;
      if (
        candidate.tree === baseTree ||
        metadata.split("\0").some((row) => row.startsWith("160000 "))
      )
        return yield* stale;
      return candidate;
    });

    const target = (input: Key) =>
      Effect.map(checkout(input), ({ place }) => ({ path: place.path, branch: place.branch }));

    const matchesCommit = (place: Location, head: string, input: KeepInput) =>
      git(place.root, ["show", "-s", "--format=%P%n%T%n%B", head]).pipe(
        Effect.map(
          ({ stdout }) =>
            stdout.trimEnd() ===
            `${place.base}\n${input.candidate.tree}\n${localCommitMessage(input.verificationId)}`,
        ),
      );

    const finalize = Effect.fn("IterationWorkspace.finalize")(function* (input: KeepInput) {
      if (!isFingerprint(input.verificationId)) return yield* stale;
      const { place, revision } = yield* checkout(input);
      const message = localCommitMessage(input.verificationId);
      if (revision.head === place.base) {
        if (
          !isSameRevision(input.candidate.revision, revision) ||
          (yield* treeOf(place)) !== input.candidate.tree
        )
          return yield* stale;
        yield* git(place.path, ["commit", "--cleanup=verbatim", "-m", message]);
      }
      const final = yield* inspect(input);
      const status = (yield* git(place.path, ["status", "--porcelain=v1", "--untracked-files=all"]))
        .stdout;
      if (
        !(yield* matchesCommit(place, final.revision.head, input)) ||
        final.tree !== input.candidate.tree ||
        status !== ""
      )
        return yield* stale;
      return final;
    });

    const rollback = Effect.fn("IterationWorkspace.rollback")(function* (input: Key | KeepInput) {
      const place = yield* location(input);
      const saved = yield* reservation(place);
      const head = yield* refHead(place);
      if (saved === null) {
        if (head !== null) return yield* ownership;
        return;
      }
      if (
        head !== null &&
        head !== place.base &&
        (!("candidate" in input) || !(yield* matchesCommit(place, head, input)))
      )
        return yield* ownership;
      if ((yield* onDisk(() => statIfPresent(place.path))) !== null) {
        if (saved.identity === undefined) return yield* ownership;
        yield* ownedRevision(place, saved);
        yield* driver
          .removeWorktree({ cwd: place.root, path: place.path, force: true })
          .pipe(Effect.mapError(() => ownership));
      }
      if (head !== null) {
        const listed = yield* git(place.root, ["worktree", "list", "--porcelain", "-z"]);
        if (listed.stdout.split("\0").includes(`branch ${ref(place)}`)) return yield* ownership;
        yield* git(place.root, ["update-ref", "-d", ref(place), head]);
      }
    });

    return IterationWorkspace.of({ base, prepare, stage, inspect, finalize, rollback, target });
  }),
);
