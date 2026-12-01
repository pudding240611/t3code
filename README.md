# Remote Workspace

An unofficial fork based on the [T3 Code source code](https://github.com/pingdotgg/t3code). This project is independently maintained and has no affiliation with or endorsement from T3 Tools, Inc.

Remote Workspace focuses on self-hosted development with multiple coding agents. Run the agents next to your Git repositories on a workstation or server, then access the same workspace from a laptop or a phone browser. Codex and Claude Code are examples of agent CLIs you can configure on the host.

## Run from source

Install [Vite+](https://vite.plus/), then run:

```sh
git clone https://github.com/pudding240611/t3code.git
cd t3code
vp i
vp run dev
```

Open the pairing URL printed by the dev server. See the [development runbook](./docs/operations/00_development.md) for setup details and the upstream [remote access guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) for supported connection methods. Install and configure agent CLIs on the machine running the server.

## Check CLI packages on GitHub

Maintainers can open [Build fork CLI](https://github.com/pudding240611/t3code/actions/workflows/fork-cli.yml) in the Actions tab and choose **Run workflow**. Select a branch or tag that includes the workflow and enter a fork version such as `0.1.13-fork.1`.

The workflow builds and smoke-tests the self-contained CLI and web bundle on Linux x64, Linux arm64, and macOS arm64. Public binary downloads will follow after the application has its own branding. Source builds are available now.

## Contributing

Report fork-specific bugs and feature requests in [Issues](https://github.com/pudding240611/t3code/issues). For bug reports, include the commit, operating system, architecture, and steps to reproduce. For upstream bugs and proposals, see the [upstream contribution guide](https://github.com/pingdotgg/t3code/blob/main/CONTRIBUTING.md).

## License

The source is available under the [MIT License](./LICENSE). Upstream brand assets are covered by the [trademark and branding policy](./TRADEMARK.md).

## 中文简介

这是一个面向 NAS、VPS 和远程工作站的非官方 fork。Agent CLI 和 Git 仓库运行在开发机上，电脑和手机可通过浏览器使用同一工作区。当前可以从源码运行。维护者可以在 GitHub Actions 中手动选择版本，验证 Linux x64、Linux arm64 和 macOS arm64 的 CLI 打包。
