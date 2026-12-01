# Remote Workspace

Remote Workspace is a self-hosted development environment for running coding agents from a computer or phone browser.

An unofficial fork based on the [T3 Code source code](https://github.com/pingdotgg/t3code). This project is independently maintained and has no affiliation with or endorsement from T3 Tools, Inc.

## Get the source

`build/cli` is the integration branch for WebCodex remote workspaces and quota-aware workflows. The fork's changes on `main` cover documentation and packaging. To try either feature from source, install [Vite+](https://viteplus.dev/guide/) on the T3 Server host and check out `build/cli`.

```sh
git clone -b build/cli https://github.com/pudding240611/t3code.git
cd t3code
vp i
```

## A. Co-hosted on a VPS

Keep your Git checkout and T3 Server on the same Linux VPS or other remote Linux host. Install and configure your agent CLIs, such as Codex and Claude Code, on that host. `vp run dev` binds to loopback by default. To connect from another computer or a phone over Tailscale, join the host and client device to the same tailnet and start the server with sharing enabled.

```sh
vp run dev --share
```

Open the pairing URL printed by this command in your browser. For help with `--share` or other connection options, see the [development runbook] and the [remote access guide].

## B. WebCodex Remote Workspace

Bind a T3 Server project to a workspace on a separately running WebCodex Runner. T3 Server launches the agent on its own host. The agent reads and edits the remote project through the `remote_*` MCP tools. See [WebCodex workspaces] for setup. The workflow guide covers [quota-aware agent selection] and the [`personal-development` example][personal-development].

## CLI packaging on GitHub

The [Build fork CLI] workflow builds and smoke-tests the CLI archive with its web bundle on pushes to `build/cli`. It uses the target in [`.github/fork-cli-platform`](./.github/fork-cli-platform), which defaults to `linux-x64`. The other options are `linux-arm64`, `macos-arm64`, and `all`. Automatic builds append `-fork.<run number>` to the source CLI version, for example `0.1.13-fork.42`.

To run a build without a push, choose **Run workflow** in the Actions tab, select `build/cli` and a platform, and enter a version such as `0.1.13-fork.1`.

Managed Linux x64 hosts can prompt before installation or install successful builds automatically when agents are idle. See the [host update guide](./docs/operations/06_nas-dev-deployment.md). The published package is encrypted for its configured recipient.

Public binary downloads are planned after the fork adopts its own branding.

## Contributing

Report fork-specific bugs and feature requests in [Issues](https://github.com/pudding240611/t3code/issues). For bug reports, include the commit, operating system, architecture, and steps to reproduce. For upstream bugs and proposals, see the [upstream contribution guide](https://github.com/pingdotgg/t3code/blob/main/CONTRIBUTING.md).

## License

The source is available under the [MIT License](./LICENSE). Upstream brand assets are covered by the [trademark and branding policy](./TRADEMARK.md).

## 中文简介

Remote Workspace 是 T3 Code 的非官方 Fork，可通过电脑或手机浏览器访问。WebCodex 远程工作区和配额感知工作流集成在 `build/cli`，本 Fork 在 `main` 上的改动集中于文档和打包配置。从源码体验这两项功能时，请按上方命令检出 `build/cli`。

- **方式 A：VPS 共址部署。** Git 仓库、T3 Server 和 Codex、Claude Code 等 Agent CLI 都在同一台 Linux VPS 或其他远程 Linux 主机上。`vp run dev` 默认绑定回环地址。从另一台电脑或手机访问时，可让主机和客户端加入同一 Tailscale 网络，在主机运行 `vp run dev --share`，再用浏览器打开该命令打印的配对链接。其他接入方式见[远程访问指南][remote access guide]。
- **方式 B：WebCodex 远程工作区。** 将 T3 Server 项目绑定到独立运行的 WebCodex Runner 上的工作区。Agent 在 T3 Server 所在主机运行，通过 `remote_*` MCP 工具读写远端项目。配置见 [WebCodex 工作区][WebCodex workspaces]。工作流文档介绍了[按配额选择 Agent][quota-aware agent selection]和 [`personal-development` 示例][personal-development]。

推送 `build/cli` 会触发 [Build fork CLI] 打包和冒烟验证，默认平台为 `linux-x64`。也可以在 Actions 中选择 `build/cli`，指定平台和版本后手动运行。托管环境支持网页弹窗提醒或空闲时自动安装，详见[部署指南](./docs/operations/06_nas-dev-deployment.md)。

[development runbook]: ./docs/operations/00_development.md
[remote access guide]: ./docs/user/remote-access.md
[WebCodex workspaces]: https://github.com/pudding240611/t3code/blob/build/cli/docs/user/project-settings.md#webcodex-workspaces
[quota-aware agent selection]: https://github.com/pudding240611/t3code/blob/build/cli/docs/user/workflows.md#choose-an-agent-by-available-quota
[personal-development]: https://github.com/pudding240611/t3code/blob/build/cli/docs/user/workflows.md#run-multi-agent-development-on-one-machine
[Build fork CLI]: https://github.com/pudding240611/t3code/actions/workflows/fork-cli.yml
