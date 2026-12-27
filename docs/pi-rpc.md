# 用 Pi 客户端连接 AICode

配置好[模型](models.md)后，把客户端启动命令设为 `aicode --mode rpc`。Pi 的 Node `RpcClient` 会自己添加这两个参数，只需把 `cliPath` 指到 AICode 的 `dist/cli.js`。默认只读、会话存在内存中。`--session NAME` 使会话在本工作区持久化。原有 [`--rpc`](rpc.md) 继续使用 JSON-RPC 2.0。

## 会话与事件

标准输入和输出用 UTF-8，每行一个 JSON 对象，单行输入上限为 1 MiB。下面两行可直接发给进程。

```jsonl
{"id":"settings","type":"get_state"}
{"id":"task","type":"prompt","message":"列出工作区顶层文件。"}
```

`prompt` 返回 `started` 表示已接收。按 `message_update.assistantMessageEvent.type` 区分流式事件。

- `text_delta` 的 `delta` 是新增正文。
- `toolcall_start` 表示模型正在生成工具调用。按 `contentIndex` 显示工具名 `toolName`，用 `id` 关联调用。OpenAI 兼容和 Anthropic 流式响应可提前显示已识别的工具名。预览不发送参数片段，也不触发审批或执行。
- 收到 `message_end` 时，用完整 `content` 替换预览。以其中的 `toolCall` 为准。工具名无法提前确认时可以直接收到完整调用。被截断或中断的预览应清除。

实际工具状态通过 `tool_execution_start`、`tool_execution_update`、`tool_execution_end` 发送。一次请求可能有多轮工具调用和排队消息。等到 `agent_settled` 再切换模型、切换会话或关闭客户端。先检查最后一条助手消息的 `stopReason` 是否为 `error` 或 `aborted`。

| 操作 | 约定 |
| --- | --- |
| 输入与排队 | `prompt` 可附带 PNG、JPEG、WebP。`steer` 和 `follow_up` 共用 16 项文本队列上限，每项最多 32768 个字符。支持两个队列各自的模式和 `clear_queue`。`abort` 等待运行停止，未消费的输入可以清空 |
| 模型与推理 | `get_available_models` 列出启动模型及 `AICODE_MODELS` 指定的候选项。未指定候选项时也列出可信扩展在启动时注册的模型。查询、设置、轮换推理档位使用当前供应商的选项，`default` 表示交给供应商决定。RPC 不接受新地址或密钥 |
| 历史与分支 | 工作区内用会话名切换。`get_fork_messages` 返回 `u1` 等用户条目 ID。`fork` 复制提问前的历史并返回草稿，`clone` 复制整个分支。创建关联会话请用这两条命令 |
| 查询 | `get_messages`、`get_entries`、`get_tree` 显示当前分支已提交的问答和工具批次。每批有一条助手调用消息，结果按调用 ID 配对。仅回放工具名、可公开的相对路径、成败和输出长度。原始时间缺失时返回 Unix 纪元。历史响应最多 1 MiB，树最多 512 个节点。`get_entries.since` 接受任意已返回的条目 ID，从下一条开始。统计的费用只计算已配置定价的轮次 |
| 压缩与重试 | `compact` 使用现有摘要机制。`set_auto_compaction` 控制后续轮次自动摘要，上下文上限始终有效。`set_auto_retry` 控制模型请求的传输重试，`abort_retry` 只取消当前退避等待。重试事件不携带响应正文 |
| 本机操作 | `export_html` 需要 `--write` 和可用的 `write`，文件名限工作区 `aicode-sessions` 下的新 HTML 文件。`bash` 需要 `--exec` 和可用的 `run`，可用 `abort_bash` 停止。Windows 优先使用 Git Bash。命令输出最多保留 8192 个字符，默认作为不可信数据带入下一次请求，可传 `excludeFromContext: true` 排除 |

`--exec` 允许在宿主运行任意程序。只将它交给可信客户端。启动参数授予的权限不在每次调用时重复询问。额外要求确认的工具会发送 `extension_ui_request`，客户端必须返回同一 ID 的明确同意。超时、取消、断开或无法完整展示参数均拒绝执行。

## 使用可信的 Pi 扩展

`--pi-extension` 可以重复指定本地入口文件，或带有 `package.json` 和 `pi.extensions` 文件列表的包目录。默认使用 Node 原生加载器。使用 Pi SDK 导入别名、TypeBox 或需要转译的 TypeScript 时，可显式指向可信的 Pi 安装目录。下例使用本机已验证的 Pi 1.10.0 自带扩展。

```powershell
$env:AICODE_PI_DIR = Join-Path $env:APPDATA 'npm/node_modules/@earendil-works/pi-coding-agent'
$extension = Join-Path $env:AICODE_PI_DIR 'examples/extensions/confirm-destructive.ts'
aicode --mode rpc --pi-extension $extension
```

扩展加载时即以宿主权限运行。请先审查包和依赖。不会自动扫描工作区、安装依赖、读取 Pi 登录凭证或调用 Pi 的模型循环。可选加载器依赖 Pi 包内的 `dist/core/extensions/loader.js`，更新 Pi 后应复核。

