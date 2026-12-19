# FreeHand 与 DeepSeek Harness 对照环境

用 Linux amd64 容器运行原版 [FreeHand](https://github.com/microsoft/FreeHand) 的 [freehand-ai 0.1.5](https://pypi.org/project/freehand-ai/0.1.5/) 和 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 [@deepseek-ai/dsh 0.3.0-rc.2](https://www.npmjs.com/package/@deepseek-ai/dsh/v/0.3.0-rc.2)。需要本地 Docker 引擎、Bash、Node、npm 和 Python 3.12。准备阶段会从官方仓库下载公开包。镜像只在本地使用。

## 准备

以下命令在同一个 Bash 会话执行。先在仓库根目录创建独立的临时目录，下载平台对应的二进制包。安装 npm 包时跳过安装脚本。

```bash
set -eu
repo=$PWD
scratch=$(mktemp -d)
cd "$scratch"
mkdir home build build/dsh
touch user.npmrc global.npmrc
registry() {
  env -i PATH="$PATH" HOME="$scratch/home" npm --registry=https://registry.npmjs.org/ \
    --userconfig="$scratch/user.npmrc" --globalconfig="$scratch/global.npmrc" \
    --cache="$scratch/cache" --ignore-scripts --no-audit --no-fund "$@"
}
env -i PATH="$PATH" HOME="$scratch/home" PIP_CONFIG_FILE=/dev/null \
  python3.12 -I -m pip --isolated --disable-pip-version-check --no-cache-dir download \
  --only-binary=:all: --platform manylinux2014_x86_64 --platform manylinux_2_17_x86_64 \
  --platform manylinux_2_28_x86_64 --python-version 3.12 --implementation cp --abi cp312 \
  --dest build/wheels --index-url https://pypi.org/simple freehand-ai==0.1.5
printf '%s\n' '{"name":"isolated-dsh","private":true}' > build/dsh/package.json
registry install --prefix build/dsh --save-exact --os=linux --cpu=x64 --libc=glibc @deepseek-ai/dsh@0.3.0-rc.2
registry pack node-linux-x64@24.22.3
node -e "const b=require('fs').readFileSync('node-linux-x64-24.22.3.tgz'); require('assert').strictEqual(require('crypto').createHash('sha512').update(b).digest('base64'),'KHsob+Fv9YerATvYujMbiyJqnRCvLtrcr/eTNqRqiOSGp97EOiRP1yP47+knGgQ/xnc3XY8xzkW587dlZzNqRA==')"
tar -xzf node-linux-x64-24.22.3.tgz -C build --strip-components=2 package/bin/node
registry pack type-fest@0.21.3
tar -xzf type-fest-0.21.3.tgz
export COMPARE_FEST="$scratch/package"
```

若需日后精确重建，请保留 `build/wheels`、`build/dsh/package.json` 和 `build/dsh/package-lock.json`。使用已有锁文件时将 `registry install …` 换为 `registry ci --prefix build/dsh --os=linux --cpu=x64 --libc=glibc`。重新解析依赖可能得到不同的间接版本。

```bash
cat > build/Dockerfile <<'EOF'
FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS base
ENV HOME=/tmp/home DSH_HOME=/tmp/home/.dsh

FROM base AS freehand
COPY wheels /wheels
RUN python -I -m pip --isolated --disable-pip-version-check install --no-compile \
    --no-cache-dir --no-index --find-links=/wheels --target=/opt/fh freehand-ai==0.1.5
ENV PYTHONPATH=/opt/fh PYTHONDONTWRITEBYTECODE=1
USER 65534:65534

FROM base AS dsh
COPY node /usr/local/bin/node
COPY dsh/node_modules /opt/node_modules
USER 65534:65534
EOF
tag=$(node -p "require('crypto').randomUUID()")
export AICODE_COMPARE_FREEHAND_IMAGE="aicode-compare:freehand-0.1.5-$tag"
export AICODE_COMPARE_DSH_IMAGE="aicode-compare:dsh-0.3.0-rc.2-$tag"
docker build --network=none --target freehand -t "$AICODE_COMPARE_FREEHAND_IMAGE" build
docker build --network=none --target dsh -t "$AICODE_COMPARE_DSH_IMAGE" build
cd "$repo"
node bench/compare.ts --list
```

## 运行和数据边界

`--list` 只列题目。真实对照从宿主进程读取已配置的 `AICODE_BASE_URL`（HTTPS，含 API 路径）、`AICODE_MODEL` 和 `AICODE_API_KEY`。确认可以把公开任务、工具定义和对话发给所选模型后，运行下列命令。每行输出一份 JSON 结果，未全过时进程退出码为 1。

```bash
node bench/compare.ts --agent freehand,dsh --task fest-optional --repeat 1
```

每次试验使用新容器、只读根文件系统、256 MiB 临时内存盘、2 核和 1 GiB 内存。没有宿主目录挂载，禁用外部网络并移除全部 Linux capabilities。宿主只发送任务说明和指定的公开 TypeScript 文件，结束后只接收原文件清单。额外文件、缺失文件、链接或超过 1 MiB 的文件会导致整批拒收。容器内的独立用户在回环地址接收 Chat Completions 请求，宿主进程通过标准输入输出转交给同一个计量代理。两个 CLI 只看到占位密钥。

- FreeHand 通过 `--provider openai-chat` 调用，保留原生 Bash 工具。模型可以在容器里执行命令。
- DSH 使用 `headless --permission-mode workspace-write --approval-policy never` 和临时 Cordis 配置，选择随包提供的 `llm-pi-ai` 的 `openai-completions` 路由。模型可见 `apply_patch`、`edit`、`read`、`read_image`、`write`。设置 `NARB_DISABLE_NATIVE_CACHE=1` 直接加载镜像中的原生模块。

两组工具不同，耗时包含容器启动与回收。结束后可执行 `docker image rm "$AICODE_COMPARE_FREEHAND_IMAGE" "$AICODE_COMPARE_DSH_IMAGE"` 清理本次标签，再按需移除上述临时目录。
