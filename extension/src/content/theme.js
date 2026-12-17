/*
 * GitHub tracks the active theme in attributes on <html> (data-color-mode,
 * plus data-dark-theme / data-light-theme for the dimmed / high-contrast
 * variants). The sidebar card and the detail panel both need to follow it
 * live, so the reader and the watcher live here exactly once.
 */

export function getTheme() {
  const mode = document.documentElement.dataset.colorMode;
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/**
 * Keeps `host`'s data-theme attribute in step with GitHub's theme (the
 * color-mode attribute, the named dark/light theme, or the OS preference).
 * `onChange(theme)` fires on every observed switch, including once at attach
 * time. Returns a disconnector — callers must run it when the host goes away,
 * or the documentElement observer and matchMedia listener leak.
 */
export function observeTheme(host, onChange) {
  const sync = () => {
    const theme = getTheme();
    host.setAttribute('data-theme', theme);
    onChange?.(theme);
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-color-mode', 'data-dark-theme', 'data-light-theme'],
  });
  const mql = window.matchMedia('(prefers-color-scheme: dark)');
  mql.addEventListener('change', sync);
  return () => {
    observer.disconnect();
    mql.removeEventListener('change', sync);
  };
}
