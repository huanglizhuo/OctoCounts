// Single source for the homepage FAQ, in both shipped languages.
//
// Three renderers consume this module and must never drift apart:
//   1. the visible FAQ section on the homepage (a real React section — SEO
//      content is user content, not crawler-only markup),
//   2. the FAQPage JSON-LD rendered inside that same React tree,
//   3. the build-time prerender (scripts/prerender-home.mjs renders the same
//      React tree, so it inherits both for free).
// The English texts are the exact strings the FAQPage JSON-LD in index.html
// carried before this module existed; the block moved here when the FAQ became
// real page content (the SPA shell keeps no FAQ of its own — every other route
// replaces the head's JSON-LD with its own).
//
// Answers are one self-contained string (schema.org Answer.text has no
// multi-paragraph type): long answers use internal blank-line breaks and the
// visible section splits them into <p> elements.

export type HomeFaqEntry = { question: string; answer: string };

export const HOME_FAQ: Record<"en" | "zh", HomeFaqEntry[]> = {
  en: [
    {
      question: "What is SLOC?",
      answer:
        "SLOC stands for Source Lines of Code. It is a software metric used to measure the size of a program by counting the lines in its source code. Unlike raw line count, SLOC distinguishes between code lines (actual instructions the compiler or interpreter processes), comment lines (documentation and explanations), and blank lines (whitespace). This breakdown matters because a 10,000-line file that is 40% comments tells a different story than one that is 95% code.\n\nDevelopers use SLOC to describe project size, not complexity, compare codebases when evaluating dependencies, scope billing and audit work, and communicate repository size to stakeholders who may not read code. OctoCounts reports SLOC at two levels: per programming language and as aggregate totals across the entire repository. The underlying counter is blood-tokei, an open-source rewrite of tokei in Rust that follows tokei 15.0.0's rules and adds languages.",
    },
    {
      question: "Why use OctoCounts instead of cloning and running blood-tokei locally?",
      answer:
        "OctoCounts downloads a compressed archive tarball rather than a full git clone with history. A full git clone transfers commit, tree, and blob objects in the repository's history; for a long-lived project that can mean hundreds of megabytes or gigabytes of data even if the current source tree is small. OctoCounts fetches only the archive of the working tree at the requested ref, so the transfer covers the current source tree instead of the repository's entire history.\n\nAdditionally, there is nothing to install. No git, no Rust toolchain, no tokei binary. Just paste a GitHub URL into the web app or install the browser extension once. Results are cached by commit SHA, engine version, and effective counting rules. A matching retained cache entry avoids another download and count; expired entries require a new analysis. This makes OctoCounts especially useful for quickly evaluating dependencies or unfamiliar repositories without setting up a local environment.",
    },
    {
      question: "Does OctoCounts have a browser extension?",
      answer:
        "Yes. OctoCounts has browser extensions for Chrome, Edge, and Firefox, all named OctoCounts – GitHub SLOC & Code Statistics. Install from the Chrome Web Store, Microsoft Edge Add-ons, or Firefox Add-ons to add a compact SLOC card directly to GitHub repository sidebars. The card appears automatically on any public repository page and shows the total line count and analysis status. Clicking the card opens the full panel, which displays files, total lines, code lines, comment lines, and blank lines per language, the same breakdown as the web app.\n\nThe extension can reuse retained local results on repeat visits to the same repository and ref; a missing or expired entry requires a new request. You can configure the auto-analyze setting to fetch counts immediately on page load, or trigger analysis manually. The placement setting controls where the card appears in the GitHub sidebar. No GitHub account or API token is required. The extension source code is publicly available on GitHub.",
    },
    {
      question: "Is OctoCounts free to use?",
      answer:
        "Yes. OctoCounts is completely free to use for public GitHub repositories. There is no account required, no API key, no sign-up, and no sign-up fee. The default analysis rate limit is 30 requests per minute per IP, with a burst of 20; deployments may configure different limits. Both the web app and the browser extensions are free with no premium tier. The backend is open source, written in Rust using the Axum framework, and the frontend is written in React with TypeScript. If you prefer, you can self-host the entire stack; the source code is available on GitHub at github.com/huanglizhuo/OctoCounts.\n\nOctoCounts intentionally analyzes public repositories only. Analysis does not require GitHub account access, does not support private repositories, and does not accept source-code uploads. OctoCounts has no advertising. Chrome builds offer optional GitHub sign-in for star history; login and token handling are explained in the privacy policy.",
    },
    {
      question: "What programming languages does OctoCounts support?",
      answer:
        "OctoCounts uses blood-tokei for language detection, which supports over 200 programming languages and file types. Languages covered include Rust, Python, JavaScript, TypeScript, Go, Java, C, C++, C#, Ruby, Swift, Kotlin, PHP, Scala, Haskell, Elixir, Erlang, Clojure, F#, Lua, R, Julia, Dart, Perl, Shell, Bash, PowerShell, HTML, CSS, SCSS, SQL, GraphQL, Dockerfile, YAML, JSON, TOML, XML, Markdown, and many more.\n\nblood-tokei detects languages primarily by file extension, with fallback to shebang lines and content-based detection for ambiguous files. It handles multi-language files. OctoCounts excludes dependency, build, documentation, test and generated directories by default, including docs, tests, generated and node_modules. These are rule-based exclusions, not proof that all remaining source is human-written.",
    },
    {
      question: "Can I export the source line count results?",
      answer:
        "Yes. OctoCounts supports three export formats available from the action buttons below the analysis results. Plain text copies a formatted table to your clipboard, showing language name, file count, total lines, code lines, comment lines, and blank lines in a column-aligned layout suitable for pasting into README files, GitHub issues, or documentation. JSON downloads the full structured report including per-language stats and aggregate totals, formatted for use in scripts, CI pipelines, or other tools that consume JSON.\n\nPNG downloads a 1200 × 630 image card showing the language breakdown, suitable for sharing on Twitter, LinkedIn, GitHub repository READMEs, or portfolio pages. The PNG card uses the same dark and light color palette as the web app and includes the repository name, total line count, and a language breakdown. All three formats are generated client-side from the analysis data already loaded in your browser, so no additional server request is needed.",
    },
    {
      question: "Does OctoCounts support private repositories?",
      answer:
        "OctoCounts supports public GitHub repositories only. Analysis does not require GitHub account access, does not support private repositories, and does not accept source-code uploads. If you need to count lines of code in a private repository, run blood-tokei locally. Install it from github.com/huanglizhuo/blood-tokei, clone your repository, and run bokei in the repository root. blood-tokei is free and open source. Both tools provide per-language totals, but OctoCounts applies its own directory rules, caching, and report/export formats, so their complete outputs are not identical.",
    },
  ],
  zh: [
    {
      question: "什么是 SLOC？",
      answer:
        "SLOC 代表源代码行数（Source Lines of Code），是一种通过统计源代码行数来衡量程序规模的软件度量指标。与原始行数不同，SLOC 区分代码行（编译器或解释器实际处理的指令）、注释行（文档与说明）和空行（空白字符）。这种细分很重要：一个 10,000 行、其中 40% 是注释的文件，和一个 95% 都是代码的文件，讲述的是完全不同的故事。\n\n开发者用 SLOC 描述项目规模（而非复杂度）、在选型依赖时对比代码库规模、估算计费与审计工作量，以及向不读代码的相关方传达仓库体量。OctoCounts 在两个层面报告 SLOC：按编程语言逐项统计，以及整个仓库的汇总合计。底层计数器是 blood-tokei，一个用 Rust 重写 tokei 的开源行数统计工具，沿用 tokei 15.0.0 的规则并新增了语言。",
    },
    {
      question: "为什么用 OctoCounts，而不是本地克隆后运行 blood-tokei？",
      answer:
        "OctoCounts 下载的是压缩归档 tarball，而不是带历史的完整 git 克隆。完整 git 克隆会传输仓库历史中的 commit、tree 和 blob 对象；对长期维护的项目来说，即使当前源码树很小，也可能意味着数百 MB 甚至数 GB 的数据。OctoCounts 只获取所请求 ref 对应工作树的归档，因此传输只覆盖当前源码树，而不是仓库的全部历史。\n\n此外，无需安装任何东西：不需要 git、不需要 Rust 工具链、也不需要 tokei 二进制。把 GitHub 链接粘贴进网页应用，或一次性安装浏览器扩展即可。结果按 commit SHA、引擎版本和有效计数规则缓存；命中仍保留的缓存时无需重复下载或计数，过期后需重新分析。这让你无需搭建本地环境，就能快速评估依赖或不熟悉的仓库。",
    },
    {
      question: "OctoCounts 有浏览器扩展吗？",
      answer:
        "有。OctoCounts 为 Chrome、Edge 和 Firefox 提供浏览器扩展，名称均为 OctoCounts – GitHub SLOC & Code Statistics。从 Chrome 应用商店、Microsoft Edge 加载项或 Firefox 附加组件安装后，GitHub 仓库侧边栏会直接出现一个紧凑的 SLOC 卡片。卡片在任何公开仓库页面自动出现，显示总行数和分析状态。点击卡片可打开完整面板，展示文件数、总行数、代码行、注释行、空行及各语言明细，与网页应用相同的统计口径。\n\n扩展可在重复访问同一仓库和 ref 时复用仍保留的本地结果；缓存缺失或过期后需要重新请求。你可以配置自动分析设置，在页面加载时立即获取计数，也可以手动触发。位置设置控制卡片在 GitHub 侧边栏中的显示位置。无需 GitHub 账号或 API 令牌。扩展源代码在 GitHub 上公开可用。",
    },
    {
      question: "OctoCounts 免费吗？",
      answer:
        "免费。OctoCounts 对公开 GitHub 仓库完全免费：无需账号、无需 API 密钥、无需注册，默认分析限流为每个 IP 每分钟 30 次、突发上限 20 次，部署时可调整。网页应用和浏览器扩展均免费，没有付费层级。后端开源，使用 Rust 和 Axum 框架编写；前端使用 React 和 TypeScript 编写。如果你愿意，可以自行部署整套服务，源代码在 github.com/huanglizhuo/OctoCounts。\n\nOctoCounts 有意只分析公开仓库：分析无需 GitHub 账号权限、不支持私有仓库、不接受源代码上传。OctoCounts 没有广告。Chrome 构建提供用于星标历史的可选 GitHub 登录；账号与令牌的处理方式见隐私政策。",
    },
    {
      question: "OctoCounts 支持哪些编程语言？",
      answer:
        "OctoCounts 使用 blood-tokei 做语言检测，支持超过 200 种编程语言和文件类型，涵盖 Rust、Python、JavaScript、TypeScript、Go、Java、C、C++、C#、Ruby、Swift、Kotlin、PHP、Scala、Haskell、Elixir、Erlang、Clojure、F#、Lua、R、Julia、Dart、Perl、Shell、Bash、PowerShell、HTML、CSS、SCSS、SQL、GraphQL、Dockerfile、YAML、JSON、TOML、XML、Markdown 等等。\n\nblood-tokei 主要按文件扩展名检测语言，对有歧义的文件回退到 shebang 行和基于内容的检测。它支持多语言文件。OctoCounts 默认排除依赖、构建、文档、测试和生成目录，包括 docs、tests、generated 和 node_modules。这些是基于规则的排除，不能证明剩余内容全部由人编写。",
    },
    {
      question: "可以导出源代码行数统计结果吗？",
      answer:
        "可以。OctoCounts 支持三种导出格式，可从分析结果下方的操作按钮使用。纯文本会把一张格式化表格复制到剪贴板，按列对齐展示语言名称、文件数、总行数、代码行、注释行和空行，适合粘贴到 README、GitHub issue 或文档中。JSON 下载包含各语言统计和汇总合计的完整结构化报告，适合脚本、CI 流水线或其他消费 JSON 的工具。\n\nPNG 下载一张 1200 × 630 的图片卡片，展示语言占比，适合分享到 Twitter、LinkedIn、GitHub 仓库 README 或作品集页面。PNG 卡片使用与网页应用相同的深浅配色，包含仓库名称、总行数和语言分布。三种格式均在浏览器端基于已加载的分析数据生成，无需额外的服务器请求。",
    },
    {
      question: "OctoCounts 支持私有仓库吗？",
      answer:
        "OctoCounts 仅支持公开 GitHub 仓库。它分析无需 GitHub 账号权限、不支持私有仓库、也不接受源代码上传。如果你需要统计私有仓库的代码行数，请在本地运行 blood-tokei：从 github.com/huanglizhuo/blood-tokei 安装，克隆你的仓库，然后在仓库根目录运行 bokei。blood-tokei 免费开源。两者都提供按语言汇总，但 OctoCounts 使用自己的目录规则、缓存以及报告和导出格式，因此完整输出并不相同。",
    },
  ],
};

export function faqForLanguage(language: string | undefined): HomeFaqEntry[] {
  return language?.toLowerCase().startsWith("zh") ? HOME_FAQ.zh : HOME_FAQ.en;
}

/// FAQPage JSON-LD body for the homepage, in the page's language. Rendered by
/// the React FAQ section itself (a <script> tag inside the tree) so the
/// structured data and the visible answers share one source by construction.
function faqPageJsonLd(language: string | undefined) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    "@id": language?.toLowerCase().startsWith("zh") ? "https://octocounts.com/zh#faq" : "https://octocounts.com/#faq",
    mainEntity: faqForLanguage(language).map((item) => ({
      "@type": "Question",
      name: item.question,
      acceptedAnswer: { "@type": "Answer", text: item.answer },
    })),
  };
}

/// Script-body form: JSON with every "<" escaped so a "</script>" inside any
/// answer can never terminate the tag early (same rule as the Pages Function's
/// escapeScriptJson).
export function faqJsonLdScript(language: string | undefined): string {
  return JSON.stringify(faqPageJsonLd(language)).replace(/</g, "\\u003c");
}
