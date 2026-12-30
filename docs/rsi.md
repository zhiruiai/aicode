# 让 AICode 改进下一轮的工作方法

[RSIBench 论文](https://arxiv.org/abs/2612.41450v1)把递归改进定义为当前版本既解题，也参与生成下一版，并用未参与训练的任务测量最终收益。这里复用 AICode 的 TypeScript 题库、工具权限、用量代理和独立判题器，做一个小规模的策略实验。上游的容器、跨领域题库、Pi 源码改写和正式排名不在本实验范围内。

## 按需启用插件

RSI 默认关闭。插件只应用你选定的策略，不扫描项目配置、不启动训练，也不改变文件审批。命令验证学习由 `--no-learn` 独立控制。

在仓库根目录构建后，可以先用[示例策略](../examples/rsi.json)体验。这是手工编写的保守示例。若宿主已完整预读至少两个点名文件，会提醒同时核对调用方和导出契约。重复试算且已有加载工作区代码的成功断言时，可以延后一轮试算入口。示例本身不开启预读。

```powershell
node dist/cli.js --check-code --rsi examples/rsi.json --doctor
node dist/cli.js --check-code --rsi examples/rsi.json --tui
node dist/cli.js --no-rsi --tui
```

命令行、TUI、Web、RPC 和 ACP 共享开关。`--doctor` 只做本地检查，启用且配置有效时输出 `"rsi":true`。桌面客户端可在启动前设置 `$env:AICODE_RSI_CONFIG = (Resolve-Path -LiteralPath examples/rsi.json).Path`。它对继承该环境的进程生效，建议把长期使用的策略放在可信、独立于项目的目录中。清除变量后重新启动客户端即可关闭。命令行 `--rsi FILE` 优先于环境变量，`--no-rsi` 忽略环境变量，两者互斥。

策略文件只放审阅过的 `policy` 对象，不要放整份评测日志。文件须为不超过 64 KiB 的普通 UTF-8 JSON 文件。启用 `progress` 需要 `--check-code`、`--test-first` 或 `--contract`。格式错误或缺少前置条件时启动会报错。

## 插件如何改变下一轮行为

[执行插件](../src/plugins/rsi.ts)接收经过校验的 JSON 决策表。原来的 `focus`、`progress`、`omit`、`prompt` 仍可用。`program` 可省略，人工审阅的策略最多 8 条规则，模型提案最多 3 条。每个工具轮次从头匹配，第一条所有条件都满足的规则生效。每条规则含 1 至 4 个 `[计数器, 比较符, 整数]` 条件，支持 `=`、`>=`、`<=` 和 0 至 1000 的整数。

| 计数器 | 含义 |
| --- | --- |
| `step`、`left` | 当前模型步数、剩余步数，剩余数包含当前请求 |
| `focused` | 首步全部点名文件仍有效且完整装入请求时的文件数，其他情况为 0 |
| `files`、`editErrors`、`errors` | 已经工具修改的 TS/JS 文件累计数、上一批失败的 edit 次数、代码检查报告的错误数 |
| `probes`、`isolated`、`verified` | 本次改动以来主动试算数、未加载工作区的试算数、加载工作区且断言通过的试算数。自动复查排除，缓存命中只计入主动试算 |

规则至少包含一种动作。`prefer` 可以将已有的 `edit`、`code`、`read` 或 `search` 移到工具列表首位。`hint` 是不超过 200 个字符的单行建议，受上下文预算限制。`deferProbe: true` 只在上一批全部为可复用的工作区断言且上下文完整保留了调用和结果时，才会将下一次请求的 `code` 切换为不含试算的定义。导航、诊断与自动检查照常可用。混合批次、孤立试算、推断观察、失败或被截短的检查、未解决的编译错误和最后一个工具轮都会保留试算入口。每次请求使用独立的工具定义，宿主的执行校验和授权照常进行。

计数按任务隔离，用户插入纠正指令时重置，任务结束释放。模型不能提交宿主代码、执行脚本、增设工具、放宽授权、改预算或改评分器。训练器只接受包含工具动作的提案。只有最终选中的请求确实改变了工具顺序或定义，才会在轨迹的 `rules` 中记录步数和规则下标。单纯命中条件、重复建议和已被替换的快照均不计入。

## 从源码运行训练实验

```powershell
npm.cmd run -s rsi
npm.cmd run -s rsi -- --full
npm.cmd run -s rsi -- --serial --requests 4 --proposal-thinking xhigh
npm.cmd run -s rsi -- --refactor --serial --requests 4 --proposal-thinking xhigh
```

上述命令只输出计划和题组指纹。运行实验前把 `COMPARE_PI` 指向本机 Pi CLI 的 JavaScript 入口，记录所用版本。使用下列两种模式之一。

`--refactor` 将训练题替换为[现有跨文件重构组](../bench/eval/refactor.ts)，保留题和预算不变。三道题分别要求跨模块重命名、迁移方法参数和沿调用链传播异步返回值。每题涉及六个文件，判题器同时检查类型、指定的语法结构和受保护文件。两组训练题与保留集一起按名称和输入排重。

```powershell
# 仅访问 127.0.0.1 上已安装模型的 Ollama 服务，单路串行
npm.cmd run -s rsi -- --local qwen3:4b-instruct --out reviewed.json

# 联网运行可能计费。先设置 AICODE_BASE_URL、AICODE_API_KEY、AICODE_MODEL 和可选的 AICODE_THINKING
npm.cmd run -s rsi -- --live --generations 2 --full --out reviewed.json

# 小规模串行实验。只提高生成候选时的推理档位
$env:AICODE_THINKING = 'low'
npm.cmd run -s rsi -- --live --refactor --serial --requests 4 --proposal-thinking xhigh --out reviewed.json
```

`--local` 不读取网关设置，拒绝云模型标识和重定向。联网模式要求 HTTPS。联网时初版、候选和 Pi 统一使用 `AICODE_THINKING`。`--proposal-thinking` 只控制提案，省略时沿用解题档位。适配器会先验证档位，网关内部如何执行需要服务端确认。

每次解题最多 240 秒，`--requests` 可选 1 至 12，默认 12，每请求最多输出 8,192 Token。每代提案单独限制为一次请求，最多输出 4,096 Token。允许 1 到 5 代。下表为两代的上限，失败与重试计入同一预算。

| 模式 | 训练 | 冻结后对照 | 最多解题 | 最多请求 |
| --- | --- | --- | ---: | ---: |
| 小样本 | 3 题各 3 次 | 6 题各 1 轮 | 45 | 542 |
| 小样本 `--serial --requests 4` | 3 题各 3 次 | 6 题各 1 轮 | 45 | 182 |
| `--full` | 3 题各 3 次 | 30 题各 3 轮 | 297 | 3,566 |

## 一轮中发生什么

1. [训练器插件](../src/plugins/rsi/training.ts)由实验单独挂载。宿主提供 `measure` 和 `propose`，分别在临时工作区解题和在空目录中生成决策表。日常使用 `rsi(policy)` 不会启动训练。训练基线开启预读。默认训练题是 `bounded-flatten`、`path-params`、`domain-ids`。
2. 提案使用当前获选版本和同一模型，单次请求、无工具。模型收到当前规则、匿名训练轨迹和历史决策摘要。摘要记录动作及结果，避免完整重放被拒的提案。正常收到最终回答时，`finalReply` 单列该请求的耗时、输入与输出 Token、正文字数及网关提供的推理 Token。轨迹不含题名、项目文件、工具实参、隐藏断言、推理文本或保留题。只允许更新决策表和原有策略字段。
3. 新候选经过校验和去重，再由同一模型在原训练题上实测。获选版本同时用于下一次求解与提案。无效、重复或未达标的候选不替换当前策略。交付、首改、重复试算或独立检查仍可改善的题不足两道时提前停止。
4. 卸载训练器，记录策略 SHA-256 指纹。没有候选晋升时记录 `unchanged` 和 `skipped: true`，跳过保留集和 Pi。有候选晋升时轮换运行初版、冻结版和 Pi。[固定题组](../bench/rsi/split.ts)按名称和输入内容排重，保留集成绩不再回传给提案。部分题目曾用于历史开发评测，仅与本轮训练隔离。
5. 每次从干净目录开始，只允许编辑已有文件。首改判分比较第一次实际改动后的整批文件与独立断言，判题在计时后执行。Pi 在下一次请求前观察磁盘，无法分辨同批内写完又还原的变化。Pi 没有对应的主动试算计数，报表留空。

## 如何判断一次改进

训练和保留阶段都逐题保护完整交付数、最终代码通过数，以及最后一次改动后通过的可复用工作区检查数和覆盖的解题次数。缓存命中、自动复查和只观察推断类型的操作不增加这项证据。检查计数不能证明两次检查覆盖完全相同的边界，最终代码另由隐藏断言判分。

四项目标是提高完整交付数、提高首改通过数、减少重复试算、减少单独检查请求。重复试算从一次 TS/JS 改动后的第二次主动试算算起，初始状态也独立计数。单独检查请求只统计写入后整批工具调用均为成功执行的类型探针的模型请求。匿名轨迹记录首改请求序号，按工具定义区分 `code.map`、`code.probe` 等操作，不转发查询内容。

四项目标逐题都不得退步。训练时至少两道不同题要各有收益，保留阶段至少一道。收益必须能对应到同题同轮确实改变工具且完整交付的记录。如果候选消除了独立检查，它必须在最后修改后留下新的可复用检查，才能为这轮记功。要把检查合并本身计作收益，该轮和该题总请求还要同时减少。原有检查不可复用时仍允许尝试改进。

单位成功 Token 和耗时不得增加，且至少一项改善。基线有成功记录时，逐对排除同题同轮结果后也要满足成本要求。未计量、模型服务故障、Pi 异常退出或超时会中止评选。

通过训练记录 `accept`。保留集按单题终局、首改、试算和成本复核，达标只标记 `review`。仅此时 `--out` 才会创建新策略文件，不覆盖已有文件，不自动部署。比较 Pi 还需同时满足至少 30 题各 3 轮、首改通过数不低于 Pi、最终代码通过率更高、完整交付率至少高 10 个百分点、每次成功分摊 Token 至少少 20%、累计耗时至少短 15%。小样本不能得到 `beatsPi: true`。这些是项目的验收条件，不代表通用排名。

每条 `stage=usage` 记录单次解题和逐请求用量，另计 `stage=proposal`。训练和保留报告是汇总，勿重复相加。`tokensPerPass` 和 `msPerPass` 包括失败开销。零通过时单位成本为 `null`。`liftPP` 是终版相对初版的通过率变化，单位为百分点。旧实验见[历史回放与实测](evaluation.md#递归改进的跨文件与成本筛选)。

## SDK 装卸与回退

SDK 不读取上述环境变量。可以在创建时将 `rsi(policy)` 加入 `plugins`，也可以在任务之间挂载或卸载。格式检查不能保证建议内容可靠。不要把密钥放入 `prompt`，这段文字会发给模型。

```ts
import { createHarness, modelFromEnv, rsi } from 'aicode-harness'

const app = await createHarness({ model: modelFromEnv(), checkCode: true })
try {
  const handle = app.use(rsi({ focus: false, progress: true, prompt: '' }))
  await handle
  // 在此运行任务。app.get('rsi') 为 true 表示已启用。
  await handle.dispose()
  // 此后的任务沿用挂载前的配置。
} finally {
  await app.fiber.dispose()
}
```

例如在只改已有文件的任务中，`omit: ['write']` 会让当前实例不再列出或接受新建文件工具，仍可使用已授权的 `edit`。需要创建文件时不要沿用该策略。此设置只约束当前实例的对应工具，不影响独立子实例或其他写入方式，文件权限仍由宿主控制。

宿主显式设置的 `focus: true` 或 `focus: false` 优先。未指定时，插件可在挂载期间启用[文件预读](workflows.md#聚焦指定文件)。卸载不会清除已完成的对话或撤销文件改动。旧版 `rsiOptions(policy)` 仍可使用，两种方式任选其一。
