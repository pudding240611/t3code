import {
  isDeliveredProviderTurn,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type UsageModelPriceOverride,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ContextWindowSnapshot } from "./contextWindow.ts";
import type { ThreadStructureTurnItem } from "./models.ts";

export interface ContextWindowSegments {
  readonly cachedPct: number;
  readonly cacheCreationPct: number;
  readonly uncachedPct: number;
  readonly outputPct: number;
  readonly reasoningPct: number;
  readonly otherPct: number;
}

export interface TurnTelemetrySnapshot {
  readonly runningCount: number;
  readonly tps: number | null;
  readonly ttftSeconds: number | null;
  readonly cacheHitPercent: number | null;
  readonly turnCostUsd: number | null;
  readonly turnCostCurrency: string | null;
  readonly contextUsedTokens: number | null;
  readonly contextMaxTokens: number | null;
  readonly contextUsedPercent: number | null;
  readonly contextSegments: ContextWindowSegments | null;
  readonly measuredModel: string | null;
}

export interface DeriveTurnTelemetryInput {
  readonly runs: ReadonlyArray<
    Pick<
      OrchestrationV2Run,
      | "id"
      | "ordinal"
      | "status"
      | "providerThreadId"
      | "activeAttemptId"
      | "modelSelection"
      | "requestedAt"
      | "startedAt"
      | "workStartedAt"
      | "completedAt"
    >
  >;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly visibleTurnItems: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }>;
  /** Full streamed turn items (including live text/updatedAt) when sampled from threadAtom. */
  readonly streamedTurnItems?:
    | ReadonlyArray<OrchestrationV2ThreadProjection["turnItems"][number]>
    | undefined;
  readonly subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "status">>;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly activeProviderThreadId?: string | null | undefined;
  readonly activeModel?: string | null | undefined;
  readonly priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>> | undefined;
  readonly nowMs?: number | undefined;
}

