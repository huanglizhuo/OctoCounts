import { ExternalLink } from "lucide-react";
import { useTranslation } from "react-i18next";
import { defaultRepoUrl, extensionInfo } from "./constants";
import { StoreLink } from "./StoreLink";

export default function BrowserExtensionSection({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  const features = (t("extensionSection.features", { returnObjects: true }) as string[]).slice(0, compact ? 3 : undefined);
  const previewAlt = t("extensionSection.previewAlt");

  /* Both scheme variants ship in the DOM; html[data-scheme] owns which one
     paints (same hydration-safe pattern as .theme-icon-sun/.theme-icon-moon),
     so a prefers-color-scheme <source> can never fight the manual theme
     switch. The hidden variant is display:none, so its lazy bitmap never
     starts loading below the 980px compact breakpoint either.
     Compact sizes derivation from styles.css: below 980px
     `.extension-panel-compact .extension-preview` is display:none, so the
     lazy image never loads there; above 980px the preview column box is
     ~318–409px wide, but the bitmap is capped by `max-height: 154px` +
     aspect-ratio 16/10 + object-fit: contain, so at most 154 × 1.6 ≈ 246px
     of it is ever painted. Declaring the painted slot (240px, rounded down
     so the 480w file is the exact 2x pick) selects: 320w at 1x, 480w at 2x
     (≈1.95x real density — no upscaling), 768w at 3x. No 1280w candidate:
     3x of 240 is 720, under 768.
     Full promo (/extension-style hero): the panel drops to one column at
     the 980px CSS breakpoint (not 900) and the preview column takes the
     1.35fr share ≈ 62% of the panel above it, so sizes tracks that; the
     1280w file stays available for high-DPR. */
  return (
    <div className={`extension-panel ${compact ? "extension-panel-compact" : ""}`}>
      <div className="extension-preview">
        {compact ? (
          <>
            <img
              className="extension-preview-dark"
              src="/octocounts-dark-card-480.webp"
              srcSet="/octocounts-dark-card-320.webp 320w, /octocounts-dark-card-480.webp 480w, /octocounts-dark-card-768.webp 768w"
              sizes="(max-width: 980px) 100vw, 240px"
              alt={previewAlt}
              loading="lazy" width="480" height="300"
            />
            <img
              className="extension-preview-light"
              src="/octocounts-light-card-480.webp"
              srcSet="/octocounts-light-card-320.webp 320w, /octocounts-light-card-480.webp 480w, /octocounts-light-card-768.webp 768w"
              sizes="(max-width: 980px) 100vw, 240px"
              alt={previewAlt}
              loading="lazy" width="480" height="300"
            />
          </>
        ) : (
          <>
            <img
              className="extension-preview-dark"
              src="/octocounts-dark-card-768.webp"
              srcSet="/octocounts-dark-card-768.webp 768w, /octocounts-dark-card.webp 1280w"
              sizes="(max-width: 980px) 100vw, 62vw"
              alt={previewAlt}
              loading="lazy" width="1280" height="800"
            />
            <img
              className="extension-preview-light"
              src="/octocounts-light-card-768.webp"
              srcSet="/octocounts-light-card-768.webp 768w, /octocounts-light-card.webp 1280w"
              sizes="(max-width: 980px) 100vw, 62vw"
              alt={previewAlt}
              loading="lazy" width="1280" height="800"
            />
          </>
        )}
      </div>
      <div className="extension-copy">
        <div className="terminal-label">{t("extensionSection.terminalLabel")}</div>
        <h3>{t("extensionSection.name")}</h3>
        <p>{t("extensionSection.description")}</p>
        {/* Live store figures (constants.ts), shown per the no-hidden-evidence
            brand rule; once the rating count grows this line is also what makes
            an aggregateRating JSON-LD block policy-compliant on this page. */}
        <p className="extension-rating">
          <span className="extension-rating-stars" aria-hidden="true">★★★★★</span>{" "}
          {t("extensionSection.chromeRating", extensionInfo.chromeRating)}
        </p>
        <ul className="extension-features">
          {features.map((feature) => <li key={feature}>{feature}</li>)}
        </ul>
        <div className="extension-actions">
          <a className="copybtn" href="/extension">{t("extensionSection.learnMore")}</a>
          <StoreLink store="chrome" placement="extension_section" className="btn install-btn primary-install">
            {t("extensionSection.installChrome")}
          </StoreLink>
          {/* Pre-rendered coarse-pointer replacement for the install buttons —
              toggled purely by the pointer:coarse media block in styles.css. */}
          <p className="mobile-install-note">
            {t("extensionSection.desktopOnly")} <a href="/extension">{t("extensionSection.learnMore")}</a>
          </p>
          {compact ? (
            <details className="extension-other-stores">
              {/* Summary names the two stores so visitors can tell without
                  opening it whether their browser is covered. */}
              <summary>{t("topbar.edge")} & {t("topbar.firefox")}</summary>
              <div>
                <StoreLink store="edge" placement="extension_section" className="copybtn install-btn secondary-install" size={14}>{t("extensionSection.installEdge")}</StoreLink>
                <StoreLink store="firefox" placement="extension_section" className="copybtn install-btn secondary-install" size={14}>{t("extensionSection.installFirefox")}</StoreLink>
              </div>
            </details>
          ) : <>
            <StoreLink store="edge" placement="extension_section" className="copybtn install-btn secondary-install" size={14}>{t("extensionSection.installEdge")}</StoreLink>
            <StoreLink store="firefox" placement="extension_section" className="copybtn install-btn secondary-install" size={14}>{t("extensionSection.installFirefox")}</StoreLink>
            <a className="copybtn" href={defaultRepoUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={14} />
              {t("extensionSection.viewSource")}
            </a>
          </>}
        </div>
      </div>
    </div>
  );
}
