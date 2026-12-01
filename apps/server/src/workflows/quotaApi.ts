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
  options?: QuotaSelectionOptions & Pick<QuotaReadOptions, "refresh">,
) =>
  step(
    name,
    { returns: Decision },
    Effect.gen(function* () {
      checkOptions("quota.choose", options, [
        "refresh",
        "sessionThresholdPercent",
        "aheadMarginPercent",
        "maxAgeMs",
      ]);
      const snapshot = yield* read({
        instanceIds: candidates.map(({ instanceId }) => instanceId),
        ...(options?.refresh === undefined ? {} : { refresh: options.refresh }),
      });
      return selectQuotaCandidate(candidates, snapshot, yield* Clock.currentTimeMillis, options);
    }),
  );

export const quota = { read, select: selectQuotaCandidate, choose, Snapshot: QuotaSnapshot };
