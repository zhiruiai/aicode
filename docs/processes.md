# 后台进程

在可信项目中，需要一边运行开发服务器或长时间构建，一边继续读写文件时，可以启用 `--exec --processes`。SDK 对应 `createHarness({ model, root, exec: true, processes: true })`。默认关闭，普通 `run` 的参数保持原样。

```powershell
node dist/cli.js --tui --root D:\project --exec --processes --verify "npm test"
```

进程拥有宿主用户权限，即使没有 `--write` 也能改动文件。此模式与 `--allow`、`--sandbox` 互斥。交互界面会显示启动或控制请求。非交互 CLI 依赖启动时的授权。SDK 使用 `approveCommand` 时，后台请求的首项为 `process:start`、`process:send`、`process:end` 或 `process:stop`，后面分别是程序与参数，或编号和可选的输入文本。前台请求仍为原始程序与参数。

## 工具

| 工具调用示例 | 行为 |
| --- | --- |
| `run({"program":"npm","args":["run","dev"],"background":true,"timeoutMs":180000})` | 返回任务内编号。默认超时 60 秒，最长 300 秒，仍受任务总时限约束。 |
| `processLog({"id":1,"offset":0,"waitMs":500})` | 等待退出至多 500 毫秒，返回状态、下次读取的 offset 和可用输出。显式等待后若仍在运行，`remainingMs` 表示距作业超时的剩余毫秒数。默认立即返回，最长等待 30 秒。 |
| `manageProcess({"id":1,"action":"send","input":"yes\n"})` | 向标准输入发送原文，每次最多 4096 个 UTF-16 代码单元。换行需明确写出。 |
| `manageProcess({"id":1,"action":"end"})` | 关闭标准输入，等待程序自行退出时可继续查看日志。 |
| `manageProcess({"id":1,"action":"stop"})` | 终止进程并返回最后一段日志。 |

标准输出和错误输出合并，每个进程只保留末尾 8192 个 UTF-16 代码单元。把上次结果的 `offset` 原样传回即可读取增量，已覆盖的内容会标出截断。默认使用管道。标准输入排队成功后，仍需从输出或退出状态判断程序是否已处理输入。

同一实例最多保存 8 个编号，满额时优先回收已结束的记录。默认只有启动它的任务可以读取和控制该编号。提交答案前清理仍在运行的任务内进程。任务中断或释放实例也会触发清理。命令自行脱离进程组、宿主强制退出等情况可能留下子进程。恢复草稿不会重新启动命令。

## 同一会话跨轮次使用

比如在一轮中启动本地预览，下一轮再查看输出。启动时使用 `--exec --session-processes`，SDK 对应 `exec: true, processes: 'session'`。该选项包含普通后台进程功能，与 `--verify` 互斥。持续运行的命令可能在回答后继续更改文件，不能保证项目验收结果一直有效。

```powershell
node dist/cli.js --tui --root D:\project --exec --session-processes --session main
```

1. 通过 `run({"program":"npm","args":["run","dev"],"background":"session","timeoutMs":300000})` 显式请求跨轮次进程。确认启动时请检查 `process:start:session` 或 `process:pty:session`、超时时间及程序参数。普通 `background:true` 和单独的 `pty:true` 仍只持续一轮。
2. 成功提交回复后，下一轮可用 `processLog({})` 列出本轮可访问的编号和状态。使用实际编号读取日志、发送输入或停止进程。每次控制仍遵循启动时的授权方式。默认 60 秒，最长 300 秒，从启动开始计算，切换会话或继续提问均不重置计时。
3. 进程只留在同一个 AICode 实例。重命名会话后可继续，分支、克隆或复用旧名称都不能接管。结束同一会话中的当前任务时，取消或失败也会停止该会话已接管的进程。切换到另一个会话时，原进程会继续运行至超时、被停止或实例释放。

## 在 CodexHost 管理进程

[CodexHost 插件](https://github.com/zhiruiai/aicode/blob/main/extensions/codex-host/README.md) 默认关闭本机命令执行。在可信项目中，可在启动 Host 的 PowerShell 中设置 `$env:AICODE_SESSION_PROCESSES = '1'` 后重启。该开关会启用 `--exec --session-processes`，覆盖前台命令、单轮后台命令和跨轮次后台命令。**所有获准的命令都有当前用户的系统权限。** 运行命令和通过 `manageProcess` 发送输入、关闭输入或停止进程都需逐次批准。审批框最多显示 500 个字符，超出显示范围的请求会被拒绝。不要在参数或输入中提供凭据。

- 可以要求模型“在当前会话后台启动预览服务，让它在回答后继续运行”。批准时确认参数含 `"background":"session"`，检查实际程序、参数和超时。只有这种作业会在回答结束后继续显示为后台命令。单轮 `background:true` 作业随本轮结束而清理。
- 在支持直接控制后台命令的 Host 中，“停止所有后台终端”会停止当前会话的跨轮次作业。也可以让模型通过 `processLog` 列出作业，再用 `manageProcess` 按编号停止。切换到只读模式前请先停止跨轮次作业。只读模式下不能运行命令、读取进程日志或控制进程。
- 进度通知只携带作业编号、状态和可用的退出码。读取日志无需单独审批，日志内容可能进入模型请求。插件使用管道，不启用伪终端。关闭实例后作业会清理，重连和派生会话不会重启或接管原进程。

## 交互式伪终端

有些调试器、REPL 和命令行向导需要终端设备。提前在工作区外的可信目录安装适用于本机的 [node-pty](https://github.com/microsoft/node-pty)，核对其原生二进制和依赖后，把包目录的绝对路径传给 `--pty`。该参数包含 `--processes`，仍需明确开启 `--exec`。SDK 对应 `createHarness({ model, root, exec: true, pty: driverDirectory })`。

```powershell
$driver = Join-Path $HOME 'trusted-tools\node_modules\node-pty'
node dist/cli.js --tui --root D:\project --exec --pty "$driver"
```

驱动在宿主进程中加载，拥有当前用户的权限。标准包和离线包均不含驱动。AICode 检查包名及 `lib/index.js` 入口，不验证包的发布者或依赖签名。未启用时不会加载驱动，也不会向模型提供 `pty` 参数。客户端终端模式 `--acp-terminal` 与本机后台作业互斥。

1. 用 `run({"program":"node","args":["-i"],"pty":true})` 启动后台终端。审批预览的首项为 `process:pty`，后面是程序和参数。
2. 用返回的编号读取 `processLog`。通过 `manageProcess({"id":1,"action":"send","input":"1 + 2\r"})` 发送按键，回车用 `\r`。输入可能被终端回显到输出，避免发送密钥或密码。
3. 发送应用自己的退出命令，如 `.exit\r`，或使用 `stop`。PTY 无独立的标准输入关闭操作，`end` 仅供管道使用。

终端尺寸固定为 100 列、30 行。日志按原始输出计数，返回文本会去除可识别的 VT 控制序列，请沿用返回的 `offset`。该接口适合交互式文本程序，无法还原全屏界面的二维布局。

## 与项目验收配合

启用 `--verify` 后，前台宿主命令即使返回非零退出码，也会触发批次验收。若最后执行的前台命令与固定验收命令的程序和参数完全一致，且工作区未被其他工具继续改动，就复用其通过或失败结果。只读容器中的命令不会单独触发宿主工作区复验。

后台进程运行期间推迟本任务的批次验收，进程退出后在下一批工具结束或提交答案前检查。读取日志本身不要求重新验收。验收跟踪的是当前实例内的工具活动，外部编辑器或独立进程直接改写文件仍可能绕过跟踪。
