# 让 AICode 改进下一轮的工作方法

[RSIBench 论文](https://arxiv.org/abs/2612.41450)把递归改进定义为当前版本既解题，也参与生成下一版。这里复用 AICode 的 TypeScript 题库、工具权限、用量代理和独立判题器，做一个小规模的实现。上游的容器、六个领域、Pi 源码改写和正式排名不在本实验范围内。

## 从源码运行

```powershell
npm.cmd run -s rsi
# 配好 AICODE_BASE_URL、AICODE_API_KEY 和 AICODE_MODEL 后才运行下一行，会产生费用
npm.cmd run -s rsi -- --live --generations 2
```

默认只输出题组指纹、重复次数和请求上限。真实运行要求 HTTPS Chat Completions 接口。每代一次提案，允许 1 至 5 代。提案最多输出 1,024 Token，每次解题至多 12 个请求，每请求输出至多 8,192 Token。默认两代最多解题 39 次，含提案、失败和重试共 470 个请求。中途退出后重新启动会从头计费。

## 一轮中发生什么

1. 在相同模型和网关上，每题独立运行三次。`bounded-flatten` 考查单文件推导，`path-params` 和 `domain-ids` 要在三个文件中同步修改两个。只允许编辑已有文件，关闭命令执行和项目学习。目录外的 TypeScript 判题器独立检查结果。
2. 当前策略下的 AICode 在空目录中提案。它收到策略、历史决策和匿名训练轨迹，包括文件总数、预读和修改数量、每步工具名及成败、试算范围、首改和终局判分、请求数、Token 和耗时。不附文件内容、工具实参、隐藏断言、模型推理或保留题。提案阶段不能执行工具。
3. [策略插件](../src/plugins/rsi.ts)接受预读开关 `focus`、试算提示开关 `progress` 和单行建议 `prompt`（最多 480 个 UTF-16 单元）。可选的 `omit` 最多列出三项，只能从 `write`、`list`、`search` 中选择。缺省等同空数组，去重排序后再判断策略是否重复。无法增加授权、更改预算、判题器或可执行代码。
4. 训练只比较当前策略和新候选。通过下述条件的候选同时用于后续解题和下一次提案。无效或重复提案不消耗解题请求。能提高的题不足两道就提前停止。网关、超时或用量缺失使评测无法比较时终止。
5. 冻结后才交替评估初版与终版在 `event-map`、`paginated-api` 上的表现，每题三次。保留集不反馈给提案或训练。若终版仍是初版，跳过保留集，记录 `unchanged` 和 `liftPP: null`，少跑 6 次解题。

## 如何判断一次改进

沿用[上游直接晋升规则](https://github.com/AgentExams/RSIBench/blob/f4801adeb15c1274b773211faae27c38a45e24ce/rsibench/transition.py#L171-L238)中至少两题提高的要求。AICode 额外要求每题通过数都不下降，每次成功分摊的 Token 和耗时也都不增加。训练通过标记 `accept`。保留集不要求两题提高，允许质量持平且至少一项成本降低。通过仅标记 `review`，不自动启用。

用 `stage=usage` 汇总每次解题，另计 `stage=proposal` 的提案消耗。训练与保留集报告已含解题明细，勿重复相加。`tokensPerPass` 和 `msPerPass` 分别用全部解题 Token 和累计毫秒数除以成功次数，包含失败开销。耗时含启动和网络，排除独立判题，不能衡量首字延迟。零通过时单位成本为 `null`，基线零通过时只比较质量。缺少计时不能晋升。

在 `stage=held-out` 中，数值型 `liftPP` 表示终版与初版通过率之差，单位为百分点。固定题库公开，样本小，耗时受网关波动影响。见[历史回放与实测](evaluation.md#递归改进的跨文件与成本筛选)。发布前仍需人工复核建议和更广范围的任务。

## 明确选用与回退

实验不会自动接管日常会话。审阅 `stage=frozen` 中的 `policy` 后，可在 SDK 中显式加载。格式检查不保证建议内容可靠。保留已有插件和原有权限配置。

```ts
import { createHarness, rsiOptions, type HarnessOptions, type RsiRevision } from 'aicode-harness'

function reviewedHarness(options: HarnessOptions, policy: RsiRevision) {
  const { focus, plugins } = rsiOptions(policy)
  return createHarness({ ...options, focus, plugins: [...(options.plugins ?? []), ...plugins] })
}
```

例如在只改已有文件的任务中，`omit: ['write']` 会让当前实例不再列出或接受新建文件工具，仍可使用已授权的 `edit`。需要创建文件时不要沿用该策略。此设置只约束当前实例的对应工具，不影响独立子实例或其他写入方式，文件权限仍由宿主控制。

状态提示依赖 `checkCode: true` 的 TS/JS 检查。重新使用原来的 `createHarness(options)` 即可回退。项目检查命令的学习记录和 `--rollback` 仍由原有的学习插件管理。
