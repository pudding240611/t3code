import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { checkOptions } from "./options.ts";
import { step } from "./workflow.ts";
import { WorkflowQuota, type QuotaReadOptions } from "./WorkflowQuota.ts";
import {
  QuotaSnapshot,
  selectQuotaCandidate,
  type QuotaCandidate,
  type QuotaSelectionOptions,
} from "./workflowQuotaSelection.ts";

const Decision = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("selected"),
    candidate: Schema.Struct({
      instanceId: Schema.String,
      model: Schema.String,
      options: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            value: Schema.Union([Schema.String, Schema.Boolean]),
          }),
        ),
      ),
      when: Schema.optionalKey(Schema.Literals(["any", "paced", "surplus"])),
    }),
    reason: Schema.String,
  }),
  Schema.Struct({
    outcome: Schema.Literal("unavailable"),
    reason: Schema.String,
    earliestRecoveryAt: Schema.NullOr(Schema.String),
  }),
]);

const read = (options?: QuotaReadOptions) =>
  Effect.flatMap(WorkflowQuota, (service) => {
    checkOptions("quota.read", options, ["instanceIds", "refresh"]);
    return service.read(options);
  });

const choose = (
  name: string,
  candidates: readonly QuotaCandidate[],
  options?: QuotaSelectionOptions &
    Pick<QuotaReadOptions, "refresh"> & { readonly project?: string },
) =>
  step(
    name,
    { returns: Decision },
    Effect.gen(function* () {
      checkOptions("quota.choose", options, [
        "project",
        "refresh",
        "sessionThresholdPercent",
        "aheadMarginPercent",
        "maxAgeMs",
      ]);
      const service = yield* WorkflowQuota;
      const eligible =
        options?.project === undefined
          ? candidates
          : yield* service.eligible(options.project, candidates);
      if (options?.project !== undefined && candidates.length > 0 && eligible.length === 0) {
        return {
          outcome: "unavailable" as const,
          reason: "No candidate provider and model is available for this project.",
          earliestRecoveryAt: null,
        };
      }
      const snapshot = yield* service.read({
        instanceIds: eligible.map(({ instanceId }) => instanceId),
        ...(options?.refresh === undefined ? {} : { refresh: options.refresh }),
      });
      return selectQuotaCandidate(eligible, snapshot, yield* Clock.currentTimeMillis, options);
    }),
  );

export const quota = { read, select: selectQuotaCandidate, choose, Snapshot: QuotaSnapshot };
