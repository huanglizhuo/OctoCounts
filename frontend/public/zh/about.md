# 关于 OctoCounts

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

OctoCounts 是面向公开 GitHub 仓库的免费源代码行数（SLOC）统计工具。它无需克隆即可显示文件数、总行数、代码、注释、空白以及按语言的合计。

## 为什么做这个工具

在依赖、复刻或花一个下午阅读某个仓库之前，我总想知道它到底有多大，而 GitHub 的语言条回答不了：它只显示百分比，不显示文件数或行数。克隆下来在本地跑 tokei 可行，但我做得太频繁了，尤其是 git 历史很长的仓库，实在麻烦。

所以我做了 OctoCounts 来省掉克隆这一步：粘贴 GitHub 地址，得到真实数字。我自己仍在使用它，主要是在引入依赖前估量规模，或者用实际统计而不是猜测来回答“这东西到底多大”。

## OctoCounts 做什么

GitHub 在仓库侧边栏显示语言百分比，但不显示实际文件数和行数。OctoCounts 补上了这一块：

- 下载固定提交的源码归档，而不是克隆完整 git 历史。
- 用 [blood-tokei](https://github.com/huanglizhuo/blood-tokei) 统计每个源文件。
- 报告文件数、总行数、代码行、注释行、空白行和按语言的合计。
- 按 commit SHA、引擎版本和选项缓存报告，匹配的请求在缓存有效期内可复用已保存结果。
- 提供可分享的报告地址、README 徽章、PNG 卡片、JSON 导出、API、命令行工具、GitHub Action、MCP 服务器和浏览器扩展。

## 开源

OctoCounts 以 MIT 许可证开源。源代码、问题追踪和贡献指南都在 GitHub：

[github.com/huanglizhuo/OctoCounts](https://github.com/huanglizhuo/OctoCounts)

## 数据授权

OctoCounts 的公开统计数据和研究数据集（包括 [/research](https://octocounts.com/zh/research)、[/stats](https://octocounts.com/stats)、[/docs/largest-codebases](https://octocounts.com/zh/docs/largest-codebases) 的数据以及公开报告摘要）以 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 发布。源代码仍按 MIT 许可。

## 编辑与更正政策

OctoCounts 发布统计规则、工具对比和带日期的研究数据集，并保留明确的修订记录：

- **统计规则与引擎版本。**文档写明固定的引擎版本和实际生效的目录排除规则。引擎升级或规则变化导致数字改变时，[统计方法页](https://octocounts.com/zh/docs/methodology)会记录变化及日期。
- **研究数据集。**[/research](https://octocounts.com/zh/research) 和 [/docs/largest-codebases](https://octocounts.com/zh/docs/largest-codebases) 上的归档研究固定在记录的 commit SHA、引擎版本和采集日期上。新的测量另存为带日期的新归档，不覆盖历史数据。
- **工具对比。**对第三方工具（如 `tokei`、`cloc`、`scc`）的描述依据上游文档和可核实的技术特征，不做未经测量的速度排名或主观断言。
- **更正。**如发现事实错误、过时命令或统计差异，请在 [GitHub Issues](https://github.com/huanglizhuo/OctoCounts/issues) 提交问题，附页面地址、仓库 commit SHA 和复现步骤。确认后的修正会同时更新 HTML 页面及其 Markdown 版本，以及页面可见的更新日期和 JSON-LD `dateModified`。

## 维护者

我是 [huanglizhuo](https://github.com/huanglizhuo)，独立软件开发者，OctoCounts 由我开发和维护，包括 Rust 统计后端、Cloudflare Workers 边缘渲染、TypeScript 前端、浏览器扩展、命令行工具、GitHub Action、MCP 服务器、文档和归档的测量数据集。我还做了用播客学语言的应用 [EchoPod](https://echopod.clothpath.com/)。产品源代码、问题处理和文档修改都公开记录在 [OctoCounts 仓库](https://github.com/huanglizhuo/OctoCounts)。也可以在 [X（Twitter）](https://x.com/huang4fun)上找到我。

## 联系方式

缺陷报告、功能建议或问题请在 [GitHub Issues](https://github.com/huanglizhuo/OctoCounts/issues) 提交。[联系页面](https://octocounts.com/contact)列出了应提供的信息，便于快速处理。

## 相关页面

- [GitHub SLOC 统计指南](https://octocounts.com/zh/docs/github-sloc-counter)
- [统计方法](https://octocounts.com/zh/docs/methodology)
- [API 文档](https://octocounts.com/zh/docs/api)
- [面向 AI 编程助手的 MCP 服务器](https://octocounts.com/zh/docs/mcp-server)
- [常见问题](https://octocounts.com/zh/docs/faq)
- [隐私政策](https://octocounts.com/privacy)

[English](https://octocounts.com/about)
