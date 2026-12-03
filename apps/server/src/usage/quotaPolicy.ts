import {
  ProviderDriverKind,
  type ProviderInstanceId,
  resolveProviderInstanceEnabled,
  resolveProviderQuotaMode,
  type ProviderInstanceConfig,
  type ServerSettings,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts";

const CPA_QUOTA_PROVIDERS = ["codex", "claudeAgent", "grok"].map((kind) =>
  ProviderDriverKind.make(kind),
);

export function resolveQuotaPolicy(
  instance: Pick<ProviderInstanceConfig, "driver" | "quotaMode">,
  enabled: boolean,
  endpoint?: string,
) {
  const mode = resolveProviderQuotaMode(instance.driver, instance.quotaMode, endpoint);
  return {
    mode,
    readNative: enabled && instance.driver !== "antigravity" && mode === "provider_reported",
    readLinked: enabled && instance.driver !== "antigravity" && mode === "linked_source",
  };
}

export function canReadLinkedQuota(
  settings: ServerSettings,
  driver: ProviderDriverKind,
  endpoint: string,
  instanceId?: ProviderInstanceId,
): boolean {
  const instance = instanceId === undefined ? undefined : settings.providerInstances[instanceId];
  if (instanceId !== undefined && instance === undefined && String(instanceId) !== driver)
    return false;
  const config = instance ?? { driver };
  return (
    config.driver === driver &&
    resolveQuotaPolicy(config, resolveProviderInstanceEnabled(config), endpoint).readLinked
  );
}

export function canReadCpaQuota(
  source: { readonly allowedProviders?: UsageLimitSourceConfig["allowedProviders"] },
  driver: ProviderDriverKind,
): boolean {
  return (
    CPA_QUOTA_PROVIDERS.includes(driver) &&
    (source.allowedProviders === undefined || source.allowedProviders.includes(driver))
  );
}
