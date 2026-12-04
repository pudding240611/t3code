import { useAtomValue } from "@effect/atom-react";
import {
  formatTrustedSubpathsInput,
  parseRemoteWorkspaceTarget,
  parseTrustedSubpathsInput,
} from "@t3tools/client-runtime/state/remote-workspace";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationReadScope,
  RemoteWorkspaceRpcError,
  trustedSubpathsEqual,
  type EnvironmentId,
  type ProjectId,
  type RemoteWorkspaceConfigureInput,
  type RemoteWorkspaceStatus,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { useEnvironmentQuery } from "../../../state/query";
import {
  formatRemoteWorkspaceJobTimestamp,
  remoteWorkspaceBinding,
  remoteWorkspaceUpdate,
} from "../../../state/remote-workspace.logic";
import { remoteWorkspaceEnvironment } from "../../../state/remoteWorkspace";
import { activeEnvironmentTimeZoneAtom, environmentServerConfigsAtom } from "../../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsSection } from "./SettingsSection";

const isRemoteWorkspaceRpcError = Schema.is(RemoteWorkspaceRpcError);

export function RemoteWorkspaceSection(props: {
  readonly environment: SettingsTarget;
  readonly projects: readonly EnvironmentProject[];
  readonly showProjectHint: boolean;
}) {
  const gt = useGT();
  const { environmentId, label } = props.environment;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const readDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const status = useEnvironmentQuery(
    canRead ? remoteWorkspaceEnvironment.status(environmentId) : null,
  );
  const configure = useAtomCommand(remoteWorkspaceEnvironment.configure, {
    reportFailure: false,
    reportDefect: false,
  });
  const setBinding = useAtomCommand(remoteWorkspaceEnvironment.setProjectBinding, {
    reportFailure: false,
    reportDefect: false,
  });
  const canConfigure = useAtomValue(
    remoteWorkspaceEnvironment.configure.permissionAtom(environmentId),
  );
  const canBind = useAtomValue(
    remoteWorkspaceEnvironment.setProjectBinding.permissionAtom(environmentId),
  );
  const [writing, setWriting] = useState(false);
  const inFlight = useRef(false);
  const state = status.error === null && canRead ? status.data : null;
  const runWrite = async (run: () => ReturnType<typeof configure>) => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setWriting(true);
    const result = await run().then(
      (value) => value,
      () => null,
    );
    inFlight.current = false;
    setWriting(false);
    if (result === null) {
      Dialog.alert(gt("Could not save WebCodex settings"), gt("The request failed."));
      return false;
    }
    if (result._tag === "Success") return true;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(
      gt("Could not save WebCodex settings"),
      isRemoteWorkspaceRpcError(failure) ? failure.message : gt("The request failed."),
    );
    return false;
  };

  return (
    <SettingsSection title={gt("WebCodex · {environment}", { environment: label })}>
      {state === null ? (
        <View className="gap-3 p-4">
          <Text accessibilityLiveRegion="polite" className="text-foreground-muted">
            {readDenied
              ? gt("This connection cannot view WebCodex settings.")
              : status.error
                ? gt("Could not load WebCodex settings.")
                : gt("Loading WebCodex settings…")}
          </Text>
          {status.error && canRead ? (
            <Button label={gt("Try again")} onPress={status.refresh} />
          ) : null}
        </View>
      ) : (
        <>
          <RemoteWorkspaceConfig
            key={state.endpoint ?? ""}
            status={state}
            canEdit={canConfigure}
            busy={writing}
            onConfigure={(input) => runWrite(() => configure({ environmentId, input }))}
          />
          {props.showProjectHint ? (
            <Text className="px-4 pb-4 text-foreground-muted" textRole="footnote">
              {gt(
                "Select a project in the filter to manage its WebCodex target and view validation jobs.",
              )}
            </Text>
          ) : null}
          {props.projects.map((project) => (
            <RemoteWorkspaceProject
              key={JSON.stringify([project.id, state.endpoint])}
              project={project}
              status={state}
              canEdit={canBind}
              busy={writing}
              onBind={(target, trustedSubpaths) =>
                runWrite(() =>
                  setBinding({
                    environmentId,
                    input:
                      trustedSubpaths === undefined
                        ? { projectId: project.id, target, expectedOrigin: state.endpoint }
                        : {
                            projectId: project.id,
                            target,
                            expectedOrigin: state.endpoint,
                            trustedSubpaths,
                          },
                  }),
                )
              }
            />
          ))}
        </>
      )}
    </SettingsSection>
  );
}

