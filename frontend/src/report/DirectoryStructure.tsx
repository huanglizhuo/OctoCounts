// Repository Treemap + Directory Breakdown, backed by GET /api/reports/:id/tree.
// Both views share the same drill-down path, metric mode, and hover state so
// inspecting or navigating a directory in either surface updates the other.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, ChevronRight, ExternalLink, Folder, FolderOpen, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { fetchReportTree } from "../api";
import { contrastRatio, parseHexColor } from "../colorContrast";
import { formatCompactNumber, formatNumber, formatPercent, languageColor, visibleLanguageColor } from "../reportUtils";
import { useScheme } from "../scheme";
import type { DirectoryNode, DirectoryTree, Report } from "../types";
import "./DirectoryStructure.css";

type DirSortKey = "code" | "files" | "name";
type AreaMetric = "code" | "files";

type TreemapRect = {
  node: DirectoryNode;
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
  value: number;
  color: string;
  ink: string;
};

const DARK_INK: [number, number, number] = [11, 17, 13];
const LIGHT_INK: [number, number, number] = [248, 250, 252];

function tileInkColor(bgHex: string): string {
  const rgb = parseHexColor(bgHex);
  if (!rgb) return "#f8fafc";
  return contrastRatio(rgb, DARK_INK) >= contrastRatio(rgb, LIGHT_INK) ? "#0b110d" : "#f8fafc";
}

function nodeKey(node: DirectoryNode, index: number): string {
  return `${node.path || "(root)"}::${node.name}::${index}`;
}

function canDrillInto(node: DirectoryNode): boolean {
  return !node.isOther && Boolean(node.children && node.children.length > 0);
}

/**
 * Squarified treemap layout (Bruls, Huizing, van Wijk) in normalized 0..100
 * percentage coordinates so the visual scales cleanly across viewports without
 * ResizeObserver churn.
 */
function layoutSquarified(
  items: Array<{ node: DirectoryNode; key: string; value: number; color: string; ink: string }>,
  width: number,
  height: number,
): TreemapRect[] {
  const positive = items.filter((item) => item.value > 0).sort((a, b) => b.value - a.value);
  const totalValue = positive.reduce((sum, item) => sum + item.value, 0);
  if (totalValue <= 0 || width <= 0 || height <= 0) return [];

  const totalArea = width * height;
  const scaled = positive.map((item) => ({ ...item, area: (item.value / totalValue) * totalArea }));

  const rects: TreemapRect[] = [];
  let x = 0;
  let y = 0;
  let w = width;
  let h = height;
  let idx = 0;

  const worstAspect = (row: typeof scaled, side: number): number => {
    if (row.length === 0 || side <= 0) return Infinity;
    const sum = row.reduce((acc, item) => acc + item.area, 0);
    const maxA = row[0].area;
    const minA = row[row.length - 1].area;
    const s2 = side * side;
    return Math.max((s2 * maxA) / (sum * sum), (sum * sum) / (s2 * minA));
  };

  while (idx < scaled.length) {
    const shortSide = Math.min(w, h);
    if (shortSide <= 0.0001) break;
    const row: typeof scaled = [scaled[idx]];
    idx += 1;
    while (idx < scaled.length) {
      const candidate = [...row, scaled[idx]];
      if (worstAspect(candidate, shortSide) <= worstAspect(row, shortSide)) {
        row.push(scaled[idx]);
        idx += 1;
      } else {
        break;
      }
    }

    const rowArea = row.reduce((acc, item) => acc + item.area, 0);
    const horizontal = w >= h;
    if (horizontal) {
      const stripW = h > 0 ? rowArea / h : 0;
      let cursorY = y;
      for (const item of row) {
        const itemH = stripW > 0 ? item.area / stripW : 0;
        rects.push({ node: item.node, key: item.key, x, y: cursorY, w: stripW, h: itemH, value: item.value, color: item.color, ink: item.ink });
        cursorY += itemH;
      }
      x += stripW;
      w = Math.max(0, w - stripW);
    } else {
      const stripH = w > 0 ? rowArea / w : 0;
      let cursorX = x;
      for (const item of row) {
        const itemW = stripH > 0 ? item.area / stripH : 0;
        rects.push({ node: item.node, key: item.key, x: cursorX, y, w: itemW, h: stripH, value: item.value, color: item.color, ink: item.ink });
        cursorX += itemW;
      }
      y += stripH;
      h = Math.max(0, h - stripH);
    }
  }

  return rects;
}

