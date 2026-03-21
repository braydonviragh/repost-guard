'use strict';

/* =========================================================================
 *  Repost Guard — Background Service Worker
 *  Handles Reddit API communication, caching, and rate limiting.
 *  No external dependencies.
 * ========================================================================= */

// Cross-browser API support (Chrome & Firefox)
const browser_api = typeof browser !== 'undefined' ? browser : chrome;

// ── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  showOnCreate: true,
  showOnView: true,
  maxResults: 4,
});

const CACHE_MAX_ENTRIES = 50;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const RATE_LIMIT_MS = 6500;          // ~9 QPM
const SELFTEXT_TRUNCATE = 200;

// ── Rate-Limited Fetch Queue ─────────────────────────────────────────────────

const fetchQueue = [];
let lastFetchTime = 0;
let processingQueue = false;

function rateLimitedFetch(url) {
  return new Promise((resolve, reject) => {
    fetchQueue.push({ url, resolve, reject });
    processQueue();
  });
}

async function processQueue() {
  if (processingQueue || fetchQueue.length === 0) return;
  processingQueue = true;

  while (fetchQueue.length > 0) {
    const elapsed = Date.now() - lastFetchTime;
    const wait = Math.max(0, RATE_LIMIT_MS - elapsed);
    if (wait > 0) {
      await sleep(wait);
    }

    const { url, resolve, reject } = fetchQueue.shift();
    lastFetchTime = Date.now();

    try {
      const response = await fetch(url);

      if (response.status === 429) {
        const retryAfter = parseRetryAfter(response);
        await sleep(retryAfter);
        fetchQueue.unshift({ url, resolve, reject });
        continue;
      }

      resolve(response);
    } catch (err) {
      reject(err);
    }
  }

  processingQueue = false;
}

function parseRetryAfter(response) {
  const header = response.headers.get('Retry-After');
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : RATE_LIMIT_MS;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── In-Memory Cache ──────────────────────────────────────────────────────────

const cache = new Map();

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.data;
}

function cacheSet(key, data) {
  if (cache.size >= CACHE_MAX_ENTRIES && !cache.has(key)) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
  cache.set(key, { data, timestamp: Date.now() });
}

// ── Reddit Search ────────────────────────────────────────────────────────────

function buildSearchUrl(subreddit, query) {
  const params = new URLSearchParams({
    q: query,
    restrict_sr: '1',
    sort: 'relevance',
    t: 'all',
    limit: '25',
    type: 'link',
    raw_json: '1',
  });
  return `https://www.reddit.com/r/${encodeURIComponent(subreddit)}/search.json?${params}`;
}

async function searchSubreddit(subreddit, query) {
  const cacheKey = `${subreddit}|${query}`;
  const cached = cacheGet(cacheKey);
  if (cached) return { posts: cached, fromCache: true };

  const url = buildSearchUrl(subreddit, query);
  const response = await rateLimitedFetch(url);

  if (!response.ok) {
    throw new Error(`Reddit API error: ${response.status}`);
  }

  const json = await response.json();
  const posts = normalizePosts(json);
  cacheSet(cacheKey, posts);
  return { posts, fromCache: false };
}

function normalizePosts(json) {
  const children = json?.data?.children;
  if (!Array.isArray(children)) return [];

  return children.map(({ data }) => ({
    id: data.id,
    title: data.title ?? '',
    permalink: `https://www.reddit.com${data.permalink}`,
    score: data.score ?? 0,
    numComments: data.num_comments ?? 0,
    createdUtc: data.created_utc ?? 0,
    author: data.author ?? '[deleted]',
    subreddit: data.subreddit ?? '',
    thumbnail: data.thumbnail ?? '',
    url: data.url ?? '',
    selftext: truncate(data.selftext ?? '', SELFTEXT_TRUNCATE),
  }));
}

function truncate(str, maxLen) {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen) + '…';
}

// ── Title Relevance Ranking ──────────────────────────────────────────────────

