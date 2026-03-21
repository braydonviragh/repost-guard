'use strict';

/* =========================================================================
 *  Repost Guard — Content Script
 *  Injected into Reddit pages. Detects create/view pages, monitors input,
 *  and injects a results panel showing similar posts.
 *  No external dependencies.
 *  Cross-browser compatible: Chrome, Firefox, Edge, and other Chromium browsers.
 * ========================================================================= */

// Cross-browser API support
const browser_api = typeof browser !== 'undefined' ? browser : chrome;

// ── Constants ────────────────────────────────────────────────────────────────

const DEBOUNCE_MS = 1500;
const BOOT_RETRY_LIMIT = 10;
const BOOT_RETRY_INTERVAL = 500;
const NAV_SETTLE_DELAY = 500;
const NAV_POLL_INTERVAL = 1000;

const SEVERITY_ALERT_THRESHOLD = 0.45;
const SEVERITY_CAUTION_THRESHOLD = 0.25;

const TITLE_SELECTORS_CREATE = [
  // New Reddit - custom web components
  'faceplate-textarea-input[name="title"]',
  'faceplate-textarea-input[name="title"] textarea',
  // Standard form fields
  'textarea[name="title"]',
  'input[name="title"]',
  'textarea[placeholder*="title" i]',
  'input[placeholder*="title" i]',
  // Fallback
  'shreddit-composer textarea:first-of-type',
  '[data-testid="post-title"] textarea',
  '[data-testid="post-title"] input',
  'div[class*="title"] textarea',
  'div[class*="title"] input[type="text"]',
];

const BODY_SELECTORS_CREATE = [
  // New Reddit - contenteditable div in shreddit-composer
  'shreddit-composer [slot="rte"][contenteditable]',
  'shreddit-composer [contenteditable][data-lexical-editor]',
  // Standard textareas
  'textarea[name="body"]',
  'textarea[placeholder*="text" i]',
  'textarea[placeholder*="body" i]',
  // Fallback
  '[data-testid="post-body"] textarea',
  'div[class*="RichTextJSON"] [contenteditable="true"]',
  'div[contenteditable="true"][role="textbox"]',
];

const TITLE_SELECTORS_VIEW = [
  'h1[slot="title"]',
  'div[data-testid="post-title"]',
  'shreddit-post h1',
  'h1.Post__title',
  'h1[class*="title"]',
  'a.title',
  'p[class*="title"] a',
];

const PANEL_INSERT_SELECTORS_VIEW = [
  'shreddit-post',
  '[data-testid="post-container"]',
  'div[class*="Post"]',
  '.sitetable .thing:first-child',
];

// ── State ────────────────────────────────────────────────────────────────────

let debounceTimer = null;
let initDone = false;
let lastHref = location.href;
let bootAttempt = 0;
let bootTimer = null;

// ── Utility: HTML Escaping ───────────────────────────────────────────────────

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── Utility: Relative Time ───────────────────────────────────────────────────

function relativeTime(utcTimestamp) {
  if (!utcTimestamp || typeof utcTimestamp !== 'number') return '';

  const now = Date.now() / 1000;
  const diff = Math.max(0, now - utcTimestamp);

  const minute = 60;
  const hour = 3600;
  const day = 86400;
  const week = 604800;
  const month = 2592000;  // ~30 days
  const year = 31536000;  // ~365 days

  if (diff < minute) return 'now';
  if (diff < hour) return Math.floor(diff / minute) + 'm';
  if (diff < day) return Math.floor(diff / hour) + 'h';
  if (diff < week) return Math.floor(diff / day) + 'd';
  if (diff < month) return Math.floor(diff / week) + 'w';
  if (diff < year) return Math.floor(diff / month) + 'mo';
  return Math.floor(diff / year) + 'y';
}

// ── Utility: DOM Helpers ─────────────────────────────────────────────────────

/**
 * Find the first element matching any selector in the list.
 */
function queryFirst(selectors, root) {
  const base = root || document;
  for (const sel of selectors) {
    try {
      const el = base.querySelector(sel);
      if (el) return el;
    } catch (_) {
      // Invalid selector, skip
    }
  }
  return null;
}

