# 部署本机开发版到 nas-dev

nas-dev 是已有的 Debian x86-64 开发机。用 SSH 别名 `nas-dev` 以服务所属用户登录。Mac 负责构建，虚拟机运行一个 `t3code.service` 用户服务，沿用 `~/.t3/userdata`、`~/.t3/service.env` 和原来的 3773 端口。切换时会短暂停服。已配对的浏览器和 iPhone 继续使用原来的入口。

## 在 Mac 选择提交并构建

从项目根目录运行。使用项目 `package.json` 固定的 Node 和 pnpm，首次检出先按[开发指南](./00_development.md)安装依赖。下面的版本号同时写入网页和服务端，末尾是源码提交。若有待部署的源码改动，先提交再构建。

```sh
git status --short --branch
export PATH="$PWD/node_modules/.bin:$PATH"
test "$(node -p 'process.versions.node')" = "$(node -p 'require("./package.json").engines.node')"
base=$(node -p 'require("./apps/server/package.json").version')
export APP_VERSION="$base-fork.g$(git rev-parse --short=8 HEAD)"
export T3CODE_TELEMETRY_ENABLED=false
vp run --filter t3 build
node apps/server/scripts/cli.ts build-exe --target linux-x64 --verbose
file apps/server/dist-exe/t3-linux-x64
```

### 复用已核对的 Linux 运行库

首次切换使用官方 `0.1.13` 的 Linux 原生依赖、`lib` 和资源监控程序，更新服务端可执行文件和整个 Web 客户端。源码提交为 `aa51d34f`。沿用这个方法前，比较已部署源码与目标提交的服务端运行依赖、相关锁定版本和补丁、Node 版本以及 `native/resource-monitor`。它们改变时，请使用下一节的完整包。

在上面的 Mac shell 中打包并传输。SSH 跳板较慢时，也可以通过已有的编译机用 SSH 中转这两个压缩包与校验文件，在 nas-dev 上使用 Mac 生成的 SHA-256 核验。中转目录仅需存放构建产物。

```sh
out=$(mktemp -d)
stage=$(ssh nas-dev 'umask 077; mktemp -d "$HOME/.t3/runtime/.fork-stage.XXXXXXXX"')
gzip -1 -c apps/server/dist-exe/t3-linux-x64 > "$out/t3.gz"
COPYFILE_DISABLE=1 tar --no-xattrs --exclude '*.map' -czf "$out/client.tar.gz" -C apps/server/dist client
(cd "$out" && shasum -a 256 t3.gz client.tar.gz > SHA256SUMS)
scp "$out/t3.gz" "$out/client.tar.gz" "$out/SHA256SUMS" "nas-dev:$stage/"
ssh nas-dev bash -s -- "$stage" "$APP_VERSION" <<'INSTALL'
set -euo pipefail
umask 077
cd "$1"
sha256sum -c SHA256SUMS
versions="$HOME/.t3/runtime/versions"
current=$(jq -er .activeVersion "$HOME/.t3/runtime/service-state.json")
test ! -e "$versions/$2"
mkdir release
cp -a "$versions/$current"/{lib,node_modules,resource-monitor} release/
gzip -dc t3.gz > release/t3
chmod 755 release/t3
tar -xzf client.tar.gz -C release
test -s release/client/index.html
test -x release/resource-monitor/linux-x64/t3-resource-monitor
test "$(release/t3 --version | awk '{print $NF}')" = "v$2"
printf '%s\n' "$2" > release/.install-complete
mv -T release "$versions/$2"
INSTALL
```

### 使用完整 Linux x64 包

当原生依赖发生变化，在 Linux x86-64 构建机上按 `build/cli` 分支的 `.github/workflows/fork-cli.yml` 构建并运行 `scripts/smoke-cli-archive.ts`。选择 `linux-x64` 即可。这个工作流在 runner 内验证归档，当前没有上传产物步骤。本地 Linux 构建机生成的 `release-cli/t3-<版本>-linux-x64.tar.gz` 可以直接传输。

