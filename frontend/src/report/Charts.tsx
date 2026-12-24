// Language visualization: the donut chart and the sortable per-language table
// render side by side (chart on the left, table on the right; stacked on
// narrow screens). The demo (homepage) variant additionally truncates the
// display to the top languages by code with the tail merged into a clearly
// labeled Other row — display only: exports, technical details and the full
// report always see the untruncated report.
import React, { useCallback, useEffect, useId, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { languagePieItems, pieSlices } from "../chartUtils";
import { formatCompactNumber, formatNumber, formatPercent, languageColor, sortRows, visibleLanguageColor } from "../reportUtils";
import { useScheme } from "../scheme";
import type { LanguageReport, PieItem, Report, SortKey, Stats } from "../types";

const DEMO_LANGUAGE_LIMIT = 10;

export function Charts({ report, variant = "full" }: { report: Report; variant?: "demo" | "full" }) {
  const { t, i18n } = useTranslation();
  const scheme = useScheme();
  const isDemo = variant === "demo";
  const [showFullStats, setShowFullStats] = useState(false);

  // Demo top-N truncation. Totals stay the full report's totals (not the
  // top-N sum) so the summary row keeps reporting the real repository.
  const displayReport = useMemo(() => {
    if (!isDemo) return report;
    const sorted = [...report.languages].sort((a, b) => b.stats.code - a.stats.code);
    if (sorted.length <= DEMO_LANGUAGE_LIMIT) return report;
    const head = sorted.slice(0, DEMO_LANGUAGE_LIMIT);
    const tail = sorted.slice(DEMO_LANGUAGE_LIMIT);
    const other = tail.reduce<Stats>(
      (sum, row) => ({
        files: sum.files + row.stats.files,
        lines: sum.lines + row.stats.lines,
        code: sum.code + row.stats.code,
        comments: sum.comments + row.stats.comments,
        blanks: sum.blanks + row.stats.blanks,
      }),
      { files: 0, lines: 0, code: 0, comments: 0, blanks: 0 },
    );
    return {
      ...report,
      languages: [...head, { name: t("charts.otherRow", { count: tail.length }), stats: other, children: [] }],
    };
  }, [isDemo, report, i18n.language, t]);
  const demoTruncated = isDemo && report.languages.length > DEMO_LANGUAGE_LIMIT;

  const languageItems = useMemo(() => languagePieItems(displayReport.languages, t("charts.other"), t("charts.noData")), [displayReport.languages, i18n.language, t]);
  // Lift near-black language colors so slices/swatches stay visible on the dark scheme.
  const visibleItems = useMemo(
    () => languageItems.map((item) => ({ ...item, color: visibleLanguageColor(item.color, scheme) })),
    [languageItems, scheme],
  );
  const totalCode = report.total.code;
  const [hoveredSlice, setHoveredSlice] = useState<string | null>(null);
  const otherLabel = t("charts.other");
  const sliceLabels = useMemo(() => new Set(visibleItems.map((item) => item.label)), [visibleItems]);
  const sliceForLanguage = useCallback(
    (name: string) => (sliceLabels.has(name) ? name : sliceLabels.has(otherLabel) ? otherLabel : null),
    [sliceLabels, otherLabel],
  );
  const onHoverLanguage = useCallback(
    (name: string | null) => setHoveredSlice(name === null ? null : sliceForLanguage(name)),
    [sliceForLanguage],
  );
  // Leading real language for the mobile summary comes from the untruncated
  // report: the demo's merged Other row can outweigh any single language and
  // must not become the headline.
  const leading = [...report.languages].sort((a, b) => b.stats.code - a.stats.code)[0];

  return (
    <div className="charts-section">
      {leading ? <div className="mobile-code-summary"><span>{leading.name}</span><strong>{formatNumber(leading.stats.code)} {t("table.code")}</strong><em>{formatPercent(leading.stats.code, report.total.code)}</em></div> : null}
      <div className="charts-toolbar">
        {demoTruncated ? <span className="demo-scope-note">{t("charts.topOf", { shown: DEMO_LANGUAGE_LIMIT, total: report.languages.length })}</span> : null}
        <button type="button" className="full-stats-toggle copybtn" onClick={() => setShowFullStats((value) => !value)} aria-expanded={showFullStats}>{showFullStats ? t("charts.compactStats") : t("charts.fullStats")}</button>
      </div>
      <div className="charts-body">
        <div className="donut-panel">
          <Donut items={visibleItems} total={totalCode} hovered={hoveredSlice} onHover={setHoveredSlice} />
        </div>
        <ReportTable report={displayReport} compact={!showFullStats} fullStats={showFullStats} hoveredSlice={hoveredSlice} sliceForLanguage={sliceForLanguage} onHoverLanguage={onHoverLanguage} />
      </div>
    </div>
  );
}

function Donut({ items, total, hovered, onHover }: { items: PieItem[]; total: number; hovered: string | null; onHover: (label: string | null) => void }) {
  const { t } = useTranslation();
  const exactTotal = formatNumber(total);
  const slices = useMemo(() => pieSlices(items), [items]);
  const [pinned, setPinned] = useState<string | null>(null);
  useEffect(() => {
    setPinned(null);
  }, [items]);
  const effectiveHovered = hovered ?? pinned;
  // The center readout mirrors the hovered/focused/pinned slice (name, value,
  // share) and falls back to the repo-wide total when nothing is active.
  const activeItem = effectiveHovered ? items.find((item) => item.label === effectiveHovered) : undefined;
  const activeValue = activeItem?.value ?? total;
  const togglePin = (label: string) => setPinned((current) => (current === label ? null : label));
  return (
    <>
      <div
        className="donut-wrap"
        role="group"
        aria-label={`${t("charts.languageShare")} — ${t("charts.totalCodeTooltip", { count: exactTotal })}`}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setPinned(null);
            onHover(null);
          }
        }}
      >
        <svg viewBox="-1 -1 2 2" onMouseLeave={() => onHover(null)}>
          {slices.map((slice) => (
            <path
              key={slice.label}
              d={slice.path}
              fill={slice.color}
              className={effectiveHovered && effectiveHovered !== slice.label ? "dim" : undefined}
              role="button"
              tabIndex={0}
              aria-pressed={pinned === slice.label}
              aria-label={`${slice.label}: ${formatPercent(slice.value, total)} · ${formatCompactNumber(slice.value)}`}
              onMouseEnter={() => onHover(slice.label)}
              onFocus={() => onHover(slice.label)}
              onBlur={() => onHover(null)}
              onClick={() => togglePin(slice.label)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  event.stopPropagation();
                  togglePin(slice.label);
                }
              }}
            />
          ))}
          <circle r="0.58" fill="var(--bg-2)" />
        </svg>
        <div className="donut-center">
          <span className="mute">{activeItem ? activeItem.label : t("table.code")}</span>
          <strong>{formatCompactNumber(activeValue)}</strong>
          {activeItem ? <em className="donut-center-share">{formatPercent(activeItem.value, total)}</em> : null}
        </div>
      </div>
      <ul className="visually-hidden">
        {items.map((item) => (
          <li key={item.label}>{item.label}: {formatPercent(item.value, total)}</li>
        ))}
      </ul>
    </>
  );
}