/**
 * Get text content from an element, handling contenteditable divs.
 */
function getInputValue(el) {
  if (!el) return '';

  // Standard form inputs
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    return el.value || '';
  }

  // Custom web components (faceplate-textarea-input, etc.)
  if (typeof el.value === 'string') {
    return el.value;
  }

  // contenteditable divs
  return el.textContent || el.innerText || '';
}

// ── Utility: Severity ────────────────────────────────────────────────────────

function getSeverity(score) {
  if (score >= SEVERITY_ALERT_THRESHOLD) return 'alert';
  if (score >= SEVERITY_CAUTION_THRESHOLD) return 'caution';
  return 'info';
}

function getHighestSeverity(posts) {
  if (!posts || posts.length === 0) return null;
  const maxScore = Math.max(...posts.map((p) => p.score || 0));
  return getSeverity(maxScore);
}

// ── SVG Icons ────────────────────────────────────────────────────────────────

function iconShield() {
  return '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">'
    + '<path d="M8 1L2 3.5V7C2 10.87 4.56 14.43 8 15.5C11.44 14.43 14 10.87 14 7V3.5L8 1Z" '
    + 'stroke="currentColor" stroke-width="1.5" fill="none"/>'
    + '<path d="M5.5 8L7 9.5L10.5 6" stroke="currentColor" stroke-width="1.5" fill="none"/>'
    + '</svg>';
}

function iconAlertTriangle() {
  return '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">'
    + '<path d="M8 1.5L1 14H15L8 1.5Z" stroke="currentColor" stroke-width="1.5" fill="none"/>'
    + '<line x1="8" y1="6" x2="8" y2="10" stroke="currentColor" stroke-width="1.5"/>'
    + '<circle cx="8" cy="12" r="0.75" fill="currentColor"/>'
    + '</svg>';
}

function iconInfoCircle() {
  return '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">'
    + '<circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5" fill="none"/>'
    + '<line x1="8" y1="7" x2="8" y2="11.5" stroke="currentColor" stroke-width="1.5"/>'
    + '<circle cx="8" cy="5" r="0.75" fill="currentColor"/>'
    + '</svg>';
}

function iconCautionCircle() {
  return '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">'
    + '<circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5" fill="none"/>'
    + '<line x1="8" y1="4.5" x2="8" y2="9.5" stroke="currentColor" stroke-width="1.5"/>'
    + '<circle cx="8" cy="11.5" r="0.75" fill="currentColor"/>'
    + '</svg>';
}

function iconShieldCheck() {
  return '<svg width="24" height="24" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">'
    + '<path d="M8 1L2 3.5V7C2 10.87 4.56 14.43 8 15.5C11.44 14.43 14 10.87 14 7V3.5L8 1Z" '
    + 'stroke="currentColor" stroke-width="1.5" fill="none"/>'
    + '<path d="M5.5 8L7 9.5L10.5 6" stroke="currentColor" stroke-width="1.5" fill="none"/>'
    + '</svg>';
}

// ── Settings ─────────────────────────────────────────────────────────────────

function getSettings() {
  return new Promise((resolve) => {
    try {
      browser_api.runtime.sendMessage({ type: 'GET_SETTINGS' }, (response) => {
        if (browser_api.runtime.lastError) {
          resolve(null);
          return;
        }
        if (response && response.success && response.data) {
          resolve(response.data);
        } else {
          resolve(null);
        }
      });
    } catch (_) {
      resolve(null);
    }
  });
}

// ── URL / Page Type Detection ────────────────────────────────────────────────

