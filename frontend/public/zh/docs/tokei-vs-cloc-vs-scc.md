# tokei vs cloc vs scc：如何选择代码行数统计工具

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

规范页面：https://octocounts.com/zh/docs/tokei-vs-cloc-vs-scc

[tokei](https://github.com/XAMPPRocky/tokei)、[cloc](https://github.com/AlDanial/cloc) 和 [scc](https://github.com/boyter/scc) 都是开源命令行代码行数统计工具，都能把本地源码树拆分为代码行、注释行和空白行。核心差异在于：**tokei** 使用 Rust 编写并采用并行文件遍历，输出紧凑；**cloc** 使用 Perl 编写，发布自 2006 年，提供内置 `--diff` 模式；**scc** 使用 Go 编写，在行数统计之外还提供圈复杂度、COCOMO 工作量估算与重复文件过滤。

## 功能对比表

| 对比项 | tokei | cloc | scc |
| --- | --- | --- | --- |
| **开发语言** | Rust | Perl | Go |
| **基础统计** | 按语言统计代码、注释、空白 | 按语言统计代码、注释、空白 | 按语言统计代码、注释、空白 |
| **附加能力** | 紧凑终端输出、serde JSON、`tokei.toml` 配置 | 广泛语言覆盖、`--diff` 双目录对比、CSV/JSON/Markdown 等多种导出 | 圈复杂度估算、COCOMO 工作量/成本估算、重复文件过滤、字节估算 |
| **运行方式** | 并行文件遍历，实测耗时见下方表格 | 实测耗时见下方表格 | 实测耗时见下方表格 |
| **常见安装** | `cargo install tokei`、Homebrew、包管理器 | cpan / Homebrew / apt | `go install`、Homebrew、发布二进制 |
| **私有仓库** | 支持（本地检出） | 支持（本地检出） | 支持（本地检出） |
| **托管可分享网页报告** | 无 | 无 | 无 |

三款工具均支持 Linux、macOS 和 Windows，但都只能读取本地目录，不能直接通过 URL 统计远程托管仓库。

## 三款工具各自的定位

### tokei

[tokei](https://github.com/XAMPPRocky/tokei) 是基于 Rust 的编译型二进制工具，支持并行遍历与 200 多种语言/文件类型。`--output json` 通过 serde 输出机器可读结果，也可以通过 `tokei.toml` 共享配置。OctoCounts 服务端使用的 blood-tokei 沿用它的统计规则。

### cloc

[cloc](https://github.com/AlDanial/cloc) 自 2006 年起持续维护，语言覆盖面广，适合包含冷门或旧式语言的仓库。其标志性功能是 `cloc --diff`，可比较两个目录、归档或 Git 提交间的变化，常用于发布说明与审计对比。

### scc

[scc](https://github.com/boyter/scc)（Sloc, Cloc and Code）除行数外，还输出每文件的圈复杂度估算、COCOMO 成本估算、重复文件过滤与字节统计。注意：复杂度与成本估算属于启发式指标，与纯代码行数含义不同，应分开比较。

## 按场景选型

| 使用场景 | 推荐选择 |
| --- | --- |
| 本地检出或 CI 中进行紧凑的 Rust 工具链计数 | tokei |
| 包含冷门语言，或需要 `--diff` 对比两份目录树 | cloc |
| 一次扫描同时需要行数、复杂度、COCOMO 或去重过滤 | scc |
| 公开 GitHub 仓库，免安装且需要固定提交的可分享报告 | [OctoCounts](https://octocounts.com/zh)（服务端运行 blood-tokei） |
| 私有或敏感代码库 | 本地运行 tokei、cloc 或 scc |

## 常见问题

### tokei、cloc 和 scc 哪个更快？

2026-12-26 在五个公开仓库上实测：tokei 15.0.0 用时 0.017 至 0.159 秒，bokei 0.1.0（OctoCounts 当时运行的 blood-tokei 版本）0.014 至 0.117 秒，scc 4.1.0 0.026 至 0.093 秒，cloc 2.10 0.224 至 2.754 秒。各工具实际计入的文件并不相同，因此耗时要和旁边的代码行总数一起看。表中每格为“代码行 · 耗时”。

| 仓库 | tokei 15.0.0 | bokei 0.1.0 | cloc 2.10 | scc 4.1.0 |
| --- | --- | --- | --- | --- |
| pallets/flask 3.1.0 | 9,920 · 0.036 秒 | 9,920 · 0.023 秒 | 7,400 · 0.274 秒 | 7,526 · 0.027 秒 |
| expressjs/express v5.1.0 | 2,633 · 0.024 秒 | 2,633 · 0.014 秒 | 7,345 · 0.224 秒 | 7,146 · 0.034 秒 |
| BurntSushi/ripgrep 14.1.1 | 34,543 · 0.021 秒 | 34,543 · 0.015 秒 | 42,140 · 0.309 秒 | 43,604 · 0.026 秒 |
| vuejs/core v3.5.13 | 58,367 · 0.017 秒 | 58,367 · 0.016 秒 | 65,207 · 0.429 秒 | 60,475 · 0.061 秒 |
| django/django 5.2 | 392,748 · 0.159 秒 | 392,748 · 0.117 秒 | 374,736 · 2.754 秒 | 117,002 · 0.093 秒 |

测量条件：Apple M5 Pro，15 核，macOS 26.7；本地磁盘上的检出目录；先预热一次，再取五次的中位数；各工具排除同样的 18 个文档、测试、生成、依赖和构建目录名。换一台机器或一份代码，耗时会不同。命令、提交 SHA、分语言结果和每次耗时见[原始 JSON](https://octocounts.com/research/engine-comparison-2026-12-26.json)。

### tokei、cloc 和 scc 的统计结果完全相同吗？

上表中并不相同。在 expressjs/express 上，tokei 和 bokei 把 13 个 Markdown 文件记为注释行，cloc 和 scc 则把同样的文件记为 4,222 行代码。在 django/django 上，各工具对 .po 和 .mo 翻译文件的处理不同，总数从 117,002 到 392,748 不等。各工具的语言定义、注释解析和文件识别规则不同，不存在固定的换算比例。引用时请同时记录工具名与版本、确切提交、生效的过滤规则以及测量日期。

### 能否不安装就运行 tokei？

可以。OctoCounts 在服务端使用沿用 tokei 规则的 blood-tokei 统计公开 GitHub 仓库：粘贴仓库 URL 即可获得固定到提交的可分享报告、README 徽章和 JSON API。若是私有仓库，仍需在本地安装 CLI 工具。

## 相关页面

- [SLOC 统计工具对比](https://octocounts.com/zh/docs/best-sloc-counter-tools)
- [大型开源代码库实测行数](https://octocounts.com/zh/docs/largest-codebases)
- [OctoCounts 统计方法与规则](https://octocounts.com/zh/docs/methodology)
- [OctoCounts API 文档](https://octocounts.com/zh/docs/api)
- [常见问题](https://octocounts.com/zh/docs/faq)
- [OctoCounts vs cloc（英文）](https://octocounts.com/docs/octocounts-vs-cloc)
- [OctoCounts vs tokei（英文）](https://octocounts.com/docs/octocounts-vs-tokei)
- [OctoCounts vs scc（英文）](https://octocounts.com/docs/octocounts-vs-scc)
- [English version（英文）](https://octocounts.com/docs/tokei-vs-cloc-vs-scc)
