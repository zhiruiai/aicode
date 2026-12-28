# 使用终端与会话

配置[模型](models.md)后，运行 `aicode --tui --root D:\project --tasks --check-code --team --write --snapshots --session main`。在源码目录可将 `aicode` 替换为 `node dist/cli.js`。在不支持 ANSI 的终端使用 `--plain`。

只想阅读代码时，省略 `--write`、`--snapshots` 和 `--exec`。常见的第一条任务可以写成“请沿着 @src/cli.ts 找到会话保存位置，说明取消任务时会发生什么，并给出文件位置”。

## 首次启动

用 `--session 名称` 开始持久会话，之后可以用 `-c` 或 `--continue` 打开当前工作区最近写入问答的会话，导入和复制的记录也参与选择。没有历史时会提示先建立会话。`-r` 或 `--resume` 在全屏终端打开会话选择器。这三种入口互斥。

在脚本中用 `-p` 或 `--print` 让标准输出只包含最终回答，进度和用量写入标准错误。提供任务参数时，管道内容作为不可信的终端输出附上，恢复草稿保留任务原文。只提供管道时，管道内容本身就是任务。管道输入须为 UTF-8，最多 1 MiB。启用持久会话后应将输入视为可能保存的内容。

Windows 源码目录已构建时，可双击 `scripts\start-tui.cmd` 在本项目中开始，使用 `tui` 持久会话、任务草稿、类型检查、文件写入审批和快照。未授权命令执行。要在其他项目中使用，请打开 PowerShell，进入已构建的 AICode 源码目录后运行以下命令。安装包用户把 `node dist/cli.js` 换成 `aicode`。

```powershell
node dist/cli.js --setup --root D:\project --tasks --check-code --write --snapshots --session main
```

依次选择 1 Custom、2 OpenAI、3 DeepSeek、4 Anthropic、5 OpenRouter API 密钥或 6 OpenRouter OAuth，填写模型名。DeepSeek、Anthropic 和 OpenRouter 可留空使用默认模型。Custom 还要输入 API 基址，例如 `http://127.0.0.1:8080/v1`。基址输入时隐藏，提交后显示规范化地址。确认目标可信后输入 `y`，再输入密钥。自定义网关允许空密钥。敏感字段不回显，不记录在输入历史中。Ctrl+U 清空当前项，Esc、Ctrl+C 或 Ctrl+D 取消。每次只粘贴一行。

使用密钥的向导不主动联网。选择 OAuth 时，在浏览器打开授权链接后，将一次性授权码填回终端以联网兑换密钥。向导配置仅保留在当前进程内。应用仍可能根据其他开关保存会话和快照。设置环境变量可免去下次填写。使用 `--setup` 时不沿用已有服务的密钥。仅在全屏终端完全没有模型配置时自动启动向导，部分配置缺失时可显式加 `--setup`。如果使用交互配置之前的旧版本，请根据 `--version` 核对按键，以下以 rc.13 为准。


## 常用操作

在 `/tree` 第一层用 `Ctrl+←` 折叠、`Ctrl+→` 展开当前分支，也可用 Alt 配合方向键。在分支内，默认 `Ctrl+T` 隐藏工具条目，`Ctrl+U` 只显示问题，`Ctrl+A` 显示全部，`Ctrl+O` 轮换视图。`Ctrl+X` 请求终端通过 OSC 52 复制所选的已脱敏问题或回复，需要终端允许剪贴板写入。重新绑定的快捷键以界面提示为准。

在分支内选中某一轮，按 `Shift+L` 编辑标签，清空后确认即可移除。标签限单行 128 个 UTF-16 单元。`Ctrl+L` 筛选带标签的轮次，`Shift+T` 切换显示最近标记时间。一轮的问题、工具记录和回复共享标签。复制会话或创建分支时，只复制已完整继承轮次的标签。标签随会话存储，持久会话使用本机明文数据库。标签不会进入模型上下文、导出文件或分享内容。