从持有完整包的机器运行下列命令。将 `APP_VERSION` 设置为该包实际报告的版本，使用构建时生成的 SHA-256 做传输核验。此方式会使用包内全部运行库。

```sh
pkg="t3-$APP_VERSION-linux-x64.tar.gz"
stage=$(ssh nas-dev 'umask 077; mktemp -d "$HOME/.t3/runtime/.fork-stage.XXXXXXXX"')
(cd release-cli && sha256sum "$pkg" > "$pkg.sha256")
scp "release-cli/$pkg" "release-cli/$pkg.sha256" "nas-dev:$stage/"
ssh nas-dev bash -s -- "$stage" "$APP_VERSION" "$pkg" <<'INSTALL'
set -euo pipefail
umask 077
cd "$1"
sha256sum -c "$3.sha256"
release="$HOME/.t3/runtime/versions/$2"
test ! -e "$release"
mkdir bundle
tar -xzf "$3" -C bundle --strip-components=1
test "$(bundle/t3 --version | awk '{print $NF}')" = "v$2"
test -s bundle/client/index.html
test -x bundle/resource-monitor/linux-x64/t3-resource-monitor
printf '%s\n' "$2" > bundle/.install-complete
mv -T bundle "$release"
INSTALL
```

## 切换已有服务

从项目根目录运行以下命令。脚本在停服后将完整用户数据、服务定义、版本选择文件、命令行入口和环境配置备份到 `~/.local/state/t3-deploy/` 的私有子目录。备份和新版本各需要一份磁盘空间。新版本直接打开原数据。脚本使用 T3 自带的服务安装命令同步 systemd 与版本选择，检查环境 ID、版本、首页和鉴权，再切换 `~/.local/bin/t3`。切换期间若检查失败，脚本会将当时的数据保存在备份目录的 `userdata.failed`，从切换前快照恢复服务。

```sh
ssh nas-dev bash -s -- "$APP_VERSION" < scripts/activate-nas-dev.sh
ssh nas-dev 'systemctl --user is-enabled t3code && systemctl --user is-active t3code && ~/.local/bin/t3 --version'
```

从 Mac 或 iPhone 打开原来的地址并刷新。可在同一网络入口访问 `/.well-known/t3/environment` 核对 `serverVersion`。在二开版上迭代时继续用本流程更新，内置的官方更新入口会指向上游发行包。

## 回滚

在 nas-dev 的 Bash 中操作。将 `backup` 设为本次切换输出的实际路径。先核对服务版本和迁移编号。如果之后已经产生新会话，先决定是否保留这些工作。以下是**完整快照回滚**，会将当前数据整体移到 `userdata.after-cutover.*` 并恢复切换前的数据库、项目和凭证。

```sh
set -euo pipefail
backup="$HOME/.local/state/t3-deploy/<本次快照目录>"
test -s "$backup/userdata/statev2.sqlite"
jq '{serverVersion,databaseMigration}' "$backup/before.json"
curl --noproxy '*' -fsS http://127.0.0.1:3773/.well-known/t3/environment |
  jq '{serverVersion,databaseMigration}' || true
unit="$HOME/.config/systemd/user/t3code.service"
systemctl --user stop t3code
saved=$(mktemp -d "$backup/userdata.after-cutover.XXXXXXXX")
mv -T "$HOME/.t3/userdata" "$saved"
cp -a "$backup/userdata" "$HOME/.t3/"
cp -aT "$backup/t3code.service" "$unit"
cp -aT "$backup/service-state.json" "$HOME/.t3/runtime/service-state.json"
cp -aT "$backup/service.env" "$HOME/.t3/service.env"
cp -aT "$backup/t3" "$HOME/.local/bin/t3"
systemctl --user daemon-reload
systemctl --user start t3code
curl --retry 30 --retry-connrefused --retry-delay 1 --noproxy '*' -fsS \
  http://127.0.0.1:3773/.well-known/t3/environment | jq -e --slurpfile b "$backup/before.json" \
  '.serverVersion == $b[0].serverVersion and .environmentId == $b[0].environmentId'
```
