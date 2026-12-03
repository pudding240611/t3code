import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  HttpQuotaResponse,
  UsageLimitSourceError,
  type UsageLimitSourceConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
  type ProviderInstanceId,
  type ProviderDriverKind,
  UsageLimitSourceConfig,
  settingsSecretLiteral,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
  ProviderDriverKind as DriverKind,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { hubHasUnreadRoutes, hubRoutes, matchingUsageLimitHubs } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as HttpClientError from "effect/http/HttpClientError";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import { cliproxyEndpoint, makeCliproxyApi } from "./cliproxyApi.ts";
import { canReadCpaQuota, canReadLinkedQuota } from "./quotaPolicy.ts";
import { makeQuotaSingleFlight } from "./quotaSingleFlight.ts";

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fn("UsageLimitSources.decodeHttpQuotaResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  const text = yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > 1024 * 1024
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "HTTP quota response exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );
  return yield* decodeHttpQuotaJson(text);
});

export class UsageLimitSources extends Context.Service<
  UsageLimitSources,
  {
    readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly currentForWorkflows: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly refresh: Effect.Effect<void>;
    readonly refreshSource: (sourceId: UsageLimitSourceId) => Effect.Effect<void>;
    readonly refreshEndpoint: (endpoint: string) => Effect.Effect<void>;
    readonly consumeResetCredit: (
      input: UsageLimitSourceConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
  }
>()("t3/usage/UsageLimitSources") {}

function sourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label) return config.label;
  const fallback = id.trim() || "Usage limit source";
  try {
    return new URL(config.url).host || fallback;
  } catch {
    return fallback;
  }
}

/**
 * A refused read of one account keeps its last good reading, as provider probes keep their bars
 * (see ServerProviderUsageLimits); a reading with none to keep stays listed as unreadable.
 */
function keepLastGoodReadings(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  return next.map((source) => {
    // Auth file names can be reused, so only the same hub and login may lend a reading.
    const before = previous.find(
      (candidate) => candidate.id === source.id && candidate.endpoint === source.endpoint,
    );
    if (!before) return source;
    if (source.error !== undefined && source.kind === "cliproxy") {
      return { ...source, accounts: before.accounts };
    }
    return {
      ...source,
      accounts: source.accounts.map((account) => {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") return account;
        // Without a listed login, a reused auth file name cannot be told apart from the old one.
        if (account.email === undefined && account.workspaceId === undefined) return account;
        const last = before.accounts.find(
          (candidate) =>
            candidate.id === account.id &&
            candidate.driver === account.driver &&
            // Fingerprinted Antigravity readings omit the listed identity, so they are never lent.
            candidate.usageLimits.credentialFingerprint === undefined &&
            candidate.email === account.email &&
            candidate.workspaceId === account.workspaceId,
        );
        if (!last || last.usageLimits.unavailable) return account;
        // Only the reading is lent; an unread model list stays unknown.
        return { ...last, models: account.models };
      }),
    };
  });
}

