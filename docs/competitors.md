# AICode 与 Pi、Microsoft FreeHand、DeepSeek Harness

对需要维护 TypeScript 公共接口的团队，[AICode 0.2.0-rc.26](../package.json) 的优势在于可以事先指定哪些行为必须保留、允许执行哪条检查，并由运行器在检查失败时阻止任务报成功。以下按 2026-12-16 核对的上游提交比较功能与默认配置，无法据此推断通过率、耗时或费用。[类型验收](workflows.md#公开类型验收与临时示例) · [执行策略](workflows.md#执行策略)

## 对同一个改动，如何决定可以交付

以修改 `price` 的公开接口为例，要求 `price(3)` 返回数字、`price('3')` 仍被类型系统拒绝。可以把这两条写进 [`tests/public.ts` 示例](workflows.md#公开类型验收与临时示例)，在可信项目中使用 `--write --contract tests/public.ts --verify "npm test"`。

| 需要防止的问题 | AICode 提供的约束 |
| --- | --- |
| 模型放宽类型，旧用例看似还能跑 | 启动时固定验收源码，内置编辑工具拒绝改写该文件。如果字符串意外变得合法，未生效的 `@ts-expect-error` 会阻止成功结束。索引只覆盖部分类型诊断，仍需项目自己的检查。[公开类型验收](workflows.md#公开类型验收与临时示例) |
| 模型改完代码就宣布完成 | 成功写入后按批次运行指定命令，失败信息回传给模型，复验仍失败时阻止成功结束。无需授予任意命令执行权。项目测试脚本本身可以执行代码，失败也会保留已写入的修改。[执行策略](workflows.md#执行策略) |
| 修改跨文件符号时误覆盖同事的变更 | 需要重命名时，先看语义预览，再凭预览版本提交。版本不符或存在符号捕获风险会拒绝提交。多文件写入中途发生冲突时，部分文件可能已经写入。[跨文件重命名](workflows.md#跨文件重命名) |

## 各自适合什么任务

| 对照项目 | AICode 在该场景的便利 | 对方的长处与适用条件 |
| --- | --- | --- |
| Pi | 工作区工具默认只读。要分工时可开启 `--tasks` 管理计划、`--team` 委派私有副本中的草稿和审查，主任务获准后才能应用修改。[权限](../README.md#权限与约束) · [分工与交接](team.md) | 适合按团队偏好搭建工具。Pi 把模型接口、代理循环和终端界面拆成可复用包，扩展可经 npm 或 Git 分享。默认工具包含 Bash、编辑与写入，SDK 可调整工具集合。计划模式和子代理由用户或扩展提供。[Pi 设计与包](https://github.com/earendil-works/pi/blob/093fb77fbe0c666f20248e4565698faf98054d16/README.md) · [Pi 的设计取舍](https://github.com/earendil-works/pi/blob/093fb77fbe0c666f20248e4565698faf98054d16/packages/coding-agent/README.md) · [工具选择源码](https://github.com/earendil-works/pi/blob/093fb77fbe0c666f20248e4565698faf98054d16/packages/coding-agent/src/core/sdk.ts#L65-L94) |
| Microsoft FreeHand | 适合在 Windows PowerShell 直接运行，并把文件修改、固定测试、任意程序执行分别授权。需要限制执行环境时，`--sandbox` 可将 `run` 和 `--verify` 放进只读挂载工作区的 Docker 容器。[快速开始](../README.md#快速开始) · [沙箱范围](sandbox.md#使用边界) | 适合在已有隔离环境里让模型自行安排操作。默认只提供 Bash，模型可改写下一轮上下文，并看到用量、费用和时间。命令以当前用户权限运行，无逐次审批或内置沙箱。Windows 的 CLI 和 Web 入口走 WSL2。[运行提示](https://github.com/microsoft/FreeHand/blob/31462c92fb9125e97dcdfd32da294c522831ac06/src/freehand/prompt.md) · [权限说明](https://github.com/microsoft/FreeHand/blob/31462c92fb9125e97dcdfd32da294c522831ac06/docs/security.md) · [平台支持](https://github.com/microsoft/FreeHand/blob/31462c92fb9125e97dcdfd32da294c522831ac06/README.md#install) |
| DeepSeek Harness | 适合已有公开类型用例、希望直接按项目启用验收的团队。可用 `--test-first` 要求内置工具改动 TS/JS 前先提出类型用例，用 `--contract` 固定团队要求，再用 `--verify` 运行项目检查。[先测后改](workflows.md#先测后改) · [公开类型验收](workflows.md#公开类型验收与临时示例) · [执行策略](workflows.md#执行策略) | 适合搭建多种代理应用。可按配置组合 Cordis 插件、替换代理循环，并让 TypeScript 和 Python SDK 选择运行配置。基础包已有审批和沙箱策略，Agent Teams 可提供共享任务板。插件化、权限管理与分工都是双方具备的能力。[架构与配置](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/docs/architecture.md) · [基础包与团队](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/bundle/base/README.md) · [代理循环源码](https://github.com/deepseek-ai/deepseek-harness/blob/d87fa15ef2c744cab21b4684eb7bd3d882c36a39/packages/core/agent-loop/src/index.ts#L180-L185) · [AICode 插件](../README.md#目录与插件) |

## 长任务中值得保留的设计

- 同一文件被多次读取时，尽量保留最新内容。旧版只在能核对版本、相同行和可见引用时省略重复文本。若无法核对，宁可多保留上下文。[多轮读取同一文件](workflows.md#多轮读取同一文件)
- 长任务可指定阶段验收点。中断恢复后重新运行检查，若先前的结果已失效，可重新打开对应阶段。没有覆盖到的行为仍需人工复核。[任务恢复](terminal.md)
- 项目可以复用通过验证的检查顺序和修复过程，后续失败可以退役或回滚。这里的学习局限于本地流程记录，不会训练模型。离线场景中工具次数从 24 降到 20，两组均通过 5/6。[策略成本](learning.md) · [本地回归](evaluation.md#rc26-的启动与回归)

## 在相同模型下，哪些优势有数据支持

下面各批使用 `sodu-prd-medium`。本次离线复算历史记录，未向网关发送请求。rc.26 有[本地回归和加载量测量](evaluation.md#rc26-的启动与回归)，还没有对应的四方实测。

### 同一道题都能做对时，谁用的请求更少

对 Pi 1.10.0 的两批采用同一组六个合成 TypeScript 工程，每题两轮，每次最多 12 次上游请求，失败和重试也占用额度。AICode 用 SDK 启用文件聚焦、条件仓库地图和类型诊断，Pi 用 CLI 的 read、edit、write、ls。双方都不运行项目命令。比较的是这两种配置给用户带来的结果，不能确定单项功能的贡献。

| 批次 | 最终通过 | 全部尝试 Token | 每次成功分摊 Token | 双方均通过的 7 对所用 Token |
| --- | ---: | ---: | ---: | ---: |
| rc.22 | 10/12 | 220,509 | 22,051 | 85,365 |
| 同批 Pi | 7/12 | 206,284 | 29,469 | 113,720 |
| rc.23 开发版 | 9/12 | 215,463 | 23,940 | 85,345 |
| 同批 Pi | 7/12 | 222,261 | 31,752 | 107,518 |

- **最稳定的观察**来自三个双方在两批中均全过的任务，包括客户数据适配、分页边界和导出字段脱敏。rc.22 这六次共用 33 次请求，Pi 用 44 次。rc.23 这六次共用 29 次，Pi 用 42 次。该子集按结果筛选，只能用来比较这些已完成任务的开销。
- **多通过的两次**来自 rc.23 的配置默认值和事件路由，各多过一次。只看双方都通过的七对，rc.23 请求为 35 次，Pi 为 46 次，AICode 合计少用 20.6% Token。算上所有失败，总 Token 只少 3.1%。把失败成本也分摊到通过次数上，每次成功少用 24.6%。这三个百分比的分母不同。
- **最大的损耗**来自 `batch-receipts`。题目要求按元组位置保留每份回执的 ID 类型，且只能修改两份声明。两边两批都没通过。rc.23 在该题用掉 81,044 Token，占整批 37.6%。一次未满足隐藏断言，另一次修改了必须保留的文件。这个案例说明局部编译通过还不足以保证完整交付。[逐题结果和统计口径](evaluation.md#rc23-与-pi-的六题配对)

在源码工作区可以用现有报告命令复算。逐次记录另含 `task`、`round`、`status` 和 `requests` 字段，可按上述三题汇总。

```powershell
node bench/paired.ts --report release/pi-rc22/paired.jsonl
node bench/paired.ts --report release/pi-rc23/paired.jsonl
```

### 一道高消耗题的复盘

`batch-receipts` 要求保留元组长度、顺序和每个位置的 ID 类型，同时支持普通数组和空元组。仅有两个底层声明允许修改。先看最近两批对 Pi 的记录，逐题区分首次成功写入后的快照和最终提交。

| 任务组 | 首次写入后未通过的次数 | 其中最终通过 | 首次写入后发出的请求数 |
| --- | ---: | ---: | ---: |
| rc.22 批量收据 | 2/2 | 0/2 | 12 |
| rc.22 其余五题 | 4/10 | 4/4 | 32 |
| rc.23 批量收据 | 2/2 | 0/2 | 17 |
| rc.23 其余五题 | 5/10 | 4/5 | 30 |

请求数按各行全部尝试累计，包含后续编辑、回答和重试。两批其余五题中，首批写入后未通过的 9 次有 8 次最终达标。用首改失败作为提前停止条件会丢掉这些成功。两批收据题的同版本、同范围重复读取从 9 次降到 2 次，总请求反而从 18 增到 24 次，总 Token 从 59,403 增到 81,044。仅看重读次数容易误判优化效果。

再把范围扩大到同一题目指纹的 8 批记录。包括开发版和基线版在内，AICode 共尝试 27 次，均收到首轮仓库地图。首批写入后的快照全部未通过，最终只有 1 次通过。共 297 次上游请求，189 次发生在第一次写入批次结束后。输入 985,524 Token，输出 60,430 Token，全部有用量记录。现有日志只保留每次尝试的用量，无法按请求还原 Token 或具体工具的开销。

| 最终判定 | 尝试次数 | 这些尝试的总 Token |
| --- | ---: | ---: |
| 类型或编译检查失败 | 15 | 549,224 |
| 修改了要求保持原样的文件 | 9 | 372,178 |
| 未正常完成 | 2 | 90,070 |
| 通过 | 1 | 34,482 |

判分器先核对保留文件，再检查类型。9 次范围错误的提交都改了 4 份文件，可能同时有类型问题。评测允许编辑样本内的现有文件，保留清单仅供外部判分。运行器看不到隐藏断言和判分结果。首次写入也可能只是尚未完成的一部分。

若仅比较双方同批同轮的 13 对，AICode 通过 0 次，Pi 通过 2 次。该题在多个版本中反复用于调试，不能将这些尝试视作不同题目或推算 rc.26 的通过率。

**设计取舍**　优先让用户能核对实际变更范围，并区分模型示例、编译诊断和独立验收。已有明确文件边界时可用 SDK 的 `approveFile`，已有公开类型要求时可用 [`--contract`](workflows.md#公开类型验收与临时示例)。不向模型传递评分器的保留清单，不针对某道题增加提示，也不统一缩短修复预算。

原始记录在源码工作区 `release/` 下。导航批次为 `rc20`、`rc20-final` 的 `navigation.jsonl`，泛型批次为 `pi-rc21`、`sdk-rc21` 的 `generics.jsonl`，其余为 `pi-rc22`、`pi-rc23`、`sdk-rc22`、`sdk-rc22-final` 的 `paired.jsonl`。统计 AICode 时取 `agent` 为 `focus` 或 `baseline-focus` 的记录。每次首次写入之后的请求数为 `requests - firstEditRequest`。判分顺序见源码 `bench/eval/grade.ts`。

### 哪些结果限制了结论

- [较大样本](rc16.md)中，rc.16 和 Pi 各做 30 题、每题三轮，分别通过 52/90、51/90。AICode 累计用时多 44.2%。该批版本、题库不同，不能从两批小样本推断通用领先。
- [四方编程对照](comparison.md)包含两道独立练习和两道 Type-Fest 缺陷修复。rc.10 开启聚焦后通过 5/8，Pi 通过 3/4，FreeHand 和 DeepSeek Harness 各通过 1/4。AICode 每题两轮，其余各一轮，命令执行能力和运行环境也不同。
- “鹈鹕骑自行车”的两轮 SVG 盲评中，FreeHand 得 14.75/20，AICode rc.14 得 14.00，DeepSeek Harness 得 12.50，Pi 得 12.25。Pi 的 Token 和用时最低。只有八份作品，由同系列 AI 的两个独立上下文评分，适合看具体差异。图像与逐项分数保存在源码工作区的 `release/pelican-rc14/`。
