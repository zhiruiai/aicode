# AICode for Codeg

Codeg 原生扩展，提供 AICode 编程代理和可选的深浅色主题。通过标准输入输出直接连接本机 AICode，不需要代理服务器、额外 SDK 或常驻进程。扩展包不含模型凭据和 AICode 本体。

## 安装

1. 在运行 Codeg 后端的机器上准备 Codeg 0.56.0、Node.js 24.12 或更高版本，以及支持 `--acp-ignore-mcp` 的 AICode。使用源码时，先在 AICode 根目录运行 `npm ci --ignore-scripts` 和 `npm run build`。
2. 配置 AICode 模型环境变量，将 `AICODE_CLI` 设为可信安装目录下 `dist/cli.js` 的绝对路径。Codeg 必须继承这些环境变量。已运行的实例需要退出后重新启动。不要把密钥写入扩展、仓库或启动参数。
3. 解压发行包，在 **Harness Engineering → Extensions → Install extension → Install from a source** 输入包含 `codeg-extension.json` 的目录的绝对路径。预览并核对扩展 ID `zhiruiai.aicode`，确认后安装。也可以在同一台机器上运行下方的 CLI 命令。
4. 在会话的代理选择器中选择 **AICode**，保留手动审批。主题需在外观设置中自行选择。若找不到扩展入口，请查看 **Settings → General → Experimental → Extensions**。

以下 PowerShell 示例从 AICode 源码根目录运行，先设置当前进程的环境。在同一个环境启动 Codeg 后再运行安装命令。

```powershell
$env:AICODE_CLI = (Resolve-Path -LiteralPath './dist/cli.js').Path
node $env:AICODE_CLI --help | Select-String 'acp-ignore-mcp'
# 在 Codeg 后端已运行且 codeg-cli 位于 PATH 时
codeg-cli extension install (Resolve-Path -LiteralPath './extensions/codeg').Path
codeg-cli agents --json
```

## 权限与兼容性

- Codeg 启动一个 Node 入口，扩展只从 `AICODE_CLI` 加载本机程序。请勿将它指向不可信工作区。扩展设置的 `NODE_OPTIONS=--preserve-symlinks-main` 用于兼容 Windows 下 Codeg 生成的长路径，仅作用于代理进程及其子进程。
- 启用文件写入审批、快照、代码检查、任务和 ACP 历史。未开启任意命令执行。Codeg 与 AICode 会各自保存本地会话，可能包含源码。请在可信设备使用。
- 扩展 0.3.0 需要支持 `--acp-models` 与 `--acp-grants` 的 AICode（rc.29 起）。选择器是否可见取决于 Codeg 对 ACP `configOptions` 的支持。仅在客户端明确显示授权范围时选择记住授权。发送 `/permissions` 查看、`/permissions reset` 清除当前会话授权和工作区文件信任。
- 扩展忽略客户端传入的 MCP 服务，包括 Codeg 的伴随服务。依赖它的跨代理委派等功能不可用。旧版 AICode 若不识别此选项，请先更新构建。
- Codeg 0.56.0 的扩展功能仍在试验阶段。若设置中的通用预检提示找不到 `ext~…`，先检查 `codeg-cli agents --json` 中的 `custom:ext~zhiruiai.aicode~aicode` 并实际新建会话。不要按这个内部 ID 安装第三方命令。

## 分发

单独发布时，将本目录的文件与 AICode 仓库根目录的 `LICENSE` 放在同一个干净目录，从该目录运行以下命令。打包产物放在目录外，便于复核。许可为 MITNC-1.0。

```sh
codeg-cli extension validate . --official
codeg-cli extension pack . --out ../codeg-extension.zip
```

参考 [Codeg 扩展安装说明](https://docs.codeg.app/guide/extensions) 和 [扩展清单](https://docs.codeg.app/reference/extensions/manifest)。
