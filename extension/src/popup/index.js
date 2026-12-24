import { t, getLocale } from '../i18n/index.js';
import { getSettings } from '../shared/settings.js';
import { BUILD_INFO } from '../shared/buildInfo.js';
import { parseRoute, fingerprintHash } from '../content/github-dom.js';
import { isLoginSupported, getAuthState } from '../shared/github-auth.js';
import { errorMessage } from '../shared/errors.js';

const $ = id => document.getElementById(id);

const ISSUE_NEW_URL = 'https://github.com/huanglizhuo/OctoCounts/issues/new';
const ISSUE_SEARCH_URL = 'https://github.com/huanglizhuo/OctoCounts/issues';
const ISSUE_TEMPLATE = 'dom-mount-failure.yml';
const REPORTED_KEY = 'reportedDomFingerprints';
const REPORTED_MAX = 20;
// GitHub rejects very long issue URLs, so the prefilled body is capped and the
// copy button carries the untruncated version.
const ISSUE_BODY_MAX = 4000;

$('logoMark').src = chrome.runtime.getURL('icons/icon48.png');
applyTranslations();

function applyTranslations() {
  document.documentElement.lang = getLocale();
  document.title = t('popup.title');
  $('errorDismiss').setAttribute('aria-label', t('popup.dismissError'));

  $('groupBehaviorLabel').textContent    = t('popup.groupBehavior');
  $('groupAppearanceLabel').textContent  = t('popup.groupAppearance');
  $('groupCacheLabel').textContent       = t('popup.groupCache');

  $('silentUntilSuccessLabel').textContent  = t('popup.silentUntilSuccess');
  $('replaceGhLanguagesLabel').textContent  = t('popup.replaceGhLanguages');
  $('skipForksLabel').textContent           = t('popup.skipForks');
  $('hintSkipForksDesc').textContent        = t('popup.hintSkipForks');
  $('hintSilentDesc').textContent           = t('popup.hintSilent');
  $('hintReplaceGhDesc').textContent        = t('popup.hintReplaceGhLanguages');

  $('cardPlacementLabel').textContent    = t('popup.position');
  $('hintPosition').textContent          = t('popup.hintPosition');
  const placementOpts = $('cardPlacement').querySelectorAll('option');
  if (placementOpts[0]) placementOpts[0].textContent = t('popup.positionTop');
  if (placementOpts[1]) placementOpts[1].textContent = t('popup.positionBottom');

  $('cardTitleLabel').textContent  = t('popup.cardTitle');
  $('cardTitle').placeholder       = t('popup.cardTitlePlaceholder');
  $('hintCardTitle').textContent   = t('popup.hintCardTitle');

  $('showStarHistoryLabel').textContent  = t('popup.showStarHistory');
  $('hintShowStarHistoryDesc').textContent = t('popup.hintShowStarHistory');
  $('groupGithubAccountLabel').textContent = t('popup.groupGithubAccount');
  $('hintGithubAccountDesc').textContent   = t('popup.hintGithubAccount');

  $('cacheTtlLabel').textContent  = t('popup.cacheTtl');
  $('hintCacheTtl').textContent   = t('popup.hintCacheTtl');
  const ttlOpts = $('cacheTtl').querySelectorAll('option');
  if (ttlOpts[0]) ttlOpts[0].textContent = t('popup.ttl1h');
  if (ttlOpts[1]) ttlOpts[1].textContent = t('popup.ttl6h');
  if (ttlOpts[2]) ttlOpts[2].textContent = t('popup.ttl24h');
  if (ttlOpts[3]) ttlOpts[3].textContent = t('popup.ttl7d');
  if (ttlOpts[4]) ttlOpts[4].textContent = t('popup.ttlNever');

  $('footerPrivacy').textContent   = t('popup.privacyNote');
  $('footerIssueLink').textContent = t('popup.reportIssue');
  $('footerStarLink').textContent  = t('popup.starRepo');
  $('welcomeText').textContent     = t('popup.welcomeHint');
  $('tabStatus').textContent       = t('popup.tabStatusIdle');
}

