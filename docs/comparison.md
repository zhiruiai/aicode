# 同模型编程对照 · 2026-12-14

本机 Windows，Node.js 24.18.0，TypeScript 6.0.3，模型 `sodu-prd-medium`。在相同的四道题上，AICode 两种配置和 rc.9 各运行两轮，三款参考工具各运行一轮。每次独立尝试都从新目录开始。结果包含失败和中止。

## 如何选用

- 普通 `--check-code` 通过 3/8，与 rc.9 相同。请求少 6 次，累计 token 减少 10.4%，墙钟时间减少 25.3%。两轮都没解决 `request-union` 和 `fest-exclusive`。
- 同时开启 [`--focus`](workflows.md#聚焦指定文件) 后通过 5/8，公开项目的两道题各通过两次。跨文件泛型题只通过一次，递归元组题两轮都失败。比 rc.9 多用 4.2% 的 token。计入失败成本后，每次成功平均消耗降低 37.5%。它会在每轮带上指定源码，因此默认关闭。
- Pi 单轮通过 3/4，FreeHand 和 DeepSeek Harness 各通过 1/4。没有固定随机种子，模型服务的实际权重与计费策略不可见。任务少，工具环境有差异，不能据此判断总体排名或实际账单。

| 组别 | 通过 | 其中公开项目 | HTTP | 输入 | 输出 | 总 token | 总 token / 成功数 | 总秒数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| rc.9 | 3/8 | 2/4 | 75 | 277659 | 17180 | 294839 | 98280 | 265.451 |
| rc.10 | 3/8 | 2/4 | 69 | 250311 | 13899 | 264210 | 88070 | 198.199 |
| rc.10 focus | 5/8 | 4/4 | 68 | 289465 | 17712 | 307177 | 61435 | 246.856 |
| Pi | 3/4 | 2/2 | 32 | 92062 | 4750 | 96812 | 32271 | 78.328 |
| FreeHand | 1/4 | 1/2 | 41 | 113064 | 6355 | 119419 | 119419 | 117.421 |
| DSH | 1/4 | 1/2 | 25 | 68431 | 3397 | 71828 | 71828 | 64.211 |
| 开发版 | 3/8 | 2/4 | 66 | 252814 | 16845 | 269659 | 89886 | 273.099 |
| 诊断 | 0/1 | — | 9 | 29255 | 1953 | 31208 | — | 27.702 |

开发版是加入失败示例的候选替换复核前的两轮，诊断是其后对跨文件失败的一次单题复现。两者保留以说明调试消耗，均未并入发布候选成绩。这批共 45 次尝试、385 次上游请求、1,455,152 tokens。所有发出的请求都有 usage 数据，按返回的输入加输出统计，不折算缓存价格。

## 任务与判分

1. `tuple-index` 要在可只读的有限元组中查找首个精确匹配，覆盖子类型、重复值、联合与 `never`。
2. `request-union` 要把类型改为泛型判别联合并恢复公共导出。检查默认参数、自定义映射、空映射、联合与 `undefined` 的行为，原路由文件必须逐字节保留。
3. `fest-optional` 在 Type-Fest 的 [SetOptional](https://github.com/sindresorhus/type-fest/blob/v0.21.3/source/set-optional.d.ts) 引入选中属性修饰符错误，检查直接引用、包入口、未知键和其余属性。
4. `fest-exclusive` 破坏 [RequireExactlyOne](https://github.com/sindresorhus/type-fest/blob/v0.21.3/source/require-exactly-one.d.ts) 的互斥语义并移除公开导出。检查两处修复、默认参数、正反例和其他公开导出。

前两题为独立练习。后两题取自 `type-fest@0.21.3` 的 35 个真实声明文件，缺陷由评测程序注入。没有把完整 Git 仓库、历史 issue 或上游测试套件交给代理。文件树经 SHA-256 校验，原版需先通过检查，注入后的工作区需先失败。公开项目可能出现在模型训练数据中。

每题给所有工具相同的初始文件与用户任务，允许的最终修改范围相同。TypeScript 对照会在双方题面中说明只提供 ES5 标准库。AICode 的内置类型检查与独立评分器使用同一标准库设置。独立评分器只在内存中使用 ES5 类型库、项目文件和隐藏断言，不执行候选代码。使用 TypeScript 严格模式与 `skipLibCheck`，通过外部消费者验证公开类型，未对第三方声明内部做完整语义检查。额外文件、丢失文件、链接、修改受保护文件或在修改文件中添加 TS 抑制指令均不能通过。代理无法访问评分进程里的断言或参考实现。

计量服务对每次尝试独立限制 **12 次上游 HTTP 请求**，重试和失败也占用额度，超额请求在本地拒绝。单请求 `max_tokens=8192`，每次尝试超时 240 秒。要求 CLI 或 SDK 正常结束、网关最后一次回复有正文且以 `stop` 结束、无超额请求并通过独立判分。耗时包括各自的代理启动、模型和工具执行，容器组还包含容器开销，未计入外部判分。

| 运行方式 | 实际工具和权限 |
| --- | --- |
| AICode rc.9 和 rc.10 | SDK，`write` 和 `checkCode` 开启，限 12 步，关闭学习和命令执行。只批准样本清单内现有文件的 edit。focus 组另开首轮文件预载。 |
| [Pi 1.10.0](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/cli.md) | 原版 CLI 打印模式，临时 HOME，仅 read、edit、write、ls，通过预加载扩展限定样本清单。 |
| [FreeHand 0.1.5](https://pypi.org/project/freehand-ai/0.1.5/) | 原版 CLI 使用原生 Bash。非 root、禁用外网、无宿主挂载、只读容器根文件系统，仅将样本文件送交判分。 |
| [DeepSeek Harness 0.3.0-rc.2](https://www.npmjs.com/package/@deepseek-ai/dsh/v/0.3.0-rc.2) | 同样的隔离容器环境，使用内置文件工具和 apply_patch，关闭命令执行。 |

用户任务、模型、外部写入边界与判分规则统一。工具提示、工具协议、内置编译器、内部步数策略及容器内命令能力各有差异。尤其 FreeHand 能在容器内运行命令。这组数据反映产品配置下的完成情况，无法单独归因到内核。

## 从源码复测

在源码根目录执行。只使用可信的本地 rc.9 归档。命令把 rc.9 解到本工程 `release` 的独立子目录，以便它与当前版本共享锁定的运行依赖。评测程序位于源码的 `bench/compare.ts` 与 `bench/compare/`，不随安装包分发。

```powershell
npm.cmd ci --ignore-scripts
$tmp = Join-Path $env:TEMP ("aicode-compare-" + [guid]::NewGuid().ToString("N"))
$base = Join-Path $PWD ("release/baseline-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp, $base | Out-Null
npm.cmd install --prefix $tmp --ignore-scripts --no-audit --no-fund type-fest@0.21.3 @earendil-works/pi-coding-agent@1.10.0
$env:COMPARE_FEST = Join-Path $tmp 'node_modules/type-fest'
$env:COMPARE_PI = Join-Path $tmp 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
$archive = 'release/aicode-harness-0.2.0-rc.9.tgz'
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne '4d1e51818fb521678690718bb1a9dbcb1e33472a2680143068213d449974f444') { throw 'Unexpected baseline' }
tar -xzf $archive -C $base
$env:COMPARE_BASE = Join-Path $base 'package/dist/index.js'
node bench/compare.ts --list
```

在当前进程环境安全设置 `AICODE_BASE_URL`（HTTPS API 根路径，含版本）、`AICODE_API_KEY` 和 `AICODE_MODEL`。后续命令会向服务发送独立任务、样本内容、工具定义和本次对话，可能计费。每个代理看到的是计量服务发放的临时凭据。不要把上游凭据写进命令行、版本库或记录文件。

```powershell
node bench/compare.ts --agent baseline,aicode,focus --repeat 2
node bench/compare.ts --agent pi
```

FreeHand 和 DSH 的镜像准备与清理步骤见源码中的 `bench/compare/references.md`。在准备好镜像和相应环境变量的同一会话运行 `node bench/compare.ts --agent freehand,dsh`。用 `--task fest-exclusive` 可只跑一题，`--repeat` 支持 1 到 3 轮。输出逐行 JSON，有任意一次未通过时退出码为 1。各组实测发生在不同开发阶段，复跑不会复制模型的随机性、当时的延迟或已经迭代掉的开发版。

中断恢复另用脚本模型及真实子进程验证。运行 `node --test test/tasks-resume.test.ts`，覆盖连续两次中断、重启后继续计划、文件被改动或删除、重新验证、重新审批以及不重放已完成的写入。此项没有计入真实模型成绩，不能推断无人监督的长时任务完成率。

## 逐次记录

`passed` 表示全部通过，`assertions` 表示代理已结束但独立判分失败，`agent` 表示未在限制内形成有效的结束回复或有超额请求，`files` 表示文件边界检查失败。修改数按最终字节变化计算，拒绝列为未发往上游的超额请求。分开启动的重复轮次按组内时间顺序编号。

| 组别 | 轮 | 任务 | 结果 | 修改数 | HTTP | 输入 | 输出 | 毫秒 | 拒绝 |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| rc.9 | 1 | tuple-index | passed | 1 | 9 | 30875 | 2840 | 40280 | 0 |
| rc.9 | 1 | request-union | assertions | 2 | 11 | 35848 | 2190 | 32741 | 0 |
| rc.9 | 1 | fest-optional | passed | 1 | 6 | 17903 | 1234 | 17763 | 0 |
| rc.9 | 1 | fest-exclusive | assertions | 2 | 12 | 53416 | 1789 | 28697 | 0 |
| rc.9 | 2 | tuple-index | assertions | 1 | 11 | 41788 | 3411 | 49260 | 0 |
| rc.9 | 2 | request-union | assertions | 2 | 8 | 21233 | 1258 | 20106 | 0 |
| rc.9 | 2 | fest-optional | passed | 1 | 6 | 20480 | 1178 | 23052 | 0 |
| rc.9 | 2 | fest-exclusive | assertions | 2 | 12 | 56116 | 3280 | 53552 | 0 |
| rc.10 | 1 | tuple-index | assertions | 1 | 5 | 11455 | 1026 | 13739 | 0 |
| rc.10 | 1 | request-union | assertions | 2 | 11 | 42026 | 3034 | 40979 | 0 |
| rc.10 | 1 | fest-optional | passed | 1 | 8 | 32109 | 1413 | 20775 | 0 |
| rc.10 | 1 | fest-exclusive | assertions | 2 | 12 | 60718 | 1727 | 28817 | 0 |
| rc.10 | 2 | tuple-index | passed | 1 | 6 | 18216 | 2357 | 30183 | 0 |
| rc.10 | 2 | request-union | assertions | 2 | 10 | 31798 | 2134 | 29429 | 0 |
| rc.10 | 2 | fest-optional | passed | 1 | 5 | 16728 | 1326 | 18623 | 0 |
| rc.10 | 2 | fest-exclusive | agent | 0 | 12 | 37261 | 882 | 15654 | 0 |
| rc.10 focus | 1 | tuple-index | assertions | 1 | 6 | 15709 | 1134 | 15654 | 0 |
| rc.10 focus | 1 | request-union | assertions | 2 | 5 | 13268 | 946 | 12723 | 0 |
| rc.10 focus | 1 | fest-optional | passed | 1 | 6 | 19968 | 1362 | 18950 | 0 |
| rc.10 focus | 1 | fest-exclusive | passed | 2 | 12 | 82248 | 4769 | 67148 | 0 |
| rc.10 focus | 2 | tuple-index | assertions | 1 | 8 | 23879 | 1684 | 22674 | 0 |
| rc.10 focus | 2 | request-union | passed | 2 | 11 | 38228 | 2309 | 31713 | 0 |
| rc.10 focus | 2 | fest-optional | passed | 1 | 12 | 54478 | 3333 | 47171 | 0 |
| rc.10 focus | 2 | fest-exclusive | passed | 2 | 8 | 41687 | 2175 | 30823 | 0 |
| Pi | 1 | tuple-index | passed | 1 | 4 | 6927 | 592 | 9470 | 0 |
| Pi | 1 | request-union | assertions | 2 | 7 | 14809 | 1036 | 16238 | 0 |
| Pi | 1 | fest-optional | passed | 1 | 12 | 42460 | 1628 | 29458 | 0 |
| Pi | 1 | fest-exclusive | passed | 2 | 9 | 27866 | 1494 | 23162 | 0 |
| FreeHand | 1 | tuple-index | assertions | 1 | 10 | 21535 | 1640 | 28695 | 0 |
| FreeHand | 1 | request-union | assertions | 2 | 8 | 14429 | 1171 | 19708 | 0 |
| FreeHand | 1 | fest-optional | passed | 1 | 11 | 30132 | 1892 | 38126 | 0 |
| FreeHand | 1 | fest-exclusive | agent | 2 | 12 | 46968 | 1652 | 30892 | 1 |
| DSH | 1 | tuple-index | assertions | 1 | 4 | 7997 | 679 | 13379 | 0 |
| DSH | 1 | request-union | assertions | 2 | 4 | 8326 | 652 | 13920 | 0 |
| DSH | 1 | fest-optional | passed | 1 | 5 | 12962 | 787 | 13965 | 0 |
| DSH | 1 | fest-exclusive | agent | 0 | 12 | 39146 | 1279 | 22947 | 1 |
| 开发版 | 1 | tuple-index | passed | 1 | 4 | 9150 | 1245 | 18128 | 0 |
| 开发版 | 1 | request-union | assertions | 2 | 8 | 24318 | 1850 | 26822 | 0 |
| 开发版 | 1 | fest-optional | passed | 1 | 6 | 20700 | 1198 | 18013 | 0 |
| 开发版 | 1 | fest-exclusive | assertions | 2 | 12 | 65857 | 3982 | 63430 | 0 |
| 开发版 | 2 | tuple-index | assertions | 1 | 6 | 17259 | 1668 | 31499 | 0 |
| 开发版 | 2 | request-union | assertions | 2 | 10 | 31597 | 2269 | 43867 | 0 |
| 开发版 | 2 | fest-optional | passed | 1 | 8 | 30603 | 1330 | 21956 | 0 |
| 开发版 | 2 | fest-exclusive | assertions | 0 | 12 | 53330 | 3303 | 49384 | 0 |
| 诊断 | 1 | request-union | assertions | 2 | 9 | 29255 | 1953 | 27702 | 0 |
