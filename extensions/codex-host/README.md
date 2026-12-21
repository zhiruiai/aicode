# AICode for CodexHost

这是 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 的独立用户插件，ID 为 `aicode`。它在当前项目目录启动本机 AICode，通过 ACP v1 传递流式回答、工具进度、审批和取消请求。普通对话和摘要审批兼容原版 CodexHost。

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

需要与其他用户插件共存时，把构建结果中的 `aicode` 子目录复制到现有用户插件根目录，并将 `aicode` 加入该根目录 `enabled.json` 的 `enabled` 数组，保留其他条目。不要用示例文件覆盖已有授权列表。在 Host 提供运行时环境的终端中可以用 `codexhost harness inspect aicode` 查看状态。卸载时从列表移除该 ID，重启 Host 即可停用。

## 行为和边界

插件 0.2.0 需要支持 `--acp-grants` 的 AICode。更新后重启 Host。默认按次询问，点击 **Allow once** 旁的下拉箭头可单独选择授权范围。

- **本次会话允许** 只适用于所选类别。搜索授权意味着后续由模型生成的搜索词可直接发给 Exa。普通文件修改需要单独授权。关闭或重新载入会话后，两类授权都会失效。
- **始终允许此工作区新建和编辑普通文件** 跨会话生效，也包括覆盖文件。仅在信任该项目时选择。若工作区与用户的 `.aicode` 配置目录相同或互相包含，菜单不会提供持久授权。点号开头的路径、批量重命名和命令不继承该授权。搜索没有永久选项。
- 在会话中单独发送 `/permissions` 查看状态，`/permissions session` 清除本次会话授权，`/permissions reset` 还会撤销工作区文件信任。其他已打开的会话各自保留临时授权。

- 启用文件快照、代码检查和任务工具。新建与整文件替换展示路径、行数和 UTF-8 大小。局部编辑展示修改片段，行号相对片段。原版 0.53.0 最多预览 4 行、280 个字符。支持 `subject.changes` 的宿主可在主会话中展开长差异，预览不完整时请先拒绝。审批结果仍由原操作 ID 决定。
- 查询日期可直接使用本轮的本地日历。需要搜索公开资料时，在启动 Host 之前设置 `$env:AICODE_WEB_SEARCH = '1'`，同时将 `AICODE_CLI` 指向包含 `dist/plugins/mcp/web-search.js` 的可信 AICode 安装或其 `dist/cli.js`。插件获准后才向 [Exa](https://exa.ai/mcp) 发送本次搜索词，不附带会话、工作区路径或模型密钥。请核对关键词中没有私密内容。搜索结果可能过时、缺失或受限，需核对日期与来源。取消该环境变量并重启即可停用。仍不允许任意 Shell 和客户端指定的 MCP 服务。
- 草稿预热不会写入空会话。首次发消息时建立持久会话，重启后从 AICode 的工作区历史回放。已提交的文件修改不会因取消自动撤销。历史包含明文问答和工具状态，可能包含源码，保存在本机 `~/.aicode/` 下。
- 单帧限制 1 MiB。长文件建议直接引用路径。用户可在模型启动配置里选择 Model 和 Thinking，当前会话不支持热切换、分支或回滚。只在提供方数据完整时显示累计 Token。
- 适配器源码按仓库根目录的 [MITNC-1.0](../../LICENSE) 提供。构建使用的 CodexHost 公共包保留上游 LGPL-3.0-only 许可和版权。此处提供本机构建方式，未发布捆绑的二进制发行包。

完整实现、验证记录及限制见 [能力清单](CAPABILITIES.md)。
