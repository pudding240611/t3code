import {
  ProviderDriverKind,
  ServerProviderUsageWindow,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { elapsedShare, hubModelIds, hubRoutes } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import type { AgentModel } from "./WorkflowAgents.ts";

const { id, kind, usedPercent, resetsAt, windowDurationMins, modelIds, providerIds } =
  ServerProviderUsageWindow.fields;
const Window = Schema.Struct({
  id,
  kind,
  usedPercent,
  resetsAt,
  windowDurationMins,
  modelIds,
  providerIds,
});
const ResetCredits = Schema.Struct({
  availableCount: Schema.Number,
  nextExpiresAt: Schema.optionalKey(Schema.String),
  scoped: Schema.optionalKey(Schema.Boolean),
});

const Reading = Schema.Struct({
  checkedAt: Schema.NullOr(Schema.String),
  windows: Schema.Array(Window),
  resetCredits: Schema.optionalKey(ResetCredits),
});

export const QuotaSnapshot = Schema.Array(
  Schema.Struct({
    instanceId: Schema.String,
    driver: ProviderDriverKind,
    status: Schema.Literals(["known", "unknown"]),
    ...Reading.fields,
    pool: Schema.optionalKey(
      Schema.Struct({
        incomplete: Schema.Boolean,
        unreadModels: Schema.optionalKey(Schema.Array(Schema.String)),
        readings: Schema.Array(
          Schema.Struct({
            driver: ProviderDriverKind,
            models: Schema.optionalKey(Schema.Array(Schema.String)),
            count: Schema.Number,
            ...Reading.fields,
          }),
        ),
      }),
    ),
  }),
);

export type QuotaSnapshot = typeof QuotaSnapshot.Type;
export type QuotaReading = typeof Reading.Type;

export interface QuotaCandidate extends AgentModel {
  readonly when?: "any" | "paced" | "surplus" | undefined;
}

export interface QuotaSelectionOptions {
  readonly sessionThresholdPercent?: number;
  readonly aheadMarginPercent?: number;
  readonly maxAgeMs?: number;
}

type Assessment = { readonly details?: string } & (
  | {
      readonly status: "unknown" | "available" | "near-limit" | "ahead";
      readonly surplus: boolean;
    }
  | { readonly status: "exhausted"; readonly recovery: number }
);

const unknown = { status: "unknown", surplus: false } as const;
const unknownCheckedAt = "1970-01-01T00:00:00.000Z";

function assessReading(
  reading: QuotaReading,
  driver: ProviderDriverKind,
  model: string,
  now: number,
  { maxAgeMs, sessionThresholdPercent, aheadMarginPercent }: Required<QuotaSelectionOptions>,
): Assessment {
  const checkedAt = Date.parse(reading.checkedAt ?? "");
  if (!Number.isFinite(checkedAt) || checkedAt < now - maxAgeMs || checkedAt > now + 60_000) {
    return unknown;
  }

  const hasCodexPlan =
    driver === "codex" && reading.windows.some(({ id }) => id === "primary" || id === "secondary");
  const hasClaudePlan =
    driver === "claudeAgent" &&
    reading.windows.some(({ id }) => id === "five_hour" || id === "seven_day");
  const windows = reading.windows.filter(
    (window) =>
      windowLimitsModel(window, model) &&
      (!hasCodexPlan || window.id !== "individual") &&
      (!hasClaudePlan || window.id !== "monthly_spend") &&
      (driver !== "opencode" || !window.id.startsWith("go_") || model.startsWith("opencode-go/")) &&
      (window.modelIds === undefined || window.modelIds.includes(model)) &&
      (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? "")),
  );
  if (windows.length === 0) return unknown;

  const credits = reading.resetCredits;
  const cards =
    credits && (credits.nextExpiresAt === undefined || Date.parse(credits.nextExpiresAt) > now)
      ? credits.availableCount
      : 0;
  const budgetCards = credits?.scoped ? 0 : cards;
  const details: string[] = [];
  let recovery: number | undefined;
  let nearLimit = false;
  let ahead = false;
  let longWindows = 0;
  let surplusWindows = 0;
  for (const window of windows) {
    const reset = Date.parse(window.resetsAt ?? "");
    const resetPassed = reset <= now;
    if (window.usedPercent >= 100 && !resetPassed) {
      recovery = Math.max(recovery ?? -Infinity, Number.isFinite(reset) ? reset : Infinity);
    }
    if (
      window.kind === "session" &&
      !resetPassed &&
      window.usedPercent >= sessionThresholdPercent
    ) {
      nearLimit = true;
    }
    const minutes = Math.ceil((reset - now) / 60_000);
    const time =
      minutes >= 1_440
        ? `${Math.round((minutes / 1_440) * 10) / 10}d`
        : minutes >= 60
          ? `${Math.round((minutes / 60) * 10) / 10}h`
          : `${minutes}m`;
    const remaining = Math.round(100 - window.usedPercent);
    const timing = resetPassed
      ? "reported reset passed"
      : Number.isFinite(reset)
        ? `resets in ${time}`
        : "reset time unknown";
    let detail = `${window.kind} ${remaining}% remaining (${timing})`;
    if (window.kind === "weekly" || window.kind === "monthly") {
      longWindows++;
      const elapsed = resetPassed ? null : elapsedShare({ ...window, label: window.id }, now);
      if (elapsed !== null) {
        const pace = elapsed * 100;
        // A reset card can restore one allowance. Exhaustion still needs a manual reset.
        const budgetUsed = window.usedPercent / (1 + budgetCards);
        if (budgetUsed < pace) surplusWindows++;
        if (budgetUsed > pace + aheadMarginPercent) ahead = true;
        detail += `, ${Math.round(window.usedPercent)}% used at ${Math.round(pace)}% elapsed`;
        if (budgetCards > 0) detail += ` (${Math.round(budgetUsed)}% of budget with cards)`;
      }
    }
    details.push(detail);
  }

  if (credits) details.push(`${cards} reset card${cards === 1 ? "" : "s"} available`);
  if (recovery !== undefined) {
    if (budgetCards > 0) details.push("A manual reset card redemption may help");
    return { status: "exhausted", recovery, details: details.join(". ") };
  }
  const surplus = !nearLimit && longWindows > 0 && surplusWindows === longWindows;
  return {
    status: nearLimit ? "near-limit" : ahead ? "ahead" : "available",
    surplus,
    details: details.join(". "),
  };
}