const ACTIVE_RUN_STATUSES = new Set<OrchestrationV2RunStatus>([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

const GENERATION_ITEM_TYPES = new Set<string>([
  "assistant_message",
  "reasoning",
  "proposed_plan",
  "todo_list",
  "file_change",
  "command_execution",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
]);

const TEXT_GENERATION_ITEM_TYPES = new Set<string>([
  "assistant_message",
  "reasoning",
  "proposed_plan",
]);

type TelemetryTurnItem =
  | ThreadStructureTurnItem
  | OrchestrationV2ThreadProjection["turnItems"][number];

function estimateTokensFromText(text: string): number {
  if (text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.round(cjk * 0.7 + other / 4));
}

function streamedTextOf(item: TelemetryTurnItem): string {
  if ("text" in item && typeof item.text === "string" && item.text.length > 0) {
    return item.text;
  }
  if (item.type === "reasoning" && "summary" in item && typeof item.summary === "string") {
    return item.summary;
  }
  return "";
}

function mergeIntervalsDurationMs(intervals: ReadonlyArray<readonly [number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let total = 0;
  let [currentStart, currentEnd] = sorted[0]!;
  for (let index = 1; index < sorted.length; index += 1) {
    const [start, end] = sorted[index]!;
    if (start <= currentEnd) {
      if (end > currentEnd) currentEnd = end;
    } else {
      total += currentEnd - currentStart;
      currentStart = start;
      currentEnd = end;
    }
  }
  total += currentEnd - currentStart;
  return total;
}

interface TextGenerationMetrics {
  readonly streamedTokens: number;
  readonly generationDurationMs: number;
}

function computeTextGenerationMetrics(
  items: ReadonlyArray<TelemetryTurnItem>,
  targetRun: DeriveTurnTelemetryInput["runs"][number] | null,
  targetTurn: OrchestrationV2ProviderTurn | null,
  activeNowMs: number | null,
): TextGenerationMetrics {
  let streamedTokens = 0;
  const intervals: Array<readonly [number, number]> = [];
  for (const item of items) {
    if (!TEXT_GENERATION_ITEM_TYPES.has(item.type)) continue;
    const matchesRun =
      targetRun !== null &&
      item.runId === targetRun.id &&
      (targetTurn === null || item.providerTurnId == null || item.providerTurnId === targetTurn.id);
    const matchesTurn =
      targetRun === null && targetTurn !== null && item.providerTurnId === targetTurn.id;
    if (!matchesRun && !matchesTurn) continue;

    const text = streamedTextOf(item);
    if (text.length > 0) {
      streamedTokens += estimateTokensFromText(text);
    }

    const startMs = epochMs(item.startedAt);
    if (startMs === null) continue;
    const completedMs = epochMs(item.completedAt);
    const updatedMs = "updatedAt" in item ? epochMs(item.updatedAt) : null;
    const isOpen =
      completedMs === null &&
      (item.status === "running" ||
        item.status === "pending" ||
        ("streaming" in item && item.streaming === true));
    let endMs = completedMs;
    if (endMs === null) {
      const candidates = [updatedMs, isOpen ? activeNowMs : null].filter(
        (value): value is number => value !== null && value > startMs,
      );
      if (candidates.length > 0) {
        endMs = Math.max(...candidates);
      }
    }
    if (endMs !== null && endMs > startMs) {
      intervals.push([startMs, endMs]);
    }
  }
  return {
    streamedTokens,
    generationDurationMs: mergeIntervalsDurationMs(intervals),
  };
}

interface FallbackModelRate {
  readonly match: (normalizedModel: string) => boolean;
  readonly rates: UsageModelPriceOverride;
}

// Lightweight fallback USD per-1M rates when settings.usagePriceOverrides and provider cost are absent.
const FALLBACK_MODEL_RATES: ReadonlyArray<FallbackModelRate> = [
  {
    match: (m) => m.includes("claude") && m.includes("opus"),
    rates: {
      inputCostPerMillionTokens: 15,
      outputCostPerMillionTokens: 75,
      cacheReadCostPerMillionTokens: 1.5,
      cacheWriteCostPerMillionTokens: 18.75,
    },
  },
  {
    match: (m) => m.includes("claude") && m.includes("haiku"),
    rates: {
      inputCostPerMillionTokens: 0.8,
      outputCostPerMillionTokens: 4,
      cacheReadCostPerMillionTokens: 0.08,
      cacheWriteCostPerMillionTokens: 1,
    },
  },
  {
    match: (m) => m.includes("claude"),
    rates: {
      inputCostPerMillionTokens: 3,
      outputCostPerMillionTokens: 15,
      cacheReadCostPerMillionTokens: 0.3,
      cacheWriteCostPerMillionTokens: 3.75,
    },
  },
  {
    match: (m) =>
      m.includes("gpt-5") ||
      m.includes("gpt-6") ||
      m.includes("codex") ||
      m.startsWith("o3") ||
      m.startsWith("o4"),
    rates: {
      inputCostPerMillionTokens: 2.5,
      outputCostPerMillionTokens: 15,
      cacheReadCostPerMillionTokens: 0.25,
    },
  },
  {
    match: (m) => m.includes("gemini") && m.includes("flash"),
    rates: {
      inputCostPerMillionTokens: 0.3,
      outputCostPerMillionTokens: 2.5,
      cacheReadCostPerMillionTokens: 0.03,
    },
  },
  {
    match: (m) => m.includes("gemini"),
    rates: {
      inputCostPerMillionTokens: 1.25,
      outputCostPerMillionTokens: 10,
      cacheReadCostPerMillionTokens: 0.125,
    },
  },
  {
    match: (m) => m.includes("grok"),
    rates: {
      inputCostPerMillionTokens: 3,
      outputCostPerMillionTokens: 15,
      cacheReadCostPerMillionTokens: 0.75,
    },
  },
];

function epochMs(value: DateTime.Utc | string | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return DateTime.toEpochMillis(value);
}

function itemTimestampMs(item: ThreadStructureTurnItem): number | null {
  if (item.startedAt != null) return epochMs(item.startedAt);
  if (item.completedAt != null) return epochMs(item.completedAt);
  if ("updatedAt" in item && item.updatedAt != null) return epochMs(item.updatedAt);
  return null;
}

function normalizeModelLookupKey(rawModel: string): string {
  const trimmed = rawModel.trim().toLowerCase();
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
}

function resolveExplicitPriceOverride(
  model: string | null,
  overrides: Readonly<Record<string, UsageModelPriceOverride>> | undefined,
): UsageModelPriceOverride | null {
  if (model == null || model.trim() === "" || overrides === undefined) return null;
  const trimmed = model.trim();
  const shortKey = normalizeModelLookupKey(trimmed);

  if (Object.hasOwn(overrides, trimmed)) return overrides[trimmed] ?? null;
  for (const [key, value] of Object.entries(overrides)) {
    if (key.trim().toLowerCase() === trimmed.toLowerCase()) return value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (normalizeModelLookupKey(key) === shortKey) return value;
  }
  return null;
}

function resolveFallbackRate(model: string | null): UsageModelPriceOverride | null {
  if (model == null || model.trim() === "") return null;
  const shortKey = normalizeModelLookupKey(model);
  for (const fallback of FALLBACK_MODEL_RATES) {
    if (fallback.match(shortKey)) return fallback.rates;
  }
  return null;
}

function runHasEmission(
  run: DeriveTurnTelemetryInput["runs"][number],
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  visibleTurnItems: DeriveTurnTelemetryInput["visibleTurnItems"],
): boolean {
  const turn = latestProviderTurnForAttempt(providerTurns, run.activeAttemptId);
  if (turn?.turnTokenUsage?.outputTokens !== undefined && turn.turnTokenUsage.outputTokens > 0) {
    return true;
  }
  if (turn?.tokenUsage?.outputTokens !== undefined && turn.tokenUsage.outputTokens > 0) {
    return true;
  }
  return visibleTurnItems.some(
    ({ item }) => item.runId === run.id && GENERATION_ITEM_TYPES.has(item.type),
  );
}

function isExecutedOrActiveRun(run: DeriveTurnTelemetryInput["runs"][number]): boolean {
  return ACTIVE_RUN_STATUSES.has(run.status) || run.startedAt !== null || run.workStartedAt != null;
}

function compareRunsByWorkStarted(
  left: DeriveTurnTelemetryInput["runs"][number],
  right: DeriveTurnTelemetryInput["runs"][number],
): number {
  const leftMs = epochMs(orchestrationV2RunWorkStartedAt(left)) ?? 0;
  const rightMs = epochMs(orchestrationV2RunWorkStartedAt(right)) ?? 0;
  return leftMs - rightMs || left.ordinal - right.ordinal;
}

function selectTargetRunFromOrdered(
  orderedRuns: DeriveTurnTelemetryInput["runs"],
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  visibleTurnItems: DeriveTurnTelemetryInput["visibleTurnItems"],
): DeriveTurnTelemetryInput["runs"][number] | null {
  if (orderedRuns.length === 0) return null;
  for (let idx = orderedRuns.length - 1; idx >= 0; idx -= 1) {
    const candidate = orderedRuns[idx];
    if (candidate === undefined) continue;
    if (!ACTIVE_RUN_STATUSES.has(candidate.status)) return candidate;
    if (runHasEmission(candidate, providerTurns, visibleTurnItems) || idx === 0) {
      return candidate;
    }
  }
  return orderedRuns.at(-1) ?? null;
}

function selectTargetTurn(
  deliveredTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  targetRun: DeriveTurnTelemetryInput["runs"][number] | null,
  activeProviderThreadId: string | null | undefined,
): OrchestrationV2ProviderTurn | null {
  if (targetRun !== null) {
    return targetRun.activeAttemptId != null
      ? (latestProviderTurnForAttempt(deliveredTurns, targetRun.activeAttemptId) ?? null)
      : null;
  }

  const scoped =
    activeProviderThreadId != null
      ? deliveredTurns.filter((turn) => turn.providerThreadId === activeProviderThreadId)
      : deliveredTurns;
  let latest: OrchestrationV2ProviderTurn | null = null;
  for (const candidate of scoped) {
    if (latest === null || candidate.ordinal >= latest.ordinal) {
      latest = candidate;
    }
  }
  return latest;
}

function turnHasTokenCounts(turn: OrchestrationV2ProviderTurn): boolean {
  const turnUsage = turn.turnTokenUsage;
  if (
    turnUsage !== undefined &&
    (turnUsage.inputTokens !== undefined || turnUsage.outputTokens !== undefined)
  ) {
    return true;
  }
  const liveUsage = turn.tokenUsage;
  return (
    liveUsage !== undefined &&
    (liveUsage.inputTokens !== undefined || liveUsage.outputTokens !== undefined)
  );
}

function selectLatestTurnWithUsage(
  deliveredTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  activeProviderThreadId: string | null | undefined,
  excludeTurnId?: string | null,
): OrchestrationV2ProviderTurn | null {
  const scoped =
    activeProviderThreadId != null
      ? deliveredTurns.filter((turn) => turn.providerThreadId === activeProviderThreadId)
      : deliveredTurns;
  let latest: OrchestrationV2ProviderTurn | null = null;
  for (const candidate of scoped) {
    if (excludeTurnId != null && candidate.id === excludeTurnId) continue;
    if (!turnHasTokenCounts(candidate)) continue;
    if (latest === null || candidate.ordinal >= latest.ordinal) {
      latest = candidate;
    }
  }
  return latest;
}

function findLatestItemMs(
  visibleTurnItems: DeriveTurnTelemetryInput["visibleTurnItems"],
  targetRun: DeriveTurnTelemetryInput["runs"][number] | null,
  targetTurn: OrchestrationV2ProviderTurn | null,
): number | null {
  let latest: number | null = null;
  for (const { item } of visibleTurnItems) {
    if (!GENERATION_ITEM_TYPES.has(item.type)) continue;
    const matchesRun =
      targetRun !== null &&
      item.runId === targetRun.id &&
      (targetTurn === null || item.providerTurnId == null || item.providerTurnId === targetTurn.id);
    const matchesTurn =
      targetRun === null && targetTurn !== null && item.providerTurnId === targetTurn.id;
    if (!matchesRun && !matchesTurn) continue;

    for (const candidate of [
      item.completedAt,
      "updatedAt" in item ? item.updatedAt : null,
      item.startedAt,
    ]) {
      const ts = epochMs(candidate);
      if (ts !== null && (latest === null || ts > latest)) latest = ts;
    }
  }
  return latest;
}

function findFirstOutputMs(
  visibleTurnItems: DeriveTurnTelemetryInput["visibleTurnItems"],
  targetRun: DeriveTurnTelemetryInput["runs"][number] | null,
  targetTurn: OrchestrationV2ProviderTurn | null,
  runStartMs: number | null,
): number | null {
  let earliest: number | null = null;
  for (const { item } of visibleTurnItems) {
    if (!GENERATION_ITEM_TYPES.has(item.type)) continue;
    const matchesRun =
      targetRun !== null &&
      item.runId === targetRun.id &&
      (targetTurn === null || item.providerTurnId == null || item.providerTurnId === targetTurn.id);
    const matchesTurn =
      targetRun === null && targetTurn !== null && item.providerTurnId === targetTurn.id;
    if (!matchesRun && !matchesTurn) continue;

    const ts = itemTimestampMs(item);
    if (ts === null) continue;
    if (runStartMs !== null && ts < runStartMs - 1_000) continue;
    if (earliest === null || ts < earliest) earliest = ts;
  }
  return earliest;
}

interface ExtractedTurnUsage {
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number;
}

function extractTurnUsage(
  targetTurn: OrchestrationV2ProviderTurn | null,
  contextWindow: ContextWindowSnapshot | null,
  isTargetLatestTurn: boolean,
  hasTargetRun: boolean,
): ExtractedTurnUsage {
  const turnUsage = targetTurn?.turnTokenUsage;
  if (
    turnUsage !== undefined &&
    (turnUsage.inputTokens !== undefined || turnUsage.outputTokens !== undefined)
  ) {
    return {
      inputTokens: turnUsage.inputTokens ?? null,
      cachedInputTokens: turnUsage.cachedInputTokens ?? null,
      cacheCreationTokens: turnUsage.cacheCreationTokens ?? 0,
      outputTokens: turnUsage.outputTokens ?? null,
      reasoningTokens: turnUsage.reasoningTokens ?? 0,
    };
  }

  const liveUsage = targetTurn?.tokenUsage;
  if (
    liveUsage !== undefined &&
    (liveUsage.inputTokens !== undefined || liveUsage.outputTokens !== undefined)
  ) {
    return {
      inputTokens: liveUsage.inputTokens ?? null,
      cachedInputTokens: liveUsage.cachedInputTokens ?? null,
      cacheCreationTokens: 0,
      outputTokens: liveUsage.outputTokens ?? null,
      reasoningTokens: liveUsage.reasoningOutputTokens ?? 0,
    };
  }

  if (targetTurn === null && hasTargetRun) {
    return {
      inputTokens: null,
      cachedInputTokens: null,
      cacheCreationTokens: 0,
      outputTokens: null,
      reasoningTokens: 0,
    };
  }

  if (
    isTargetLatestTurn &&
    contextWindow !== null &&
    (contextWindow.lastInputTokens != null || contextWindow.lastOutputTokens != null)
  ) {
    return {
      inputTokens: contextWindow.lastInputTokens ?? null,
      cachedInputTokens: contextWindow.lastCachedInputTokens ?? null,
      cacheCreationTokens: 0,
      outputTokens: contextWindow.lastOutputTokens ?? null,
      reasoningTokens: contextWindow.lastReasoningOutputTokens ?? 0,
    };
  }

  if (isTargetLatestTurn && contextWindow !== null) {
    return {
      inputTokens: contextWindow.inputTokens ?? null,
      cachedInputTokens: contextWindow.cachedInputTokens ?? null,
      cacheCreationTokens: 0,
      outputTokens: contextWindow.outputTokens ?? null,
      reasoningTokens: contextWindow.reasoningOutputTokens ?? 0,
    };
  }

  return {
    inputTokens: null,
    cachedInputTokens: null,
    cacheCreationTokens: 0,
    outputTokens: null,
    reasoningTokens: 0,
  };
}

function computeContextSegments(
  usedTokens: number,
  maxTokens: number,
  usedPct: number,
  usage: ExtractedTurnUsage,
  contextWindow: ContextWindowSnapshot,
  isTargetLatestTurn: boolean,
): ContextWindowSegments | null {
  const cappedUsedPct = Math.max(0, Math.min(100, usedPct));
  if (usedTokens <= 0 || maxTokens <= 0 || cappedUsedPct <= 0) return null;

  const rawInput =
    contextWindow.inputTokens ?? (isTargetLatestTurn ? usage.inputTokens : null) ?? 0;
  const rawCached = Math.min(
    rawInput,
    contextWindow.cachedInputTokens ?? (isTargetLatestTurn ? usage.cachedInputTokens : null) ?? 0,
  );
  const rawCacheWrite = Math.min(
    Math.max(0, rawInput - rawCached),
    isTargetLatestTurn ? usage.cacheCreationTokens : 0,
  );
  const rawUncached = Math.max(0, rawInput - rawCached - rawCacheWrite);
  const rawOutput =
    contextWindow.outputTokens ?? (isTargetLatestTurn ? usage.outputTokens : null) ?? 0;
  const rawReasoning = Math.min(
    rawOutput,
    contextWindow.reasoningOutputTokens ?? (isTargetLatestTurn ? usage.reasoningTokens : 0),
  );
  const rawVisibleOutput = Math.max(0, rawOutput - rawReasoning);

  const detailedTotal = rawCached + rawCacheWrite + rawUncached + rawVisibleOutput + rawReasoning;
  if (detailedTotal <= 0) {
    return {
      cachedPct: 0,
      cacheCreationPct: 0,
      uncachedPct: 0,
      outputPct: 0,
      reasoningPct: 0,
      otherPct: cappedUsedPct,
    };
  }

  const budgetTokens = Math.min(usedTokens, (cappedUsedPct / 100) * maxTokens);
  const scaleToUsed = detailedTotal > budgetTokens ? budgetTokens / detailedTotal : 1;
  const pctFor = (tokens: number) => ((tokens * scaleToUsed) / maxTokens) * 100;

  const cachedPct = pctFor(rawCached);
  const cacheCreationPct = pctFor(rawCacheWrite);
  const uncachedPct = pctFor(rawUncached);
  const outputPct = pctFor(rawVisibleOutput);
  const reasoningPct = pctFor(rawReasoning);
  const attributedPct = cachedPct + cacheCreationPct + uncachedPct + outputPct + reasoningPct;
  const otherPct = Math.max(0, cappedUsedPct - attributedPct);

  return {
    cachedPct,
    cacheCreationPct,
    uncachedPct,
    outputPct,
    reasoningPct,
    otherPct,
  };
}

/** Formats a USD/currency amount concisely for telemetry tiles. */
export function formatTelemetryUsdCost(amount: number | null, currency: string | null): string {
  if (amount === null || !Number.isFinite(amount)) return "-";
  const prefix = currency === null || currency.toUpperCase() === "USD" ? "$" : `${currency} `;
  if (amount === 0) return `${prefix}0.00`;
  if (amount < 0.01) return `${prefix}${amount.toFixed(4)}`;
  if (amount < 1) return `${prefix}${amount.toFixed(3)}`;
  return `${prefix}${amount.toFixed(2)}`;
}

/** Formats token counts concisely (e.g. `130k`, `1.2m`). */
export function formatTelemetryTokens(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "0";
  if (value < 1_000) return `${Math.round(value)}`;
  if (value < 10_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (value < 999_500) return `${Math.round(value / 1_000)}k`;
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}

/** Returns true when a snapshot contains any telemetry or context metrics worth displaying. */
export function hasTurnTelemetryData(
  telemetry: TurnTelemetrySnapshot | null,
): telemetry is TurnTelemetrySnapshot {
  if (telemetry === null) return false;
  return (
    telemetry.runningCount > 0 ||
    telemetry.tps !== null ||
    telemetry.ttftSeconds !== null ||
    telemetry.cacheHitPercent !== null ||
    telemetry.turnCostUsd !== null ||
    telemetry.contextUsedTokens !== null
  );
}

/** Derives per-thread turn speed, TTFT, cache efficiency, turn cost, and segmented context usage. */
export function deriveTurnTelemetry(input: DeriveTurnTelemetryInput): TurnTelemetrySnapshot {
  const nowMs = input.nowMs ?? null;
  const deliveredTurns = input.providerTurns.filter(isDeliveredProviderTurn);
  const activeRuns = input.runs.filter((run) => ACTIVE_RUN_STATUSES.has(run.status)).length;
  // Provider-native subagent threads carry providerTurns without app-owned runs.
  const activeTurnsWithoutRuns =
    activeRuns === 0
      ? deliveredTurns.filter((turn) => turn.status === "running" || turn.status === "pending")
          .length
      : 0;
  const activeSubagents = input.subagents.filter((subagent) =>
    isOrchestrationV2WorkActive(subagent.status),
  ).length;
  const runningCount = activeRuns + activeTurnsWithoutRuns + activeSubagents;

  const orderedRuns =
    input.runs.length > 0
      ? input.runs.filter(isExecutedOrActiveRun).sort(compareRunsByWorkStarted)
      : [];
  const targetRun = selectTargetRunFromOrdered(orderedRuns, deliveredTurns, input.visibleTurnItems);
  const targetTurn = selectTargetTurn(deliveredTurns, targetRun, input.activeProviderThreadId);
  const latestRun = orderedRuns.at(-1) ?? null;
  const isTargetLatestTurn =
    targetRun === null || latestRun === null || targetRun.id === latestRun.id;

  const runStartMs =
    targetRun !== null ? epochMs(orchestrationV2RunWorkStartedAt(targetRun)) : null;
  const effectiveStartMs =
    runStartMs ?? (targetTurn?.startedAt != null ? epochMs(targetTurn.startedAt) : null);
  const firstOutputMs = findFirstOutputMs(
    input.visibleTurnItems,
    targetRun,
    targetTurn,
    effectiveStartMs,
  );

  const ttftSeconds =
    effectiveStartMs !== null && firstOutputMs !== null
      ? Math.max(0, (firstOutputMs - effectiveStartMs) / 1_000)
      : effectiveStartMs !== null &&
          ((targetTurn !== null &&
            (targetTurn.status === "running" || targetTurn.status === "pending")) ||
            (targetRun !== null && ACTIVE_RUN_STATUSES.has(targetRun.status))) &&
          nowMs !== null &&
          nowMs > effectiveStartMs
        ? Math.max(0, (nowMs - effectiveStartMs) / 1_000)
        : null;

  const rawUsage = extractTurnUsage(
    targetTurn,
    input.contextWindow,
    isTargetLatestTurn,
    targetRun !== null,
  );
  const isTargetActive =
    (targetTurn !== null && (targetTurn.status === "running" || targetTurn.status === "pending")) ||
    (targetRun !== null && ACTIVE_RUN_STATUSES.has(targetRun.status));
  const generationItems: ReadonlyArray<TelemetryTurnItem> =
    input.streamedTurnItems ?? input.visibleTurnItems.map(({ item }) => item);
  const activeGen = computeTextGenerationMetrics(
    generationItems,
    targetRun,
    targetTurn,
    isTargetActive ? nowMs : null,
  );
  const fallbackUsageTurn =
    isTargetActive && rawUsage.inputTokens === null && rawUsage.outputTokens === null
      ? selectLatestTurnWithUsage(deliveredTurns, input.activeProviderThreadId, targetTurn?.id)
      : null;
  const fallbackUsageRun =
    fallbackUsageTurn !== null
      ? (orderedRuns.find((run) => run.activeAttemptId === fallbackUsageTurn.runAttemptId) ?? null)
      : null;
  const metricsTurn = fallbackUsageTurn ?? targetTurn;
  const metricsRun = fallbackUsageTurn !== null ? fallbackUsageRun : targetRun;
  const usage =
    fallbackUsageTurn !== null
      ? extractTurnUsage(fallbackUsageTurn, input.contextWindow, false, fallbackUsageRun !== null)
      : rawUsage;

  const cacheHitPercent =
    usage.inputTokens !== null && usage.inputTokens > 0 && usage.cachedInputTokens !== null
      ? Math.max(0, Math.min(100, (usage.cachedInputTokens / usage.inputTokens) * 100))
      : null;

  const metricsRunStartMs =
    metricsRun !== null ? epochMs(orchestrationV2RunWorkStartedAt(metricsRun)) : null;
  const metricsFirstOutputMs =
    fallbackUsageTurn !== null
      ? findFirstOutputMs(input.visibleTurnItems, metricsRun, metricsTurn, metricsRunStartMs)
      : firstOutputMs;
  const turnStartMs =
    metricsTurn?.startedAt != null ? epochMs(metricsTurn.startedAt) : metricsRunStartMs;
  const turnCompletedMs =
    metricsTurn?.completedAt != null
      ? epochMs(metricsTurn.completedAt)
      : metricsRun?.completedAt != null
        ? epochMs(metricsRun.completedAt)
        : null;
  const isMetricsActive =
    fallbackUsageTurn === null &&
    ((metricsTurn !== null &&
      (metricsTurn.status === "running" || metricsTurn.status === "pending")) ||
      (metricsRun !== null && ACTIVE_RUN_STATUSES.has(metricsRun.status)));
  const metricsGen =
    fallbackUsageTurn !== null
      ? computeTextGenerationMetrics(generationItems, metricsRun, metricsTurn, null)
      : activeGen;
  const liveUpdatedMs =
    metricsTurn?.tokenUsage?.updatedAt != null ? epochMs(metricsTurn.tokenUsage.updatedAt) : null;
  const latestItemMs = findLatestItemMs(input.visibleTurnItems, metricsRun, metricsTurn);
  const validNowMs = nowMs !== null && (turnStartMs === null || nowMs > turnStartMs) ? nowMs : null;
  const activeCandidates = [liveUpdatedMs, latestItemMs, validNowMs].filter(
    (value): value is number => value !== null && (turnStartMs === null || value > turnStartMs),
  );
  const activeEndMs = activeCandidates.length > 0 ? Math.max(...activeCandidates) : null;
  const endMs = turnCompletedMs ?? (isMetricsActive ? activeEndMs : null);

  let tps: number | null = null;
  const liveStreamedActive =
    isTargetActive &&
    rawUsage.outputTokens === null &&
    activeGen.streamedTokens > 0 &&
    activeGen.generationDurationMs >= 200;
  if (liveStreamedActive) {
    // Provider has not emitted mid-turn output counters yet (e.g. ACP/Antigravity): estimate live decode speed from streamed text.
    tps = activeGen.streamedTokens / (activeGen.generationDurationMs / 1_000);
  } else if (usage.outputTokens !== null && usage.outputTokens > 0) {
    let genDurationMs: number | null = null;
    if (metricsGen.generationDurationMs >= 200) {
      // Summing only text/reasoning intervals excludes tool execution waits from model decode tok/s.
      genDurationMs = metricsGen.generationDurationMs;
    } else if (endMs !== null && turnStartMs !== null) {
      const decodeStartMs =
        metricsFirstOutputMs !== null &&
        metricsFirstOutputMs >= turnStartMs &&
        endMs - metricsFirstOutputMs >= 200
          ? metricsFirstOutputMs
          : turnStartMs;
      const elapsed = endMs - decodeStartMs;
      if (elapsed >= 50) genDurationMs = elapsed;
    } else if (
      isTargetLatestTurn &&
      fallbackUsageTurn === null &&
      input.contextWindow?.durationMs != null &&
      input.contextWindow.durationMs >= 50
    ) {
      genDurationMs = input.contextWindow.durationMs;
    }
    if (genDurationMs !== null) {
      tps = usage.outputTokens / (genDurationMs / 1_000);
    }
  }

  const measuredModel =
    targetTurn?.turnTokenUsage?.models?.at(0) ??
    targetTurn?.model ??
    targetRun?.modelSelection.model ??
    metricsTurn?.turnTokenUsage?.models?.at(0) ??
    metricsTurn?.model ??
    input.activeModel ??
    null;
  const costModel =
    metricsTurn?.turnTokenUsage?.models?.at(0) ??
    metricsTurn?.model ??
    metricsRun?.modelSelection.model ??
    measuredModel;

  const explicitRates = resolveExplicitPriceOverride(costModel, input.priceOverrides);
  const providerCost =
    isTargetLatestTurn && fallbackUsageTurn === null ? (input.contextWindow?.cost ?? null) : null;
  const rates = explicitRates ?? (providerCost === null ? resolveFallbackRate(costModel) : null);
  let turnCostUsd: number | null = null;
  let turnCostCurrency: string | null = null;

  if (rates !== null && (usage.inputTokens !== null || usage.outputTokens !== null)) {
    const rawInput = usage.inputTokens ?? 0;
    const cached = Math.min(rawInput, usage.cachedInputTokens ?? 0);
    const cacheWrite = Math.min(Math.max(0, rawInput - cached), usage.cacheCreationTokens);
    const uncached = Math.max(0, rawInput - cached - cacheWrite);
    const output = usage.outputTokens ?? 0;
    const cacheReadRate = rates.cacheReadCostPerMillionTokens ?? rates.inputCostPerMillionTokens;
    const cacheWriteRate = rates.cacheWriteCostPerMillionTokens ?? rates.inputCostPerMillionTokens;
    turnCostUsd =
      (uncached * rates.inputCostPerMillionTokens +
        cached * cacheReadRate +
        cacheWrite * cacheWriteRate +
        output * rates.outputCostPerMillionTokens) /
      1_000_000;
    turnCostCurrency = "USD";
  } else if (providerCost !== null) {
    turnCostUsd = providerCost.amount;
    turnCostCurrency = providerCost.currency;
  } else if (liveStreamedActive && rates !== null) {
    turnCostUsd = (activeGen.streamedTokens * rates.outputCostPerMillionTokens) / 1_000_000;
    turnCostCurrency = "USD";
  }

  const baseContextUsedTokens = input.contextWindow?.usedTokens ?? null;
  const contextMaxTokens = input.contextWindow?.maxTokens ?? null;
  const contextSnapshotMs =
    input.contextWindow?.updatedAt != null ? epochMs(input.contextWindow.updatedAt) : null;
  const addStreamedContextDelta =
    isTargetActive &&
    rawUsage.outputTokens === null &&
    activeGen.streamedTokens > 0 &&
    baseContextUsedTokens !== null &&
    (effectiveStartMs === null ||
      contextSnapshotMs === null ||
      contextSnapshotMs <= effectiveStartMs);
  const contextUsedTokens =
    baseContextUsedTokens !== null
      ? addStreamedContextDelta
        ? contextMaxTokens !== null && contextMaxTokens > 0
          ? Math.min(contextMaxTokens, baseContextUsedTokens + activeGen.streamedTokens)
          : baseContextUsedTokens + activeGen.streamedTokens
        : baseContextUsedTokens
      : null;
  const rawContextUsedPercent =
    contextUsedTokens !== null && contextMaxTokens !== null && contextMaxTokens > 0
      ? (contextUsedTokens / contextMaxTokens) * 100
      : (input.contextWindow?.usedPercentage ?? null);
  const contextUsedPercent =
    rawContextUsedPercent !== null ? Math.max(0, Math.min(100, rawContextUsedPercent)) : null;
  const effectiveContextUsage: ExtractedTurnUsage = addStreamedContextDelta
    ? {
        ...usage,
        outputTokens: (usage.outputTokens ?? 0) + activeGen.streamedTokens,
      }
    : usage;
  const contextSegments =
    input.contextWindow !== null &&
    contextUsedTokens !== null &&
    contextMaxTokens !== null &&
    contextUsedPercent !== null
      ? computeContextSegments(
          contextUsedTokens,
          contextMaxTokens,
          contextUsedPercent,
          effectiveContextUsage,
          input.contextWindow,
          isTargetLatestTurn,
        )
      : null;

  return {
    runningCount,
    tps,
    ttftSeconds,
    cacheHitPercent,
    turnCostUsd,
    turnCostCurrency,
    contextUsedTokens,
    contextMaxTokens,
    contextUsedPercent,
    contextSegments,
    measuredModel,
  };
}
