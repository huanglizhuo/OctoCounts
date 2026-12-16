# OctoCounts SEO、GEO 与性能审查（2026-12-16）

## 范围与方法

审查对象为 `https://octocounts.com`、本仓库前端与 Cloudflare 配置。后端部署仓库 `sloc-infra` 仅用于确认发布链路，本次未修改其文件。

- 主爬虫抽取 44 个首页、文档、工具、集合、语言榜、对比和报告 URL；独立技术复核覆盖另外 24 个内容 URL 与重定向变体。
- 检查 robots、canonical、title、description、H1、Open Graph、Twitter Card、hreflang、JSON-LD、图片属性、sitemap 与重复元数据。
- 检查 27 个静态 FAQ 页面，共 162 个 FAQPage 答案，并核对 HTML、Markdown 与结构化数据。
- Lighthouse 覆盖移动端首页、桌面端首页、移动端报告页和移动端精选对比页。
- 浏览器性能记录覆盖慢速网络与 4 倍 CPU 限速下的 LCP 候选；Playwright 覆盖真实交互与回归场景。
- PageSpeed Insights 公共 API 当日配额为 0，未能取得 CrUX 字段数据；本文性能数值均为实验室数据，不代表真实用户第 75 百分位。

## 评分概览

| 维度 | 审查评分 | 结论 |
| --- | ---: | --- |
| SEO 健康度（修复前） | 92/100 | 技术基础和内容覆盖强，主要问题是 sitemap 日期可信度、少量重定向和元数据长度 |
| GEO 就绪度（修复前） | 81/100 | SSR、Markdown、AI crawler 和原创研究强；FAQ 一致性、中文事实和独立第三方信号是短板 |
| 首页移动性能 | 100/100 | LCP 1.17s、TBT 14ms、CLS 0.00028 |
| 报告页移动性能 | 100/100 | LCP 0.98s、TBT 16ms、CLS 0.00028 |
| 精选对比页移动性能（修复前） | 92/100 | LCP 3.42s，需要改善；TBT 0ms、CLS 0 |
| 可访问性 | 100/100 | 被测首页、报告页和对比页均通过 |

SEO/GEO 评分用于排列改进优先级，不代表搜索排名或实际 AI 引用量。

## 已确认并实施的修复

### 1. 对比页延迟 LCP

浏览器记录显示，SSR 摘要在 684ms 以 68,634px² 成为 LCP；React 接管后因内容宽度增加，在 2,128ms 又以 71,238px² 产生新 LCP。修复内容：

- 统一 SSR 与客户端摘要的 `id` 和内容宽度，避免同一文本成为更大的延迟候选。
- 精选对比页首屏不再建立未使用的 API 预连接，也不预加载首屏不需要的字体和模块。
- 保留完整 SSR、客户端交互、Markdown、Dataset 与 FAQ 内容。

涉及：`frontend/src/pages/marketing.tsx`、`frontend/src/styles/marketing.css`、`frontend/functions/[[path]].js`。

### 2. 报告页折叠下资源延迟

- Growth 动画、历史数据查询和自动播放只在区块距视口 500px 内开始；未滚动到该区域的用户不再支付这部分下载和 CPU 成本。
- 默认 canonical 报告复用 SSR 已携带的报告作为 React Query `initialData`，避免 Growth 再请求同一 `/api/seo/report`。
- 首页统计文案继续 SSR/hydration 一致，但 `/api/stats` 改为真正按视口触发。

涉及：`frontend/src/App.tsx`、`frontend/src/report/Runner.tsx`、`frontend/src/report/GrowthSection.tsx`。

### 3. 重复 Cloudflare RUM

独立 `octocounts.com` Web Analytics 的自动注入与 Pages 自带分析同时开启，实测下载两个相同 beacon（约 10.5KB 传输各一份）并重复发送 RUM 数据。已保留 Pages 分析并关闭独立站点的重复 RUM 注入；历史站点和分析数据未删除。

### 4. FAQ、中文事实与 AI 索引

- 新增 `frontend/scripts/sync-static-faq.mjs`，构建时直接从可见 HTML 生成静态 FAQPage，防止结构化答案再次漂移。
- 补齐英文 FAQ 缺失的问题，并同步 HTML、Markdown 和 JSON-LD 的答案。
- 中文 FAQ 不再把目录过滤误述为“统计反映的是人工编写的源码”，明确这些规则不能证明剩余内容全部由人编写。
- `llms.txt` 与中文版本的三个伪报告链接改为代码格式 URL 模板，并提供真实 React 报告链接。
- 简版 AI 索引收敛为核心入口；完整清单继续由 `llms-full.txt` 承担。
- 分别声明源码 MIT 与公开数据 CC BY 4.0，消除全站内容许可证歧义。

### 5. Sitemap 与重定向

- 语言榜缺少每语言真实修改时间时省略 `lastmod`，不再把全站最新报告日期写给全部 40 个 URL。
- 语言 sitemap 生成少一次无关的报告清单 API 请求。
- `/recent/?page=1` 等组合规范化合并为一次 308。
- `/compare` 的 meta description 从 165 字符缩短到 160 字符以内。

## 审查确认的良好基础

