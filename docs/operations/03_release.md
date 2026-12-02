# zxcz Code releases

Build the fork on the dedicated `build/cli` branch. The **Build fork CLI** workflow packages the target selected in `.github/fork-cli-platform`. Manual runs let you select Linux x64, Linux arm64, macOS arm64, or all three. Each target builds the web client, embeds it in the CLI, packages the resource monitor, and smoke-tests the result.

For a release that users can install or update to, publish the versioned native archives and their SHA-256 checksums in [this fork’s GitHub Releases](https://github.com/pudding240611/t3code/releases). Use the tag `v<version>` and include every advertised platform in `SHA256SUMS`. See the [deployment guide](06_nas-dev-deployment.md) for version ordering, testing an existing installation and rollback.

The npm package, hosted web client, signed desktop builds and mobile stores each require publisher credentials owned by the fork. Source builds are documented in [the installation guide](../user/install.md). For upstream maintainers’ own release procedures, see the [T3 Code release runbook](https://github.com/pingdotgg/t3code/blob/main/docs/operations/03_release.md).
