import { MemoryId, MemoryRecallMode, type ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as CrossProjectMemory from "../memory/CrossProjectMemory.ts";
import { ClaimKey, type ClaimOwner } from "../proposals/iterationClaim.ts";
import * as OptimizationProposals from "../proposals/OptimizationProposals.ts";

export const LessonRefs = Schema.Struct({
  memoryIds: Schema.Array(MemoryId).check(Schema.isMaxLength(5)),
  count: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  effectiveRecallMode: MemoryRecallMode,
});

const rules = {
  "verification-failed": "Require passing revision-bound checks before keeping a candidate.",
  "revision-drift": "Recheck the candidate revision after verification and independent audit.",
  "audit-rejected": "Resolve independent audit blockers before committing a candidate.",
} as const;

export const RecordLesson = Schema.Struct({
  ...ClaimKey.fields,
  category: Schema.Literals([
    "verification-failed",
    "revision-drift",
    "audit-rejected",
    "operational",
  ]),
});
export const LessonObservation = Schema.NullOr(
  Schema.Struct({
    distinctDays: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    promotedProposalId: Schema.NullOr(Schema.String),
  }),
);

export class WorkflowLessonError extends Schema.TaggedError<WorkflowLessonError>()(
  "WorkflowLessonError",
  { reason: Schema.Literals(["invalid_observation", "storage_error"]) },
) {}

const isWorkflowLessonError = Schema.is(WorkflowLessonError);

export class WorkflowLessons extends Context.Service<
  WorkflowLessons,
  {
    readonly selectLessonRefs: (
      projectId: ProjectId,
      query: string,
    ) => Effect.Effect<typeof LessonRefs.Type, CrossProjectMemory.MemoryError>;
    readonly recordLesson: (
      input: typeof RecordLesson.Type,
      owner: ClaimOwner,
    ) => Effect.Effect<typeof LessonObservation.Type, WorkflowLessonError>;
  }
>()("t3/workflows/WorkflowLessons") {}

export const layer = Layer.effect(
  WorkflowLessons,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const memory = yield* CrossProjectMemory.CrossProjectMemory;
    const proposals = yield* OptimizationProposals.OptimizationProposals;

    const recordLesson: WorkflowLessons["Service"]["recordLesson"] = Effect.fn(
      "WorkflowLessons.recordLesson",
    )(
      function* ({ projectId, proposal, category }, owner) {
        if (category === "operational") return null;
        const owned = yield* proposals.ownedIteration(projectId, owner);
        if (
          owned === null ||
          owned.id !== proposal.id ||
          owned.revision !== proposal.revision ||
          (owned.outcome !== "reverted" && owned.outcome !== "needs_attention")
        ) {
          return yield* new WorkflowLessonError({ reason: "invalid_observation" });
        }

        const at = DateTime.formatIso(yield* DateTime.now);
        const reportingDay = at.slice(0, 10);
        const observationId = owner.runId;
        const ruleSummary = rules[category];
        const evidenceRef = `workflow-run/${encodeURIComponent(owner.runId)}`;
        const [existing] = yield* sql<{ classKey: string }>`
        SELECT class_key AS classKey FROM workflow_lesson_observations
        WHERE project_id = ${projectId} AND observation_id = ${observationId}
      `;
        if (existing === undefined) {
          const memoryId = yield* memory.saveWorkflowLesson(projectId, {
            runId: owner.runId,
            observationId,
            title: ruleSummary,
            content: `${ruleSummary}\nObservation: ${evidenceRef}`,
          });
          if (memoryId === null) return null;
          yield* sql`
          INSERT INTO workflow_lesson_observations
            (project_id, class_key, observation_id, reporting_day, memory_id, run_id,
             proposal_id, proposal_revision, outcome, rule_summary, evidence_ref, created_at)
          VALUES (${projectId}, ${category}, ${observationId}, ${reportingDay}, ${memoryId},
                  ${owner.runId}, ${proposal.id}, ${proposal.revision}, ${owned.outcome},
                  ${ruleSummary}, ${evidenceRef}, ${at})
        `;
        } else if (existing.classKey !== category) {
          return yield* new WorkflowLessonError({ reason: "invalid_observation" });
        }

        const [history] = yield* sql<{ distinctDays: number; promotedProposalId: string | null }>`
        SELECT COUNT(DISTINCT reporting_day) AS distinctDays, MAX(promoted_proposal_id) AS promotedProposalId
        FROM workflow_lesson_observations WHERE project_id = ${projectId} AND class_key = ${category}
      `;
        if (history === undefined)
          return yield* new WorkflowLessonError({ reason: "storage_error" });
        let promotedProposalId = history.promotedProposalId;
        if (promotedProposalId === null && history.distinctDays >= 3) {
          const refs = yield* sql<{ ref: string }>`
          SELECT MIN(evidence_ref) AS ref FROM workflow_lesson_observations
          WHERE project_id = ${projectId} AND class_key = ${category}
          GROUP BY reporting_day ORDER BY reporting_day LIMIT 3
        `;
          const promoted = yield* proposals.submit(
            {
              projectId,
              title: ruleSummary,
              body: "This workflow lesson was observed on three distinct UTC reporting days.",
              externalId: `lesson-promotion/v1/${category}`,
              evidence: refs.map(({ ref }) => ({ kind: "note" as const, reference: ref })),
            },
            { kind: "workflow", identity: "lesson-promotion/v1" },
          );
          promotedProposalId = promoted.proposal.id;
        }
        if (promotedProposalId !== null)
          yield* sql`
        UPDATE workflow_lesson_observations SET promoted_proposal_id = ${promotedProposalId}
        WHERE project_id = ${projectId} AND class_key = ${category} AND promoted_proposal_id IS NULL
      `;
        return { distinctDays: history.distinctDays, promotedProposalId };
      },
      sql.withTransaction,
      Effect.mapError((error) =>
        isWorkflowLessonError(error) ? error : new WorkflowLessonError({ reason: "storage_error" }),
      ),
    );

    return WorkflowLessons.of({ selectLessonRefs: memory.selectLessonRefs, recordLesson });
  }),
);
