# 模型接入

在启动进程前通过密钥管理器或当前终端配置环境变量。请勿将真实密钥写进项目文件、命令参数或网址。

可用 `--provider`、`--model`、`--thinking` 覆盖本次进程的服务、模型和推理档位，不能同时使用 `--setup`。`--model` 原样传递给选定服务，允许模型名包含斜杠。`aicode --list-models` 需要有效的启动配置，输出本地模型选择器的 JSON 快照，包含当前模型、已知选项、轮换范围和推理档位。可用 `aicode --list-models flash` 按名称片段筛选 `available`，忽略大小写。它不会访问服务，建议选项是否可用仍取决于账号权限。

| AICODE_PROVIDER | 密钥变量               | AICODE_MODEL                                     | 协议             |
| --------------- | ---------------------- | ------------------------------------------------ | ---------------- |
| deepseek        | DEEPSEEK_API_KEY       | 默认 `deepseek-flash`                            | Chat Completions |
| openai          | OPENAI_API_KEY         | 必填，使用支持 Chat Completions 和工具调用的模型 | Chat Completions |
| anthropic       | ANTHROPIC_API_KEY      | 默认 `claude-sonnet-5-5`                         | Messages         |
| openrouter | OPENROUTER_API_KEY | 默认 `openrouter/auto-code`，可指定路由模型 | Chat Completions |
| llama | AICODE_LLAMA_API_KEY，可省略 | 必填，另需 AICODE_LLAMA_URL | Chat Completions |
| custom          | AICODE_API_KEY，可省略 | 必填，另需 AICODE_BASE_URL                       | Chat Completions |

