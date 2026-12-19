# 鹈鹕骑自行车 · SVG 对照

采用 [Simon Willison 在 2024 年公布的原题](https://simonwillison.net/2024/Oct/25/pelicans-on-a-bicycle/)，把下方一行原样传给每个助手。原文是模型对比，这里固定模型，比较的是四套助手在各自工具环境中的实际交付。

> Generate an SVG of a pelican riding a bicycle

## 运行

1. 安装仓库依赖和 Pi，使用 Node.js 24.12 或更高版本。将环境变量 `COMPARE_PI` 指向 Pi CLI 的 JavaScript 入口。
2. 按 [FreeHand 与 DeepSeek Harness 对照环境](compare/references.md) 准备两个本地镜像，设置 `AICODE_COMPARE_FREEHAND_IMAGE` 和 `AICODE_COMPARE_DSH_IMAGE`。此题无需 TypeScript 题库或 `COMPARE_FEST`。
3. 使用可信的 HTTPS Chat Completions 网关，通过环境注入 `AICODE_BASE_URL`（包含 API 前缀）、`AICODE_MODEL` 和 `AICODE_API_KEY`。运行将发送题目、各自的系统提示、工具说明和本题产生的会话，产生真实模型用量。选择一个尚不存在的输出目录。

```sh
node bench/pelican.ts release/pelican-new
```

第一轮依次运行 AICode、Pi、FreeHand、DeepSeek Harness，第二轮倒序。每次运行从独立空目录开始，允许 300 秒、最多 12 个上游请求（包括失败和重试），每次请求的最大输出为 8192 token。没有额外风格、布局、文件名或修改指令。共 8 次试验，上限 96 个上游请求。如需重跑，请使用新目录。

AICode 走 SDK，关闭学习和命令执行，Pi 走无会话 CLI，二者仅允许在工作目录根部写入普通 SVG 文件。FreeHand 保留 Bash，DeepSeek Harness 保留文件工具，两者在无外网、无宿主挂载的 Linux 容器内运行。助手可以自行调用工具。测试不统一系统指令和工具协议，也没有强制进行视觉自检。

## 交付与计量

- 每个目录里有一份 `result.json`。优先取根目录按名称排序的首个 SVG 文件，若没有文件则从模型最后一次完整回答中提取首个 SVG 片段。保留 `original.svg.txt` 和 SHA-256，不纠错，不从多份文件中择优。
- `completed` 是助手执行状态，`answered` 表示网关观察到以 stop 结束的文本答复，`source` 是文件、回答或缺失。它们都不能代替实际渲染检查。收集器不执行 SVG。请避免在有权限的浏览器上下文直接打开未经审核的内容。
- `input` 和 `output` 累计网关返回的用量，`unmetered` 记录未取得用量的请求。出现缺失时报告下限。耗时包含 SDK 或 CLI 启动、模型、工具和容器启停，不含镜像准备、渲染和盲评。
- 比较静态画面时，在断网浏览器中先检查 XML、SVG 命名空间与图片解码，再用隔离的图片元素在白底按原比例渲染为 960 × 720 的 PNG。空白或无法渲染的作品保留失败记录并计零分。

## 盲评约定

随机编号后只向评审提供图片，按下表独立给分。每项 0 到 5 的整数分，依次表示缺失、勉强可辨、粗略、清楚但有明显问题、良好、出色。

| 维度   | 查看内容                           |
| ------ | ---------------------------------- |
| 鹈鹕   | 长喙、喉囊、颈部、翅膀和物种辨识度 |
| 自行车 | 车轮、前叉、车架和传动连接         |
| 骑姿   | 骑手是否坐稳、触及脚蹬并能操控车把 |
| 画面   | 构图、可读性、裁切和细节完成度     |

每张满分 20，每轮取两位评审总分的平均值，再对同一助手两轮等权平均。保留每轮结果和分歧。脚本只负责实际运行和原件收集，渲染和评分单独进行，避免让助手读取评审标准。
