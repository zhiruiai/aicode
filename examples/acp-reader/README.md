# AICode 代码阅读工作台

在 AICode 项目根目录用 Node.js 24.12 或更高版本运行。需要已构建的 `dist/cli.js`，此客户端无需另外安装依赖。

```powershell
# 本地离线查看 ACP 初始化与会话创建
node examples/acp-reader/server.mjs

# 使用独立的浏览器窗口查看，关闭窗口即退出
node examples/acp-reader/server.mjs --desktop

# 已在终端配置模型时，显式选择一个适合发送给模型的项目
node examples/acp-reader/server.mjs D:\project --model
```

把终端给出的完整本机链接粘贴到浏览器。访问令牌只在本次运行有效，页面打开后从地址栏清除令牌，刷新时需再次使用完整链接。请勿分享该链接。Ctrl+C 关闭服务。

启动时通过标准输入输出完成 `initialize` 和 `session/new`，成功后绑定 `127.0.0.1` 的随机端口。离线模式为子进程指定无凭据的回环地址，禁用提问。显式传入 `--model` 时，AICode 子进程继承当前终端的模型配置。发送问题时，问题和模型读取的文件可能传至模型服务并产生费用。

客户端只允许读取项目，禁止写入和执行命令，拒绝所有 ACP 权限申请。浏览器不能修改启动命令和工作目录。每次启动只有一个临时会话，多窗口共享上下文，同一时间只接收一个任务。问题经由 `session/prompt` 发送，回答与工具状态以 `session/update` 流式展示。断开回复时请求取消当前轮次。

点击“停止”会中断浏览器接收并向代理请求取消。正在执行的操作可能需要时间才能结束。

## 来源

页面改编自 [JKevinXu/acp-codex-ui](https://github.com/JKevinXu/acp-codex-ui/blob/11f809514f1acbc10331bf070a335ba0d0437d19/src/acp_codex_ui/server.py)，保留 [MIT 许可](LICENSE)。已移除原版浏览器可配置命令、自动批准和模拟应答，使用本机 Node 适配 AICode。
