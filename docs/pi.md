# AICode 与 Pi 的工作流对照

本轮使用 AICode 0.2.0-rc.31 开发版、CodexHost 插件 0.6.0 和本机 Pi 1.12.0。用 Pi 1.12.0 复核了扩展示例、RPC 首轮响应和[编程评测](evaluation.md)。其他工作流沿用 [Pi v1.11.0](https://github.com/earendil-works/pi/releases/tag/v1.11.0) 的对照，早期客户端联调用的是 Pi 1.10.0。在线文档可能随版本更新。

| 操作 | AICode 现在可以做什么 | 仍有差异 |
| --- | --- | --- |
| [工具与脚本](https://docs.earendil.com/pi/latest/cli) | `-p`、管道、`--json`、`--tools +read,-write`、`-nbt`、`-nt`、`-xt`。工具可见性和执行权限共同生效 | AICode 白名单也约束 MCP，增减项使用精确工具名。两者的 JSON 事件格式不同 |
| [模型与推理](models.md) | TUI、RPC 和开启 `--acp-models` 的客户端可在启动时指定的服务商和模型之间切换。命名网关可在终端登录 | 不复用 Pi 的订阅凭据或虚拟模型 |
| [继续会话](terminal.md) | `-c` 继续当前工作区最近写入的问答，`-r` 选会话。导入 Pi v3 当前分支的完整文本问答时保留轮中补充要求，跳过 Shell 记录和工具输出。可从本地问题、回复或工具批次创建分支 | 默认临时存储。工具明细需开启 `--recall`，无法事后恢复此前未保存的输出 |
| [树导航](https://docs.pi.dev/latest/keybindings#tree-navigation) | 折叠分支、搜索、筛选问题或问答、标记关键轮次、显示标签时间、复制选中内容、从历史位置继续 | 先选分支再选消息。标签按轮次保存，同轮问题、回答和工具共享。未实现按分支段跳转 |
| [技能与扩展](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) | Cordis 插件支持锁定校验和热重载。用 [`--pi-extension`](pi-rpc.md#使用可信的-pi-扩展) 加载可信工具和命令，可拦截输入、观察工具执行、处理读取结果、标记会话、注册兼容模型。TUI 支持快捷键、交互文本面板、工具调用和结果的文本预览 | 技能元数据只识别简单单行格式。Pi 浮层、自定义消息渲染器、边界续跑和动态模型注册仍需适配 |
| [外部控制](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md) | [JSON-RPC](rpc.md)、[Pi RPC](pi-rpc.md) 与 [ACP](acp.md) 共用 AICode 执行器 | Pi 历史视图为当前分支，切换范围和导出路径受工作区限制 |
| [交互命令](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/slash-commands.md) | TUI 提供会话、模型、设置、资源重载和导出等入口。终端中用 `/help` 查看实际绑定 | 命令入口对照见源码中的 `bench/pi-tui.md`。导入、分享、登录和资源信任范围以 [终端手册](terminal.md) 为准 |

## 客户端交付边界

| 场景 | AICode 与 Pi 的差异 | 可核对的行为 |
| --- | --- | --- |
| [信任与授权](https://docs.earendil.com/pi/latest/security) | Pi 对项目资源的信任与工具执行分开。AICode 通过启动参数限制工具权限，再由客户端决定是否按次确认 | 只读模式同时限制模型所见工具及实际执行。切换、重连和分支不会授予新权限 |
| [会话分支](https://docs.earendil.com/pi/latest/sessions) | CodexHost 支持同工作区分支和非破坏性回滚。`AICODE_FORK_ACROSS_CWD=1` 开启跨工作区分支 | 仅复制已确认检查点内的脱敏问答，不传附件、工具记录、文件或权限 |
| [MCP](mcp-auth.md) | 支持显式工具、HTTP、stdio、OAuth、资源与模板发现和读取。[Codemode](codemode.md) 可组合多个只读请求 | 资源逐次确认，二进制仅回占位说明。Codemode 不开放需审批的工具 |
| [SDK](https://docs.earendil.com/pi/latest/sdk) 与 [RPC](https://docs.earendil.com/pi/latest/rpc) | Pi 客户端能接收事件流和扩展 UI 请求 | 额外依赖只在显式配置后使用，不承诺整个第三方生态兼容 |
| 工具结果与委派 | CodexHost 可选开启[子任务进度](team.md)与[后台进程](processes.md) | 子任务没有独立对话视图。命令执行默认关闭，启用后仍需审批 |
| 运行中调整 | CodexHost 可以[补充当前要求](acp.md#运行中的进度和纠偏)、排队下一轮并显示每次请求的用量 | 当前轮只接受文字。确认前断线须核对历史。任务中断后可在新任务之前发送 `/resume-task` |

[桌面能力清单](https://github.com/zhiruiai/aicode/blob/main/extensions/codex-host/CAPABILITIES.md) 单独记录宿主行为和可复现的验证范围。

## 怎么判断改进有效

保留默认系统提示和运行依赖。通过 `--tools` 缩小模型每轮接收的工具说明时，也要核对任务是否仍可完成。例如启用 `--test-first` 必须保留 `type_cases`，恢复带阶段验收的计划必须保留 `plan`。

用原有 `npm run check`、`npm run bench` 和 `npm run release` 检查回归和打包。独立客户端位于源码的 `examples/acp-reader`，离线握手只验证连接。比较编程质量需沿用[模型评测](evaluation.md)的同题、同模型、同预算和相同判分条件。功能覆盖和离线用量估计不足以证明对真实模型的胜率或费用优势。
