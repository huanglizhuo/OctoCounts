# OctoCounts GitHub Action：在拉取请求中评论 SLOC 变化

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

OctoCounts GitHub Action 会在拉取请求中评论 base 与 head ref 之间的源代码行数变化，包括变更前后的文件数、总行数、代码行、注释行和空白行，并链接完整 OctoCounts 报告。它在 `pull_request` 事件上运行，使用相同规则统计两个 ref，只需要 GitHub 已向工作流提供的令牌。Action 本身不会克隆仓库，两个 ref 都由 OctoCounts API 统计。

规范页面：https://octocounts.com/zh/docs/github-action

## 如何为拉取请求添加 SLOC 差异评论？

把 Action 添加到在拉取请求上运行的工作流，并授予写入拉取请求评论的权限：

```yaml
name: SLOC diff

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  sloc:
    runs-on: ubuntu-latest
    steps:
      - uses: huanglizhuo/octocounts-sloc-diff-action@v1
        with:
          github-token: ${{ github.token }}
```

该 Action 在 GitHub Marketplace 中名为 OctoCounts SLOC Diff，开发副本保存在 OctoCounts 仓库的 `action/` 目录。

## 输入参数

| 输入 | 默认值 | 用途 |
| --- | --- | --- |
| `github-token` | `${{ github.token }}` | 必填。用于创建或更新拉取请求评论的令牌。 |
| `repo` | 当前仓库 | 要分析的仓库，格式为 `owner/name`。 |
| `base-ref` | `pull_request.base.sha` | base ref，可以是分支、标签或 SHA。 |
| `head-ref` | `pull_request.head.sha` | head ref，可以是分支、标签或 SHA。 |
| `api-base` | `https://api.octocounts.com` | OctoCounts API 基础 URL。 |
| `comment` | `true` | 是否创建或更新拉取请求评论；设为 `false` 时只打印 Markdown，不发布评论。 |
| `respect-gitattributes` | `false` | 对两个 ref 应用仓库的 linguist-generated 和 linguist-vendored 声明。 |

## 评论包含什么

评论说明 base 与 head ref 之间已统计规模的净变化，并链接完整 OctoCounts 报告。两个 ref 使用相同的规范选项统计；评论会说明实际策略是否匹配，并链接两份保存结果。差异是两个已统计源码树之间的净规模变化，不是 Git 列出的新增或删除行数。

设置 `respect-gitattributes: true` 可从两次计数中排除仓库声明的 generated 和 vendored 文件，默认关闭。

## Action 如何处理失败

每次分析的总时限为五分钟，采用有上限的安全重试和长轮询。失败信息会保留任务 ID，以便恢复分析。GitHub 评论写入请求有 30 秒超时，绝不会自动重放，因此结果未知的写入不会重复执行。保存的报告 ID 仍受缓存保留策略约束。

## 要求与范围

Action 适用于公开 GitHub 仓库，不支持私有仓库或源码上传，也不需要 OctoCounts 账户。工作流需要 `pull-requests: write` 权限才能发布评论。统计遵循[统计方法](https://octocounts.com/zh/docs/methodology)中的规则，底层端点见 [API 文档](https://octocounts.com/zh/docs/api)。

## GitHub Action 常见问题

### OctoCounts GitHub Action 免费吗？

免费。它调用公开 OctoCounts API，统计公开 GitHub 仓库无需账户或令牌。API 会限制单个 IP 地址每分钟可启动的分析数量，详见 API 文档。

### Action 会上传我的代码吗？

不会。Action 将仓库名和两个 ref 发送给 OctoCounts API，由 API 从 GitHub 下载源码归档并使用 blood-tokei 统计。工作流不会为计数检出或上传代码。

### Action 比较哪些 ref？

默认比较拉取请求的 base SHA 和 head SHA。需要使用其他 ref 时，base-ref 和 head-ref 接受该仓库的任意分支、标签或 SHA。

### 可以不发布评论，只查看内容吗？

可以。设置 comment: false 后，Action 会打印原本要发布的 Markdown，而不写入拉取请求。

### Action 支持私有仓库吗？

不支持。OctoCounts 只分析公开 GitHub 仓库，也不接受源码上传。需要在 CI 中统计私有仓库时，请在已检出的代码上运行 blood-tokei 或 cloc。

## 相关页面

- [OctoCounts CLI：在终端统计 SLOC](https://octocounts.com/zh/docs/cli)
- [面向 AI 编程助手的 MCP server](https://octocounts.com/zh/docs/mcp-server)
- [OctoCounts API 文档](https://octocounts.com/zh/docs/api)
- [OctoCounts 统计方法](https://octocounts.com/zh/docs/methodology)
- [全部 OctoCounts 指南](https://octocounts.com/zh/docs)
- [English version](https://octocounts.com/docs/github-action)
