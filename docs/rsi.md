# 让 AICode 改进下一轮的工作方法

[RSIBench 论文](https://arxiv.org/abs/2612.41450v1)把递归改进定义为当前版本既解题，也参与生成下一版，并用未参与训练的任务测量最终收益。这里复用 AICode 的 TypeScript 题库、工具权限、用量代理和独立判题器，做一个小规模的策略实验。上游的容器、跨领域题库、Pi 源码改写和正式排名不在本实验范围内。

## 按需启用插件

RSI 默认关闭。插件只应用你选定的策略，不扫描项目配置、不启动训练，也不改变文件审批。命令验证学习由 `--no-learn` 独立控制。

在仓库根目录构建后，可以先用[示例策略](../examples/rsi.json)体验。它只在多次 TypeScript 试算后提示进度，不预读文件、不附加建议、不隐藏工具。

```powershell
node dist/cli.js --check-code --rsi examples/rsi.json --doctor
node dist/cli.js --check-code --rsi examples/rsi.json --tui
node dist/cli.js --no-rsi --tui
```

命令行、TUI、Web、RPC 和 ACP 共享开关。`--doctor` 只做本地检查，启用且配置有效时输出 `"rsi":true`。桌面客户端可在启动前设置 `$env:AICODE_RSI_CONFIG = (Resolve-Path -LiteralPath examples/rsi.json).Path`。它对继承该环境的进程生效，建议把长期使用的策略放在可信、独立于项目的目录中。清除变量后重新启动客户端即可关闭。命令行 `--rsi FILE` 优先于环境变量，`--no-rsi` 忽略环境变量，两者互斥。

策略文件只放审阅过的 `policy` 对象，不要放整份评测日志。文件须为不超过 64 KiB 的普通 UTF-8 JSON 文件。启用 `progress` 需要 `--check-code`、`--test-first` 或 `--contract`。格式错误或缺少前置条件时启动会报错。

## 从源码运行训练实验

```powershell
npm.cmd run -s rsi
# 配好 AICODE_BASE_URL、AICODE_API_KEY 和 AICODE_MODEL 后才运行下一行，会产生费用
npm.cmd run -s rsi -- --live --generations 2
```

默认只输出题组指纹、重复次数和请求上限。真实运行要求 HTTPS Chat Completions 接口。每代一次提案，允许 1 至 5 代。提案最多输出 1,024 Token，每次解题至多 12 个请求，每请求输出至多 8,192 Token。默认两代最多解题 39 次，含提案、失败和重试共 470 个请求。中途退出后重新启动会从头计费。

## 一轮中发生什么

1. 在相同模型和网关上，每题独立运行三次。`bounded-flatten` 考查单文件推导，`path-params` 和 `domain-ids` 要在三个文件中同步修改两个。只允许编辑已有文件，关闭命令执行和项目学习。目录外的 TypeScript 判题器独立检查结果。
2. 当前策略下的 AICode 在空目录中提案。它收到策略、历史决策和匿名训练轨迹，包括文件总数、预读和修改数量、每步工具名及成败、试算范围、首改和终局判分、请求数、Token 和耗时。首次修改调用是否成功与首批实际落盘能否通过独立判题分别记录。重读同一版本的同一行范围、首次写入前重读已附文件也分别计数，两者可能重叠。不附文件内容、工具实参、隐藏断言、模型推理或保留题。提案阶段不能执行工具。
3. [策略插件](../src/plugins/rsi.ts)接受预读开关 `focus`、试算提示开关 `progress` 和单行建议 `prompt`（最多 480 个 UTF-16 单元）。可选的 `omit` 最多列出三项，只能从 `write`、`list`、`search` 中选择。缺省等同空数组，去重排序后再判断策略是否重复。无法增加授权、更改预算、判题器或可执行代码。
4. 训练只比较当前策略和新候选。通过下述条件的候选同时用于后续解题和下一次提案。无效或重复提案不消耗解题请求。能提高的题不足两道就提前停止。网关、超时或用量缺失使评测无法比较时终止。
5. 冻结后才交替评估初版与终版在 `event-map`、`paginated-api` 上的表现，每题三次。保留集不反馈给提案或训练。若终版仍是初版，跳过保留集，记录 `unchanged` 和 `liftPP: null`，少跑 6 次解题。

## 如何判断一次改进

沿用[上游直接晋升规则](https://github.com/AgentExams/RSIBench/blob/f4801adeb15c1274b773211faae27c38a45e24ce/rsibench/transition.py#L171-L238)中至少两题提高的要求。AICode 额外要求每题通过数都不下降，每次成功分摊的 Token 和耗时也都不增加。训练通过标记 `accept`。保留集不要求两题提高，允许质量持平且至少一项成本降低。通过仅标记 `review`，不自动启用。

为避免一次异常昂贵的失败决定结果，基线有成功记录时，AICode 会逐对排除同一道题、同一轮的两条记录，再按剩余记录核算单位成功成本。若任意一次重算后候选没有成功、单位成本上升，或通过数、Token 和耗时都与基线完全相同，标记 `unstable-cost`，停止该候选的晋升或推荐。只复用已有记录，不再调用模型。此检查评估成本结论对单次结果的敏感程度，无法代替保留集。

用 `stage=usage` 汇总每次解题，另计 `stage=proposal` 的提案消耗。训练与保留集报告已含解题明细，勿重复相加。`tokensPerPass` 和 `msPerPass` 分别用全部解题 Token 和累计毫秒数除以成功次数，包含失败开销。耗时含启动和网络，排除独立判题，不能衡量首字延迟。零通过时单位成本为 `null`，基线零通过时只比较质量。缺少计时不能晋升。

在 `stage=held-out` 中，数值型 `liftPP` 表示终版与初版通过率之差，单位为百分点。固定题库公开，样本小，耗时受网关波动影响。见[历史回放与实测](evaluation.md#递归改进的跨文件与成本筛选)。发布前仍需人工复核建议和更广范围的任务。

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
