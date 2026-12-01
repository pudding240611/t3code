import {
  WS_METHODS,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseProjectKey, projectKey } from "./entities.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  selectEnvironmentQueryData,
} from "./runtime.ts";

export function parseRemoteWorkspaceTarget(target: string) {
  const [, runner, project] = /^agent:([\w.-]+):([\w.-]+)$/.exec(target) ?? [];
  return runner === undefined || project === undefined ? null : { runner, project };
}

export function formatRemoteWorkspaceTarget(target: string): string | null {
  const parsed = parseRemoteWorkspaceTarget(target);
  return parsed === null ? null : `${parsed.runner} / ${parsed.project}`;
}

const documentForeground = Atom.make((get) => {
  if (typeof document === "undefined") return true;
  const update = () => get.setSelf(!document.hidden);
  document.addEventListener("visibilitychange", update);
  get.addFinalizer(() => document.removeEventListener("visibilitychange", update));
  return !document.hidden;
});

export function createRemoteWorkspaceEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  foreground = documentForeground,
) {
  const scheduler = createAtomCommandScheduler();
  const statusQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:remote-workspace:status",
    tag: WS_METHODS.remoteWorkspaceGetStatus,
    refreshIntervalMs: 30_000,
    refreshWhile: foreground,
  });
  const status = (environmentId: EnvironmentId) => statusQuery({ environmentId, input: {} });
  const projectTargetAtom = Atom.family((key: string) => {
    const { environmentId, projectId } = parseProjectKey(key);
    return Atom.make((get) => {
      const current = selectEnvironmentQueryData(get(status(environmentId)));
      if (current === null) return null;
      const target = Object.hasOwn(current.bindings, projectId)
        ? current.bindings[projectId]
        : undefined;
      return current.configured && target !== undefined
        ? { kind: "webcodex" as const, target }
        : { kind: "local" as const };
    });
  });
  const jobsRevision = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));
  const jobs = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:remote-workspace:jobs",
    tag: WS_METHODS.remoteWorkspaceListProjectJobs,
    refreshTrigger: ({ environmentId }) => jobsRevision(environmentId),
  });
  const options = {
    scheduler,
    concurrency: {
      mode: "serial" as const,
      key: ({ environmentId }: { readonly environmentId: EnvironmentId }) => environmentId,
    },
    onSettled: (
      { environmentId }: { readonly environmentId: EnvironmentId },
      registry: AtomRegistry.AtomRegistry,
    ) =>
      Effect.sync(() => {
        registry.refresh(status(environmentId));
        registry.update(jobsRevision(environmentId), (revision) => revision + 1);
      }),
  };
  return {
    status,
    projectTarget: (project: ScopedProjectRef) => projectTargetAtom(projectKey(project)),
    projectJobs: (environmentId: EnvironmentId, projectId: ProjectId, expectedTarget: string) =>
      jobs({ environmentId, input: { projectId, expectedTarget } }),
    configure: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:configure",
      tag: WS_METHODS.remoteWorkspaceConfigure,
    }),
    setProjectBinding: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:set-project-binding",
      tag: WS_METHODS.remoteWorkspaceSetProjectBinding,
    }),
  };
}
