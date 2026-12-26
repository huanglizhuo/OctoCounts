# 代码行数（SLOC）统计工具对比

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

OctoCounts 是面向公开 GitHub 仓库的免费 SLOC 统计工具，也是本文比较的六种工具之一。它在下载的源码归档上运行 blood-tokei，而不是执行 git clone，按语言统计文件数、总行数、代码行、注释和空白行，并返回固定到提交的可分享报告。tokei、cloc、scc、sloccount 和 GitHub 语言条采用不同的规模衡量方式，适合不同工作流。

本文比较 OctoCounts、tokei、cloc、scc、sloccount 和 GitHub 内置语言条，说明各自统计什么、适合谁以及有何局限。这些工具衡量的是规模，不是代码质量。

规范页面：https://octocounts.com/zh/docs/best-sloc-counter-tools

## 对比概览

| 工具 | 类型 | 开发语言 | 适用场景 | 价格 |
| --- | --- | --- | --- | --- |
| OctoCounts | 网页应用 + 浏览器扩展 | Rust / TypeScript | 公开 GitHub 仓库、免安装、可分享报告 | 免费 |
| [tokei](https://github.com/XAMPPRocky/tokei) | CLI | Rust | 快速统计本地或私有代码、CI 流水线 | 免费开源 |
| [cloc](https://github.com/AlDanial/cloc) | CLI | Perl | 旧式或特殊代码库的语言覆盖 | 免费开源 |
| [scc](https://github.com/boyter/scc) | CLI | Go | 一次扫描同时获得快速计数和复杂度估算 | 免费开源 |
| [sloccount](https://www.dwheeler.com/sloccount/) | CLI | Perl / C | 旧式 Unix 风格代码库的 COCOMO 成本估算 | 免费开源 |
| GitHub 语言条 | GitHub 内置 | — | 无需配置，快速查看按字节计算的语言构成 | 免费（内置） |

### OctoCounts

**适用场景：**公开 GitHub 仓库、零安装、可分享报告。

OctoCounts 是免费网页应用和浏览器扩展，可统计任何公开 GitHub 仓库的文件数、总行数、代码行、注释和空白行。它下载固定提交的源码归档，而不是克隆完整 Git 历史，在底层运行 blood-tokei，并返回可分享的报告 URL；无需本地安装、账户或克隆。它还提供 README 徽章、GitHub Action、CLI 和面向 AI 编程助手的 MCP server。

- **优点：**网页应用免安装；报告 URL 可分享、可缓存；提供 README 徽章；结果固定到提交，并记录复现所需的版本与规则。
- **局限：**仅支持公开仓库；分析依赖网络；需要访问私有仓库的 CI 本地 CLI 工作流不能由它替代。

### tokei

**适用场景：**快速统计本地或私有代码、CI 流水线。

tokei 是基于 Rust 的开源命令行统计工具，支持并行文件处理和多种语言，OctoCounts 使用的 blood-tokei 是沿用 tokei 15.0.0 规则并新增语言的重写版本。它可以直接扫描任何本地检出的公开或私有代码，不依赖网络。

- **优点：**速度快；支持私有仓库；无需网络；可作为库集成到其他工具。
- **局限：**需要安装 Rust 二进制或 crate；没有内置报告分享或托管；不固定 tokei 版本时，无法保证跨机器复现结果。

tokei 没有官方网页界面。OctoCounts 免费在线运行 blood-tokei，并提供固定提交的 URL；如果想不安装任何工具就获得公开 GitHub 仓库的同类统计，请参阅 [tokei 在线使用指南](https://octocounts.com/docs/tokei-online)。

### cloc

**适用场景：**需要语言和文件格式覆盖。

cloc 自 2006 年起用于代码行数统计，支持多种语言和旧式文件格式。请根据其发布的语言列表核对你的文件；速度和解析器覆盖取决于工具版本与源码树，本文不据此给工具排名。

- **优点：**语言支持广；积累约二十年的边界情况修复；文档完善且应用广泛。
- **局限：**性能取决于仓库和工具版本；源码发行版需要 Perl（Windows 可执行文件不需要）；没有托管或可分享的报告格式。

### scc

**适用场景：**快速计数并获得粗略复杂度估算。

scc（Sloc, Cloc and Code）是基于 Go 的统计工具，还能按语言估算圈复杂度和 COCOMO 风格的成本与工作量。如果一条命令既要行数又要粗略复杂度信号，scc 可以在一次扫描中完成。

- **优点：**速度快；额外提供 tokei 和 cloc 没有的复杂度与成本估算；单个静态二进制，易于安装。
- **局限：**复杂度和成本估算是粗略启发式结果，不是精确测量。

### sloccount

**适用场景：**旧式 Unix 风格代码库的 COCOMO 成本估算。

sloccount 是早期 SLOC 统计工具之一，历史可追溯到 2000 年代初，以内置 COCOMO 开发成本估算著称。选择前，请在其上游网站核对支持语言、安装说明与你的源码树及操作系统是否匹配。

- **优点：**内置 COCOMO 成本估算；历史悠久；常见于 SLOC 度量文献。
- **局限：**语言覆盖必须匹配项目；成本估算需要校准。

### GitHub 语言条

**适用场景：**无需配置，快速查看语言构成。

每个 GitHub 仓库页面都会显示按语言划分的彩色条，但它表示 GitHub Linguist 分类后的字节百分比，不是行数，而且会排除 Linguist 标记为 vendored、generated 或文档的文件。它可以概览仓库使用的语言，却无法回答“有多少行”或“注释与代码各占多少”。完整说明见 [GitHub 语言条替代方案](https://octocounts.com/docs/github-language-bar-alternative)。

- **优点：**零配置；已在每个仓库页面提供；可立即查看。
- **局限：**按字节而非行数；没有代码、注释和空白行拆分；自身分类会排除 vendored 和 generated 文件，可能隐藏部分规模。

## 最好的免费代码行数统计工具是什么？

取决于代码位置和具体需求。无需安装、统计公开 GitHub 仓库的源代码行数时，使用 OctoCounts；GitHub 语言条显示的是按字节计算的语言构成。本地或私有代码库可以使用 tokei、scc 和 cloc 的命令行工作流。遇到特殊或旧式语言时，请核对各工具当前的语言列表。不存在适合所有场景的单一最佳工具，选择取决于仓库公开还是私有、需要 CLI 还是网页报告，以及需要识别多少种语言。

## tokei、cloc 和 scc 有什么区别？

三者都是按语言统计文件数、代码行、注释行和空白行的命令行工具。tokei 和 scc 使用编译型语言 Rust 和 Go 编写，cloc 使用 Perl。cloc 有长期使用记录和 diff 模式，tokei 与 scc 则各有解析器和输出格式。请核对计划使用的具体版本所对应的语言列表。

## 可以不克隆 GitHub 仓库就统计代码行数吗？

可以。OctoCounts 下载指定提交的源码归档，而不是完整 git clone，因此只传输当前源码树，也不需要本地安装。GitHub 语言条同样不需要克隆，但只报告按字节计算的百分比。tokei、cloc 和 scc 等本地工具则需要先克隆仓库，或已有可供扫描的本地副本。

## SLOC 是衡量代码质量的好指标吗？

不是。SLOC 衡量规模，不衡量质量、复杂度或可维护性，部分工具另行提供复杂度或成本估算。SLOC 较大可能意味着功能更多、generated 或 vendored 代码更多、语言表达更冗长，也可能只是测试更多。应使用 SLOC 判断代码库规模，而不是判断代码写得好不好。OctoCounts 对代码、注释和空白行的具体定义见[统计方法](https://octocounts.com/zh/docs/methodology)。

## 相关页面

- [OctoCounts 首页：统计公开 GitHub 仓库](https://octocounts.com/zh)
- [tokei、cloc 与 scc 对比](https://octocounts.com/zh/docs/tokei-vs-cloc-vs-scc)
- [大型开源代码库实测行数](https://octocounts.com/zh/docs/largest-codebases)
- [OctoCounts API 文档](https://octocounts.com/zh/docs/api)
- [OctoCounts CLI 指南](https://octocounts.com/zh/docs/cli)
- [MCP server 指南](https://octocounts.com/zh/docs/mcp-server)
- [GitHub Action 指南](https://octocounts.com/zh/docs/github-action)
- [GitHub 仓库 Token 估算指南](https://octocounts.com/zh/docs/github-token-counter)
- [代码库成本估算器（COCOMO）](https://octocounts.com/zh/docs/codebase-cost-estimator)
- [OctoCounts 与 cloc、scc、tokei 对比（英文）](https://octocounts.com/docs/octocounts-vs-cloc)
- [OctoCounts 与 tokei 对比（英文）](https://octocounts.com/docs/octocounts-vs-tokei)
- [OctoCounts 与 scc 对比（英文）](https://octocounts.com/docs/octocounts-vs-scc)
- [GitHub 仓库规模检查（英文）](https://octocounts.com/docs/github-repository-size-checker)
- [GitHub 语言条替代方案（英文）](https://octocounts.com/docs/github-language-bar-alternative)
- [统计方法](https://octocounts.com/zh/docs/methodology)
- [常见问题](https://octocounts.com/zh/docs/faq)
- [README GitHub SLOC 徽章](https://octocounts.com/badges)
- [English version（英文）](https://octocounts.com/docs/best-sloc-counter-tools)
