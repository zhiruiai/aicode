# 用 Codemode 汇总只读工具结果

需要跨多个文件做同一项统计时，可以让模型在一次 `codemode` 调用中运行 JavaScript，再把筛选后的文字交给模型。该功能默认关闭。脚本采用 [Pi Codemode](https://docs.earendil.com/pi/latest/codemode) 的异步函数写法，AICode 的工具参数使用 JSON 对象 `{"code":"return await tools.list({limit:5})"}`。

## 启用

在工作区以外的可信目录安装 [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten)，把包目录的绝对路径传给 `--codemode`。例如使用 PowerShell 从项目目录运行以下命令。

```powershell
$install = Join-Path $HOME '.aicode-quickjs'
npm install --prefix $install --no-save --ignore-scripts quickjs-emscripten@0.32.0
$engine = Join-Path $install 'node_modules/quickjs-emscripten'
aicode --codemode $engine --tools codemode,list,read,search
```

SDK 可在 `plugins` 里注册 `codemode(engine, root)`，其中 `root` 与工作区一致。运行时包及其依赖以宿主权限载入，请保护安装目录。启用 Codemode 无需 `--exec`。

## 示例

以下脚本按文件统计两条查询各自返回的匹配行数。搜索本身有输出上限，遇到截断时请缩小范围。

```js
const queries = ['TODO', 'FIXME']
const reports = await Promise.all(queries.map(query => tools.search({ query, limit: 100 })))
for (const [index, report] of reports.entries()) {
  const counts = new Map()
  for (const line of report.split('\n')) {
    const file = line.match(/^(.+?):\d+:/)?.[1]
    if (file) counts.set(file, (counts.get(file) ?? 0) + 1)
  }
  text({ query: queries[index], files: Object.fromEntries(counts) })
}
```

- `ALL_TOOLS` 列出脚本可用的工具名和说明。用 `await api('read', 'search')` 或 `await describeTool('read')` 查看参数结构。`await searchTools('file')` 按名称和说明做子串匹配。
- `await tools.read({path: 'README.md'})` 等调用返回文本。工具报错时 Promise 会被拒绝。使用 `Promise.all` 组合请求时，宿主按单批并发上限执行并复用相同读取。请等待所需的结果，脚本结束后未提交的请求会被丢弃。
- 用 `text(value)`、`console.log(...values)` 或 `return value` 输出结果。`exit()` 可提前结束。每次调用都使用新的 QuickJS 环境，变量不会跨调用保存。

## 权限和限制

脚本没有 Node API、网络、定时器或直接文件访问能力。每个子调用都经过工具筛选、权限检查和调用钩子。只能调用已启用且无需审批的只读工具。递归、写入、执行、需要审批的 MCP 资源，以及依赖当前轮次或另起模型任务的 `checkpoint`、`plan`、`processLog`、`recall`、`type_cases`、`delegate` 需要在脚本外操作。自定义工具由宿主执行，请核实其只读声明。

每次调用的 QuickJS 堆上限为 16 MiB，脚本限时 10 秒，最多调用 16 次工具。脚本和每次子调用的参数各限 16 KiB，工具目录和消息往返总量分别限 256 KiB，最终文本最多 20,000 字节。取消或超时会终止脚本线程，并向正在运行的工具发出取消信号。自定义工具应响应 `AbortSignal`，工具结束后当前批次才能释放。当前版本仅支持文字结果，未接入 Pi 的图片、分类模型或跨调用存储。
