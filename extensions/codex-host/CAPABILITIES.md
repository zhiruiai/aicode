# AICode for CodexHost 能力清单

## 基本信息

| 项 | 内容 |
|---|---|
| Harness ID | `aicode` |
| 原生接口与传输方式 | AICode ACP v1，独立 Node.js 子进程，stdio JSON-RPC |
| 源码基线 | 插件 0.6.0，与 AICode CLI 按同一提交构建，CodexHost 0.53.0（`e3e839e`） |
| 交付范围 | 独立用户插件。仅覆盖本地交互式 Thread。 |
| 参考实现 | CodexHost 的 `@codexhost/adapter-acp` 负责 ACP 传输、回放和事件转换。WorkBuddy 提供自定义安装路径的接入示例。 |
| 验证环境 | Windows，Node.js 24.18.0。本地联调结果见文末。 |

AICode 的 SDK 需要 Node.js 24.12 以上版本，CodexHost 也支持 Node.js 22。独立进程可分别选择运行时。AICode 的 `--rpc` 会过滤正文增量（`src/plugins/rpc.ts`），ACP 可同时传递流式正文和逐次审批。

## 能力

表中实现位置相对本插件目录。证据列中的 `index.ts`、`turn.ts` 和 `history.ts` 位于 AICode 的 `src/plugins/acp/`。标有 Host 的测试属于 CodexHost 各公共组件，其余路径相对 AICode 根目录。测试文件仅标注覆盖范围，实际执行结果见验证记录。

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | `manifest.json` | Host `harness-plugins.test.ts` | ID 为 `aicode`，插件 API v1 |
| A2 | 工厂 | 必做 | P0 | 支持 | `src/plugin.ts` | Host `harness-plugin-loader.test.ts` | `createHarnessAdapter(context)` 按连接创建实例 |
| A3 | 检查 | 必做 | P0 | 支持 | `src/plugin.ts` | `src/cli.ts`、`src/cli/manage.ts`、`test/cli.test.ts` | 本机检查 CLI 与模型配置，无法证明网关密钥有效 |
| A4 | 创建 Session | 必做 | P0 | 支持 | `src/plugin.ts`、`src/session.ts` | `index.ts`、`test/acp.test.ts` | 预热只握手，首轮发送时才调用 `session/new`，通过 `session.state.changed` 发布身份 |
| A5 | 执行 Turn | 必做 | P0 | 支持 | `src/session.ts` | `turn.ts`、`test/acp.test.ts`、Host `turn-output.test.ts` | 正文流式传回。通过 `turn.steer` 在下一步接收文字补充。独立任务由 Host 排队 |
| A6 | 取消 | 必做 | P0 | 支持 | `src/session.ts` | `index.ts`、`test/acp.test.ts` | `session/cancel` 取消当前轮，已发生的写入保留 |
| A7 | 只读快照 | 必做 | P0 | 支持 | `src/session.ts` | `history.ts`、Host `routing-replay.test.ts` | `session/load` 只回放已保存的问答和工具状态 |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | `src/plugin.ts`、`src/session.ts` | `history.ts`、`docs/acp.md`、Host `routing-replay.test.ts` | `--acp-history` 保留原生 `sessionId`。重连后用 `/resume-task` 显式继续中断任务 |
| A9 | 错误与并发 | 必做 | P0 | 支持 | `src/session.ts` | `index.ts`、`test/acp.test.ts` | 单个会话一次执行一轮，拒绝并发请求 |
| A10 | 关闭 | 必做 | P0 | 支持 | `src/plugin.ts`、`src/session.ts` | `test/acp.test.ts`、Host `process-lifecycle.test.ts` | 关闭会话、输出流和子进程 |
| B1 | 切换模型 | 原生有则必做 | P1 | 支持 | `src/configuration.ts` | `models.ts`、`index.ts` | 仅启动模型和 `AICODE_MODELS` 中的候选项。跨供应商时所有 ID 均带供应商前缀 |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 支持 | `src/configuration.ts` | `models.ts` | 按模型显示支持的推理等级，等待 ACP 确认 |
| B3 | 权限模式 | 原生有则必做 | P1 | 支持 | `src/session.ts` | `index.ts`、`turn.ts`、`src/plugins/grants.ts` | 按授权执行、只读、逐次确认。只读模式禁止写入、联网搜索、委派和进程工具 |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 受限 | `src/plugin.ts` | `src/plugins/tools.ts`、`test/acp.test.ts` | 明确拒绝 `unattended-full-access` |
| B5 | Fork | 原生有则必做 | P1 | 支持 | `src/session.ts` | `history.ts`、`index.ts` | 按检查点派生独立会话，临时授权不复制 |
| B6 | 跨工作区分支 | 原生有则必做 | P2 | 可选 | `src/plugin.ts`、`src/session.ts` | `src/cli/acp-fork.ts`、`index.ts` | `AICODE_FORK_ACROSS_CWD=1`。源会话须已打开，只复制截至指定检查点的问答正文 |
| B7 | 回滚最后一轮 | 原生有则必做 | P1 | 支持 | `src/session.ts` | `history.ts`、`src/plugins/state.ts` | 复制至末轮之前，保留源会话。文件需另行撤销 |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 受限 | `src/transcript.ts` | `turn.ts`、`test/acp.test.ts`、Host `turn-output.test.ts` | 等待和工具参数字节数通过状态通道发送。工具行显示名称、执行状态、安全路径，以及实时目录计数和截断提示 |
| B9 | 审批 | 原生有则必做 | P0 | 支持 | `src/session.ts` | `turn.ts`、`test/acp.test.ts`、Host `interactions.test.ts` | `session/request_permission` 区分本次、临时和工作区文件授权，默认 120 秒超时拒绝 |
| B10 | 提问 | 原生有则必做 | P0 | 不适用 | — | `turn.ts` | 未提供结构化提问请求 |
| B11 | 原生子任务进度 | 原生有则必做 | P2 | 可选 | `src/activity.ts`、`src/session.ts` | `turn.ts`、`src/plugins/team.ts` | `AICODE_TEAM=1`。通过 `subagentDelegation` 和 `subagents.replace` 展示状态，无独立子会话或对话回放 |
| B12 | 自主 Turn | 原生有则必做 | P1 | 不适用 | — | `index.ts`、`turn.ts` | 仅在收到 `session/prompt` 后执行 |
| B13 | 会话用量 | 原生有则必做 | P1 | 支持 | `src/transcript.ts`、`src/session.ts` | `turn.ts`、`history.ts`、下方两轮实测 | 累计输入、输出和缓存读取，恢复后使用原生历史值，缺失或估算时保留未知 |
| B14 | 请求级计量 | 原生有则必做 | P2 | 受限 | `src/session.ts` | `turn.ts`、`src/meter.ts` | 对服务端报告的用量发送 `usage.request`。未报告时不推算，也不推算价格 |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | `src/plugin.ts` | Host `harness-delegation-coordinator.test.ts`、`test/acp.test.ts` | 仅支持普通交互式会话，拒绝无人值守全权限 |
| B16 | 向其他 Harness 委派 | 原生有则必做 | P2 | 不支持 | `src/plugin.ts` | `src/plugins/team.ts` | `delegate` 仅调度 AICode 内部子任务。忽略客户端附带的 MCP 服务 |
| B17 | 会话后台进程 | 可选 | P2 | 可选 | `src/activity.ts`、`src/session.ts` | `index.ts`、`src/plugins/processes.ts` | `AICODE_SESSION_PROCESSES=1`。跨轮次作业通过 `item.detached` 留在原轮次，支持查询运行状态和停止全部作业 |
| C1 | 展示元数据 | 必做 | P1 | 支持 | `manifest.json` | Host `harness-plugins.test.ts` | 由 Host 根据清单展示名称和说明 |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | `manifest.json` | Host `harness-plugins.test.ts` | 连接页提供手动安装指引 |
| C3 | 版本检查与更新 | 必做 | P1 | 受限 | `src/plugin.ts` | `src/cli.ts`、Host `harness-installation-tasks.test.ts` | 检查本机 CLI 版本，更新需手动完成 |
| C4 | 首次安装 | 可选 | P2 | 不支持 | — | `package.json` | 项目为私有 npm 包，无一键安装器 |
| C5 | 自定义启动路径 | 条件必做 | P1 | 支持 | `manifest.json`、`src/plugin.ts` | Host `harness-plugin-loader.test.ts` | 指定安装目录或通过 `AICODE_CLI` 提供 `dist/cli.js` 绝对路径 |
| C6 | 会话导入 | 可选 | P2 | 不支持 | — | `history.ts` | ACP 可列举会话，本版未实现 Host 外部会话导入 |
| C7 | 全局用量统计 | 可选 | P2 | 不支持 | — | `history.ts` | 只提供当前会话的累计用量 |
| C8 | 账号额度 | 可选 | P2 | 不支持 | — | `index.ts` | ACP 未提供账号及额度接口 |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 不适用 | `build.mjs` | 用户插件独立构建 | 无 Host Workspace 变更 |
| D2 | 预装清单 | 预装时必做 | P1 | 不适用 | — | 用户插件独立启用 | 不写入预装名单 |
| D3 | 加载测试 | 预装时必做 | P1 | 不适用 | — | 用户插件使用独立目录验证 | 不修改预装集合测试 |
| D4 | 文档 | 预装时必做 | P1 | 不适用 | `CAPABILITIES.md` | 随用户插件提供 | 不修改 Host 文档 |
| D5 | 其他 | 可选 | P2 | 不适用 | — | 使用 Host 通用插件目录 | 无专属排序或渲染分支 |