const SORT_KEYS: SortKey[] = ["name", "files", "lines", "code", "comments", "blanks"];

// Columns the <=720px compact table hides (everything but Language and
// Code). A sort by one of these orders rows by data the visitor cannot see
// with no visible arrow to explain it.
const COMPACT_HIDDEN_SORT_KEYS: SortKey[] = ["files", "lines", "comments", "blanks"];

function initialSortFromLocation(): { key: SortKey; dir: "asc" | "desc" } {
  const params = new URLSearchParams(window.location.search);
  const key = params.get("sort") as SortKey | null;
  const dir = params.get("dir");
  return {
    key: key && SORT_KEYS.includes(key) ? key : "code",
    dir: dir === "asc" || dir === "desc" ? dir : "desc",
  };
}

function persistSortInLocation(key: SortKey, dir: "asc" | "desc") {
  const params = new URLSearchParams(window.location.search);
  if (key === "code" && dir === "desc") {
    params.delete("sort");
    params.delete("dir");
  } else {
    params.set("sort", key);
    params.set("dir", dir);
  }
  const query = params.toString();
  window.history.replaceState(null, "", window.location.pathname + (query ? `?${query}` : ""));
}

function ReportTable({ report, compact, fullStats, hoveredSlice, sliceForLanguage, onHoverLanguage }: { report: Report; compact?: boolean; fullStats?: boolean; hoveredSlice?: string | null; sliceForLanguage?: (name: string) => string | null; onHoverLanguage?: (name: string | null) => void }) {
  const { t } = useTranslation();
  const initialSort = useMemo(() => initialSortFromLocation(), []);
  const [sortKey, setSortKey] = useState<SortKey>(initialSort.key);
  const [sortDir, setSortDir] = useState<"asc" | "desc">(initialSort.dir);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const rows = useMemo(() => sortRows(report.languages, sortKey, sortDir), [report.languages, sortKey, sortDir]);

  // Narrow viewport tracking for the hidden-column sort reset below. Starts
  // false so the first render matches the prerendered home markup; the
  // listener is effect-only, never part of the hydration tree.
  const [isNarrowViewport, setIsNarrowViewport] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 720px)");
    const update = () => setIsNarrowViewport(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  // While the table is narrow AND compact, fold a hidden-column sort back
  // to code (the visible default): triggered on mount (deep links with
  // ?sort=files), when Full statistics collapses, and when the viewport
  // narrows past the breakpoint.
  useEffect(() => {
    if (!isNarrowViewport || fullStats) return;
    if (!COMPACT_HIDDEN_SORT_KEYS.includes(sortKey)) return;
    setSortKey("code");
    setSortDir("desc");
    persistSortInLocation("code", "desc");
  }, [isNarrowViewport, fullStats, sortKey]);

  const updateSort = (key: SortKey) => {
    let nextDir: "asc" | "desc";
    if (sortKey === key) {
      nextDir = sortDir === "asc" ? "desc" : "asc";
      setSortDir(nextDir);
    } else {
      nextDir = key === "name" ? "asc" : "desc";
      setSortKey(key);
      setSortDir(nextDir);
    }
    persistSortInLocation(key, nextDir);
  };

  const toggle = useCallback((name: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      next.has(name) ? next.delete(name) : next.add(name);
      return next;
    });
  }, []);

  return (
    <div className={`table-wrap ${compact ? "compact" : ""} ${fullStats ? "is-full-stats" : ""}`}>
      <table className="report">
        <caption className="visually-hidden">{t("table.caption", { repo: `${report.repository.owner}/${report.repository.name}` })}</caption>
        <thead>
          <tr>
            <SortHead label={t("table.language")} active={sortKey === "name"} dir={sortDir} onClick={() => updateSort("name")} className="lang" scope="col" />
            {(["files", "lines", "code", "comments", "blanks"] as const).map((key) => (
              <SortHead key={key} label={t("table." + key)} active={sortKey === key} dir={sortDir} onClick={() => updateSort(key)} scope="col" />
            ))}
          </tr>
        </thead>
        <tbody onMouseLeave={() => onHoverLanguage?.(null)}>
          {rows.map((row) => (
            <React.Fragment key={row.name}>
              <LanguageRow
                row={row}
                totalCode={report.total.code}
                expanded={expanded.has(row.name)}
                onToggle={toggle}
                highlighted={Boolean(hoveredSlice && sliceForLanguage?.(row.name) === hoveredSlice)}
                onHover={onHoverLanguage}
              />
              {expanded.has(row.name) && row.children.map((child) => <LanguageRow key={`${row.name}:${child.name}`} row={child} child totalCode={report.total.code} />)}
            </React.Fragment>
          ))}
          <tr className="totals">
            <td className="lang">{t("table.total")}</td>
            <NumberCell value={report.total.files} />
            <NumberCell value={report.total.lines} />
            <NumberCell value={report.total.code} />
            <NumberCell value={report.total.comments} />
            <NumberCell value={report.total.blanks} />
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function SortHead({ label, active, dir, onClick, className, scope }: { label: string; active: boolean; dir: string; onClick: () => void; className?: string; scope?: "col" | "row" }) {
  return (
    <th
      className={className}
      scope={scope}
      aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : undefined}
    >
      <button type="button" className="sort-btn" onClick={onClick}>
        {label} <span className="arr" aria-hidden="true">{active ? (dir === "asc" ? "^" : "v") : ""}</span>
      </button>
    </th>
  );
}

