# 如何统计 GitHub 仓库的代码行数

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

统计 GitHub 仓库代码行数有四种实用方法：免安装的网页统计工具、在 github.com 页面上显示行数的浏览器扩展、对克隆仓库执行 git 命令，以及在克隆仓库上运行 [cloc](https://github.com/AlDanial/cloc) 或 [tokei](https://github.com/XAMPPRocky/tokei) 这类专用工具。本页给出每种方法的具体命令与取舍，从免安装的网页方式开始。

本页回答“怎么数行数”。想了解 OctoCounts 报告包含什么，见 [GitHub SLOC 统计指南](https://octocounts.com/zh/docs/github-sloc-counter)；想在克隆前查看体积，见 [GitHub 仓库大小检查](https://octocounts.com/docs/github-repository-size-checker)。

## 不克隆仓库，怎么统计 GitHub 仓库的代码行数？

把仓库地址粘贴到 [OctoCounts 网页应用](https://octocounts.com/)，例如 `https://github.com/react/react`。OctoCounts 下载固定到确切 commit SHA 的源码归档，运行 [blood-tokei](https://github.com/huanglizhuo/blood-tokei)，返回文件数、总行数、代码行、注释行、空白行以及按语言的合计。仍在缓存中的匹配报告可以直接复用；新分析的耗时取决于仓库大小和队列负载。无需克隆、注册或安装，可以指定分支、标签或提交，每份报告都有可链接的地址并按 commit 缓存，例如 React 的实时报告位于 [octocounts.com/github/react/react](https://octocounts.com/github/react/react)。结果可导出为文本、JSON 或 PNG 卡片，也能用于 [README 徽章](https://octocounts.com/badges)。

## 怎样直接在 github.com 页面上看代码行数？

安装 OctoCounts 浏览器扩展：[Chrome](https://chromewebstore.google.com/detail/octocounts-%E2%80%94-github-sloc/gkgjpjdnaklagijmekoolhcpebmoldbj)、[Edge](https://microsoftedge.microsoft.com/addons/detail/octocounts-%E2%80%93-github-sloc-/ehifednhpbpekkadndaipnngopbhpoim) 或 [Firefox](https://addons.mozilla.org/en-US/firefox/addon/octocounts-github-sloc)。扩展会在 GitHub 仓库侧边栏（语言条旁边）添加一张 SLOC 卡片，显示当前仓库的文件数、总行数、代码、注释、空白和主要语言，并链接到完整报告。GitHub 侧边栏本身显示的是按字节计算的语言占比，不是行数（两者为什么不同，见[语言条替代方案](https://octocounts.com/docs/github-language-bar-alternative)）。

## 怎样用 git 统计已克隆仓库的代码行数？

在已有的克隆目录里，用 `wc` 数出受版本控制文件中的换行符：

```sh
git ls-files -z | xargs -0 wc -l --
```

以 NUL 分隔的文件列表能保留文件名中的空格和换行。只统计一种语言时先过滤列表，例如 Rust 用 `git ls-files -z -- '*.rs' | xargs -0 wc -l --`。局限：`wc -l` 数的是换行符，包括空行；它不识别源代码，没有结尾换行的最后一行不计入。`git ls-files` 也可能包含二进制、生成文件或 vendored 文件，需要自行排除。`xargs` 可能把很长的文件列表分批执行，每批各出一个合计。所以 `wc` 只适合粗略估计总行数，无法区分代码、注释和空行；要区分请在同一份克隆上使用 SLOC 工具：

```sh
tokei .
cloc .
```

两者都按语言把每一行归为代码、注释或空行；它们在 vendored 文件识别和合计上的差异见 [tokei vs cloc vs scc 对比](https://octocounts.com/zh/docs/tokei-vs-cloc-vs-scc)。

## GitHub API 能统计代码行数吗？

不能。GitHub REST API 没有返回仓库行数的接口。最接近的原生数据是语言接口（`GET /repos/{owner}/{repo}/languages`），返回的是每种语言的**字节数**，即仓库语言条背后的数据，不是行数，并且会排除 GitHub 归为 vendored 或生成的文件。要以程序方式取得行数，可使用 [OctoCounts 报告 API](https://octocounts.com/zh/docs/api)：它用 blood-tokei 分析公开 GitHub 仓库，把结果固定到 commit SHA，并以 JSON 返回每种语言的文件数、代码行、注释行和空白行。

## OctoCounts 是怎样统计一个仓库的？

1. 校验公开仓库地址，解析所请求的分支、标签或 commit SHA。
2. 后端下载该确切版本的源码归档，而不是克隆完整 git 历史。
3. 用 blood-tokei 统计解压后的源码树。
4. 默认排除依赖、构建、文档、测试和生成目录，例如 `.git`、`node_modules`、`target`、`docs`、`tests` 和 `generated`。
5. 报告按仓库、commit SHA、引擎版本和分析选项缓存。

完整的统计规则、缓存键、排除项、局限和引用格式见 [OctoCounts 统计方法](https://octocounts.com/zh/docs/methodology)。排除选项如何改变数字的实测示例见 [SLOC 过滤影响研究](https://octocounts.com/zh/research)。供智能体读取的内容见 [/llms.txt](https://octocounts.com/llms.txt) 和 [/llms-full.txt](https://octocounts.com/llms-full.txt)。

## 报告里的指标是什么意思？

| 指标 | 含义 |
| --- | --- |
| 文件数 | 按语言规则识别出的源文件。 |
| 总行数 | 代码行 + 注释行 + 空白行。 |
| 代码行 | 经语言解析后的可执行或有意义的源代码行。 |
| 注释行 | 语言解析器识别出的行注释和块注释。 |
| 空白行 | 只含空白字符的行。 |
| 语言 | 识别出的编程语言和文件类型，按代码行排序。 |

每个指标的精确定义见 [SLOC 术语表](https://octocounts.com/docs/glossary)。

## 注释和空行算不算代码行？

取决于工具，而这个区别正是 SLOC 的意义。`wc -l` 全部计数；tokei 和 cloc 把代码行与注释行、空白行分开，“SLOC”通常指代码行。OctoCounts 把三类并排列出，[统计方法页](https://octocounts.com/zh/docs/methodology)写明了默认排除哪些目录（`node_modules`、`build`、`dist`、`docs`、`tests`、`generated` 等）、调用方如何重新纳入某一类，以及各语言如何归类注释，因此你引用的数字可以复现。

## OctoCounts 支持私有仓库吗？

不支持。OctoCounts 只分析公开的 github.com 仓库，分析时不需要 GitHub 账号授权，也不接受源码上传。私有代码请克隆后在本地运行 blood-tokei 或 cloc；两条路线的比较见 [tokei online 指南](https://octocounts.com/zh/docs/tokei-online)。

## 应该用哪些统计选项？

比较数字前先确定范围：想看被维护的整个源码树就包含测试和文档，问题更窄时就排除。两边要用相同的引擎和实际生效规则。十仓库研究把每个仓库固定在一个提交上，每次只改一个过滤项；其“全部包含”的实验基线是明确选定的，并不代表网站默认值。可下载原始记录核对某个数字由哪些规则产生。

[阅读 2026 年 10 月 27 日的研究并下载原始报告](https://octocounts.com/zh/research#cross-language-2026-10-27)。

## 相关页面

- [OctoCounts 首页：统计任意公开 GitHub 仓库](https://octocounts.com/zh)
- [GitHub SLOC 统计指南](https://octocounts.com/zh/docs/github-sloc-counter)
- [不克隆仓库统计代码行数](https://octocounts.com/docs/count-lines-without-cloning)
- [GitHub API 能统计代码行数吗？](https://octocounts.com/docs/github-api-count-lines)
- [tokei online：在 GitHub 仓库上运行 tokei](https://octocounts.com/zh/docs/tokei-online)
- [OctoCounts 与 cloc 对比](https://octocounts.com/docs/octocounts-vs-cloc)
- [统计方法](https://octocounts.com/zh/docs/methodology)
- [SLOC 统计工具对比](https://octocounts.com/zh/docs/best-sloc-counter-tools)

[English](https://octocounts.com/docs/count-lines-of-code-github)