async function load() {
  // getSettings, not a raw storage read: it also performs the one-time
  // skipForks migration, so the checkbox shows what the content script sees.
  const sync = await getSettings();

  $('silentUntilSuccess').checked = sync.silentUntilSuccess === true;
  if (!cardTitleDirty) $('cardTitle').value = sync.cardTitle || '';
  $('cardPlacement').value        = sync.cardPlacement || 'top';
  $('replaceGhLanguages').checked = sync.replaceGhLanguages !== false;
  $('skipForks').checked          = sync.skipForks !== false;
  $('showStarHistory').checked    = sync.showStarHistory !== false;
  $('cacheTtl').value             = String(sync.cacheTtlMs);
}

async function save() {
  await chrome.storage.sync.set({
    silentUntilSuccess: $('silentUntilSuccess').checked,
    cardTitle:          $('cardTitle').value.trim(),
    cardPlacement:      $('cardPlacement').value === 'bottom' ? 'bottom' : 'top',
    replaceGhLanguages: $('replaceGhLanguages').checked,
    skipForks:          $('skipForks').checked,
    showStarHistory:    $('showStarHistory').checked,
    cacheTtlMs:         Number($('cacheTtl').value),
  });
}

document.querySelectorAll('input, select, textarea').forEach(el => {
  el.addEventListener('change', save);
});

// `change` only fires on blur, and a click outside the popup closes the
// window before that blur lands — a typed card title would be lost. A short
// `input` debounce saves while the user is still typing.
let cardTitleSaveTimer = null;
let cardTitleDirty = false;

function flushCardTitleSave() {
  if (cardTitleSaveTimer === null) return;
  clearTimeout(cardTitleSaveTimer);
  cardTitleSaveTimer = null;
  save().catch(() => {});
}

$('cardTitle').addEventListener('input', () => {
  cardTitleDirty = true;
  clearTimeout(cardTitleSaveTimer);
  cardTitleSaveTimer = setTimeout(() => {
    cardTitleSaveTimer = null;
    save().catch(() => {});
  }, 250);
});
$('cardTitle').addEventListener('change', flushCardTitleSave);
document.addEventListener('pagehide', flushCardTitleSave);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushCardTitleSave();
});

initForkSkipBanner();
initClearCache();
setFooterVersion();
load().catch(() => {});

// Compute initial async states in parallel, then apply banner/card DOM updates
// in one synchronous commit so settings rows never shift piecemeal mid-click.
Promise.allSettled([
  prepareError(),
  preparePageStatus(),
  prepareGithubAccount(),
]).then(results => {
  for (const result of results) {
    if (result.status === 'fulfilled') result.value();
  }
});

function setFooterVersion() {
  $('footerVersion').textContent = `v${BUILD_INFO.version}`;
}

async function prepareWelcomeBanner() {
  let show = false;
  try {
    const { welcomed } = await chrome.storage.local.get('welcomed');
    show = !welcomed;
  } catch (_) {}
  return () => {
    setTabStatus('idle');
    if (show) $('welcomeSection').hidden = false;
  };
}