/**
 * Tokenize text into lowercase words, stripping punctuation.
 */
function tokenize(text) {
  return (text || '')
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9]/g, ''))
    .filter((t) => t.length > 1);
}

/**
 * Score how relevant a post title is to the user's query.
 * Uses word overlap: what fraction of query words appear in the post title.
 */
function titleRelevance(queryTokens, postTitle) {
  const postTokens = new Set(tokenize(postTitle));
  if (queryTokens.length === 0) return 0;

  let matches = 0;
  for (const word of queryTokens) {
    if (postTokens.has(word)) matches++;
  }
  return matches / queryTokens.length;
}

/**
 * Re-rank posts by title relevance to the query, then by Reddit score as tiebreaker.
 */
function rankByRelevance(posts, query, maxResults) {
  const queryTokens = tokenize(query);

  const scored = posts.map((post) => ({
    post,
    relevance: titleRelevance(queryTokens, post.title),
  }));

  scored.sort((a, b) => {
    if (b.relevance !== a.relevance) return b.relevance - a.relevance;
    return b.post.score - a.post.score;
  });

  return scored
    .filter((s) => s.relevance > 0)
    .slice(0, maxResults)
    .map((s) => s.post);
}

// ── Input Validation ─────────────────────────────────────────────────────────

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function sanitizeSettings(raw) {
  const clean = { ...DEFAULT_SETTINGS };

  if (typeof raw.enabled === 'boolean') {
    clean.enabled = raw.enabled;
  }
  if (typeof raw.showOnCreate === 'boolean') {
    clean.showOnCreate = raw.showOnCreate;
  }
  if (typeof raw.showOnView === 'boolean') {
    clean.showOnView = raw.showOnView;
  }
  if (typeof raw.maxResults === 'number' && Number.isFinite(raw.maxResults)) {
    clean.maxResults = clamp(Math.floor(raw.maxResults), 3, 10);
  }

  return clean;
}

// ── Message Handlers ─────────────────────────────────────────────────────────

browser_api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') {
    sendResponse({ success: false, error: 'Invalid message format.' });
    return false;
  }

  switch (message.type) {
    case 'SEARCH_SIMILAR':
      handleSearchSimilar(message.payload).then(sendResponse).catch((err) =>
        sendResponse({ success: false, error: err.message })
      );
      return true;

    case 'GET_SETTINGS':
      handleGetSettings().then(sendResponse).catch((err) =>
        sendResponse({ success: false, error: err.message })
      );
      return true;

    case 'SAVE_SETTINGS':
      handleSaveSettings(message.payload).then(sendResponse).catch((err) =>
        sendResponse({ success: false, error: err.message })
      );
      return true;

    default:
      sendResponse({ success: false, error: `Unknown message type: ${message.type}` });
      return false;
  }
});

async function handleSearchSimilar(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Payload is required.');
  }

  const { subreddit, title } = payload;

  if (!isNonEmptyString(subreddit)) {
    throw new Error('Subreddit is required.');
  }
  if (!isNonEmptyString(title)) {
    throw new Error('Title is required.');
  }

  const query = title.trim();
  const { posts, fromCache } = await searchSubreddit(subreddit.trim(), query);

  const settings = await loadSettings();
  const results = rankByRelevance(posts, query, settings.maxResults);

  return { success: true, data: { posts: results, query, fromCache } };
}

async function handleGetSettings() {
  const settings = await loadSettings();
  return { success: true, data: settings };
}

async function handleSaveSettings(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Settings payload is required.');
  }

  const sanitized = sanitizeSettings(payload);
  await browser_api.storage.sync.set({ settings: sanitized });
  return { success: true };
}

function loadSettings() {
  return new Promise((resolve) => {
    browser_api.storage.sync.get({ settings: DEFAULT_SETTINGS }, (result) => {
      resolve({ ...DEFAULT_SETTINGS, ...result.settings });
    });
  });
}
