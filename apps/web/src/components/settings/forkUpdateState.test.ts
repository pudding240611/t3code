import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { forkUpdateActions, readForkUpdateStatus, type ForkUpdateStatus } from "./forkUpdateState";

const update: ForkUpdateStatus = {
  buildId: 12,
  version: "0.1.13-fork.12",
  currentVersion: "0.1.13-fork.9",
  environmentId: EnvironmentId.make("test"),
  phase: "ready",
};

afterEach(() => vi.unstubAllGlobals());

it("offers a new build once per browser and keeps installation available in settings", () => {
  expect(forkUpdateActions(update, 0, false, 11)).toEqual({ canInstall: true, prompt: true });
  expect(forkUpdateActions(update, 0, false, 12)).toEqual({ canInstall: true, prompt: false });
  expect(forkUpdateActions(update, 0, true, 0)).toEqual({ canInstall: true, prompt: false });
  expect(forkUpdateActions(update, 12, false, 0)).toEqual({ canInstall: false, prompt: false });
});

it("only offers a manual retry for a failed build without a prior manual request", () => {
  const failure = { ...update, phase: "failed" } as const;
  expect(forkUpdateActions(failure, 0, true, 0)).toEqual({ canInstall: true, prompt: false });
  expect(forkUpdateActions(failure, 12, false, 0)).toEqual({ canInstall: false, prompt: false });
  for (const phase of ["current", "installing"] as const) {
    expect(forkUpdateActions({ ...update, phase }, 0, false, 0)).toEqual({
      canInstall: false,
      prompt: false,
    });
  }
});

it("ignores unmanaged SPA responses and invalid manifests", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
    )
    .mockResolvedValueOnce(Response.json({ ...update, buildId: -1 }))
    .mockResolvedValueOnce(Response.json(update));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  expect(await readForkUpdateStatus(signal)).toBeNull();
  expect(await readForkUpdateStatus(signal)).toBeNull();
  expect(await readForkUpdateStatus(signal)).toEqual(update);
  expect(fetch).toHaveBeenCalledWith(
    "/fork-update.json",
    expect.objectContaining({ cache: "no-store", signal }),
  );
});