async function preparePageStatus() {
  let tab;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch (_) { return () => {}; }
  if (!tab?.id) return () => {};

  const isGithubTab = tab.url && tab.url.startsWith('https://github.com/');
  if (!isGithubTab) return prepareWelcomeBanner();

  const status = await chrome.tabs.sendMessage(tab.id, { type: 'GET_PAGE_STATUS' }).catch(() => null);
  if (!status) {
    if (isRepoTabUrl(tab.url)) {
      return () => {
        setTabStatus('idle');
        showPageConnectionNotice(tab.id);
      };
    }
    return prepareWelcomeBanner();
  }
  if (status.isPrivateRepo) {
    return () => {
      $('noticeText').textContent = t('popup.privateNotice');
      $('noticeSection').hidden = false;
      setTabStatus('private');
    };
  }
  if (!status.isRepoPage) return prepareWelcomeBanner();

  chrome.storage.local.set({ welcomed: true }).catch(() => {});

  const applyPill = status.owner && status.repo
    ? await prepareRepoPill(status.owner, status.repo).catch(() => () => {})
    : () => {};
  // A skipped fork is configured behavior that is otherwise invisible on the page.
  // GitHub subfolder pages have no sidebar. Point at the page where the card is.
  // The detailed analysis error card below reads from lastError.
  const applyMountFailure = status.mountState === 'mount_failed' || status.mountState === 'visibility_unknown'
    ? await prepareMountFailure(tab, status.mountState)
    : () => {};

  return () => {
    setTabStatus('active');
    applyPill();
    if (status.mountState === 'skipped_fork') $('forkSkipSection').hidden = false;
    if (status.mountState === 'tree_view' && status.owner && status.repo) {
      showTreeViewBanner(tab, status.owner, status.repo, status.ref, status.folder);
    }
    if (status.mountState === 'api_error') {
      $('noticeText').textContent = t('card.error.title');
      $('noticeSection').hidden = false;
    }
    applyMountFailure();
  };
}

function showPageConnectionNotice(tabId) {
  $('pageConnectionText').textContent = t('popup.pageConnection');
  const reload = $('pageConnectionReload');
  reload.textContent = t('popup.reloadPage');
  reload.addEventListener('click', async () => {
    reload.disabled = true;
    try {
      await chrome.tabs.reload(tabId);
      window.close();
    } catch (_) {
      reload.disabled = false;
    }
  });
  $('pageConnectionSection').hidden = false;
}

function isRepoTabUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'github.com') return false;
    return parseRoute(parsed.pathname) !== null;
  } catch (_) {
    return false;
  }
}

/* ── "card did not appear" report ────────────────────────────────────────── */

async function prepareMountFailure(tab, reason) {
  let diagnostics = null;
  try {
    diagnostics = await chrome.tabs.sendMessage(tab.id, { type: 'GET_MOUNT_DIAGNOSTICS' });
  } catch (_) {}

  const route = (() => {
    try { return parseRoute(new URL(tab.url).pathname); } catch (_) { return null; }
  })();

  const fingerprint = diagnostics?.fingerprint ?? null;
  const hash = diagnostics?.hash ?? fingerprintHash({ strategy: reason, moduleClasses: [], trace: [] });
  const reportText = buildReportText({ reason, route, fingerprint, hash });

  const section = $('mountFailSection');
  const detail  = $('mountFailDetail');
  const toggle  = $('mountFailToggle');
  const report  = $('mountFailReport');
  const copy    = $('mountFailCopy');

  const alreadyReported = await isAlreadyReported(hash);

  const text = alreadyReported ? t('popup.mountFailKnown', { hash }) : t('popup.mountFail');
  const reportLabel = alreadyReported ? t('popup.mountFailViewIssue') : t('popup.mountFailReport');

  return () => {
    $('mountFailText').textContent = text;
    detail.textContent = reportText;
    toggle.textContent = t('popup.showDetails');
    toggle.addEventListener('click', () => {
      const wasHidden = detail.hidden;
      detail.hidden = !wasHidden;
      toggle.textContent = wasHidden ? t('popup.hideDetails') : t('popup.showDetails');
      toggle.setAttribute('aria-expanded', String(wasHidden));
    });

    let copyTimer = null;
    copy.textContent = t('popup.mountFailCopy');
    copy.addEventListener('click', () => {
      navigator.clipboard.writeText(reportText).then(() => {
        copy.textContent = t('popup.mountFailCopied');
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => { copy.textContent = t('popup.mountFailCopy'); }, 1500);
      }).catch(() => {});
    });

    // Already-reported fingerprints link to the existing thread instead of
    // inviting a duplicate: one GitHub redesign hits every user at once.
    report.textContent = reportLabel;
    report.addEventListener('click', async () => {
      if (alreadyReported) {
        chrome.tabs.create({ url: `${ISSUE_SEARCH_URL}?q=${encodeURIComponent(`is:issue ${hash}`)}` });
        return;
      }
      await rememberReported(hash);
      chrome.tabs.create({ url: buildIssueUrl(hash, reportText) });
    });

    section.hidden = false;
  };
}

