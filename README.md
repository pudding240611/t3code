# Remote Workspace

Remote Workspace is a self-hosted development environment for running multiple coding agents on a VPS or other remote Linux host. Your Git repositories and agent CLIs, such as Codex and Claude Code, live on the host. Access the same workspace from your computer or phone browser.

An unofficial fork based on the [T3 Code source code](https://github.com/pingdotgg/t3code). This project is independently maintained and has no affiliation with or endorsement from T3 Tools, Inc.

## Run from source

On your remote development host, install [Vite+](https://vite.plus/), then run:

```sh
git clone https://github.com/pudding240611/t3code.git
cd t3code
vp i
vp run dev
```

Open the pairing URL printed by the dev server. See the [development runbook](./docs/operations/00_development.md) for setup details and the upstream [remote access guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) for supported connection methods. Install and configure agent CLIs on the machine running the server.

## Check CLI packages on GitHub

The [Build fork CLI](https://github.com/pudding240611/t3code/actions/workflows/fork-cli.yml) workflow runs automatically on pushes to `build/cli`. To package a tested change, merge its commit into `build/cli` and push that branch. The automatic build reads [`.github/fork-cli-platform`](./.github/fork-cli-platform) from that commit. The default is `linux-x64`. Set the file to `linux-arm64`, `macos-arm64`, or `all` to change the target. The build uses the CLI version in the source plus the run number, for example `0.1.13-fork.42`.

To run a build without a push, choose **Run workflow** in the Actions tab, select `build/cli` and a platform, and enter a version such as `0.1.13-fork.1`.

The workflow builds and smoke-tests the self-contained CLI and web bundle on Linux x64, Linux arm64, and macOS arm64. Public binary downloads will follow after the application has its own branding. Source builds are available now.

## Contributing

Report fork-specific bugs and feature requests in [Issues](https://github.com/pudding240611/t3code/issues). For bug reports, include the commit, operating system, architecture, and steps to reproduce. For upstream bugs and proposals, see the [upstream contribution guide](https://github.com/pingdotgg/t3code/blob/main/CONTRIBUTING.md).

## License

The source is available under the [MIT License](./LICENSE). Upstream brand assets are covered by the [trademark and branding policy](./TRADEMARK.md).

## 中文简介

Remote Workspace 是一个可部署在 VPS 或其他远程 Linux 主机上的自托管开发环境。把 Git 仓库放在远程主机上，在那里运行 Codex、Claude Code 等 Agent CLI，再用电脑或手机的浏览器访问同一个工作区。本项目是 T3 Code 的非官方 fork，目前可以从源码运行。推送 `build/cli` 会触发打包，平台由该分支的 `.github/fork-cli-platform` 指定，默认为 Linux x64。也可以在 Actions 中手动选择平台和版本。
