# SLOC 术语表

更新于 2026-12-31 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

OctoCounts 是免费的公开 GitHub 仓库代码行数（SLOC）统计工具，本术语表解释它的报告中使用的术语。所有计数都来自 [blood-tokei](https://github.com/huanglizhuo/blood-tokei)——一个用 Rust 编写、沿用 tokei 15.0.0 规则的开源代码行数统计引擎，针对某个固定提交的源码归档运行；每份报告都按语言分别列出代码行、注释行和空白行，使总数可以对账。

> 源代码行数相关术语的准确定义，以及每个术语在 OctoCounts 报告中的体现。OctoCounts 使用 [blood-tokei](https://github.com/huanglizhuo/blood-tokei) 在固定提交上统计公开 GitHub 仓库；完整统计规则见[计数方法](https://octocounts.com/zh/docs/methodology)。

规范页面：https://octocounts.com/zh/docs/glossary

## SLOC

SLOC（Source Lines of Code，源代码行数）是通过统计程序源文件中的行数来衡量软件规模的指标。由于原始行数混合了性质很不相同的内容，SLOC 报告通常会区分代码行、注释行和空白行；不加限定地说“代码行数”时，一般只指代码行。语言语法和工具规则都会影响总数，所以只有写明统计规则，不同项目的 SLOC 才可比较。OctoCounts 对每个仓库和每种语言分别报告代码、注释和空白行，让两份报告可以直接对比。

## 物理 SLOC 与逻辑 SLOC

物理 SLOC 统计源文件中的原始文本行，逻辑 SLOC 统计的是可执行语句而不是行。一条逻辑语句可能跨多个物理行，一个物理行也可能包含多条语句，因此在排版自由度高的语言中两者差异最大。物理 SLOC 计算成本更低，在不同工具间也更容易复现，所以多数统计工具默认采用它。OctoCounts 报告物理行数，并由 blood-tokei 划分为代码、注释和空白行。

## 代码行

代码行是包含可执行语句或声明的源代码行，不包括注释和空白行。人们说“代码行数”时通常指的就是它，它也是衡量代码库规模最有用的单一指标。哪些行算作代码取决于语言解析规则，因此在 docstring、注释后的行内代码等边界情况上，不同工具的结果可能略有差异。在 OctoCounts 报告中它对应 `code` 列，按语言和全仓库分别计算。

## 注释行

注释行是只包含供人阅读的说明文字的源代码行，按各语言的注释语法识别。单行注释和块注释都计入；代码后带尾部注释的混合行，多数工具归为代码行。注释量更多反映文档习惯而非程序规模，最好与代码行一起看，不要单独解读。OctoCounts 为每种语言单独列出注释列，并可通过 `type=comments` 徽章展示。

## 空白行

空白行是只含空白字符、不带任何代码或注释内容的源代码行。它们纯粹用于视觉分隔，因此在文件中的占比更多体现排版风格，而不是软件本身。空白行在算术上仍然重要：总行数等于代码行、注释行与空白行之和，省略空白行的报告会低估文件大小。OctoCounts 明确列出空白行，使总数始终能对账。

## 注释比例

注释比例是注释行在代码库中所占的份额，通常表示为注释行数除以总行数。它可以粗略反映文档密度，但大量自动生成的注释或许可证头部会把它抬高。代码占比是代码行数除以总行数；它并不是注释比例的补数，因为空白行在总数中占第三部分。OctoCounts 的 `type=ratio` 徽章显示的是代码占比，即代码行占仓库总行数的百分比。

## tokei

tokei 是用 Rust 编写的开源代码统计工具，可统计多种编程语言的文件数、总行数、代码行、注释行和空白行。它按各语言的专门规则给每一行分类，并并行处理目录。由于每个版本的统计规则明确且稳定，固定工具版本即可复现结果。OctoCounts 在固定提交解压后的源码归档上运行 blood-tokei（一个沿用 tokei 15.0.0 规则并新增语言的重写版本），并把引擎版本写入每份报告的缓存键。

## cloc

[cloc](https://github.com/AlDanial/cloc)（Count Lines of Code）是用 Perl 编写的开源命令行工具，可统计多种编程语言源码中的空白行、注释行和物理行。它发布于 2006 年，是历史最久的命令行统计工具之一，常被用作交叉核对代码统计结果的基准。和 tokei 一样，它按各语言的规则给行分类，因此在有歧义的行上，数字可能与其他工具略有差异。OctoCounts 使用 blood-tokei 而不是 cloc，但两者报告的指标一一对应，所以对同一份源码运行 cloc 是合理的交叉验证。

## scc

[scc](https://github.com/boyter/scc)（Sloc Cloc and Code）是用 Go 编写的开源代码统计工具，除代码行、注释行和空白行外，还报告复杂度和 COCOMO 风格的成本估算。它在原始行数之上增加了派生指标，其成本和工作量数字来自对实测 SLOC 套用类似 COCOMO 的模型。OctoCounts 只报告行数；需要成本估算数字时，可以参考 scc 这类工具。

## COCOMO

COCOMO（Constructive Cost Model，构造性成本模型）是 Barry Boehm 于 1981 年发表的软件成本估算模型，根据估计的源代码行数预测开发工作量、工期和成本。基本模型采用形如 工作量 = a × (KLOC)^b 的公式，其中 KLOC 为千行源代码，常数取决于项目的开发模式。后续版本增加了成本驱动因子乘数，但 SLOC 仍是核心输入。OctoCounts 为公开 GitHub 仓库提供实测的 SLOC 输入，本身不计算 COCOMO 估算值。[代码库成本估算器指南](https://octocounts.com/zh/docs/codebase-cost-estimator)演示了如何把基本 COCOMO 的有机模式公式应用到 OctoCounts 的实测结果上。

## 仓库语言构成

仓库语言构成是按语言列出的表格，展示仓库的文件、代码行、注释和空白行在各个识别出的编程语言之间如何分布。它能看出主要实现语言、辅助语言的存在，以及文档密集的代码位于何处。语言按文件扩展名和内容规则识别，因此除非排除，生成的或 vendored 的文件可能扭曲构成比例。每份 OctoCounts 报告都包含按代码行排序的语言构成，单一语言徽章可通过 `lang` 查询参数获取。

## SLOC 增量

SLOC 增量（SLOC delta）是代码库两个版本之间行数的变化，例如一个拉取请求新增或删除的代码行、注释行和空白行。在代码评审中，增量比绝对数量更有信息量，因为它能显示一次改动增加的是代码、注释还是仅仅空白。跨版本比较增量要求两侧用同一工具、同一规则统计。OctoCounts 通过 `/diff` URL 支持版本比较：统计同一仓库的两个 ref，并展示行数的变化。

## 常见问题

### 什么是 SLOC？

SLOC（源代码行数）是通过统计程序源文件中的行数来衡量软件规模的指标。SLOC 报告通常区分代码行、注释行和空白行，只有写明统计规则时，不同项目之间才可比较。

### 物理 SLOC 和逻辑 SLOC 有什么区别？

物理 SLOC 统计源文件中的原始文本行；逻辑 SLOC 统计可执行语句，因此一条逻辑语句可能跨多个物理行。OctoCounts 和 tokei 报告的都是划分为代码、注释和空白的物理行数。

### OctoCounts 用什么工具统计代码行数？

OctoCounts 使用 blood-tokei 统计公开 GitHub 仓库。blood-tokei 是用 Rust 编写的代码统计工具，针对固定提交的源码归档运行。

## 相关页面

- [GitHub SLOC 使用指南](https://octocounts.com/zh/docs/github-sloc-counter)：统计公开仓库的中文总指南。
- [如何统计 GitHub 仓库的代码行数](https://octocounts.com/zh/docs/count-lines-of-code-github)：几种实用方法和确切命令。
- [tokei online](https://octocounts.com/zh/docs/tokei-online)：无需安装即可在公开 GitHub 仓库上运行 tokei。
- [计数方法](https://octocounts.com/zh/docs/methodology)：每份报告背后的完整统计规则。
- [OctoCounts 常见问题](https://octocounts.com/zh/docs/faq)：关于计数、扩展、徽章和 API 的解答。
- [全部指南](https://octocounts.com/zh/docs)：中文文档目录。
- [English version](https://octocounts.com/docs/glossary)
