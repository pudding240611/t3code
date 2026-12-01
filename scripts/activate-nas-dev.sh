#!/usr/bin/env bash
# Run on nas-dev as the user who owns the existing T3 service.
set -euo pipefail
umask 077

version=${1:?usage: activate-nas-dev.sh VERSION}
[[ $version =~ ^[0-9]+[.][0-9]+[.][0-9]+-fork[.][0-9A-Za-z.-]+$ ]]
export T3CODE_HOME="$HOME/.t3"
runtime="$T3CODE_HOME/runtime"
release="$runtime/versions/$version"
unit="$HOME/.config/systemd/user/t3code.service"
cli="$HOME/.local/bin/t3"
base="http://127.0.0.1:3773"
descriptor="$base/.well-known/t3/environment"
history="$HOME/.local/state/t3-deploy"
snapshots=${T3_DEPLOY_SNAPSHOT_ROOT:-$history}
install -d -m 700 "$history" "$snapshots"
exec 9>"$history/deploy.lock"
flock -n 9 || { echo 'Another deployment is in progress.' >&2; exit 1; }

test "$(cat "$release/.install-complete")" = "$version"
test "$("$release/t3" --version | awk '{print $NF}')" = "v$version"
test -s "$release/client/index.html"
test -d "$release/node_modules"
test -x "$release/resource-monitor/linux-x64/t3-resource-monitor"
test -x "$cli"
test -f "$unit"
test "$(systemctl --user show -p FragmentPath --value t3code)" = "$unit"
systemctl --user is-active --quiet t3code
old=$(curl --noproxy '*' -fsS --max-time 5 "$descriptor")
if [[ $(jq -r .serverVersion <<<"$old") == "$version" ]]; then
  echo "Already serving $version."
  exit 0
fi
if [[ -n ${T3_EXPECT_PREVIOUS_VERSION:-} ]]; then
  test "$(jq -er .serverVersion <<<"$old")" = "$T3_EXPECT_PREVIOUS_VERSION"
fi
jq -e --arg v "$(jq -r .serverVersion <<<"$old")" \
  '.activeVersion == $v and (.update.status != "pending")' "$runtime/service-state.json" >/dev/null

previous=$(jq -er .activeVersion "$runtime/service-state.json")
backup=$(mktemp -d "$snapshots/$(date -u +%Y%m%dT%H%M%SZ).XXXXXXXX")
echo "Rollback snapshot: $backup"
jq '{serverVersion,environmentId,databaseMigration}' <<<"$old" >"$backup/before.json"
cp -a "$unit" "$cli" "$runtime/service-state.json" "$T3CODE_HOME/service.env" "$backup/"
# The launcher's startup cleanup may later remove the old immutable runtime.
cp -al "$runtime/versions/$previous" "$backup/previous-runtime"
snapshot_ready=false
recover() {
  status=$?
  if (( status == 0 )); then return 0; fi
  trap - EXIT
  if $snapshot_ready; then
    systemctl --user stop t3code
    mv "$T3CODE_HOME/userdata" "$backup/userdata.failed"
    cp -a "$backup/userdata" "$T3CODE_HOME/"
    cp -aT "$backup/t3code.service" "$unit"
    cp -aT "$backup/t3" "$cli"
    if [[ ! -e "$runtime/versions/$previous" ]]; then
      cp -al "$backup/previous-runtime" "$runtime/versions/$previous"
    fi
    cp -aT "$backup/service-state.json" "$runtime/service-state.json"
    cp -aT "$backup/service.env" "$T3CODE_HOME/service.env"
    systemctl --user daemon-reload
  fi
  systemctl --user start t3code
  echo "Activation failed. Previous service restarted. Snapshot: $backup" >&2
  exit "$status"
}
trap recover EXIT
systemctl --user stop t3code
cp -a "$T3CODE_HOME/userdata" "$backup/"
snapshot_ready=true
# A fork prerelease sorts below the upstream stable version of the same base.
"$release/t3" service install --allow-downgrade
systemctl --user start t3code

environment_id=$(jq -er .environmentId "$backup/before.json")
check_descriptor() {
  curl --noproxy '*' -fsS --max-time 5 "$descriptor" |
    jq -e --arg v "$version" --arg id "$environment_id" '
      select(.serverVersion == $v and .environmentId == $id) |
      {serverVersion,databaseMigration}'
}
for attempt in {1..60}; do
  if check_descriptor >/dev/null 2>&1; then break; fi
  sleep 1
done
check_descriptor
curl --noproxy '*' -fsS --max-time 5 "$base/" -o /dev/null
test "$(curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}' -X POST "$base/api/auth/websocket-ticket")" = 401
test "$(readlink "/proc/$(systemctl --user show -p MainPID --value t3code)/exe")" = "$release/t3"
cmp "$backup/service.env" "$T3CODE_HOME/service.env"
shim=$(mktemp "${cli}.XXXXXXXX")
printf '#!/bin/sh\nexec "$HOME/.t3/runtime/versions/%s/t3" "$@"\n' "$version" >"$shim"
chmod 755 "$shim"
mv -fT "$shim" "$cli"
test "$("$cli" --version | awk '{print $NF}')" = "v$version"
touch "$backup/.activation-success"
echo "Serving $version. Rollback snapshot: $backup"
