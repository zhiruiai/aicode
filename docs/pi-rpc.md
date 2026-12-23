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
| 模型与推理 | `get_available_models` 只列启动模型和 `AICODE_MODELS`。查询、设置、轮换推理档位使用当前供应商的选项，`default` 表示交给供应商决定。RPC 不接受新地址或密钥 |
| 历史与分支 | 工作区内用会话名切换。`get_fork_messages` 返回 `u1` 等用户条目 ID。`fork` 复制提问前的历史并返回草稿，`clone` 复制整个分支。创建关联会话请用这两条命令 |
| 查询 | `get_messages`、`get_entries`、`get_tree` 显示当前分支已提交的问答。原始时间缺失时返回 Unix 纪元。历史响应最多 1 MiB，树最多 256 轮。`get_entries.since` 从指定条目之后开始。历史不重建原始工具参数。统计的费用只计算已配置定价的轮次 |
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
- `--skills` 指定的可见技能也会列在 `get_commands` 中。空闲时用 `prompt` 发送 `/skill:名称 任务`。普通技能经工具权限检查后作为本轮参考文件加载，空间不足时可用 `skill` 按需读取。参考文件不写入用户消息，也不传给排队的下一轮。仅手动调用的技能仍直接展开到用户消息中。
- 适配了启动、关闭、运行前、运行开始和工具调用钩子。RPC 另支持切换和分支前的取消钩子。未接入自定义组件渲染、快捷键、完整的 SessionManager 或第三方模型注册。无法识别的事件注册会在启动时报告。
- RPC 的选择、确认、输入和编辑器请求使用对应的 `extension_ui_response` 回答，值为 `value`、`confirmed` 或 `cancelled`。通知、标题、状态、文本组件和编辑器文本更新无需回复。

协议参考 [Pi RPC 命令](https://docs.earendil.com/pi/latest/rpc-commands)、[扩展交互](https://docs.earendil.com/pi/latest/rpc-extension-ui) 和 [扩展 API](https://docs.earendil.com/pi/latest/extensions)。本机验证使用官方 1.10.0 客户端和本地模拟模型。命令入口覆盖不代表第三方客户端的所有行为均已验证。
