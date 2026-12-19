# 大型开源代码库有多少行代码？实测汇总

更新于 2026-12-20 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

本页收录的两份带日期实测数据集均以 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可公开发布；OctoCounts 源代码仍采用 MIT 许可。

规范页面：https://octocounts.com/zh/docs/largest-codebases

## 2026 年 11 月实测归档

在 2026-11-19 归档的八个公开仓库中，Linux 内核的代码行数最多（32,874,442 行），其次是 Firefox（24,785,548 行）。所有报告均使用 `tokei 15.0.0`，并应用规范的测试、文档和生成目录排除规则。每份 JSON 下载文件都保留了完整提交 SHA、报告 ID、引擎版本、统计数值与实际生效的过滤规则。

| 仓库 | 代码行 | 总行数 | 文件数 | 测量日期（UTC） | 归档报告 |
| --- | ---: | ---: | ---: | --- | --- |
| torvalds/linux | 32,874,442 | 43,225,049 | 90,082 | 2026-11-18 | [4405c18c95d2 JSON](https://octocounts.com/research/largest-codebases-2026-11-19/torvalds--linux.json) |
| mozilla-firefox/firefox | 24,785,548 | 35,510,054 | 141,084 | 2026-11-19 | [615217b20e60 JSON](https://octocounts.com/research/largest-codebases-2026-11-19/mozilla-firefox--firefox.json) |
| llvm/llvm-project | 8,450,443 | 11,746,025 | 37,957 | 2026-11-19 | [bdb0780cba67 JSON](https://octocounts.com/research/largest-codebases-2026-11-19/llvm--llvm-project.json) |
| tensorflow/tensorflow | 5,321,972 | 7,057,944 | 24,620 | 2026-11-19 | [525639d3073e JSON](https://octocounts.com/research/largest-codebases-2026-11-19/tensorflow--tensorflow.json) |
| godotengine/godot | 4,237,947 | 5,955,195 | 11,441 | 2026-11-18 | [b070e63b161a JSON](https://octocounts.com/research/largest-codebases-2026-11-19/godotengine--godot.json) |
| kubernetes/kubernetes | 4,053,589 | 5,034,325 | 15,288 | 2026-11-19 | [9a2fac740d0b JSON](https://octocounts.com/research/largest-codebases-2026-11-19/kubernetes--kubernetes.json) |
| postgres/postgres | 1,637,547 | 2,941,781 | 4,145 | 2026-11-19 | [2c077c7d602d JSON](https://octocounts.com/research/largest-codebases-2026-11-19/postgres--postgres.json) |
| git/git | 1,159,073 | 1,625,723 | 3,575 | 2026-11-16 | [e1ec09b23c8e JSON](https://octocounts.com/research/largest-codebases-2026-11-19/git--git.json) |

## 2026 年 10 月历史数据

以下数据由 OctoCounts 使用 `tokei 14.0.0` 在默认分支固定提交上测得（排除测试、文档与生成目录）。历史表格保留了当时的提交前缀和日期；点击仓库链接会打开实时报告，数值可能随新提交变化。也可以下载[10 月历史表格 JSON](https://octocounts.com/research/largest-codebases-2026-10-15.json)（注意：该早期导出未包含原始报告 ID 和完整生效规则）。

| 仓库 | 代码行 | 总行数 | 文件数 | 占比最高语言（占代码行） | 测量日期与提交 |
| --- | ---: | ---: | ---: | --- | --- |
| [torvalds/linux](https://octocounts.com/github/torvalds/linux) | 32,360,324 | 42,580,025 | 89,182 | C (60.8%) | 2026-10-14 @ `4056b3c9d3c9` |
| [mozilla-firefox/firefox](https://octocounts.com/github/mozilla-firefox/firefox) | 24,586,522 | 35,250,721 | 140,115 | C++ (22.8%) | 2026-10-14 @ `3934f7874da5` |
| [llvm/llvm-project](https://octocounts.com/github/llvm/llvm-project) | 8,307,824 | 11,548,761 | 37,002 | C++ (67.2%) | 2026-10-14 @ `5ef967a9c367` |
| [tensorflow/tensorflow](https://octocounts.com/github/tensorflow/tensorflow) | 5,130,571 | 6,835,039 | 24,256 | C++ (56.2%) | 2026-10-14 @ `7bef9ab9883d` |
| [godotengine/godot](https://octocounts.com/github/godotengine/godot) | 4,120,690 | 5,787,909 | 11,416 | C++ (34.5%) | 2026-10-14 @ `5ec712e220b7` |
| [kubernetes/kubernetes](https://octocounts.com/github/kubernetes/kubernetes) | 3,901,619 | 4,848,892 | 14,992 | Go (65.9%) | 2026-10-14 @ `633270dea2b1` |
| [postgres/postgres](https://octocounts.com/github/postgres/postgres) | 1,631,788 | 2,930,756 | 4,132 | C (59.4%) | 2026-10-14 @ `eab68b1be6aa` |
| [git/git](https://octocounts.com/github/git/git) | 1,148,625 | 1,613,277 | 3,554 | PO File (31.0%)* | 2026-10-10 @ `a018953688f1` |

\* `git/git` 中占比最高的“语言”是翻译目录（`.po` 文件），说明 SLOC 工具会忠实统计解析器识别到的文本格式；按编程语言看，C 仍是最大组成部分。

## 常见问题

### Linux 内核有多少行代码？

在提交 4405c18c95d2 下，Linux 内核共包含 90,082 个文件、43,225,049 总行数，其中代码行 32,874,442 行。OctoCounts 于 2026-11-18 使用 tokei 15.0.0 按规范规则排除测试、文档和生成目录后测得该数值。

### Firefox 有多少行代码？

在提交 615217b20e60 下，Firefox 共包含 141,084 个文件、35,510,054 总行数，其中代码行 24,785,548 行。OctoCounts 于 2026-11-19 使用 tokei 15.0.0 按规范规则排除测试、文档和生成目录后测得该数值。

### 史上最大的代码库是哪个？

没有可验证的唯一答案。“最大”取决于统计范围（是否只算代码行、是否包含注释与空白、是否包含生成代码或第三方依赖），而许多超大型系统（汽车电子平台、电信交换机、大型闭源 SaaS 单体仓库）并不公开。在公开 GitHub 仓库中，Linux 内核是最常被引用的大型项目。想查看 OctoCounts 持续更新的实测大型仓库排名，请参阅[巨型仓库榜单（Hall of Monoliths）](https://octocounts.com/hall-of-monoliths)。

### 为什么不同网站给出的同一仓库行数不一致？

比较行数时必须记录四个要素：工具（wc -l 计算全部换行，而 cloc、tokei、scc 会按各自的语言数据库拆分代码、注释和空白）、选项（过滤规则会显著改变总量）、提交（默认分支每天变化，不写 SHA 无法固定对象）和日期。因此可引用的写法是：工具 + 版本 + 选项 + 提交 + 日期。

### 代码行数越多说明质量越差吗？

不是。在 2026 年 11 月的实测中，PostgreSQL 平均每个文件有 395 行代码，注释占总行数的 30.4%；Kubernetes 平均每个文件 265 行代码，代码占比 80.5%；Linux 内核平均每个文件 365 行代码。规模只是规划、预算和审计前的参考输入，不是对工程质量的评判。

## 数据许可与引用

2026 年 11 月实测归档（`tokei 15.0.0`，含完整提交 SHA 与生效规则）与 2026 年 10 月历史表格（`tokei 14.0.0`）均以 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 发布。2026 年 11 月数据集 BibTeX 引用如下：

```
@dataset{octocounts2026largest,
  author    = {{OctoCounts}},
  title     = {November 2026 line counts of eight public codebases},
  year      = {2026},
  month     = nov,
  date      = {2026-11-19},
  publisher = {OctoCounts},
  license   = {CC-BY-4.0},
  url       = {https://octocounts.com/docs/largest-codebases\#november-2026},
  note      = {Eight public GitHub repositories measured at pinned commits with tokei 15.0.0 under canonical directory exclusions; JSON reports include full commit SHAs and effective counting rules.}
}
```

## 相关页面

- [Hall of Monoliths：持续更新的大型仓库榜单](https://octocounts.com/hall-of-monoliths)
- [tokei vs cloc vs scc 对比](https://octocounts.com/zh/docs/tokei-vs-cloc-vs-scc)
- [OctoCounts 统计方法与规则](https://octocounts.com/zh/docs/methodology)
- [10 仓库过滤规则实测研究（英文）](https://octocounts.com/research)
- [GitHub 仓库 Token 估算指南](https://octocounts.com/zh/docs/github-token-counter)
- [代码库成本估算器（COCOMO）](https://octocounts.com/zh/docs/codebase-cost-estimator)
- [常见问题](https://octocounts.com/zh/docs/faq)
- [English version（英文）](https://octocounts.com/docs/largest-codebases)
