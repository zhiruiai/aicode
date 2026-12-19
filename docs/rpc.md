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
| `cancel` | `id?` 指向待取消的任务 | `{"cancelled":true}` 表示已发出取消信号。没有匹配任务或已取消时返回假 |
| `tools.list` | 无 | 当前权限下可用的工具名数组 |
| `sessions.list` | 无 | 包含 `name`、`turns` 的会话数组 |
| `sessions.history` | `name` | 按时间顺序返回最近 32 个已完成回合，含 `prompt`、`answer`。会话不存在时返回空数组 |
| `sessions.fork` | `source`、`target`、`revision?` | 复制已完成历史，返回 `{"ok":true}`。版本从 1 开始且包含指定回合，省略时复制全部。目标必须是未占用的新会话 |

默认会话保存在内存。用 `--session NAME` 启用项目数据库和默认会话，单次请求可传 `params.session` 覆盖。没有指定会话的独立任务不保存回合。会话名最多 256 个 UTF-16 代码单元，不能全为空白。会话内容可能包含源代码和其他敏感信息。输出会遮盖进程环境中 AICode、OpenAI、DeepSeek 和 Anthropic 的 API 密钥原值，但不会识别任意私密数据。持久化会话使用明文存储。

## 取消、并发和退出

每个服务同时只允许一个 `run`，后续任务在运行槽被占用时立即得到 `-32001`。查询和取消仍可用。下面的请求只取消 `r1`，省略 `params.id` 会取消当前任务。

```json
{"jsonrpc":"2.0","id":"c1","method":"cancel","params":{"id":"r1"}}
```

取消响应表示已经通知运行中的任务。收到原任务的最终响应后再提交下一项工作。RPC 默认超时 600000 毫秒，允许 1 至 3600000 毫秒。启动时配置的任务超时同样生效，先到的期限优先。取消和超时通过 `AbortSignal` 传递，清理完成后释放运行槽。自定义模型和工具应当响应取消。取消不会自动撤销已经落盘的改动。

标准输入正常结束时仍会处理最后一行，即使该行没有末尾换行。进程等待当前任务和已提交的输出完成后退出。关闭输出管道、终止信号或 SDK 外部取消会中断任务，此时可能没有最终响应。嵌入 SDK 时，给 `serveRpc(ctx, input, output, signal, defaultSession?)` 传入独占的上下文和字节流，并在服务返回后释放 `ctx.fiber`。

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
| `-32800` | 任务取消 |

请求错误不会结束服务。错误消息不回显输入、异常栈、密钥或模型服务商响应正文。