function buildReportText({ reason, route, fingerprint, hash }) {
  const lines = [
    `Fingerprint: ${hash}`,
    `Reason: ${reason}`,
    `Extension: v${BUILD_INFO.version} (${BUILD_INFO.target})`,
    `Extension locale: ${chrome.i18n?.getUILanguage?.() ?? 'unknown'}`,
    `User agent: ${navigator.userAgent}`,
    `Repository: ${route ? `${route.owner}/${route.repo}` : 'unknown'}`,
    `Route: ${route?.isTreeView ? 'tree' : 'repo-home'}`,
  ];

  if (!fingerprint) {
    lines.push('', 'No page diagnostics available (content script did not respond).');
    return lines.join('\n');
  }

  lines.push(
    `GitHub UI language: ${fingerprint.htmlLang ?? 'unknown'}`,
    `Has legacy .BorderGrid: ${fingerprint.hasLegacyGrid}`,
    `Has CSS-module borderGrid: ${fingerprint.hasModuleGrid}`,
    `Has repo page signal: ${fingerprint.hasRepoSignal}`,
    `Resolved strategy: ${fingerprint.strategy ?? 'none'}`,
    '',
    'Strategy trace:',
    ...(fingerprint.trace ?? []).map(e => `  - ${e.strategy}: ${e.ok ? 'ok' : (e.reason ?? 'rejected')}`),
    '',
    `Section anchors found: ${formatAnchorKinds(fingerprint.anchorKinds)}`,
    '',
    'Sidebar headings:',
    ...(fingerprint.headings ?? []).map(h => `  - ${h}`),
    '',
    'CSS module class names:',
    ...(fingerprint.moduleClasses ?? []).map(c => `  - ${c}`),
  );

  return lines.join('\n');
}

function formatAnchorKinds(anchorKinds) {
  const entries = Object.entries(anchorKinds ?? {});
  if (entries.length === 0) return 'none';
  return entries.map(([kind, count]) => `${kind}×${count}`).join(', ');
}

function buildIssueUrl(hash, reportText) {
  const body = reportText.length > ISSUE_BODY_MAX
    ? `${reportText.slice(0, ISSUE_BODY_MAX)}\n… truncated, full report copied separately`
    : reportText;
  const params = new URLSearchParams({
    template: ISSUE_TEMPLATE,
    title: `[dom] card not inserted (${hash})`,
    diagnostics: body,
  });
  return `${ISSUE_NEW_URL}?${params.toString()}`;
}

async function isAlreadyReported(hash) {
  try {
    const stored = await chrome.storage.local.get(REPORTED_KEY);
    return Array.isArray(stored[REPORTED_KEY]) && stored[REPORTED_KEY].includes(hash);
  } catch (_) {
    return false;
  }
}

async function rememberReported(hash) {
  try {
    const stored = await chrome.storage.local.get(REPORTED_KEY);
    const list = Array.isArray(stored[REPORTED_KEY]) ? stored[REPORTED_KEY] : [];
    if (list.includes(hash)) return;
    await chrome.storage.local.set({
      [REPORTED_KEY]: [...list, hash].slice(-REPORTED_MAX),
    });
  } catch (_) {}
}

async function prepareRepoPill(owner, repo) {
  const storageKey = `disabled::${owner}/${repo}`;
  const result = await chrome.storage.local.get(storageKey);
  let disabled = result[storageKey] === true;

  return () => {
    const pill = $('tabStatus');
    pill.disabled = false;
    renderPillState(pill, disabled);

    pill.addEventListener('click', async () => {
      disabled = !disabled;
      if (disabled) {
        await chrome.storage.local.set({ [storageKey]: true });
      } else {
        await chrome.storage.local.remove(storageKey);
      }
      renderPillState(pill, disabled);
    });
  };
}