function assessPool(
  pool: NonNullable<QuotaSnapshot[number]["pool"]>,
  driver: ProviderDriverKind,
  model: string,
  assess: (reading: QuotaReading, driver: ProviderDriverKind) => Assessment,
): Assessment {
  // hubRoutes only uses the driver and advertised model list. The journal carries anonymous readings.
  const accounts = pool.readings.map((reading) => ({
    id: "reading",
    driver: reading.driver,
    models: reading.models,
    usageLimits: { checkedAt: reading.checkedAt ?? unknownCheckedAt, windows: [] },
    reading,
  }));
  const sources: ReadonlyArray<UsageLimitSourceSnapshot> = [
    {
      id: UsageLimitSourceId.make("workflow-quota"),
      kind: "cliproxy",
      label: "Workflow quota",
      checkedAt: unknownCheckedAt,
      accounts,
    },
  ];
  const routes = hubRoutes(sources, driver, model);
  const assessments = accounts.filter(routes).map(({ reading }) => assess(reading, reading.driver));
  const { full, base } = hubModelIds(model);
  if (pool.incomplete || pool.unreadModels?.some((id) => id === full || id === base)) {
    assessments.push(unknown);
  }

  const statusOrder = ["available", "unknown", "ahead", "near-limit"] as const;
  const usable = assessments.filter((assessment) => assessment.status !== "exhausted");
  for (const status of statusOrder) {
    const best = usable.find((assessment) => assessment.status === status);
    if (best) return { ...best, surplus: usable.every((assessment) => assessment.surplus) };
  }
  return (
    assessments
      .filter((assessment) => assessment.status === "exhausted")
      .reduce<Assessment | undefined>(
        (best, current) =>
          best?.status === "exhausted" && best.recovery <= current.recovery ? best : current,
        undefined,
      ) ?? unknown
  );
}

const reasons = {
  available: "Quota is available.",
  surplus: "All applicable long windows have surplus budget.",
  unknown: "Quota is unknown or stale.",
  "near-limit": "Using fallback despite a short window nearing its limit.",
  ahead: "Using fallback despite usage running ahead of a long window.",
} as const;

type QuotaDecision<C> =
  | { readonly outcome: "selected"; readonly candidate: C; readonly reason: string }
  | {
      readonly outcome: "unavailable";
      readonly reason: string;
      readonly earliestRecoveryAt: string | null;
    };

export function selectQuotaCandidate<C extends QuotaCandidate>(
  candidates: readonly C[],
  snapshot: QuotaSnapshot,
  now: number,
  {
    sessionThresholdPercent = 90,
    aheadMarginPercent = 15,
    maxAgeMs = 15 * 60_000,
  }: QuotaSelectionOptions = {},
): QuotaDecision<C> {
  const byId = new Map(snapshot.map((instance) => [instance.instanceId, instance]));
  let fallback: Extract<QuotaDecision<C>, { outcome: "selected" }> | undefined;
  let recovery = Infinity;
  let missing = 0;
  let exhausted = 0;
  const blockersDetails = new Set<string>();
  for (const candidate of candidates) {
    const instance = byId.get(candidate.instanceId);
    if (instance === undefined) {
      missing++;
      continue;
    }
    const assess = (reading: QuotaReading, driver: ProviderDriverKind) =>
      assessReading(reading, driver, candidate.model, now, {
        sessionThresholdPercent,
        aheadMarginPercent,
        maxAgeMs,
      });
    const result: Assessment = instance.pool
      ? assessPool(instance.pool, instance.driver, candidate.model, assess)
      : instance.status === "known"
        ? assess(instance, instance.driver)
        : unknown;
    if (result.status === "exhausted") {
      exhausted++;
      if (result.details) blockersDetails.add(result.details);
      recovery = Math.min(recovery, result.recovery);
      continue;
    }
    if (
      (candidate.when === "surplus" && !result.surplus) ||
      (candidate.when === "paced" && result.status !== "available")
    ) {
      if (result.details) blockersDetails.add(result.details);
      continue;
    }
    const reason =
      reasons[result.status === "available" && result.surplus ? "surplus" : result.status];
    const choice = {
      outcome: "selected",
      candidate,
      reason: result.details ? `${reason} ${result.details}.` : reason,
    } as const;
    if (result.status !== "near-limit" && result.status !== "ahead") return choice;
    fallback ??= choice;
  }
  if (fallback !== undefined) return fallback;
  const blockers = [
    ...(exhausted > 0 ? ["exhausted quota"] : []),
    ...(missing > 0 ? ["instances that are not enabled or configured"] : []),
    ...(candidates.length > exhausted + missing ? ["unmet budget conditions"] : []),
  ];
  return {
    outcome: "unavailable",
    reason:
      blockers.length === 0
        ? "No quota candidates were provided."
        : [`No candidate qualifies due to ${blockers.join(", ")}.`, ...blockersDetails].join(" "),
    earliestRecoveryAt: Number.isFinite(recovery)
      ? DateTime.formatIso(DateTime.makeUnsafe(recovery))
      : null,
  };
}
