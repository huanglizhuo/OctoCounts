# Codebase Cost Estimator (COCOMO)

Updated December 26, 2026 · Maintained by [huanglizhuo](https://github.com/huanglizhuo)

A codebase cost estimate starts with measured source size, then applies an explicit effort model and labor-rate assumption. This guide uses Basic COCOMO's organic-mode formula: effort in person-months equals 2.4 times thousands of code lines raised to the power 1.05. Multiply that effort by your fully loaded monthly labor cost to produce an illustrative cost. For example, 100,000 counted code lines yield about 302 person-months; at $12,500 per person-month, the model gives roughly $3.78 million. This is not a quote, market valuation, or reconstruction of what a project actually spent. Team experience, architecture, reuse, requirements, tooling, and maintenance all change real cost. Use the [OctoCounts analyzer](https://octocounts.com/) to measure a public GitHub repository, then replace the example rate with your own.

> The model estimates hypothetical effort from code size. It does **not** estimate software quality, business value, or the project's actual historical spending.

Canonical page: https://octocounts.com/docs/codebase-cost-estimator

Count a repository: paste its GitHub URL at https://octocounts.com/.

## Calculate an estimate

1. Paste a public GitHub URL into the [OctoCounts analyzer](https://octocounts.com/) and record the report's code-line count.
2. Convert code lines to KLOC: `KLOC = code lines / 1,000`.
3. Calculate organic-mode Basic COCOMO effort: `E = 2.4 × KLOC^1.05` person-months.
4. Choose a fully loaded monthly labor rate `R`, including salary, benefits, overhead, and contractor costs as appropriate.
5. Calculate illustrative cost: `cost = E × R`. Keep the model and rate next to the result.

```
Effort (person-months) = 2.4 × (code lines / 1,000)^1.05
Illustrative cost       = Effort × fully loaded cost per person-month
```

The 100,000-line example is `2.4 × 100^1.05 ≈ 302` person-months, and `302 × $12,500 ≈ $3.78M`. Rounding explains small differences in displayed totals. To evaluate two candidate dependencies, first use the [repository comparison tool](https://octocounts.com/compare) and then apply the same assumptions to both.

## Optional schedule and team-size model

Basic COCOMO also provides an organic-mode development-time formula: `T = 2.5 × E^0.38` calendar months. Average staffing is `E / T`. These outputs are model artifacts, not a hiring plan or delivery commitment; real work is not infinitely divisible across people, and requirements or release constraints can dominate the schedule.

## Real public-repository examples

The inputs below are OctoCounts code-line measurements under canonical public options, which exclude documentation, test, and generated directories. React, Vue, Vite, and Linux were measured December 7, 2026; Kubernetes was measured November 24, 2026. Cost uses an illustrative $150,000 annual rate ($12,500 per person-month), rounded for display. It is not actual expenditure.

| Repository | Code lines | Modeled effort | Illustrative cost |
| --- | ---: | ---: | ---: |
| [react/react](https://octocounts.com/github/react/react) | 367,003 | 1,183 person-months | $14.79M |
| [vuejs/core](https://octocounts.com/github/vuejs/core) | 61,603 | 182 person-months | $2.27M |
| [vitejs/vite](https://octocounts.com/github/vitejs/vite) | 84,659 | 254 person-months | $3.17M |
| [torvalds/linux](https://octocounts.com/github/torvalds/linux) | 32,913,553 | 132,879 person-months | $1.66B |
| [kubernetes/kubernetes](https://octocounts.com/github/kubernetes/kubernetes) | 4,080,874 | 14,842 person-months | $185.55M |

These large, long-lived projects demonstrate why a formula must not be presented as historical cost. The counted snapshots include accumulated work under one filtering policy, exclude other work, and say nothing about volunteer time, sponsorship, reused code, or the distribution of contributors.

## Assumptions and limits

- **Organic mode is an assumption:** Basic COCOMO's coefficients describe a particular historical model, not every modern team or repository.
- **Code lines are an input, not productivity:** generated code, vendored dependencies, verbose formats, and refactoring can change line counts without equivalent changes in effort.
- **Filtering matters:** canonical OctoCounts reports exclude documentation, test, and generated directories. A different scope produces a different estimate.
- **Labor rate matters:** geography, employment structure, experience, and overhead can change cost more than a small difference in source size.
- **Maintenance is separate:** the formula does not price future bug fixes, security response, infrastructure, support, or ongoing feature development.

For a defensible planning range, calculate several rates and effort scenarios, inspect the repository's language and dependency composition, and calibrate against completed work by your own team. Read the [counting methodology](https://octocounts.com/docs/methodology) for the input boundaries, or use the [GitHub token counter](https://octocounts.com/docs/github-token-counter) when the planning question is LLM context rather than labor cost.

**Next step:** [measure a repository](https://octocounts.com/), or [compare two codebases](https://octocounts.com/compare) before applying the same transparent formula.

## Frequently Asked Questions

### How much does a 100,000-line codebase cost?

With organic-mode Basic COCOMO it is about 302 person-months, or roughly $3.78 million at $12,500 per person-month. That is a model output under stated assumptions, not a quote.

### Should I enter code lines or total lines?

Code lines. This guide leaves comment and blank lines out of the KLOC input, so entering total lines would raise the estimate.

### Is the estimate what the project actually cost?

No. It is hypothetical effort derived from code size, and it says nothing about actual spending, volunteer time, reused code or market value.

### Which labor rate should I use?

Your own fully loaded monthly cost per person. The $12,500 figure used here ($150,000 a year) is only an example.
