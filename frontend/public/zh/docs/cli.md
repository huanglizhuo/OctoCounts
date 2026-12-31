# OctoCounts CLI：在终端统计代码行数

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

`npx octocounts` 可以在终端统计公开 GitHub 仓库的源代码行数（SLOC）。它把仓库提交给 OctoCounts API，等待分析完成，然后按语言输出文件数、总行数、代码行、注释行和空白行；使用 `--json` 可输出完整 JSON 报告。除 Node.js 外无需安装其他工具，仓库不会被克隆，已有匹配缓存的报告可以直接复用。

规范页面：https://octocounts.com/zh/docs/cli

## 如何从命令行统计仓库的代码行数？

使用 `owner/repo` 或完整 URL 指定公开 GitHub 仓库：

```bash
npx octocounts vitejs/vite
npx octocounts https://github.com/tokio-rs/axum --ref main
npx octocounts rust-lang/rust --json
```

`--ref` 用于选择分支、标签或提交 SHA；省略时统计仓库默认分支。CLI 需要 Node.js 和 npm，首次运行时 `npx` 会从 npm 下载 `octocounts` 包。

## 命令选项

| 选项 | 用途 |
| --- | --- |
| `--ref <ref>` | 统计指定分支、标签或提交 SHA。 |
| `--json` | 输出原始 OctoCounts JSON 报告，而不是表格。 |
| `--api-base <url>` | 使用本地或其他 OctoCounts API 地址。 |
| `--respect-gitattributes` | 应用仓库声明的 generated 和 vendored 排除规则，默认关闭。 |
| `--sample` | 输出本地示例报告，不发起网络请求。 |
| `--help` | 显示用法说明。 |

## CLI 的统计范围

CLI 与 OctoCounts 的所有入口使用同一默认统计口径：排除文档、测试和生成文件目录，并始终跳过依赖与构建目录。输出会包含实际生效的统计策略；对于记录选项之前保存的旧报告，该字段为 `unknown`。启用 `--respect-gitattributes` 后，OctoCounts 还会排除仓库在 `.gitattributes` 中标记为 generated 或 vendored 的文件；此开关默认关闭，关闭时沿用现有缓存键。完整规则见[统计方法](https://octocounts.com/zh/docs/methodology)。

报告链接固定到已保存结果 ID 和提交。保存结果属于缓存条目，可能过期或被替换；需要长期保留计数时，请导出 JSON。

## CLI 如何处理失败

请求最多进行三次安全的临时故障重试，总时限为五分钟。只有服务器在提交分析前明确拒绝请求时，分析请求才会重试，避免意外重复分析同一仓库。任务超时时，错误信息会保留任务 ID 和恢复 URL。公开 API 会限制单个 IP 地址可启动的分析数量，具体限制见 [API 文档](https://octocounts.com/zh/docs/api)。

## 应该选择 CLI、网页、API、Action 还是 MCP server？

- 当脚本、终端或 CI 任务需要通过标准输出获取行数时，使用 **CLI**。
- 需要可分享报告、README 徽章和并排比较时，使用[网页应用](https://octocounts.com/)。
- 编写自己的客户端时，使用 [API](https://octocounts.com/zh/docs/api)。
- 需要在拉取请求中评论行数变化时，使用 [GitHub Action](https://octocounts.com/zh/docs/github-action)。
- 需要让 AI 编程助手自行查询计数时，使用 [MCP server](https://octocounts.com/zh/docs/mcp-server)。

## CLI 常见问题

### OctoCounts CLI 免费吗？

免费。统计公开 GitHub 仓库无需账户或 API 令牌。公开 API 会限制单个 IP 地址每分钟可启动的分析数量，详见 API 文档。

### CLI 会克隆仓库吗？

不会。CLI 将仓库 URL 发送给 OctoCounts API，由 API 下载指定提交的源码归档并使用 blood-tokei 统计。Git 历史不会传输到你的机器，源码也不会写入本地磁盘。

### CLI 能统计私有仓库吗？

不能。OctoCounts 只分析公开 GitHub 仓库，也不接受源码上传。私有代码请在本地检出后安装并运行 blood-tokei 或 cloc；OctoCounts 与 cloc 对比指南列出了对应命令。

### 如何让 OctoCounts CLI 输出 JSON？

添加 --json。CLI 随即输出原始 OctoCounts JSON 报告，其中包含各语言数据、总计、提交 SHA、引擎版本，以及产生这些数值的分析选项和统计策略。

### 没有网络时能试用 CLI 吗？

可以。npx octocounts --sample 会输出内置示例报告，不调用 API。其他命令都需要访问 OctoCounts API。

## 相关页面

- [OctoCounts API 文档](https://octocounts.com/zh/docs/api)
- [GitHub Action：在拉取请求中评论 SLOC 差异](https://octocounts.com/zh/docs/github-action)
- [面向 AI 编程助手的 MCP server](https://octocounts.com/zh/docs/mcp-server)
- [OctoCounts 统计方法](https://octocounts.com/zh/docs/methodology)
- [OctoCounts 与 cloc：命令对照](https://octocounts.com/docs/octocounts-vs-cloc)
- [全部 OctoCounts 指南](https://octocounts.com/zh/docs)
- [English version](https://octocounts.com/docs/cli)