const visibleSources = (sources: ReadonlyArray<UsageLimitSourceSnapshot>) =>
  sources.map((source) =>
    source.error !== undefined && source.accounts.length > 0 ? { ...source, accounts: [] } : source,
  );

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const readManagementKey = Effect.fn("UsageLimitSources.readManagementKey")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
  ) {
    if (config.managementKey === SECRET_REDACTED)
      return yield* settingsService.readUsageLimitSourceCredential(id);
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );
  type Generation = { readonly config: UsageLimitSourceConfig; readonly credentialVersion: number };
  const generations = new Map<UsageLimitSourceId, Generation>();
  const sameConfig = (a: UsageLimitSourceConfig, b: UsageLimitSourceConfig | undefined) =>
    b?.enabled === true && Equal.equals(a, b);
  const settingsChanges = yield* settingsService.subscribeQuotaSettings;
  const scope = yield* Scope.Scope;

  const readSource = Effect.fn("UsageLimitSources.readSource")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    isCurrent: Effect.Effect<boolean>,
  ) {
    if (!config.enabled || !(yield* isCurrent)) return undefined;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const url = URL.parse(config.url);
    const endpoint = config.kind === "cliproxy" ? cliproxyEndpoint(config.url) : undefined;
    const base = {
      id,
      kind: config.kind,
      label: sourceLabel(id, config),
      ...(endpoint !== undefined && url ? { origin: url.origin, endpoint } : {}),
      checkedAt,
    } as const;
    const managementKey = yield* readManagementKey(id, config);
    if (!(yield* isCurrent)) return undefined;
    if (config.kind === "http") {
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (
        (typeof config.managementKey !== "string" || config.managementKey === SECRET_REDACTED) &&
        !managementKey
      ) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* http
        .execute(
          managementKey
            ? request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
            : request,
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeHttpQuotaResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("10 seconds"),
          Effect.result,
        );
      return result._tag === "Success"
        ? { ...base, accounts: [], quotaAccounts: result.success.accounts }
        : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
    }
    if (managementKey.length === 0) {
      return { ...base, accounts: [], error: missingManagementKey(config) };
    }
    const accounts = yield* api
      .readAccounts({
        url: config.url,
        managementKey,
        allowedProviders: config.allowedProviders,
        isCurrent,
      })
      .pipe(Effect.result);
    if (accounts._tag === "Failure") {
      yield* Effect.logDebug("usage limit source read failed", { id, cause: accounts.failure });
      return { ...base, accounts: [], error: accounts.failure.detail };
    }
    const { unreadProviders, unreadModels } = accounts.success;
    return {
      ...base,
      accounts: accounts.success.accounts,
      ...(unreadProviders.length > 0 ? { unreadProviders } : {}),
      ...(unreadModels === undefined ? {} : { unreadModels }),
    };
  });

  const publish = Effect.fn("UsageLimitSources.publish")(function* (
    next: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const changed = yield* Ref.modify(stateRef, (previous) =>
      Equal.equals(previous, next) ? [false, previous] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, visibleSources(next));
  });

  const syncGenerations = Effect.fn("UsageLimitSources.syncGenerations")(function* ({
    settings,
    credentialVersion,
  }: Settings.QuotaSettings) {
    const removed = new Set<UsageLimitSourceId>();
    for (const [id, generation] of generations) {
      if (
        sameConfig(generation.config, settings.usageLimitSources[id]) &&
        generation.credentialVersion === credentialVersion(id)
      )
        continue;
      removed.add(id);
      generations.delete(id);
    }
    for (const [rawId, config] of Object.entries(settings.usageLimitSources)) {
      const id = rawId as UsageLimitSourceId;
      if (config.enabled && !generations.has(id))
        generations.set(id, { config, credentialVersion: credentialVersion(id) });
    }
    if (removed.size > 0)
      yield* publish((yield* Ref.get(stateRef)).filter(({ id }) => !removed.has(id)));
  });
  const runRefresh = yield* makeQuotaSingleFlight<object>();
  const redemptionLock = yield* Semaphore.make(1);
  const refreshSlots = yield* Semaphore.make(4);
  const isCurrentGeneration = (id: UsageLimitSourceId, generation: Generation) =>
    settingsService.getQuotaSettings.pipe(
      Effect.map(
        ({ settings, credentialVersion }) =>
          generations.get(id) === generation &&
          generation.credentialVersion === credentialVersion(id) &&
          sameConfig(generation.config, settings.usageLimitSources[id]),
      ),
      Effect.orElseSucceed(() => false),
    );
  const refreshMatching = Effect.fn("UsageLimitSources.refresh")(
    function* (matches: (id: UsageLimitSourceId, config: UsageLimitSourceConfig) => boolean) {
      const targets = yield* settingsService.withQuotaSettingsSnapshot(
        Effect.fnUntraced(function* (settings) {
          yield* syncGenerations(settings);
          return [...generations].filter(([id, generation]) => matches(id, generation.config));
        }),
      );
      yield* Effect.forEach(
        targets,
        ([id, generation]) =>
          runRefresh(
            generation,
            refreshSlots.withPermit(
              Effect.gen(function* () {
                const snapshot = yield* readSource(
                  id,
                  generation.config,
                  isCurrentGeneration(id, generation),
                );
                if (!snapshot) return;
                yield* settingsService
                  .withQuotaSettingsSnapshot(
                    Effect.fnUntraced(function* (current) {
                      yield* syncGenerations(current);
                      if (generations.get(id) !== generation) return;
                      const interval = resolveServerBackgroundActivitySettings(
                        current.settings,
                      ).providerHealthRefreshInterval;
                      const nextAttemptAt = Duration.isPositive(interval)
                        ? DateTime.formatIso(
                            DateTime.makeUnsafe(
                              Date.parse(snapshot.checkedAt) + Duration.toMillis(interval),
                            ),
                          )
                        : undefined;
                      const previous = yield* Ref.get(stateRef);
                      const lastSuccessAt =
                        "error" in snapshot
                          ? previous.find((item) => item.id === id)?.diagnostics?.lastSuccessAt
                          : snapshot.checkedAt;
                      const [next] = keepLastGoodReadings(previous, [
                        {
                          ...snapshot,
                          diagnostics: {
                            ...(lastSuccessAt === undefined ? {} : { lastSuccessAt }),
                            ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
                            ...("error" in snapshot
                              ? { failureStatus: "probeFailed" as const }
                              : {}),
                          },
                        },
                      ]);
                      if (next) {
                        const byId = new Map(previous.map((item) => [item.id, item]));
                        byId.set(id, next);
                        yield* publish(
                          [...generations.keys()].flatMap((key) => {
                            const item = byId.get(key);
                            return item === undefined ? [] : [item];
                          }),
                        );
                      }
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        { concurrency: 4, discard: true },
      );
    },
    Effect.ignoreCause({ log: true }),
  );
  const refresh = refreshMatching(() => true);
  const refreshSource = (sourceId: UsageLimitSourceId) => refreshMatching((id) => id === sourceId);
  const refreshEndpoint = (endpoint: string) =>
    refreshMatching(
      (_, config) =>
        config.kind === "cliproxy" && cliproxyEndpoint(config.url) === endpoint.replace(/\/+$/, ""),
    );

  // A redemption retires earlier refreshes before rechecking the affected hub aliases.
  const consumeResetCredit = Effect.fn("UsageLimitSources.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    const { settings, credentialVersion } = yield* settingsService.getQuotaSettings.pipe(
      Effect.mapError(() => new UsageLimitSourceError({ detail: "Could not read hub settings." })),
    );
    const config = settings.usageLimitSources[input.sourceId];
    if (
      !config?.enabled ||
      config.kind !== "cliproxy" ||
      !canReadCpaQuota(config, DriverKind.make("codex"))
    ) {
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    }
    const version = credentialVersion(input.sourceId);
    const isCurrent = settingsService.getQuotaSettings.pipe(
      Effect.map(
        (current) =>
          sameConfig(config, current.settings.usageLimitSources[input.sourceId]) &&
          current.credentialVersion(input.sourceId) === version,
      ),
      Effect.orElseSucceed(() => false),
    );
    const managementKey = yield* readManagementKey(input.sourceId, config);
    if (managementKey.length === 0) {
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    }
    const endpoint = cliproxyEndpoint(config.url);
    const result = yield* api
      .consume(
        { url: config.url, managementKey, allowedProviders: config.allowedProviders, isCurrent },
        input.accountId,
        input.creditId,
      )
      .pipe(
        Effect.tap((outcome) => {
          if (outcome.outcome !== "reset" && outcome.outcome !== "alreadyRedeemed")
            return Effect.void;
          return settingsService
            .withQuotaSettingsSnapshot(
              Effect.fnUntraced(function* (current) {
                yield* syncGenerations(current);
                if (
                  !sameConfig(config, current.settings.usageLimitSources[input.sourceId]) ||
                  current.credentialVersion(input.sourceId) !== version
                )
                  return;
                for (const [id, generation] of generations) {
                  if (
                    id === input.sourceId ||
                    (endpoint !== undefined &&
                      generation.config.kind === "cliproxy" &&
                      cliproxyEndpoint(generation.config.url) === endpoint)
                  ) {
                    generations.set(id, { ...generation });
                  }
                }
                const previous = yield* Ref.get(stateRef);
                const seat = previous
                  .find(({ id }) => id === input.sourceId)
                  ?.accounts.find(({ id }) => id === input.accountId);
                yield* publish(
                  previous.map((source) =>
                    source.id === input.sourceId ||
                    (endpoint !== undefined && source.endpoint === endpoint)
                      ? {
                          ...source,
                          accounts: source.accounts.map((account) =>
                            account.driver === "codex" &&
                            (seat === undefined ||
                              account.id === input.accountId ||
                              (seat?.workspaceId !== undefined &&
                                seat.workspaceId === account.workspaceId) ||
                              (seat?.email !== undefined && seat.email === account.email))
                              ? {
                                  ...account,
                                  usageLimits: {
                                    checkedAt: account.usageLimits.checkedAt,
                                    windows: [],
                                    unavailable: { reason: "probeFailed" },
                                  },
                                }
                              : account,
                          ),
                        }
                      : source,
                  ),
                );
              }),
            )
            .pipe(Effect.ignore);
        }),
        Effect.uninterruptible,
      );
    if (yield* isCurrent) {
      yield* endpoint === undefined ? refreshSource(input.sourceId) : refreshEndpoint(endpoint);
    }
    return result;
  }, redemptionLock.withPermits(1));

  yield* settingsChanges.pipe(
    Stream.runForEach(
      Effect.fnUntraced(function* () {
        yield* settingsService.withQuotaSettingsSnapshot(syncGenerations).pipe(Effect.ignore);
        const cachedIds = new Set((yield* Ref.get(stateRef)).map(({ id }) => id));
        yield* refreshMatching((id) => !cachedIds.has(id)).pipe(Effect.forkIn(scope));
      }),
    ),
    Effect.forkScoped,
  );

  const interval = settingsService.getQuotaSettings.pipe(
    Effect.map(
      ({ settings }) =>
        resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    ),
    Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
  );
  yield* Effect.forever(
    interval.pipe(
      Effect.flatMap((wait) => Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds")),
      Effect.andThen(interval),
      Effect.flatMap((current) =>
        Duration.isPositive(current)
          ? backgroundPolicy.shouldRunScopeWork({ type: "provider-status" })
          : Effect.succeed(false),
      ),
      Effect.flatMap((shouldRun) => (shouldRun ? refresh : Effect.void)),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  yield* refresh.pipe(Effect.forkScoped);

  const current = settingsService.withQuotaSettingsSnapshot(syncGenerations).pipe(
    Effect.andThen(Ref.get(stateRef)),
    Effect.orElseSucceed(() => []),
  );
  return {
    current: Effect.map(current, visibleSources),
    currentForWorkflows: current,
    consumeResetCredit,
    refresh,
    refreshSource,
    refreshEndpoint,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = visibleSources(yield* current);
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changes,
          );
        }),
      );
    },
  } satisfies UsageLimitSources["Service"];
});

export const layer = Layer.effect(UsageLimitSources, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);

/** A hub returns a usage limit only when every account it routes the model to is spent. */
export function hubPoolResetAt(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  model: string | null,
  now: number,
): string | null {
  if (sources.some((source) => hubHasUnreadRoutes(source, model))) return null;
  let earliest: number | null = null;
  const routes = hubRoutes(sources, driver, model);
  for (const account of sources.flatMap((source) => source.accounts).filter(routes)) {
    // An unread account may be the one still blocked, so its refill is unknown.
    if (account.usageLimits.unavailable) return null;
    const spent = account.usageLimits.windows.flatMap((window) => {
      if (window.usedPercent < 100 || !windowLimitsModel(window, model)) return [];
      const reset = Date.parse(window.resetsAt ?? "");
      return reset <= now ? [] : [reset];
    });
    if (spent.length === 0) return null;
    if (spent.some((reset) => !Number.isFinite(reset))) continue;
    const recoversAt = Math.max(...spent);
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliest));
}