## 受限与已知缺口

- **B4、B15、B16**　普通会话可逐次审批写入。插件拒绝无人值守全权限，也不向其他 Harness 派发任务。未验证跨机器委派。
- **B6**　跨工作区分支默认关闭。源会话的工作区标识、会话 ID 和检查点须匹配。目标数据库以明文保存问答，脱敏后仍可能含敏感信息。省略附件、资源链接、工具记录、用量、摘要、标题和授权。目标会话使用独立 ID，文件和进程均不迁移。
- **B8**　工具进度仅展示通过过滤的工作区相对路径，审批请求另带本次参数。`aicode.list` 默认从工作区根目录递归列出可见文件。没有可列出的文件时，目录仍可能包含空子目录、受保护的文件或符号链接。历史只回放已有记录，不从结果长度推断文件数，也不包含原始工具输出、文件差异或内部推理。
- **B9**　`src/approval.ts` 将简短说明与可选的 `subject.changes` 分开发送。原版显示说明，支持该字段的 Web 服务可以复用文件审批组件。搜索与写入默认按次确认，可单独记住会话选择。未决定时等待 120 秒后拒绝。
- **命令与恢复**　`/permissions` 和 `/compact` 需要握手确认 `aicode/commands`。命令成功后只显示临时结果，不生成新的问答检查点。Host 0.53 将插件菜单命令视为临时操作，因此保留直接发送文本的方式，确保 `/resume-task` 成功后仍能保存问答。任务计划由 ACP 的 `plan` 映射为 Host 的 `update_plan` 事件，历史回放不合成缺失的步骤。
- **B11、B17**　[启动示例](README.md#启用)显式关闭子任务和本机命令。子任务使用私有工作副本，进度事件不含提示词或报告。启用进程功能后，前台及后台命令都以当前用户权限运行。命令和进程控制只允许单次批准或拒绝，审批说明超过 500 个字符时拒绝。跨轮次作业最长 5 分钟，切换只读前须先停止。若宿主未转发 `stopBackgroundWork`，可通过 `manageProcess` 按编号停止。
- **C3**　检查本机版本。升级时手动更新可信安装目录并重新构建 AICode。
- **历史与隐私**　AICode 在 `~/.aicode/` 下按工作区保存明文会话。历史加载不会执行旧工具或恢复临时授权。当前工作区已保存的文件信任仍有效。切换供应商后，新服务可能收到会话历史。

## 插件外改动

AICode CLI 和 ACP 桥接器负责模型路由、历史迁移、子任务通知及后台进程生命周期。详见[模型接入](../../docs/models.md)、[ACP](../../docs/acp.md)、[并行分工](../../docs/team.md)和[后台进程](../../docs/processes.md)。无需修改 CodexHost 源码或预装清单。

## 0.5.0 验证记录

使用临时工作区、本地流式模型回环和实际 ACP 子进程检查插件。以下结果覆盖传输和状态处理，不代表线上模型速度。

- 模型等待超过 2.5 秒后开始生成工具参数，依次显示 1、2301、2302 字节。两次请求各报告 12 个输入及 8 个输出 Token，累计从 20 到 40，状态未进入答复或下一次请求。
- 写入等待审批时连续发送两条补充要求，拒绝写入后仍按顺序交给下一次模型请求。在连接关闭前取消则拒绝尚未消费的补充。重开后已提交的补充仍归原轮次。
- 输出连续两次截断时保留失败状态和恢复提示。独立 CLI 进程能发现同一草稿，加载不执行工具。重连后可在新任务之前通过 `/resume-task` 继续。

## 0.4.0 验证记录

Windows 本地使用构建后的插件、实际 AICode 子进程、CodexHost 的 `CodexTurnProjector` 和回环模拟模型。五轮对话共处理 14 次模型请求、57 个 Host 事件。未连接真实供应商，未操作原生桌面窗口。

- 在 `desk/org/code` 与 `lab/org/code` 间切换，分别命中两个预设端点。两名子任务均发出开始、状态更新和完成事件。
- 另用两个临时工作区验证跨目录分支。关闭开关时请求被拒绝。开启后从已打开的源会话派生，新会话拥有独立 ID，保留指定轮次的问答正文，未带入工具记录和用量。
- 单次批准启动跨轮次作业，下一轮拒绝输入后作业仍在运行。调用 `stopBackgroundWork` 后，完成事件归入原轮次，并确认系统进程退出。另行验证关闭插件也会结束作业。
- 超长命令在审批前被拒绝。关闭功能或切换为只读后，模型均无法使用命令、进程和委派工具。未订阅进度的普通 ACP 客户端也须先停止跨轮次作业才能切换只读，关闭会话会清理作业。

## 0.3.0 验证记录

Windows 本地使用实际 ACP 子进程、CodexHost 插件加载器、审批协议转换和回环模型。只读模式未暴露写入和搜索，强行提交写入也未修改磁盘。两次普通文件写入共享一次会话授权。逐次确认模式下拒绝后重复同一请求，只有一次审批。复开保留四轮历史，分支保留指定的一轮，回滚派生前三轮。模型与推理档位的请求值已核对。Windows 发行版使用独立数据目录，`harness inspect aicode` 已返回 `ready`，列出了三种权限模式、两个离线模型、推理选项和同工作区历史能力。未验证真实网关的档位支持和原生窗口交互。

## 早期版本验证记录

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| Adapter 公共行为 | Host 的 `packages/adapters/acp/test` | 28 项通过，1 项跳过 |
| 原生边界 | `node --test test/acp.test.ts test/state.test.ts test/sessions.test.ts` | 16 项通过 |
| 插件加载 | Host 的 `harness-plugin-loader.test.ts` 选跑用例、真实用户插件目录 | 9 项通过，官方 Windows 发行版 `harness inspect aicode` 显示 ready |
| Host 集成 | `AppServerHost` 通过插件目录创建线程并发送真实任务 | 收到正文增量和工具记录，允许写入后文件内容正确，拒绝和中断后文件未创建，重启后历史恢复 |
| 真实原生验收 | Windows 本地 CLI，通过模型网关读写临时工作区 | 首轮读取随机标记，关闭进程后续聊写回相同标记。两轮累计 5,963 个输入和 378 个输出 Token，重新加载后合计仍为 6,341 |
| Desktop / 委派 | 原生桌面可视交互、跨 Harness 委派、SSH | 未验证 |
