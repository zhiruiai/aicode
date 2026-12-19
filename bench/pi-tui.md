# AICode 与 Pi 1.10.0 的终端交互核对

## rc.6 补充验证

2026-12-14 在 Windows 伪终端运行编译后的 CLI，使用本机模拟模型，开启 `--tui --tasks --write --check-code --snapshots --session rc6smoke`。第一步更新了两项计划，显示已完成 1 项。第二次模型请求模拟 HTTP 400。退出进程并以同一工作区和会话重启，欢迎区提示恢复。`/resume-task` 回填原任务与计划计数，按 Enter 后才发出第 3 次请求。模拟服务核对上下文及可用工具并返回成功。此用例检查 AICode 的中断恢复，未对 Pi 重跑同一实验。

## rc.5 核对结果

2026-12-14 对照本机 Pi 1.10.0 的[命令表](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/slash-commands.md)检查 CLI 全屏模式。[命令注册测试](../test/tui.test.ts)覆盖同一组 26 项，均有入口和帮助文本。下表逐组说明行为与边界。该检查不代表所有提供商、文件格式、操作系统或扩展协议兼容。

| 入口                                            | rc.5 可执行的操作                                                    | 已知范围与验证                                                                                                             |
| ----------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `/model`、`/thinking`、`/scoped-models`         | 搜索、切换、轮换并按模型记住推理档位                                 | 以本地配置与预设为准，实际可用性由服务决定                                                                                 |
| `/settings`                                     | 键位、主题、工具详情、鼠标、图片预览、按工作区保存                   | [设置与热重载](../test/terminal-resources.test.ts)。命令行指定的 JSON 优先                                                 |
| `/login`、`/logout`                             | 临时密钥、OpenRouter OAuth、Windows 加密保存与删除                   | [凭据](../test/model-credentials.test.ts)和[向导](../test/tui-setup.test.ts)。不覆盖 Pi 的全部订阅登录                     |
| `/llama`                                        | 列出、加载、使用、卸载本机模型                                       | [回环路由测试](../test/model-llama.test.ts)，需设置 AICODE_LLAMA_URL                                                       |
| `/new`、`/resume`、`/name`、`/fork`、`/compact` | 新建、恢复、改名、选问题分支、定向摘要                               | 自动摘要本地生成，手动摘要优先使用模型                                                                                     |
| `/session`、`/tree`、`/clone`                   | 历史用量及按配置估价、工具节点分支、克隆记录                         | [工具节点测试](../test/session-tools.test.ts)。并行工具按整批切分，只保存元数据，私有推理与原始工具输出不进入工具记录      |
| `/import`、`/export`、`/copy`                   | AICode JSONL 往返、HTML 导出、Pi v3 文本导入、OSC 52 复制            | [迁移测试](../test/session-pi.test.ts)。Pi 保留当前路径的完整文本问答和只读来源信息。导入导出限项目的 aicode-sessions 目录 |
| `/share`、`/bug`                                | 限时本机链接、非公开 GitHub Gist、准备本地问题报告                   | [分享测试](../test/tui-sharing.test.ts)。分享前审阅并按 F8 确认，报告不自动发送                                            |
| `/trust`、`/reload`                             | 记住目录信任、重读项目指南、模板、键位、主题、技能与已加载插件入口   | [插件回退测试](../test/extensions.test.ts)。保留启动参数权限与审批，沿用启动时的插件校验目录                               |
| `/mcp`                                          | stdio 与 Streamable HTTP、对已配置服务登录、重连、逐个控制工具可见性 | [HTTP、OAuth](../test/mcp-http.test.ts)与[stdio](../test/tui-mcp.test.ts)。需预设 OAuth 客户端信息，不自动续期             |
| `/hotkeys`、`/changelog`、`/quit`               | 当前键位与版本说明、退出清理                                         | [终端交互测试](../test/tui.test.ts)                                                                                        |

Windows 伪终端实测了编译版 CLI 的 `/trust`、模板草稿回填、`/settings save`、`/reload`、`/import`、`/session`、`/share local` 与 `/share stop`。使用独立临时目录与合成问答，未调用模型。Linux amd64 通过 Docker 容器运行自动化测试。

