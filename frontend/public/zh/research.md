# 过滤规则如何改变 SLOC 数字：十仓库研究

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

本页是[英文原文](https://octocounts.com/research)的中文版。十月研究与九月试点使用各自独立的数据集。

OctoCounts 的公开统计数据和研究数据集（包括 [/research](https://octocounts.com/zh/research)、[/stats](https://octocounts.com/stats)、[/docs/largest-codebases](https://octocounts.com/zh/docs/largest-codebases) 的数据以及公开报告摘要）以 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 发布。源代码仍按 MIT 许可。

## 跨语言研究（2026 年 10 月 27 日）

在这个 10 个公开仓库的非随机样本中，每个仓库固定在一个提交上，排除测试目录使代码行减少 0.0% 到 84.3%。这是过滤规则的影响，不是对各项目测试代码总量的估计。全部 50 次运行使用 tokei-14.0.0；完整报告和实际生效规则归档在下文。

### 样本与方法

采集前选定十个仓库，覆盖七个生态和两大类项目：JavaScript/TypeScript（Express、Vite）、Python（Flask、Requests）、Rust（fd、ripgrep）、Go（Gin）、Java（jsoup）、C++（nlohmann/json）和 Swift（Alamofire）。这是由库、框架和开发者工具组成的便利样本，不是随机或按规模分层的调查。

采集日期为 2026 年 10 月 27 日（Asia/Singapore，数据中保留 UTC 时间戳）。每个仓库第一次运行解析默认分支，其余四次使用同一个 40 位 SHA。实验的“默认”基线显式包含文档、测试和生成文件，关闭仓库声明，使用默认配置且不设自定义忽略。这并不代表网站默认值：内置的依赖/构建排除和 tokei 遍历规则仍然生效。

前三个变体分别单独关闭测试、文档或生成目录。目录匹配区分大小写。测试目录规则匹配 test、tests、__tests__ 和 fixtures，不会删除所有名为 *_test.go 的文件。文档规则匹配 docs、doc 和 documentation；生成目录规则匹配 generated、gen 和 .generated。第五个变体在排除生成文件的基础上启用 respectGitattributes。要隔离仓库声明的影响，应将启用声明的结果与 exclude-generated 比较，而不是与全部包含的基线比较。

请求依次执行，两次分析间隔至少 13 秒，不强制刷新，允许命中缓存。collectedAt 是采集时间，report.generatedAt 是统计时间。耗时包含 API、队列和轮询，不是受控的性能基准。本数据集 50 次运行全部成功，没有失败行；采集脚本会记录失败而不是丢弃。

### 代码行结果

括号内为相对实验基线的减少量；每一行使用一个固定提交，完整 SHA 见原始数据。

| 仓库 / 提交 | 基线代码行 | 排除测试 | 排除文档 | 排除生成文件 | + 仓库声明 |
| --- | ---: | ---: | ---: | ---: | ---: |
| expressjs/express @ 1c6f1b0fe400 | 16,632 | 2,619 (−84.3%) | 16,632 (0.0%) | 16,632 (0.0%) | 16,632 (0.0%) |
| vitejs/vite @ e954a9cda0b5 | 115,672 | 83,338 (−28.0%) | 114,182 (−1.3%) | 115,672 (0.0%) | 115,672 (0.0%) |
| pallets/flask @ d086db856be1 | 25,621 | 19,686 (−23.2%) | 16,101 (−37.2%) | 25,621 (0.0%) | 25,621 (0.0%) |
| psf/requests @ 611c6162cbc4 | 12,012 | 7,795 (−35.1%) | 9,505 (−20.9%) | 12,012 (0.0%) | 12,012 (0.0%) |
| sharkdp/fd @ c44735ec0f13 | 7,991 | 4,577 (−42.7%) | 7,793 (−2.5%) | 7,991 (0.0%) | 7,793 (−2.5%) |
| BurntSushi/ripgrep @ 6892bc2b7efe | 42,949 | 38,194 (−11.1%) | 42,543 (−0.9%) | 42,949 (0.0%) | 42,949 (0.0%) |
| gin-gonic/gin @ 0f09c3a9b462 | 18,311 | 18,311 (0.0%) | 18,311 (0.0%) | 18,311 (0.0%) | 18,311 (0.0%) |
| jhy/jsoup @ 0c508f17a52d | 49,802 | 20,894 (−58.0%) | 49,802 (0.0%) | 49,802 (0.0%) | 49,802 (0.0%) |
| nlohmann/json @ 81d66291c556 | 184,337 | 93,032 (−49.5%) | 171,079 (−7.2%) | 184,337 (0.0%) | 145,483 (−21.1%) |
| Alamofire/Alamofire @ bda9ed57d729 | 324,285 | 324,285 (0.0%) | 27,204 (−91.6%) | 324,285 (0.0%) | 324,285 (0.0%) |


### 仓库声明情况

| 仓库 | 声明状态 | 排除文件数 | vendored 标记 | generated 标记 |
| --- | --- | ---: | ---: | ---: |
| expressjs/express | not_found | 0 | 0 | 0 |
| vitejs/vite | applied | 0 | 0 | 0 |
| pallets/flask | not_found | 0 | 0 | 0 |
| psf/requests | not_found | 0 | 0 | 0 |
| sharkdp/fd | applied | 6 | 6 | 0 |
| BurntSushi/ripgrep | not_found | 0 | 0 | 0 |
| gin-gonic/gin | not_found | 0 | 0 | 0 |
| jhy/jsoup | applied | 0 | 0 | 0 |
| nlohmann/json | applied | 4 | 0 | 4 |
| Alamofire/Alamofire | not_found | 0 | 0 | 0 |


vendored/generated 标记可能重叠；排除文件数对每个被移除的文件只计一次。原始策略记录保留确切状态和规则。

### 范围与局限

差值为零表示所选规则没有移除任何计入的代码行，并不能证明仓库里没有测试、文档或生成代码。上表的声明排除数量针对解压后的文件，包括 tokei 可能不计数的文件。由于 export-ignore/export-subst，归档内容可能与检出不同。结果只描述这些提交和这个 tokei 版本，不代表之后的分支、代码质量、性能或 GitHub Linguist 的字节占比。九月试点单独保留，未被覆盖。

### 下载与引用

每条 JSONL 记录包含完整 API 报告、报告 ID、完整 commit SHA、所选选项、实际生效的 countingPolicy、仓库属性状态与移除数量、引擎版本、generatedAt、collectedAt、结果、耗时和采集脚本的 SHA-256。引用结果时请保留这个带版本的文件；在线保存的报告可能过期。

[下载全部 50 份原始报告（JSONL）](https://octocounts.com/research/filtering-effects-2026-10-27.jsonl) · [归档的采集脚本与共享 CLI 客户端](https://octocounts.com/research/filtering-effects-2026-10-27-source.json)（含源文件哈希）。

数据集 SHA-256：`03dc0f9f6a0896bad5cb2bb25edd0ffcd7f067ce777b7fe2847d06488339ba34`

引用格式：OctoCounts, “How Filtering Changes SLOC Counts: 10-Repository Study”, October 27, 2026, tokei-14.0.0。请注明仓库、完整 commit SHA 和配置名称，并链接本节与带版本的数据集。

可直接复制的 BibTeX：

```
@dataset{octocounts2026filtering,
  author    = {{OctoCounts}},
  title     = {How Filtering Changes SLOC Counts: 10-Repository Study},
  year      = {2026},
  month     = oct,
  date      = {2026-10-27},
  publisher = {OctoCounts},
  url       = {https://octocounts.com/research\#cross-language-2026-10-27},
  note      = {50 SLOC counts across 10 repositories at one pinned commit each, collected with tokei-14.0.0. Dataset SHA-256: 03dc0f9f6a0896bad5cb2bb25edd0ffcd7f067ce777b7fe2847d06488339ba34}
}
```

## 历史两仓库试点（2026 年 9 月 8 日）

这是 OctoCounts 的原创研究。全部试点数据由 OctoCounts 于 2026-09-08 从公开 GitHub 仓库采集，引擎为 tokei-12.1。引用这些数字请注明 OctoCounts 并链接 [octocounts.com/research](https://octocounts.com/research)。

### 研究问题

对同一仓库的同一提交，OctoCounts 的分析选项（排除测试、文档或生成文件）会使报告行数改变多少？这对比较报告意味着什么？

只有两边使用相同配置时，SLOC 比较才成立。新报告会记录已知的实际生效规则，较早的报告可能没有这项元数据。本试点记录了所选选项，但早于现在的生效策略记录，因此无法做到完全复现。

### 方法

试点抽取 OctoCounts 语料中已有的两个公开仓库：[react/react](https://octocounts.com/github/react/react)（按其原路径 `facebook/react` 统计，仓库之后迁移了组织）和 [vitejs/vite](https://octocounts.com/github/vitejs/vite)，每个在四种配置下统计：试点基线（包含文档、测试和生成文件）、`exclude-tests`、`exclude-docs` 和 `exclude-generated`。共 2 个仓库 × 4 种配置 = 8 次运行，均记录于 2026-09-08。

两项设计保证差值来自配置而不是代码漂移：

- **固定提交。**基线配置先运行并记录解析出的 commit SHA，其他配置都把 `refName` 固定到该 SHA。每个仓库的四次运行因此统计完全相同的源码：react 为 `9b7a0d4029ee`，Vite 为 `e6f6b3e31192`。
- **有界执行。**请求依次执行（并发 1），不强制刷新，每个请求最多重试一次（实际未用到）。每次运行记录仓库、提交、配置、耗时和返回合计；失败也会记录，不会丢弃。

### 主要发现

| 代码行 | 全部包含基线 | 排除测试 | 排除文档 | 排除生成文件 |
| --- | ---: | ---: | ---: | ---: |
| react/react @ `9b7a0d4029ee` | 696,459 | 364,248 (−47.7%) | 696,459 (0) | 696,459 (0) |
| vitejs/vite @ `e6f6b3e31192` | 112,297 | 82,439 (−26.6%) | 110,808 (−1.3%) | 112,297 (0) |


1. **在两个样本中，排除测试是影响最大的过滤项。**它移除了 26–48% 的代码行。把含测试与不含测试的数字混在一起比较是不成立的。
2. **排除文档几乎没有变化**：react 为 0，Vite 为 −1.3%。过滤的路径和扩展名规则在这两棵源码树里几乎没有匹配到内容。差值为零反映的是规则覆盖范围，并不证明仓库没有文档。
3. **排除生成文件没有匹配到任何内容**。同样的提醒适用：测到的是规则匹配到哪些目录，不是生成代码的实际情况。

测量工具本身工作正常：固定提交、单次计时和合计都有记录，每次运行使用 tokei-12.1，每个请求耗时 1,254–1,842 毫秒（合计约 13 秒），8 次请求零失败零重试。

### 局限

- 样本非随机且 n=2：只是两个 JavaScript/TypeScript 工具类仓库，无法据此对开源项目整体下结论。
- 过滤基于路径和扩展名的启发式规则。“生成文件”和“文档”的划分不可能完美，测得的差值受该启发式限制，而非以实际情况为准。
- 只有一个引擎版本（tokei-12.1）和一个采集日期（2026-09-08）：结果只描述这些提交上的这些仓库。新报告使用的引擎和过滤规则见[统计方法](https://octocounts.com/zh/docs/methodology)。

### 试点之后

上面的 10 月 27 日研究把样本扩大到十个仓库，并归档了完整的 tokei-14.0.0 报告。那是另一组测量，本试点的历史数据保持不变。

### 数据

完整试点数据以换行分隔 JSON 发布，每行一次运行（共 8 行）：[pilot-samples.jsonl](https://octocounts.com/research/pilot-samples.jsonl)。每行包含仓库、配置选项、固定的 commit SHA、采集时间、结果、耗时、引擎版本（`tokei-12.1`）和完整合计（文件、总行数、代码、注释、空白）。这是 OctoCounts 采集的原始数据；使用时请注明来源并链接 [octocounts.com/research](https://octocounts.com/research)。

### 相关阅读

- [OctoCounts 统计方法](https://octocounts.com/zh/docs/methodology)
- [react/react SLOC 报告](https://octocounts.com/github/react/react)与 [vitejs/vite SLOC 报告](https://octocounts.com/github/vitejs/vite)
- [并排比较两个仓库](https://octocounts.com/compare)
- [OctoCounts 公开增长数据](https://octocounts.com/stats)
- [编辑与更正政策](https://octocounts.com/zh/about#editorial-policy)

[English](https://octocounts.com/research)