export class UsageLimitResetFallback extends Context.Reference<{
  readonly resetAt: (
    driver: ProviderDriverKind,
    endpoint: string,
    model: string | null,
    instanceId?: ProviderInstanceId,
  ) => Effect.Effect<string | null>;
}>("t3/usage/UsageLimitResetFallback", {
  defaultValue: () => ({ resetAt: () => Effect.succeed(null) }),
}) {}

export const layerResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    const settings = yield* Settings.ServerSettingsService;
    return {
      resetAt: Effect.fn("UsageLimitResetFallback.resetAt")(
        function* (driver, endpoint, model, instanceId) {
          const policyAllows = settings.getQuotaSettings.pipe(
            Effect.map(({ settings: current }) =>
              canReadLinkedQuota(current, driver, endpoint, instanceId),
            ),
            Effect.orElseSucceed(() => false),
          );
          if (!(yield* policyAllows)) return null;
          // Only the hub at the instance's endpoint serves its turns.
          const atEndpoint = Effect.map(sources.current, (current) =>
            matchingUsageLimitHubs(endpoint, current),
          );
          if ((yield* atEndpoint).length === 0) return null;
          // The pool usually ran out after the last poll, so the cached accounts still show room.
          yield* sources.refreshEndpoint(endpoint).pipe(Effect.timeout("5 seconds"), Effect.ignore);
          if (!(yield* policyAllows)) return null;
          return hubPoolResetAt(
            yield* atEndpoint,
            driver,
            model,
            DateTime.toEpochMillis(yield* DateTime.now),
          );
        },
      ),
    };
  }),
);