额外功能包括 [鼠标与图片协议](../test/tui-pointer.test.ts)、插件控件、外部编辑器、[验证策略和技能导出](../test/tui-learning.test.ts)。鼠标跟踪默认关闭，启用后支持滚轮和菜单聚焦。终端内嵌预览仅面向待发送附件，按终端协议、格式与大小判断。GitHub、OpenRouter、llama.cpp 与 OAuth 流程通过模拟响应验证。测试没有向远端发送真实会话。

---

## rc.4 复测结果

2026-12-14 在 Windows 伪终端使用编译后的 `0.2.0-rc.4` 复跑下文的同一模拟实验。第 2 次模型请求同时收到了读取结果和补充指令，任务在第 2 步结束。与本机 Pi 1.10.0 的消息时机一致。后续单独发出的 `/compact` 请求按预期生成摘要。

| 版本        | 第 2 次请求中的角色顺序                 | 同时含文件与补充要求 | 本例任务调用数 |
| ----------- | --------------------------------------- | -------------------- | -------------- |
| Pi 1.10.0   | system → user → assistant → tool → user | 是                   | 2              |
| AICode rc.3 | system → user → assistant → tool        | 否                   | 3              |
| AICode rc.4 | system → user → assistant → tool → user | 是                   | 2              |

同一终端中还实测了 Ctrl+L 搜索、Ctrl+P 轮换、`/thinking` 选择、`/tree` 选取第一条问题回填并保留原分支、`/session` 查看分支来源、`--plugin` 加载状态栏和交互选择框以及 `/quit` 正常退出。模型输出与工具请求由本地脚本生成。下表另参考自动化测试与实现核对，不表示所有项目均经过双端手动操作。

### 同一组 26 项命令

“可用”指能完成主操作，允许键位、参数或入口不同。“部分”指出明确限制。仅比较命令清单，不以数量推算产品成熟度。

| 分类 | Pi 入口                                         | rc.4 范围                                                                                          |
| ---- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 可用 | `/model`、`/scoped-models`、`/thinking`         | 搜索、跨已配置的服务切换、限定轮换、按模型记住档位。列表为本地预设和配置，实际支持由服务决定       |
| 部分 | `/settings`、`/login`、`/logout`                | 本次进程设置和官方服务密钥管理，无订阅 OAuth 或账号持久化                                          |
| 缺失 | `/llama`                                        | 可连接兼容端点，无 llama.cpp 路由器管理                                                            |
| 可用 | `/new`、`/resume`、`/name`、`/fork`、`/compact` | 创建、恢复、改名、选历史问题分支、定向摘要。自动摘要在本地执行。新键位下 `/continue` 恢复等待队列  |
| 部分 | `/session`、`/tree`、`/clone`、`/import`        | 当前进程用量，无历史费用。分支和克隆按已完成问答组织。导入 AICode 问答 JSONL，不恢复第三方工具事件 |
| 可用 | `/copy`、`/export`                              | OSC 52 复制、导出本地 HTML 或问答 JSONL                                                            |
| 缺失 | `/share`、`/bug`                                | 没有在线分享和问题上报                                                                             |
| 可用 | `/hotkeys`、`/changelog`、`/quit`               | 查看当前快捷键、版本变化和退出                                                                     |
| 部分 | `/mcp`、`/reload`                               | 启用、停用与重连已配置的 stdio MCP。按名称重载可信插件，无整套资源热更新                           |
| 缺失 | `/trust`                                        | 保留显式启动权限和逐次审批，没有项目级永久信任开关                                                 |

命令之外已支持纠偏与后续任务分流、待发消息取回、外部编辑器、图片附件、`!` 和 `!!` 参数化命令、按键和配色 JSON、插件控件、浮层及可替换编辑器。保留的差异包括工具节点级分支、鼠标选区、终端内嵌图片预览与 Pi 扩展协议。推理强度可调，私有推理字段不会在终端中展开。系统剪贴板依赖和实体编辑器的交互仍需分平台验证。

参阅[使用手册](../docs/terminal.md)、[终端集成用例](../test/tui.test.ts)、[会话树](../test/session-tree.test.ts)、[摘要与纠偏](../test/compaction.test.ts)、[模型切换](../test/model-selection.test.ts)及 [MCP 管理](../test/tui-mcp.test.ts)。

---

## rc.3 原始基线

