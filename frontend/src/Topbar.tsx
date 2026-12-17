import React, { useContext, useEffect, useRef, useState } from "react";
import { ChevronDown, Menu } from "lucide-react";
import { useTranslation } from "react-i18next";
import { sourceRepoUrl } from "./constants";
import { ExploreContext, exploreHref } from "./growth/ExploreContext";
import { ThemeSwitch } from "./scheme";
import { StoreLink } from "./StoreLink";

export const publicReportLinks = [
  { href: "/stats", key: "stats" },
  { href: "/recent", key: "recent" },
  { href: "/popular", key: "popular" },
  { href: "/trending", key: "trending" },
  { href: "/hall-of-monoliths", key: "hall" },
  { href: "/languages", key: "languages" },
];

type MenuId = "explore" | "tools" | "install" | "site";

export function Topbar() {
  const { t, i18n } = useTranslation();
  const { pathname, search } = useContext(ExploreContext);
  const path = pathname || window.location.pathname;
  const isHome = path === "/" || path === "/zh";
  const homePath = i18n.language === "zh" ? "/zh" : "/";
  const languageControls = (["en", "zh"] as const).map((language) => isHome ? (
    <a key={language} className="lang-btn" href={language === "zh" ? "/zh" : "/"} hrefLang={language === "zh" ? "zh-Hans" : "en"} aria-current={i18n.language === language ? "true" : undefined}>{language === "zh" ? "中文" : "EN"}</a>
  ) : (
    <button key={language} type="button" className="lang-btn" aria-current={i18n.language === language ? "true" : undefined} onClick={() => void import("./i18n").then(({ setLanguageForRender }) => setLanguageForRender(language))}>{language === "zh" ? "中文" : "EN"}</button>
  ));
  const [openMenu, setOpenMenu] = useState<MenuId | null>(null);
  const menuRefs = useRef<Record<MenuId, HTMLDetailsElement | null>>({ explore: null, tools: null, install: null, site: null });
  const isActive = (href: string) => path === href;

  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (!Object.values(menuRefs.current).some((menu) => menu?.contains(event.target as Node))) setOpenMenu(null);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, []);

  useEffect(() => { setOpenMenu(null); }, [path, search]);

  const closeOnEscape = (event: React.KeyboardEvent<HTMLDetailsElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    const summary = event.currentTarget.querySelector<HTMLElement>("summary");
    setOpenMenu(null);
    requestAnimationFrame(() => summary?.focus());
  };

  const menu = (id: MenuId, label: React.ReactNode, children: React.ReactNode) => (
    <details
      ref={(node) => { menuRefs.current[id] = node; }}
      className={`topbar-menu ${id === "install" ? "topbar-install" : ""} ${id === "site" ? "topbar-site-menu" : ""}`}
      open={openMenu === id}
      onKeyDown={closeOnEscape}
    >
      <summary
        onClick={(event) => {
          // Native details remains keyboard-operable; React owns the single
          // open state so an old menu cannot close the newly selected one.
          event.preventDefault();
          setOpenMenu((current) => current === id ? null : id);
        }}
        aria-expanded={openMenu === id}
        aria-controls={`topbar-popover-${id}`}
      >
        <span className="topbar-menu-label">{label}</span>
        {id === "install" ? <i className="install-dot" aria-hidden="true" /> : null}
        {id === "install" ? <span className="topbar-menu-short">{t("topbar.install")}</span> : null}
      </summary>
      <div className="topbar-popover" id={`topbar-popover-${id}`}>{children}</div>
    </details>
  );

  return (
    <header className="topbar">
      <a className="brand" href={homePath} aria-label={t("topbar.brandName")}>
        <div className="logo"><img src="/octocounts-logo-96.webp" alt="" width="96" height="96" /></div>
        <span className="brand-name">{t("topbar.brandName")}</span>
      </a>
      <nav className="topbar-nav" aria-label={t("topbar.navigation")}>
        <a href={homePath} aria-current={isHome ? "page" : undefined}>{t("topbar.analyze")}</a>
        {menu("explore", t("topbar.explore"), publicReportLinks.map((item) => (
          <a key={item.href} href={exploreHref(item.href, i18n.language)} aria-current={isActive(item.href) ? "page" : undefined}>{t(`growth.nav.${item.key}.label`)}</a>
        )))}
        {menu("tools", t("topbar.tools"), <>
          <a href="/compare" aria-current={isActive("/compare") ? "page" : undefined}>{t("topbar.compare")}</a>
          <a href="/diff" aria-current={isActive("/diff") ? "page" : undefined}>{t("topbar.diff")}</a>
          <a href="/badges" aria-current={isActive("/badges") ? "page" : undefined}>{t("topbar.badges")}</a>
        </>)}
        {menu("install", t("topbar.installExtension"), <>
          <StoreLink store="chrome" placement="topbar">{t("topbar.chrome")}</StoreLink>
          <StoreLink store="edge" placement="topbar">{t("topbar.edge")}</StoreLink>
          <StoreLink store="firefox" placement="topbar">{t("topbar.firefox")}</StoreLink>
        </>)}
      </nav>
      <div className="topbar-controls" role="group" aria-label={t("languageSwitcher.label")}>
        {languageControls}
        <ThemeSwitch />
        <a className="github-link icon-link" href={sourceRepoUrl} target="_blank" rel="noreferrer" aria-label={t("topbar.githubAria")}>GitHub</a>
      </div>
      {/* Mobile (<=720px) whole-site menu: the nav and controls above are
          display:none there and this panel carries them instead. Same
          topbar-menu machinery, so mutual exclusivity and Escape-to-focus
          behave exactly like the desktop menus. */}
      {menu("site", <>
        <Menu size={16} aria-hidden="true" />
        <span className="visually-hidden">{t("topbar.menu")}</span>
      </>, <>
        <div className="site-menu-group site-menu-preferences" role="group" aria-label={t("languageSwitcher.label")}>
          {languageControls}
          <ThemeSwitch />
          <a href={sourceRepoUrl} target="_blank" rel="noreferrer">GitHub</a>
        </div>
        {/* The menu's links get a real navigation landmark, mirroring the
            desktop .topbar-nav, so screen readers can jump to site
            navigation from the mobile menu too. */}
        <nav aria-label={t("topbar.navigation")}>
          <a href={homePath} aria-current={isHome ? "page" : undefined}>{t("topbar.analyze")}</a>
          <details className="site-menu-section">
            <summary>{t("topbar.explore")}<ChevronDown size={14} aria-hidden="true" /></summary>
            <div className="site-menu-group">
              {publicReportLinks.map((item) => (
                <a key={item.href} href={exploreHref(item.href, i18n.language)} aria-current={isActive(item.href) ? "page" : undefined}>{t(`growth.nav.${item.key}.label`)}</a>
              ))}
            </div>
          </details>
          <details className="site-menu-section">
            <summary>{t("topbar.tools")}<ChevronDown size={14} aria-hidden="true" /></summary>
            <div className="site-menu-group">
              <a href="/compare" aria-current={isActive("/compare") ? "page" : undefined}>{t("topbar.compare")}</a>
              <a href="/diff" aria-current={isActive("/diff") ? "page" : undefined}>{t("topbar.diff")}</a>
              <a href="/badges" aria-current={isActive("/badges") ? "page" : undefined}>{t("topbar.badges")}</a>
            </div>
          </details>
          <details className="site-menu-section">
            <summary>{t("topbar.installExtension")}<ChevronDown size={14} aria-hidden="true" /></summary>
            <div className="site-menu-group">
              <a href="/extension" aria-current={isActive("/extension") ? "page" : undefined}>{t("extensionSection.learnMore")}</a>
              <StoreLink store="chrome" placement="topbar">{t("topbar.chrome")}</StoreLink>
              <StoreLink store="edge" placement="topbar">{t("topbar.edge")}</StoreLink>
              <StoreLink store="firefox" placement="topbar">{t("topbar.firefox")}</StoreLink>
            </div>
          </details>
        </nav>
      </>)}
    </header>
  );
}