要先检查 TypeScript 公开接口，把启动命令中的 `--check-code` 换成 `--test-first`。状态栏会显示「先测后改」。工具记录中的「类型用例初检」「类型用例复查」「类型用例修订」分别显示通过数和总数，失败时列出用例名。修订时可以展开查看原因。用例只对本次任务生效，恢复任务后再次修改前需重新提交。需要长期保持的要求可写入 [`--contract` 指定的验收文件](workflows.md#公开类型验收与临时示例)。

当模型用 `code` 检查 TypeScript 示例时，工具前的勾表示调用完成。单独一行的「模型示例检查」说明断言结果。开启 `--check-code` 时，相关修改还可以触发「模型示例复查」。这两项用于提示模型继续核实。若「TS/JS 局部检查」或指定的验收命令失败，任务必须先修复才能成功结束。

看到「仅推导类型，未验证断言」时，示例中的类型别名只展示推导值。把预期写在注释里不会产生类型错误。需要验证的预期应写成断言。

若终端或 Web 工作台提示「两种实现都通过了当前示例」，请核对提示中的边界条件是否符合需求。若显示「候选改法在内存中通过了失败的示例，尚未写入」，仍要查看实际修改的差异并按当前权限审批。候选验证本身不会改动文件。

审批页在差异上方显示本次任务中最近一次检查的结果。它描述的是已检查的内容，待审批的修改尚未应用。新任务会重置这条提示。

默认 CLI 使用 Pi 键位。按 `F1` 查看生效键位，`F2` 打开本次进程的设置。由 rc.3 升级时请注意，Ctrl+P 现在会轮换模型，打开命令面板请按 Alt+D。可在设置中选 Classic 恢复原有键位。SDK 直接构造 `tui()` 时保留 Classic 默认键位。

| 操作 | 默认按键或命令 |
| --- | --- |
| 编辑与提交 | Enter 发送，Ctrl+J 或 Alt+Enter 换行。支持多行中文、Emoji 和括号粘贴。运行时 Alt+Enter 用于追加任务 |
| 光标与删除 | 方向键移动，Ctrl+左右跳词，Home/End 行首行尾，Ctrl+A/E 全文首尾，Ctrl+U 清空，Ctrl+W 删前词，Ctrl+K 删至行尾 |
| 历史与撤销 | Ctrl+R 查找和回填，Ctrl+Z 撤销，Ctrl+Y 重做。文件撤销使用 `/undo` |
| 查命令和文件 | 输入 `/` 查看建议，方向键选择，Tab 填入。输入 `@` 与文件名后按 Tab 搜索，选中后只插入相对路径 |
| 会话 | Ctrl+N 新建，Ctrl+S 选择，Alt+T 打开会话树 |
| 模型 | Ctrl+L 打开选择器，Ctrl+P/Alt+P 轮换，Shift+Tab 调整推理强度 |
| 查看记录 | Ctrl+F 搜索，Ctrl+T 查工具和检查详情，Ctrl+O 展开或折叠。方向键和 PgUp/PgDn 滚动，Home/End 首尾，Esc 或 q 返回 |
| 审批 | **F8 只批准当前请求**。N、Esc、回车拒绝。PgUp/PgDn 审阅，窗口过小时自动拒绝。普通行编辑模式仍需输入 yes |
| `/permissions` | 查看或管理授权。选择授权范围后按 F8 确认。文件和搜索分开，搜索词会发给 Exa。只有 `--allow` 中完全相同的命令和参数可获得会话授权。仅普通文件修改可长期信任，独立于 `/trust` |
| `/permissions session`、`/permissions reset` | 前者清除本次会话授权，后者同时撤销工作区文件信任。详见[授权范围](acp.md#可选的授权范围) |
| 退出 | Ctrl+C 取消任务，空闲时退出。Ctrl+D、`/quit` 或 `/exit` 退出 |
| 常用命令 | `/help`、`/tools`、`/hotkeys`、`/settings`、`/status`、`/changelog` |

窗口支持逐行刷新、Markdown、代码与 diff 着色。每条输入和单次括号粘贴最多 32768 个 UTF-16 代码单元，超限整次拒绝。工具结果可保留 16000 字符，终端最多缓存 180 项。审批中的长行或大段改动可能被截短，请在无法确认时拒绝并要求拆分提交。`/diff` 可看本次界面的审批提议，包括已拒绝的操作。`/history` 和 `/undo` 需要开启快照。

任务中断后，「未收到工具结果」表示执行结果未知。写入可能已经生效，请先核对工作区。自动项目验证返回失败或未能完成时，按 Ctrl+T 查看可用的错误详情。程序会尝试遮盖密钥和常见凭据，分享日志前仍需自行检查。

## 运行中修改方向

假设正在让模型检查代码。发现它走偏时，输入“先定位失败原因，暂时别改文件”并按 Enter。纠偏会在当前响应和工具批次完成后加入同一任务的下一次模型请求，沿用原步骤和用量预算。已执行的动作不会撤销。要阻止正在审批的操作，请先按 N 拒绝。

| 目的 | 操作 |
| --- | --- |
| 修改当前任务 | Enter。多次纠偏按先后顺序，每个模型步骤取一条 |
| 当前任务结束后再做 | Ctrl+Q 或 Alt+Enter。后续任务单独运行 |
| 取回待发内容 | Alt+Q 或 Alt+上，将待发消息和当前草稿合并回编辑框。超长时两者都保留 |
| 管理队列 | `/queue` 查看，`/drop 2` 删除第 2 项，`/drop all` 清空，`/pause` 暂停 |
| 继续或重试 | 空闲时 `/continue` 继续等待中的任务。`/retry` 回填失败任务和已采纳的纠偏，检查后再发送，需重新附加图片或命令结果 |

无面板或审批时 Esc 可中断任务。失败和中断会暂停队列。两类消息共用 8 个等待位置。等待中的内容不会跨会话自动执行，退出会丢弃尚未发送的输入与待发任务。`/resume` 默认打开历史会话。Classic 为兼容旧版，在有等待项时用它恢复队列。建议统一使用 `/continue` 恢复队列。

## 任务进度与中断恢复

使用 `--tasks` 时，模型可用 `plan` 工具列出至多 8 个步骤并更新已完成数量。当前步骤显示在终端内，运行中输入 `/plan` 可查看完整列表。简单任务可能不创建计划。进度来自模型报告，仍需看工具结果和检查是否通过。

若项目有可重复的检查命令，可在可信项目中启动以下配置。把路径和检查命令换为当前项目的实际值。

```powershell
node dist/cli.js --tui --root D:\project --tasks --write --snapshots --session main --verify "npm test"
```

例如，让模型「先检查现有调用，再修改实现，最后更新公开导出。把第 2、3 步分别设为验收点」。模型可提交 `plan({steps:["检查","修改实现","更新公开导出"],done:0,verify:[2,3]})`。在 `/plan` 中可看到「待验收」「已验收」。每个验收点都需要本阶段的实际写入、一次独立通过的项目检查和后续提交的 `plan({done: n})`。不能同时提交修改和该次验收。模型可以调整未完成部分，保留已完成的前缀和原验收点。只读分析任务使用普通计划。

恢复带验收点的草稿时需要再次指定可信的 `--verify`。已有写入、命令、未确认操作或检查记录时会重新检查。若已验收阶段失效，会重新打开该阶段，保留实际文件，允许调整剩余步骤。该机制只能验证命令覆盖的要求，无法保证用户指定的检查充分。

1. 长任务中可按 Esc 中断。若要保留恢复记录，启动时同时指定 `--session main`。临时会话的恢复记录随进程退出而消失。
2. 重新打开相同工作区及会话，带上原先的 `--tasks`、`--check-code`、`--contract` 和 `--verify` 等选项。开启 `--tasks` 后，`-r` 或 `/resume` 也能找到首轮就中断、还没有成功问答的空闲会话。`-c` 仍按最近写入的问答选择。输入 `/resume-task` 将上次任务、已应用的纠偏、操作计数和需复核的路径放入输入框。仍在同一进程时也可用 `/retry`。
3. 保留恢复信息，按需修改下方的任务文字，重新附加图片或命令结果，按 Enter 开始新一轮。不会重放旧工具调用或复用审批。若模型提出新的写入，仍须按当前权限审批。新一轮使用新的步骤和用量预算。

恢复时仍会核对已记录文件的版本。开启文件预读后，只有任务正文和补充要求中点名的文件才参与自动预读。升级前已复制的草稿如果提示头部过期，请用 `/resume-task` 重新取回，再追加要求。

恢复后可以直接用 `plan({done: 2})` 更新计划进度。原计划标签若能在脱敏用户请求里找到，草稿只存文字位置。其他标签降为阶段词或步骤编号。默认情况下，`checkpoint` 只保存当时的进度与操作计数。

如需跨进程保留工作笔记，在首次启动和恢复时均使用 `--task-notes`（已包含 `--tasks`），SDK 对应 `taskNotes: true`。草稿会额外保存最近一次单独提交且成功的检查点笔记和最近一次 `--verify` 失败摘要，脱敏后分别最多 2000 和 800 个 UTF-16 单元。恢复首轮将笔记作为不可信的历史资料提供给模型。若启用了当前检查，优先使用新结果，省略旧失败摘要。窗口紧张时可能截短或省略这些资料。改写原任务正文或仅用 `--tasks` 提交恢复草稿时会清除旧笔记和摘要。

恢复时会读取记录内的文件，标出已变化、缺失和无法确认版本的路径。已启用的 TS 检查会复核仍存在的源码及索引内的引用方。缺少原编辑前基线时，既有诊断也可能需要处理。之前有写入、命令、未确认操作或检查记录时，新进程将重新执行本次启动明确指定的 `--verify`。

对普通计划，若同一实例仍有有效的通过记录且文件复核一致，则沿用上次结果并告知模型没有重跑。同一实例中其他会话的写操作或命令派发会使记录失效。即使在复用结果后才失效，也会在提交最终答复前复查。外部程序对未记录依赖的更改可能无法发现。不要用有不可重复副作用的命令做检查。

每个工作区和会话保留最近一份草稿。开启新任务会替换它，成功后清除。恢复数据在本机 SQLite 中以明文保存，包含最多 16000 个 UTF-16 单元的脱敏用户输入、32 条可记录路径及版本标识、受限的步骤信息、检查状态和计数。默认不保存模型笔记、工具原始参数、输出或图像。`--task-notes` 可能保存源码片段或检查输出，且恢复时会发给当前模型。脱敏有局限，请勿在问题里写入密钥。完整会话和 `--snapshots` 有独立的保存规则。

同时运行多个客户端时，应为每个任务使用不同的会话名。启用 `--tasks` 的同机客户端会在发送模型请求前检查持久草稿的归属。已有任务正在使用同一版本的会话时，第二个客户端会收到占用提示。正常结束或取消会释放占用，进程意外退出后仍可使用 `/resume-task` 复核记录。若操作系统把进程号分给另一进程，恢复可能要等该进程退出。

跨进程保护要求客户端在同一台机器上使用同一工作区和数据库，且都启用了新版任务插件。临时会话、旧客户端或其他工作区不具备相同的并发保护。会话在任务中途发生变化时，后续写操作会检查会话版本，已派发的操作仍需核对。

## 模型与长会话

- `/model` 搜索模型，也可直接输入 `/model custom/my-model`。使用 `/model default` 回到启动模型。可选项包含本地预设和手动添加的模型，账号权限在实际请求时由服务端判断。
- `/scoped-models` 配置轮换列表。也可在启动前设置 `AICODE_MODELS`，使用逗号分隔。`/thinking` 选择推理强度，`AICODE_THINKING` 设置初始档位。默认档位省略相关请求参数。网关可能不接受部分档位，使用 `/thinking default` 复原。界面不会显示模型的私有推理字段。
- `/login` 为 OpenAI、Anthropic、OpenRouter 或 DeepSeek 输入本次进程使用的 API 密钥。`/login openrouter --oauth` 使用授权码。Windows 用户可用 `--save` 选择加密保存。`/llama` 操作已配置的本机路由服务。详见[模型接入](models.md)。请只在不回显的输入框填写，勿写进命令。自定义网关通过启动向导或环境变量配置。`/logout` 仅停用进程内的连接，不撤销服务端密钥，不删除已有环境变量。不同提供商使用各自的凭据。切换前注意，后续提问可能把历史问答发给新服务。
- `/new [名称]` 新建，`/name [名称]` 显示或更改名称，`/sessions` 查看列表，`/switch 名称` 切换。`/session` 显示当前会话来源、轮数、摘要进度和本次运行的用量，`/status` 汇总本次进程的成功任务和手动摘要用量。用量不等同于计费账单。
- `/tree` 先选同一谱系的分支，再选择最新位置、某轮回复后续写或修改历史问题。选择历史位置会创建新分支，源问答保持不变。`/fork` 直接选择旧问题并回填，`/fork 名称` 从当前位置分支。`/clone [名称]` 创建独立会话树。选择“工具记录”后，可在调用前或结果后分支。并行工具按整批切分。默认保留工具名、部分路径、成败与长度，省略原始参数和输出。分支不会重放操作或还原磁盘文件。
- 未压缩记录达到 32 轮或约占上下文窗口的五分之一时自动在本地摘取摘要。除问答外，还从最近至多 128 条工具记录提取读写路径和失败的工具名。保留原始问答，摘要可能遗漏细节。`/log` 回看最近 32 轮，`/clear` 仅清屏。
- 需要模型整理摘要时，用 `/compact 保留路径和失败用例` 手动指定重点，或用 `--model-summary`（SDK 为 `modelSummary: true`）启用自动整理。自动整理在本轮问答保存后执行，需要至少一个剩余步骤和 1,024 Token，用量计入本轮。手动整理单独计量。两种方式都会将脱敏后的摘录发给当前模型，最多请求一次，禁用工具和自动重试，输入与输出合计按至多 8,192 Token 规划，输出上限 512 Token。预算不足或请求失败时回退到本地摘取。
- `/export sample.jsonl` 或 `/export sample.html` 在项目的 `aicode-sessions` 子目录新建文件，不覆盖现有文件。导出是用户发起的独立操作，默认只读工具模式下也可导出。`/import sample.jsonl 新会话名` 导入到新会话。AICode JSONL 每行包含 `prompt` 和 `answer`，可带工具元数据和用量，文件上限 1 MiB。导入 Pi v3 JSONL 时，从最后一个节点向前还原当前分支，提取完整文本问答。原会话 ID 和目录只作来源说明，不切换目录。旁支、工具、私有推理、图片和费用均不迁入。导出前请检查敏感内容。
- Ctrl+X 或 `/copy` 请求终端复制上次回复，需要终端支持 OSC 52，最多 64000 字节。Ctrl+S 切换会话时，在进程内保留最多 32 份草稿。

### 按需回看

用 `aicode --tui --root D:\project --session main --recall --task-notes` 启动。只想在进程内试用时，去掉 `--session main`。查看分支概况可直接用 `/summary` 或 `/summary 分支名`，无需开关。摘要从当前会话树的已有记录中本地摘取，不改动会话也不调用模型。

要将同一会话树的另一条分支作为参考，先切到目标分支，再用 `/summary --attach 来源分支名` 预览并附加摘要。提交下一次提问时，模型才会收到这段历史资料。可用 `/detach` 移除。切换会话或模型会清除待发送的附件。文件、审批和运行中的任务不会随摘要转移。

- 开启 `--recall` 后，通过 `/tree` 查看轮次和工具顺序，输入 `/recall 3 2` 查看当前分支第 3 轮的第 2 次调用。单页 4096 个 UTF-16 单元，按末尾提示用 `/recall 3 2 4096` 继续。分支只继承分叉点以前已保留的整批记录。关闭开关后创建的分支不会复制明细。
- 模型可按需使用 `recall({})` 获取本轮工具目录、上下文估算、剩余预算和用量。`turn` 指定历史轮次，`pair` 指定序号，`query` 按字面搜索已完成问答。成功独立调用 `checkpoint` 时，可用 `keep` 指定至多 32 个步骤，优先保留对应批次。窗口不足时仍会裁剪。回看结果可能过时，编辑前须重新读取当前版本。
- 同时开启 `--task-notes` 和 `--recall`，中断草稿最多保留 2048 次工具调用的索引。明细共用 65536 个 UTF-16 单元，每条至多 16384，优先保留失败或有修改的调用，同等条件下优先保留较新的内容。重启时沿用开关和会话，输入 `/resume-task`，复核后提交。模型能用 `recall({turn:-1})` 查询这些记录。不会重放命令或恢复未提交的文件版本。[跨轮次后台作业](processes.md#同一会话跨轮次使用)仅限同一进程内的成功会话。
- SDK 使用 `recall: true`，插件可在任务中通过 `ctx.memory.get(signal, key)`、`ctx.memory.set(signal, key, value)` 读写当前分支的短文本。每个值最多 8192 个 UTF-16 单元，按工具批次记录，随成功的会话轮次提交。请为键加上插件名前缀。

**开启前请评估隐私风险。** 每轮工具明细与插件状态共享 1 MiB 的内容预算，超出剩余预算的工具明细会跳过。工具参数最多保留 32000 个 UTF-16 单元，不递归记录回看结果。持久会话使用本地明文 SQLite。命令、源码和输出可能含有未识别的密钥，并可能发给当前模型。导出不会附带这份私有明细，但问答中仍可能引用它。关闭开关不会删除之前的记录。

### 历史用量和价格

从 rc.28 起，CLI 各入口以 `提供商/模型` 记录新回合。旧记录只存了模型名时，请为旧名称保留单独的价格项。

`/session` 分别展示已记录问答的历史用量、本次运行的成功请求统计。历史包含克隆、分支继承或从 AICode 导入的问答，无法累计为账户账单。未记录用量的旧问答、单独摘要、失败请求均不计入历史问答费用。设置 `AICODE_PRICES` 后按当前价格估算费用并标注覆盖轮数。每一项按当轮模型标识匹配。单价为每百万 token 美元，`input` 表示未命中缓存的输入，`cached` 表示命中缓存的输入。有缓存且缺少对应单价时跳过该模型。以下数字仅用于演示。

```powershell
$env:AICODE_PRICES = '{"custom/example":{"input":2,"output":8,"cached":1}}'
```

### 分享和问题报告

| 命令 | 行为 |
| --- | --- |
| `/share local` | F8 确认后启动本机只读文本链接，15 分钟后或退出 TUI 时失效。再次生成将替换旧链接。`/share stop` 可提前关闭 |
| `/share gist` | 需要单独配置拥有 Gists 写入权限的 `AICODE_GIST_TOKEN`。F8 确认后将预览的问答文本上传至 [GitHub Gist](https://docs.github.com/en/rest/gists/gists#create-a-gist)。持有链接的人均可查看。删除远端内容需要到 GitHub 操作 |
| `/bug [说明]` | 预览后按 F8 创建本机 `~/.aicode/bug-*.txt`，仅含版本、平台、Node 版本和用户说明。没有自动上报服务 |

用 PgUp/PgDn 审阅，Enter、N、Esc 拒绝。分享会排除工具记录和直接附加的命令结果，遮蔽已配置密钥与部分常见凭据格式。问答正文仍可能含代码、私人资料或模型转述的命令输出，分享前应检查全文。

## 更多输入方式

- `/attach screenshots/home.png` 为下一条问题添加工作区图片。Alt+V 或 `/paste-image` 主动读取剪贴板中的图片。Windows 需要可用的 PowerShell 和系统剪贴板，macOS 使用 pngpaste，Linux 使用 wl-paste 或 xclip。每次任务最多 3 张 PNG、JPEG 或 WebP，总计最多 4 MiB，每张预留 1600 个估算 token。发送需要视觉模型支持。对话记录只保存附件数量标记。切换模型或会话会清空待发内容。
- `!git status` 通过已配置的 run 工具执行，将输出作为数据附到下一次提问。`!!git status` 只在本地显示。`/detach` 清空下次提问的命令结果与图片。两种命令都需要 `--allow`、`--sandbox` 或 `--exec` 授权，且保留审批。直接使用参数数组，不解析管道或重定向。复杂参数可用 `!["git","log","-1"]`。
- Ctrl+G 或 `/editor` 用外部编辑器修改草稿。依次读取 `AICODE_EDITOR`、`VISUAL`、`EDITOR`，接受可执行程序路径或 JSON 参数数组。请配置可信且等待文件关闭的编辑器，例如 `["/usr/bin/vim"]`。编辑期间草稿以临时文本文件保存。关闭后返回终端并等待人工发送。

## 项目信任与热重载

- `/trust` 保存当前项目的信任决定，可随时撤销。启用时，根目录的 `AGENTS.md` 会作为指南发给模型，并注册 `.aicode/prompts/*.md`。该决定绑定目录路径与文件系统身份。显式提供的 `--instructions`、`--skills`、`--plugin` 仍按启动参数加载。信任不授予额外的写入、命令或审批权限。
- 模板文件 `.aicode/prompts/review.md` 中可写“检查 $1 的边界情况，重点关注 $2”。输入 `/review src/index.ts 空值` 将展开为草稿。参数按空白分隔，`$ARGUMENTS` 或 `$@` 引用整串参数。名称以小写英文字母开头，最多 48 个 ASCII 字母、数字、下划线或连字符。最多 64 个模板，每个 32 KiB，总计 256 KiB。模板不可覆盖内置命令。
- 用 `--skills 目录` 加载后，名称由字母、数字、下划线或连字符组成的技能可输入 `/skill:名称 任务`。普通技能只填入简短请求。保留首行并发送时，AICode 会通过 `skill` 读取技能，空间允许时直接附在首个模型请求中。正文不写入草稿和用户消息。`/detach` 可取消预加载，模型仍可按需读取可用技能。标有 `disable-model-invocation: true` 的技能会把正文与任务一同填入草稿，最多 32768 个 UTF-16 单元。核对后再发送。
- `/reload` 重读设置、项目模板、显式指南和技能索引。已加载的 ESM 插件需要另行确认，重载失败会尝试恢复旧注册。模块顶层产生的外部副作用不能自动撤销。插件目录中的校验摘要继续使用启动时的值。依赖模块受 Node 模块缓存限制。
- `/learn` 查看验证策略、检查通过率与失败记录。可看到失败后定位、修改、复查的[纠错策略](workflows.md#策略演进)。在后续两个独立任务中验证过的策略可通过 `/learn export` 导出为 `aicode-skills/verified-checks/SKILL.md`，不会覆盖已有文件。`/learn rollback` 尝试恢复备用策略。`/learn forget` 清空本项目的学习数据。这些操作都需要确认。使用 `--allow`、`--sandbox`、`--verify` 或 `--exec` 且未传 `--no-learn` 时启用学习。

## 键位、配色与插件

使用 `/settings save` 将当前偏好保存到用户目录，按工作区区分。启动时 `--tui-config 文件路径` 指定的 JSON 优先。以下为可选设置示例，颜色采用 0 至 255 的终端色号。审批键、取消、退出等保留键不能重新绑定。`/theme dark`、`/theme light`、`/theme mono` 即时调整当前配色。

```json
{
  "profile": "pi",
  "theme": "dark",
  "expanded": false,
  "mouse": false,
  "inlineImages": true,
  "bindings": { "commands": "alt+k", "tree": "f4" },
  "palette": { "accent": 81, "success": 78 }
}
```

默认关闭鼠标跟踪，保留系统选区。启用后可用滚轮翻阅记录、审批和菜单，单击菜单只改变焦点。图片预览只显示待发送附件。支持识别到的 Kitty、Ghostty 的 PNG，以及 iTerm2、WezTerm 的小图。未知终端、tmux、screen 或不满足尺寸条件时显示附件数量。

`/plugins` 列出已装载扩展，`/catalog` 搜索本地目录，`/install 名称` 装载已校验的目录插件。`/load 路径`、`/reload 名称` 和 `/unload 名称` 管理可信本地插件。`/mcp` 管理[预设的 stdio 或 Streamable HTTP 服务](workflows.md)，支持登录、停用、启用、重连与逐个工具隐藏。插件和外部服务拥有宿主权限，仅加载可信来源。

`--session main` 会启用当前工作区的持久化会话库，包括交互中创建的分支。省略时，对话只在本次进程内可见。文件快照与验证经验有独立的持久化选项。会话分支复制问答和相应元数据，不会创建 Git 分支、复制文件或还原工作区。

下面几个操作在进程退出后仍可使用，无需模型凭据。分支截止轮次从 1 开始，包含对应轮次。导出包含全部已完成问答，请按敏感数据处理。

```powershell
aicode --root D:\project --sessions
aicode --root D:\project --session main --fork option-b --revision 1
aicode --root D:\project --export option-b
aicode --root D:\project --history
```

## 为界面注册自己的命令

将以下内容保存为 `project-status.mjs`，用 `--plugin ./project-status.mjs` 启动或在终端执行 `/load ./project-status.mjs`。输入 `/project-status` 或按 Alt+B 选择操作。`/unload project-status` 后面板、按键和命令都会移除。

```js
export default {
  name: 'project-status',
  inject: ['ui', 'dialog', 'tools'],
  apply(ctx) {
    ctx.effect(() => ctx.ui.setWidget('project', ['Alt+B  查看项目状态']))
    ctx.effect(() => ctx.ui.setStatus('project', '项目已加载'))
    ctx.effect(() => ctx.ui.registerShortcut('alt+b', '/project-status'))
    ctx.effect(() => ctx.dialog.add('project-status', '查看项目状态', async () => {
      const index = await ctx.ui.select('查看项目状态', ['会话', '工具'])
      if (index === undefined) return ''
      return index === 0 ? ctx.dialog.name : ctx.tools.specs().map(t => t.name).join(' · ')
    }))
  },
}
```

`ctx.ui` 还公开 `input`、`setDraft`、`notify`、`custom` 和 `setEditor`。自定义面板实现 `title`、`render(columns, rows)` 和 `key(key, text)`，按键处理返回字符串结束面板，Esc 取消。自定义编辑器可继承 `aicode-harness/tui` 导出的 `Editor`。不要在插件初始化时等待用户输入，交互需等终端启动后由命令触发。

SDK 使用 `interactive('main')` 配合独立的 `aicode-harness/tui` 入口。嵌入自定义界面时，可通过 `approveFile` 查看文件 diff，`approveCommand` 审批命令。`approveTool` 作用于所有声明为写入或执行的工具，在工具实现前调用。仅显式返回 `true` 放行。授权回调不能扩大工具本身的权限。

```ts
import { createHarness, interactive, modelFromEnv, modelInfo } from 'aicode-harness'
import { tui } from 'aicode-harness/tui'

const root = process.cwd()
const ui = tui({ root, model: modelInfo().model, access: '可写', persistent: false })
const app = await createHarness({
  root, model: modelFromEnv(), write: true, approveFile: ui.approveFile,
  plugins: [interactive(), ui.plugin],
})
try {
  await ui.run(new AbortController().signal)
} finally {
  await app.fiber.dispose()
}
```
