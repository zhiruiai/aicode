# 在编辑器中使用 ACP

AICode 实现了 [Agent Client Protocol v1](https://agentclientprotocol.com/protocol/v1/initialization) 的 stdio 子集。编辑器为每个工作区启动一个进程，通过标准输入和标准输出双向交换每行一条的 UTF-8 JSON-RPC 消息。普通脚本接口 `--rpc` 使用另一套方法名。

## 启动

先按[模型接入指南](models.md)配置启动进程的环境。将编辑器的 Agent 命令设为 `aicode`，参数设为 `["--acp"]`，工作目录设为项目根目录。直接运行源码构建产物时可使用下列配置，将示例路径换成实际绝对路径。

```json
{
  "command": "node",
  "args": ["/path/to/aicode/dist/cli.js", "--acp", "--root", "/path/to/project"]
}
```

启动时默认只读。需要修改文件时添加 `--write`。运行固定命令可添加 `--allow "npm test"`。允许任意宿主命令的 `--exec` 权限更大，外部程序可以访问当前用户可访问的文件。请只连接可信客户端，并检查编辑器的自动授权设置。

## 一次对话

先发送初始化请求。客户端可以声明自己的能力，服务端回复支持的协议版本、版本信息和能力列表。

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": { "protocolVersion": 1, "clientCapabilities": {} }
}
```

等到初始化成功，再[建立会话](https://agentclientprotocol.com/protocol/v1/session-setup)。`cwd` 必须是进程指定工作区的绝对路径。

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "session/new",
  "params": { "cwd": "/path/to/project", "mcpServers": [] }
}
```

