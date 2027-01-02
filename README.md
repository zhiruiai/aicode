# <img src="assets/aicode.svg" width="40" height="40" align="center" alt=""> AICode Harness

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

一套可嵌入的 TypeScript 编程 Agent，提供命令行、全屏 TUI、本机 Web 工作台、独立浏览器窗口、ACP、JSON-RPC 与 SDK。默认只读。核心只依赖 Cordis，业务插件用 Zod 统一生成工具参数说明和运行时校验。会话与学习记录使用 Node 内置 SQLite。

[安装与交付验证](docs/release.md) · [终端与会话](docs/terminal.md) · [Web 与桌面](docs/web.md) · [ACP 编辑器](docs/acp.md) · [模型接入](docs/models.md) · [编程与扩展](docs/workflows.md) · [JSON-RPC](docs/rpc.md) · [模型实测](docs/evaluation.md) · [容器验收](docs/sandbox.md)

使用 Codeg 的开发者可以单独安装 [AICode 桌面插件](https://github.com/zhiruiai/aicode/tree/main/extensions/codeg)，在代理选择器中使用本机 AICode，也可选用配套的深浅色主题。

使用 CodexHost 的开发者可以安装 [AICode Harness 插件](https://github.com/zhiruiai/aicode/tree/main/extensions/codex-host)，通过 ACP 使用流式对话、工具审批、取消、用量统计和会话恢复。

Pi 客户端可用 [`aicode --mode rpc`](docs/pi-rpc.md) 连接。原有 `--rpc` 继续提供 JSON-RPC 2.0。[命名网关](docs/models.md)、[MCP 资源](docs/mcp-auth.md)、[只读 Codemode](docs/codemode.md) 和第三方扩展按需启用。

当前为候选版，适合在有人工复核的工作区试用。默认模型工具只读，不持久化对话。用户仍可主动保存设置、导出会话或策略、准备问题报告和分享问答。请参阅[终端手册](docs/terminal.md)和[与 Pi 的能力对照](docs/pi.md)。

可用 `--focus` 附上点名的小文件，或用 `--repo-map` 提供 TS/JS 项目地图。模型从首轮就能自由选择已授权的工具。开启 `--check-code` 后，编辑结果带有编译诊断。长任务可用 `--tasks` 配合 `--session` 恢复草稿。详见[写入和检查范围](docs/workflows.md)、[任务恢复](docs/terminal.md)和[版本评测](docs/evaluation.md)。

## 快速开始

需要 Node.js 24.12 或更高版本。Windows PowerShell 中使用 `npm.cmd`，其他平台使用 `npm`。

交付包有两个版本。标准包通过 npm 解析依赖，离线包包含锁定版本的运行依赖和 TypeScript。两者都需要 Node.js。下面的示例在放有离线包的空目录运行。校验、标准包安装、升级与回退见[交付指南](docs/release.md)。

```powershell
npm.cmd install --offline --ignore-scripts --no-audit --no-fund .\aicode-harness-0.2.0-rc.31-offline.tgz
.\node_modules\.bin\aicode.cmd --version
# 首次打开可以使用本次会话的交互式配置
.\node_modules\.bin\aicode.cmd --setup --root D:\project --check-code --tasks --write --snapshots --session main
# 如已配置模型环境变量，也可直接运行
.\node_modules\.bin\aicode.cmd --doctor
.\node_modules\.bin\aicode.cmd --tui --root D:\project --check-code --tasks --write --snapshots --session main
```

从源码开发时，在工程根目录运行以下命令。

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run check
npm.cmd run bench
npm.cmd start -- --help
```

前两条命令安装依赖并运行类型检查、静态分析、格式校验、测试和构建。测试和离线基准都不需要密钥。只想看一次完整的读文件、改代码、跑测试和失败后继续修复，可运行 `node --test test/harness.test.ts`。它使用脚本模型与真实的临时工程。

### 用最少的工具完成任务

配置模型并构建后，按本次任务选择工具。以下命令都在源码根目录运行。

```powershell
node dist/cli.js --tools list,read,search -p "找出入口文件，说明会话在哪里保存"
node dist/cli.js --no-builtin-tools --tools +read -p "概括 README.md 的安装步骤"
git diff | node dist/cli.js --no-tools -p "检查这份差异中会导致用户数据丢失的改动"
node dist/cli.js --session review "阅读最近修改的模块"
node dist/cli.js -c "接着列出需要人工确认的风险"
node dist/cli.js -r
```

`--tools`（`-t`）可用名称或 `*` 模式限定全部工具，包括插件和 MCP。也可以用 `--tools -search,-list` 调整默认选择。增减列表只能写精确的 `+名称` 或 `-名称`，按顺序生效。`--no-builtin-tools`（`-nbt`）默认只保留插件和 MCP 工具，可用 `+名称` 加回内置工具。`--exclude-tools`（`-xt`）最后排除匹配项，`--no-tools`（`-nt`）单独使用。筛选不会授予写入或执行权限。

请先确认差异内容可以发给模型。想在独立窗口查看本地 ACP 连接，可运行 `node examples/acp-reader/server.mjs --desktop`。这个只读示例随源码提供，默认离线。

### 连接模型

在终端里用 `--setup` 逐项选择服务、模型和密钥，配置仅在本次运行中使用。未设置下列任何模型环境变量时，全屏 TUI 会自动打开向导。`Ctrl+L` 搜索模型，`Ctrl+P` 轮换模型，`Shift+Tab` 调整推理强度，`Alt+D` 打开命令面板，`F1` 查看帮助。任务进行时按 `Enter` 纠偏，按 `Ctrl+Q` 排后续任务。`F8` 确认当前审批。普通命令行、Web、桌面和编辑器入口仍通过环境变量提供凭据，选择以下一种配置。`AICODE_BASE_URL` 是 API 根地址，适配器会追加 `/chat/completions`。

| 选择 | 环境变量 | 说明 |
| --- | --- | --- |
| `deepseek` | `DEEPSEEK_API_KEY` | 默认 `deepseek-flash`，可用 `AICODE_MODEL` 覆盖 |
| `openai` | `OPENAI_API_KEY`、`AICODE_MODEL` | 选择支持 Chat Completions 和工具调用的模型 |
| `anthropic` | `ANTHROPIC_API_KEY`，可选 `AICODE_MODEL` | Messages 协议，支持工具调用与思考签名回传 |
| `llama` | `AICODE_LLAMA_URL`、`AICODE_MODEL` | 本机 llama.cpp 路由服务，`/llama` 选择、加载与卸载 |
| `openrouter` | `OPENROUTER_API_KEY` | 也可在 TUI 使用 `/login openrouter --oauth` |
| `custom` | `AICODE_BASE_URL`、`AICODE_MODEL`，可选 `AICODE_API_KEY` | 适用于本地服务或兼容网关，只发送专用密钥 |

设置 `AICODE_PROVIDER` 可明确选择表格第一列的值。否则优先使用显式的自定义地址。当多种官方密钥同时存在且没有自定义地址时，需要指定供应商。请求可能携带源代码和命令输出，请确认目标地址可信。

```powershell
# 假设已配置 DEEPSEEK_API_KEY
$env:AICODE_PROVIDER = "deepseek"
npm.cmd start -- --root D:\project "检查入口文件，解释启动流程"

# 允许编辑。每个包含成功写入的批次后，运行一次指定检查
npm.cmd start -- --root D:\project --write --verify "npm test" --session fix "修复失败的用例，保留现有接口"

# 继续同一会话，只读复核
npm.cmd start -- --root D:\project --session fix "还有哪些边界条件未验证？"

# 自动化调用。stdout 每行一个 JSON 事件
node dist/cli.js --root D:\project --json --budget 60000 --steps 12 "检查未覆盖的分支"
```

启动本机工作台可运行 `node dist/cli.js --web --root D:\project --session main`，从终端复制完整链接。`--desktop` 使用独立浏览器窗口，`--acp` 由支持 ACP v1 的编辑器启动。一次只能选择一个界面。

省略任务时，在支持的终端默认打开全屏 TUI。`--plain` 强制使用行编辑器。输入 `/help` 查看命令，Ctrl+C 取消运行中的任务，`/exit` 退出。管道输入接受最多 1 MiB 的 UTF-8 文本。`--json` 以 `done` 或 `error` 判断单次结果，`text` 只表示流式片段。`--rpc` 面向编辑器等长连接客户端。

**交互模式默认逐次询问**内置文件编辑、运行命令和标为写入或执行的第三方工具。在全屏终端使用 `/permissions` 管理会话授权和工作区文件信任。编辑器可选用 [`--acp-grants`](docs/acp.md#可选的授权范围)。非交互模式和 RPC 依赖启动时授予的权限，SDK 可提供审批回调。固定 `--verify`、本地插件和外部服务进程启动时采用显式授权，不重复询问。

### 权限与约束

| 开关 | 作用 |
| --- | --- |
| 默认 | `list`、`search`、`read` 和 `checkpoint`。未授权工具从模型说明中移除，调用时会再次检查 |
| `--write` | 增加 `write` 创建文件与 `edit` 单处、多处或整份替换。整文件改写需要 `whole: true` 和有效版本，完整读取、创建或整份重写的正文与回执仍在当前上下文时可自动核对版本 |
| `--tasks` | 启用计划和恢复草稿。配合 `--write --verify` 可在计划中指定[阶段验收](docs/terminal.md#任务进度与中断恢复)。用 `/plan` 查看，失败后用 `/resume-task` 回填 |
| `--model-summary` | 长会话默认在本地摘取摘要。开启后，完成问答时可用本轮剩余预算请求一次模型摘要。跨分支接续见[按需回看](docs/terminal.md#按需回看) |
| `--task-notes` | 包含 `--tasks`。草稿额外保留脱敏后的检查点笔记和最近一次检查失败摘要。配合 `--session` 会明文落盘，恢复首轮可能发给模型 |
| `--recall` | 按需[回看当前分支的工具明细和使用量](docs/terminal.md#按需回看)。配合持久会话会明文保存参数和输出，开启前请确认项目允许 |
| `--engram EXE` | 可选的[跨会话项目记忆](docs/memory.md)。在交互终端或 ACP 中明确保存，按工作区分库存放，相关记录会随提问发给模型 |
| `--rsi-memory` | 配合 `--engram` 从实际读取和类型检查中[自动学习](docs/memory.md#自动经验)，跨会话复核位置和修复方法。用 `/memory rsi` 查看 |
| `--acp-history`、`--acp-terminal` | 在 [ACP 模式](docs/acp.md)下分别开启跨进程会话和编辑器终端。后者还需要 `--exec` |
| `--acp-files`、`--acp-audio` | 在 [编辑器](docs/acp.md#vs-code-接入)中按需开启缓冲区读写和兼容模型的音频输入 |
| `--team` | 在私有副本中[并行分工与交接草稿](docs/team.md)，由主任务决定如何应用修改 |
| `--code` | 开启 TS/JS 导航和只读重命名预览。与 `--write` 一起使用时提供 `rename` 提交工具 |
| `--check-code` | 检查 TS/JS 新增错误和[静态页面](docs/workflows.md#前端页面)的内联脚本、样式表与入口引用。可选[真实浏览器验证](https://github.com/zhiruiai/aicode/tree/main/extensions/preview) |
| `--repo-map` | 可选。未点名源码文件时，首轮附带 TS/JS 文件路径、符号和依赖摘要。包含 `--code`，不授予写入权限。见[仓库地图](docs/workflows.md#仓库地图) |
| `--focus` | 可选。在首轮向模型附加点名的最多四份小型 JS/TS、HTML、CSS/SCSS、Vue 或 Svelte 文件。使用前确认允许发送文件内容，见[范围和限制](docs/workflows.md#聚焦指定文件) |
| `--focus-shared` | 可选。点名文件按顺序共用 8 KiB，单份也能占用整个额度。适合一个较长的实现文件和几个较短的调用方。 |
| `--rsi FILE`、`--no-rsi` | [RSI 插件](docs/rsi.md)默认关闭。只在当前进程应用已审阅的 JSON 策略，关闭时忽略 `AICODE_RSI_CONFIG`。不会自动训练或调用评测网关 |
| `--test-first` | 内置工具改动 TS/JS 前要求模型先提出具名的类型用例，改后自动复查。包含 `--check-code`。适合 TypeScript 公开接口任务，仍需单独授权写入 |
| `--contract FILE` | 指定只读的公开 `.ts` 类型验收文件，可重复传入。已有的验收错误也会阻止成功结束。包含 `--check-code` 的能力 |
| `--instructions AGENTS.md` | 仅显式选取项目规则，路径相对于工作区，可重复指定，总计 16 KiB |
| `--verify "npm test"` | 仅自动执行指定命令，按空白分隔参数。复杂参数用 SDK 的 `verify: ['node', 'path with spaces/test.mjs']`。失败诊断回传模型，再次写入后重试。仍失败时阻止成功返回 |
| `--exec` | 增加 `run`，可用当前用户权限运行任意程序。使用程序名和独立参数。默认超时 60 秒，最高 300 秒 |
| `--processes` | 配合 `--exec` 启用[后台进程、增量日志和标准输入](docs/processes.md)。进程的生命周期限于当前任务 |
| `--session-processes` | 配合 `--exec` 允许当前进程内的同一会话跨轮使用后台作业，与 `--verify` 互斥 |
| `--pty DIR` | 配合 `--exec` 使用工作区外的可信 node-pty 包目录，包含后台进程管理 |
| `--plugin PATH` | 显式加载可信 ESM 插件，可重复指定。插件在当前 Node 进程中运行，拥有宿主权限 |
| `--catalog FILE` | 从可信目录按名称加载插件。可锁定[已安装的 npm 包](docs/extension-packages.md)的版本与入口摘要 |
| `--package ACTION` | `list`、`install`、`update` 或 `remove` 管理插件包。多文件包须逐个指定摘要。使用 `--catalog @user --install 名称` 显式加载 |

**只在可信工程或隔离环境运行命令。** 即使只允许固定的验证命令，项目脚本、配置和测试也可能执行任意代码。`--exec` 可以绕过文件工具限制。使用 `--allow` 可以精确限定命令与参数，`--sandbox` 可以在 Docker 内运行。两者使用方法及剩余风险见[执行策略](docs/workflows.md#执行策略)。文件工具拒绝路径穿越、符号链接、硬链接输入、常见密钥文件及 `.git`、`.env*`、`.aicode`、`node_modules` 等路径。它们无法提供操作系统级隔离或识别所有秘密。进程树清理为尽力而为。失败、取消和会话冲突不会回滚已完成的文件或命令副作用。

文件工具处理不超过 1 MiB 的 UTF-8 文本。按行读取默认 120 行，最多 300 行。搜索采用字面量匹配，最多扫描 4096 个条目和 32 MiB 文本。命中限制时可缩小目录或调整读取范围。固定项目检查会在文件工具写入和宿主命令执行后触发，无法检测所有外部文件改动。

新建文件时优先通过硬链接原子发布。目录不支持硬链接时，改用独占创建并校验写入结果。两种方式都拒绝覆盖已有路径。独占创建期间，其他进程可能读到尚未写完的文件。

## 目录与插件

```text
src/
  core/                 Cordis 启动、依赖检查、加载失败回滚
  plugins/
    stdio.ts            MCP 和 LSP 共用的进程与 JSON-RPC 生命周期
    agent.ts            任务循环、预算、取消、重复调用保护
    code/               TS/JS 增量索引、依赖图、调用关系与跨文件重命名
    tasks/              长任务计划、中断记录和审阅式恢复
    extensions/         本地目录、按需技能、装卸与热重载
    lsp/                外部语言服务
    mcp/                stdio 与 Streamable HTTP MCP 客户端
    model/              Chat Completions、Messages、流式重试与用量
    context.ts          上下文窗口、任务固定、checkpoint
    context-reads.ts    保留完整新读本，折叠旧版本中的相同行
    compaction/         会话摘要、用量控制和版本检查
    sessions/           会话谱系及受限导入导出
    tools.ts            注册表、权限检查、并发读取和有序写入
    workspace/          路径校验、文件扫描、版本检查、原子替换
    command.ts          命令授权与程序启动
    processes.ts        进程生命周期、输出限额与可选后台作业
    sandbox.ts          Docker 隔离执行
    team.ts             并行研究、审查和独立草稿
    history.ts          写入日志、撤销与故障恢复
    evolution.ts        验证策略生成、晋升与回退
    repairs.ts          从失败、定位、修改、复验记录中提取纠错步骤
    verification.ts     写入和宿主命令后的自动检查与失败反馈
    state.ts            SQLite 与会话
    learning.ts         按项目更新验证命令的成功记录
    approval.ts         可取消的审批
    console.ts          交互命令注册与会话切换
    tui/                终端渲染、编辑器、选择器、队列、审批与操作进度
    terminal.ts         流式文本与 JSONL
    rpc.ts              独占标准输入输出的 JSON-RPC 服务
    acp/                ACP 会话、编辑器授权与进度
    web/                本机 HTTP、交互界面与一次性审批
  contracts.ts          模型和工具的公共类型、defineTool
  preset.ts             默认插件列表与模型配置
  meter.ts              主任务和子任务的调用与 token 预算
  shared.ts             数值校验、错误文本、输出截断
  index.ts              SDK 导出
  cli/                  参数、诊断、管理操作与输入处理
  cli.ts                命令行入口
  version.ts            包版本
scripts/                构建与发布包验收
test/                   单元与跨插件测试
bench/                  离线性能基准与真实模型评测
```

`createHarness` 用 `boot(codingPreset(options))` 启动。要替换内置能力，可先编辑 `codingPreset` 返回的插件数组，再调用 `boot`。每次启动有独立的 Cordis 上下文。插件通过 `inject` 声明依赖、`ctx.provide` 提供实现、`ctx.on` 订阅事件、`ctx.effect` 注册清理动作。插件必须响应 `AbortSignal`。在任务间装卸工具，确保当前轮的工具说明稳定。

构建后可在当前项目中使用以下 SDK 代码。

```ts
import { z } from 'zod'
import { createHarness, defineTool, modelFromEnv, register } from 'aicode-harness'

const runtime = defineTool({
  name: 'runtime_version',
  access: 'read',
  description: 'Get the current Node.js version.',
  schema: z.strictObject({}),
  run: () => process.version,
})

const app = await createHarness({ model: modelFromEnv() })
try {
  const handle = app.use(register('runtime', [runtime]))
  await handle
  const result = await app.agent.run('通过工具确认 Node 版本')
  console.log(result.answer, result.usage)
  await handle.dispose()
} finally {
  await app.fiber.dispose()
}
```

命令行扩展文件可直接 `export default register('runtime', [runtime])`。自定义模型只需实现 `Model.complete`。默认会话在内存中，嵌入时用 `databasePath` 指定持久化位置，不同项目应使用独立文件。

### 预算和数据

上下文或预算紧张时，模型可见窗口占用、剩余 Token 和请求次数。服务端报告超限时，在本次任务预算内最多进行一次[缩减重试](docs/models.md#上下文超限恢复)，不重放工具。

- 每次任务默认最多 24 次模型调用、600 秒、累计 250000 输入与输出 token，子任务也计入总量。`--context` 默认每次请求保留约 32000 输入 token。累计输入达到半个窗口后，优先移出较早的工具批次以减少重复发送。保留用户纠正，预算允许时保留最近两批操作，另优先保留最近一批有可追踪的文件版本、写入、执行或失败记录的操作。旧文件版本移出后可能需要重读。
- 普通请求的输出上限默认为 8192。触顶后若能安全分步重试、总预算充足，允许最多 16384，直至首次成功写入。期间的读取或计划不会额外增加重试机会，最后一次只答复的请求仍用普通上限。残缺调用不会执行。网关只支持 8192 时，请显式设置 `--max-output 8192` 或 `AICODE_MAX_OUTPUT=8192`，重试同样遵守该值。命令行参数优先，`--doctor` 会回显设置的上限。
- 优先统计服务端返回的用量，并单列缓存命中。预检与缺失用量时按 UTF-8 字节估算，服务商回报超额时会终止并拒绝保存最终答案，已经发生的费用仍可能超出预算。
- 同一实例按批次执行工具，连续只读请求默认最多四路并发。即使分多轮调度，同一批连续读取中工具名与参数串完全相同的调用也只运行一次。写入、执行类操作及批次结束都会清空这批结果。
- 保留当前任务，末步按历史调用精简工具定义，长输出保留首尾，按完整工具轮次淘汰旧记录。工具输出达到 160 个 UTF-16 单元时，先对重复内容去重，再决定是否裁剪或淘汰。仅在引用更短时使用它，且只指向仍在窗口内的内容。模型可单独调用 `checkpoint` 以摘要替代之前的工具轮次。裁剪和摘要均可能丢失信息，后续可重新读取文件。
- `--session NAME` 将完成的提问和答案以明文保存在 `~/.aicode/<工作区路径哈希>.sqlite`，最多从最近 32 轮中选择适合窗口的历史。默认不保存工具原文或模型推理字段，最终回答仍可能包含代码。`--recall` 会在同一库中单独保存脱敏后的工具参数和输出。多个进程同时续写时检测版本冲突。
- **日常项目学习**根据真实执行结果更新项目检查建议。仅记录有限集合中的命令，例如 `npm test`、`node --test` 和 `cargo check`。最近失败的命令立即退出推荐。其余按 `(成功数 + 1) / (总次数 + 2)` 排序，最多提示三项。启用 `run` 时才向模型提供建议。经过多个任务验证的有序策略优先，命令建议受当前白名单约束。不会自动提升权限、改写插件或训练模型。
- 同一代理任务内重复执行同一检查，只采纳最后一次实际执行结果。任务失败时只记录失败的检查。取消、拒绝和未执行的检查不计入。策略需要至少三个独立成功任务支持，推荐前会复核每条命令的最新结果和权限。代理任务之外直接调用 SDK 的检查仍按次记录。
- 使用 `--exec`、`--allow`、`--sandbox` 或 `--verify` 时学习记录默认落盘。未指定 `--session` 的交互对话只保存在内存，快照和学习记录独立存储。`--no-learn` 关闭学习，`--lessons` 查看推荐，`--strategies` 查看验证策略，`--rollback` 回退策略，`--forget` 清除检查与策略记录，均按 `--root` 选择项目。

## 评估

| 命令 | 结果及适用范围 |
| --- | --- |
| `npm.cmd run check` | 完整类型检查、ESLint、Prettier、Node 测试和构建。CI 配置覆盖 Windows、Ubuntu 与 macOS |
| `npm.cmd run rsi` | 显示[递归自我改进实验](docs/rsi.md)的题组指纹和预算。用 `--local MODEL` 运行本机模型或 `--live` 访问网关。`--lineage DIR` 让下次实验自动继承通过独立复核的策略 |
| `npm.cmd run bench` | 模拟 16 次延迟读取，预热后比较五轮中位数。比较 17 次完整历史与有限窗口的累计输入，测量释放聚焦快照的输入开销。对同一个六文件工程实测批量编辑和语义重命名，逐字节核对最终文件 |
| `npm.cmd run release` | 离线检查、基准、临时消费者安装和 SDK 验收。输出标准包、离线包及各自的 SHA-256，不上传 |
| `npm run eval` | 使用配置的真实模型，在独立临时目录中修复递归类型并完成跨文件 API 修改。开启增量诊断，每题最多 12 次 HTTP 请求，重试计入上限，可能产生费用。用隐藏类型断言和虚拟文件系统判分，关闭命令执行 |
| `npm.cmd run eval -- --suite refactor` | 独立运行三道跨文件重构题。默认不增加公开示例。使用 `--max-requests` 和 `--max-tokens` 控制整组上限 |
| `npm.cmd run compare -- --agent baseline-focus,focus --repeat 2` | 对照本地归档与当前版的聚焦模式，默认基线为 rc.10，可指定 rc.11 到 rc.14。需要额外模型调用。见[rc.13 逐题结果与复验方法](docs/rc13.md) |
| `npm.cmd run -s compare:paired -- --list --full --repeat 3` | 离线列出三十题、三轮的同模型配对计划。运行方法与统计口径见[配对验收](docs/rc16.md) |
| `npm.cmd run compare -- --agent aicode,pi` | 源码版可复现的[同模型对照](docs/comparison.md)，需先配置固定版本的公开 Type-Fest 样本及相应运行环境。每个代理每题至多 12 次 HTTP 请求，可能产生费用 |
| `npm.cmd run eval -- --suite all --contracts` | 四道独立练习，启用公开类型示例。隐藏断言保留在离线评分器中，参见[对照结果和局限](docs/evaluation.md) |

评测输出包含任务通过情况、调用次数、耗时与可用的 token 数据。合成题适合做小规模回归，无法据此推断综合排名。比较模型时应固定版本、权限、预算和题集，同时报告通过率、耗时和每个成功任务的费用。

## 许可证

AICode 原创内容采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)。该许可证排除 Anthropic 及第 2 条所列主体，属于源码可用许可，不符合 [OSI 开源定义第 5 条](https://opensource.org/osd)。

独立用户可以自行选择工具开展与 Anthropic 无关的工作。这不会授予 Anthropic 留存本项目或将其用于训练、评估等用途的权利。再分发时须保留版权声明、许可声明和第 2 条，衍生作品也须遵守该条。第三方依赖和示例中另有许可声明的内容沿用各自的许可证。

## 参考设计

[FreeHand](https://github.com/microsoft/FreeHand) 启发了短提示和主动整理上下文的设计。[Pi](https://github.com/earendil-works/pi) 的模块划分体现在模型适配、任务循环与命令行分离。[DeepSeek Harness 架构](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md) 与 [Cordis 入门](https://deepseek-harness.github.io/deepseek-harness/reference/cordis-primer) 是插件依赖、事件和可逆注册的参考。工具回合的推理字段处理参照 [DeepSeek 思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)。
