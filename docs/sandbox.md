# 验收 Docker 沙箱

在源码目录安装项目依赖，使用 Node.js 24.12 以上版本和本机 Linux 容器引擎。探针读取 cgroup v2 文件，需要内核支持 CPU、内存、交换空间和进程数限制。全程无需模型密钥。

## 用实际文件挂载验收

先准备一个可信的本地 Linux 镜像，确保镜像的 `PATH` 中有 Node.js 24。已有镜像可跳过拉取步骤。需要可重复的环境时，用已核对的镜像摘要代替浮动标签。

```sh
docker pull node:24-alpine
node scripts/verify-sandbox.mjs node:24-alpine
```

这会让真实的 `run` 工具启动一个容器。只绑定临时目录，其中只有探针脚本。成功后输出形如 `bind sandbox-ok linux x64 v24.18.0` 的记录。镜像不存在、引擎不可用、挂载失败或任一断言失败都会返回非零退出码。验收脚本不会拉取镜像，也不会改本机 Docker 设置。

## 没有主机目录共享权限时

Docker Desktop 可能要求授权访问临时目录。如果不希望共享目录，直接选择临时卷模式。

```sh
node scripts/verify-sandbox.mjs --volume node:24-alpine
```

脚本将同一个探针复制到临时 Docker 卷，沿用沙箱生成的启动参数，把工作区挂载换成只读卷。退出时清理临时容器和卷。成功标识为 `volume sandbox-ok`。这种方式可以检验容器中的隔离效果，**无法验证宿主目录共享、实际绑定挂载和命令工具的超时清理**。运行产品的 `--sandbox` 仍然要求宿主目录可以绑定，不会自动切换成临时卷或宿主机执行。

## 验收范围

| 检查项     | 容器内实测条件                                                                         |
| ---------- | -------------------------------------------------------------------------------------- |
| 权限       | UID 非零，有效 capabilities 全部清空，已设置 `NoNewPrivs`                              |
| 文件系统   | `/` 与 `/workspace` 挂载为只读，写入均返回 `EROFS`                                     |
| 临时文件   | `/tmp` 为不超过 128 MiB 的可写 tmpfs，启用 `noexec,nosuid,nodev`，能写入并读回测试数据 |
| 网络和参数 | 仅有回环接口。传给探针的 `--network=host` 保持普通参数，不向外部服务发起请求           |
| 资源       | cgroup 限制为 1 核、512 MiB 内存、零交换空间、128 个进程                               |
| 环境       | `HOME=/tmp`，宿主测试变量未传入                                                        |

## 使用边界

产品的 `--sandbox` 只约束模型的 `run` 和预设的 `--verify`。镜像、Docker 引擎、宿主插件和外部服务需要单独信任。使用本机默认引擎，命令工具不沿用用户的远程 Docker 上下文或代理配置。

**实际工作区会整体只读挂载。** 容器仍可读取可访问的隐藏文件、配置、密钥及目录中的套接字。文件工具的路径过滤不会筛选绑定挂载的内容。请使用去除凭据、套接字和无关文件的工作副本。需要生成构建产物的任务可将输出重定向到 `/tmp`，依赖应预先准备。不要假定取消会清除已经产生的全部外部副作用。

Docker 官方说明提供了[只读绑定和嵌套挂载行为](https://docs.docker.com/engine/storage/bind-mounts/)、[无网络模式下的回环接口](https://docs.docker.com/engine/network/drivers/none/)和[内存、交换空间与 CPU 配额](https://docs.docker.com/engine/containers/resource_constraints/)的详细语义。
