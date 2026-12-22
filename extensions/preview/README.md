# 静态页面验证

可选工具。需要 Node.js 24.12+ 和本机 Chrome 或 Edge。在 AICode 源码目录运行 `npm run build` 和 `npm ci --prefix extensions/preview --ignore-scripts`。不会安装浏览器。

切换到**独立、已信任且不含敏感信息的静态网站目录**，按本机位置调整验证脚本绝对路径。

```sh
node D:/aicode-client/extensions/preview/src/verify.ts index.html
aicode --write --verify "node D:/aicode-client/extensions/preview/src/verify.ts index.html msedge" "修复页面横向溢出"
```

默认使用 Chrome。两个独立页面分别以 320 和 1280 像素宽度加载。页面加载后等字体就绪并检查首帧。退出码 0 表示检查通过，1 表示页面异常、脚本或样式缺失、加载失败或横向溢出，2 表示入口、环境或浏览器启动错误。

验证会执行页面 JavaScript。浏览器开启 Chromium 沙箱，拦截网络请求并从当前目录提供静态文件，禁止外站、WebSocket 和 Service Worker。每个窗口最多 128 次请求、共 16 MiB，单文件最多 4 MiB。适用于无需后端的自包含页面，不覆盖点击交互、延迟加载或视觉质量，也不能用于隔离运行不可信代码。