只配置一个官方密钥时可以省略 `AICODE_PROVIDER`。配置多个官方密钥时应明确指定供应商。如果未指定供应商且设置了 `AICODE_BASE_URL`，会选择 `custom`。自定义端点只会收到专用的 `AICODE_API_KEY`。具体模型可用性取决于账号，参考 [DeepSeek 模型列表](https://api-docs.deepseek.com/quick_start/pricing/) 和 [Claude 模型列表](https://platform.claude.com/docs/en/models/overview)。

## 在编辑器中切换供应商

启用 `--acp-models` 后，编辑器可以选择启动模型和 `AICODE_MODELS` 明确列出的模型。仅配置密钥不会向编辑器开放其他模型。用逗号或空格分隔候选项，格式为 `供应商/模型名`。省略供应商时使用启动供应商。如果模型名本身以已注册的供应商名开头，请写全两部分，例如 `openrouter/openrouter/auto-code`。

假定已通过密钥管理器配置 `DEEPSEEK_API_KEY` 和 `OPENAI_API_KEY`，可在启动编辑器的 PowerShell 中运行以下命令查看候选项。检查仅使用本地配置。

```powershell
$env:AICODE_PROVIDER = 'deepseek'
$env:AICODE_MODEL = 'deepseek-flash'
$env:AICODE_MODELS = 'deepseek-v4-pro,openai/gpt-5.4'
aicode --doctor --acp-models
```

候选列表只涉及一个供应商时，ACP 继续使用原始模型名。涉及多个供应商时，所有 ID 都带供应商前缀，包括上例中的默认模型 `deepseek/deepseek-flash`。请以 `--doctor --acp-models` 的 `model` 和 `models` 为准。切换后若原推理档位不可用，会回到 `default`。同一会话的后续请求可能把历史消息、代码和工具结果发给新供应商。只列出你允许接收这些内容的服务。

## 多个自定义网关

可用 `AICODE_PROVIDERS` 为兼容 Chat Completions 的网关分别命名。下例将两个本机服务的同名模型加入选择器。将地址和模型名替换为实际配置。

```powershell
$env:AICODE_PROVIDERS = 'desk,lab'
$env:AICODE_DESK_BASE_URL = 'http://127.0.0.1:8000/v1'
$env:AICODE_LAB_BASE_URL = 'http://127.0.0.1:9000/v1'
$env:AICODE_PROVIDER = 'desk'
$env:AICODE_MODEL = 'org/code'
$env:AICODE_MODELS = 'desk/org/code,lab/org/code'
aicode --doctor --acp-models
```

名称以小写英文字母开头，最多 32 个字符，可含小写英文字母、数字和下划线。名称须唯一，不能覆盖内置供应商。每个名称必须提供对应的 `AICODE_<大写名称>_BASE_URL`，地址中请勿包含凭据、查询参数或片段。需要认证时通过密钥管理器分别设置 `AICODE_DESK_API_KEY`、`AICODE_LAB_API_KEY` 等专用变量。命名网关不会继承其他服务的密钥，重复使用密钥会导致配置检查失败。

终端可用 `/model lab/org/code` 切换。若还在启动前指定 `AICODE_LAB_MODEL=org/code`，可在 TUI 使用 `/login lab`。输入框会显示目标站点，确认无误后再输入该站点专用的密钥。密钥仅在本次进程内使用，命名网关不支持 `--save` 或订阅登录。`/logout lab` 会在本次进程中停用该网关，变更目标地址或重新启用时请重启。

## 本地路由和登录

- 用 `AICODE_LLAMA_URL=http://127.0.0.1:8080` 配置本机 [llama.cpp 路由器](https://github.com/ggml-org/llama.cpp/tree/master/tools/server)。限 IPv4 或 IPv6 回环地址及 localhost，可带 /v1。只使用专用的 `AICODE_LLAMA_API_KEY`。以其他服务启动时也可配置此地址。输入 `/llama` 选择操作，或用 `/llama list`、`/llama load 名称`、`/llama use 名称`、`/llama unload 名称`。推理请求禁用自动加载。卸载当前模型后须重新选择可用模型。
- 对 OpenRouter 可使用 [OAuth PKCE](https://openrouter.ai/docs/guides/overview/auth/oauth)。输入 `/login openrouter --oauth`，按 C 可请求复制授权链接。在浏览器中检查账户、权限及费用限额，授权后回到终端按 Enter，在隐藏框中输入一次性授权码。不同路由可能将请求转交不同下游服务。
- `/login deepseek --save`、`/login openrouter --oauth --save` 可在 Windows 用户账户下通过 DPAPI 加密保存。OpenAI、Anthropic 也支持 `--save` 保存 API 密钥。默认仅保存在内存。文件在 `%LOCALAPPDATA%\aicode-harness`。同账户进程仍有能力解密。保护失败时检查终端提示。
- 新开 TUI 前显式设置 `AICODE_CREDENTIALS=windows` 和 `AICODE_PROVIDER` 才会恢复对应提供商的已保存密钥。环境密钥优先，`--setup` 忽略已保存密钥。普通 CLI、SDK、Web 和自定义网关不自动读取。使用 `/logout deepseek --forget` 停用并删除本机保存的密钥。服务端撤销需登录提供商账户操作。
- 只想临时切换时省略 `--save`。模型选择器以 `提供商/模型名` 显示，例如 `openrouter/openrouter/auto-code`。切换提供商后，后续请求可能包含历史问答。

## 自定义端点

填写服务基址，如 `http://127.0.0.1:8000/v1`。客户端会追加 `/chat/completions`。带密钥的请求需要 HTTPS，例外为 `localhost`、`127.0.0.1` 和 `[::1]`。客户端拒绝重定向。模型会收到提示词、当前工具定义和已纳入上下文的工具输出，请选择可信端点。

SDK 可用 `modelInfo()` 在本地检查配置并读取供应商与模型名。它不会发出网络请求，也无法证明密钥有效或账号具有访问权限。`modelFromEnv()` 读取同一套配置。

```ts
import { anthropicModel, chatModel, modelInfo } from 'aicode-harness'

const selected = modelInfo()
const messages = anthropicModel({
  model: 'claude-sonnet-5-5',
  apiKey: process.env.ANTHROPIC_API_KEY,
})
const local = chatModel({
  model: 'local-model',
  baseURL: 'http://127.0.0.1:8000/v1',
  stream: false,
})
```

SDK 的 `anthropicModel` 接受自定义 `baseURL`，默认值是 `https://api.anthropic.com/v1`。客户端会追加 `/messages`，使用 [Messages 协议版本](https://platform.claude.com/docs/en/api/versioning) `2026-10-21`。正文和签名思考块按供应商格式回传。只把正文送入 `onText`。工具返回值合并到紧随助手消息的一条用户消息中，遵循 [Claude 工具调用协议](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)。支持文本、本地工具与用户图像附件。视觉能力和推理档位取决于所选模型。[终端操作](terminal.md)介绍模型选择、临时登录和附件限制。

## 用量与故障

- `usage.input` 包含从缓存读入的 token。Messages 的输入总量还包含写入缓存的 token。`usage.cached` 是已命中的子集。不要将它再次加到输入总量上。
- [DeepSeek 思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)在有工具定义时需要回传保留轮次的 `reasoning_content`。扩展请勿记录完整模型报文或推理字段。
- 两种适配器默认启用流式输出，接受 JSON 响应。每次请求默认限时 300 秒，可用 SDK 的 `timeoutMs` 调整。仅在收到成功响应前对临时网络故障或可重试状态最多重试两次。流中断或达到模型输出上限时停止当前请求，不会执行残缺的工具调用。
- 在任务中，每次实际发出的 HTTP 重试也占用一步。等待期间取消不扣下一步。若重试将占用最后的答复机会，且已有工具记录、检查没有阻塞、本次尚未输出正文，运行器会关闭工具，让模型根据已有记录说明结果和未完成的工作。最后一次请求仍需满足 Token 预算和交付检查。

## 上下文与输出超限恢复

任务预算默认合计 250,000 个输入和输出 Token。模型反复接收历史工具结果也会消耗预算。剩余额度紧张时，优先移出较旧的完整工具轮次，保留操作摘要、用户补充和最新一轮记录，为后续调用和答复留出空间。若仍不足则停止，不会自行重置预算或执行残缺写入。

从第二轮工具请求起，窗口占用达到约 80%、剩余 Token 低于当前输入估算的两倍，或只剩两次请求时，运行器会在有空间的情况下附上短用量提示。剩余量包含即将发出的请求。首轮和最终只回答的请求不额外添加此提示。

遇到明确的上下文超限错误，或服务端报告长度截断且实际输出低于申请上限时，运行器会尝试缩短历史、去掉可选附件并按完整批次淘汰旧工具记录。当前请求、用户纠偏和生效的检查点保留。淘汰的写入和失败只保留有限的操作摘要，必要时仍须重读文件。

若服务端报告长度截断且用满了单次输出上限，运行器会保留上下文，丢弃未完成的响应，提示模型下一步缩小改动。必须还能容纳下一次请求，并给最终答复留出一步。不会执行截断的工具参数或将其拼接到下次响应。

流式响应缺少结束标志或读取时连接断开，运行器会丢弃不完整的参数。在允许重试、尚未展示本次正文、预算足够且仍有工具步骤和答复步骤时，只重新请求中断的那一步。用户取消或任务超时不触发此恢复。

单次输出触顶时，如果模型先说了一句话，最后停在工具调用上，也可以分步恢复。兼容网关有时把刚好达到上限的残缺参数标为 `tool_calls`，此时会丢弃整批调用。已经展示的纯文本回答或连接中断后的可见内容不会自动重试。SDK 和命令行 `--json` 用 `step.split` 标识分步重试。

以上恢复共用一次机会。只有单次输出触顶的分步恢复，在后续工具成功写入后才能再次使用。读取文件、更新计划和被拒绝的写入都不会重置机会。上下文恢复还要求输入估算确实变小。重试不重放工具，已经消耗的调用和 Token 不会退回。失败请求缺少用量报告时，按估算输入加申请的输出上限保守扣减。SDK 事件 `agent/recover` 和命令行 `--json` 的 `recover` 事件提供缩减前后的输入估算。
