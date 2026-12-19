# 本机工作台与独立窗口

按[模型接入](models.md)配置环境后，在 AICode 项目根目录选择一种启动方式。示例使用构建产物，安装包的用户可以将 `node dist/cli.js` 换成 `aicode`。

```powershell
# 只读。复制终端输出的完整链接，在本机浏览器打开
node dist/cli.js --web --root D:\project --session main

# 可写。用临时浏览器配置打开独立窗口
node dist/cli.js --desktop --root D:\project --session main --check-code --write --snapshots
```

`--desktop` 在系统的常见安装位置寻找 Edge、Chrome 或 Chromium。退出窗口后清理本次专用配置。没有可用的图形桌面、浏览器安装在非标准目录或启动失败时，可用 `--web`。两个入口使用同一个界面和 Agent，一个进程同时处理一项任务。

## 完成一次修改

1. 核对窗口顶部的项目、会话和输入框下方的模型与权限。可用快捷任务填入提示，也可以自行输入。Enter 发送，Shift + Enter 换行。提示上限 32768 个 UTF-16 单元，请求体上限 256 KiB。
2. 审批对话框展示内置写入的差异或命令参数。确认只对当前请求生效。取消或 Esc 拒绝本次操作。固定 `--verify` 是启动时授予的自动检查，将在写入后执行。授权的第三方插件和外部进程拥有独立的风险边界。
3. 右上角展开详情，查看可用工具、调用进度、检查结果、用时、token 统计和最近 50 项文件记录。普通模型示例检查及复查仅作为反馈。使用 `--test-first` 启动时，详情中还会显示具名类型用例的通过数、失败名称和修订原因。此时这些用例、指定的公开类型契约和项目验证都必须通过。启用 `--snapshots` 后可以撤销最近一次可恢复的变更。撤销范围是整个工作区，可能涉及其他会话。确认文件名后再执行。更多细节见[快照与恢复](workflows.md)。
4. 左侧选择会话，Alt + N 新建会话。完成至少一轮后可从顶部分支。分支复制问答，所有会话共享原工作区。当前浏览器页暂存各会话的草稿，刷新会丢失未提交内容。打开多个窗口时切换会话会影响整个服务，陈旧提交会被拒绝。
5. 点击停止或关闭正在运行的页面会请求取消。任务失败、停止或连接中断时，仍打开的页面会将原输入放回对应会话的草稿，不会自动重试。已执行的写入和命令不会撤销，重新发送前请先核对工作区和会话记录。`--web` 进程会继续运行，使用终端 Ctrl+C 退出。

项目验证返回失败和验证未能完成会分别显示，详情中可查看已有的错误输出。程序会尝试遮盖密钥和常见凭据，分享前仍需检查。服务断开时可以复制输入框里的草稿，重新加载页面前请自行保存。

未指定 `--session` 时，会话保存在内存中，进程退出后消失。指定时在本机 SQLite 持久化，页面显示最近 32 轮。快照和验证经验独立保存。主题切换只作用于当前页面。界面按纯文本与围栏代码块显示回复，不执行回复内的 HTML。

## 访问范围

- 仅监听随机端口的 `127.0.0.1`，页面资源随包分发。每次启动产生独立的访问令牌，保留链接中的 `#` 及后续字符。服务检查 Host、Origin、请求类型和访问令牌。浏览器使用同源请求，没有跨域 API。
- 完整链接允许访问当前工作区、发出任务和授予本进程允许的操作。请勿转发、提交、截屏或写入共享日志。浏览器历史、终端记录和桌面窗口的启动参数中可能有链接。同机可查看进程命令行的程序可能读到它。关闭服务后旧链接失效。
- 面向单人本机使用。请勿配置端口转发、公网代理或在不可信多人主机上运行。浏览器到 Agent 的通信在本机，模型请求仍会按配置发往模型服务，可能包含项目片段。请提前审查模型服务、扩展、工作区和执行权限。

## 本地验收

在源码仓库中构建后，运行 `node scripts/verify-desktop.mjs` 可使用已安装的浏览器做无头检查。脚本使用临时空工作区和专用浏览器配置，检查页面、脚本、样式、认证请求以及退出清理，不发送模型请求。浏览器必须支持 Chromium 的无头模式。Web 服务测试可单独运行 `node --test test/web.test.ts`。

## 嵌入 SDK

每个 Web 实例应独占一个上下文。以下示例以只读方式挂载，宿主负责停止服务。需要文件审批时显式传入 `write: true` 和 `approveFile: ui.approveFile`。允许执行命令时另传 `approveCommand: ui.approveCommand`。自定义写入或执行类工具还需在 SDK 中配置 `approveTool`。

```ts
import { createHarness, interactive, modelFromEnv, modelInfo } from 'aicode-harness'
import { web } from 'aicode-harness/web'

const root = process.cwd()
const ui = web({ root, model: modelInfo().model, access: '只读', persistent: false })
const app = await createHarness({
  root,
  model: modelFromEnv(),
  temporarySessions: true,
  plugins: [interactive('main'), ui.plugin],
})
try {
  process.stderr.write((await ui.listen()) + '\n')
  await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()))
} finally {
  await app.fiber.dispose()
}
```
