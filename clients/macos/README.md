# zxcz Code Native macOS Client (`clients/macos/`)

Standalone Rust core + native SwiftUI/AppKit client for zxcz Code, kept strictly outside the root pnpm/vp workspace so upstream merges never conflict while staying locked to `packages/contracts`.

## Workspace Layout

- `crates/t3-wire` — Curated Effect RPC method constants, forward-compatible wire DTOs, and `orchestration.dispatchCommand` builders.
- `crates/t3-proto` — WebSocket JSON RPC transport (`orchestrationProtocol=2`, `frameParts=1` `\u001e` reassembly, automatic per-chunk `Ack`, 15s liveness, raw frame tap).
- `crates/t3-auth` — Descriptor compatibility checks, strict same-origin HTTPS/WSS Cloudflare Access service token handling (`Policy::none()`, 3xx/HTML `CfAccessBlocked`), RFC 8693 `/oauth/token` pairing & DPoP ES256 in-place renewal, and `/api/auth/websocket-ticket/rpc` upgrade signing.
- `crates/t3-sync` — Exact Rust ports of `shellReducer.ts` and `orchestrationV2Projection.ts` (including deduped body restoration and timeline visibility), single-owner reconnect `Supervisor`, proactive DPoP renewal, and 30Hz UI coalescing.
- `crates/t3-cache` — Bundled SQLite WAL cache (`server_profiles`, atomic `shell_snapshots`, LRU-bounded `thread_snapshots`, and local `thread_drafts`; secrets stay in Keychain).
- `crates/t3-client-core` — The sole UniFFI boundary (`T3ClientCore`, `ClientObserver`, typed ViewModel records) exposed to SwiftUI/AppKit.
- `crates/t3c` — Cross-platform protocol debugging CLI (`inspect`, `pair`, `renew`, `probe`, `shell`, `thread`, `send`).
- `tools/dump-wire-schema.ts` — OpenRPC 48-method SHA-256 drift gate (`wire.manifest.json`).
- `tools/gen-reducer-goldens.ts` — TypeScript-to-Rust reducer golden parity fixture generator.

## Commands

```bash
# 1. Contract & reducer parity checks (run from respective workspace packages)
(cd ../../packages/contracts && node ../../clients/macos/tools/dump-wire-schema.ts --check)
(cd ../../packages/client-runtime && node ../../clients/macos/tools/gen-reducer-goldens.ts --check)

# 2. Rust tests (unit + TS-vs-Rust golden parity)
cargo test --workspace

# 3. Generate Swift UniFFI bindings
cargo build -p t3-client-core --lib
cargo run -p t3-client-core --bin uniffi-bindgen -- generate \
  --library target/debug/libt3_client_core.dylib \
  --language swift \
  --out-dir apple/Generated
```
