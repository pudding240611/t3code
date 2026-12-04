---
name: parallel-vp-verify
description: Run targeted vp verification (fmt, lint, unit/browser tests, typecheck, i18n:check) via background subagents in parallel lanes so slow checks never block the primary agent. Use whenever verifying code changes in this repository.
---

# Parallel Background `vp` Verification

Do not block the primary agent turn waiting synchronously on slow `vp test` or `vp run typecheck` loops. Split verification into a fast inline lane and at most two concurrent background subagent lanes so the primary agent can keep coding, reviewing, or preparing commits while checks run.

## Split into lanes

1. **Fast inline lane (~2-5s)** — run in the primary agent right after edits:
   - `vp fmt --write <touched files>`
   - `vp lint <touched ts/tsx files>`
2. **Background Subagent A — Targeted Tests** — launch via `invoke_subagent` (no polling; wait for reactive wakeup only when ready to commit/ship):
   - `vp test run --maxWorkers 1 <affected test files>`
   - For web component edits, include `apps/web/src/reactCompilerCoverage.test.ts` in this lane.
3. **Background Subagent B — Typecheck & i18n** — launch in parallel with Subagent A:
   - `vp run --filter <affected package> typecheck` (one filter per affected workspace package, serially inside this lane)
   - `vp run i18n:check` (whenever user-facing UI copy or translations changed)

## Host resource guardrails

- Never run repo-wide checks (`vp check`, `vp run -r test`, `vp run -r typecheck`).
- Avoid running `vp run check:changed` synchronously on wide diffs where the test step spans dozens of files; fan out targeted test files per package instead.
- Keep at most **2 concurrent heavy verification subagents** (1 test runner with `--maxWorkers 1` + 1 `effect-tsgo` typecheck) to avoid CPU throttling or OOM on 3-4 core hosts.
- Subagents must never edit source files (except explicit `vp fmt --write` when requested), never launch dev servers, never touch `~/.t3/userdata`, and never kill processes by pattern.
- Each verifier returns a concise pass/fail summary with exact commands, exit codes, test counts, and verbatim error lines if anything fails.
