# OctoCounts API 文档

更新于 2026-12-20 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

规范页面：https://octocounts.com/zh/docs/api

OctoCounts 提供免费的公开 HTTP API，用于统计公开 GitHub 仓库的源代码行数。客户端向分析端点提交仓库 URL（及可选的分支、标签或提交 SHA），轮询任务状态，然后获取包含文件数、总行数、代码行、注释行、空白行与各语言明细的 JSON 报告。无需注册账户或 API 密钥；报告按提交 SHA、tokei 版本和分析选项缓存。

> OctoCounts 仅分析公开 GitHub 仓库，不要求 GitHub 授权，不支持私有仓库，也不接受源码上传。

## 发起仓库分析

```
POST https://api.octocounts.com/api/analyze
Content-Type: application/json

{
  "repoUrl": "https://github.com/owner/repo",
  "refName": "main",
  "forceRefresh": false,
  "source": "api"
}
```

`repoUrl` 支持公开的 `github.com` 仓库。`refName` 可填分支、标签或完整提交 SHA；省略时默认使用仓库默认分支。`source` 可选，仅用于聚合来源统计（如 `web`、`cli`、`mcp`、`github_action`、`api` 等）。省略 `options` 时，分析采用规范公开规则：默认排除文档、测试和生成目录，与网页报告、徽章和嵌入组件保持一致。

## 包含测试、文档或生成文件

```
POST https://api.octocounts.com/api/analyze
Content-Type: application/json

{
  "repoUrl": "https://github.com/owner/repo",
  "refName": "main",
  "options": {
    "profile": "default",
    "ignoredDirs": [],
    "ignoredLanguages": [],
    "includeDocs": true,
    "includeTests": true,
    "includeGenerated": true
  }
}
```

部分字段覆盖只影响显式传入的开关。例如只传 `{"includeTests": true}` 时，仅包含测试目录，文档和生成目录仍保持排除。非规范选项生成的报告会作为独立记录存储和分享，不会覆盖规范公开报告。每份新报告的 `countingPolicy` 字段都会记录实际生效的开关与排除规则。

## 查询任务状态与获取报告

```
GET https://api.octocounts.com/api/jobs/:jobId?wait=20
GET https://api.octocounts.com/api/reports/:reportId
```

任务状态可能为 `queued`、`running`、`completed` 或 `failed`；完成后返回 `reportId`。长轮询参数 `wait` 上限为 25 秒，状态变化或到达终态时会立即返回。加上 `includeReport=true` 可在完成响应中直接携带完整 `report`。

## 限流、队列与失败重试

- 默认分析限流：每个 IP 每分钟 5 次（burst 10）；`forceRefresh` 另有每分钟 2 次（burst 2）的独立限制。限流按单个后端实例生效。
- HTTP `429` 和上游 `503` 会返回 `Retry-After`。队列满时返回 HTTP `503`、`code: "queue_full"`、`Retry-After: 30` 与 `requestAccepted: false`。
- 只读 GET 请求可对 `429/500/502/503/504` 进行有界退避重试（内置客户端最多重试 3 次，总时限 5 分钟）；只有响应明确包含 `requestAccepted: false` 时才应重试 POST。
- 提交后务必保留 `jobId`；若轮询超时或失败，应继续查询原任务，而非重新提交分析。

## 固定结果与 .gitattributes 声明过滤

带 `?reportId=:reportId` 的提交链接以及 `GET /api/reports/:reportId/badge.svg` 读取的是对应已保存结果。缓存有保留与容量上限，并非永久归档；长期引用请导出保存 JSON 或文本。

如需启用仓库声明过滤，可设置 `options.respectGitattributes: true` 且 `options.includeGenerated: false`，此时会按 `.gitattributes` 中的 `linguist-generated` 与 `linguist-vendored` 排除文件；该模式默认关闭，不会改变既有缓存键。目录排除仍最先执行且不能被声明恢复。

## 公开统计与 SEO / OG 接口

