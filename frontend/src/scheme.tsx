import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { usePrerenderedHome } from "./prerenderContext";
import type { Scheme } from "./types";

// Theme persistence. The inline <script> in index.html sets
// html[data-scheme] before first paint to avoid a flash; this module is the
// React-side source of truth once the app mounts.

const THEME_KEY = "octocounts.theme";

function systemScheme(): Scheme {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "matrix" : "paper";
}

function readStoredScheme(): Scheme | null {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "matrix" || value === "paper" ? value : null;
  } catch {
    return null;
  }
}

// ?theme=matrix|paper shares a shareable config through the URL (same idea as
// ?lng=): it wins over the stored preference, and the provider persists it on
// the next scheme effect — the link IS the configuration.
function readUrlScheme(): Scheme | null {
  try {
    const value = new URLSearchParams(window.location.search).get("theme");
    return value === "matrix" || value === "paper" ? value : null;
  } catch {
    return null;
  }
}

function preferredScheme(): Scheme {
  return readUrlScheme() ?? readStoredScheme() ?? systemScheme();
}

function persistScheme(scheme: Scheme) {
  try {
    localStorage.setItem(THEME_KEY, scheme);
  } catch {
    /* storage unavailable — theme still applies for the current page */
  }
}

const SchemeContext = createContext<{ scheme: Scheme; setScheme: (scheme: Scheme) => void }>({
  scheme: "matrix",
  setScheme: () => {},
});

// Single owner of the scheme state and the html[data-scheme] / document.lang
// side effects. Mount ONCE at the root: the previous per-component useScheme()
// hung a MutationObserver on <html> from every table row (260+ observers on a
// large report).
//
// On the prerendered homepage the scheme starts at the "matrix" default —
// the value the server rendered (theme-dependent renders: ThemeSwitch's icon,
// chart colors) must match between the served HTML and the first client
// render, or hydration diverges. The boot script has already set the correct
// html[data-scheme] before first paint, so there is no wrong-theme flash; on
// mount React adopts the visitor's real preference and only then starts
// writing dataset/persistence itself.
export function SchemeProvider({ children, hydrating = false }: { children: React.ReactNode; hydrating?: boolean }) {
  const { i18n } = useTranslation();
  const prerenderedHome = usePrerenderedHome();
  const deterministic = prerenderedHome || hydrating;
  const [scheme, setScheme] = useState<Scheme>(() => (deterministic ? "matrix" : preferredScheme()));
  const pendingAdoption = useRef(deterministic);

  useEffect(() => {
    if (pendingAdoption.current) {
      // First run on a hydrated home: adopt the boot script's choice instead
      // of overwriting html[data-scheme] with the server default.
      pendingAdoption.current = false;
      const preferred = preferredScheme();
      if (preferred !== scheme) {
        setScheme(preferred);
        return;
      }
    }
    document.documentElement.dataset.scheme = scheme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", scheme === "matrix" ? "#050a06" : "#f2eee4");
    persistScheme(scheme);
  }, [scheme]);

  useEffect(() => {
    // BCP 47 with the script subtag, matching the sitemap's hreflang and the
    // prerendered zh home's <html lang>.
    document.documentElement.lang = i18n.language === "zh" ? "zh-Hans" : i18n.language;
  }, [i18n.language]);

  return <SchemeContext.Provider value={{ scheme, setScheme }}>{children}</SchemeContext.Provider>;
}

function useSchemeToggle() {
  return useContext(SchemeContext);
}

export function useScheme(): Scheme {
  return useContext(SchemeContext).scheme;
}

export function ThemeSwitch() {
  const { t } = useTranslation();
  const { scheme, setScheme } = useSchemeToggle();
  const isNight = scheme === "matrix";
  // Stable accessible name + aria-pressed: a label that changes with state
  // ("Switch to day mode") contradicts the pressed state announced alongside
  // it, so screen readers hear both and can't tell which is authoritative.
  const label = t("theme.toggle");
  const stateHint = t(isNight ? "theme.switchToDay" : "theme.switchToNight");
  return (
    <button
      className="theme-toggle"
      type="button"
      onClick={() => setScheme(isNight ? "paper" : "matrix")}
      aria-label={label}
      aria-pressed={isNight}
      title={`${label} — ${stateHint}`}
    >
      <Sun className="theme-icon-sun" size={18} aria-hidden="true" />
      <Moon className="theme-icon-moon" size={18} aria-hidden="true" />
      <span className="visually-hidden">{label}</span>
    </button>
  );
}