把响应里的 `result.sessionId` 填入后续请求。资源链接 `resource_link` 以名称和 URI 作为参考资料传给模型，协议层不会打开链接或下载文件。避免发送含令牌的 URI。

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "session/prompt",
  "params": {
    "sessionId": "SESSION_ID",
    "prompt": [{ "type": "text", "text": "请解释入口函数，并列出用到的文件。" }]
  }
}
```

持续读取输出。客户端会收到 `session/update` 通知，正文使用 `agent_message_chunk`，工具进度使用 `tool_call` 和 `tool_call_update`。文件工具可通过 `rawInput.path` 提供经过过滤的工作区相对路径，`.` 表示工作区根目录。`list` 成功时通过 `content` 报告列出的文件数、截断情况和工具耗时。进度省略原始工具输出和模型内部推理。即使模型复用调用编号，编辑器也会收到独立的 `toolCallId`。最终的 `session/prompt` 响应包含 `stopReason`，正常完成为 `end_turn`。

当 `stopReason` 为 `max_tokens` 时，可通过响应的 `_meta["aicode/limit"]` 区分单次输出截断（`output`）、模型上下文超限（`context`）和任务总预算耗尽（`budget`）。截断时，`_meta["aicode/outputTokens"]` 只记录服务端报告的最后一次请求输出量。客户端应保留失败状态，不自动重发整轮请求。

触及本地任务预算时，`_meta["aicode/budget"]` 提供已用值 `used`、上限 `limit` 和是否包含估算 `estimated`。当下一次输入已放不下时，已用值可能低于上限。每次请求都计入输入与输出，估算值不能当作服务商的账单。

如需[停止当前轮次](https://agentclientprotocol.com/protocol/v1/prompt-turn)，发送不带 `id` 的通知。原提示请求会收到 `stopReason: "cancelled"`。已完成的文件或进程操作不会自动回滚。

```json
{ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "SESSION_ID" } }
```

也可发送 `$/cancel_request` 并指定 `params.requestId`。结束会话用 `session/close`，它会取消该会话未完成的工作。此操作可以重复调用。

当提供方返回完整的 Token 用量时，`session/prompt` 的成功响应还包含本轮的 `usage`。字段为 `inputTokens`、`outputTokens`、`totalTokens` 和 `cachedReadTokens`，输入数已包含缓存读取。启用历史后，`session/load` 可通过 `_meta["aicode/sessionUsage"]` 返回相同结构的会话累计值。缺失记录或含估算值时省略相应用量，客户端应将其视为未知。

## 运行中的进度和纠偏

客户端在 `initialize` 的 `clientCapabilities._meta` 中按需设置下列布尔字段。仅使用 `agentCapabilities._meta` 明确返回 `true` 的功能。

- `aicode/progress` 通过 `agent_thought_chunk` 发送公开状态。每轮首个模型请求等待 1.2 秒仍无正文或工具调用时提示进度，后续请求等 2.5 秒。网关已响应仅表示收到成功的 HTTP 响应头。工具名尚未确定时，首段参数到达即显示已接收的字节数，确认名称后补充工具名。进度不含参数原文，也不代表已批准或执行。不要将这些状态拼到回答里。每次模型请求结束时，`session_info_update` 的 `_meta["aicode/request"]` 提供单次用量，未报告时为 `null`。最终轮次用量已包含这些请求，不能再次累加。
- `aicode/commands` 需同时启用 `--acp-grants`。单段纯文本 `/permissions`（可选 `session` 或 `reset`）和 `/compact`（可追加压缩要求）成功时返回 `_meta["aicode/ephemeral"] = true`。这类结果不写入问答历史，客户端须保留原修订号和中断草稿。`/compact` 可请求当前模型并产生费用，其用量单独计量。未协商此功能的客户端仍使用旧的权限查询逻辑。
- `aicode/steer` 允许给正在运行的 `session/prompt` 添加要求。发起该轮时在 `_meta["aicode/turnId"]` 中提供唯一标识（1 至 256 个 UTF-16 单元）。随后请求 `_aicode/steer`，参数为 `{ sessionId, turnId, prompt }`。每条最多 32768 个 UTF-16 单元，最多同时等待 8 条。客户端等回执时仍须处理审批、取消等消息。

补充要求按顺序合并到原轮次，下一步模型请求开始时才返回 `{ accepted: true }`。已执行的工具不会撤销。明确返回 `false` 时可改为下一轮发送。连接丢失时送达情况未知，先核对历史。独立的后续任务由客户端排队，等本轮结束后再发 `session/prompt`。

## 跨进程恢复

依赖历史轮次编号的客户端可在持久会话的 `session/prompt` 请求参数中添加 `_meta["aicode/expectedRevision"]`，值为已保存的轮数。如果其他客户端已追加记录，服务端返回 `-32003`。此时应重新加载会话，避免把新回答关联到旧轮次。

默认会话随进程结束而释放。将启动参数改为 `["--acp", "--acp-history"]` 后，AICode 会在用户目录下的 `~/.aicode/<工作区路径哈希>.sqlite.acp` 保存编辑器会话。数据库与普通终端会话分开。标题、用户输入、回答和有限的工具元数据以明文保存，可能包含源码或敏感信息。仅在可信设备上启用，连接同一工作区的编辑器可读取这些记录。

开启后，初始化响应声明 `loadSession: true` 以及 `sessionCapabilities` 中的 `list`、`title` 和 `resume`。下列操作使用服务端签发的 `sessionId`，不能用 CLI 的 `--session` 名称替代。

| 方法 | 行为 |
| --- | --- |
| [`session/list`](https://agentclientprotocol.com/protocol/v1/session-list) | 使用 `{}` 读取最新创建的 64 个会话，可用绝对路径 `cwd` 过滤。下一页将返回的 `nextCursor` 原样传入 `cursor` |
| [`session/set_title`](https://agentclientprotocol.com/protocol/v1/session-titles) | 传 `sessionId` 和 `title`，标题会清理控制字符、压缩空白并尝试脱敏。处理后须在 1 至 160 个 UTF-16 单元内。响应返回保存的标题 |
| [`session/load`](https://agentclientprotocol.com/protocol/v1/session-setup#loading-sessions) | 回放已完成的问答、工具名称、结果状态和已记录的安全相对路径。`list` 历史仅有结果长度，无法还原文件数。先发 `session/update`，回放结束后回复 `{}` |
| [`session/resume`](https://agentclientprotocol.com/protocol/v1/session-setup#resuming-sessions) | 恢复会话上下文，不重复发送历史消息。适合已有历史副本的编辑器 |

加载和恢复的参数相同。启动时固定的工作区、模型、MCP 和写入权限继续生效。历史工具不会重新执行，不会恢复会话临时授权。显式保存的工作区文件信任仍生效。`session/close` 关闭本次连接上的会话，已持久化的会话可以再次加载。

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "session/load",
  "params": { "sessionId": "SESSION_ID", "cwd": "/path/to/project", "mcpServers": [] }
}
```

### 继续中断的任务

同时开启 `--tasks` 和 `--acp-history` 后，`session/load`、`session/resume` 以及被取消或超限的提示可通过 `_meta["aicode/taskDraft"]` 返回 `true`。请求出错时检查 `error.data["aicode/taskDraft"]`。加载只读取状态，不会继续执行。

