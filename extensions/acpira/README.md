# 在官方 Acpira 中使用 AICode

桌面、升级和会话界面使用 [Acpira 官方发行版](https://github.com/hotic/acpira/releases/tag/v2.2.9)。AICode 是它启动的独立 ACP 助手。运行时使用本仓库的 `dist/cli.js`，无需重新编译 Acpira。

## Windows 启动

1. 使用 Node 24.12+ 在仓库根目录执行 `npm ci --ignore-scripts` 和 `npm run build`。
2. 将校验过的官方 Windows x64 便携版 `Acpira.exe` 放到 `release/acpira-win/`。
3. 双击 [AICode-Acpira.cmd](./AICode-Acpira.cmd)，或运行 `node extensions/acpira/launch.mjs`。在 Node 命令后加本地会话 UUID 可以直接打开指定会话。

启动器使用 `%LOCALAPPDATA%\AICode\Acpira` 下的独立数据目录。`engine\agents.json` 保存命令、模型和地址，`engine\settings.json` 保存偏好。启动器只创建缺少的配置文件。旧版窗口会保留已经启动的 Agent，换配置后在新会话中核对模型名。

- 首次创建 `agents.json` 时默认使用本地 Ollama 的 `qwen3:4b-instruct`。已有配置会保留。使用 `sodu-prd-large` 等自定义 HTTPS 网关时需在助手环境中指定模型、网关地址和 `AICODE_CREDENTIALS=windows-gateway`，并提前在 Windows 当前用户下保存相应的 DPAPI 凭据。不要把密钥写入配置或仓库。
- `proxy=off` 关闭 Acpira 对本机 7890 端口的自动探测，保留已有环境设置。需要代理时请在 Acpira 中显式配置。
- 新配置默认开启[并行子任务](../../docs/team.md)。已有配置在 `agents.json` 的 `aicode.args` 中加入 `--team`，将 `aicode.subagents` 设为 `true`，重启后新建会话。主模型按需委派，每批最多三个任务，调用和 Token 计入本轮预算。
- 在子任务详情中可取消单个运行中的任务。开启 `--acp-history` 后，发送 `/worker` 列出可追问的编号，或用 `/worker 1 还有哪些边界情况？` 直接续聊。也可在同一项目中导入对应的 AICode 原生会话独立交谈。私有副本在每轮结束后清理。
- 默认逐次确认文件写入，不自动授予工作区权限。支持任务、快照和代码检查。客户端 MCP 转发、任意命令执行和 RSI 默认关闭。
- 如需[跨会话记忆和自动经验](../../docs/memory.md#自动经验)，在 `aicode.args` 中将 `"--no-rsi"` 替换成 `"--engram", "C:\\Tools\\Engram\\engram.exe", "--rsi-memory"`，使用本机可信的绝对路径。新建会话后，分别用 `/memory list` 和 `/memory rsi` 核对手动主题与自动经验。
- [ACP 历史](../../docs/acp.md) 和 Acpira 会话数据分别保存，均可能包含明文对话。更换项目路径或用户目录会影响会话恢复。
