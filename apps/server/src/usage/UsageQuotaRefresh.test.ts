import { expect, it } from "@effect/vitest";
import { UsageLimitSourceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";
import * as UsageQuotaRefresh from "./UsageQuotaRefresh.ts";

it.effect("shares the environment refresh and releases a new configuration generation", () =>
  Effect.gen(function* () {
    const sourceId = UsageLimitSourceId.make("hub");
    const config = {
      kind: "http",
      enabled: true,
      url: "https://quota.test",
      managementKey: "",
    } as const;
    const started = yield* Deferred.make<void>();
    const completedNewRun = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let calls = 0;
    yield* Effect.gen(function* () {
      const refresh = yield* UsageQuotaRefresh.make;
      const first = yield* refresh({}).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const second = yield* refresh({}).pipe(Effect.forkChild({ startImmediately: true }));
      expect(calls).toBe(1);
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ usageLimitSources: { [sourceId]: config } });
      const third = yield* refresh({}).pipe(Effect.forkChild);
      yield* Deferred.await(completedNewRun);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.joinAll([first, second, third]);
      expect(calls).toBe(2);
    }).pipe(
      Effect.provide([
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          refreshUsageLimits: () => Effect.void,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          refresh: Effect.gen(function* () {
            calls += 1;
            if (calls > 1) return yield* Deferred.succeed(completedNewRun, undefined);
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }).pipe(Effect.asVoid),
        }),
      ]),
    );
  }).pipe(Effect.provide(ServerSettings.layerTest())),
);