同一位置的可选字段 `aicode/taskProgress` 提供该草稿的累计进度。`writes` 和 `commands` 分别统计已返回成功的写操作次数和命令次数，同一文件可能写入多次。`done` 和 `total` 表示计划进度，`uncertain` 统计需要核实副作用的操作。可选的 `check` 表示上次项目验收通过（`passed`）、失败（`failed`）或需要复查（`interrupted`）。缺少该字段时不能推断已通过。摘要不包含原任务、路径或命令输出。恢复后仍需核对当前工作区。

在同一会话发送 `/resume-task`，也可以追加要求，例如 `/resume-task 只检查已改的文件`。每个会话只保留一份草稿，发送新的普通任务会替换它。没有可恢复的草稿时返回 `-32005`。原来的图片或音频需要重附。恢复时先核对待确认的文件和外部操作，尤其是命令与 MCP 的副作用。手动核对快照时给 `--history`、`--recover` 或 `--undo` 加上 `--acp-history`，并指定原工作区及会话。

对于仍有草稿的会话，单独的一段纯文本“继续”“继续吧”“继续上次任务”、`continue` 或 `resume` 也可恢复。没有草稿时，这些文字仍作为普通消息处理。带有额外要求或附件时请使用显式的 `/resume-task`。

读取草稿出错时，两种恢复方式都返回 `-32006`，不调用模型，也不覆盖原草稿。已保存的会话历史仍可加载。若旧版已用新消息覆盖原草稿，需要重新发送原始需求。

## 会话设置与分支

