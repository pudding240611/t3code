import { describe, expect, it } from "vite-plus/test";
import {
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ContextWindowSnapshot } from "./contextWindow.ts";
import { deriveTurnTelemetry } from "./turnTelemetry.ts";

const t = (iso: string) => DateTime.makeUnsafe(iso);

describe("deriveTurnTelemetry", () => {
  it("computes running count, TTFT, live speed, cache hit %, cost, and scaled segments", () => {
    const runId = RunId.make("run-1");
    const attemptId = RunAttemptId.make("attempt-1");
    const providerThreadId = ProviderThreadId.make("pt-1");
    const providerTurnId = ProviderTurnId.make("turn-1");

    const contextWindow: ContextWindowSnapshot = {
      usedTokens: 130_000,
      totalProcessedTokens: null,
      maxTokens: 512_000,
      remainingTokens: 382_000,
      usedPercentage: (130_000 / 512_000) * 100,
      remainingPercentage: 100 - (130_000 / 512_000) * 100,
      inputTokens: 120_000,
      cachedInputTokens: 117_360,
      outputTokens: 1_460,
      reasoningOutputTokens: 300,
      lastUsedTokens: null,
      lastInputTokens: null,
      lastCachedInputTokens: null,
      lastOutputTokens: null,
      lastReasoningOutputTokens: null,
      toolUses: null,
      durationMs: null,
      compactsAutomatically: true,
      autoCompactThreshold: null,
      cost: null,
      updatedAt: "2026-12-01T10:00:17.200Z",
    };

    const telemetry = deriveTurnTelemetry({
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "completed",
          providerThreadId,
          activeAttemptId: attemptId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
          requestedAt: t("2026-12-01T10:00:00.000Z"),
          startedAt: t("2026-12-01T10:00:00.000Z"),
          workStartedAt: t("2026-12-01T10:00:00.000Z"),
          completedAt: t("2026-12-01T10:00:17.200Z"),
        },
      ],
      providerTurns: [
        {
          id: providerTurnId,
          providerThreadId,
          nodeId: NodeId.make("node-1"),
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: t("2026-12-01T10:00:00.000Z"),
          completedAt: t("2026-12-01T10:00:17.200Z"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 120_000,
            cachedInputTokens: 117_360,
            outputTokens: 1_460,
            reasoningTokens: 300,
            models: ["gpt-5.4"],
          },
        },
      ],
      visibleTurnItems: [
        {
          item: {
            id: TurnItemId.make("item-msg"),
            threadId: ThreadId.make("thread-1"),
            runId,
            nodeId: null,
            providerThreadId,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            type: "assistant_message",
            status: "completed",
            title: null,
            messageId: "msg-1" as never,
            streaming: false,
            startedAt: t("2026-12-01T10:00:07.200Z"),
            completedAt: t("2026-12-01T10:00:17.200Z"),
          },
        },
      ],
      subagents: [],
      contextWindow,
      activeProviderThreadId: providerThreadId,
    });

    expect(telemetry.runningCount).toBe(0);
    expect(telemetry.ttftSeconds).toBeCloseTo(7.2, 2);
    expect(telemetry.tps).toBeCloseTo(146, 1);
    expect(telemetry.cacheHitPercent).toBeCloseTo(97.8, 1);
    expect(telemetry.turnCostUsd).toBeGreaterThan(0.04);
    expect(telemetry.turnCostCurrency).toBe("USD");
    expect(telemetry.contextUsedPercent).toBeCloseTo(25.39, 1);

    const seg = telemetry.contextSegments!;
    const sum =
      seg.cachedPct +
      seg.cacheCreationPct +
      seg.uncachedPct +
      seg.outputPct +
      seg.reasoningPct +
      seg.otherPct;
    expect(sum).toBeCloseTo(telemetry.contextUsedPercent!, 4);
    expect(seg.cachedPct).toBeGreaterThan(20);
  });

  it("counts active runs and subagents and keeps previous completed stats until queued turn emits", () => {
    const completedRunId = RunId.make("run-1");
    const activeRunId = RunId.make("run-2");
    const completedAttempt = RunAttemptId.make("attempt-1");
    const activeAttempt = RunAttemptId.make("attempt-2");
    const providerThreadId = ProviderThreadId.make("pt-1");

    const telemetry = deriveTurnTelemetry({
      runs: [
        {
          id: completedRunId,
          ordinal: 1,
          status: "completed",
          providerThreadId,
          activeAttemptId: completedAttempt,
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          },
          requestedAt: t("2026-12-01T10:00:00.000Z"),
          startedAt: t("2026-12-01T10:00:00.000Z"),
          workStartedAt: t("2026-12-01T10:00:00.000Z"),
          completedAt: t("2026-12-01T10:00:05.000Z"),
        },
        {
          id: activeRunId,
          ordinal: 2,
          status: "preparing",
          providerThreadId,
          activeAttemptId: activeAttempt,
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          },
          requestedAt: t("2026-12-01T10:01:00.000Z"),
          startedAt: null,
          completedAt: null,
        },
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("turn-1"),
          providerThreadId,
          nodeId: NodeId.make("node-1"),
          runAttemptId: completedAttempt,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: t("2026-12-01T10:00:00.000Z"),
          completedAt: t("2026-12-01T10:00:05.000Z"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 1_000,
            cachedInputTokens: 500,
            outputTokens: 500,
          },
        },
      ],
      visibleTurnItems: [],
      subagents: [
        { id: NodeId.make("sub-1"), status: "running" },
        { id: NodeId.make("sub-2"), status: "completed" },
      ],
      contextWindow: null,
      priceOverrides: {
        "claude-sonnet-4-6": {
          inputCostPerMillionTokens: 10,
          outputCostPerMillionTokens: 20,
          cacheReadCostPerMillionTokens: 1,
        },
      },
    });

    expect(telemetry.runningCount).toBe(2);
    expect(telemetry.tps).toBeCloseTo(100, 1);
    expect(telemetry.cacheHitPercent).toBeCloseTo(50, 1);
    // 500 * $10/1M + 500 * $1/1M + 500 * $20/1M = 0.005 + 0.0005 + 0.01 = 0.0155
    expect(telemetry.turnCostUsd).toBeCloseTo(0.0155, 5);
  });

  it("ignores approval items for TTFT, prefers provider cost over fallback estimates, and clamps context segments", () => {
    const runId = RunId.make("run-approve");
    const attemptId = RunAttemptId.make("attempt-approve");
    const providerThreadId = ProviderThreadId.make("pt-approve");
    const providerTurnId = ProviderTurnId.make("turn-approve");

    const telemetry = deriveTurnTelemetry({
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "completed",
          providerThreadId,
          activeAttemptId: attemptId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
          },
          requestedAt: t("2026-12-01T10:00:00.000Z"),
          startedAt: t("2026-12-01T10:00:00.000Z"),
          workStartedAt: t("2026-12-01T10:00:00.000Z"),
          completedAt: t("2026-12-01T10:00:10.000Z"),
        },
      ],
      providerTurns: [
        {
          id: providerTurnId,
          providerThreadId,
          nodeId: NodeId.make("node-approve"),
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: t("2026-12-01T10:00:00.000Z"),
          completedAt: t("2026-12-01T10:00:10.000Z"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 150,
            cachedInputTokens: 50,
            outputTokens: 50,
            models: ["gpt-5.4"],
          },
        },
      ],
      visibleTurnItems: [
        {
          item: {
            id: TurnItemId.make("item-approval"),
            threadId: ThreadId.make("thread-approve"),
            runId,
            nodeId: null,
            providerThreadId,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "approval_request",
            status: "completed",
            title: null,
            requestId: "req-1" as never,
            requestKind: "command",
            startedAt: t("2026-12-01T10:00:01.000Z"),
            completedAt: t("2026-12-01T10:00:02.000Z"),
            updatedAt: t("2026-12-01T10:00:02.000Z"),
          },
        },
        {
          item: {
            id: TurnItemId.make("item-msg"),
            threadId: ThreadId.make("thread-approve"),
            runId,
            nodeId: null,
            providerThreadId,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            type: "assistant_message",
            status: "completed",
            title: null,
            messageId: "msg-approve" as never,
            streaming: false,
            startedAt: t("2026-12-01T10:00:05.000Z"),
            completedAt: t("2026-12-01T10:00:10.000Z"),
          },
        },
      ],
      subagents: [],
      contextWindow: {
        usedTokens: 200,
        totalProcessedTokens: null,
        maxTokens: 100,
        remainingTokens: 0,
        usedPercentage: 100,
        remainingPercentage: 0,
        inputTokens: 150,
        cachedInputTokens: 50,
        outputTokens: 50,
        reasoningOutputTokens: 0,
        lastUsedTokens: null,
        lastInputTokens: null,
        lastCachedInputTokens: null,
        lastOutputTokens: null,
        lastReasoningOutputTokens: null,
        toolUses: null,
        durationMs: null,
        compactsAutomatically: false,
        autoCompactThreshold: null,
        cost: { amount: 0.123, currency: "USD" },
        updatedAt: "2026-12-01T10:00:10.000Z",
      },
      activeProviderThreadId: providerThreadId,
    });

    expect(telemetry.ttftSeconds).toBeCloseTo(5, 2);
    expect(telemetry.turnCostUsd).toBeCloseTo(0.123, 5);
    const seg = telemetry.contextSegments!;
    const sum =
      seg.cachedPct +
      seg.cacheCreationPct +
      seg.uncachedPct +
      seg.outputPct +
      seg.reasoningPct +
      seg.otherPct;
    expect(sum).toBeCloseTo(100, 4);
  });

  it("ignores never-executed settled runs and orders executed runs by workStartedAt", () => {
    const providerThreadId = ProviderThreadId.make("pt-order");
    const olderOrdinalRun = RunId.make("run-ordinal-2-later-work");
    const earlierWorkRun = RunId.make("run-ordinal-3-earlier-work");
    const cancelledQueuedRun = RunId.make("run-ordinal-4-never-started");
    const olderAttempt = RunAttemptId.make("attempt-older-ordinal");
    const earlierAttempt = RunAttemptId.make("attempt-earlier-work");

    const telemetry = deriveTurnTelemetry({
      runs: [
        {
          id: cancelledQueuedRun,
          ordinal: 4,
          status: "cancelled",
          providerThreadId,
          activeAttemptId: null,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          requestedAt: t("2026-12-01T10:05:00.000Z"),
          startedAt: null,
          completedAt: t("2026-12-01T10:05:01.000Z"),
        },
        {
          id: olderOrdinalRun,
          ordinal: 2,
          status: "completed",
          providerThreadId,
          activeAttemptId: olderAttempt,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          requestedAt: t("2026-12-01T10:00:00.000Z"),
          startedAt: t("2026-12-01T10:00:00.000Z"),
          workStartedAt: t("2026-12-01T10:02:00.000Z"),
          completedAt: t("2026-12-01T10:02:10.000Z"),
        },
        {
          id: earlierWorkRun,
          ordinal: 3,
          status: "completed",
          providerThreadId,
          activeAttemptId: earlierAttempt,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          requestedAt: t("2026-12-01T10:00:30.000Z"),
          startedAt: t("2026-12-01T10:01:00.000Z"),
          workStartedAt: t("2026-12-01T10:01:00.000Z"),
          completedAt: t("2026-12-01T10:01:10.000Z"),
        },
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("turn-earlier-work"),
          providerThreadId,
          nodeId: NodeId.make("node-3"),
          runAttemptId: earlierAttempt,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: t("2026-12-01T10:01:00.000Z"),
          completedAt: t("2026-12-01T10:01:10.000Z"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 1_000,
            outputTokens: 100,
            models: ["gpt-5.4"],
          },
        },
        {
          id: ProviderTurnId.make("turn-later-work"),
          providerThreadId,
          nodeId: NodeId.make("node-2"),
          runAttemptId: olderAttempt,
          nativeTurnRef: null,
          ordinal: 2,
          status: "completed",
          startedAt: t("2026-12-01T10:02:00.000Z"),
          completedAt: t("2026-12-01T10:02:10.000Z"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 2_000,
            outputTokens: 500,
            models: ["gpt-5.4"],
          },
        },
      ],
      visibleTurnItems: [],
      subagents: [],
      contextWindow: null,
    });

    // 500 tokens over 10s = 50 tok/s (from olderOrdinalRun, which started work later than ordinal 3).
    expect(telemetry.tps).toBeCloseTo(50, 1);
  });

  it("carries forward previous completed usage metrics while an active turn streams before reporting counters", () => {
    const providerThreadId = ProviderThreadId.make("pt-live-fallback");
    const completedRunId = RunId.make("run-completed");
    const activeRunId = RunId.make("run-active");
    const completedAttempt = RunAttemptId.make("attempt-completed");
    const activeAttempt = RunAttemptId.make("attempt-active");
    const completedTurnId = ProviderTurnId.make("turn-completed");
    const activeTurnId = ProviderTurnId.make("turn-active");

    const telemetry = deriveTurnTelemetry({
      runs: [
        {
          id: completedRunId,
          ordinal: 1,
          status: "completed",
          providerThreadId,
          activeAttemptId: completedAttempt,
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity_a2"),
            model: "gemini-4-neon",
          },
          requestedAt: t("2026-12-04T02:24:54.000Z"),
          startedAt: t("2026-12-04T02:24:54.000Z"),
          workStartedAt: t("2026-12-04T02:24:54.000Z"),
          completedAt: t("2026-12-04T02:25:54.000Z"),
        },
        {
          id: activeRunId,
          ordinal: 2,
          status: "running",
          providerThreadId,
          activeAttemptId: activeAttempt,
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity_a2"),
            model: "gemini-4-neon",
          },
          requestedAt: t("2026-12-04T03:05:16.000Z"),
          startedAt: t("2026-12-04T03:05:16.000Z"),
          workStartedAt: t("2026-12-04T03:05:16.000Z"),
          completedAt: null,
        },
      ],
      providerTurns: [
        {
          id: completedTurnId,
          providerThreadId,
          nodeId: NodeId.make("node-1"),
          runAttemptId: completedAttempt,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: t("2026-12-04T02:24:54.000Z"),
          completedAt: t("2026-12-04T02:25:54.000Z"),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 6_000_000,
            cachedInputTokens: 5_940_000,
            outputTokens: 6_000,
          },
        },
        {
          id: activeTurnId,
          providerThreadId,
          nodeId: NodeId.make("node-2"),
          runAttemptId: activeAttempt,
          nativeTurnRef: null,
          ordinal: 2,
          status: "running",
          startedAt: t("2026-12-04T03:05:16.000Z"),
          completedAt: null,
        },
      ],
      visibleTurnItems: [
        {
          item: {
            id: TurnItemId.make("item-live"),
            threadId: ThreadId.make("thread-live"),
            runId: activeRunId,
            nodeId: null,
            providerThreadId,
            providerTurnId: activeTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "assistant_message",
            status: "running",
            title: null,
            messageId: "msg-live" as never,
            streaming: true,
            startedAt: t("2026-12-04T03:05:22.700Z"),
            completedAt: null,
          },
        },
      ],
      subagents: [],
      contextWindow: null,
      activeProviderThreadId: providerThreadId,
      // Simulate minute-truncated nowMs earlier than turnStartMs.
      nowMs: Date.parse("2026-12-04T03:05:00.000Z"),
    });

    expect(telemetry.runningCount).toBe(1);
    expect(telemetry.ttftSeconds).toBeCloseTo(6.7, 1);
    expect(telemetry.tps).toBeCloseTo(100, 1);
    expect(telemetry.cacheHitPercent).toBeCloseTo(99, 1);
    expect(telemetry.turnCostUsd).not.toBeNull();
    expect(telemetry.measuredModel).toBe("gemini-4-neon");
  });

  it("derives runningCount, TTFT, and usage fallback on provider-native subagent threads without runs", () => {
    const providerThreadId = ProviderThreadId.make("pt-native-subagent");
    const completedTurnId = ProviderTurnId.make("sub-turn-1");
    const activeTurnId = ProviderTurnId.make("sub-turn-2");

    const telemetry = deriveTurnTelemetry({
      runs: [],
      providerTurns: [
        {
          id: completedTurnId,
          providerThreadId,
          nodeId: NodeId.make("sub-node-1"),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: t("2026-12-03T04:16:07.000Z"),
          completedAt: t("2026-12-03T04:17:07.000Z"),
          model: "gpt-6.2-sol",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 1_800_000,
            cachedInputTokens: 1_710_000,
            outputTokens: 3_600,
            models: ["gpt-6.2-sol"],
          },
        },
        {
          id: activeTurnId,
          providerThreadId,
          nodeId: NodeId.make("sub-node-2"),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 2,
          status: "running",
          startedAt: t("2026-12-03T04:20:18.000Z"),
          completedAt: null,
          model: "gpt-6.2-sol",
        },
      ],
      visibleTurnItems: [
        {
          item: {
            id: TurnItemId.make("sub-item-1"),
            threadId: ThreadId.make("thread:subagent:native"),
            runId: null,
            nodeId: null,
            providerThreadId,
            providerTurnId: activeTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "assistant_message",
            status: "running",
            title: null,
            messageId: "sub-msg-1" as never,
            streaming: true,
            startedAt: t("2026-12-03T04:20:21.500Z"),
            completedAt: null,
          },
        },
      ],
      subagents: [],
      contextWindow: null,
      activeProviderThreadId: providerThreadId,
    });

    expect(telemetry.runningCount).toBe(1);
    expect(telemetry.ttftSeconds).toBeCloseTo(3.5, 1);
    expect(telemetry.tps).toBeCloseTo(60, 1);
    expect(telemetry.cacheHitPercent).toBeCloseTo(95, 1);
    expect(telemetry.turnCostUsd).not.toBeNull();
    expect(telemetry.measuredModel).toBe("gpt-6.2-sol");
  });

  it("estimates live streaming TPS and advances context tokens from streamedTurnItems before turn completion", () => {
    const providerThreadId = ProviderThreadId.make("pt-stream");
    const completedRunId = RunId.make("run-prev");
    const activeRunId = RunId.make("run-live");
    const completedAttempt = RunAttemptId.make("attempt-prev");
    const activeAttempt = RunAttemptId.make("attempt-live");
    const completedTurnId = ProviderTurnId.make("turn-prev");
    const activeTurnId = ProviderTurnId.make("turn-live");

    const baseInput = {
      runs: [
        {
          id: completedRunId,
          ordinal: 1,
          status: "completed" as const,
          providerThreadId,
          activeAttemptId: completedAttempt,
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          requestedAt: t("2026-12-04T05:00:00.000Z"),
          startedAt: t("2026-12-04T05:00:00.000Z"),
          workStartedAt: t("2026-12-04T05:00:00.000Z"),
          completedAt: t("2026-12-04T05:02:00.000Z"),
        },
        {
          id: activeRunId,
          ordinal: 2,
          status: "running" as const,
          providerThreadId,
          activeAttemptId: activeAttempt,
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          requestedAt: t("2026-12-04T05:05:00.000Z"),
          startedAt: t("2026-12-04T05:05:00.000Z"),
          workStartedAt: t("2026-12-04T05:05:00.000Z"),
          completedAt: null,
        },
      ],
      providerTurns: [
        {
          id: completedTurnId,
          providerThreadId,
          nodeId: NodeId.make("node-prev"),
          runAttemptId: completedAttempt,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed" as const,
          startedAt: t("2026-12-04T05:00:00.000Z"),
          completedAt: t("2026-12-04T05:02:00.000Z"),
          model: "gemini-4-neon",
          turnTokenUsage: {
            usageScope: "main_agent" as const,
            usageStatus: "complete" as const,
            hasSubagents: false,
            inputTokens: 200_000,
            cachedInputTokens: 190_000,
            outputTokens: 480,
            models: ["gemini-4-neon"],
          },
        },
        {
          id: activeTurnId,
          providerThreadId,
          nodeId: NodeId.make("node-live"),
          runAttemptId: activeAttempt,
          nativeTurnRef: null,
          ordinal: 2,
          status: "running" as const,
          startedAt: t("2026-12-04T05:05:00.000Z"),
          completedAt: null,
          model: "gemini-4-neon",
        },
      ],
      visibleTurnItems: [
        {
          item: {
            id: TurnItemId.make("item-live-msg"),
            threadId: ThreadId.make("thread-live"),
            runId: activeRunId,
            nodeId: null,
            providerThreadId,
            providerTurnId: activeTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "assistant_message" as const,
            status: "running" as const,
            title: null,
            messageId: "msg-live" as never,
            streaming: true,
            startedAt: t("2026-12-04T05:05:02.000Z"),
            completedAt: null,
          },
        },
      ],
      subagents: [],
      contextWindow: {
        usedTokens: 200_000,
        totalProcessedTokens: null,
        maxTokens: 1_000_000,
        remainingTokens: 800_000,
        usedPercentage: 20,
        remainingPercentage: 80,
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        reasoningOutputTokens: null,
        lastUsedTokens: null,
        lastInputTokens: null,
        lastCachedInputTokens: null,
        lastOutputTokens: null,
        lastReasoningOutputTokens: null,
        toolUses: null,
        durationMs: null,
        compactsAutomatically: true,
        autoCompactThreshold: null,
        cost: null,
        updatedAt: "2026-12-04T05:02:00.000Z",
      },
      activeProviderThreadId: providerThreadId,
    };

    // 400 ASCII chars (~100 tokens) streamed over 2s -> ~50 tok/s (NOT frozen at previous turn's 4 tok/s).
    const firstSample = deriveTurnTelemetry({
      ...baseInput,
      streamedTurnItems: [
        {
          ...baseInput.visibleTurnItems[0]!.item,
          text: "a".repeat(400),
          updatedAt: t("2026-12-04T05:05:04.000Z"),
        },
      ],
      nowMs: Date.parse("2026-12-04T05:05:04.000Z"),
    });

    // 1200 ASCII chars (~300 tokens) streamed over 4s -> ~75 tok/s; context window advances too.
    const secondSample = deriveTurnTelemetry({
      ...baseInput,
      streamedTurnItems: [
        {
          ...baseInput.visibleTurnItems[0]!.item,
          text: "a".repeat(1_200),
          updatedAt: t("2026-12-04T05:05:06.000Z"),
        },
      ],
      nowMs: Date.parse("2026-12-04T05:05:06.000Z"),
    });

    expect(firstSample.tps).toBeCloseTo(50, 0);
    expect(secondSample.tps).toBeCloseTo(75, 0);
    expect(secondSample.contextUsedTokens).toBe(200_300);
    expect(secondSample.cacheHitPercent).toBeCloseTo(95, 1);
  });

  it("excludes tool execution wait durations when calculating completed multi-tool turn TPS", () => {
    const providerThreadId = ProviderThreadId.make("pt-tools");
    const runId = RunId.make("run-tools");
    const attemptId = RunAttemptId.make("attempt-tools");
    const turnId = ProviderTurnId.make("turn-tools");

    const telemetry = deriveTurnTelemetry({
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "completed",
          providerThreadId,
          activeAttemptId: attemptId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          requestedAt: t("2026-12-04T05:00:00.000Z"),
          startedAt: t("2026-12-04T05:00:00.000Z"),
          workStartedAt: t("2026-12-04T05:00:00.000Z"),
          completedAt: t("2026-12-04T05:02:20.000Z"),
        },
      ],
      providerTurns: [
        {
          id: turnId,
          providerThreadId,
          nodeId: NodeId.make("node-tools"),
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: t("2026-12-04T05:00:00.000Z"),
          completedAt: t("2026-12-04T05:02:20.000Z"),
          model: "gemini-4-neon",
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 300_000,
            cachedInputTokens: 285_000,
            outputTokens: 600,
            models: ["gemini-4-neon"],
          },
        },
      ],
      visibleTurnItems: [
        {
          item: {
            id: TurnItemId.make("item-reason"),
            threadId: ThreadId.make("thread-tools"),
            runId,
            nodeId: null,
            providerThreadId,
            providerTurnId: turnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "reasoning",
            status: "completed",
            title: null,
            streaming: false,
            startedAt: t("2026-12-04T05:00:05.000Z"),
            completedAt: t("2026-12-04T05:00:09.000Z"),
          },
        },
        {
          item: {
            id: TurnItemId.make("item-cmd"),
            threadId: ThreadId.make("thread-tools"),
            runId,
            nodeId: null,
            providerThreadId,
            providerTurnId: turnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            type: "command_execution",
            status: "completed",
            title: "Run tests",
            input: "vp test",
            exitCode: 0,
            startedAt: t("2026-12-04T05:00:10.000Z"),
            completedAt: t("2026-12-04T05:02:10.000Z"),
            updatedAt: t("2026-12-04T05:02:10.000Z"),
          },
        },
        {
          item: {
            id: TurnItemId.make("item-reply"),
            threadId: ThreadId.make("thread-tools"),
            runId,
            nodeId: null,
            providerThreadId,
            providerTurnId: turnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 3,
            type: "assistant_message",
            status: "completed",
            title: null,
            messageId: "msg-tools" as never,
            streaming: false,
            startedAt: t("2026-12-04T05:02:14.000Z"),
            completedAt: t("2026-12-04T05:02:20.000Z"),
          },
        },
      ],
      subagents: [],
      contextWindow: null,
      activeProviderThreadId: providerThreadId,
    });

    // 4s reasoning + 6s reply = 10s actual model generation (excluding 120s tool wait) -> 60 tok/s.
    expect(telemetry.tps).toBeCloseTo(60, 1);
  });

  it("ticks live waiting TTFT while a thread's active turn has not emitted its first token yet", () => {
    const providerThreadId = ProviderThreadId.make("pt-ttft");
    const runId = RunId.make("run-ttft");
    const attemptId = RunAttemptId.make("attempt-ttft");
    const turnId = ProviderTurnId.make("turn-ttft");

    const telemetry = deriveTurnTelemetry({
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "running",
          providerThreadId,
          activeAttemptId: attemptId,
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          requestedAt: t("2026-12-04T05:10:00.000Z"),
          startedAt: t("2026-12-04T05:10:00.000Z"),
          workStartedAt: t("2026-12-04T05:10:00.000Z"),
          completedAt: null,
        },
      ],
      providerTurns: [
        {
          id: turnId,
          providerThreadId,
          nodeId: NodeId.make("node-ttft"),
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: t("2026-12-04T05:10:00.000Z"),
          completedAt: null,
          model: "gemini-4-neon",
        },
      ],
      visibleTurnItems: [],
      subagents: [],
      contextWindow: null,
      activeProviderThreadId: providerThreadId,
      nowMs: Date.parse("2026-12-04T05:10:03.400Z"),
    });

    expect(telemetry.runningCount).toBe(1);
    expect(telemetry.ttftSeconds).toBeCloseTo(3.4, 1);
  });
});