2026-12-14，Windows 伪终端，Node 24.18.0。核对对象为 AICode 0.2.0-rc.3 和本机安装的 [Pi 1.10.0](https://github.com/earendil-works/pi/releases/tag/v1.10.0)。本次检查关注用户在终端里能完成的操作。没有评测模型质量、费用或跨平台渲染。

### rc.3 最影响编程的差异

**运行中按 Enter 补充要求，AICode 会等当前任务结束。** 如果需要立刻改变方向，rc.3 用户应先按 Ctrl+C 中断，核实已有文件变更和队列，再发新要求。取消不会撤销已经落盘的操作。

两端分别在同一个仅含 `example.ts` 的临时工作目录中运行。Pi 使用独立配置目录、离线启动、临时会话和只读工具，关闭第三方扩展与 MCP。AICode 使用只读配置和独立会话。两个终端都连接到本地回环地址上的模拟 Chat Completions 服务，使用不同模型标识区分请求。未调用外部模型。

1. 文件内容为 `export const n = 1`。分别输入 `TASK_A read example.ts`。
2. 模拟服务首次收到任务时立即流式输出 `working...`，等 3 秒后要求调用 `read` 读取 `example.ts`。后续请求直接回复完成，不再调用工具。
3. 首次响应仍在流式输出时，在两个终端分别输入 `DIRECTION_B change approach` 并按 Enter。
4. 在请求体中检查工具结果是否含文件内容，以及哪次请求首次包含 `DIRECTION_B`。以下为实际观测，省略系统消息和首条用户消息。

| 终端   | 第 2 次请求                      | 第 3 次请求            | 界面反馈                            |
| ------ | -------------------------------- | ---------------------- | ----------------------------------- |
| Pi     | 助手工具调用、读取结果、补充指令 | 无                     | 显示 Steering，在本次任务下一步采纳 |
| AICode | 助手工具调用、读取结果           | 另起任务，收到补充指令 | 显示排队 1 项，首个任务完成后再启动 |

这个例子仅用于区分消息送达时机，请求数不能外推为性能或费用差距。参见 [Pi 终端说明](https://docs.pi.dev/latest/usage)、[Pi 交互实现](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts)、[AICode 交互循环](../src/plugins/tui/index.ts)及[任务队列](../src/plugins/tui/queue.ts)。

### rc.3 逐项核对

以 [Pi 1.10.0 的命令参考](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/slash-commands.md)列出的 26 项为分母。Pi 的固定命令表含 24 项，另外两项为按资源或配置出现的 `/mcp` 和 `/llama`。本次隔离环境中 Pi 输入 `/` 实见 24 项。未计入第三方扩展、模板、技能和诊断入口。

按主操作是否可以在运行中的 AICode TUI 完成分类。**可用 5 项，部分 4 项，缺失 17 项**。可用允许使用其他入口，部分表示已有直接相关操作但结果或范围受限，缺失表示终端内没有对应操作。启动参数或其他 CLI 操作单独注明。这些数字不代表整个 TUI 的完成度。

| Pi 命令          | AICode TUI | rc.3 可用操作和限制                                                        |
| ---------------- | ---------- | -------------------------------------------------------------------------- |
| `/settings`      | 缺失       | 只有独立的主题等命令，没有可搜索的设置面板                                 |
| `/model`         | 部分       | 同一服务内按名称切换，无参数显示当前模型，没有跨服务选择器                 |
| `/thinking`      | 缺失       | 无推理强度选择                                                             |
| `/scoped-models` | 缺失       | 无可轮换模型列表                                                           |
| `/login`         | 缺失       | 启动时可用 `--setup`，会话内无法登录或保存服务账号                         |
| `/logout`        | 缺失       | 无账号管理入口                                                             |
| `/llama`         | 缺失       | 可连接兼容端点，不能管理 llama.cpp 路由器                                  |
| `/new`           | 可用       | `/new` 或 Ctrl+N                                                           |
| `/resume`        | 可用       | Ctrl+S 或 `/switch 名称` 恢复已有会话。AICode 的 `/resume` 会恢复队列      |
| `/name`          | 缺失       | 可以在新建时命名，无法给已有会话改名                                       |
| `/session`       | 部分       | `/status` 显示会话名和进程内成功任务用量，没有独立会话的完整消息与费用统计 |
| `/tree`          | 缺失       | 会话列表为平铺结构，不能跳转分支节点                                       |
| `/fork`          | 缺失       | 无历史消息选择器。独立 CLI 支持 `--session 源 --fork 目标 --revision 轮次` |
| `/clone`         | 部分       | `/fork 名称` 复制当前问答到新会话，不含完整的工具调用及分支节点            |
| `/compact`       | 缺失       | 有窗口裁剪、重复输出引用和模型可调用的 checkpoint，无手动定向摘要          |
| `/import`        | 缺失       | 无 JSONL 会话导入                                                          |
| `/copy`          | 可用       | 同名命令复制上次回复，依赖终端 OSC 52 支持，最多 64000 字节                |
| `/export`        | 缺失       | 独立 CLI 支持 `--export 名称` 输出问答 JSON，无终端内 HTML 或 JSONL 导出   |
| `/share`         | 缺失       | 无上传分享入口                                                             |
| `/bug`           | 缺失       | 无交互式问题报告入口                                                       |
| `/trust`         | 缺失       | 有操作审批，无对应的项目级信任管理界面                                     |
| `/mcp`           | 缺失       | 可在启动时配置 MCP，终端内不能管理连接和授权                               |
| `/reload`        | 部分       | 只重载指定插件，不能一并刷新键位、模板、技能、主题和上下文文件             |
| `/hotkeys`       | 可用       | F1 或 `/keys` 显示常用快捷键                                               |
| `/changelog`     | 缺失       | 无内置版本历史浏览                                                         |
| `/quit`          | 可用       | `/exit` 或 Ctrl+D                                                          |

实际交互覆盖启动、命令菜单、模型选择、设置、会话恢复、会话树、分支入口、空会话压缩、用量、快捷键、退出和上面的双端任务。其余项目根据发行包文档和命令注册源码核对。没有执行上传、账号授权、真实模型摘要或第三方服务操作。Pi 的空会话压缩提示内容过少，AICode 返回未知命令。

本地证据包括[通用命令](../src/plugins/console.ts)、[终端命令](../src/plugins/tui/commands.ts)、[会话存储](../src/plugins/state.ts)、[独立 CLI 管理操作](../src/cli/manage.ts)、[上下文窗口](../src/plugins/context.ts)和[模型切换](../src/plugins/model/index.ts)。Pi 侧可查[命令注册表](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/slash-commands.ts)和[会话说明](https://docs.pi.dev/latest/sessions)。

### rc.3 命令表之外的交互

| 操作             | Pi 1.10.0 Windows 默认行为                                | AICode rc.3                                                         |
| ---------------- | --------------------------------------------------------- | ------------------------------------------------------------------- |
| 运行中补充或排队 | Enter 调整当前任务，Ctrl+Q 排后续任务，Alt+Q 取回待发消息 | Enter 排后续任务，最多 8 项。可暂停、恢复和删除                     |
| Ctrl+P、Ctrl+L   | 轮换模型、打开模型列表                                    | 打开命令面板、清屏                                                  |
| Ctrl+O、Ctrl+T   | 展开工具结果、切换推理块                                  | 展开工具结果、查找工具与检查结果                                    |
| 中断             | Esc 中断任务                                              | Ctrl+C 中断任务，空闲时退出                                         |
| 编辑与附件       | 可打开外部编辑器、粘贴图片、补全路径                      | 多行文本、撤销重做、`@` 加 Tab 补全文件。未实现外部编辑器与图片附件 |
| 直接执行终端命令 | `!` 和 `!!` 区分是否将输出加入上下文                      | 无这两个前缀操作，输入内容可能作为普通提示发给模型                  |
| 终端扩展         | 可自定义键位、状态栏、小组件、浮层及编辑器                | 插件可注册命令和帮助文字，没有对应的公开控件与键位注册接口          |

Windows 键位以本机 Pi 的 `/hotkeys` 为准。参见 [Pi 键位参考](https://docs.pi.dev/latest/keybindings)、[Pi 组件接口](https://docs.pi.dev/latest/tui)和 [AICode 终端手册](../docs/terminal.md)。本次 AICode 定向回归执行以下命令，57 项全部通过，只验证已有行为。

```powershell
node --test "test/tui*.test.ts" test/console.test.ts test/model-switch.test.ts test/context.test.ts test/sessions.test.ts test/retention.test.ts
```