function renderPillState(pill, disabled) {
  pill.setAttribute('aria-pressed', String(!disabled));
  if (disabled) {
    pill.className   = 'status-pill status-pill--idle';
    pill.textContent = t('popup.tabStatusRepoOff');
  } else {
    pill.className   = 'status-pill status-pill--active';
    pill.textContent = t('popup.tabStatusActive');
  }
}

function setTabStatus(state) {
  const el = $('tabStatus');
  el.disabled = true;
  el.removeAttribute('aria-pressed');
  el.className = `status-pill status-pill--${state}`;
  const key = state === 'active'  ? 'tabStatusActive'
    : state === 'private' ? 'tabStatusPrivate'
    : 'tabStatusIdle';
  el.textContent = t(`popup.${key}`);
}

async function prepareError() {
  const { lastError } = await chrome.storage.local.get('lastError');
  if (!lastError) return () => {};

  return () => {
    const section = $('errorSection');

    $('errorTitle').textContent   = errorMessage(lastError);
    $('errorRepo').textContent    = `${lastError.owner}/${lastError.repo}`;
    $('errorMessage').textContent = lastError.message || '';
    $('errorCode').textContent    = lastError.code ? `code: ${lastError.code}` : '';

    if (lastError.timestamp) {
      $('errorTime').textContent = new Date(lastError.timestamp).toLocaleString();
    }

    const detailEl  = $('errorDetail');
    const toggleBtn = $('errorToggleDetail');
    const lines = [];
    if (lastError.status)  lines.push(`HTTP status: ${lastError.status}`);
    if (lastError.code)    lines.push(`Code: ${lastError.code}`);
    if (lastError.message) lines.push(`Message: ${lastError.message}`);
    if (lastError.detail)  lines.push('', String(lastError.detail).trim());
    const detailText = lines.join('\n');

    toggleBtn.setAttribute('aria-expanded', 'false');
    if (detailText) {
      detailEl.textContent    = detailText;
      toggleBtn.hidden        = false;
      toggleBtn.textContent   = t('popup.showDetails');
      toggleBtn.addEventListener('click', () => {
        const wasHidden = detailEl.hidden;
        detailEl.hidden = !wasHidden;
        toggleBtn.textContent = wasHidden ? t('popup.hideDetails') : t('popup.showDetails');
        toggleBtn.setAttribute('aria-expanded', String(wasHidden));
      });
    }

    $('errorDismiss').addEventListener('click', async () => {
      await chrome.storage.local.remove('lastError');
      section.hidden = true;
    });

    section.hidden = false;
  };
}

/* ── fork-skip banner ────────────────────────────────────────────────────── */

function initForkSkipBanner() {
  $('forkSkipText').textContent   = t('popup.forkSkipped');
  $('forkSkipEnable').textContent = t('popup.forkSkippedEnable');

  // The content script watches chrome.storage.onChanged, so this one write is
  // enough for the card to appear on the page behind the popup.
  $('forkSkipEnable').addEventListener('click', async () => {
    try {
      await chrome.storage.sync.set({ skipForks: false });
      $('skipForks').checked = false;
      $('forkSkipSection').hidden = true;
    } catch (_) {}
  });
}

/* ── subfolder (tree view) banner ─────────────────────────────────────────── */

