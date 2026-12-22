# AICode 与 Pi 的工作流对照

本轮以 AICode 0.2.0-rc.29、CodexHost 插件 0.3.0 和 [Pi v1.11.0](https://github.com/earendil-works/pi/releases/tag/v1.11.0) 为参照。对照按用户可执行的操作划分。Pi 官方在线文档会随版本更新。

| 操作 | AICode 现在可以做什么 | 仍有差异 |
| --- | --- | --- |
| [工具与脚本](https://docs.earendil.com/pi/latest/cli) | `-p`、管道、`--json`、`--tools +read,-write`、`-nbt`、`-nt`、`-xt`。工具可见性和执行权限共同生效 | AICode 白名单也约束 MCP，增减项使用精确工具名。两者的 JSON 事件格式不同 |
| [模型与推理](models.md) | TUI、RPC 及开启 `--acp-models` 的客户端可切换模型。CodexHost 支持同一服务下的显式候选及其推理档位 | 桌面会话不切换服务商。Pi 的自定义供应商、虚拟模型和订阅登录不能直接复用 |
| [继续会话](terminal.md) | `-c` 继续当前工作区最近写入的问答，`-r` 选会话。可导入 Pi 会话、从问题、回复或工具批次创建分支 | 默认临时存储。工具明细需开启 `--recall`，无法事后恢复此前未保存的输出 |
| [树导航](https://docs.pi.dev/latest/keybindings#tree-navigation) | 折叠分支、搜索、筛选问题或问答、标记关键轮次、显示标签时间、复制选中内容、从历史位置继续 | 先选分支再选消息。标签按轮次保存，同轮问题、回答和工具共享。未实现按分支段跳转 |
| [技能与扩展](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) | 显式路径递归发现，按需读取，支持仅手动调用。插件有目录、锁定校验和热重载 | 只识别简单单行元数据。没有自动扫描所有用户目录。Pi 扩展包与 Cordis 插件需要适配 |
| [外部控制](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md) | [JSON-RPC](rpc.md) 支持运行、进度、状态、纠偏、排队、取消、会话树、分页、压缩及用量。编辑器可用 [ACP](acp.md) | JSON-RPC 2.0 与 Pi RPC 的消息格式不同。未提供 Pi 扩展交互控件事件的直接转发 |
| [交互命令](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/slash-commands.md) | TUI 提供会话、模型、设置、资源重载和导出等入口。终端中用 `/help` 查看实际绑定 | 命令入口对照见源码中的 `bench/pi-tui.md`。导入、分享、登录和资源信任范围以 [终端手册](terminal.md) 为准 |

## 客户端交付边界

| 场景 | AICode 与 Pi 的差异 | 可核对的行为 |
| --- | --- | --- |
| [信任与授权](https://docs.earendil.com/pi/latest/security) | Pi 对项目资源的信任与工具执行分开。AICode 通过启动参数限制工具权限，再由客户端决定是否按次确认 | 只读模式同时限制模型所见工具及实际执行。切换、重连和分支不会授予新权限 |
| [会话分支](https://docs.earendil.com/pi/latest/sessions) | CodexHost 可从同一目录的已提交轮次继续，回滚派生一个去掉末轮的新会话 | 旧会话仍可重开，磁盘修改单独管理。跨目录分支未开放 |
| [MCP](https://docs.earendil.com/pi/latest/mcp) | 支持显式工具、HTTP、stdio、OAuth 与续期。未实现 Pi 的整套资源发现和 [Codemode](https://docs.earendil.com/pi/latest/codemode) | 桌面插件忽略来自客户端的 MCP 声明。联网搜索按配置单独启用 |
| [SDK](https://docs.earendil.com/pi/latest/sdk) 与 [RPC](https://docs.earendil.com/pi/latest/rpc) | Cordis 插件与 Pi 扩展的生命周期不同，AICode JSON-RPC 的完成时机也不同 | Pi 扩展 UI 消息、直接运行 Pi 扩展包和 Pi RPC 客户端仍需适配 |
| 工具结果与委派 | AICode 在 TUI 可回看授权保存的工具输出，SDK 可挂载多代理能力 | CodexHost 当前显示工具状态和审批预览，未开放任意 Shell、跨 Harness 委派和原生子代理视图 |

[桌面能力清单](https://github.com/zhiruiai/aicode/blob/main/extensions/codex-host/CAPABILITIES.md) 单独记录宿主行为和可复现的验证范围。

## 怎么判断改进有效

保留默认系统提示和运行依赖。通过 `--tools` 缩小模型每轮接收的工具说明时，也要核对任务是否仍可完成。例如启用 `--test-first` 必须保留 `type_cases`，恢复带阶段验收的计划必须保留 `plan`。

用原有 `npm run check`、`npm run bench` 和 `npm run release` 检查回归和打包。独立客户端位于源码的 `examples/acp-reader`，离线握手只验证连接。比较编程质量需沿用[模型评测](evaluation.md)的同题、同模型、同预算和相同判分条件。功能覆盖和离线用量估计不足以证明对真实模型的胜率或费用优势。