function RemoteWorkspaceConfig(props: {
  readonly status: RemoteWorkspaceStatus;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly onConfigure: (input: RemoteWorkspaceConfigureInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const [endpointDraft, setEndpointDraft] = useState<string>();
  const [patDraft, setPatDraft] = useState("");
  const { endpoint, patConfigured, configIssue, configured } = props.status;
  const editable = props.canEdit && !props.busy;
  const endpointLabel = gt("WebCodex endpoint");
  const patLabel = gt("WebCodex personal access token");
  const endpointValue = endpointDraft ?? endpoint ?? "";
  const submit = async (input: RemoteWorkspaceConfigureInput) => {
    if (!(await props.onConfigure(input))) return;
    setEndpointDraft(undefined);
    setPatDraft("");
  };

  return (
    <View className="gap-3 p-4">
      <View className="gap-1">
        <Text className="font-t3-medium">
          {configured ? gt("WebCodex configured") : gt("WebCodex unavailable")}
        </Text>
        <Text selectable className="text-foreground-muted">
          {endpoint === null
            ? gt("No WebCodex endpoint")
            : gt("WebCodex endpoint · {endpoint}", { endpoint })}
        </Text>
        <Text className="text-foreground-muted">
          {patConfigured ? gt("Access token saved") : gt("No access token saved")}
        </Text>
        {configIssue === null ? null : (
          <Text className="text-danger-foreground">{configIssue}</Text>
        )}
      </View>
      {props.canEdit ? (
        <>
          <View className="gap-1">
            <Text className="font-t3-medium">{endpointLabel}</Text>
            <AppTextInput
              accessibilityLabel={endpointLabel}
              placeholder="https://webcodex.example.com"
              value={endpointValue}
              onChangeText={setEndpointDraft}
              editable={editable}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
            />
          </View>
          <View className="gap-1">
            <Text className="font-t3-medium">{patLabel}</Text>
            <AppTextInput
              accessibilityLabel={patLabel}
              value={patDraft}
              onChangeText={setPatDraft}
              editable={editable}
              secureTextEntry
              autoCorrect={false}
              autoCapitalize="none"
              autoComplete="off"
              textContentType="none"
              importantForAutofill="no"
              spellCheck={false}
            />
          </View>
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={gt("Save WebCodex settings")}
              tone="primary"
              disabled={
                !editable ||
                endpointValue.trim() === "" ||
                (endpointValue.trim() === endpoint && patDraft.trim() === "")
              }
              onPress={() => {
                const input = remoteWorkspaceUpdate(endpoint, endpointDraft, patDraft);
                if (editable && input !== null) void submit(input);
              }}
            />
            {patConfigured ? (
              <Button
                label={gt("Clear access token")}
                disabled={!editable}
                onPress={() => {
                  if (!editable) return;
                  void props
                    .onConfigure({ action: "update", expectedOrigin: endpoint, pat: null })
                    .then((saved) => {
                      if (saved) setPatDraft("");
                    });
                }}
              />
            ) : null}
            {endpoint !== null || patConfigured || configIssue !== null ? (
              <Button
                label={gt("Revoke WebCodex configuration")}
                tone="danger"
                disabled={!editable}
                onPress={() => {
                  if (!editable) return;
                  Dialog.confirm({
                    title: gt("Revoke WebCodex configuration"),
                    message: gt(
                      "Remove the endpoint, saved access token, and all WebCodex project bindings from this environment?",
                    ),
                    confirmText: gt("Revoke", { $context: "verb, revoke WebCodex configuration" }),
                    destructive: true,
                    onConfirm: () => void submit({ action: "revoke" }),
                  });
                }}
              />
            ) : null}
          </View>
          {props.busy ? (
            <Text accessibilityLiveRegion="polite" className="text-foreground-muted">
              {gt("Saving…")}
            </Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

function RemoteWorkspaceProject(props: {
  readonly project: EnvironmentProject;
  readonly status: RemoteWorkspaceStatus;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly onBind: (
    target: string | null,
    trustedSubpaths?: ReadonlyArray<string>,
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const [targetDraft, setTargetDraft] = useState<string>();
  const [subpathsDraft, setSubpathsDraft] = useState<string>();
  const binding = remoteWorkspaceBinding(props.status, props.project.id);
  const saved = binding?.target ?? null;
  const savedSubpaths = binding?.trustedSubpaths;
  const savedSubpathsText = formatTrustedSubpathsInput(savedSubpaths);
  const target = (targetDraft ?? saved ?? "").trim();
  const parsedSubpaths = parseTrustedSubpathsInput(subpathsDraft ?? savedSubpathsText);
  const subpathsChanged =
    parsedSubpaths !== null && !trustedSubpathsEqual(parsedSubpaths, savedSubpaths);
  const targetLabel = gt("WebCodex target");
  const subpathsLabel = gt("Trusted subdirectories (optional)");
  const canSave =
    !props.busy &&
    parsedSubpaths !== null &&
    (target !== saved || subpathsChanged) &&
    parseRemoteWorkspaceTarget(target) !== null;
  const submit = async (value: string | null) => {
    const nextSubpaths =
      value !== null && parsedSubpaths !== null && subpathsChanged ? parsedSubpaths : undefined;
    if (await props.onBind(value, nextSubpaths)) {
      setTargetDraft(undefined);
      setSubpathsDraft(undefined);
    }
  };

  return (
    <View className="gap-3 border-t border-input-border p-4">
      <View className="gap-1">
        <Text className="font-t3-medium">{props.project.title}</Text>
        <Text selectable className="text-foreground-muted">
          {gt("Local directory · {path}", { path: props.project.workspaceRoot })}
        </Text>
        <Text selectable className="text-foreground-muted">
          {saved === null
            ? gt("No WebCodex target")
            : gt("WebCodex target · {target}", { target: saved })}
        </Text>
        {saved === null ? null : (
          <Text selectable className="text-foreground-muted">
            {savedSubpaths?.length
              ? gt("Trusted subdirectories · {paths}", { paths: savedSubpaths.join(", ") })
              : gt("Entire bound project root")}
          </Text>
        )}
      </View>
      {props.canEdit && props.status.endpoint !== null ? (
        <>
          <AppTextInput
            accessibilityLabel={targetLabel}
            placeholder="agent:<runner>:<project>"
            value={targetDraft ?? saved ?? ""}
            onChangeText={setTargetDraft}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!props.busy}
          />
          <AppTextInput
            accessibilityLabel={subpathsLabel}
            placeholder="packages/app, services/api"
            value={subpathsDraft ?? savedSubpathsText}
            onChangeText={setSubpathsDraft}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!props.busy}
          />
          <Text
            className={parsedSubpaths === null ? "text-danger-foreground" : "text-foreground-muted"}
            textRole="footnote"
          >
            {parsedSubpaths === null
              ? gt(
                  "Enter relative subdirectory paths inside the bound project without leading slashes or parent segments.",
                )
              : gt(
                  "Leave blank to allow the entire bound project root, or list relative directories separated by commas.",
                )}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={gt("Save project binding")}
              tone="primary"
              disabled={!canSave}
              onPress={() => void submit(target)}
            />
            {saved === null ? null : (
              <Button
                label={gt("Unbind project")}
                disabled={props.busy}
                onPress={() => void submit(null)}
              />
            )}
          </View>
        </>
      ) : null}
      {binding?.active && !props.busy ? (
        <RemoteValidationJobs
          key={`${props.status.endpoint}/${saved}`}
          environmentId={props.project.environmentId}
          projectId={props.project.id}
          target={binding.target}
        />
      ) : null}
    </View>
  );
}

function RemoteValidationJobs(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly target: string;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const activeTimeZone = useAtomValue(activeEnvironmentTimeZoneAtom);
  const timeZone = serverConfigs.get(props.environmentId)?.environment.timeZone ?? activeTimeZone;
  const query = useEnvironmentQuery(
    expanded
      ? remoteWorkspaceEnvironment.projectJobs(props.environmentId, props.projectId, props.target)
      : null,
  );
  const result = query.successResult?.value;
  return (
    <View className="gap-2">
      <Button
        label={expanded ? gt("Hide validation jobs") : gt("Show validation jobs")}
        onPress={() => setExpanded(!expanded)}
      />
      {expanded ? (
        <>
          <Button
            label={gt("Refresh validation jobs")}
            disabled={query.isPending}
            onPress={query.refresh}
          />
          <Text accessibilityLiveRegion="polite" className="text-foreground-muted">
            {query.isPending
              ? gt("Loading validation jobs…")
              : query.error
                ? gt("Could not load WebCodex validation jobs.")
                : result?.jobs.length === 0
                  ? gt("No validation jobs")
                  : gt("WebCodex validation jobs")}
          </Text>
          {result?.jobs.map((job) => {
            const jobTime = formatRemoteWorkspaceJobTimestamp(
              job.endedAt ?? job.startedAt ?? job.createdAt,
              timeZone,
            );
            return (
              <View key={job.jobId} className="gap-1 border-t border-input-border pt-2">
                <Text selectable className="font-t3-medium">
                  {job.jobId}
                </Text>
                <Text className="text-foreground-muted">
                  {[job.status, job.action, jobTime].filter(Boolean).join(" · ")}
                </Text>
              </View>
            );
          })}
          {result?.truncated ? (
            <Text className="text-foreground-muted">{gt("WebCodex returned a partial list.")}</Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
