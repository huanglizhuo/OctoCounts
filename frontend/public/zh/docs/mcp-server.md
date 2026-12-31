# OctoCounts MCP server：为 AI 编程助手提供代码行数统计

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

OctoCounts MCP server 为 AI 编程助手提供 `analyze_repo` 和 `compare_repos` 两个工具，用于统计公开 GitHub 仓库的源代码行数。助手使用仓库 URL 调用工具，server 请求 OctoCounts API、等待分析，并返回总数及产生这些数值的统计规则。它通过 `npx octocounts-mcp` 在 stdio 上运行，无需账户或令牌，也不会把仓库克隆到你的机器。

规范页面：https://octocounts.com/zh/docs/mcp-server

## 如何向客户端添加 OctoCounts MCP server？

在 Claude、Cursor 或其他 MCP 客户端的配置中注册 server：

```json
{
  "mcpServers": {
    "octocounts": {
      "command": "npx",
      "args": ["-y", "octocounts-mcp"]
    }
  }
}
```

如果不使用 npm 包，而是从 OctoCounts 仓库的本地检出运行，请将 `command` 设为 `node`，将 `args` 指向该检出中的 `mcp/src/index.js`；API 不在默认地址时，还需设置 `OCTOCOUNTS_API_BASE`。

## 工具列表

| 工具 | 必填参数 | 可选参数 | 返回内容 |
| --- | --- | --- | --- |
| `analyze_repo` | `repo_url`（GitHub URL 或 `owner/repo`） | `ref`（分支、标签或提交 SHA）、`respect_gitattributes` | 仓库的文件数、总行数、代码行、注释、空白行和语言数据。 |
| `compare_repos` | `left_repo_url`、`right_repo_url` | `left_ref`、`right_ref`、`respect_gitattributes` | 两个公开 GitHub 仓库或 ref 的并排比较。 |

## 工具返回什么

两个工具都接受可选布尔参数 `respect_gitattributes`，默认关闭。启用后，会在规范配置下排除仓库声明的 generated 和 vendored 文件；`compare_repos` 对两侧应用相同设置。结果包含实际生效的统计策略；对于记录选项之前保存的旧报告，该字段为 unknown。报告链接固定到已保存结果 ID 和提交 SHA。

`compare_repos` 的输出包含 `counting_policy_compatibility`，取值为 `same`、`different` 或 `unknown`。输出还会说明，差异是两个已统计源码树之间的净规模变化，不是 Git 报告的新增或删除行数。

## server 如何处理失败与取消

分析请求采用有上限的安全重试、长轮询和五分钟总时限。错误会保留任务 ID 和恢复 URL，因此客户端停止等待后才完成的分析仍可恢复。stdio 客户端可以携带原请求 ID 发送 `notifications/cancelled`；HTTP 请求会在客户端断开时取消等待。取消只停止客户端等待：后端已接受的任务仍可能完成并可恢复。保存记录可能因缓存策略而过期。

## 范围与协议

server 只分析公开 GitHub 仓库，不支持私有仓库或源码上传，也不交换 GitHub 登录信息。它通过 stdio 使用 MCP，以换行分隔的 JSON-RPC 消息通信，每行一个 JSON 对象。`OCTOCOUNTS_API_BASE` 可覆盖 API 地址，默认值为 `https://api.octocounts.com`。server 以 `octocounts-mcp` 为名发布到 npm。API 存储内容的说明见[隐私政策](https://octocounts.com/privacy)。

## MCP server 常见问题

### 哪些 AI 工具可以使用 OctoCounts MCP server？

任何支持通过 stdio 使用 Model Context Protocol 的客户端，包括 Claude 和 Cursor。注册方式与其他本地 MCP server 相同：命令为 npx，包名为 octocounts-mcp。

### OctoCounts MCP server 免费吗？

免费。它调用公开 OctoCounts API，统计公开 GitHub 仓库无需账户或令牌。API 会限制单个 IP 地址每分钟可启动的分析数量，详见 API 文档。

### MCP server 能统计私有仓库吗？

不能。OctoCounts 只分析公开 GitHub 仓库，也不接受源码上传。私有代码请直接在本地检出中运行 blood-tokei。

### analyze_repo 和 compare_repos 有什么区别？

analyze_repo 返回一个仓库或 ref 的行数。compare_repos 分析两个仓库或 ref，并排返回两份结果及其统计策略兼容性，让助手能够判断两次计数是否可比较。

### MCP server 会把仓库代码复制到我的机器吗？

不会。server 将仓库 URL 发送给 OctoCounts API，由 API 下载指定提交的源码归档并使用 blood-tokei 统计，只有统计数值会返回客户端。

## 相关页面

- [OctoCounts CLI：在终端统计 SLOC](https://octocounts.com/zh/docs/cli)
- [GitHub Action：在拉取请求中评论 SLOC 差异](https://octocounts.com/zh/docs/github-action)
- [OctoCounts API 文档](https://octocounts.com/zh/docs/api)
- [OctoCounts 统计方法](https://octocounts.com/zh/docs/methodology)
- [全部 OctoCounts 指南](https://octocounts.com/zh/docs)
- [English version](https://octocounts.com/docs/mcp-server)
