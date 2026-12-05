// @effect-diagnostics nodeBuiltinImport:off - test fixtures create temp mock binaries and local HTTP servers.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import { NodeServices } from "@effect/platform-node";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";
import { afterEach, describe, expect } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import * as RemoteWorkspace from "./RemoteWorkspace.ts";
import * as WebCodexHub from "./WebCodexHub.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = NodeHttp.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate port"));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function makeMockWebCodexScripts(dir: string) {
  const cliBody = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(1);
const flag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const allFlags = (name) => {
  const out = [];
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === name) out.push(args[i + 1]);
  }
  return out;
};
const requireAdminAuthAndNoUnsupportedFlags = (cmdName) => {
  if (args.includes("--env-file") || args.includes("--json")) {
    console.error("unknown " + cmdName + " flag: --env-file/--json not accepted in webcodex 0.5.1");
    process.exit(2);
  }
  if (process.env.WEBCODEX_TOKEN !== "wc_boot_secret_123456") {
    console.error("missing or invalid WEBCODEX_TOKEN env var");
    process.exit(1);
  }
};
if (args[0] === "server" && args[1] === "init") {
  const envFile = flag("--env-file");
  const dataDir = flag("--data-dir");
  const listen = flag("--listen");
  fs.mkdirSync(path.dirname(envFile), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    envFile,
    "WEBCODEX_ADDR=" + listen + "\\nWEBCODEX_DATA=" + dataDir + "\\nWEBCODEX_TOKEN=wc_boot_secret_123456\\n",
    { mode: 0o600 }
  );
  console.log("initialized");
  process.exit(0);
}
if (args[0] === "users" && args[1] === "create") {
  requireAdminAuthAndNoUnsupportedFlags("users create");
  if (!flag("--username")) {
    console.error("missing --username");
    process.exit(2);
  }
  console.log(JSON.stringify({ ok: true, username: flag("--username") }));
  process.exit(0);
}
if (args[0] === "tokens" && args[1] === "create") {
  requireAdminAuthAndNoUnsupportedFlags("tokens create");
  const scopes = new Set(allFlags("--scope"));
  for (const required of [
    "runtime:read",
    "runner:manage",
    "session:collaborate",
    "project:read",
    "project:write",
    "job:run",
    "browser:read",
    "browser:control",
    "computer:read",
    "computer:control",
    "computer:display_read",
    "computer:pointer_control",
    "computer:clipboard_read",
    "computer:clipboard_write",
    "plugin:inspect",
    "plugin:invoke",
    "mcp:local",
  ]) {
    if (!scopes.has(required)) {
      console.error("missing required scope: " + required);
      process.exit(2);
    }
  }
  console.log(JSON.stringify({ token: "wc_pat_mock_internal_token_987654", token_id: "pat-mock-1", scopes: [...scopes] }));
  process.exit(0);
}
if (args[0] === "tokens" && args[1] === "revoke") {
  requireAdminAuthAndNoUnsupportedFlags("tokens revoke");
  console.log(JSON.stringify({ revoked: flag("--token-id") }));
  process.exit(0);
}
if (args[0] === "pairing" && args[1] === "create") {
  console.log(JSON.stringify({
    pairing_code: "wc_pair_mock_code_abcdef",
    expires_at: "2099-01-01T00:10:00.000Z",
    username: flag("--username") || "t3code"
  }));
  process.exit(0);
}
if (args[0] === "ops" && args[1] === "runners") {
  console.log(JSON.stringify({
    runners: [
      { runner_id: "mac-studio", status: "online", version: "0.5.1", platform: "darwin-arm64", last_seen_at: "2026-12-04T00:00:00Z" },
      { runner_id: "vps-eu", status: "offline", version: "0.5.0", platform: "linux-x64", last_seen_at: "2026-12-03T00:00:00Z" }
    ]
  }));
  process.exit(0);
}
if (args[0] === "ops" && args[1] === "projects") {
  console.log(JSON.stringify({
    projects: [
      { target: "agent:mac-studio:repo-a", name: "Repo A", online: true },
      { target: "agent:vps-eu:repo-b", name: "Repo B", online: false }
    ]
  }));
  process.exit(0);
}
if (args[0] === "runner-tokens" && args[1] === "list") {
  requireAdminAuthAndNoUnsupportedFlags("runner-tokens list");
  if (!flag("--username")) {
    console.error("missing --username");
    process.exit(2);
  }
  console.log(JSON.stringify({
    tokens: [
      { token_id: "rtok-1", client_id: "vps-eu" },
      { token_id: "rtok-2", client_id: "mac-studio" }
    ]
  }));
  process.exit(0);
}
if (args[0] === "runner-tokens" && args[1] === "revoke") {
  requireAdminAuthAndNoUnsupportedFlags("runner-tokens revoke");
  if (!flag("--username")) {
    console.error("missing --username");
    process.exit(2);
  }
  console.log(JSON.stringify({ revoked: flag("--token-id") }));
  process.exit(0);
}
console.error("unexpected args: " + args.join(" "));
process.exit(1);
`;
  const cliScript = `#!/bin/sh\nexec "${process.execPath}" -e '${cliBody.replace(/'/g, "'\\''")}' -- "$@"\n`;

  const serverScript = `#!${process.execPath}
const http = require("node:http");
const addr = process.env.WEBCODEX_ADDR || "127.0.0.1:18420";
const lastColon = addr.lastIndexOf(":");
const host = addr.slice(0, lastColon).replace(/^\\[|\\]$/g, "");
const port = Number(addr.slice(lastColon + 1));
const server = http.createServer((req, res) => {
  if (req.url === "/healthz" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === "/api/runtime/status" && req.method === "GET") {
    res.writeHead(405);
    res.end();
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, host, () => {
  console.log("mock webcodex-server listening with Bearer wc_pat_should_be_redacted");
});
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
`;

  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, "webcodex"), cliScript, { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(dir, "webcodex-server"), serverScript, { mode: 0o755 });
}

