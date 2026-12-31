# OctoCounts 中文指南：统计 GitHub 仓库的代码行数

更新于 2026-12-31 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

OctoCounts 是免费的公开 GitHub 仓库代码行数（SLOC）统计工具。这些中文指南说明如何统计 GitHub 仓库的代码行数、tokei、cloc 和 scc 有何区别、OctoCounts 如何计数以及如何引用它的数字，还有如何使用它的 API、README 徽章和浏览器扩展。

规范页面：https://octocounts.com/zh/docs

## 统计代码行数

- [如何统计 GitHub 仓库的代码行数](https://octocounts.com/zh/docs/count-lines-of-code-github)：从免安装的网页工具到 git、cloc 和 tokei 命令的几种方法。
- [tokei online：在 GitHub 仓库上运行 tokei](https://octocounts.com/zh/docs/tokei-online)：无需安装即可对公开 GitHub 仓库做 tokei 式统计。
- [GitHub 代码行数统计：OctoCounts SLOC 使用指南](https://octocounts.com/zh/docs/github-sloc-counter)：如何阅读报告、徽章、导出和比较结果。

## 工具对比

- [代码行数（SLOC）统计工具对比](https://octocounts.com/zh/docs/best-sloc-counter-tools)：OctoCounts、tokei、cloc、scc 等工具的适用场景。
- [tokei vs cloc vs scc：如何选择代码行数统计工具](https://octocounts.com/zh/docs/tokei-vs-cloc-vs-scc)：三个开源统计工具的总数为什么不同。

## 用代码指标做规划

- [GitHub 仓库 Token 估算指南](https://octocounts.com/zh/docs/github-token-counter)：根据实测代码行估算 LLM token 和上下文窗口占用。
- [代码库成本估算器（COCOMO）](https://octocounts.com/zh/docs/codebase-cost-estimator)：用明确的工作量公式和人力成本假设估算代码库。

## 数据与研究

- [大型开源代码库有多少行代码？实测汇总](https://octocounts.com/zh/docs/largest-codebases)：固定提交下实测的知名大型项目行数。
- [过滤规则如何改变 SLOC 数字：十仓库研究](https://octocounts.com/zh/research)：固定提交上排除测试、文档和生成文件对总数的影响。
- [OctoCounts 公开统计数据](https://octocounts.com/stats)：报告、仓库和语言的汇总总数（英文页面）。

## 参考资料

- [OctoCounts 代码行数统计方法与规则](https://octocounts.com/zh/docs/methodology)：归档下载、固定提交、排除规则、缓存键与引用方式。
- [SLOC 术语表](https://octocounts.com/zh/docs/glossary)：代码行、注释行、空白行、物理与逻辑 SLOC 等术语。
- [OctoCounts 常见问题](https://octocounts.com/zh/docs/faq)：隐私、私有仓库、徽章、限额以及与本地工具的区别。
- [OctoCounts API 文档](https://octocounts.com/zh/docs/api)：分析公开仓库并获取缓存报告、徽章、比较链接。
- [关于 OctoCounts](https://octocounts.com/zh/about)：项目由谁维护、如何运作以及联系方式。

## 终端、CI 与 AI 助手

- [OctoCounts CLI：在终端统计代码行数](https://octocounts.com/zh/docs/cli)：用 npx octocounts 输出按语言统计的行数或 JSON，无需克隆。
- [OctoCounts GitHub Action：在拉取请求中评论 SLOC 变化](https://octocounts.com/zh/docs/github-action)：对比 base 与 head 的行数变化并评论到拉取请求。
- [OctoCounts MCP server：为 AI 编程助手提供代码行数统计](https://octocounts.com/zh/docs/mcp-server)：让 Claude、Cursor 等 MCP 客户端直接查询代码行数。

## 主要工具页面

- [OctoCounts 中文首页](https://octocounts.com/zh)：粘贴公开 GitHub 仓库地址即可统计。
- [比较两个仓库](https://octocounts.com/compare)：并排比较公开仓库、分支、标签或提交（英文页面）。
- [比较同一仓库的两个版本](https://octocounts.com/diff)：查看两个 ref 之间的行数变化（英文页面）。
- [README 代码行数徽章](https://octocounts.com/badges)：生成可贴进 README 的徽章（英文页面）。
- [按编程语言浏览仓库](https://octocounts.com/languages)：各语言代码行最多的已分析仓库（英文页面）。
- [GitHub 浏览器扩展](https://octocounts.com/extension)：在仓库侧边栏直接查看 SLOC（英文页面）。

[English version](https://octocounts.com/docs)
