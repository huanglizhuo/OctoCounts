# tokei online：在 GitHub 仓库上运行 tokei

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

tokei 是用 Rust 编写的开源行数统计工具，但它是需要装在自己机器上的命令行工具。OctoCounts 在服务端用 blood-tokei 统计公开 GitHub 仓库；blood-tokei 是沿用 tokei 15.0.0 规则并增加了语言支持的重写版本。粘贴仓库地址即可得到每种语言的文件数、总行数、代码行、注释和空白，无需安装任何东西。本页说明什么时候适合在线运行，以及与命令行版本的区别。

本页回答“如何在线得到 tokei 风格的统计”。要在命令行与网页应用之间做选择，见 [OctoCounts 与 tokei 对比](https://octocounts.com/docs/octocounts-vs-tokei)。

## tokei 是什么？

tokei 是在 [github.com/XAMPPRocky/tokei](https://github.com/XAMPPRocky/tokei) 维护的开源源码行数统计工具。它用 Rust 编写，并行遍历文件，按编程语言统计文件数、代码行、注释行和空白行，识别一百多种语言。它通常作为命令行工具运行在本机已有的代码上。OctoCounts 使用的 blood-tokei 沿用 tokei 15.0.0 的规则并增加了语言，因此在它能识别而 tokei 不能识别的文件或嵌入代码块上，合计可能与 tokei 命令行不同。

## 不安装 tokei，怎样在线运行？

把公开 GitHub 仓库地址（例如 `https://github.com/react/react`）粘贴到 [OctoCounts 网页应用](https://octocounts.com/)。OctoCounts 下载固定到确切 commit SHA 的源码归档（复现还需要相同的源码树、引擎版本和实际生效规则），运行 blood-tokei，返回完整明细：文件数、总行数、代码、注释、空白和各语言合计。也可以指定分支、标签或提交。无需账号、令牌或安装；结果按仓库、提交、引擎版本和实际生效规则缓存，仍保留的匹配条目可直接复用。可以先看 [react/react](https://octocounts.com/github/react/react) 或 [torvalds/linux](https://octocounts.com/github/torvalds/linux)。

## OctoCounts 运行的真的是 tokei 吗？

不是原版二进制：引擎是 blood-tokei（bokei 0.1.0），一个沿用 tokei 15.0.0 规则并增加语言的重写版本。每份 OctoCounts 报告都写明生成它的确切引擎版本和所统计的 commit SHA。归档下载、默认忽略目录以及各语言如何划分代码、注释和空行，见[统计方法页](https://octocounts.com/zh/docs/methodology)。要得到一致的数字，需要相同的源码树、引擎版本和实际生效规则，包括目录排除、忽略语言和仓库声明过滤。本地检出可能含有下载归档中没有的文件。复现或引用时请保留报告的 countingPolicy 和导出的 JSON。

## 什么时候应该用 tokei 命令行？

代码是私有的或不在 GitHub 上时用命令行：OctoCounts 只分析**公开 GitHub 仓库**，私有仓库、仅本地的项目和其他代码托管平台都要在本机用 tokei。仓库在 GitHub 上公开，而你需要可分享、固定到提交的报告、[README 徽章](https://octocounts.com/badges)或 API，又不想搭工具链时，用 OctoCounts。

| | tokei 命令行 | OctoCounts（在线） |
| --- | --- | --- |
| 安装 | `cargo install tokei`、brew 或发布的二进制 | 无需安装，粘贴地址即可 |
| 可访问的代码 | 本机任意代码，包括私有代码 | 仅公开 GitHub 仓库 |
| 固定提交 | 取决于你检出的版本 | 固定到确切 commit SHA，按提交缓存 |
| 可分享报告 | 终端输出 | 可链接的页面，PNG/JSON/文本导出 |
| README 徽章 | 需自行实现 | [实时 SLOC 徽章](https://octocounts.com/badges) |
| API | — | [公开报告 API](https://octocounts.com/zh/docs/api) |

## 能把结果做成徽章、API 或导出文件吗？

可以。任意 OctoCounts 报告都能导出纯文本、JSON 或可分享的 PNG 卡片。[实时徽章](https://octocounts.com/badges)可以把 SLOC、代码行、文件数、注释行、代码占比或某一语言的行数放进 README，并随缓存报告刷新。[报告 API](https://octocounts.com/zh/docs/api) 以 JSON 返回相同数字，便于自动化；[Chrome、Edge 和 Firefox 扩展](https://octocounts.com/extension)会在 GitHub 仓库侧边栏语言条旁显示 SLOC 卡片。

## 相关页面

- [OctoCounts 首页：统计任意公开 GitHub 仓库](https://octocounts.com/zh)
- [GitHub SLOC 统计指南](https://octocounts.com/zh/docs/github-sloc-counter)
- [如何统计 GitHub 仓库的代码行数](https://octocounts.com/zh/docs/count-lines-of-code-github)
- [OctoCounts 与 cloc 对比](https://octocounts.com/docs/octocounts-vs-cloc)
- [统计方法](https://octocounts.com/zh/docs/methodology)
- [SLOC 术语表](https://octocounts.com/docs/glossary)
- [README 中的 GitHub SLOC 徽章](https://octocounts.com/badges)

[English](https://octocounts.com/docs/tokei-online)
