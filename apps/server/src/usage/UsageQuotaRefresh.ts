import type { ProviderInstanceId, UsageLimitSourceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { UsageLimitSources } from "./UsageLimitSources.ts";
import { canReadLinkedQuota } from "./quotaPolicy.ts";
import { makeQuotaSingleFlight } from "./quotaSingleFlight.ts";

export const make = Effect.gen(function* () {
  const providers = yield* ProviderRegistry;
  const sources = yield* UsageLimitSources;
  const settings = yield* ServerSettingsService;
  const singleFlight = yield* makeQuotaSingleFlight<string>();
  let previous: unknown;
  let generation = 0;

  return Effect.fn("UsageQuotaRefresh.refresh")(function* (scope: {
    readonly sourceId?: UsageLimitSourceId | undefined;
    readonly providerInstanceId?: ProviderInstanceId | undefined;
  }) {
    const current = yield* settings.getQuotaSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (current === undefined) return;
    const snapshots = yield* providers.getProviders;
    const basis = {
      instances: current.settings.providerInstances,
      sourceVersions: Object.keys(current.settings.usageLimitSources).map((id) =>
        current.credentialVersion(id),
      ),
      sources: current.settings.usageLimitSources,
      routes: snapshots.map(({ instanceId, auth }) => [
        instanceId,
        auth.endpoint,
        auth.email,
        auth.workspaceId,
        auth.profileId,
      ]),
    };
    if (!Equal.equals(previous, basis)) {
      generation += 1;
      previous = basis;
    }
    if (scope.sourceId !== undefined) {
      return yield* singleFlight(
        `${generation}:source:${scope.sourceId}`,
        sources.refreshSource(scope.sourceId),
      );
    }
    const instanceId = scope.providerInstanceId;
    if (instanceId === undefined) {
      return yield* singleFlight(
        `${generation}:environment`,
        Effect.all([sources.refresh, providers.refreshUsageLimits()], {
          concurrency: 2,
          discard: true,
        }),
      );
    }
    const provider = snapshots.find((row) => row.instanceId === instanceId);
    const endpoint = provider?.auth.endpoint;
    const refresh =
      provider?.enabled &&
      endpoint &&
      canReadLinkedQuota(current.settings, provider.driver, endpoint, instanceId)
        ? sources.refreshEndpoint(endpoint)
        : providers.refreshUsageLimits(instanceId);
    yield* singleFlight(`${generation}:instance:${instanceId}`, refresh);
  });
});
