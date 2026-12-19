# 用 npm 或 Git 分发可信插件

只有明确执行 `--package install` 或 `--package update` 才会下载包。查询目录和安装包都不运行插件。通过 `--install` 或 `/install` 装载后，插件在当前进程中拥有宿主权限。请先审查来源和代码，独立核对发布者提供的版本与入口摘要。

## 准备可信目录

假设已构建的包 `@team/review` 版本是 `1.2.3`，ESM 入口为 `dist/review.mjs`，默认导出的插件名为 `review`。创建 `catalog.json`，将占位文本替换为核实过的 64 位十六进制摘要。

```json
[
  {
    "name": "review",
    "description": "项目审查",
    "npm": { "name": "@team/review", "version": "1.2.3" },
    "path": "dist/review.mjs",
    "sha256": "替换为已核实的入口 SHA-256"
  }
]
```

## 使用多个已构建文件

单文件包继续使用上面的配置。多文件包在目录记录的 `npm` 对象内加上 `files` 数组，单独固定每个伴随文件的 SHA-256。入口仍由外层的 `path` 和 `sha256` 指定。以下内容用于替换上例中 `npm` 对象的值。

```json
{
  "name": "@team/review",
  "version": "1.2.3",
  "files": [
    { "path": "dist/helpers.mjs", "sha256": "替换为模块 SHA-256" },
    { "path": "data/rules.json", "sha256": "替换为规则文件 SHA-256" }
  ]
}
```

- 最多 32 个伴随文件。使用包根目录相对路径和正斜杠，文件名限字母、数字、下划线、连字符、点和 `@`。允许 UTF-8 文本格式的 `.js`、`.mjs`、`.json`、`.css`、`.html`、`.svg`、`.md`、`.txt`。禁止重复路径、父目录、嵌套包清单和 `node_modules`。每个文件限 1 MiB，入口和伴随文件合计最多 4 MiB。
- 使用 `files` 时，提供无需额外安装运行依赖的构建产物。包清单中不得声明安装、准备、打包或发布钩子。使用相对路径静态导入列出的 ESM 或 JSON，也可以导入 Node 内置模块。安装、更新、装载和重载均检查所有列出文件的摘要。首次求值和重载时，模块加载器直接使用已校验的源文本。
- 插件具有宿主权限。摘要验证不限制插件启动后自行读取文件、动态加载代码或访问网络。请一并审查这些行为，确保用户目录不会被其他人写入。

## 在用户目录管理插件

在项目中运行以下命令。包存放在 `~/.aicode/packages/`，所有项目共用。只有显式选择 `--catalog @user` 的会话才会读取这份目录。

```sh
aicode --package install review --catalog ./catalog.json
aicode --package list
aicode --tui --catalog @user --install review
aicode --package update review --catalog ./next-catalog.json
aicode --package remove review
```

- 从 npm 下载需要 npm 和 tar。AICode 运行 `npm pack --ignore-scripts`，只保存 `package.json`、指定入口和列出的伴随文件，不安装依赖。清单另限 1 MiB。
- 从 Git 下载时，在上例的 `npm` 对象里增加 `"git": "https://example.org/team/review.git#0123456789abcdef0123456789abcdef01234567"`。请使用可直接读取的 HTTPS 仓库和完整的 40 位小写提交哈希。Git 只抓取指定提交，直接读取仓库根目录的清单和指定文件，无需签出或构建。清单中的包名与版本仍须匹配。
- 更新和移除前请关闭使用该包的进程。更新目录必须给出相同插件名和包名。新版本通过包名、版本和所有列出文件的 SHA-256 校验后才会替换索引，随后清理旧文件。保留旧版可信目录即可用 `update` 切回仍可下载的版本。
- 同一时间仅允许一次写入。若进程被强制中断，请先确认没有安装、更新或移除在运行，再清理 `~/.aicode/packages/.lock`。不要删除索引仍在引用的目录。

## 手动管理多文件包与本地归档

在已有 `package.json` 的独立可信目录中执行以下 PowerShell 命令。也可以把包名替换为已审查的本地 `.tgz` 文件路径。核对摘要后把 `catalog.json` 放在该目录。

```powershell
npm install --ignore-scripts --save-exact "@team/review@1.2.3"
Get-FileHash -Algorithm SHA256 -LiteralPath ./node_modules/@team/review/dist/review.mjs
```

在项目中执行 `aicode --tui --catalog /path/to/catalog.json`。输入 `/catalog @team/review` 搜索包，再用 `/install review` 装载。也可在启动参数中加 `--install review`。插件在 `/unload review` 或进程结束时卸载。

- 路径固定相对于目录文件同级的 `node_modules/@team/review/`。只接受包内的 `.js` 或 `.mjs` 入口，不向父目录或全局安装目录搜索。包路径不支持符号链接。省略 `npm` 时仍按[本地插件规则](workflows.md)解析。
- 每次装载和重载都核实包名、精确版本和入口摘要。省略 `npm.files` 时，摘要只覆盖入口文件，依赖与传递导入仍需审查。保护好目录文件、锁文件和依赖目录。
- 更新时在独立目录中安装新版本，核对依赖、版本和摘要，更新目录文件后重启。运行中的 `/reload` 继续使用启动时的校验值。注册失败时框架会尝试恢复原有注册，无法撤销插件产生的外部副作用。
- 保留上一个版本的 `package.json`、`package-lock.json`、`catalog.json` 及所需本地包。回退时在独立插件目录中还原这些文件，执行 `npm ci --ignore-scripts` 重建依赖，再以该目录文件启动。
