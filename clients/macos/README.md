# zxcz Code Native macOS Client (`clients/macos`)

Independent Cargo workspace for the lightweight native macOS client (**Rust Core + SwiftUI/AppKit via UniFFI**). Kept outside root pnpm/vp globs so upstream `t3code` merges produce zero conflicts while staying locked to `packages/contracts` at the same commit.

## Phase 0 Crates

- `crates/t3-wire`: Curated ~48-method wire DTOs with lenient `Unknown` fallbacks and Effect Schema serde conventions.
- `crates/t3-proto`: Effect RPC WebSocket client (`RpcSerialization.layerJson`), `\u001e` `frameParts=1` reassembly, automatic per-chunk `Ack` backpressure, 15s liveness watchdog, and raw frame recording tap.
- `crates/t3-auth`: Environment descriptor gate (`orchestrationProtocolVersion == 2`), RFC 8693 `/oauth/token` pairing & in-place DPoP renewal, RFC 9449 ES256/P-256 `DpopSigner` trait, `/api/auth/websocket-ticket/rpc` (+ 404 fallback), and strict same-origin Cloudflare Access headers with redirect refusal.
- `crates/t3c`: Linux/macOS protocol CLI (`inspect`, `pair`, `renew`, `probe`, `shell`, `thread`, `send`) for live server verification and frame-corpus recording.
- `tools/dump-wire-schema.ts` + `tools/wire.manifest.json`: OpenRPC 1.3.2 contract drift gate (run from `packages/contracts` with `--check`).

## Quick Commands

```bash
# Run Rust unit tests
cd clients/macos && cargo test --workspace

# Check OpenRPC wire drift against packages/contracts
(cd packages/contracts && node ../../clients/macos/tools/dump-wire-schema.ts --check)

# Build CLI
cd clients/macos && cargo build -p t3c
```
