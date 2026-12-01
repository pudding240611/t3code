import { EnvironmentId, NonNegativeInt } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const Status = Schema.Struct({
  environmentId: EnvironmentId,
  currentVersion: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  buildId: NonNegativeInt,
  phase: Schema.Literals(["current", "ready", "installing", "failed"]),
  message: Schema.optionalKey(Schema.String),
});

export type ForkUpdateStatus = typeof Status.Type;
const isStatus = Schema.is(Status);

export async function readForkUpdateStatus(signal: AbortSignal) {
  const response = await fetch("/fork-update.json", {
    signal,
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
  });
  // Installations without the updater can serve the SPA fallback for this path.
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
    return null;
  }
  const status: unknown = await response.json();
  return isStatus(status) ? status : null;
}

export function forkUpdateActions(
  status: ForkUpdateStatus,
  requested: number,
  automatic: boolean,
  dismissed: number,
) {
  const canInstall =
    status.buildId > 0 &&
    requested !== status.buildId &&
    (status.phase === "ready" || status.phase === "failed");
  return {
    canInstall,
    prompt: canInstall && status.phase === "ready" && !automatic && dismissed !== status.buildId,
  };
}
