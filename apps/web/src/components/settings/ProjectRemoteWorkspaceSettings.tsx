import { useAtomValue } from "@effect/atom-react";
import {
  formatRemoteWorkspaceTarget,
  formatTrustedSubpathsInput,
  parseRemoteWorkspaceTarget,
  parseTrustedSubpathsInput,
} from "@t3tools/client-runtime/state/remote-workspace";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  RemoteWorkspaceRpcError,
  trustedSubpathsEqual,
  type EnvironmentId,
  type RemoteWorkspaceConfigureInput,
  type RemoteWorkspaceStatus,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironmentQuery } from "../../state/query";
import { remoteWorkspaceEnvironment } from "../../state/remoteWorkspace";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ProjectRemoteWorkspaceJobs } from "./ProjectRemoteWorkspaceJobs";
import { SecretInput } from "./SecretInput";
import { remoteWorkspaceConfigUpdate } from "./ProjectRemoteWorkspaceSettings.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const isRemoteWorkspaceRpcError = Schema.is(RemoteWorkspaceRpcError);

export function ProjectRemoteWorkspaceSettings({
  members,
}: {
  members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const gt = useGT();
  const byEnvironment = new Map<EnvironmentId, SidebarProjectGroupMember[]>();
  for (const member of members) {
    if (member.isScratch) continue;
    const checkouts = byEnvironment.get(member.environmentId);
    if (checkouts) checkouts.push(member);
    else byEnvironment.set(member.environmentId, [member]);
  }
  if (byEnvironment.size === 0) return null;
  return (
    <SettingsSection id="project-remote-workspace" title={gt("WebCodex remote workspace")}>
      {[...byEnvironment].map(([environmentId, checkouts]) => (
        <RemoteWorkspaceEnvironmentSettings
          key={environmentId}
          environmentId={environmentId}
          checkouts={checkouts}
          showEnvironment={byEnvironment.size > 1}
        />
      ))}
    </SettingsSection>
  );
}

function RemoteWorkspaceEnvironmentSettings({
  environmentId,
  checkouts,
  showEnvironment,
}: {
  environmentId: EnvironmentId;
  checkouts: ReadonlyArray<SidebarProjectGroupMember>;
  showEnvironment: boolean;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const readDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const statusQuery = useEnvironmentQuery(
    canRead ? remoteWorkspaceEnvironment.status(environmentId) : null,
  );
  const [configurationFailure, setConfigurationFailure] = useState<string | null>(null);
  const status = statusQuery.data;
  return (
    <div className="space-y-4 px-3 py-4 sm:px-4">
      {showEnvironment ? (
        <h3 className="break-all text-sm font-semibold">
          {checkouts[0]?.environmentLabel ?? environmentId}
        </h3>
      ) : null}
      {readDenied ? (
        <p className="text-sm text-muted-foreground">
          <T>This connection cannot read WebCodex workspace settings.</T>
        </p>
      ) : statusQuery.error !== null ? (
        <SettingsRow
          title={gt("Could not load WebCodex workspace settings")}
          control={
            <Button size="xs" variant="outline" onClick={statusQuery.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      ) : status === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Loading WebCodex workspace settings…</T>
        </p>
      ) : (
        <>
          {checkouts.map((member) => {
            const target = Object.hasOwn(status.bindings, member.id)
              ? (status.bindings[member.id] ?? null)
              : null;
            const trustedSubpaths = Object.hasOwn(status.trustedSubpaths ?? {}, member.id)
              ? status.trustedSubpaths?.[member.id]
              : undefined;
            return (
              <WorkspaceBinding
                key={JSON.stringify([member.physicalProjectKey, status.endpoint])}
                member={member}
                target={target}
                trustedSubpaths={trustedSubpaths}
                configured={status.configured}
                endpoint={status.endpoint}
                refreshing={statusQuery.isPending}
                showCheckout={showEnvironment || checkouts.length > 1}
              />
            );
          })}
          <WorkspaceConfiguration
            key={status.endpoint ?? ""}
            environmentId={environmentId}
            status={status}
            refreshing={statusQuery.isPending}
            onFailure={setConfigurationFailure}
          />
          {configurationFailure === null ? null : (
            <p role="alert" className="text-sm text-destructive-foreground">
              {configurationFailure}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function WorkspaceBinding({
  member,
  target,
  trustedSubpaths,
  configured,
  endpoint,
  refreshing,
  showCheckout,
}: {
  member: SidebarProjectGroupMember;
  target: string | null;
  trustedSubpaths: ReadonlyArray<string> | undefined;
  configured: boolean;
  endpoint: string | null;
  refreshing: boolean;
  showCheckout: boolean;
}) {
  const gt = useGT();
  const { environmentId, id: projectId } = member;
  const canEdit = useAtomValue(
    remoteWorkspaceEnvironment.setProjectBinding.permissionAtom(environmentId),
  );
  const bind = useAtomCommand(remoteWorkspaceEnvironment.setProjectBinding, {
    reportFailure: false,
    reportDefect: false,
  });
  const targetId = useId();
  const subpathsId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [subpathsDraft, setSubpathsDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const input = (draft ?? target ?? "").trim();
  const savedSubpathsText = formatTrustedSubpathsInput(trustedSubpaths);
  const parsedSubpaths = parseTrustedSubpathsInput(subpathsDraft ?? savedSubpathsText);
  const subpathsChanged =
    parsedSubpaths !== null && !trustedSubpathsEqual(parsedSubpaths, trustedSubpaths);
  const active = configured && target !== null;
  const canRun = canEdit && !busy && !refreshing;
  const canSave =
    canRun &&
    endpoint !== null &&
    parsedSubpaths !== null &&
    (input !== target || subpathsChanged) &&
    parseRemoteWorkspaceTarget(input) !== null;

  async function save(next: string | null) {
    if (!canRun) return;
    if (next !== null && parsedSubpaths === null) return;
    const bindingInput =
      next !== null && parsedSubpaths !== null && subpathsChanged
        ? { projectId, target: next, expectedOrigin: endpoint, trustedSubpaths: parsedSubpaths }
        : { projectId, target: next, expectedOrigin: endpoint };
    setBusy(true);
    setFailure(null);
    const result = await bind({
      environmentId,
      input: bindingInput,
    });
    setBusy(false);
    if (result._tag === "Success") {
      setDraft(null);
      setSubpathsDraft(null);
    } else {
      const error = squashAtomCommandFailure(result);
      setFailure(
        isRemoteWorkspaceRpcError(error)
          ? error.message
          : gt("Could not update the WebCodex target."),
      );
    }
  }

  return (
    <div className="min-w-0 space-y-2">
      {showCheckout ? (
        <h4 className="break-all text-sm font-medium">{member.workspaceRoot}</h4>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Badge variant={active ? "info" : "secondary"} size="sm">
          {active ? gt("WebCodex workspace") : gt("Local directory")}
        </Badge>
        {!active && !showCheckout ? (
          <code className="break-all text-xs text-muted-foreground">{member.workspaceRoot}</code>
        ) : null}
      </div>
      {target !== null ? (
        <div className="space-y-1 text-xs text-muted-foreground">
          {!active ? (
            <p>
              <T>
                The saved WebCodex target will take effect when the server configuration is ready.
              </T>
            </p>
          ) : null}
          <p className="break-all">{formatRemoteWorkspaceTarget(target)}</p>
          <code className="break-all">{target}</code>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
            <dt>
              <T>Trusted subdirectories</T>
            </dt>
            <dd className="break-all">
              {trustedSubpaths?.length
                ? trustedSubpaths.join(", ")
                : gt("Entire bound project root")}
            </dd>
          </dl>
        </div>
      ) : null}
      {canEdit ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSave) void save(input);
          }}
        >
          <label htmlFor={targetId} className="block text-sm font-medium">
            <T>WebCodex target</T>
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-40 flex-1">
              <Input
                id={targetId}
                size="sm"
                autoComplete="off"
                spellCheck={false}
                placeholder="agent:<runner>:<project>"
                value={draft ?? target ?? ""}
                disabled={!canRun || endpoint === null}
                onChange={(event) => setDraft(event.currentTarget.value)}
              />
            </div>
            <Button size="sm" type="submit" disabled={!canSave}>
              <T>Save target</T>
            </Button>
            {target !== null ? (
              <Button
                size="sm"
                type="button"
                variant="outline"
                disabled={!canRun}
                onClick={() => void save(null)}
              >
                <T>Unbind target</T>
              </Button>
            ) : null}
          </div>
          <div className="space-y-1">
            <label htmlFor={subpathsId} className="block text-xs font-medium">
              <T>Trusted subdirectories (optional)</T>
            </label>
            <Input
              id={subpathsId}
              size="sm"
              autoComplete="off"
              spellCheck={false}
              placeholder="packages/app, services/api"
              value={subpathsDraft ?? savedSubpathsText}
              disabled={!canRun || endpoint === null}
              aria-invalid={parsedSubpaths === null}
              onChange={(event) => setSubpathsDraft(event.currentTarget.value)}
            />
            <p
              className={
                parsedSubpaths === null
                  ? "text-xs text-destructive-foreground"
                  : "text-xs text-muted-foreground"
              }
            >
              {parsedSubpaths === null ? (
                <T>
                  Enter relative subdirectory paths inside the bound project without leading slashes
                  or parent segments.
                </T>
              ) : (
                <T>
                  Leave blank to allow the entire bound project root, or list relative directories
                  separated by commas.
                </T>
              )}
            </p>
          </div>
          {endpoint === null ? (
            <p className="text-xs text-muted-foreground">
              <T>Save the WebCodex endpoint before binding a target.</T>
            </p>
          ) : null}
        </form>
      ) : null}
      {failure ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {failure}
        </p>
      ) : null}
      {active ? (
        <ProjectRemoteWorkspaceJobs
          environmentId={environmentId}
          projectId={projectId}
          target={target}
        />
      ) : null}
    </div>
  );
}

function WorkspaceConfiguration({
  environmentId,
  status,
  refreshing,
  onFailure,
}: {
  environmentId: EnvironmentId;
  status: RemoteWorkspaceStatus;
  refreshing: boolean;
  onFailure: (message: string | null) => void;
}) {
  const gt = useGT();
  const canEdit = useAtomValue(remoteWorkspaceEnvironment.configure.permissionAtom(environmentId));
  const configure = useAtomCommand(remoteWorkspaceEnvironment.configure, {
    reportFailure: false,
    reportDefect: false,
  });
  const endpointId = useId();
  const patId = useId();
  const [endpointDraft, setEndpointDraft] = useState<string | null>(null);
  const [patDraft, setPatDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const endpoint = endpointDraft ?? status.endpoint ?? "";
  const trimmedEndpoint = endpoint.trim();
  const changed =
    trimmedEndpoint !== "" && (trimmedEndpoint !== status.endpoint || patDraft.trim() !== "");
  const canRun = canEdit && !busy && !refreshing;
  const canClearPat = status.patConfigured || status.configIssue !== null;

  async function save(input: RemoteWorkspaceConfigureInput) {
    if (!canRun) return;
    setBusy(true);
    onFailure(null);
    setPatDraft("");
    const result = await configure({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") {
      setEndpointDraft(null);
    } else {
      const error = squashAtomCommandFailure(result);
      onFailure(
        isRemoteWorkspaceRpcError(error)
          ? error.message
          : gt("Could not update the WebCodex server configuration."),
      );
    }
  }

  return (
    <div className="space-y-2 border-t border-border/60 pt-4">
      <h3 className="text-sm font-semibold">
        <T>WebCodex server configuration</T>
      </h3>
      <p className="text-xs text-muted-foreground">
        <T>This configuration applies to every project on this server.</T>
      </p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <dt className="text-muted-foreground">
          <T>WebCodex endpoint origin</T>
        </dt>
        <dd className="break-all">{status.endpoint ?? gt("Not set")}</dd>
        <dt className="text-muted-foreground">
          <T>Personal access token</T>
        </dt>
        <dd>{status.patConfigured ? gt("Configured") : gt("Not set")}</dd>
      </dl>
      {status.configIssue !== null ? (
        <p role="status" className="text-sm text-warning-foreground">
          {status.configIssue}
        </p>
      ) : null}
      {canEdit ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            const update = remoteWorkspaceConfigUpdate(status.endpoint, endpoint, patDraft);
            if (update !== null) void save(update);
          }}
        >
          <div className="grid items-end gap-2 sm:grid-cols-2">
            <div className="min-w-0 space-y-1">
              <label htmlFor={endpointId} className="block text-xs font-medium">
                <T>WebCodex endpoint URL</T>
              </label>
              <Input
                id={endpointId}
                size="sm"
                inputMode="url"
                value={endpoint}
                disabled={!canRun}
                onChange={(event) => setEndpointDraft(event.currentTarget.value)}
              />
            </div>
            <div className="min-w-0 space-y-1">
              <label htmlFor={patId} className="block text-xs font-medium">
                <T>New WebCodex personal access token</T>
              </label>
              <SecretInput
                id={patId}
                size="sm"
                configured={status.patConfigured}
                value={patDraft}
                disabled={!canRun}
                onChange={(event) => setPatDraft(event.currentTarget.value)}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" type="submit" disabled={!canRun || !changed}>
              <T>Save WebCodex configuration</T>
            </Button>
            {canClearPat ? (
              <Button
                size="sm"
                type="button"
                variant="outline"
                disabled={!canRun}
                onClick={() =>
                  void save({ action: "update", expectedOrigin: status.endpoint, pat: null })
                }
              >
                <T>Clear token</T>
              </Button>
            ) : null}
            {status.endpoint !== null || canClearPat ? (
              <Button
                size="sm"
                type="button"
                variant="destructive-outline"
                disabled={!canRun}
                onClick={() => setConfirmRevoke(true)}
              >
                <T>Revoke WebCodex configuration</T>
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}
      <AlertDialog open={confirmRevoke && canEdit} onOpenChange={setConfirmRevoke}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Revoke WebCodex configuration?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This removes the endpoint, token, and all WebCodex project bindings on this server.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canRun}
              onClick={() => {
                setConfirmRevoke(false);
                void save({ action: "revoke" });
              }}
            >
              <T>Revoke configuration</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