const LanguageRow = React.memo(function LanguageRow({ row, totalCode, expanded, child, onToggle, highlighted, onHover }: { row: LanguageReport; totalCode: number; expanded?: boolean; child?: boolean; onToggle?: (name: string) => void; highlighted?: boolean; onHover?: (name: string | null) => void }) {
  const { t } = useTranslation();
  const scheme = useScheme();
  const hasChildren = row.children.length > 0;
  const expandable = hasChildren && !child;
  const ratioTotal = row.stats.code + row.stats.comments + row.stats.blanks;
  // The code/comments/blanks proportions ride on the expand button as an
  // accessible description; the bar shows the language's share of the
  // codebase (see below).
  const ratioId = useId();
  const ratioTitle = `${formatPercent(row.stats.code, ratioTotal)} ${t("table.code")} · ${formatPercent(row.stats.comments, ratioTotal)} ${t("table.comments")} · ${formatPercent(row.stats.blanks, ratioTotal)} ${t("table.blanks")}`;
  const hasRatio = !child && ratioTotal > 0;
  const languageColorStyle = visibleLanguageColor(languageColor(row.name), scheme);
  return (
    <tr
      className={`${child ? "file-row" : "lang-row"} ${expandable ? "expandable" : ""} ${expanded ? "expanded" : ""} ${highlighted ? "hl-row" : ""}`}
      onMouseEnter={child ? undefined : () => onHover?.(row.name)}
    >
      <td className="lang">
        {hasChildren ? (
          <>
            <button
              className="expand"
              type="button"
              aria-label={t(expanded ? "table.collapseLanguage" : "table.expandLanguage", { language: row.name })}
              aria-describedby={hasRatio ? ratioId : undefined}
              aria-expanded={Boolean(expanded)}
              onClick={() => onToggle?.(row.name)}
              onFocus={() => onHover?.(row.name)}
              onBlur={() => onHover?.(null)}
            >
              <ChevronRight size={14} aria-hidden="true" style={{ transform: expanded ? "rotate(90deg)" : undefined }} />
            </button>
            {hasRatio ? <span id={ratioId} className="visually-hidden">{ratioTitle}</span> : null}
          </>
        ) : <span className="expand-spacer" />}
        <span className="swatch" style={{ color: languageColorStyle }} />
        {row.name}
        {!child && totalCode > 0 ? (
          <i
            className="row-share"
            style={{ width: `${(row.stats.code / totalCode) * 100}%`, background: languageColorStyle }}
            aria-hidden="true"
          />
        ) : null}
      </td>
      <NumberCell value={row.stats.files} />
      <NumberCell value={row.stats.lines} />
      <NumberCell value={row.stats.code} share={formatPercent(row.stats.code, totalCode)} />
      <NumberCell value={row.stats.comments} />
      <NumberCell value={row.stats.blanks} />
    </tr>
  );
});

function NumberCell({ value, share }: { value: number; share?: string }) {
  return <td><span>{formatNumber(value)}</span>{share ? <small className="mobile-code-share">{share}</small> : null}</td>;
}
