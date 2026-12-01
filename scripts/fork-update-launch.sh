#!/bin/sh
# Select the updater shipped alongside the currently selected T3 runtime.
set -eu
runtime="$HOME/.t3/runtime"
active=$(jq -er '.activeVersion | select(type == "string" and test("^[0-9]+[.][0-9]+[.][0-9]+-fork[.](g[0-9a-f]+|[0-9]+)$"))' "$runtime/service-state.json")
updater="$runtime/versions/$active/libexec/fork-update/fork-update.py"
if ! test -f "$updater"; then
  updater="$HOME/.local/lib/t3-fork-update/fork-update.py"
fi
exec /usr/bin/python3 "$updater" "$@"
