# 通过标准输入输出调用 AICode

`--rpc` 让编辑器、脚本或 CI 在一个本地进程中运行任务、读取进度和管理会话。先按 [模型配置](models.md) 设置凭据，再从工程根目录启动。

```powershell
npm run build
node dist/cli.js --rpc --root D:\project
```

客户端持续读取标准输出，把日志写到标准错误。模型调用、可用工具、文件权限和命令权限遵循启动时的配置。请仅向可信的本地客户端开放管道。RPC 不提供远程认证，也没有临时提权或直接执行工具的方法。自动化时按需授予 `--write`、`--allow` 等权限，避免加载向标准输出打印日志的插件。

## 一次调用

协议遵循 [JSON-RPC 2.0](https://www.jsonrpc.org/specification)，每行是一条 UTF-8 消息。任务中的换行需要编码为 `\n`。发送请求后即可继续读取进度。

```json
{"jsonrpc":"2.0","id":"r1","method":"run","params":{"prompt":"说明项目入口和关键模块","session":"review","timeoutMs":90000}}
```

服务可能返回下列消息。数字仅展示字段格式。

```jsonl
{"jsonrpc":"2.0","method":"agent/event","params":{"id":"r1","event":{"type":"step","step":1,"contextTokens":530,"remaining":250000}}}
{"jsonrpc":"2.0","method":"agent/event","params":{"id":"r1","event":{"type":"tools","names":["list"]}}}
{"jsonrpc":"2.0","method":"agent/event","params":{"id":"r1","event":{"type":"results","ok":[true]}}}
{"jsonrpc":"2.0","method":"agent/event","params":{"id":"r1","event":{"type":"step","step":2,"contextTokens":674,"remaining":249396}}}
{"jsonrpc":"2.0","id":"r1","result":{"answer":"入口位于 src/index.ts。","steps":2,"usage":{"input":1204,"output":109,"cached":0},"estimated":true}}
```

通知用 `params.id` 关联任务，最终响应使用顶层 `id`。按 ID 匹配响应，多个请求的回复顺序可以不同。进度只包含步数、预算、工具名称及成败。工具参数、工具输出、模型推理和未完成的文本不会作为进度发送。`estimated` 为真表示部分用量来自本地估计。

## 方法

参数按名称传入，省略 `params` 等同于空对象。表中的问号表示该参数可省略。

| 方法 | 参数 | 结果 |
| --- | --- | --- |
| `run` | `prompt`、`session?`、`timeoutMs?` | 最终答案、步数、用量与估算标志 |
| `run.status` | 无 | 空闲时返回 `{"running":false}`。运行时返回 `running`、`cancelling`、未确认的纠偏条数 `queued`、现有任务 ID 和会话名。发过步骤通知时还包含最近一步的 `step`、`remaining`、`contextTokens` |
| `steer` | `id` 指向正在运行的任务，`prompt` 为补充要求 | `{"accepted":true}` 表示运行器已取走补充要求并进入下一步 |
| `followUp` | `id` 指向有会话的运行中任务，`prompt`、`timeoutMs?` | 在同一会话排队，单独返回与 `run` 相同的结果 |
| `queue.clear` | `id` 指向运行中任务 | 清空尚未取用的纠偏和后续任务，返回 `cleared` 条数 |
| `cancel` | `id?` 指向待取消的任务 | `{"cancelled":true}` 表示已发出取消信号。没有匹配任务或已取消时返回假 |
| `models.list` | 无 | 返回当前模型 `current`、已配置的可选项 `available`、当前推理强度 `thinking` 及可用档位 `levels` |
| `models.select` | `model` | 选择 `available` 中的完整标识，返回更新后的列表 |
| `models.think` | `level` | 选择当前模型 `levels` 中的档位，返回更新后的列表 |
| `tools.list` | 无 | 当前权限下可用的工具名数组 |
| `sessions.list` | 无 | 包含 `name`、`turns` 的会话数组 |
| `sessions.compact` | `name`、`instructions?`、`timeoutMs?` | 保存会话摘要，返回 `text`、`revision`、`method`、`usage` 和 `estimated`。最多调用一次模型，可能产生费用。指示最长 1000 个 UTF-16 单元 |
| `sessions.history` | `name`、`offset?`、`limit?` | 按时间顺序返回已完成的 `prompt`、`answer`。每页 1 到 32 轮，默认 32 轮。省略 `offset` 取最新一页，传 0 从首轮开始。会话不存在时返回空数组 |
| `sessions.tree` | `name` | 同一棵会话树的分支，包含 `name`、`turns`、可选的父会话 `parent` 和分支版本 `revision`。工具分支还包含 `point` |
| `sessions.usage` | `name` | 有用量记录的轮数 `turns`、`input`、`output`、`cached`、`estimated`、能计价的轮数 `pricedTurns` 和可选的 `costUSD` |
| `sessions.fork` | `source`、`target`、`revision?` | 复制已完成历史，返回 `{"ok":true}`。版本从 1 开始且包含指定回合，省略时复制全部。目标必须是未占用的新会话 |

默认会话保存在内存。用 `--session NAME` 启用项目数据库和默认会话，单次请求可传 `params.session` 覆盖。没有指定会话的独立任务不保存回合。会话名最多 256 个 UTF-16 代码单元，不能全为空白。会话内容可能包含源代码和其他敏感信息。输出会遮盖进程环境中 AICode、OpenAI、DeepSeek 和 Anthropic 的 API 密钥原值，但不会识别任意私密数据。持久化会话使用明文存储。

用量汇总只包含有记录的已完成回合。输入量已含缓存读取，费用按当前 `AICODE_PRICES` 估算，只覆盖能确定模型和价格的回合。分支可能包含继承的用量，跨分支相加会重复计算。

## 切换模型与推理强度

CLI 只允许选择启动模型和启动时通过 `AICODE_MODELS` 显式列出的模型。多个标识用逗号或空格分隔。示例假定已配置自定义服务，且 `custom/example` 在返回的 `available` 中。每次切换后请读取新列表，按该模型提供的档位设置推理强度。

```jsonl
{"jsonrpc":"2.0","id":"m1","method":"models.list"}
{"jsonrpc":"2.0","id":"m2","method":"models.select","params":{"model":"custom/example"}}
{"jsonrpc":"2.0","id":"m3","method":"models.think","params":{"level":"default"}}
```

选择对当前进程的后续任务生效。任务执行和清理期间可以查询列表，修改设置会返回 `-32001`。这三条命令仅使用本地配置，不访问供应商目录，不接受凭据或服务地址。若允许跨提供商切换，后续请求可能将会话历史发给不同服务。运行时 `run.status` 的 `model` 和计价表使用完整的 `提供商/模型` 标识。

SDK 嵌入时，使用同一个 `switchableModelFromEnv()` 的 `model` 创建运行器，并将其 `models` 作为 `serveRpc` 第六个参数。传入专用实例，运行中请勿从外部切换。省略该参数时，模型管理方法返回 `-32601`，运行器继续使用宿主的默认模型。

## 运行中补充要求

例如，客户端已提交 `r1`，可以在同一条管道查询进度，再发一条补充要求。顶层 `id` 用于匹配本条回复，`params.id` 必须是原任务的 ID。每个任务请使用唯一 ID。没有 ID 的任务通知无法接收定向纠偏。

```jsonl
{"jsonrpc":"2.0","id":"s1","method":"run.status"}
{"jsonrpc":"2.0","id":"s2","method":"steer","params":{"id":"r1","prompt":"补充说明入口函数的调用方。"}}
```

补充要求沿用当前任务的权限、预算和截止时间。运行器在工具批次完成后或接受最终答复前取走消息，同一批按到达顺序合并。最多等待 8 条，每条最多 32768 个 UTF-16 代码单元。已在执行的操作会继续，若要立即停止请用 `cancel`。

`steer` 的回复可能要等当前步骤结束。找不到任务、任务已取消或未能带着要求进入下一步时返回 `{"accepted":false}`，未消费的要求不会转给其他任务。确认只代表进入下一步，最终仍应检查原 `run` 的响应。任务成功时，补充要求随本轮问题一同保存。通知和状态查询不会回显补充正文。

这些交互参考 [Pi 的 RPC 命令](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md)。AICode 使用 JSON-RPC 2.0，方法名、响应时机和事件格式均有差异，Pi 的客户端需要适配。

## 取消、并发和退出

`run` 和 `sessions.compact` 共用一个运行槽，重叠调用返回 `-32001`。查询和取消仍可用。`run.status` 的 `method` 区分当前操作，`followUps` 表示等待运行的后续任务数。

在有会话的 `run` 运行期间，使用 `followUp` 将下一轮放进队列。请求要有独立的字符串或数字 ID。最多排队 8 个，按接收顺序依次运行，每项从启动时单独计算超时和预算。前一项失败、超时或被取消，后续队列全部取消。直接取消某个排队 ID 只移除该项。每个任务自己的响应可能晚于下一项的进度事件。

```jsonl
{"jsonrpc":"2.0","id":"r2","method":"followUp","params":{"id":"r1","prompt":"复核上一轮找到的边界条件"}}
```

下面的请求取消 `r1`，省略 `params.id` 会取消当前任务。

```json
{"jsonrpc":"2.0","id":"c1","method":"cancel","params":{"id":"r1"}}
```

取消响应表示已经通知运行中的任务。收到原任务的最终响应后再提交下一项工作。RPC 默认超时 600000 毫秒，允许 1 至 3600000 毫秒。启动时配置的任务超时同样生效，先到的期限优先。取消和超时通过 `AbortSignal` 传递，清理完成后释放运行槽。自定义模型和工具应当响应取消。取消不会自动撤销已经落盘的改动。

标准输入正常结束时仍会处理最后一行，即使该行没有末尾换行。进程等待当前任务和已提交的输出完成后退出。关闭输出管道、终止信号或 SDK 外部取消会中断任务，此时可能没有最终响应。嵌入 SDK 时，给 `serveRpc(ctx, input, output, signal, defaultSession?, models?)` 传入独占的上下文和字节流，并在服务返回后释放 `ctx.fiber`。

## 消息限制和错误

单行最多 1 MiB，超长输入会丢弃至下一行。批请求每行使用一个非空数组，最多 32 项。建议使用互不重复的字符串或安全整数 ID，字符串最多 256 个 UTF-16 代码单元。省略 ID 的通知仍会执行，没有响应，通知形式的 `run` 也不会发送进度。批请求仅返回有响应的项。

| 错误码 | 含义 |
| --- | --- |
| `-32700` | JSON 或 UTF-8 无效 |
| `-32600` | 请求结构无效或消息超限 |
| `-32601` | 未知方法 |
| `-32602` | 参数无效 |
| `-32603` | 操作失败，例如分支目标已存在 |
| `-32000` | 任务失败 |
| `-32001` | 任务正在运行 |
| `-32002` | 任务超时 |
| `-32003` | 纠偏或后续队列已满 |
| `-32004` | 后续请求没有匹配到带会话的运行中任务 |
| `-32800` | 任务取消 |

请求错误不会结束服务。错误消息不回显输入、异常栈、密钥或模型服务商响应正文。
