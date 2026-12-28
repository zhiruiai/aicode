# AICode for CodexHost

这是 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 的独立用户插件，ID 为 `aicode`。插件 0.6.0 需要与 AICode CLI 使用同一提交构建。它在当前项目目录启动本机 AICode，通过 ACP v1 传递流式回答、工具进度、审批和取消请求。升级时请一起更新 CLI 和插件，并重启 Host。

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

在 [模型接入](../../docs/models.md) 中选择提供方，先在启动 CodexHost 的同一终端运行 `node dist/cli.js --doctor --acp-models --check-code` 确认本机配置。检查过程不会调用模型。下面的 PowerShell 命令适用于已安装 CodexHost 0.53.0 的用户，使用独立数据目录和插件目录。

```powershell
$env:AICODE_CLI = (Resolve-Path -LiteralPath ./dist/cli.js).Path
$env:AICODE_TEAM = '0'
$env:AICODE_SESSION_PROCESSES = '0'
$plugins = (Resolve-Path -LiteralPath ./extensions/codex-host/dist/plugins).Path
$env:CODEXHOST_DATA_DIR = Join-Path $env:LOCALAPPDATA 'AICode-CodexHost'
$dest = Join-Path $env:CODEXHOST_DATA_DIR 'plugins'
if (Test-Path -LiteralPath $dest) { throw '已有插件目录，请按下文合并配置。' }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $plugins 'aicode') -Destination $dest -Recurse
Copy-Item -LiteralPath (Join-Path $plugins 'enabled.json') -Destination $dest
codexhost app
```

在新会话的 Harness 选择器中选择 **AICode**。已有 Host 进程需要完全退出并重新启动，才会重新加载插件和模型环境。也可以在连接设置中指定可信的 AICode 安装目录或 `dist/cli.js` 绝对路径，优先级高于 `AICODE_CLI`。两者都缺省时从 PATH 寻找 `aicode`。切勿将启动路径指向待审查的第三方项目。

Windows 0.53.0 实测仅设置 `CODEXHOST_PLUGIN_DIRECTORY` 时可能返回 `HARNESS_NOT_FOUND`。请先核对启动实例使用的 `CODEXHOST_DATA_DIR` 和其中的 `plugins/enabled.json`。

需要与其他用户插件共存时，把构建结果中的 `aicode` 子目录复制到现有用户插件根目录，并将 `aicode` 加入该根目录 `enabled.json` 的 `enabled` 数组，保留其他条目。不要用示例文件覆盖已有授权列表。在已启动 Host 的同一配置环境中运行 `codexhost harness inspect aicode --format json`，检查 `inspection.status` 为 `ready`，并核对 `permissionModes`、`catalog` 和 `capabilities`。卸载时从列表移除该 ID，重启 Host 即可停用。

`ready` 表示本机运行环境和模型目录已通过检查。启用搜索时还会检查搜索插件。验收时在空工作区发一条简短消息，确认桌面显示回复和完成状态。遇到 HTTP 401 或 403，请核对启动 Host 时使用的密钥和对应模型的访问权限。失败轮次在 Host 中显示，不占用 AICode 的会话修订号。重启后 Host 可能只保留错误类别。

CodexHost 0.53 的桌面端会将插件图标和样式缓存 24 小时。升级后若仍显示旧标志，请先确认插件目录内的 `manifest.json` 和 `aicode.svg` 来自同一次构建。更换图标不需要删除会话或重置登录信息。

## 模型和会话

模型列表只包含启动模型及 `AICODE_MODELS` 明确列出的候选项。可用逗号或空格分隔。仅配置其他供应商的密钥不会将其模型加入列表。

