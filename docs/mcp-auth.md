# MCP 登录、资源、工具变更与断线续传

用 `aicode --tui --exec --mcp mcp.json` 启动，输入 `/mcp` 选择已配置的服务，再选“登录并启用”。`--exec` 也允许宿主程序执行，请只在可信项目中使用。配置了 `auth` 的服务启动时保持停用。

## 配置公共客户端

下例使用保留域名。请填入从可信来源核实的服务地址、授权端点、令牌端点和客户端编号。不要在配置文件中填写密钥或令牌。

```json
{
  "name": "docs",
  "url": "https://tools.example.org/mcp",
  "tools": ["lookup"],
  "auth": {
    "authorizationEndpoint": "https://id.example.org/authorize",
    "tokenEndpoint": "https://id.example.org/token",
    "clientId": "registered-public-client",
    "scope": "tools.read"
  }
}
```

按提示在浏览器中完成授权。AICode 使用 [MCP 授权规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)中的授权码流程、PKCE S256 和资源绑定。本机通过 `http://127.0.0.1:<随机端口>/callback` 接收授权码并检查状态值。授权窗口最多等待 3 分钟，Esc 可取消。

若服务允许[公开动态注册](https://www.rfc-editor.org/rfc/rfc7591#section-3.1)，将 `clientId` 一项替换成 `"registrationEndpoint": "https://id.example.org/register"`，二者只能选一个。每次新的浏览器登录会先注册当前回调地址，客户端认证方式为 `none`。需要注册令牌或客户端密钥的服务应改用预先登记的公共客户端。以上 OAuth 端点必须位于同一个 HTTPS 来源。客户端只访问显式配置的端点，拒绝重定向。

## 续期和保存

- 授权服务器返回刷新令牌和有效期时，下次请求若已进入最后 10% 的有效期（最多提前 30 秒），AICode 会先[换取新的访问令牌](https://www.rfc-editor.org/rfc/rfc6749#section-6)。服务返回新的刷新令牌时，旧值随即被替换。在同一连接上，并发请求共用一次续期。
- HTTP 401 会使当前访问令牌失效。下一次请求可尝试续期。发生错误的工具调用不会自动重放。若服务没有签发刷新令牌或续期失败，请在 `/mcp` 中退出后重新登录。
- 默认只在内存中保留授权。需要跨进程使用时，可在 `auth` 对象内加入 `"storage": "system"`。登录时确认后，系统凭据库按当前用户保存客户端编号和刷新令牌。访问令牌和单次授权码不会持久化。没有刷新令牌时，下次仍需浏览器登录。
- Windows 使用 DPAPI，也兼容原有的 `"storage": "windows"`。macOS 使用[钥匙串命令](https://github.com/apple-oss-distributions/Security/blob/main/SecurityTool/macOS/security.1)，通过标准输入写入，命令行文本合计须小于 4096 字节。Linux 使用 Secret Service，需要能访问已解锁凭据库的桌面会话和 [`/usr/bin/secret-tool`](https://manpages.debian.org/trixie/libsecret-tools/secret-tool.1.en.html)。系统凭据库不可用时会报错，不写明文。无桌面环境可去掉 `storage` 重新使用内存登录。
- 保存记录与工作区路径、服务名、资源 URL 及 OAuth 配置绑定。重新启动后仍须在 `/mcp` 确认启用，客户端会先用保存的授权续期。请避免多个进程同时使用一份会轮换的刷新令牌。
- 在 `/mcp` 选择“退出登录并停用”可删除本地记录。服务未启用时可选“清除已保存的授权”。更换工作区或配置前请先清除旧记录。若需在服务端撤销授权，请使用授权服务的账户管理界面。

SDK 可通过 `mcp/list` 取得 `McpControl`，调用 `change('enable', signal, open)` 启用 OAuth。`open` 接收一次性浏览器登录链接，恢复已保存授权时可能不会调用。请勿将链接发送给模型或写入日志。直接传入专用 Bearer 字符串仍使用临时令牌，不启用自动续期。

## 发现和读取资源

默认只连接工具白名单。要访问 [MCP 资源](https://modelcontextprotocol.io/specification/2025-11-25/server/resources)，在对应服务的配置中加入 `resources`。例如下方服务只允许读取两个指定的 URI，可省略 `tools`。

```json
{
  "name": "docs",
  "url": "https://tools.example.org/mcp",
  "resources": ["docs://guide/start", "docs://guide/install"]
}
```

数组按完整 URI 精确匹配，最多 128 项。目录和返回的内容都按清单过滤。若信任该服务并需要查找模板，改用 `"resources": true`，允许请求该服务上的任意资源 URI。URI 原样交给指定服务解析，AICode 不会自行打开本地文件或网址。请留意授权范围，资源内容可能包含敏感信息或不可信的指令。

用 `aicode --tui --exec --mcp mcp.json` 启动。服务须声明资源能力。连接时不预取目录，使用以下工具时逐次确认。SDK 须提供 `approveTool`，缺少确认回调时模型看不到这些工具。

- `list_mcp_resources` 不传参数时汇总各已启用服务的资源。传 `{"server":"docs"}` 只列一页，有 `nextCursor` 时用原服务名和 `cursor` 继续。一次汇总最多请求 32 页，达到页数或输出限制时可把 `resume` 对象作为下次参数，从指定服务继续。其他服务可单独查询。
- `list_mcp_resource_templates` 使用相同的分页方式，列出开放全部资源的服务提供的 URI 模板。
- `read_mcp_resource` 接收 `{"server":"docs","uri":"docs://guide/start"}`。每次最多显示 20,000 个 UTF-16 代码单元。末尾有 `Next offset` 时可追加 `offset` 再次请求同一资源。服务可能在两次请求之间更新内容。单次响应仍受 1 MiB 传输上限约束。二进制内容仅显示占位提示，忽略 MCP 应用界面和资源图标。

在 `/mcp` 的“配置工具可见性”中切换 `@resources` 可单独隐藏某个服务的资源，重连后仍生效。三个工具由各服务共享，如需同时排除 MCP 工具和资源可用 `--exclude-tools "mcp*,*_mcp_*"`。

## 工具目录和服务器请求

- 服务声明 [`tools.listChanged`](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) 后，AICode 在 stdio 或活动的 HTTP 事件流中收到工具目录变更通知，会合并短时间内的通知再刷新。配置的白名单和手动隐藏选项始终生效。刷新失败时请用 `/mcp` 重连。当前任务启动时取得的工具定义可能暂时过期。
- 使用 `initialize` 握手的旧版 MCP 服务可发送 `ping`。需要旧版 [`roots/list`](https://modelcontextprotocol.io/specification/2025-11-25/client/roots) 时，在可信服务的配置顶层显式加入 `"shareRoot": true`。该服务可获知当前工作区的绝对路径（单个 `file://` 地址），不会因此获得新的文件读写工具。此选项默认关闭。使用 `server/discover` 的新版连接不公布[已弃用的 roots 能力](https://modelcontextprotocol.io/specification/2026-07-28/client/roots)。
- 服务端不能请求模型采样、用户输入或执行本地命令。HTTP 客户端只处理关联请求的事件流，不单独建立空闲订阅。

## 断线续传

使用 [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 时，若活动 SSE 响应在返回结果前中断，且服务提供了可用的事件编号，客户端会等待服务指定的 `retry` 时间，再向原地址发送带 `Last-Event-ID` 的 GET 请求。默认等待 500 毫秒。每次调用最多续传 3 次，沿用同一请求的截止时间和 1 MiB 响应总上限。原始工具调用的 POST 不会重新发送。无有效事件编号、会话过期或超时后，请先检查之前的调用是否已生效，再决定是否手动重试。
