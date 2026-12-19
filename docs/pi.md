# AICode 与 Pi 的工作流对照

以 AICode 0.2.0-rc.28 和核对时的 Pi 主分支文档为准。表中按操作结果区分覆盖范围。相同的命令名不能保证参数、存储格式和权限语义相同。

| 操作 | AICode 现在可以做什么 | 仍有差异 |
| --- | --- | --- |
| [从脚本调用](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md) | `-p` 取得最终回答，管道附上上下文，`--json` 输出结构化事件。按名字或通配符筛选、排除或关闭工具 | 白名单也约束 MCP。未实现 Pi 的增减式工具列表及单独关闭内置工具的开关。JSON 事件格式各自独立 |
| [选择模型](models.md) | 命令行覆盖供应商、模型和推理强度。查看本地候选，TUI 或 RPC 中切换模型 | 模型名原样传给指定服务。候选、模糊匹配、OAuth 和供应商覆盖与 Pi 有差异 |
| [继续会话](terminal.md) | `-c` 继续当前工作区最近写入的问答，`-r` 选会话。可导入 Pi 会话、从问题、回复或工具批次创建分支 | 默认临时存储。工具明细需开启 `--recall`，无法事后恢复此前未保存的输出 |
| [树导航](https://docs.pi.dev/latest/keybindings#tree-navigation) | 折叠分支、搜索、筛选问题或问答、标记关键轮次、显示标签时间、复制选中内容、从历史位置继续 | 先选分支再选消息。标签按轮次保存，同轮问题、回答和工具共享。未实现按分支段跳转 |
| [技能与扩展](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) | 显式路径递归发现，按需读取，支持仅手动调用。插件有目录、锁定校验和热重载 | 只识别简单单行元数据。没有自动扫描所有用户目录。Pi 扩展包与 Cordis 插件需要适配 |
| [外部控制](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md) | [JSON-RPC](rpc.md) 支持运行、进度、状态、纠偏、排队、取消、会话树、分页、压缩及用量。编辑器可用 [ACP](acp.md) | JSON-RPC 2.0 与 Pi RPC 的消息格式不同。未提供 Pi 扩展交互控件事件的直接转发 |
| [交互命令](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/slash-commands.md) | TUI 提供会话、模型、设置、资源重载和导出等入口。终端中用 `/help` 查看实际绑定 | 命令入口对照见源码中的 `bench/pi-tui.md`。导入、分享、登录和资源信任范围以 [终端手册](terminal.md) 为准 |

## 怎么判断改进有效

保留默认系统提示和运行依赖。通过 `--tools` 缩小模型每轮接收的工具说明时，也要核对任务是否仍可完成。例如启用 `--test-first` 必须保留 `type_cases`，恢复带阶段验收的计划必须保留 `plan`。

用原有 `npm run check`、`npm run bench` 和 `npm run release` 检查回归和打包。独立客户端位于源码的 `examples/acp-reader`，离线握手只验证连接。比较编程质量需沿用[模型评测](evaluation.md)的同题、同模型、同预算和相同判分条件。功能覆盖和离线用量估计不足以证明对真实模型的胜率或费用优势。