- `registerTool` 接收可转换的 JSON Schema 对象及文本结果。工具按执行权限注册，需 `--exec`，仍受 `--tools` 限制。验证用的 `hello.ts` 可配合 `--tools hello`。
- `registerCommand` 在 TUI 注册斜杠命令，在 RPC 通过 `get_commands` 列出。客户端通过 `prompt` 提交命令并等待 `handled`。
- `registerShortcut` 只在 TUI 生效。支持 Ctrl 或 Alt 加字母、Ctrl+Shift 或 Ctrl+Alt 加字母、Shift+Tab 和 F1 到 F12。与编辑、审批或已绑定的按键冲突时拒绝注册。组合键需要终端能发出可区分的序列，例如 Pi 1.12 的 `preset.ts` 使用 Ctrl+Shift+U，终端无法区分时可执行 `/pi-key-ctrl-shift-u`。快捷键只在空闲时执行。
- TUI 的 `ctx.ui.custom` 支持一个前台文本面板，组件可绘制文本行、处理输入、请求重绘和调用 `done` 返回结果。沿用宿主的脱敏和取消键。浮层与原生按键管理器暂不支持。
- TUI 在扩展工具成功后，用脱敏副本调用 `renderCall` 和 `renderResult`。每个组件最多两行纯文本，共 512 个字符。渲染失败回退到普通记录。Ctrl+O 仍展开原始回执。已用 Pi 1.12 的 `question.ts` 验证选项交互及结果展示。工具预览不做流式更新，暂不支持通用消息渲染器。
- `registerProvider` 支持在 TUI 和 Pi RPC 启动时声明新的 `openai-completions` 或 `anthropic-messages` 聊天模型。提供 `baseUrl`、`api` 和包含 `id` 的非空 `models` 列表。仍须先配置启动模型。注册不改变当前选择。用 `/model` 或 `set_model` 切换。模型元数据不改变 AICode 的预算和上下文设置。
- 如需凭据，`apiKey` 仅接受专用环境变量引用。例如 `acme` 使用 `$ACME_API_KEY` 或 `$AICODE_ACME_API_KEY`，供应商名里的连字符对应下划线。已用 Pi 1.12 的 `custom-provider.md` 示例离线验证两种加载方式下的列出与切换。暂不支持覆盖内置供应商、运行中增删、自定义请求头、OAuth 或自定义传输函数。
- TUI 和 RPC 的 `ctx.sessionManager` 提供 `getSessionId`、`getEntries`、`getBranch`、`getLeafId` 和 `getLabel`。只读取当前分支已保存的记录，沿用 RPC 历史的脱敏与 1 MiB 上限。`pi.setLabel` 可给每轮最终回复（如 `a1`）设置或清除标签，和会话树共用同一份记录。可用 `bookmark.ts` 的 `/bookmark` 和 `/unbookmark` 体验。
- `--skills` 指定的可见技能也会列在 `get_commands` 中。空闲时用 `prompt` 发送 `/skill:名称 任务`。普通技能经工具权限检查后作为本轮参考文件加载，空间不足时可用 `skill` 按需读取。参考文件不写入用户消息，也不传给排队的下一轮。仅手动调用的技能仍直接展开到用户消息中。
- RPC 的选择、确认、输入和编辑器请求使用对应的 `extension_ui_response` 回答，值为 `value`、`confirmed` 或 `cancelled`。通知、标题、状态、文本组件和编辑器文本更新无需回复。

### 扩展事件

| 时机 | 可用行为 |
| --- | --- |
| 输入 | `input` 可返回 `continue`、`transform` 或 `handled`。转换按注册顺序传递，`handled` 不发模型请求。RPC 覆盖普通输入与队列。TUI 在提交普通问题时处理，运行中直接送达的纠偏暂不经过此钩子 |
| 会话与运行 | `session_start`、`session_shutdown`、`before_agent_start`、`agent_start`、`agent_end`、`agent_settled`。运行前返回的 `systemPrompt` 作为额外说明。模型切换与推理调整分别通知 `model_select` 和 `thinking_level_select` |
| 流式观察 | `turn_start`、`turn_end`、`message_start`、`message_update`、`message_end`、`tool_execution_start`、`tool_execution_update`、`tool_execution_end`。工具增量来自扩展工具的进度回调。观察者不能替换消息、追加历史条目或要求继续调用模型 |
| 工具策略 | `tool_call` 可阻止已通过权限检查的调用，不可替换已审批参数。工具名和参数沿用 AICode 格式。`tool_result` 可替换成功读取的文本，改写过的结果不能作为完整读取凭证。失败状态、写入和执行回执保持原样 |
| 仅 RPC | `session_before_switch`、`session_before_fork` 支持取消。复制会话也触发分支钩子，位置为 `at`。重命名触发 `session_info_changed` |

可用 Pi 1.12 自带的 `examples/extensions/input-transform.ts` 体验本地输入处理。向 RPC 发送 `{"type":"prompt","message":"ping"}` 会收到 `pong` 通知与 `handled` 响应。无法识别的事件会在注册时报告。

协议参考 [Pi RPC 命令](https://docs.earendil.com/pi/latest/rpc-commands)、[扩展交互](https://docs.earendil.com/pi/latest/rpc-extension-ui) 和 [扩展 API](https://docs.earendil.com/pi/latest/extensions)。本机验证使用官方 1.10.0 客户端和本地模拟模型。命令入口覆盖不代表第三方客户端的所有行为均已验证。
