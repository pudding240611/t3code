import { useAtomValue } from "@effect/atom-react";
import {
  AuthEnvironmentMaintainScope,
  AuthSettingsWriteScope,
  NonNegativeInt,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { primaryServerConfigAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { forkUpdateActions, readForkUpdateStatus, type ForkUpdateStatus } from "./forkUpdateState";

type Controls = {
  status: ForkUpdateStatus;
  automatic: boolean;
  requested: number;
  canInstall: boolean;
  saving: boolean;
  install: () => void;
  setAutomatic: (enabled: boolean) => void;
};

const ControlsContext = createContext<Controls | null>(null);

export function ForkUpdates({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const environmentId = usePrimaryEnvironmentId();
  const canMaintain = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  // Keep the app subtree mounted across reconnects and grant changes.
  return (
    <ManagedUpdates environmentId={enabled && canMaintain && canWrite ? environmentId : null}>
      {children}
    </ManagedUpdates>
  );
}

function ManagedUpdates({
  environmentId,
  children,
}: {
  environmentId: EnvironmentId | null;
  children: ReactNode;
}) {
  const gt = useGT();
  const config = useAtomValue(primaryServerConfigAtom);
  const persist = useAtomCommand(serverEnvironment.updateSettings);
  const [status, setStatus] = useState<ForkUpdateStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [dismissed, setDismissed] = useLocalStorage(
    `t3code:fork-update:dismissed:${environmentId}`,
    0,
    NonNegativeInt,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the updater's atomically replaced status file and refreshes when a suspended tab returns
  useEffect(() => {
    if (!environmentId) return;
    const controller = new AbortController();
    let pending = false;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      const result = await readForkUpdateStatus(signal).catch(() => null);
      if (!controller.signal.aborted) setStatus(result);
      pending = false;
    }
    void refresh();
    const timer = window.setInterval(refresh, 30_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [environmentId]);

  const settings =
    config && config.environment.environmentId === environmentId ? config.settings : null;
  const managed = status !== null && status.environmentId === environmentId && settings !== null;
  const automatic = settings?.forkAutomaticUpdates ?? false;
  const requested = settings?.forkRequestedBuildId ?? 0;
  const actions = managed ? forkUpdateActions(status, requested, automatic, dismissed) : null;
  const save = async (
    patch: { forkAutomaticUpdates: boolean } | { forkRequestedBuildId: number },
  ) => {
    if (!managed || !environmentId || saving) return;
    setSaving(true);
    const result = await persist({ environmentId, input: { patch } });
    setSaving(false);
    if (result._tag === "Success" && "forkRequestedBuildId" in patch)
      setDismissed(patch.forkRequestedBuildId);
  };
  const install = () => {
    if (status && actions?.canInstall) void save({ forkRequestedBuildId: status.buildId });
  };
  const controls =
    managed && actions
      ? {
          status,
          automatic,
          requested,
          canInstall: actions.canInstall,
          saving,
          install,
          setAutomatic: (enabled: boolean) => void save({ forkAutomaticUpdates: enabled }),
        }
      : null;

  return (
    <ControlsContext value={controls}>
      {children}
      {status && actions?.prompt ? (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setDismissed(status.buildId);
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>{gt("Server update available")}</AlertDialogTitle>
              <AlertDialogDescription>
                {gt(
                  "Update this server from {current} to {version}? Installing will restart the server and interrupt active agents.",
                  {
                    current: status.currentVersion,
                    version: status.version,
                  },
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <Button
                variant="outline"
                disabled={saving}
                onClick={() => setDismissed(status.buildId)}
              >
                {gt("Later")}
              </Button>
              <Button disabled={saving} onClick={install}>
                {gt("Install update")}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </ControlsContext>
  );
}

export function ForkUpdateSettings() {
  const gt = useGT();
  const controls = useContext(ControlsContext);
  const scope = useOptionalSettingsScope()?.scope;
  if (!controls) return null;
  const { status, automatic, requested, canInstall, saving, install, setAutomatic } = controls;
  if (
    scope &&
    scope.kind !== "all" &&
    !(scope.kind === "environment" && scope.environmentId === status.environmentId)
  )
    return null;

  const detail =
    status.phase === "failed"
      ? gt("Update to {version} failed.", { version: status.version })
      : status.phase === "installing"
        ? gt("Installing {version}…", { version: status.version })
        : status.phase === "ready" && requested === status.buildId
          ? gt("Installation requested for {version}.", { version: status.version })
          : status.phase === "ready"
            ? gt("Version {version} is available. Installing will restart this server.", {
                version: status.version,
              })
            : gt("This server is up to date.");
  return (
    <SettingsSection id="fork-updates" title={gt("Server updates")}>
      <SettingsRow
        title={gt("Install server updates automatically")}
        description={gt(
          "When enabled, this server installs new builds when agents are idle, even if your browser is closed. When disabled, you’ll be asked before installing.",
        )}
        control={
          <Switch
            checked={automatic}
            disabled={saving}
            onCheckedChange={setAutomatic}
            aria-label={gt("Install server updates automatically")}
          />
        }
      />
      <SettingsRow
        title={gt("Installed version: {version}", { version: status.currentVersion })}
        description={detail}
        status={status.phase === "failed" ? status.message : undefined}
        control={
          canInstall ? (
            <Button variant="outline" size="sm" disabled={saving} onClick={install}>
              {gt("Install update")}
            </Button>
          ) : undefined
        }
      />
    </SettingsSection>
  );
}
