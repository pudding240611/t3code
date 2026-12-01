import type {
  ProjectId,
  RemoteWorkspaceConfigureInput,
  RemoteWorkspaceStatus,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";

export function remoteWorkspaceBinding(status: RemoteWorkspaceStatus, projectId: ProjectId) {
  const target = Object.hasOwn(status.bindings, projectId) ? status.bindings[projectId] : undefined;
  return target === undefined ? null : { target, active: status.configured };
}

export function remoteWorkspaceUpdate(
  savedEndpoint: string | null,
  endpointDraft: string | undefined,
  patDraft: string,
): RemoteWorkspaceConfigureInput | null {
  const endpoint = endpointDraft?.trim();
  const pat = patDraft.trim();
  if (endpoint === "" || (savedEndpoint === null && endpoint === undefined)) return null;
  const endpointChanged = endpoint !== undefined && endpoint !== savedEndpoint;
  if (!endpointChanged && pat === "") return null;
  return {
    action: "update",
    ...(endpointChanged ? { endpoint } : {}),
    ...(pat === "" ? {} : { expectedOrigin: savedEndpoint, pat: Redacted.make(pat) }),
  };
}
