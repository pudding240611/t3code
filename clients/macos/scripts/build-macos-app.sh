#!/usr/bin/env bash
set -euo pipefail

# Builds the standalone native macOS app bundle (`dist/zxczCode.app`) on Apple Silicon macOS.
# Requires: Rust toolchain (`cargo`), Xcode / Command Line Tools (`swift`). Zero Apple Developer account needed.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
APPLE_DIR="$MACOS_ROOT/apple"
DIST_DIR="$MACOS_ROOT/dist"
APP_BUNDLE="$DIST_DIR/zxczCode.app"
APP_VERSION="${APP_VERSION:-0.1.0-alpha.2}"
APP_BUILD="${APP_BUILD:-2}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: build-macos-app.sh must be run on macOS (Darwin)." >&2
  exit 1
fi

echo "==> 1. Building Rust staticlib + cdylib (release)"
cd "$MACOS_ROOT"
cargo build --release -p t3-client-core --lib

echo "==> 2. Generating Swift UniFFI bindings"
GEN_TMP="$(mktemp -d)"
trap 'rm -rf "$GEN_TMP"' EXIT
cargo run -p t3-client-core --bin uniffi-bindgen -- generate \
  --library "$MACOS_ROOT/target/release/libt3_client_core.dylib" \
  --language swift \
  --out-dir "$GEN_TMP"

mkdir -p "$APPLE_DIR/Generated/FFI" "$APPLE_DIR/Generated/Lib" "$APPLE_DIR/Sources/ZxczMac/Generated"
cp "$GEN_TMP/t3_client_coreFFI.h" "$APPLE_DIR/Generated/FFI/"
cp "$GEN_TMP/t3_client_coreFFI.modulemap" "$APPLE_DIR/Generated/FFI/module.modulemap"
cp "$GEN_TMP/t3_client_core.swift" "$APPLE_DIR/Sources/ZxczMac/Generated/"
# Copy ONLY the staticlib so ld64 embeds Rust statically into the standalone .app binary.
cp "$MACOS_ROOT/target/release/libt3_client_core.a" "$APPLE_DIR/Generated/Lib/"
# Keep C target non-empty for SwiftPM
touch "$APPLE_DIR/Generated/FFI/shim.c"

echo "==> 3. Building SwiftUI + AppKit native binary (release)"
cd "$APPLE_DIR"
swift build -c release
BIN_PATH="$(swift build -c release --show-bin-path)/ZxczMac"

echo "==> 4. Packaging $APP_BUNDLE"
rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
cp "$BIN_PATH" "$APP_BUNDLE/Contents/MacOS/ZxczMac"

# The standalone bundle owns this table, not the SwiftPM executable's build directory.
for language in en zh-Hans; do
  table="$language.lproj/ConnectionStatus.strings"
  mkdir -p "$APP_BUNDLE/Contents/Resources/$language.lproj"
  /usr/bin/plutil -convert binary1 -o "$APP_BUNDLE/Contents/Resources/$table" "$APPLE_DIR/Resources/$table"
done

cat >"$APP_BUNDLE/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>ZxczMac</string>
  <key>CFBundleIdentifier</key>
  <string>dev.zxcz.code.macos</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>zxcz Code</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${APP_BUILD}</string>
  <key>LSMinimumSystemVersion</key>
  <string>15.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

# Exercise the packaged language tables, including format arguments, on the build host.
swift "$APPLE_DIR/Tests/ConnectionStatus/main.swift" "$APP_BUNDLE"

echo "==> 5. Ad-hoc signing $APP_BUNDLE (Login Keychain compatible, no Apple Developer account required)"
codesign --force --deep --sign - "$APP_BUNDLE"

echo "==> Done! App bundle size:"
du -sh "$APP_BUNDLE"
echo "Launch with: open \"$APP_BUNDLE\""