启用 `--acp-grants` 后可选择权限模式。启用 `--acp-models` 后还可选择模型与推理档位。设置出现在创建、加载、恢复及派生会话的 `configOptions` 中。用 [`session/set_config_option`](https://agentclientprotocol.com/protocol/v1/session-config-options) 传入会话 ID、`configId` 和 `value`。每次以返回的完整列表为准，忙碌时拒绝切换。旧客户端仍可通过 `session/set_mode` 设置模式。

| configId | 可选范围 |
| --- | --- |
| `mode` | `default` 复用已授予的授权，`ask` 忽略已保存的授权并逐次确认，`read-only` 仅开放无需审批的读取工具。模式不改变启动时的权限上限 |
| `model` | 启动模型以及 `AICODE_MODELS` 中的显式候选。单个服务商使用原始模型名。涉及多个服务商时，所有选项（包括启动模型）都使用 `服务商/模型名` |
| `thought_level` | 当前模型声明的推理档位。切换模型后若原档位不支持则回到默认值 |

同一进程内各会话独立。重新连接后客户端应重新应用已保存的设置。切换服务商后，后续请求中的会话上下文会发给新服务商，请只配置可信的候选。临时审批不会写入历史。

启用 `--acp-history` 后，`session/fork` 携带源会话 ID、原工作区和空的 `mcpServers`。默认复制最新已提交记录，可用 `_meta["aicode/revision"]` 指定正整数轮次，或用 `_meta["aicode/beforeLastTurn"] = true` 排除末轮。两种选项互斥。返回独立的 `sessionId` 和保留轮数，不删除原始记录，不还原文件。

### 跨工作区分支

CodexHost 默认关闭跨工作区分支。在启动 Host 前设置 `AICODE_FORK_ACROSS_CWD=1`，重新打开源会话后，可明确选择目标目录和已提交的检查点。分支会把截至该轮的问答正文以明文写入目标工作区的 ACP 历史，之后该工作区的客户端可读取这些内容，继续对话时模型也可接收上下文。正文会尝试遮蔽已配置的密钥和常见凭据，仍可能含源码和敏感信息。只在两个工作区均可信时使用。

迁移会省略附件、资源链接、工具记录、摘要、用量、标题和授权。目标会话有独立 ID，使用目标工作区的权限和文件，不会执行历史工具或复制磁盘修改。原会话、同目录分支和回滚的行为保持不变。

其他可信启动器可按以下步骤授权一次跨目录分支。

1. 从已加载源会话的 CLI 初始化响应中读取 `agentCapabilities.sessionCapabilities.fork._meta["aicode/workspaceId"]`，并确认源会话 ID 和已提交的正整数轮次。
2. 在目标工作区启动 `aicode --acp --acp-history --acp-fork-from WORKSPACE_ID:SESSION_ID:REVISION`。启动参数只接受工作区标识、会话 UUID 和轮次。客户端不能通过协议指定源目录或数据库路径。
3. 确认目标进程在 `fork._meta` 中声明 `"aicode/forkAcrossCwd": true`。发送 `session/fork`，将 `cwd` 设为目标目录，`sessionId` 设为源 ID，`mcpServers` 设为 `[]`。在 `_meta` 中同时传入 `"aicode/forkAcrossCwd": true` 和匹配的 `"aicode/revision"`。匹配的请求会消耗这次授权。源记录缺失或轮次不连续时整次导入失败。

## 单次授权

对启动策略允许的写入和执行工具，服务端在调用前发出 [`session/request_permission`](https://agentclientprotocol.com/protocol/v1/tool-calls) 请求。编辑器应核对 `params.toolCall.rawInput` 中的完整参数，包括路径、命令和编辑内容。用请求的原始 `id` 回复。

```json
{
  "jsonrpc": "2.0",
  "id": "PERMISSION_ID",
  "result": { "outcome": { "outcome": "selected", "optionId": "allow-once" } }
}
```

拒绝时选择 `reject-once`。客户端取消整轮任务时，对尚未决定的授权回复 `{"outcome":{"outcome":"cancelled"}}` 作为 `result`。审批请求通过 `_meta["aicode/expiresAt"]` 给出 ISO 8601 截止时间。未知选项、错误响应和超过默认 120 秒的等待均按拒绝处理，迟到的确认无效。启用进度时，工具完成事件会给出简短状态，区分拒绝、超时和执行失败。同一轮内完全相同的操作被拒绝后，重复请求不会再次弹窗。默认每次操作都需要新的授权。即使确认通过，工具仍受路径、文件版本、命令白名单和沙箱校验约束。显式配置的自动验证命令、外部服务和本地插件拥有各自的启动权限，工具确认无法隔离它们。

## 可选的授权范围

`--acp-grants` 只向支持区分选项的客户端提供额外选择。请完整展示 `name` 并按实际收到的 `optionId` 回传，不要仅按 `kind` 自动选择。默认的单次批准和拒绝仍有效。

- `allow-session` 与 `allow-workspace` 都使用 ACP 的 `allow_always` 类型。前者只对本次连接中的当前会话生效，关闭或重新加载后失效。后者仅用于当前项目目录中的普通文件修改，保存在用户目录，跨会话生效。工作区和用户的 `.aicode` 目录必须互不包含才能持久授权。
- 新建、覆盖和编辑普通文件共用文件授权。点号开头的路径、重命名、编辑器缓冲区写入不在范围内。授权不会开启 `--write` 或绕过工具自身的路径、版本检查。
- 联网搜索只允许记到会话结束，后续搜索词会直接发给 Exa。命令仅可按 `--allow` 预先列出的完整程序和参数单独记到会话结束。
- 单独发送 `/permissions` 查看状态。发送 `/permissions session` 清除当前会话授权，`/permissions reset` 同时撤销工作区文件信任。撤销对后续审批生效，其他会话的临时授权相互独立。

## VS Code 接入

可使用 [ACP Client](https://marketplace.visualstudio.com/items?itemName=formulahendry.acp-client) 的 Agents 和 Chat 面板。以下示例适用于已将模型环境变量传给编辑器进程的 Windows 用户。把路径换成实际的 AICode 构建目录，配置写到自己的用户设置中。请勿把凭据放进工作区或 `acp.agents` 配置。

```json
{
  "acp.agents": {
    "AICode": {
      "command": "node",
      "args": ["D:/aicode/dist/cli.js", "--acp", "--acp-history", "--acp-files", "--tasks", "--write", "--snapshots", "--check-code"],
      "env": {}
    }
  },
  "acp.logTraffic": false,
  "acp.autoApprovePermissions": "ask"
}
```

打开可信的项目目录，在命令面板执行 `ACP: Connect to Agent`，选择 AICode。按 Ctrl+Shift+A 聚焦聊天。写文件时逐次审批。使用 `--tasks` 后，如果模型制定了计划，桥接器会通过 [plan 通知](https://agentclientprotocol.com/protocol/v1/agent-plan)同步步骤。客户端可自行决定如何显示。

## 附件和编辑器缓冲区

- 支持 [ACP 内容块](https://agentclientprotocol.com/protocol/v1/content)中的文本、资源链接、嵌入的文本资源和图片。嵌入的文本进入请求和问答历史，按不可信数据处理。可附最多三张 PNG、JPEG 或 WebP，模型须支持视觉输入。
- 使用支持 `input_audio` 的 Chat Completions 模型可显式开启 `--acp-audio`，每次接受一段 WAV 或 MP3。SDK 使用 `audio: true`。Anthropic Messages 不支持该选项。所有输入受单条 1 MiB 协议帧限制，包含 JSON 和 Base64 开销。音频和图片本身不进入问答历史。
- `--acp-files` 对应 SDK 的 `files: true`。仅在客户端声明 [文件系统能力](https://agentclientprotocol.com/protocol/v1/file-system) 时提供 `readBuffer`。可读工作区中已有的普通文本文件，包括尚未保存的内容，单个缓冲区上限 131072 个 UTF-16 单元。
- 同时开启 `--write` 且客户端支持写入时可用 `writeBuffer`。整份替换需要客户端一次性确认，提交前重新核对缓冲区版本。客户端控制最终保存，读写之间仍可能发生并发编辑。磁盘快照、诊断及验收不覆盖尚未保存的缓冲区，客户端写入不进入 AICode 磁盘撤销日志。需要快照保护时请用常规磁盘编辑工具。

## 编辑器终端

在支持 [ACP 终端](https://agentclientprotocol.com/protocol/v1/terminals) 的可信编辑器中使用 `--acp --exec --acp-terminal`。客户端必须在初始化时声明 `clientCapabilities.terminal: true`，否则初始化失败。此模式与 `--allow`、`--sandbox`、`--processes`、`--pty` 互斥。

`run` 仍须一次性批准。桥接器将程序、独立参数与工作区路径传给 `terminal/create`，把终端编号附在工具进度中，再调用 `terminal/wait_for_exit` 和 `terminal/output`。请求保留最近 8192 字节的输出，内容可能传给模型。取得终端编号后，即使超时或取消也会尝试 `terminal/release`。创建期间取消会额外等待编号最多 1.5 秒。编号未及时到达或连接中断时，需由客户端回收进程。编辑器负责工作目录、环境变量、命令权限和参数解释，请不要让它把 argv 拼成未经转义的 Shell 字符串。

无法创建客户端终端时，`run` 会返回错误。固定的 `--verify` 仍由 AICode 在本机独立执行，客户端返回成功不会替代本机验收。

## SDK

为每条连接使用独立的 Harness。把同一桥接器的 `approveTool` 传给 `createHarness`，让编辑器参与写入和执行审批。需要终止连接时可中止 `signal`。

```ts
import { acp, createHarness, modelFromEnv } from 'aicode-harness'

const root = process.cwd()
const bridge = acp({ root, permissionTimeoutMs: 60_000 })
const controller = new AbortController()
const app = await createHarness({
  root,
  model: modelFromEnv(),
  temporarySessions: true,
  approveTool: bridge.approveTool,
})
try {
  await bridge.run(app, process.stdin, process.stdout, controller.signal)
} finally {
  await app.fiber.dispose()
}
```

SDK 持久化需设置 `acp({ root, persistent: true })`，为 `createHarness` 指定该工作区独用的 `databasePath` 并设置 `temporarySessions: false`。启用编辑器终端时，设置 `acp({ root, terminal: true })`，同时将 `exec: true`、`approveTool: bridge.approveTool` 和 `executeCommand: bridge.executeCommand` 传给同一个 Harness。

## 兼容边界

- 一条连接最多保留 128 个活动会话，同时只处理一个提示或一次历史回放。仅 `--acp-history` 启用跨进程加载、列举、重命名和恢复。中断的未完成轮次、工具原始输出和私有推理不参与回放。
- [stdio](https://agentclientprotocol.com/protocol/v1/transports) 每条输入消息上限 1 MiB，不接受批次。客户端应在等待最终响应时持续读取并处理权限请求。关闭输入、断开输出或中止连接都会取消当前工作。自定义模型和工具需要响应 `AbortSignal`。
- 当前仅允许启动时显式配置的 MCP 服务。`session/new`、`session/load` 和 `session/resume` 不能添加 MCP 进程或工作区，也不能覆盖系统提示。默认拒绝客户端附带的非空 `mcpServers`。无法关闭客户端注入时，可显式使用 `--acp-ignore-mcp`（SDK 使用 `ignoreMcp: true`）丢弃该列表。列表中的服务不会启动，也不会作为工具提供给模型。当前使用 ACP v1。
- 输入输出使用专用管道。加载自定义插件时请将日志发到标准错误，避免污染协议流。
