import "~/index.css";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { ForkUpdates, ForkUpdateSettings } from "./ForkUpdates";

const state = vi.hoisted(() => ({
  environmentId: "fixture-fork",
  canMaintain: true,
  automatic: false,
  save: vi.fn(async () => ({ _tag: "Success" })),
}));

vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  usePrimaryEnvironmentId: () => state.environmentId,
}));
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => state.canMaintain,
}));
vi.mock("../../state/server", async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original<typeof import("../../state/server")>()),
    primaryServerConfigAtom: Atom.make(() => ({
      environment: { environmentId: state.environmentId },
      settings: {
        get forkAutomaticUpdates() {
          return state.automatic;
        },
        forkRequestedBuildId: 0,
      },
    })),
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.save }));

const tree = () => (
  <ForkUpdates enabled>
    <ForkUpdateSettings />
  </ForkUpdates>
);
const candidate = {
  environmentId: "fixture-fork",
  currentVersion: "0.1.13-fork.7",
  version: "0.1.13-fork.8",
  buildId: 8,
  phase: "ready",
};

function setup(automatic = false, canMaintain = true) {
  state.automatic = automatic;
  state.canMaintain = canMaintain;
  const original = globalThis.fetch;
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    input === "/fork-update.json"
      ? Promise.resolve(Response.json(candidate))
      : original(input, init),
  );
  const stub = stubGlobal("fetch", fetch);
  return {
    fetch,
    [Symbol.dispose]() {
      stub[Symbol.dispose]();
      localStorage.removeItem("t3code:fork-update:dismissed:fixture-fork");
      state.save.mockClear();
    },
  };
}

it("defers the popup and can still install the same version from settings", async () => {
  using _fixture = setup();
  await using screen = await render(tree());
  const modal = page.getByRole("alertdialog");
  await expect
    .element(modal.getByRole("heading", { name: "Server update available" }))
    .toBeVisible();
  await modal.getByRole("button", { name: "Later" }).click();
  await expect.element(modal).not.toBeInTheDocument();
  expect(state.save).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Install update" }).click();
  expect(state.save).toHaveBeenCalledWith({
    environmentId: "fixture-fork",
    input: { patch: { forkRequestedBuildId: 8 } },
  });
});

it("shows automatic mode without a popup and lets the user turn it off", async () => {
  using _fixture = setup(true);
  await using screen = await render(tree());
  const toggle = screen.getByRole("switch", { name: "Install server updates automatically" });
  await expect.element(toggle).toBeChecked();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  await toggle.click();
  expect(state.save).toHaveBeenCalledWith({
    environmentId: "fixture-fork",
    input: { patch: { forkAutomaticUpdates: false } },
  });
});

it("skips discovery without maintenance grants", async () => {
  using fixture = setup(false, false);
  await using screen = await render(tree());
  await expect.element(screen.getByRole("switch")).not.toBeInTheDocument();
  expect(fixture.fetch).not.toHaveBeenCalledWith("/fork-update.json", expect.anything());
});
