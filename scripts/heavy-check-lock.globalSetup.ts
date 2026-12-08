// Vitest global setup for Playwright-backed browser tests: queue behind other worktrees' heavy checks.
import { acquireHeavyCheckLock } from "./lib/heavy-check-lock.ts";

export default async function setup() {
  const release = await acquireHeavyCheckLock("browser tests");
  return release;
}