function findTrail(root: DirectoryNode, targetPath: string): DirectoryNode[] {
  if (!targetPath) return [root];
  const segments = targetPath.split("/").filter(Boolean);
  const trail: DirectoryNode[] = [root];
  let current = root;
  let prefix = "";
  for (const segment of segments) {
    prefix = prefix ? `${prefix}/${segment}` : segment;
    const next = current.children?.find((child) => !child.isOther && child.path === prefix);
    if (!next) break;
    trail.push(next);
    current = next;
  }
  return trail;
}

function repoTreeUrl(report: Report, dirPath: string): string {
  const base = report.repository.htmlUrl.replace(/\/+$/, "");
  const ref = encodeURIComponent(report.refName || report.commitSha);
  if (!dirPath) return `${base}/tree/${ref}`;
  const encodedPath = dirPath.split("/").map(encodeURIComponent).join("/");
  return `${base}/tree/${ref}/${encodedPath}`;
}

export function DirectoryStructure({ report, onRerun }: { report: Report; onRerun?: () => void }) {
  const { t } = useTranslation();
  const scheme = useScheme();
  const sectionRef = useRef<HTMLElement>(null);
  const [tree, setTree] = useState<DirectoryTree | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable" | "error">("loading");
  const [retryToken, setRetryToken] = useState(0);
  const [activePath, setActivePath] = useState("");
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [metric, setMetric] = useState<AreaMetric>("code");
  const [sortKey, setSortKey] = useState<DirSortKey>("code");
  const [sortAsc, setSortAsc] = useState(false);

  useEffect(() => {
    if (!report.id) {
      setTree(null);
      setStatus("unavailable");
      return;
    }
    const controller = new AbortController();
    setStatus("loading");
    setActivePath("");
    setHoveredKey(null);
    fetchReportTree(report.id, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result) {
          setTree(null);
          setStatus("unavailable");
          return;
        }
        setTree(result);
        setStatus("ready");
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setTree(null);
        setStatus("error");
      });
    return () => controller.abort();
  }, [report.id, retryToken]);

  // Honor #directory-structure hash links (e.g. from the browser extension's
  // "Treemap ↗" button) once the lazy chunk and tree data have committed.
  useEffect(() => {
    if (status !== "ready" || typeof window === "undefined") return;
    if (window.location.hash !== "#directory-structure") return;
    const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    sectionRef.current?.scrollIntoView({ behavior, block: "start" });
  }, [status]);

  const trail = useMemo(() => (tree ? findTrail(tree.root, activePath) : []), [tree, activePath]);
  const currentNode = trail[trail.length - 1] ?? null;
  const parentNode = trail.length > 1 ? trail[trail.length - 2] : null;

  // Breadcrumbs focus management. Any user-initiated activePath change
  // unmounts the tile/row the visitor acted on (or disables the crumb they
  // clicked), which drops focus to <body> — and the Escape/Backspace
  // climb-out handler below only fires while focus lives inside this
  // section. Bumping the token moves focus to the Up button (or the
  // breadcrumb container at the root, where no Up button exists) after the
  // new view commits, so keyboard navigation keeps working.
  const upButtonRef = useRef<HTMLButtonElement>(null);
  const breadcrumbsRef = useRef<HTMLElement>(null);
  const [breadcrumbFocusToken, setBreadcrumbFocusToken] = useState(0);
  const focusBreadcrumbs = useCallback(() => setBreadcrumbFocusToken((token) => token + 1), []);
  useEffect(() => {
    if (breadcrumbFocusToken === 0) return;
    (upButtonRef.current ?? breadcrumbsRef.current)?.focus();
  }, [breadcrumbFocusToken]);

  const navigateUp = useCallback(() => {
    if (!parentNode) return;
    setActivePath(parentNode.path);
    setHoveredKey(null);
    focusBreadcrumbs();
  }, [parentNode, focusBreadcrumbs]);

  useEffect(() => {
    if (!parentNode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Backspace") return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (!sectionRef.current?.contains(document.activeElement)) return;
      event.preventDefault();
      navigateUp();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [parentNode, navigateUp]);

  const currentChildren = useMemo(() => {
    if (!currentNode) return [];
    const children = currentNode.children ?? [];
    return children.length > 0 ? children : [currentNode];
  }, [currentNode]);

  // One unit per view, decided by the directory being shown: mixing code and
  // lines across its children would push their shares past 100%.
  const lineUnit = currentNode && currentNode.stats.code > 0 ? "code" : "lines";
  const unit = metric === "files" ? "files" : lineUnit;

  const treemapRects = useMemo(() => {
    const items = currentChildren.map((node, index) => {
      const color = node.isOther
        ? (scheme === "paper" ? "#9aa5b1" : "#3a454f")
        : visibleLanguageColor(languageColor(node.primaryLanguage ?? ""), scheme);
      return {
        node,
        key: nodeKey(node, index),
        value: node.stats[unit],
        color,
        ink: tileInkColor(color),
      };
    });
    return layoutSquarified(items, 100, 100);
  }, [currentChildren, unit, scheme]);

  const sortedRows = useMemo(() => {
    const indexed = currentChildren.map((node, index) => ({ node, key: nodeKey(node, index) }));
    indexed.sort((a, b) => {
      let cmp = 0;
      if (sortKey === "name") cmp = a.node.name.localeCompare(b.node.name);
      else if (sortKey === "files") cmp = a.node.stats.files - b.node.stats.files;
      else cmp = a.node.stats[lineUnit] - b.node.stats[lineUnit];
      return sortAsc ? cmp : -cmp;
    });
    return indexed;
  }, [currentChildren, sortKey, sortAsc, lineUnit]);

  const hoveredNode = useMemo(
    () => (hoveredKey ? treemapRects.find((rect) => rect.key === hoveredKey)?.node ?? null : null),
    [hoveredKey, treemapRects],
  );

  if (status === "loading") {
    return (
      <section ref={sectionRef} id="directory-structure" className="directory-section directory-skeleton" aria-busy="true" aria-label={t("structure.title")}>
        <div className="directory-head">
          <div>
            <h2>{t("structure.title")}</h2>
            <p className="directory-sub">{t("structure.loading")}</p>
          </div>
        </div>
        <div className="directory-grid">
          <div className="treemap-canvas skel-box" />
          <div className="directory-table-wrap skel-table">
            <div className="skel-row" />
            <div className="skel-row" />
            <div className="skel-row" />
            <div className="skel-row" />
            <div className="skel-row" />
          </div>
        </div>
      </section>
    );
  }

  if (status === "error") {
    return (
      <section ref={sectionRef} id="directory-structure" className="directory-section directory-unavailable" aria-label={t("structure.title")}>
        <div className="directory-unavailable-bar">
          <div>
            <strong>{t("structure.title")}</strong>
            <span className="mute">{t("structure.loadError")}</span>
          </div>
          <button type="button" className="copybtn" onClick={() => setRetryToken((n) => n + 1)}>
            <RefreshCw size={13} aria-hidden="true" />
            {t("error.retry")}
          </button>
        </div>
      </section>
    );
  }

  if (status === "unavailable" || !tree || !currentNode) {
    return (
      <section ref={sectionRef} id="directory-structure" className="directory-section directory-unavailable" aria-label={t("structure.title")}>
        <div className="directory-unavailable-bar">
          <div>
            <strong>{t("structure.title")}</strong>
            <span className="mute">{t("structure.unavailable")}</span>
          </div>
          {onRerun ? (
            <button type="button" className="copybtn" onClick={onRerun}>
              <RefreshCw size={13} aria-hidden="true" />
              {t("structure.reanalyze")}
            </button>
          ) : null}
        </div>
      </section>
    );
  }

  const repoTotalMetric = Math.max(tree.root.stats[unit], 1);
  const viewTotalMetric = Math.max(currentNode.stats[unit], 1);
  const inspected = hoveredNode ?? currentNode;
  // Language shares are of code lines, so a code-free node has none to show.
  const inspectedLangs = inspected.stats.code > 0 ? (inspected.languages ?? []).slice(0, 3) : [];
  const inspectedTotalCode = Math.max(inspected.stats.code, 1);

  const toggleSort = (nextKey: DirSortKey) => {
    if (sortKey === nextKey) setSortAsc((value) => !value);
    else {
      setSortKey(nextKey);
      setSortAsc(nextKey === "name");
    }
  };

  const selectMetric = (nextMetric: AreaMetric) => {
    setMetric(nextMetric);
    setSortKey(nextMetric);
    setSortAsc(false);
  };

  return (
    <section ref={sectionRef} id="directory-structure" className="directory-section" aria-label={t("structure.title")}>
      <div className="directory-head">
        <div>
          <h2>{t("structure.title")}</h2>
          <p className="directory-sub">
            {t("structure.subtitle", {
              dirs: formatNumber(tree.totalDirs),
              depth: tree.maxDepth,
            })}
            {tree.truncated ? ` · ${t("structure.truncated")}` : ""}
          </p>
        </div>
        <div className="directory-head-actions">
          <div className="metric-toggle" role="group" aria-label={t("structure.metricAria")}>
            <button type="button" className={metric === "code" ? "active" : ""} aria-pressed={metric === "code"} onClick={() => selectMetric("code")}>
              {t("table.code")}
            </button>
            <button type="button" className={metric === "files" ? "active" : ""} aria-pressed={metric === "files"} onClick={() => selectMetric("files")}>
              {t("table.files")}
            </button>
          </div>
          <a
            className="copybtn directory-github-btn"
            href={repoTreeUrl(report, currentNode.path)}
            target="_blank"
            rel="noreferrer"
          >
            <ExternalLink size={13} aria-hidden="true" />
            {t("structure.openOnGithub")}
          </a>
        </div>
      </div>

      <nav className="directory-breadcrumbs" aria-label={t("structure.breadcrumbs")} ref={breadcrumbsRef} tabIndex={-1}>
        {parentNode ? (
          <button
            type="button"
            className="crumb-up-btn"
            ref={upButtonRef}
            onClick={navigateUp}
            title={t("structure.upOneLevel")}
            aria-label={t("structure.upOneLevel")}
          >
            <ArrowUp size={12} aria-hidden="true" />
            {t("structure.up")}
          </button>
        ) : null}
        {trail.map((crumb, idx) => {
          const isCurrent = idx === trail.length - 1;
          return (
            <React.Fragment key={crumb.path || "__root__"}>
              {idx > 0 ? <ChevronRight size={13} className="crumb-sep" aria-hidden="true" /> : null}
              <button
                type="button"
                className={`crumb-btn ${isCurrent ? "current" : ""}`}
                disabled={isCurrent}
                onClick={() => {
                  setActivePath(crumb.path);
                  setHoveredKey(null);
                  focusBreadcrumbs();
                }}
              >
                {idx === 0 ? <FolderOpen size={13} aria-hidden="true" /> : null}
                <span>{crumb.name}</span>
              </button>
            </React.Fragment>
          );
        })}
        <span className="crumb-stats">
          <strong>{formatCompactNumber(currentNode.stats[lineUnit])}</strong> {t(`table.${lineUnit}`)}
          {" · "}
          {formatPercent(currentNode.stats[unit], repoTotalMetric)}
          {" · "}
          {formatNumber(currentNode.stats.files)} {t("table.files")}
        </span>
      </nav>

      <div className="directory-grid">
        <div className="treemap-panel">
          <div
            className="treemap-canvas"
            role="group"
            aria-label={t("structure.treemapAria")}
            onMouseLeave={() => setHoveredKey(null)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHoveredKey(null);
            }}
          >
            {treemapRects.map((rect) => {
              const drillable = canDrillInto(rect.node) && rect.node !== currentNode;
              const isHovered = hoveredKey === rect.key;
              const isDimmed = hoveredKey !== null && !isHovered;
              const tileVal = rect.node.stats[unit];
              const share = formatPercent(tileVal, viewTotalMetric);
              const showTitle = rect.w >= 9 && rect.h >= 10;
              const showMeta = rect.w >= 14 && rect.h >= 18;
              // Small drillable tiles render no visible text, so their
              // accessible name carries path, metric value, share, and the
              // open action; non-drillable values live in the adjacent table
              // and the visual inspector on mouse hover.
              const tileAria = `${rect.node.path || rect.node.name} — ${formatNumber(tileVal)} ${t(`table.${unit}`)} (${share})${drillable ? `, ${t("structure.tileOpens")}` : ""}`;
              const tileStyle: React.CSSProperties = {
                left: `${rect.x}%`,
                top: `${rect.y}%`,
                width: `${rect.w}%`,
                height: `${rect.h}%`,
                backgroundColor: rect.color,
                color: rect.ink,
              };
              const tileContent = (
                <>
                  {showTitle ? (
                    <span className="treemap-label-row">
                      <span className="treemap-label">{rect.node.name}</span>
                      {drillable ? <span className="treemap-drill-mark" aria-hidden="true">▸</span> : null}
                    </span>
                  ) : null}
                  {showMeta ? (
                    <span className="treemap-meta">
                      {formatCompactNumber(tileVal)} · {share}
                    </span>
                  ) : null}
                </>
              );
              const tileClass = `treemap-tile ${drillable ? "drillable" : ""} ${isHovered ? "hovered" : ""} ${isDimmed ? "dim" : ""}`;
              // Drillable tiles are real buttons; non-drillable leaves and
              // "Other" buckets are plain tiles so Tab skips dead targets
              // and keyboard visitors use the adjacent table instead.
              return drillable ? (
                <button
                  key={rect.key}
                  type="button"
                  className={tileClass}
                  style={tileStyle}
                  aria-label={tileAria}
                  onMouseEnter={() => setHoveredKey(rect.key)}
                  onFocus={() => setHoveredKey(rect.key)}
                  onClick={() => {
                    setActivePath(rect.node.path);
                    setHoveredKey(null);
                    focusBreadcrumbs();
                  }}
                >
                  {tileContent}
                </button>
              ) : (
                <div
                  key={rect.key}
                  className={tileClass}
                  style={tileStyle}
                  onMouseEnter={() => setHoveredKey(rect.key)}
                >
                  {tileContent}
                </div>
              );
            })}
          </div>
          <div className="treemap-inspector">
            <div className="inspector-top">
              <span className="inspector-path">
                <span
                  className="lang-dot"
                  style={{
                    backgroundColor: inspected.isOther
                      ? "var(--fg-mute)"
                      : visibleLanguageColor(languageColor(inspected.primaryLanguage ?? ""), scheme),
                  }}
                />
                <code>{inspected.path || inspected.name}</code>
              </span>
              <span className="inspector-metrics">
                <strong>{formatNumber(inspected.stats[lineUnit])}</strong> {t(`table.${lineUnit}`)}
                {" · "}
                {formatPercent(inspected.stats[lineUnit], Math.max(tree.root.stats[lineUnit], 1))} {t("structure.ofRepo")}
                {" · "}
                {formatNumber(inspected.stats.files)} {t("table.files")}
              </span>
            </div>
            {inspectedLangs.length > 0 ? (
              <div className="inspector-langs">
                {inspectedLangs.map((lang) => (
                  <span key={lang.name} className="inspector-lang-chip">
                    <span className="lang-dot" style={{ backgroundColor: visibleLanguageColor(languageColor(lang.name), scheme) }} />
                    <span>{lang.name}</span>
                    <em>{formatPercent(lang.code, inspectedTotalCode)}</em>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        </div>

        <div className="directory-table-wrap">
          <table className="directory-table">
            <caption className="visually-hidden">{t("structure.tableCaption", { path: currentNode.path || currentNode.name })}</caption>
            <thead>
              <tr>
                <DirSortHeader label={t("structure.directory")} column="name" sortKey={sortKey} sortAsc={sortAsc} onToggle={() => toggleSort("name")} />
                <DirSortHeader label={t(`table.${lineUnit}`)} column="code" numeric sortKey={sortKey} sortAsc={sortAsc} onToggle={() => toggleSort("code")} />
                <th className="num" scope="col">{t("structure.share")}</th>
                <DirSortHeader label={t("table.files")} column="files" numeric sortKey={sortKey} sortAsc={sortAsc} onToggle={() => toggleSort("files")} />
              </tr>
            </thead>
            <tbody
              onMouseLeave={() => setHoveredKey(null)}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHoveredKey(null);
              }}
            >
              {sortedRows.map(({ node, key }) => {
                const drillable = canDrillInto(node) && node !== currentNode;
                const isHovered = hoveredKey === key;
                const rowVal = node.stats[unit];
                const sharePct = (rowVal / viewTotalMetric) * 100;
                const dotColor = node.isOther
                  ? "var(--fg-mute)"
                  : visibleLanguageColor(languageColor(node.primaryLanguage ?? ""), scheme);
                return (
                  <tr
                    key={key}
                    className={`${isHovered ? "hovered" : ""} ${drillable ? "drillable" : ""}`}
                    onMouseEnter={() => setHoveredKey(key)}
                  >
                    <td className="dir-name-cell">
                      <div className="dir-name-row">
                        <span className="lang-dot" style={{ backgroundColor: dotColor }} />
                        {drillable ? (
                          <button
                            type="button"
                            className="dir-drill-btn"
                            onFocus={() => setHoveredKey(key)}
                            onClick={() => {
                              setActivePath(node.path);
                              setHoveredKey(null);
                              focusBreadcrumbs();
                            }}
                          >
                            <Folder size={13} aria-hidden="true" />
                            <span>{node.name}</span>
                            <ChevronRight size={12} aria-hidden="true" />
                          </button>
                        ) : (
                          <span className="dir-leaf-name">{node.name}</span>
                        )}
                        {!node.isOther && node.path ? (
                          <a
                            className="dir-ext-link"
                            href={repoTreeUrl(report, node.path)}
                            target="_blank"
                            rel="noreferrer"
                            aria-label={t("structure.openDirOnGithub", { path: node.path })}
                            title={t("structure.openDirOnGithub", { path: node.path })}
                            onFocus={() => setHoveredKey(key)}
                          >
                            <ExternalLink size={12} aria-hidden="true" />
                          </a>
                        ) : null}
                      </div>
                      <div className="dir-bar-track" aria-hidden="true">
                        <span className="dir-bar-fill" style={{ width: `${Math.max(2, Math.min(100, sharePct))}%`, backgroundColor: dotColor }} />
                      </div>
                    </td>
                    <td className="num">{formatNumber(node.stats[lineUnit])}</td>
                    <td className="num">{formatPercent(rowVal, viewTotalMetric)}</td>
                    <td className="num">{formatNumber(node.stats.files)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

// Sortable <th> for the directory table: scope="col" + aria-sort carry the
// sort semantics to assistive tech; the ↑/↓ glyph is decorative and hidden
// from the a11y tree because aria-sort already states the direction.
function DirSortHeader({
  label,
  column,
  sortKey,
  sortAsc,
  onToggle,
  numeric,
}: {
  label: string;
  column: DirSortKey;
  sortKey: DirSortKey;
  sortAsc: boolean;
  onToggle: () => void;
  numeric?: boolean;
}) {
  const active = sortKey === column;
  return (
    <th
      className={numeric ? "num" : undefined}
      scope="col"
      aria-sort={active ? (sortAsc ? "ascending" : "descending") : undefined}
    >
      <button type="button" className="sort-btn" onClick={onToggle}>
        {label}
        {active ? <span aria-hidden="true">{sortAsc ? " ↑" : " ↓"}</span> : null}
      </button>
    </th>
  );
}