- 单个供应商保留原始模型名。跨供应商时所有 ID 均使用 `供应商/模型名`，包括默认模型。例如两个[命名网关](../../docs/models.md#多个自定义网关)可分别提供 `desk/org/code` 和 `lab/org/code`。每个网关单独配置地址和密钥。
- 等当前任务结束再切换模型、推理档位或权限模式。新模型不支持原推理档位时会恢复默认值。重连后若原模型已移出列表，请刷新并重新选择。切换供应商后，历史消息、代码和工具结果可能发送给新服务。
- 在 `sodu-prd-large` 上制作独立前端页面时，可在输入框旁的推理档位选择 `low`。当前会话无需重启。要让新会话启动时也使用该档位，可在启动 Host 前设置 `$env:AICODE_THINKING = 'low'`。先确认所选模型支持这个档位。[三组实测与适用范围](../../docs/evaluation.md#推理档位与首轮等待--2026-12-27)
- 预热草稿只建立连接，首条消息才创建持久会话。问答和工具状态以明文保存到本机 `~/.aicode/`，可能含源码。单帧上限 1 MiB，长文件建议引用路径。只有用量数据完整时才显示累计 Token。
- 同一工作区可从已提交的检查点创建分支。回滚会创建一份不含末轮的新记录，保留原会话。分支、回滚和取消不会撤销磁盘上的修改。

### 任务运行中

- 任务有计划时，Host 会显示当前步骤与已完成的步骤。工具行显示经过过滤的路径、执行结果和耗时，耗时包括等待审批。审批拒绝和超时会分别标记。HTTP 429 表示模型服务限流，401 或 403 需要核对凭据与访问权限。插件不会自动重放失败的任务。
- 如果模型最后返回空内容，且本轮已有成功的工具调用，错误提示会列出成功次数。读取和检查也计入，计划更新、被拒绝或失败的调用不计入。任务仍标为失败，请先核对工具结果和现有改动，再决定是否继续。
- 在原会话单独发送 `/compact` 可压缩已完成的对话，可追加最多 1000 字符的要求。该操作会尝试请求当前模型，可能计费，模型不可用时退回本地摘要。压缩与 `/permissions` 均不占用问答轮次，也不替换中断草稿。请直接在输入框发送，不依赖宿主的命令菜单。
- 忙时默认按 Ctrl/Cmd+Enter 补充当前要求，按 Enter 把独立任务排到下一轮。两者可在 Host 偏好设置中互换。当前轮只接受文字，下一步模型请求开始时确认。其间仍可处理审批或取消。确认超时请先核对会话，避免重复发送。
- 等待模型、生成工具调用、接收工具参数、等待批准和工具执行是不同阶段。流式响应中，首个工具名可识别时会提前显示，完整调用仍须校验和审批。字节数只反映已经收到的参数。逐次用量来自服务端，未报告时保持未知。中断时已发出的请求仍可能产生费用。
- 中断后在原会话单独发送“继续”可以恢复尚存的草稿。要补充文字要求，可发送 `/resume-task 先核对已写文件，再逐个完成剩余模块`。这会开始新一轮并重新计费。草稿最多保留 16000 个 UTF-16 单元的需求文本。插件当前只发送文字。新任务会替换草稿，重连不会自动执行操作。请复核外部命令或 MCP 的执行结果。详见[恢复说明](../../docs/acp.md#继续中断的任务)。

## 可选功能

以下功能默认关闭。上方启动示例显式关闭了子任务和本机命令。布尔开关设为 `'1'`，如 `$env:AICODE_TEAM = '1'`。路径和数值按表中说明设置。修改后需完全退出并重启 Host。插件始终忽略客户端附带的 MCP 服务。

| 环境变量 | 开启后的行为 |
| --- | --- |
| `AICODE_RSI_CONFIG` | 设为已审阅的 [RSI 策略 JSON](../../docs/rsi.md) 的绝对路径。作用于继承该变量的 AICode 进程，含启动检查和 ACP 会话。移除变量即可关闭。不会启动训练。 |
| `AICODE_MODEL_SUMMARY` | 上下文压力达到阈值、当前任务还有可用步骤和预算时，允许用当前模型生成自动摘要，可能增加请求耗时和费用。默认使用本地摘要。 |
| `AICODE_FOCUS` | 自动把请求中明确点名的 JS/TS、HTML、CSS/SCSS、Vue 或 Svelte 小文件内容发送给模型，省去一次读取。使用工作区相对路径，如 `src/App.vue`。最多 4 个文件，每个不超过 4 KiB，合计不超过 8 KiB。已识别出密钥的文件会跳过。 |
| `AICODE_FORK_ACROSS_CWD` | 重新打开源会话，选取已提交的检查点和目标目录。[跨工作区分支](../../docs/acp.md#跨工作区分支)只复制截至该轮的问答正文。目标历史以明文保存，后续可能发送给模型。仅在两个工作区均可信时使用。 |
| `AICODE_TEAM` | 模型可通过 `delegate` 在私有副本中并行处理最多三个[子任务](../../docs/team.md)。Host 显示角色和实时进度。子任务共享预算，不能执行命令或独立续聊。 |
| `AICODE_MAX_OUTPUT` | 通常每次请求最多输出 8192 Token。未指定上限时，触顶后满足条件的分步重试可用 16384。若网关支持更长输出，可在启动 Host 前设置 `$env:AICODE_MAX_OUTPUT = '16384'` 让首次请求也能使用该额度。显式设置对重试及同一实例的其他模型均有效。总预算不变，单次请求可能更久、费用更高。 |
| `AICODE_SESSION_PROCESSES` | 开放前台命令、单轮和跨轮次[后台进程](../../docs/processes.md)。**获准命令拥有当前用户权限。** 启动和控制进程均逐次审批。只有 `background: "session"` 作业可跨轮次，最长 5 分钟。 |
| `AICODE_WEB_SEARCH` | 从完整的 AICode 安装加载 `dist/plugins/mcp/web-search.js`。获准后向 [Exa](https://exa.ai/mcp) 发送搜索词。核对关键词中没有私密内容。 |

跨工作区分支会尝试遮蔽已知密钥，正文仍可能包含敏感信息。附件、资源链接、工具记录、摘要、用量、标题和授权均不迁移。目标会话使用独立 ID 和目标工作区的文件与授权。分支不会复制文件或接管后台进程。

### 指定站点的浏览器检查

默认关闭。**指定站点即授权验证器在写入后和需要复查的任务恢复时自动运行页面 JavaScript，无需逐次批准浏览器启动。** 仅用于独立、已信任且不含敏感信息的静态站点。诊断信息会返回模型。浏览器检查不提供运行不可信代码所需的隔离，也不会开放模型的命令执行权限。

按[预览扩展说明](../preview/README.md)安装依赖，确认本机已安装 Chrome 或 Edge。在启动 Host 的 PowerShell 中设置以下变量。

```powershell
$env:AICODE_CLI = 'D:\aicode\dist\cli.js'
$env:AICODE_PREVIEW_ROOT = 'D:\sites\focus desk'
$env:AICODE_PREVIEW_BROWSER = 'msedge'
$env:AICODE_SESSION_PROCESSES = '0'
```

只检查该绝对目录下的 `index.html`。会话目录必须与指定目录完全一致，子目录、其他项目和线程传入的环境变量不会启用检查。浏览器可选 `chrome`（默认）或 `msedge`。同一站点不能同时开启跨轮次进程。请使用真实目录和站点之外的可信 Node、AICode 源码安装及预览依赖，避开符号链接与目录重定向。验证脚本固定在所选 AICode 安装的 `extensions/preview/src/verify.ts`。

默认只检查首屏。需要在这个可信站点操作按钮时，可在启动 Host 前另设 `$env:AICODE_PREVIEW_CLICKS = 'mainBtn mainBtn resetBtn'`。这会授权验证器每次检查时，在两个视口分别按顺序触发这三个操作。只填 1 到 4 个实际按钮 ID，用空格分隔。去掉该设置即可恢复首屏检查。操作会执行按钮绑定的页面逻辑。

验证超过 2.5 秒时，客户端会显示“正在验证项目”，完成后显示结果和耗时。短检查不额外提示。删除 `AICODE_PREVIEW_ROOT` 即可关闭。配置变更在重新启动 Host 后生效。

## 审批与权限

首次使用默认按次询问，点击 **Allow once** 旁的下拉箭头可选授权范围。

| 权限模式 | 行为 |
| --- | --- |
| 按授权执行 | 复用你明确授予的权限。文件和搜索分开授权 |
| 只读 | 隐藏并禁止写入、搜索服务、委派和进程工具。切换前须先停止跨轮次作业 |
| 逐次确认 | 暂时忽略既有授权，每次确认。不删除已保存的授权 |

- **本次会话允许** 分别适用于普通文件修改和 Exa 搜索。授权搜索后，模型生成的新搜索词可直接发送给 Exa。关闭、重新加载或 Host 空闲回收会话后，临时授权失效。
- **始终允许此工作区新建和编辑普通文件** 跨会话生效，也包括覆盖文件。仅在信任该项目时选择。若工作区与用户的 `.aicode` 配置目录相同或互相包含，菜单不会提供持久授权。点号开头的路径、批量重命名和命令不继承该授权。搜索没有永久选项。
- 在会话中单独发送 `/permissions` 查看状态，`/permissions session` 清除本次会话授权，`/permissions reset` 还会撤销工作区文件信任。其他已打开的会话各自保留临时授权。
- 启用文件快照、代码检查和任务工具。新建与整文件替换默认显示路径、行数、UTF-8 大小和覆盖风险。AICode 专用客户端默认折叠 `subject.changes`，点击“展开全部改动”查看内容。局部编辑只展示修改片段，行号相对片段。原版 0.53.0 只显示文字说明，局部编辑最多显示 4 行、280 个字符。内容过长或预览不完整时请先拒绝。展开和收起不会授权，审批仍绑定原操作 ID。
- 命令和进程控制只允许单次批准或拒绝。审批说明超过 500 个字符时自动拒绝。读取进程日志无需单独批准，日志可能发给模型。支持直接控制的 Host 可停止当前会话的所有后台命令，也可让模型通过 `manageProcess` 按编号停止。

## 许可

适配器源码按仓库根目录的 [MITNC-1.0](../../LICENSE) 提供。构建使用的 CodexHost 公共包保留上游 LGPL-3.0-only 许可和版权。

完整实现、验证记录及限制见 [能力清单](CAPABILITIES.md)。