function showTreeViewBanner(tab, owner, repo, ref = '', folder = '') {
  $('treeViewText').textContent = t('popup.treeViewHidden');
  const btn = $('treeViewOpenRoot');
  btn.textContent = t('popup.treeViewOpenRoot');
  btn.addEventListener('click', () => {
    chrome.tabs.update(tab.id, { url: `https://github.com/${owner}/${repo}` });
  });
  $('treeViewSection').hidden = false;

  if (folder) {
    chrome.runtime
      .sendMessage({ type: 'LOOKUP_FOLDER_STATS', owner, repo, ref, folder })
      .then(match => {
        if (!match?.stats || $('treeViewSection').hidden) return;
        const pct = match.totalCode > 0
          ? `${((match.stats.code / match.totalCode) * 100).toFixed(1)}%`
          : '0%';
        const code = match.stats.code >= 1000
          ? `${(match.stats.code / 1000).toFixed(1)}k`
          : String(match.stats.code);
        $('treeViewText').textContent = t('popup.treeViewFolderStats', {
          path: match.path,
          code,
          pct,
        });
      })
      .catch(() => {});
  }
}

/* ── GitHub account (star history login) ─────────────────────────────────── */

async function prepareGithubAccount() {
  if (!isLoginSupported()) return () => {}; // card stays hidden — see github-auth.js

  const auth = await getAuthState().catch(() => ({ loggedIn: false, login: null }));

  return () => {
    $('githubAccountCard').hidden = false;

    const loginBtn  = $('githubLoginBtn');
    const logoutBtn = $('githubLogoutBtn');

    applyGithubAccountState(auth);

    loginBtn.addEventListener('click', async () => {
      loginBtn.disabled = true;
      loginBtn.textContent = t('popup.githubLoggingIn');
      try {
        const reply = await chrome.runtime.sendMessage({ type: 'GITHUB_LOGIN' });
        if (!reply?.login) throw new Error('Login failed');
        await renderGithubAccountState();
      } catch (_) {
        const status = $('githubAccountStatus');
        status.textContent = t('popup.githubLoginFailed');
        status.setAttribute('role', 'alert');
        status.className = 'row-label row-label--err';
      } finally {
        loginBtn.disabled = false;
        loginBtn.textContent = t('popup.githubLogin');
      }
    });

    logoutBtn.addEventListener('click', async () => {
      logoutBtn.disabled = true;
      try {
        await chrome.runtime.sendMessage({ type: 'GITHUB_LOGOUT' });
      } catch (_) {
        // Storage state is re-read below either way; the button must never be
        // left disabled because a message round-trip failed.
      } finally {
        logoutBtn.disabled = false;
        await renderGithubAccountState();
      }
    });
  };
}

async function renderGithubAccountState() {
  applyGithubAccountState(await getAuthState());
}

function applyGithubAccountState({ loggedIn, login }) {
  const status = $('githubAccountStatus');
  status.className = 'row-label';
  status.removeAttribute('role');
  status.textContent = loggedIn
    ? t('popup.githubConnectedAs', { login })
    : t('popup.githubNotConnected');
  $('githubLoginBtn').hidden  = loggedIn;
  $('githubLoginBtn').textContent = t('popup.githubLogin');
  $('githubLogoutBtn').hidden = !loggedIn;
  $('githubLogoutBtn').textContent = t('popup.githubDisconnect');
}

function initClearCache() {
  const btn    = $('clearCache');
  const label  = $('clearCacheBtn');
  const status = $('clearCacheStatus');
  let timer    = null;

  const baseLabel = t('popup.clearCache');
  label.textContent = baseLabel;

  async function refreshCount() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'COUNT_CACHE' });
      const n = res?.count ?? 0;
      label.textContent = n > 0 ? `${baseLabel} (${n})` : baseLabel;
    } catch (_) {}
  }
  refreshCount();

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'CLEAR_CACHE' });
      if (!Number.isInteger(res?.cleared)) throw new Error('Cache clear failed');
      status.textContent = t('popup.clearCacheSuccess', { count: res.cleared });
      status.className   = 'cache-status cache-status--ok';
      refreshCount();
    } catch (_) {
      status.textContent = t('popup.clearCacheFail');
      status.className   = 'cache-status cache-status--err';
    } finally {
      status.hidden  = false;
      btn.disabled   = false;
      clearTimeout(timer);
      timer = setTimeout(() => { status.hidden = true; }, 2500);
    }
  });
}