- 抽样内容 URL 均为 200，具备自引用 canonical、单一 H1、独立 title/description、OG/Twitter 和可解析 JSON-LD；未发现重复 title 或 description。
- 首页与主要路由具有真实 SSR/预渲染内容，不依赖爬虫执行 JavaScript；canonical HTML 不随 AI User-Agent 改变。
- robots 明确开放主要搜索、检索、用户触发和训练 crawler，Content Signals 完整。
- 报告和对比页有答案前置段落、有效计数规则、提交、测量日期、来源、Dataset 和可下载数据。
- 研究页具有原始数据、固定提交、工具版本、限制说明、哈希、BibTeX 和数据许可证，是最值得继续推广的 GEO 资产。
- 核心 CSS 内联、字体自托管、图片有尺寸、主要资源缓存策略明确；被测页面可访问性均为 100。
- 未执行 JavaScript 的机会项对首页和报告页的预计节省均为 0ms，因此未做高风险拆包重构。

## 后续建议（按收益排序）

### 高：扩大独立证据与第三方引用

1. 在同一提交、同一源码归档和等价过滤条件下，对 tokei、cloc、scc、wc 与 GitHub Languages API 做可复现对比，公开版本、命令、环境、原始输出和差异分类。
2. 将现有 10 仓库研究及新研究投稿给开发者博客、newsletter、开源周报和技术作者；可用 Zenodo 为版本化数据集建立 DOI，并加入 Dataset citation。
3. 统一 GitHub、npm、扩展商店、Glama、AlternativeTo 等站外描述，移除无法验证的速度和流行度表述。
4. 在 Stack Overflow、Reddit、V2EX、掘金等场景用可复现数据回答真实问题，目标是独立推荐和研究引用，而不是低质量目录数量。

### 中：建立真实用户性能闭环

1. 用现有分析系统采集 LCP、INP、CLS，按首页、报告、对比和集合页分组观察第 75 百分位；实验室 TBT 不能替代 INP。
2. 在 Google Search Console 和 Bing Webmaster Tools 检查实际索引、抓取异常与 Core Web Vitals；本次没有使用这些账号数据。
3. 将对比页 LCP、重复 RUM 和报告折叠下请求量纳入固定线上回归检查。

### 中：继续完善内容与维护者信任

1. 优先本地化研究方法与主要结论、About、Contact/Privacy、工具对比和 largest-codebases，不必批量翻译全部仓库对比页。
2. 在 About 增加稳定的作者锚点、职责、事实核验、更新和更正政策；GitHub Issues 可作为更正入口。
3. 清理剩余工具评价中的“very fast”“widely used”“battle-tested”等无来源表述，改为机制说明或附上游来源、版本和核验日期。

### 低：剩余技术改进

1. `www + trailing slash` 目前由 Cloudflare 平台先做一次 301、Function 再做一次 308；可在平台重定向规则中合并，但需单独验证，避免影响已有主机规则。
2. 如需精确语言 sitemap 日期，可由后端为每个语言摘要提供真实 `lastmod`；不要恢复全局最大日期。
3. 固定文件名字体使用一年 immutable，后续可改为内容哈希文件名，避免字体升级后回访用户使用旧缓存。
4. 可继续按视口延迟 star/repo-info 和非关键第三方状态请求，但预期收益低于本次已完成的动画与重复请求优化。
5. Cloudflare 托管挑战仍会触发一条 CSP 控制台错误。不要为了 Lighthouse 的 Best Practices 分数给全部内联脚本开放 `unsafe-inline`；应在确有兼容性问题时按具体 Cloudflare 规则处理。

## 验证记录

- 前端完整测试：202 项通过，覆盖 CSP、单元、事实、SEO/GEO 和资产预算。
- Playwright：98 项通过，覆盖新增 Growth 延迟加载、canonical SSR 去重及原有交互。
- 根目录脚本：71 项通过。
- 静态 FAQ：27 页全部通过问题集合、HTML 答案、Markdown 答案与 FAQPage 一致性检查。
- 构建资产 gzip 预算：英文首页 167.3/169KiB JS、中文首页 180.1/182KiB JS、报告 196.5/200KiB JS、工具 174.9/177KiB JS，均通过。
- 生产提交：`8f57cdbb8d5110b52660484461626e2c7fe7a21d`；Cloudflare Pages 部署 `2c2b7096-18dc-42f5-9ce2-cb78a1ccf07e` 成功。
- 对比页线上 Lighthouse：性能 100、SEO 100、可访问性 100；LCP 从 3.42s 降至 1.01s，TBT 0ms、CLS 0。
- 首页线上 Lighthouse：性能 100、SEO 100、可访问性 100；LCP 1.12s、CLS 0.00028。传输量从 350,723 降至 336,922 bytes，减少约 13.8KB；请求数从 35 降至 33。
- 报告页线上 Lighthouse：性能 99、SEO 100、可访问性 100；LCP 2.09–2.12s、CLS 0，LCP 元素为按需加载的仓库 OG 图片。传输量从 435,729 降至 392,066 bytes，减少约 43.7KB；请求数从 51 降至 46。
- 真实浏览器复测：首页统计初始不请求，滚动后请求 1 次；Growth 初始不挂载，滚动后正常挂载并请求历史 1 次；canonical 报告额外请求 0 次；每页仅 1 个 Cloudflare beacon。
- 语言 sitemap 线上为 40 个 URL、无 `lastmod`；组合重定向为一次 308；中英文 FAQ 修正和缺失英文问题均已上线。
- GitHub Actions 的镜像构建、扩展构建、llms 刷新与前端检查均按提交验证；最终状态见提交检查记录。
