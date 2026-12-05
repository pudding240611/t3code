# Syncing with upstream T3 Code

This fork (`pudding240611/t3code`, working branch `personal/remote-workspace`) tracks upstream [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) (`main`).

## Check divergence before syncing

Run the read-only status script to add the `upstream` remote if missing, fetch `upstream/main`, list fork-only commits, and run an in-memory dry-run merge (`git merge-tree --write-tree`) without touching your working tree or branches:

```sh
vp run fork:upstream-status
```

Pass `--no-fetch` to inspect offline or `--json` for structured output.

## Cadence and merge strategy

- **Cadence**: Sync **weekly** (or right after a major upstream fix) so drift stays small and conflict resolution takes minutes instead of hours.
- **Prefer merge over rebase**: This fork carries dozens of substantial commits (WebCodex Hub/proxy, memory, proposals, probation updates, Cloudflare Access, cgroup limits, branding). Rebasing forces re-resolving the same conflicts across dozens of commits and rewrites shared branch history (`personal/remote-workspace`, `build/cli`). Merge `upstream/main` into a fresh sync branch from `personal/remote-workspace` to resolve each conflict once and keep a clean audit trail.

```sh
git fetch --no-tags upstream main
git checkout -b sync/upstream-YYYY-MM-DD personal/remote-workspace
git merge upstream/main
```

After resolving conflicts, run `vp run check:changed` before fast-forwarding or merging back into `personal/remote-workspace`.

## Known conflict hot spots

Expect most conflicts in high-churn integration points where upstream and fork features both wire into core server loops:

- [`apps/server/src/ws.ts`](../../apps/server/src/ws.ts) — RPC/WebSocket route dispatch and session wiring
- [`apps/server/src/orchestration-v2/Orchestrator.ts`](../../apps/server/src/orchestration-v2/Orchestrator.ts) — turn lifecycle, instructions, and provider session orchestration
- [`apps/server/src/serviceLauncher.ts`](../../apps/server/src/serviceLauncher.ts) — boot-service supervision, probation, and rollback logic
- [`apps/server/src/mcp/OrchestratorMcpService.ts`](../../apps/server/src/mcp/OrchestratorMcpService.ts) — built-in MCP tool registration and scoping

## Keeping future merges low-friction

- **Isolate fork features in dedicated modules**: Put new services, schemas, redactors, and UI sections in new files (for example `apps/server/src/workspace/`, `packages/client-runtime/src/connection/cloudflareAccess.ts`) rather than expanding upstream files inline.
- **Keep upstream hooks thin**: Touch upstream integration files (`ws.ts`, `Orchestrator.ts`, `OrchestratorMcpService.ts`, settings panels) only to call into fork modules with minimal diff footprint.
- **Avoid gratuitous formatting or rename churn** in upstream-owned files so Git's 3-way merge stays clean.