function getPageInfo() {
  const url = location.href;

  // Create mode: /r/{sub}/submit
  const createMatch = url.match(/\/r\/([^/]+)\/submit/i);
  if (createMatch) {
    return { mode: 'create', subreddit: createMatch[1] };
  }

  // View mode: /r/{sub}/comments/
  const viewMatch = url.match(/\/r\/([^/]+)\/comments\//i);
  if (viewMatch) {
    return { mode: 'view', subreddit: viewMatch[1] };
  }

  return null;
}

// ── Panel Management ─────────────────────────────────────────────────────────

function removePanel() {
  const existing = document.querySelector('.rg-panel');
  if (existing) {
    existing.remove();
  }
}

function createPanel() {
  const panel = document.createElement('div');
  panel.className = 'rg-panel';

  // Header
  const header = document.createElement('div');
  header.className = 'rg-panel-header';

  const brandGroup = document.createElement('div');
  brandGroup.className = 'rg-brand-group';

  const iconSpan = document.createElement('span');
  iconSpan.className = 'rg-brand-icon';
  iconSpan.innerHTML = iconShield();

  const brandText = document.createElement('span');
  brandText.className = 'rg-brand-text';
  brandText.textContent = 'repost-guard';

  const countBadge = document.createElement('span');
  countBadge.className = 'rg-count-badge';
  countBadge.textContent = '0';

  brandGroup.appendChild(iconSpan);
  brandGroup.appendChild(brandText);
  brandGroup.appendChild(countBadge);

  const collapseBtn = document.createElement('button');
  collapseBtn.className = 'rg-collapse-btn';
  collapseBtn.setAttribute('aria-label', 'Toggle panel');
  collapseBtn.textContent = '\u25B2'; // triangle up
  collapseBtn.addEventListener('click', () => {
    const body = panel.querySelector('.rg-panel-body');
    if (body) {
      const isCollapsed = body.style.display === 'none';
      body.style.display = isCollapsed ? '' : 'none';
      collapseBtn.textContent = isCollapsed ? '\u25B2' : '\u25BC';
    }
  });

  header.appendChild(brandGroup);
  header.appendChild(collapseBtn);

  // Body
  const body = document.createElement('div');
  body.className = 'rg-panel-body';

  // Footer (inside body so it hides when collapsed)
  const footer = document.createElement('div');
  footer.className = 'rg-footer';
  const footerLink = document.createElement('a');
  footerLink.href = 'https://ko-fi.com/braybot';
  footerLink.target = '_blank';
  footerLink.rel = 'noopener noreferrer';
  footerLink.textContent = 'Support Reddit Repost Guard';
  footer.appendChild(footerLink);
  body.appendChild(footer);

  panel.appendChild(header);
  panel.appendChild(body);

  return panel;
}

function showLoading(panel) {
  const body = panel.querySelector('.rg-panel-body');
  if (!body) return;

  body.innerHTML = '';
  const loading = document.createElement('div');
  loading.className = 'rg-loading';

  const spinner = document.createElement('div');
  spinner.className = 'rg-spinner';

  const text = document.createElement('span');
  text.className = 'rg-loading-text';
  text.textContent = 'Scanning...';

  loading.appendChild(spinner);
  loading.appendChild(text);
  body.appendChild(loading);
}

function showEmpty(panel) {
  const body = panel.querySelector('.rg-panel-body');
  if (!body) return;

  body.innerHTML = '';
  const empty = document.createElement('div');
  empty.className = 'rg-empty';

  const iconSpan = document.createElement('span');
  iconSpan.className = 'rg-empty-icon';
  iconSpan.innerHTML = iconShieldCheck();

  const text = document.createElement('span');
  text.className = 'rg-empty-text';
  text.textContent = 'No similar posts found';

  empty.appendChild(iconSpan);
  empty.appendChild(text);
  body.appendChild(empty);

  // Reset severity
  panel.className = 'rg-panel';
  const badge = panel.querySelector('.rg-count-badge');
  if (badge) badge.textContent = '0';
}

function showError(panel, message) {
  const body = panel.querySelector('.rg-panel-body');
  if (!body) return;

  body.innerHTML = '';
  const errorDiv = document.createElement('div');
  errorDiv.className = 'rg-error';

  const iconSpan = document.createElement('span');
  iconSpan.className = 'rg-error-icon';
  iconSpan.innerHTML = iconAlertTriangle();

  const text = document.createElement('span');
  text.className = 'rg-error-text';
  text.textContent = typeof message === 'string' ? message : 'An error occurred';

  errorDiv.appendChild(iconSpan);
  errorDiv.appendChild(text);
  body.appendChild(errorDiv);
}

function showResults(panel, posts) {
  const body = panel.querySelector('.rg-panel-body');
  if (!body) return;

  body.innerHTML = '';

  if (!Array.isArray(posts) || posts.length === 0) {
    showEmpty(panel);
    return;
  }

  // Update count badge
  const badge = panel.querySelector('.rg-count-badge');
  if (badge) badge.textContent = String(posts.length);

  // Set severity class on panel based on highest scoring result
  const severity = getHighestSeverity(posts);
  panel.className = 'rg-panel';
  if (severity) {
    panel.classList.add('rg-severity-' + severity);
  }

  // Render each result card
  for (const post of posts) {
    const card = document.createElement('div');
    card.className = 'rg-result-card';

    // Top row: score badge + title link
    const topRow = document.createElement('div');
    topRow.className = 'rg-result-top';

    const scoreBadge = document.createElement('span');
    const pct = Math.round((post.score || 0) * 100);
    const sev = getSeverity(post.score || 0);
    scoreBadge.className = 'rg-score-badge rg-badge-' + sev;
    scoreBadge.textContent = pct + '%';

    const titleLink = document.createElement('a');
    titleLink.className = 'rg-result-title';
    titleLink.href = post.url || '#';
    titleLink.target = '_blank';
    titleLink.rel = 'noopener noreferrer';
    titleLink.textContent = post.title || 'Untitled';

    topRow.appendChild(scoreBadge);
    topRow.appendChild(titleLink);
    card.appendChild(topRow);

    // Metadata line
    const meta = document.createElement('div');
    meta.className = 'rg-result-meta';
    const ups = post.ups != null ? post.ups : 0;
    const comments = post.numComments != null ? post.numComments : 0;
    const age = relativeTime(post.createdUtc);
    meta.textContent = ups + ' pts / ' + comments + ' comments / ' + age;
    card.appendChild(meta);

    // Selftext excerpt
    if (post.selftext && typeof post.selftext === 'string' && post.selftext.trim().length > 0) {
      const excerpt = document.createElement('p');
      excerpt.className = 'rg-result-excerpt';
      excerpt.textContent = post.selftext;
      card.appendChild(excerpt);
    }

    body.appendChild(card);
  }
}

// ── Panel Insertion ──────────────────────────────────────────────────────────

function insertPanel(panel, mode) {
  if (mode === 'create') {
    // Insert after the title input area
    const titleEl = queryFirst(TITLE_SELECTORS_CREATE);
    if (titleEl) {
      const wrapper = titleEl.closest('[class*="title"]') || titleEl.parentElement;
      if (wrapper) {
        wrapper.after(panel);
        return true;
      }
    }
    // Fallback: append to main content area
    const main = document.querySelector('main') || document.querySelector('[role="main"]');
    if (main) {
      main.prepend(panel);
      return true;
    }
  }

  if (mode === 'view') {
    const target = queryFirst(PANEL_INSERT_SELECTORS_VIEW);
    if (target) {
      target.after(panel);
      return true;
    }
  }

  return false;
}

// ── Search Handler ───────────────────────────────────────────────────────────

function performSearch(panel, subreddit, title, body) {
  if ((!title || !title.trim()) && (!body || !body.trim())) {
    return;
  }

  showLoading(panel);

  try {
    browser_api.runtime.sendMessage(
      {
        type: 'SEARCH_SIMILAR',
        payload: { subreddit, title: title || '', body: body || '' },
      },
      (response) => {
        if (browser_api.runtime.lastError) {
          showError(panel, 'Extension communication error');
          return;
        }

        if (!response) {
          showError(panel, 'No response from background');
          return;
        }

        if (!response.success) {
          showError(panel, response.error || 'Search failed');
          return;
        }

        if (response.data && Array.isArray(response.data.posts)) {
          showResults(panel, response.data.posts);
        } else {
          showEmpty(panel);
        }
      }
    );
  } catch (err) {
    showError(panel, 'Failed to send search request');
  }
}

// ── Create Mode Logic ────────────────────────────────────────────────────────

function initCreateMode(subreddit) {
  const titleEl = queryFirst(TITLE_SELECTORS_CREATE);
  if (!titleEl) return false;

  const bodyEl = queryFirst(BODY_SELECTORS_CREATE);

  const panel = createPanel();
  const inserted = insertPanel(panel, 'create');
  if (!inserted) {
    // If we can't find a good insertion point, append near title
    const parent = titleEl.parentElement;
    if (parent) {
      parent.insertBefore(panel, titleEl);
    } else {
      return false;
    }
  }

  const onInput = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }

    debounceTimer = setTimeout(async () => {
      const settings = await getSettings();
      if (!settings) return;
      if (!settings.enabled || !settings.showOnCreate) {
        removePanel();
        return;
      }

      const title = getInputValue(titleEl);
      const body = bodyEl ? getInputValue(bodyEl) : '';
      performSearch(panel, subreddit, title, body);
    }, DEBOUNCE_MS);
  };

  // Attach listeners
  titleEl.addEventListener('input', onInput);
  titleEl.addEventListener('keyup', onInput);

  if (bodyEl) {
    bodyEl.addEventListener('input', onInput);
    bodyEl.addEventListener('keyup', onInput);
  }

  return true;
}

