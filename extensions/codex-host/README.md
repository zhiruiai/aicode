# AICode for CodexHost

这是 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 的独立用户插件，ID 为 `aicode`。它在当前项目目录启动本机 AICode，通过 ACP v1 传递流式回答、工具进度、审批和取消请求。插件使用 CodexHost 公共契约，无需修改 Host、Renderer 或预装清单。

## 构建

需要 Node.js 24.12 或更高版本、npm 11 和两个可信的源码目录。以下命令在 AICode 根目录执行，示例将 CodexHost 放在相邻目录。已有该仓库时直接指定路径。验证基线为 CodexHost 0.53.0 的提交 `e3e839e30049d8d951b52976da3053c87b9fcf77`。

```sh
git clone https://github.com/BytePioneer-AI/codex-host.git ../codex-host
git -C ../codex-host checkout --detach e3e839e30049d8d951b52976da3053c87b9fcf77
npm ci --ignore-scripts
npm run build
npm --prefix ../codex-host ci --workspace=@codexhost/adapter-acp --include-workspace-root --ignore-scripts
node extensions/codex-host/build.mjs ../codex-host
```

构建使用该版本 CodexHost 的 TypeScript 声明和 esbuild。生成的 `dist/plugins/aicode/` 内含插件及其运行依赖，不含 AICode、模型或密钥。该目录位于本插件目录下，重新构建会更新构建产物。

## 启用

在 [模型接入](../../docs/models.md) 中选择提供方，先在启动 CodexHost 的同一终端运行 `node dist/cli.js --doctor --check-code` 确认本机配置。检查过程不会调用模型。下面的 PowerShell 命令适用于已安装 CodexHost 0.53.0 的用户，使用独立数据目录和插件目录。

```powershell
$env:AICODE_CLI = (Resolve-Path -LiteralPath ./dist/cli.js).Path
$env:CODEXHOST_PLUGIN_DIRECTORY = (Resolve-Path -LiteralPath ./extensions/codex-host/dist/plugins).Path
$env:CODEXHOST_DATA_DIR = Join-Path $env:LOCALAPPDATA 'AICode-CodexHost'
codexhost app
```

在新会话的 Harness 选择器中选择 **AICode**。已有 Host 进程需要完全退出并重新启动，才会重新加载插件和模型环境。也可以在连接设置中指定可信的 AICode 安装目录或 `dist/cli.js` 绝对路径，优先级高于 `AICODE_CLI`。两者都缺省时从 PATH 寻找 `aicode`。切勿将启动路径指向待审查的第三方项目。

需要与其他用户插件共存时，把构建结果中的 `aicode` 子目录复制到现有用户插件根目录，并将 `aicode` 加入该根目录 `enabled.json` 的 `enabled` 数组，保留其他条目。不要用示例文件覆盖已有授权列表。安装后可以用 `codexhost harness inspect aicode` 查看状态。卸载时从列表移除该 ID，重启 Host 即可停用。

## 行为和边界

- 默认对写入逐次审批，启用文件快照、代码检查和任务工具。审批卡显示请求参数，宿主最多显示 500 个字符，长内容标记为预览。未能确认完整修改时请拒绝。未开启任意 Shell 执行和客户端 MCP 服务。
- 草稿预热不会写入空会话。首次发消息时建立持久会话，重启后从 AICode 的工作区历史回放。已提交的文件修改不会因取消自动撤销。历史包含明文问答和工具状态，可能包含源码，保存在本机 `~/.aicode/` 下。
- 单帧限制 1 MiB。长文件建议直接引用路径。用户可在模型启动配置里选择 Model 和 Thinking，当前会话不支持热切换、分支或回滚。只在提供方数据完整时显示累计 Token。
- 适配器源码按仓库根目录的 [MITNC-1.0](../../LICENSE) 提供。构建使用的 CodexHost 公共包保留上游 LGPL-3.0-only 许可和版权。此处提供本机构建方式，未发布捆绑的二进制发行包。

完整实现、验证记录及限制见 [能力清单](CAPABILITIES.md)。