```
GET https://api.octocounts.com/api/stats
GET https://api.octocounts.com/api/seo/report?provider=github&owner=owner&repo=repo
GET https://api.octocounts.com/api/seo/recent
GET https://api.octocounts.com/api/seo/popular
GET https://api.octocounts.com/api/seo/monoliths
GET https://api.octocounts.com/api/seo/languages
GET https://api.octocounts.com/api/seo/language/:slug
GET https://api.octocounts.com/og/github/:owner/:repo
GET https://api.octocounts.com/og/compare?left=owner/repo&right=owner/repo
```

## 生成 README 徽章与 SLOC 历史图表 SVG

```
GET https://api.octocounts.com/badge/:owner/:repo
GET https://api.octocounts.com/badge/:owner/:repo/branch/:branch
GET https://api.octocounts.com/badge/:owner/:repo/tag/:tag
GET https://api.octocounts.com/badge/:owner/:repo/commit/:sha
```

徽章支持 `type=code|lines|files|comments|languages|top-language|ratio` 与单语言参数 `lang=Rust`。

```
GET https://api.octocounts.com/chart/:owner/:repo.svg?theme=light|dark&metric=lines|code
```

历史图表返回仓库采样 SLOC 趋势的 SVG。`theme` 默认为 `light`，`metric` 默认为 `lines`（可选 `code`）。历史点较少时会自动回退到最新缓存报告摘要。示例嵌入：

```
[![SLOC History](https://api.octocounts.com/chart/huanglizhuo/OctoCounts.svg)](https://octocounts.com/github/huanglizhuo/OctoCounts)
```

## 可分享网页 URL 格式

```
https://octocounts.com/github/:owner/:repo
https://octocounts.com/github/:owner/:repo/tree/:ref
https://octocounts.com/github/:owner/:repo/commit/:sha
https://octocounts.com/compare?left=...&right=...&leftRef=...&rightRef=...
https://octocounts.com/diff?repo=...&base=...&head=...
```

若仓库名以 `.md` 结尾（如 `google-labs-code/design.md`），请保留完整仓库名访问 HTML，附加 `?format=md` 获取 Markdown。

## 常见问题

### 使用 OctoCounts API 需要密钥或账户吗？

不需要。OctoCounts API 无需 GitHub 账号授权、无需 API 令牌，也无需注册。它仅分析公开的 github.com 仓库，不支持私有仓库，也不接受源码上传。

### 如何分析一个公开 GitHub 仓库？

向 https://api.octocounts.com/api/analyze 发送包含 repoUrl 的 JSON POST 请求，可选传入 refName、forceRefresh、source 和 options。省略 options 时，默认排除文档、测试和生成目录。

### 如何在统计中包含测试、文档或生成文件？

传入 options 对象并将 includeDocs、includeTests 或 includeGenerated 显式设为 true；未传入的标志仍保持规范排除规则，且该结果会保存为独立的报告，不会覆盖规范公开报告。

### 如何查询分析任务状态？

轮询 GET https://api.octocounts.com/api/jobs/:jobId（支持 ?wait=20 长轮询，上限 25 秒）。任务会返回 queued、running、completed 或 failed；已完成任务会返回 reportId。

### 如何嵌入 SLOC 历史图表 SVG？

请求 https://api.octocounts.com/chart/:owner/:repo.svg，可选传入 theme=light|dark 和 metric=lines|code。可直接像徽章一样嵌入 README 并链回实时报告页。

## 相关页面

- [OctoCounts CLI 指南](https://octocounts.com/zh/docs/cli)
- [MCP server 指南](https://octocounts.com/zh/docs/mcp-server)
- [GitHub Action 指南](https://octocounts.com/zh/docs/github-action)
- [OctoCounts 统计方法与规则](https://octocounts.com/zh/docs/methodology)
- [README 徽章生成器](https://octocounts.com/badges)
- [常见问题](https://octocounts.com/zh/docs/faq)
- [English version（英文）](https://octocounts.com/docs/api)