describe("WebCodexHub", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn?.();
    }
  });

  it.live(
    "installs from verified SHA256SUMS, initializes 0600 env, starts, provisions PAT, pairs, lists, revokes, and cleans up on shutdown",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const arch = yield* HostProcess.Architecture;
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-webcodex-hub-test-"));
        cleanups.push(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }));

        const pkgDir = NodePath.join(tempDir, "pkg");
        makeMockWebCodexScripts(pkgDir);

        const platformKey = WebCodexHub.webCodexPlatformKey(platform, arch);
        expect(platformKey).toBeDefined();
        const archiveName = `webcodex-v0.5.1-${platformKey}.tar.gz`;
        const archivePath = NodePath.join(tempDir, archiveName);
        NodeChildProcess.execFileSync("tar", [
          "-czf",
          archivePath,
          "-C",
          pkgDir,
          "webcodex",
          "webcodex-server",
        ]);
        const archiveBytes = NodeFS.readFileSync(archivePath);
        const sha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
        const sumsText = `${sha256}  ${archiveName}\n`;

        const releasePort = yield* Effect.promise(() => allocateFreePort());
        const releaseServer = NodeHttp.createServer((req, res) => {
          if (req.url === "/releases/latest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                tag_name: "v0.5.1",
                assets: [
                  {
                    name: archiveName,
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/${archiveName}`,
                  },
                  {
                    name: "SHA256SUMS",
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/SHA256SUMS`,
                  },
                ],
              }),
            );
            return;
          }
          if (req.url === `/assets/${archiveName}`) {
            res.writeHead(200, { "content-type": "application/gzip" });
            res.end(archiveBytes);
            return;
          }
          if (req.url === "/assets/SHA256SUMS") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(sumsText);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => releaseServer.listen(releasePort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => releaseServer.close(() => resolve())));

        const hubPort = yield* Effect.promise(() => allocateFreePort());
        let configuredEndpoint: string | null = null;
        let configuredPatConfigured = false;
        const mockRemoteWorkspace = Layer.succeed(
          RemoteWorkspace.RemoteWorkspace,
          RemoteWorkspace.RemoteWorkspace.of({
            getStatus: () =>
              Effect.succeed({
                configured: configuredEndpoint !== null && configuredPatConfigured,
                endpoint: configuredEndpoint,
                patConfigured: configuredPatConfigured,
                configIssue: null,
                bindings: {},
              }),
            configure: (input) =>
              Effect.sync(() => {
                if (input.action === "update") {
                  if (input.endpoint !== undefined) configuredEndpoint = input.endpoint;
                  if (input.pat !== undefined) configuredPatConfigured = input.pat !== null;
                }
                return {
                  configured: configuredEndpoint !== null && configuredPatConfigured,
                  endpoint: configuredEndpoint,
                  patConfigured: configuredPatConfigured,
                  configIssue: null,
                  bindings: {},
                };
              }),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            bindingStateForProject: () => Effect.succeed({ status: "unbound" }),
            isThreadBound: () => Effect.succeed(false),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(false),
            checkMutationAccess: () => Effect.void,
            resolveFullProxyAccess: () => Effect.die("unused"),
            call: () => Effect.die("unused"),
            getActiveConnection: () => Effect.undefined,
          }),
        );

        const testConfigLayer = ServerConfig.layerTest(tempDir, { prefix: "webcodex-hub-" }).pipe(
          Layer.provide(NodeServices.layer),
        );
        const hubLayer = Layer.effect(
          WebCodexHub.WebCodexHub,
          WebCodexHub.make({
            releasesApiBaseUrl: `http://127.0.0.1:${releasePort}/releases`,
            readyTimeoutMs: 10_000,
            readyPollMs: 50,
            stopGraceMs: 2_000,
            autoStartOnBoot: false,
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              testConfigLayer,
              mockRemoteWorkspace,
              FetchHttpClient.layer,
              NodeServices.layer,
              EffectNodeCrypto.layer,
            ),
          ),
        );

        let spawnedPid: number | null = null;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            const serverCfg = yield* ServerConfig;

            const initial = yield* hub.getStatus();
            expect(initial.state).toBe("not_installed");
            expect(initial.installed).toBe(false);

            const installed = yield* hub.installOrUpgrade();
            expect(installed.installed).toBe(true);
            expect(installed.installedVersion).toBe("0.5.1");
            expect(installed.state).toBe("stopped");

            const started = yield* hub.configure({
              enabled: true,
              useManagedHub: true,
              listenHost: "127.0.0.1",
              port: hubPort,
              runnerAdvertiseUrl: "https://webcodex.example.test",
              username: "alice",
            });
            expect(started.state).toBe("running");
            expect(started.pid).not.toBeNull();
            expect(started.patProvisioned).toBe(true);
            expect(configuredEndpoint).toBe(`http://127.0.0.1:${hubPort}`);
            expect(configuredPatConfigured).toBe(true);
            spawnedPid = started.pid;

            // Verify 0600 permissions on webcodex.env & hub-config.json and 0700 on data dir.
            if (platform !== "win32") {
              const envStat = NodeFS.statSync(
                NodePath.join(serverCfg.stateDir, "webcodex", "webcodex.env"),
              );
              expect(envStat.mode & 0o077).toBe(0);
              const cfgStat = NodeFS.statSync(
                NodePath.join(serverCfg.stateDir, "webcodex", "hub-config.json"),
              );
              expect(cfgStat.mode & 0o077).toBe(0);
              const dataStat = NodeFS.statSync(
                NodePath.join(serverCfg.stateDir, "webcodex", "data"),
              );
              expect(dataStat.mode & 0o077).toBe(0);
            }

            // Verify logs redact tokens.
            const joinedLogs = started.recentLogs.join("\n");
            expect(joinedLogs).not.toContain("wc_pat_should_be_redacted");

            // Verify pairing code creation (no hardcoded TZ=UTC on runner commands).
            const pairing = yield* hub.createPairingCode({ ttlSecs: 300 });
            expect(pairing.pairingCode).toBe("wc_pair_mock_code_abcdef");
            expect(pairing.runnerEndpoint).toBe("https://webcodex.example.test");
            expect(pairing.macCommand).not.toContain("TZ=UTC");
            expect(pairing.linuxCommand).not.toContain("TZ=UTC");
            expect(pairing.macCommand).toContain("wc_pair_mock_code_abcdef");

            // Verify runner & project discovery.
            const inventory = yield* hub.listRunnersAndProjects();
            expect(inventory.runners).toHaveLength(2);
            expect(inventory.runners[0]?.runnerId).toBe("mac-studio");
            expect(inventory.runners[0]?.online).toBe(true);
            expect(inventory.projects).toEqual([
              {
                target: "agent:mac-studio:repo-a",
                runnerId: "mac-studio",
                projectId: "repo-a",
                name: "Repo A",
                online: true,
              },
              {
                target: "agent:vps-eu:repo-b",
                runnerId: "vps-eu",
                projectId: "repo-b",
                name: "Repo B",
                online: false,
              },
            ]);

            // Verify runner token revocation.
            const revoked = yield* hub.revokeRunner({ runnerId: "vps-eu" });
            expect(revoked.revokedCount).toBe(1);

            // Verify restart produces a new live PID and updates hub.pid.
            const pidFilePath = NodePath.join(serverCfg.stateDir, "webcodex", "hub.pid");
            const pidBeforeRestart = JSON.parse(NodeFS.readFileSync(pidFilePath, "utf8")) as {
              pid: number;
            };
            expect(pidBeforeRestart.pid).toBe(spawnedPid);

            const restarted = yield* hub.restart();
            expect(restarted.state).toBe("running");
            expect(restarted.pid).not.toBeNull();
            expect(restarted.pid).not.toBe(spawnedPid);
            spawnedPid = restarted.pid;
            const pidAfterRestart = JSON.parse(NodeFS.readFileSync(pidFilePath, "utf8")) as {
              pid: number;
            };
            expect(pidAfterRestart.pid).toBe(spawnedPid);
          }).pipe(Effect.provide(Layer.mergeAll(hubLayer, testConfigLayer))),
        );

        // Scope finalizer must have cleanly terminated the webcodex-server child (no orphan)
        // and removed hub.pid.
        expect(spawnedPid).not.toBeNull();
        expect(isPidAlive(spawnedPid!)).toBe(false);
        const stateDirEntries = NodeFS.readdirSync(tempDir);
        const stateSubdir = stateDirEntries.find((name) => name.startsWith("webcodex-hub-"));
        if (stateSubdir !== undefined) {
          expect(
            NodeFS.existsSync(NodePath.join(tempDir, stateSubdir, "webcodex", "hub.pid")),
          ).toBe(false);
        }
      }),
  );

  it.live(
    "fails closed without sending credentials when port is occupied by another process, and reclaims verified stale hub.pid",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const arch = yield* HostProcess.Architecture;
        const tempDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "t3-webcodex-port-test-"),
        );
        cleanups.push(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }));

        const pkgDir = NodePath.join(tempDir, "pkg");
        makeMockWebCodexScripts(pkgDir);

        const platformKey = WebCodexHub.webCodexPlatformKey(platform, arch);
        expect(platformKey).toBeDefined();
        const archiveName = `webcodex-v0.5.1-${platformKey}.tar.gz`;
        const archivePath = NodePath.join(tempDir, archiveName);
        NodeChildProcess.execFileSync("tar", [
          "-czf",
          archivePath,
          "-C",
          pkgDir,
          "webcodex",
          "webcodex-server",
        ]);
        const archiveBytes = NodeFS.readFileSync(archivePath);
        const sha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
        const sumsText = `${sha256}  ${archiveName}\n`;

        const releasePort = yield* Effect.promise(() => allocateFreePort());
        const releaseServer = NodeHttp.createServer((req, res) => {
          if (req.url === "/releases/latest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                tag_name: "v0.5.1",
                assets: [
                  {
                    name: archiveName,
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/${archiveName}`,
                  },
                  {
                    name: "SHA256SUMS",
                    browser_download_url: `http://127.0.0.1:${releasePort}/assets/SHA256SUMS`,
                  },
                ],
              }),
            );
            return;
          }
          if (req.url === `/assets/${archiveName}`) {
            res.writeHead(200, { "content-type": "application/gzip" });
            res.end(archiveBytes);
            return;
          }
          if (req.url === "/assets/SHA256SUMS") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(sumsText);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => releaseServer.listen(releasePort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => releaseServer.close(() => resolve())));

        // 1. Start an unrelated listener on a port responding 200 on /healthz and capture Authorization headers.
        const observedAuthHeaders: Array<string | undefined> = [];
        const foreignPort = yield* Effect.promise(() => allocateFreePort());
        const foreignServer = NodeHttp.createServer((req, res) => {
          observedAuthHeaders.push(req.headers.authorization);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => foreignServer.listen(foreignPort, "127.0.0.1", resolve)),
        );
        cleanups.push(() => new Promise<void>((resolve) => foreignServer.close(() => resolve())));

        const mockRemoteWorkspace = Layer.succeed(
          RemoteWorkspace.RemoteWorkspace,
          RemoteWorkspace.RemoteWorkspace.of({
            getStatus: () =>
              Effect.succeed({
                configured: false,
                endpoint: null,
                patConfigured: false,
                configIssue: null,
                bindings: {},
              }),
            configure: () =>
              Effect.succeed({
                configured: true,
                endpoint: `http://127.0.0.1:${foreignPort}`,
                patConfigured: true,
                configIssue: null,
                bindings: {},
              }),
            setProjectBinding: () => Effect.die("unused"),
            listProjectJobs: () => Effect.die("unused"),
            resolveActiveProjectForCwd: () => Effect.undefined,
            callReadOnlyForProject: () => Effect.die("unused"),
            bindingStateForProject: () => Effect.succeed({ status: "unbound" }),
            isThreadBound: () => Effect.succeed(false),
            isThreadRestrictedBound: () => Effect.succeed(false),
            isThreadFullBound: () => Effect.succeed(false),
            checkMutationAccess: () => Effect.void,
            resolveFullProxyAccess: () => Effect.die("unused"),
            call: () => Effect.die("unused"),
            getActiveConnection: () => Effect.undefined,
          }),
        );

        const stateDir = NodePath.join(tempDir, "state");
        const testConfigLayer = ServerConfig.layerTest(tempDir, stateDir).pipe(
          Layer.provide(NodeServices.layer),
        );
        const makeHubLayer = () =>
          Layer.effect(
            WebCodexHub.WebCodexHub,
            WebCodexHub.make({
              releasesApiBaseUrl: `http://127.0.0.1:${releasePort}/releases`,
              readyTimeoutMs: 10_000,
              readyPollMs: 50,
              stopGraceMs: 2_000,
              autoStartOnBoot: false,
            }),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(
                testConfigLayer,
                mockRemoteWorkspace,
                FetchHttpClient.layer,
                NodeServices.layer,
                EffectNodeCrypto.layer,
              ),
            ),
          );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hub = yield* WebCodexHub.WebCodexHub;
            const serverCfg = yield* ServerConfig;
            yield* hub.installOrUpgrade();

            // Must fail loudly when foreign listener owns the port, and never send Authorization header.
            const collisionResult = yield* hub
              .configure({
                enabled: true,
                useManagedHub: true,
                listenHost: "127.0.0.1",
                port: foreignPort,
              })
              .pipe(Effect.result);
            expect(collisionResult._tag).toBe("Failure");
            if (collisionResult._tag === "Failure") {
              expect(collisionResult.failure.detail).toContain("already in use by another process");
            }
            expect(observedAuthHeaders.length).toBeGreaterThan(0);
            expect(observedAuthHeaders.every((header) => header === undefined)).toBe(true);

            // 2. On Linux, simulate an orphaned previous managed Hub with a matching hub.pid on a
            //    free port and verify WebCodexHub reclaims it (verified by /proc cwd, exe, and
            //    listening socket inode) and starts a fresh managed child.
            if (platform === "linux") {
              const stalePort = yield* Effect.promise(() => allocateFreePort());
              const hubRootDir = NodePath.join(serverCfg.stateDir, "webcodex");
              const serverBin = NodePath.join(
                serverCfg.baseDir,
                "tools",
                "webcodex",
                "versions",
                "0.5.1",
                "webcodex-server",
              );
              const orphanChild = NodeChildProcess.spawn(serverBin, [], {
                cwd: hubRootDir,
                env: {
                  ...process.env,
                  WEBCODEX_ADDR: `127.0.0.1:${stalePort}`,
                  WEBCODEX_DATA: NodePath.join(hubRootDir, "data"),
                },
                stdio: ["ignore", "pipe", "ignore"],
              });
              cleanups.push(() => {
                if (orphanChild.pid && isPidAlive(orphanChild.pid)) {
                  try {
                    process.kill(orphanChild.pid, "SIGKILL");
                  } catch {
                    // ignore
                  }
                }
              });
              // Await the mock server's ready banner on stdout instead of polling.
              yield* Effect.promise(
                () =>
                  new Promise<void>((resolve, reject) => {
                    let output = "";
                    orphanChild.stdout?.on("data", (chunk: Buffer) => {
                      output += chunk.toString("utf8");
                      if (output.includes("listening")) {
                        resolve();
                      }
                    });
                    orphanChild.once("error", reject);
                    orphanChild.once("exit", (code) => {
                      if (!output.includes("listening")) {
                        reject(new Error(`orphan mock server exited early (${code ?? "signal"})`));
                      }
                    });
                  }),
              );

              NodeFS.writeFileSync(
                NodePath.join(hubRootDir, "hub.pid"),
                JSON.stringify({
                  pid: orphanChild.pid,
                  cwd: hubRootDir,
                  exe: serverBin,
                  startedAt: "2026-12-04T00:00:00.000Z",
                }),
                { mode: 0o600 },
              );

              const started = yield* hub.configure({
                enabled: true,
                useManagedHub: true,
                listenHost: "127.0.0.1",
                port: stalePort,
              });
              expect(started.state).toBe("running");
              expect(started.pid).not.toBeNull();
              expect(started.pid).not.toBe(orphanChild.pid);
              expect(isPidAlive(orphanChild.pid!)).toBe(false);
            }
          }).pipe(Effect.provide(Layer.mergeAll(makeHubLayer(), testConfigLayer))),
        );
      }),
  );
});
