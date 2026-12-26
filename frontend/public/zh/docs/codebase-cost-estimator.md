# 代码库成本估算器（COCOMO）

更新于 2026-12-26 · 维护者：[huanglizhuo](https://github.com/huanglizhuo)

估算代码库的参考开发成本，应先测量源代码规模，再套用明确的工作量模型与人力费率假设。本文使用 Basic COCOMO 的有机模式（organic mode）公式：工作量（人月）等于 2.4 乘以千行代码数（KLOC）的 1.05 次方。将该工作量乘以团队的综合月度人力成本，即可得到示意成本。例如，100,000 行统计代码对应约 302 人月；若按每人月 $12,500 计算，模型输出约 $3.78M。这既不是外包报价，也不是项目市场估值或真实历史支出。团队经验、架构设计、复用程度、需求变更、工具链和长期维护都会显著改变实际成本。使用 [OctoCounts 分析器](https://octocounts.com/zh)测量公开 GitHub 仓库后，请用你自己的费率替换示例假设。

> 该模型仅根据代码规模估算理论工作量，**不衡量**软件质量、商业价值或项目实际历史花费。

规范页面：https://octocounts.com/zh/docs/codebase-cost-estimator

在 https://octocounts.com/ 粘贴 GitHub 仓库地址即可统计代码行数。

## 如何计算估算结果

1. 将公开 GitHub 仓库 URL 粘贴到 [OctoCounts 分析器](https://octocounts.com/zh)，记录报告中的代码行数。
2. 将代码行数换算为千行代码数：`KLOC = 代码行数 / 1,000`。
3. 计算 Basic COCOMO 有机模式工作量：`E = 2.4 × KLOC^1.05`（人月）。
4. 选定综合月度人力费率 `R`（按需包含薪资、福利、管理分摊及外包成本）。
5. 计算示意成本：`成本 = E × R`。展示结果时请一并注明所用模型与费率假设。

```
工作量（人月） = 2.4 × (代码行数 / 1,000)^1.05
示意成本       = 工作量 × 每人月综合人力成本
```

以 100,000 行为例：`2.4 × 100^1.05 ≈ 302` 人月，`302 × $12,500 ≈ $3.78M`。四舍五入可能导致展示值略有差异。如需评估两个候选依赖，可先使用[仓库对比工具](https://octocounts.com/compare)，再用相同假设套用公式。

## 可选：工期与平均团队规模模型

Basic COCOMO 还提供了有机模式的开发周期公式：`T = 2.5 × E^0.38`（日历月）。平均人数为 `E / T`。这些数字属于模型推演结果，不是招聘计划或交付承诺；真实工程工作无法无限并行拆分，需求演进与发布约束往往才是工期瓶颈。

## 真实公开仓库示例

下表输入值来自 OctoCounts 在规范公开选项下测得的代码行数（默认排除文档、测试和生成目录）。React、Vue、Vite 和 Linux 测量于 2026-12-07；Kubernetes 测量于 2026-11-24。成本列采用示意费率：年薪 $150,000（每人月 $12,500），结果经四舍五入展示，不代表项目实际支出。

| 仓库 | 代码行数 | 模型工作量 | 示意成本 |
| --- | ---: | ---: | ---: |
| [react/react](https://octocounts.com/github/react/react) | 367,003 | 1,183 人月 | $14.79M |
| [vuejs/core](https://octocounts.com/github/vuejs/core) | 61,603 | 182 人月 | $2.27M |
| [vitejs/vite](https://octocounts.com/github/vitejs/vite) | 84,659 | 254 人月 | $3.17M |
| [torvalds/linux](https://octocounts.com/github/torvalds/linux) | 32,913,553 | 132,879 人月 | $1.66B |
| [kubernetes/kubernetes](https://octocounts.com/github/kubernetes/kubernetes) | 4,080,874 | 14,842 人月 | $185.55M |

这些长期演进的大型项目恰恰说明，为什么不能把公式输出当成真实历史成本：快照统计包含了单一过滤规则下累积多年的代码，排除了其他类型工作，也完全无法反映志愿者投入、企业赞助、代码复用或贡献者分布。

## 假设与局限

- **有机模式本身是假设：**Basic COCOMO 系数源自特定历史数据集，并不适用于所有现代团队或仓库类型。
- **代码行数只是输入，不等同于产出效率：**生成代码、第三方依赖、冗长格式和重构都会改变行数，却未必对应等比例的工作量变化。
- **过滤规则影响结果：**OctoCounts 规范报告默认排除文档、测试和生成目录；采用不同统计范围会得到不同估算。
- **人力费率差异显著：**地区、用工结构、资历和管理成本对总价的影响，往往大于小幅的代码规模差异。
- **未包含维护成本：**该公式不包含后续缺陷修复、安全响应、基础设施、技术支持或持续迭代投入。

如需更稳健的规划区间，建议用多组费率和工作量场景测算，同时审视仓库的语言与依赖结构，并结合团队过往已完成项目进行校准。

## 常见问题

### 10 万行代码的项目要花多少钱？

按基础 COCOMO 有机模式约为 302 人月；以每人月 12,500 美元计，约 378 万美元。这是给定假设下的模型结果，不是报价。

### 应该输入代码行还是总行数？

代码行。本指南的 KLOC 输入不含注释行和空白行，用总行数会抬高估算值。

### 估算结果是项目实际花费吗？

不是。它是由代码规模推算的假设工作量，不反映实际支出、志愿者投入、复用代码或市场价值。

### 人工费率应该用多少？

用你自己团队的完全成本月费率。本页的 12,500 美元（每年 15 万美元）只是示例。

## 相关页面

- [OctoCounts 中文首页：分析公开 GitHub 仓库](https://octocounts.com/zh)
- [并排对比两个代码库](https://octocounts.com/compare)
- [GitHub 仓库 Token 估算指南](https://octocounts.com/zh/docs/github-token-counter)
- [OctoCounts 统计方法与规则](https://octocounts.com/zh/docs/methodology)
- [大型开源代码库实测行数](https://octocounts.com/zh/docs/largest-codebases)
- [SLOC 统计工具对比](https://octocounts.com/zh/docs/best-sloc-counter-tools)
- [常见问题](https://octocounts.com/zh/docs/faq)
- [English version（英文）](https://octocounts.com/docs/codebase-cost-estimator)