// ── View Mode Logic ──────────────────────────────────────────────────────────

function initViewMode(subreddit) {
  const titleEl = queryFirst(TITLE_SELECTORS_VIEW);
  if (!titleEl) return false;

  const title = titleEl.textContent || titleEl.innerText || '';
  if (!title.trim()) return false;

  const panel = createPanel();
  const inserted = insertPanel(panel, 'view');
  if (!inserted) return false;

  // Immediately search
  performSearch(panel, subreddit, title, '');
  return true;
}

// ── Boot ─────────────────────────────────────────────────────────────────────

async function boot() {
  if (initDone) return;

  const pageInfo = getPageInfo();
  if (!pageInfo) return;

  const settings = await getSettings();
  if (!settings || !settings.enabled) return;

  if (pageInfo.mode === 'create' && !settings.showOnCreate) return;
  if (pageInfo.mode === 'view' && !settings.showOnView) return;

  bootAttempt++;

  let success = false;
  if (pageInfo.mode === 'create') {
    success = initCreateMode(pageInfo.subreddit);
  } else if (pageInfo.mode === 'view') {
    success = initViewMode(pageInfo.subreddit);
  }

  if (success) {
    initDone = true;
    bootAttempt = 0;
    if (bootTimer) {
      clearInterval(bootTimer);
      bootTimer = null;
    }
  } else if (bootAttempt < BOOT_RETRY_LIMIT) {
    // Retry — DOM elements may not be ready yet
    if (!bootTimer) {
      bootTimer = setInterval(() => {
        if (bootAttempt >= BOOT_RETRY_LIMIT) {
          clearInterval(bootTimer);
          bootTimer = null;
          return;
        }
        boot();
      }, BOOT_RETRY_INTERVAL);
    }
  } else {
    // Max retries reached
    if (bootTimer) {
      clearInterval(bootTimer);
      bootTimer = null;
    }
  }
}

// ── SPA Navigation Handling ──────────────────────────────────────────────────

let navDebounce = null;

function onNav() {
  if (navDebounce) {
    clearTimeout(navDebounce);
  }

  navDebounce = setTimeout(() => {
    removePanel();

    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }

    if (bootTimer) {
      clearInterval(bootTimer);
      bootTimer = null;
    }

    initDone = false;
    bootAttempt = 0;

    boot();
  }, NAV_SETTLE_DELAY);
}

// MutationObserver for SPA DOM changes
const observer = new MutationObserver(() => {
  const currentHref = location.href;
  if (currentHref !== lastHref) {
    lastHref = currentHref;
    onNav();
  }
});

observer.observe(document.body, { childList: true, subtree: true });

// Fallback: poll location.href every second
setInterval(() => {
  const currentHref = location.href;
  if (currentHref !== lastHref) {
    lastHref = currentHref;
    onNav();
  }
}, NAV_POLL_INTERVAL);

// ── Initial Boot ─────────────────────────────────────────────────────────────

boot();
