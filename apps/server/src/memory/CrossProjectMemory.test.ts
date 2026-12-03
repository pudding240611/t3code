import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, type MemorySearchResult, type MemorySaveInput } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as CrossProjectMemory from "./CrossProjectMemory.ts";

const projectId = ProjectId.make("memory-project");
const otherId = ProjectId.make("other-project");
const project = { scope: "project", projectId } as const;
const other = { scope: "project", projectId: otherId } as const;
const global = { scope: "global" } as const;
const environment = { scope: "environment" } as const;
const note = {
  ...project,
  kind: "convention",
  title: "Build notes",
  content: "Keep builds incremental.",
} as const;

const insertProject = Effect.fn("test.insertMemoryProject")(function* (id: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${id}, 'Demo', '/repo', '[]', '', '')
  `;
});

const withMemory = <A, E, R>(program: Effect.Effect<A, E, R>, from121 = false) => {
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      if (from121) {
        yield* runMigrations({ toMigrationInclusive: 121 });
        yield* insertProject(projectId);
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 124 }), [
          [122, "CrossProjectMemory"],
          [123, "CrossProjectMemoryContainment"],
          [124, "AutonomousIteration"],
        ]);
      } else {
        yield* runMigrations();
        yield* insertProject(projectId);
      }
      yield* insertProject(otherId);
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  return program.pipe(
    Effect.provide(
      CrossProjectMemory.layer.pipe(Layer.provideMerge(database), Layer.provide(NodeCrypto.layer)),
    ),
  );
};

describe("CrossProjectMemory", () => {
  it.effect.each([false, true])("saves and searches after migration (upgrade=%s)", (upgrade) =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const { memory } = yield* bank.save(
          {
            ...note,
            title: " ＣＩ 流程 ",
            content: "逐步运行\r\n检查状态",
            topics: ["Ｆｏｏ", "foo", "部署"],
          },
          "cli",
        );
        assert.deepInclude(memory, {
          title: "CI 流程",
          content: "逐步运行\n检查状态",
          topics: ["foo", "部署"],
          status: "active",
          revision: 1,
        });
        assert.deepEqual(memory.source, { kind: "cli", projectId });
        assert.deepEqual(yield* bank.get({ id: memory.id }), memory);
        const hits = yield* bank.search({ ...project, query: "流", topic: "ＦＯＯ" });
        assert.deepEqual(
          hits.memories.map(({ id }) => id),
          [memory.id],
        );
        assert.isEmpty((yield* bank.search({ ...other, query: "流" })).memories);
        assert.isEmpty((yield* bank.search({ ...project, query: "c" })).memories);
      }),
      upgrade,
    ),
  );

  it.effect("ranks title and body matches and binds both cursor types to their query", () =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const save = (fields: Partial<Pick<MemorySaveInput, "title" | "content" | "pinned">>) =>
          bank.save({ ...note, ...fields }, "user");
        const { memory: pinnedBody } = yield* save({
          title: "Rollout",
          content: "检查 builds before deploy",
          pinned: true,
        });
        const { memory: both } = yield* save({
          title: "检查 Builds",
          content: "Run builds every day.",
        });
        const { memory: title } = yield* save({
          title: "检查 BUILDＳ",
          content: "Compare the artifacts.",
        });
        yield* bank.save({ ...note, ...other, title: "检查 builds", pinned: true }, "user");
        const filter = { ...project, query: "检查 builds", limit: 2 };
        const page = yield* bank.search(filter);
        assert.deepEqual(
          page.memories.map(({ id }) => id),
          [both.id, title.id],
        );
        assert.isFalse(page.approximate);
        const cursor = page.nextCursor;
        assert.isNotNull(cursor);
        if (cursor === null) return;
        const next = yield* bank.search({ ...filter, cursor });
        assert.deepEqual(
          next.memories.map(({ id }) => id),
          [pinnedBody.id],
        );
        assert.isNull(next.nextCursor);
        for (const invalid of [
          { ...filter, cursor: cursor.slice(1) },
          { ...filter, cursor, query: "artifacts" },
          { ...filter, cursor, topic: "ci" },
          { ...filter, ...other, cursor },
        ])
          assert.equal((yield* bank.search(invalid).pipe(Effect.flip)).reason, "invalid_input");
        yield* bank.update({ id: title.id, expectedRevision: 1, patch: { pinned: true } });
        assert.equal(
          (yield* bank.search({ ...filter, cursor }).pipe(Effect.flip)).reason,
          "invalid_input",
        );

        const list = yield* bank.list({ ...project, limit: 1 });
        assert.isNotNull(list.nextCursor);
        if (list.nextCursor === null) return;
        const after = yield* bank.list({ ...project, cursor: list.nextCursor });
        assert.isFalse(after.memories.some((row) => row.id === list.memories[0]?.id));
        assert.equal(
          (yield* bank
            .list({ ...project, status: "archived", cursor: list.nextCursor })
            .pipe(Effect.flip)).reason,
          "invalid_input",
        );
        for (const literal of ["%' OR 1=1 --", '"*%_[]', "%"]) {
          assert.isEmpty((yield* bank.search({ ...project, query: literal })).memories);
        }
      }),
    ),
  );

  it.effect("bounds the candidate window and uses the covering term lookup", () =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const sql = yield* SqlClient.SqlClient;
        yield* Effect.forEach(
          Array.from({ length: 257 }, (_, i) => i),
          (i) =>
            bank.save(
              { ...note, title: "Common build", content: `Observation number ${i}` },
              "user",
            ),
          { discard: true },
        );
        yield* bank.save(
          { ...note, ...other, title: "Common build", content: "Another project." },
          "user",
        );
        const seen = new Set();
        let cursor: string | null = null;
        for (let page = 0; page < 6; page += 1) {
          const result: MemorySearchResult = yield* bank.search({
            ...project,
            query: "common",
            limit: 50,
            ...(cursor === null ? {} : { cursor }),
          });
          assert.isTrue(result.approximate);
          for (const row of result.memories) seen.add(row.id);
          cursor = result.nextCursor;
          if (cursor === null) break;
        }
        assert.isNull(cursor);
        assert.equal(seen.size, 256);
        const plan = yield* sql<{ detail: string }>`
        EXPLAIN QUERY PLAN SELECT memory_id FROM cross_project_memory_terms
        WHERE scope_key = ${`P:${projectId}`} AND status = 'active' AND term IN ('common', 'build')
      `;
        assert.isTrue(
          plan.some(({ detail }) =>
            detail.includes("COVERING INDEX cross_project_memory_term_lookup"),
          ),
        );
      }),
    ),
  );

  it.effect("validates scalar and UTF-8 limits after normalization", () =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const title = "界".repeat(120);
        const content = "界".repeat(1_200);
        const topics = ["界".repeat(32)];
        const { memory } = yield* bank.save({ ...note, title, content, topics }, "user");
        assert.deepInclude(memory, { title, content, topics });
        const supplementary = "😀".repeat(90);
        assert.equal(
          (yield* bank.save({ ...note, title: supplementary, content: "UTF-8 test" }, "user"))
            .memory.title,
          supplementary,
        );
        const invalid = [
          { title: "a".repeat(121) },
          { title: "😀".repeat(91) },
          { content: "a".repeat(1_201) },
          { content: "😀".repeat(901) },
          { title: "\u0007safe" },
          { title: "\ud800" },
          { content: "a\u0085b" },
          { topics: ["a".repeat(33)] },
          { topics: ["😀".repeat(25)] },
          { topics: Array.from({ length: 9 }, (_, i) => `topic${i}`) },
        ];
        for (const patch of invalid) {
          assert.equal(
            (yield* bank.save({ ...note, ...patch }, "user").pipe(Effect.flip)).reason,
            "invalid_input",
          );
        }
        assert.equal(
          (yield* bank.search({ ...project, query: "😀".repeat(121) }).pipe(Effect.flip)).reason,
          "invalid_input",
        );
      }),
    ),
  );

  it.effect("rejects credentials before saving or editing and permits precise placeholders", () =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const sql = yield* SqlClient.SqlClient;
        const marker = "waveeightfixtureqz";
        const rejected = [
          `-----BEGIN OPENSSH PRIVATE KEY-----\n${marker}\n-----END OPENSSH PRIVATE KEY-----`,
          `Authorization: Basic ${marker}`,
          `Authorization: Bearer ${marker}`,
          `eyJfixturepayload.eyJsecondsegment.${marker}`,
          `ghp_${marker}1234567890`,
          `sk-proj-${marker}1234567890`,
          `AIza${marker}12345678901234567`,
          "AKIA1234567890ABCDEF",
          `https://user:${marker}@example.test/`,
          `postgresql://user:${marker}@db.example.test:5432/demo`,
          `https://example.test/a?X-Amz-Signature=${marker}`,
          `password = '${marker}'`,
          `API_KEY=\`${marker}\``,
          `{\n  "password":\n    "${marker}"\n}`,
          `{\n  "apiKey"\n    :\n    "${marker}"\n}`,
          `A\u200bPI_KEY%3D${marker}`,
          `%41uthorization%3A%20Bearer%20${marker}`,
        ];
        const safe =
          '部署检查\nThe project has a token: budget.\n{"password":\n "redacted"}\nAPI_KEY=<api-key>\nAuthorization: Bearer <token>\nclient_secret=process.env.CLIENT_SECRET\npassword=${DB_PASSWORD}\nSee https://example.test/guides/auth?tab=manual and https://example.test/?sig=%3Ctoken%3E';
        const { memory } = yield* bank.save({ ...note, content: safe, topics: ["部署"] }, "user");
        for (const content of rejected) {
          const saveError = yield* bank.save({ ...note, content }, "user").pipe(Effect.flip);
          assert.equal(saveError.reason, "sensitive_content");
          assert.notInclude(saveError.message, marker);
          const updateError = yield* bank
            .update({ id: memory.id, expectedRevision: 1, patch: { content } })
            .pipe(Effect.flip);
          assert.equal(updateError.reason, "sensitive_content");
          assert.notInclude(updateError.message, marker);
        }
        assert.equal(
          (yield* bank.save({ ...note, title: `password=${marker}` }, "user").pipe(Effect.flip))
            .reason,
          "sensitive_content",
        );
        assert.equal(
          (yield* bank.save({ ...note, topics: [`token=${marker}`] }, "user").pipe(Effect.flip))
            .reason,
          "sensitive_content",
        );
        assert.deepEqual(yield* bank.get({ id: memory.id }), memory);
        assert.notInclude(JSON.stringify(yield* sql`SELECT * FROM cross_project_memories`), marker);
        assert.notInclude(
          JSON.stringify(yield* sql`SELECT * FROM cross_project_memory_terms`),
          marker,
        );
        assert.notInclude(
          JSON.stringify(yield* sql`SELECT * FROM cross_project_memory_topics`),
          marker,
        );
        assert.equal((yield* sql`SELECT * FROM cross_project_memories`).length, 1);
        assert.equal(
          (yield* bank.search({ ...project, query: "部署" })).memories[0]?.id,
          memory.id,
        );
      }),
    ),
  );

  it.effect(
    "serializes concurrent duplicates and revision conflicts and rolls back failed indexing",
    () =>
      withMemory(
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const sql = yield* SqlClient.SqlClient;
          const first = yield* Effect.all(
            [
              bank.save(note, "user"),
              bank.save(
                {
                  ...note,
                  content: "Keep builds\n incremental.",
                  title: "Duplicate",
                  pinned: true,
                },
                "cli",
              ),
            ],
            { concurrency: "unbounded" },
          );
          assert.deepEqual(first.map(({ outcome }) => outcome).sort(), ["created", "duplicate"]);
          assert.deepEqual(first[0].memory, first[1].memory);
          const { id } = first[0].memory;
          const edits = yield* Effect.all(
            [
              bank
                .update({ id, expectedRevision: 1, patch: { content: "Incremental indexing" } })
                .pipe(Effect.result),
              bank.update({ id, expectedRevision: 1, patch: { pinned: true } }).pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(edits.filter(Result.isSuccess).length, 1);
          assert.equal(edits.find(Result.isFailure)?.failure.reason, "revision_conflict");
          assert.deepEqual(
            yield* sql`SELECT owner_edited FROM cross_project_memories WHERE memory_id = ${id}`,
            [{ owner_edited: 1 }],
          );
          const before = yield* bank.get({ id });
          const indexBefore = yield* sql`SELECT * FROM cross_project_memory_terms ORDER BY term`;
          yield* sql`
        CREATE TRIGGER fail_term BEFORE INSERT ON cross_project_memory_terms
        WHEN NEW.term = 'rollbacktest' BEGIN SELECT RAISE(ABORT, 'fixture'); END
      `;
          assert.equal(
            (yield* bank
              .update({ id, expectedRevision: before.revision, patch: { content: "rollbacktest" } })
              .pipe(Effect.flip)).reason,
            "unavailable",
          );
          assert.deepEqual(yield* bank.get({ id }), before);
          assert.deepEqual(
            yield* sql`SELECT * FROM cross_project_memory_terms ORDER BY term`,
            indexBefore,
          );
        }),
      ),
  );

  it.effect("supersedes within a lineage and checks archive and restore collisions", () =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const { memory: first } = yield* bank.save(note, "user");
        const key = { id: first.id, expectedRevision: 1 };
        assert.equal(
          (yield* bank.save({ ...note, ...other, supersedes: key }, "user").pipe(Effect.flip))
            .reason,
          "not_found",
        );
        yield* bank.save({ ...note, content: "A different active note." }, "user");
        assert.equal(
          (yield* bank
            .save({ ...note, content: "A different active note.", supersedes: key }, "user")
            .pipe(Effect.flip)).reason,
          "replacement_active",
        );
        assert.equal((yield* bank.get({ id: first.id })).status, "active");
        const { memory: second } = yield* bank.save(
          { ...note, content: "A replacement note.", supersedes: key },
          "user",
        );
        assert.deepInclude(second, {
          lineageId: first.lineageId,
          supersedesId: first.id,
          revision: 1,
        });
        assert.deepInclude(yield* bank.get({ id: first.id }), { status: "archived", revision: 2 });
        assert.isEmpty((yield* bank.search({ ...project, query: "incremental" })).memories);
        assert.equal(
          (yield* bank.search({ ...project, status: "archived", query: "incremental" })).memories[0]
            ?.id,
          first.id,
        );
        assert.equal((yield* bank.restore(key).pipe(Effect.flip)).reason, "revision_conflict");
        assert.equal(
          (yield* bank.restore({ ...key, expectedRevision: 2 }).pipe(Effect.flip)).reason,
          "replacement_active",
        );
        yield* bank.archive({ id: second.id, expectedRevision: 1 });
        const { memory: duplicate } = yield* bank.save(note, "user");
        assert.equal(
          (yield* bank.restore({ ...key, expectedRevision: 2 }).pipe(Effect.flip)).reason,
          "replacement_active",
        );
        yield* bank.archive({ id: duplicate.id, expectedRevision: 1 });
        assert.deepInclude(yield* bank.restore({ ...key, expectedRevision: 2 }), {
          status: "active",
          revision: 3,
        });
        assert.equal(
          (yield* bank.search({ ...project, query: "incremental" })).memories[0]?.id,
          first.id,
        );
      }),
    ),
  );

  it.effect(
    "hides soft-deleted projects and cascades hard deletion through stored records and policy",
    () =>
      withMemory(
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const sql = yield* SqlClient.SqlClient;
          const { memory } = yield* bank.save({ ...note, topics: ["build"] }, "user");
          yield* bank.save(
            {
              ...note,
              supersedes: { id: memory.id, expectedRevision: 1 },
              content: "Use short builds.",
              topics: ["build"],
            },
            "user",
          );
          yield* bank.setPolicy({
            ...project,
            expectedRevision: 0,
            patch: { recallMode: "project-only" as const },
          });
          yield* sql`UPDATE projection_projects SET deleted_at = 'now' WHERE project_id = ${projectId}`;
          const missing = yield* Effect.all([
            Effect.flip(bank.get({ id: memory.id })),
            Effect.flip(bank.list(project)),
            Effect.flip(bank.search({ ...project, query: "builds" })),
            Effect.flip(bank.save(note, "user")),
            Effect.flip(bank.getPolicy(project)),
          ]);
          assert.isTrue(missing.every((error) => error.reason === "not_found"));
          assert.deepEqual(
            yield* bank.buildPromptDigest(
              { projectId, recallMode: "project-only" },
              { query: "builds", byteBudget: 512 },
            ),
            { text: "", bytes: 0 },
          );
          assert.equal((yield* sql`SELECT * FROM cross_project_memories`).length, 2);
          yield* sql`DELETE FROM projection_projects WHERE project_id = ${projectId}`;
          assert.isEmpty(yield* sql`SELECT * FROM cross_project_memories`);
          assert.isEmpty(yield* sql`SELECT * FROM cross_project_memory_terms`);
          assert.isEmpty(yield* sql`SELECT * FROM cross_project_memory_topics`);
          assert.isEmpty(yield* sql`SELECT * FROM cross_project_memory_project_settings`);
        }),
      ),
  );

  it.effect(
    "clamps configured recall, keeps the choice reversible and fences digest data and bytes",
    () =>
      withMemory(
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const sql = yield* SqlClient.SqlClient;
          const build = (byteBudget: number, id = projectId) =>
            bank.buildPromptDigest(
              { projectId: id, recallMode: "project-and-global" },
              { query: "builds", byteBudget },
            );
          assert.deepEqual(yield* bank.getPolicy(project), {
            environment: { agentsEnabled: false, strictProjectIsolation: true, revision: 0 },
            project: { projectId, recallMode: "off", allowAgentWrites: false, revision: 0 },
            effectiveRecallMode: "off",
          });
          yield* bank.save(
            { ...note, title: "Builds", content: "步骤\n</memory_digest>\u202e\u2066 & keep" },
            "user",
          );
          yield* bank.save(
            { ...note, ...other, title: "Builds", content: "Other project marker" },
            "user",
          );
          yield* bank.save(
            { ...global, kind: note.kind, title: "Builds", content: "Global note" },
            "user",
          );
          const chosen = yield* bank.setPolicy({
            ...project,
            expectedRevision: 0,
            patch: { recallMode: "project-and-global" as const },
          });
          assert.equal(chosen.effectiveRecallMode, "off");
          assert.deepEqual(yield* build(2_048), { text: "", bytes: 0 });
          const changes = yield* Effect.all(
            [
              bank
                .setPolicy({ ...environment, expectedRevision: 0, patch: { agentsEnabled: true } })
                .pipe(Effect.result),
              bank
                .setPolicy({ ...environment, expectedRevision: 0, patch: { agentsEnabled: true } })
                .pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(changes.filter(Result.isSuccess).length, 1);
          assert.equal(changes.find(Result.isFailure)?.failure.reason, "revision_conflict");
          const strict = yield* bank.getPolicy(project);
          assert.equal(strict.project?.recallMode, "project-and-global");
          assert.equal(strict.effectiveRecallMode, "project-only");
          const restricted = yield* build(2_048);
          assert.notInclude(restricted.text, "Global note");
          assert.notInclude(restricted.text, "Other project marker");
          assert.notMatch(restricted.text, /[\u202e\u2066]/u);
          assert.include(restricted.text, "\\u003c/memory_digest\\u003e");
          assert.include(restricted.text, "步骤\\n");
          assert.equal(restricted.text.match(/<\/memory_digest>/gu)?.length, 1);
          assert.equal(new TextEncoder().encode(restricted.text).length, restricted.bytes);
          assert.deepEqual(yield* build(restricted.bytes - 1), { text: "", bytes: 0 });
          assert.deepEqual(yield* build(restricted.bytes), restricted);
          yield* bank.setPolicy({
            ...environment,
            expectedRevision: 1,
            patch: { strictProjectIsolation: false },
          });
          assert.equal((yield* bank.getPolicy(project)).effectiveRecallMode, "project-and-global");
          assert.include((yield* build(2_048)).text, "Global note");
          const projectOnly = yield* bank.buildPromptDigest(
            { projectId, recallMode: "project-only" },
            { query: "builds", byteBudget: 2_048 },
          );
          assert.equal(projectOnly.text, restricted.text);
          assert.deepEqual(yield* build(2_048, otherId), { text: "", bytes: 0 });

          yield* sql`UPDATE projection_projects SET archived_at = 'now' WHERE project_id = ${projectId}`;
          assert.deepEqual(yield* build(2_048), { text: "", bytes: 0 });
          assert.isNotEmpty((yield* bank.list(project)).memories);
          yield* sql`UPDATE projection_projects SET archived_at = NULL WHERE project_id = ${projectId}`;
          assert.include((yield* build(2_048)).text, "Global note");
        }),
      ),
  );
});
