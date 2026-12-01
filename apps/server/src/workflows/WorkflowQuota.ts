import {
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { instanceHubs } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import type { QuotaReading, QuotaSnapshot } from "./workflowQuotaSelection.ts";

export interface QuotaReadOptions {
  readonly instanceIds?: readonly string[];
  readonly refresh?: boolean;
}

export class WorkflowQuota extends Context.Service<
  WorkflowQuota,
  {
    readonly read: (options?: QuotaReadOptions) => Effect.Effect<QuotaSnapshot>;
  }
>()("t3/workflows/WorkflowQuota") {}

export const unavailable = WorkflowQuota.of({
  read: Effect.fn("WorkflowQuota.read")(() => Effect.succeed([])),
});

function compactWindow(window: ServerProviderUsageWindow) {
  const { id, kind, usedPercent, resetsAt, windowDurationMins, modelIds, providerIds } = window;
  return {
    id,
    kind,
    usedPercent,
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
    ...(modelIds === undefined ? {} : { modelIds }),
    ...(providerIds === undefined ? {} : { providerIds }),
  };
}

function reading(limits: ServerProviderUsageLimits | undefined): QuotaReading {
  return {
    checkedAt: limits?.checkedAt ?? null,
    windows: limits?.unavailable ? [] : (limits?.windows.map(compactWindow) ?? []),
    ...resetCredits(limits ? [limits] : []),
  };
}

function resetCredits(limits: readonly ServerProviderUsageLimits[]) {
  const credits = limits.flatMap(({ resetCredits }) => (resetCredits ? [resetCredits] : []));
  if (credits.length === 0) return {};
  const availableCount = credits.reduce((count, credit) => count + credit.availableCount, 0);
  const expiries = credits
    .flatMap(({ availableCount, nextExpiresAt }) =>
      availableCount > 0 && nextExpiresAt !== undefined ? [Date.parse(nextExpiresAt)] : [],
    )
    .filter(Number.isFinite);
  const earliest = Math.min(...expiries);
  return {
    resetCredits: {
      availableCount,
      ...(credits.some(({ options }) => options?.length) ? { scoped: true } : {}),
      ...(Number.isFinite(earliest)
        ? { nextExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(earliest)) }
        : {}),
    },
  };
}

function instanceView(
  provider: ServerProvider,
  sources: readonly UsageLimitSourceSnapshot[],
): QuotaSnapshot[number] {
  const { instanceId, driver, usageLimits } = provider;
  const hubs = instanceHubs(provider, sources);
  if (hubs.length === 0) {
    const native = reading(usageLimits);
    return {
      instanceId,
      driver,
      status: native.windows.length > 0 ? "known" : "unknown",
      ...native,
    };
  }

  const readings = new Map<
    string,
    NonNullable<QuotaSnapshot[number]["pool"]>["readings"][number]
  >();
  const limits: ServerProviderUsageLimits[] = [];
  let latest = -Infinity;
  for (const account of hubs.flatMap((hub) => hub.accounts)) {
    if (account.models?.length === 0) continue;
    const quota = reading(account.usageLimits);
    const compact = {
      driver: account.driver,
      ...quota,
      ...(account.models === undefined ? {} : { models: [...new Set(account.models)].sort() }),
    };
    const key = JSON.stringify(compact);
    readings.set(key, { ...compact, count: (readings.get(key)?.count ?? 0) + 1 });
    limits.push(account.usageLimits);
    if (quota.windows.length > 0) {
      const checkedAt = Date.parse(quota.checkedAt ?? "");
      if (Number.isFinite(checkedAt)) latest = Math.max(latest, checkedAt);
    }
  }
  const unreadModels = [...new Set(hubs.flatMap((hub) => hub.unreadModels ?? []))].sort();
  return {
    instanceId,
    driver,
    status: Number.isFinite(latest) ? "known" : "unknown",
    checkedAt: Number.isFinite(latest) ? DateTime.formatIso(DateTime.makeUnsafe(latest)) : null,
    windows: [],
    ...resetCredits(limits),
    pool: {
      incomplete: hubs.some(
        (hub) =>
          hub.error !== undefined ||
          hub.unreadModels === null ||
          (hub.unreadModels === undefined && !!hub.unreadProviders?.length),
      ),
      ...(unreadModels.length > 0 ? { unreadModels } : {}),
      readings: [...readings.values()],
    },
  };
}

const make = Effect.gen(function* () {
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const lastSuccessfulSources = yield* Ref.make<readonly UsageLimitSourceSnapshot[]>([]);
  const cachedSources = Effect.flatMap(sources.current, (current) =>
    Ref.modify(lastSuccessfulSources, (previous) => {
      const next: UsageLimitSourceSnapshot[] = [];
      const views = current.map((source) => {
        const successful =
          source.error === undefined
            ? source
            : previous.find(
                (prior) => prior.id === source.id && prior.endpoint === source.endpoint,
              );
        if (successful !== undefined) next.push(successful);
        return source.error === undefined || successful === undefined
          ? source
          : { ...source, accounts: successful.accounts };
      });
      return [views, next];
    }),
  );

  const read = Effect.fn("WorkflowQuota.read")(function* (options?: QuotaReadOptions) {
    const ids = options?.instanceIds === undefined ? undefined : new Set(options.instanceIds);
    const selected = (all: readonly ServerProvider[]) =>
      all.filter(
        (provider) => provider.enabled && (ids === undefined || ids.has(provider.instanceId)),
      );
    const cachedProviders = selected(yield* providers.getProviders);
    const before = yield* cachedSources;
    if (options?.refresh === false || (ids !== undefined && cachedProviders.length === 0)) {
      return cachedProviders.map((provider) => instanceView(provider, before));
    }

    const refreshSources =
      ids === undefined || cachedProviders.some(({ auth }) => auth.endpoint !== undefined);
    const refreshProviders =
      ids === undefined
        ? providers.refresh().pipe(Effect.ignoreCause)
        : Effect.forEach(
            cachedProviders,
            ({ instanceId }) => providers.refreshInstance(instanceId).pipe(Effect.ignoreCause),
            { concurrency: 4, discard: true },
          );
    yield* Effect.all(
      [refreshProviders, refreshSources ? sources.refresh.pipe(Effect.ignoreCause) : Effect.void],
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.timeout("10 seconds"), Effect.ignore, Effect.interruptible);

    const current = yield* cachedSources;
    return selected(yield* providers.getProviders).map((provider) =>
      instanceView(provider, current),
    );
  });

  return WorkflowQuota.of({ read });
});

export const layer = Layer.effect(WorkflowQuota, make);
