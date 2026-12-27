# OctoCounts 代码行数统计方法与规则

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

OctoCounts 将公开 GitHub 仓库的分支、标签或提交解析为确定的提交 SHA，下载对应源码归档，再使用 [blood-tokei](https://github.com/huanglizhuo/blood-tokei) 按语言统计文件、代码行、注释行和空白行。缓存键包含仓库、提交 SHA、引擎版本及分析选项。复现或比较结果时，必须同时保留输入版本和实际统计规则。

规范页面：https://octocounts.com/zh/docs/methodology

[中文首页](https://octocounts.com/zh) · [SLOC 使用指南](https://octocounts.com/zh/docs/github-sloc-counter) · [English version](https://octocounts.com/docs/methodology) · [Markdown 版本](https://octocounts.com/zh/docs/methodology.md)

## SLOC 与总行数的定义

SLOC 是源代码行数，用于描述源码规模。OctoCounts 将代码、注释和空白分别统计，总行数等于三者相加。代码行由语言解析规则识别，不等于可执行语句数，也不能直接衡量代码质量、生产力或开发投入。

## 统计流程

1. 校验地址：只接受公开 `github.com` 仓库。
2. 解析版本：将所选分支、标签或提交解析为确定的提交 SHA。
3. 下载归档：获取该提交的源码树，不克隆完整 Git 历史。
4. 解压和过滤：在临时目录解压，应用目录及其他有效过滤规则。
5. 运行 blood-tokei：识别语言与支持的文件类型，计算文件、代码、注释和空白。
6. 保存结果：按仓库、提交、引擎版本和选项缓存报告。

OctoCounts 使用 blood-tokei（`bokei` 0.2.0）统计，它是沿用 tokei 15.0.0 规则并新增语言的重写版本。版本及校验和锁定在 `backend/install-bokei.sh` 中（2026-12-26 由 tokei 15.0.0 更换）。引擎版本参与缓存键，因此升级后新请求不会复用旧引擎版本的缓存计数。报告里的版本号只在计数规则变化时更新：0.2.0 与 0.1.0 计数完全相同，因此报告仍写 bokei-0.1.0。与 tokei 15.0.0 相比，它还能识别 diff/patch 文件、通用配置文件以及文档中的 `diff` 代码块等。历史报告应按自身记录的版本解读。

## 同一提交上的 tokei 15.0.0 与 bokei 0.1.0

2026-12-26 在相同目录排除规则下实测。五个仓库的代码行、文件数和空白行完全一致，每种语言也一致。唯一差异是 Markdown 注释行：bokei 在 express 上少 4 行，在 vuejs/core 上少 10 行。

| 仓库 | 提交 | tokei 15.0.0：代码 / 注释 / 秒 | bokei 0.1.0：代码 / 注释 / 秒 |
| --- | --- | --- | --- |
| pallets/flask 3.1.0 | ab8149664182 | 9,920 / 1,219 / 0.036 | 9,920 / 1,219 / 0.023 |
| expressjs/express v5.1.0 | cd7d4397c398 | 2,633 / 5,901 / 0.024 | 2,633 / 5,897 / 0.014 |
| BurntSushi/ripgrep 14.1.1 | 4649aa970061 | 34,543 / 6,131 / 0.021 | 34,543 / 6,131 / 0.015 |
| vuejs/core v3.5.13 | 6eb29d345aa7 | 58,367 / 11,272 / 0.017 | 58,367 / 11,262 / 0.016 |
| django/django 5.2 | 9e7cc2b628fe | 392,748 / 44,777 / 0.159 | 392,748 / 44,777 / 0.117 |

两个引擎都把 Django 编译后的 .mo 翻译文件识别为 Modelica（1,226 个文件、22,104 行代码），而 Django 并不是用 Modelica 编写的。机器配置、命令和耗时见[原始 JSON](https://octocounts.com/research/engine-comparison-2026-12-26.json)。

## 缓存键与复现条件

缓存键包含仓库提供方、所有者、仓库名、提交 SHA、引擎版本和实际分析选项。在缓存仍可用时，对同一提交和同一组选项的重复请求可复用报告。分支和标签可能移动；记录 ref 名称不能替代记录提交 SHA。

报告的 countingPolicy 记录生效的包含开关、排除目录、忽略语言及仓库声明模式。缺少此元数据的旧报告应显示规则未知。比较前还需核对策略版本和 引擎版本，不能将未知规则当作兼容。

## 默认排除的目录

OctoCounts 的所有入口默认使用同一统计口径：除非调用方显式开启，否则默认排除文档、测试和生成文件目录。网页应用、README 徽章与嵌入卡片、CLI、MCP server、GitHub Action 以及所有公开报告页都从这一口径开始。排除按目录名进行：源码树中任何位置出现的同名目录都会被跳过。默认口径的报告排除：

```
.cache
.generated
.git
.next
__tests__
build
dist
doc
docs
documentation
fixtures
gen
generated
node_modules
target
test
tests
vendor
```

其中依赖、构建和版本控制目录（.cache、.git、.next、build、dist、node_modules、target、vendor）始终跳过。其余目录名来自三个包含开关（includeDocs、includeTests、includeGenerated），它们默认关闭；打开其中一个会统计整个仓库中对应的类别，并生成单独的保存结果。这条规则是统计范围，不是纯度保证：这些目录之外的文件仍会被统计，包括根目录的 README.md、JSON 锁文件，以及源码文件内的 #[cfg(test)] 模块。每份报告的“统计规则”区块列出它实际排除的目录。

目录排除按完整、区分大小写的路径分量匹配，不支持 glob 通配符。blood-tokei 还会应用自身的语言识别、隐藏文件和忽略文件遍历规则。仅源码模式始终排除文档、测试和生成目录，即使某个开关要求包含它们；具体分析范围应以报告中的实际规则为准。

## 可选的 .gitattributes 声明过滤

仓库声明过滤默认关闭。启用 respectGitattributes 后，服务会读取 linguist-generated 与 linguist-vendored 声明。标记为生成的文件通常被排除，只有 includeGenerated 开启时才允许保留；仅源码模式仍会排除它们。声明模式开启时，被标记为 vendored 的文件会被排除。

Git check-attr 负责处理嵌套优先级、宏、引号路径以及 unset 或 unspecified 覆盖。只有设为 set 或 true 的属性触发排除。硬性目录排除先执行，不能被声明覆盖。服务端和用户级 Git 配置、属性被隔离；这个功能不运行 GitHub Linguist 的启发式识别，也不改变 blood-tokei 的语言分类器。

报告区分声明过滤关闭、已启用但解压后的源码树中未发现声明，以及已应用声明的状态。移除数量指解压文件数，不一定都是 blood-tokei 本来会计入的源码文件。声明过滤有 30 秒期限和累计 8 MiB 声明大小限制；无效声明或过滤错误会明确使分析失败。

## 如何比较报告和版本差异？

比较和差异工具会检查策略版本、引擎版本以及实际生效的规则。相同的声明模式仍会应用各仓库自己的声明，因此跨仓库比较也需要理解各自的内容范围。

版本差异表示两个已统计源码树的净变化：head 减去 base。这不是 Git diff 的新增行或删除行。百分比以 base 为基数；base 为零且 head 为正数时显示新增。不要用净行数变化直接推断开发者工作量。

## 固定分享与实时分享

固定分享使用已保存的 reportId、提交 SHA 和选项。报告、徽章及嵌入卡片读取同一份已保存计数，固定比较链接引用双方的报告。缺失的固定报告显示不可用，不会静默重算成新的数值。

保存结果仍受缓存清理或替换影响。需要长期保存时，请导出 JSON 或文本。实时模式使用公开标准选项跟随选定 ref；分支或标签移动后数值可能变化，不同入口的缓存刷新互相独立。

## 报告指标

- 文件数（Files）：blood-tokei 识别为源码或支持的文本格式的文件数。
- 总行数（Total lines）：代码行、注释行与空白行之和。
- 代码行（Code lines）：语言解析器识别出的代码行。
- 注释行（Comments）：按对应语言规则识别的行注释和块注释。
- 空白行（Blanks）：只含空白字符的行。
- 语言（Languages）：识别出的编程语言和文件类型，按代码行数排序。

## 已知限制

- 在线服务仅分析公开 GitHub 仓库；不分析私有代码，也不接受源码上传。
- 结果反映单次提交的源码归档，不反映完整历史。
- 依赖、构建、文档、测试和生成文件目录默认排除，调用方可以按类别重新开启；排除按规则进行，这些目录之外的文件仍会被统计。
- 语言与文件分类遵循 blood-tokei 的规则，不能直接等同于 GitHub 语言条的字节占比。
- 空仓库、不可用仓库、私有仓库或过大的仓库可能分析失败。

[过滤选项试点研究](https://octocounts.com/zh/research) 提供了真实仓库的示例。该研究使用的引擎版本和采集时间以研究页为准，不能当作当前生产版本已复测的结果。

## 推荐的引用方式

```
截至 {日期}，{owner}/{repo} 在提交 {sha} 下有 {文件数} 个文件，
共 {总行数} 行：{代码行} 行代码、{注释行} 行注释、{空白行} 行空白，
覆盖 {语言数} 种语言或文件类型。
统计工具：OctoCounts / {版本}；实际规则：{countingPolicy}。
固定报告：{带 reportId 的报告链接}。
```

报告页面提供生成的引用文本。为了准确复现，引用时应附上提交、时间、引擎版本和规则，并保留导出副本。规范仓库链接跟随公开缓存报告，不应当作永久固定数值的凭证。

## 常见问题

### OctoCounts 如何统计代码行数？

它把公开 GitHub 仓库的 ref 解析为提交 SHA，下载该提交的源码归档，解压并应用过滤规则后运行 blood-tokei，再按仓库、提交、引擎版本及选项保存统计结果。

### 为什么使用源码归档而不是 git clone？

归档包含单个提交的源码树，不必传输完整 Git 历史。这样计数输入可以固定到一个提交，但仍需要下载和解析该源码树。

### OctoCounts 的结果是否准确？

报告表示下载到的源码归档在指定引擎和有效规则下的计数，不包含被过滤文件、不可用源码或完整 Git 历史。不同提交、引擎版本或过滤规则的结果可能不同，比较和引用时必须说明这些条件。

### 排除测试目录对行数影响有多大？

在 2026-10-27 的 10 个仓库研究中，同一提交排除测试目录后，代码行减少 0% 至 84.3%：Alamofire 和 gin 为 0%，express 为 84.3%。研究的基准口径包含文档、测试和生成目录（不是默认口径），引擎为 tokei 14.0.0。[研究与原始报告](https://octocounts.com/zh/research#cross-language-2026-10-27)。

## 相关资源

- [中文首页：分析公开仓库](https://octocounts.com/zh)
- [GitHub 代码行数统计使用指南](https://octocounts.com/zh/docs/github-sloc-counter)
- [常见问题](https://octocounts.com/zh/docs/faq)
- [SLOC 统计工具对比](https://octocounts.com/zh/docs/best-sloc-counter-tools)
- [tokei vs cloc vs scc 对比](https://octocounts.com/zh/docs/tokei-vs-cloc-vs-scc)
- [大型开源代码库实测行数](https://octocounts.com/zh/docs/largest-codebases)
- [OctoCounts API 文档](https://octocounts.com/zh/docs/api)
- [OctoCounts CLI 指南](https://octocounts.com/zh/docs/cli)
- [MCP server 指南](https://octocounts.com/zh/docs/mcp-server)
- [GitHub Action 指南](https://octocounts.com/zh/docs/github-action)
- [GitHub 仓库 Token 估算指南](https://octocounts.com/zh/docs/github-token-counter)
- [代码库成本估算器（COCOMO）](https://octocounts.com/zh/docs/codebase-cost-estimator)
- [English version（英文）](https://octocounts.com/docs/methodology)
- [项目源码](https://github.com/huanglizhuo/OctoCounts)
