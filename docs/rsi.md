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

1. 用同一个模型标识和网关，在独立临时目录运行三道训练题 `bounded-flatten`、`entry-record`、`required-keys`，每题三次。只允许编辑题内已有文件，关闭命令执行和项目学习。隐藏类型断言由目录外的 TypeScript 判题器检查。模型自行举例通过不计分。
2. 由当前策略下的 AICode 在空目录中提案。它只收到现有策略、匿名训练轨迹和历史决策。轨迹保留每步工具名、操作成败、试算范围、首次改动和最终判分、请求数及 Token。不会附上文件、工具实参、隐藏断言、模型推理或保留题。提案阶段只允许回答，不能执行工具。
3. [策略插件](../src/plugins/rsi.ts)仅接受 `focus`、`progress` 两个布尔值和一行不超过 480 个 UTF-16 单元的 `prompt`。分别控制预读、试算状态和工作建议。提案会同时影响后续解题和下一次提案的上下文。额外字段、格式错误和重复策略都不能进入评分。模型没有权力改预算、权限、判题或可执行代码。
4. 对照[上游直接晋升规则](https://github.com/AgentExams/RSIBench/blob/f4801adeb15c1274b773211faae27c38a45e24ce/rsibench/transition.py#L171-L238)，总通过数必须上升，至少两道不同题提高，且没有题从 3/3 降到 1/3 或以下。任一条件不满足就保留原策略和成绩。若能提高的题已不足两道，提前结束搜索。网关、超时或用量不完整导致整次评测无法比较时终止，不能把缺失的数据算成错误答案。
5. 搜索结束后冻结策略，再用 `event-map`、`paginated-api` 比较初版与终版，每题三次，交替出场。保留集不影响晋升。报告中的 `liftPP` 是终版通过率减去初版通过率，单位为百分点。若无晋升，仅运行一次初版评估，`reused` 为真，差值按同一版本记零。这种情况没有独立测得提升。

输出为逐行 JSON。用 `stage=usage` 统计每次解题成本，另计 `stage=proposal` 的提案用量。训练和保留集报告含同一批明细，不重复相加。只有完整的 `held-out` 才代表搜索和评估都完成。固定题库随源码公开，网关背后的模型版本变化无法由客户端排除。小样本结果只供筛选，发布前还要复核成本、提示内容和更广的任务。

各组 `tokensPerPass` 把失败消耗也计入，零通过时为 `null`。在[首轮完整实测](evaluation.md#两代递归自我改进--2026-12-28)中，策略在训练集晋升，但在保留集退步，未启用为默认值。

## 明确选用与回退

实验不会自动接管日常会话。审阅 `stage=frozen` 中的 `policy` 后，可在 SDK 中显式加载。格式检查不保证建议内容可靠。保留已有插件和原有权限配置。

```ts
import { createHarness, rsiOptions, type HarnessOptions, type RsiRevision } from 'aicode-harness'

function reviewedHarness(options: HarnessOptions, policy: RsiRevision) {
  const { focus, plugins } = rsiOptions(policy)
  return createHarness({ ...options, focus, plugins: [...(options.plugins ?? []), ...plugins] })
}
```

状态提示依赖 `checkCode: true` 的 TS/JS 检查。重新使用原来的 `createHarness(options)` 即可回退。项目检查命令的学习记录和 `--rollback` 仍由原有的学习插件管理。
