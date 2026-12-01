# 部署 fork 版本到 nas-dev

nas-dev 是 Debian x86-64 主机。以现有服务所属用户登录 `ssh nas-dev`。使用原来的端口、配对入口和 `~/.t3/service.env`。

## 发布

在 `build/cli` 合并要发布的提交，由 GitHub Actions 构建。`.github/fork-cli-platform` 选择 `linux-x64` 或 `all`。在 [fork 的 GitHub Releases](https://github.com/pudding240611/t3code/releases) 发布 `v<版本>`，附上 `t3-<版本>-linux-x64.tar.gz` 和 `SHA256SUMS`。将最新的 NAS 版本标为 GitHub **Latest** 正式发布，并确保标为 **Latest** 的版本始终包含 `linux-x64` 包。Web 和手机端发现服务器版本时暂不按主机架构筛选。`X.Y.Z-fork.N` 在 T3 中属于 Stable 渠道，即使该版本在 GitHub 上标为 prerelease。

旧版 `0.1.13-fork.gaa51d34f` 按 SemVer 高于任何 `0.1.13-fork.N`。首次发布从 `0.1.14-fork.N` 开始，之后递增 `N` 或基础版本。同一个标签只发布一次。

## 首次切换

先备份现有数据。旧的 CMS 定时更新若已启用，由服务所属用户停用 `t3-fork-update.timer`，移除它为 `t3code.service` 写入的 `fork-updates.conf`，并执行 `systemctl --user daemon-reload`。

在 nas-dev 下载此 fork 的 `scripts/install.sh`。旧的手工部署生成了定制的 `~/.local/bin/t3`，首次安装前将该入口改名备份。然后用同一个用户安装已发布的新版本并切换服务。

```sh
T3CODE_VERSION=0.1.14-fork.6 sh ./install.sh  # 替换为实际发布版本
~/.local/bin/t3 service install
~/.local/bin/t3 service status
```

从原来的 Web 地址或手机打开环境，确认配对仍然有效且服务器版本已更新。也可以从同一入口访问 `/.well-known/t3/environment` 核对 `serverVersion`。

## 日常更新

在 nas-dev 运行 `t3 update`。脚本中可用 `t3 update --yes` 接受重启。Web 刷新页面后可在侧栏更新服务器，原生手机端在「设置 → 环境」检查并安装服务器更新。远程更新使用现有后台服务的预检和试启动机制，试启动失败时会恢复旧版本及更新前的 SQLite 快照。需要手动降级时用 `t3 update <版本> --allow-downgrade`，CLI 会先检查数据库兼容性。

使用镜像时，`T3CODE_RELEASE_BASE_URL` 指向包含 `v<版本>/SHA256SUMS` 和对应包的下载根目录。为 CLI 命令导出此变量，远程更新则在 `~/.t3/service.env` 中配置并重启服务使其生效。该变量只切换下载地址，版本发现仍使用 fork 的 GitHub 发布列表。受管策略的更新镜像优先。
