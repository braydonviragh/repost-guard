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

/**
 * Build an API query that searches for keywords inside post titles.
 * Uses Reddit's `title:keyword` field syntax so the API returns posts
 * with matching titles instead of broadly-matched high-upvote noise.
 *
 * Multiple keywords are OR'd so we get posts matching ANY keyword,
 * then the client-side ranker scores them against the full title.
 */
function buildTitleSearchQuery(userTitle) {
  const keywords = extractKeywords(userTitle);
  if (keywords.length === 0) return userTitle;
  return keywords.map((kw) => `title:${kw}`).join(' OR ');
}

function buildSearchUrl(subreddit, query) {
  const params = new URLSearchParams({
    q: query,
    restrict_sr: '1',
    sort: 'relevance',
    t: 'all',
    limit: '100',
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

// ── Word Extraction ─────────────────────────────────────────────────────────

function getWords(text) {
  return (text || '')
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9]/g, ''))
    .filter((t) => t.length > 0);
}

// ── Stop Words & Keyword Extraction ─────────────────────────────────────────

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
  'of', 'with', 'by', 'from', 'is', 'it', 'its', 'are', 'was', 'were',
  'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
  'will', 'would', 'could', 'should', 'may', 'might', 'shall', 'can',
  'not', 'no', 'nor', 'so', 'if', 'then', 'than', 'that', 'this',
  'these', 'those', 'what', 'which', 'who', 'whom', 'how', 'when',
  'where', 'why', 'all', 'each', 'every', 'both', 'few', 'more',
  'most', 'other', 'some', 'such', 'any', 'only', 'same',
  'too', 'very', 'just', 'about', 'above', 'after', 'again', 'also',
  'am', 'as', 'because', 'before', 'below', 'between', 'during',
  'here', 'into', 'my', 'your', 'his', 'her', 'our', 'their',
  'up', 'out', 'over', 'under', 'i', 'me', 'we', 'you', 'he', 'she',
  'they', 'them', 'us',
]);

function extractKeywords(text) {
  return getWords(text).filter((w) => !STOP_WORDS.has(w));
}

// ── Result Ranking ──────────────────────────────────────────────────────────

const RANK_WEIGHTS = {
  PHRASE_2:      15,   // 2-word consecutive phrase match in title
  PHRASE_EXTRA:   5,   // bonus per additional word beyond 2
  TITLE_KW:       4,   // each query keyword found in result title
  BODY_KW:        1.5, // each query keyword found in body only
  COVERAGE:       5,   // scaled by % of query keywords matched anywhere
  PROXIMITY:      3,   // scaled 0–1 by keyword closeness in title
  LONG_PENALTY:  -2,   // applied when result title exceeds threshold
};

const LONG_TITLE_THRESHOLD = 10;

/**
 * Find the longest run of consecutive query keywords that appear
 * as a consecutive subsequence in the target keyword list.
 */
function longestPhraseMatch(queryKws, targetKws) {
  if (queryKws.length < 2 || targetKws.length < 2) return 0;

  let best = 0;
  for (let q = 0; q < queryKws.length; q++) {
    for (let t = 0; t < targetKws.length; t++) {
      let len = 0;
      while (
        q + len < queryKws.length &&
        t + len < targetKws.length &&
        queryKws[q + len] === targetKws[t + len]
      ) {
        len++;
      }
      if (len > best) best = len;
    }
  }
  return best;
}

/**
 * Score keyword proximity in a word list.
 * Returns 0–1: 1 = all matched keywords consecutive, 0 = very spread out.
 */
function proximityScore(keywords, words) {
  const positions = [];
  const found = new Set();

  for (const kw of keywords) {
    if (found.has(kw)) continue;
    for (let i = 0; i < words.length; i++) {
      if (words[i] === kw) {
        positions.push(i);
        found.add(kw);
        break;
      }
    }
  }

  if (positions.length < 2) return 0;

  positions.sort((a, b) => a - b);

  let totalGap = 0;
  for (let i = 1; i < positions.length; i++) {
    totalGap += positions[i] - positions[i - 1];
  }
  const avgGap = totalGap / (positions.length - 1);

  // Ideal gap is 1 (consecutive). Score drops toward 0 as gap grows.
  return Math.max(0, 1 - (avgGap - 1) / 10);
}

/**
 * Rank posts against the user's query using a multi-factor scoring system.
 *
 * Priority stack:
 *  1. Phrase matches in title (consecutive keyword sequences)
 *  2. Individual keyword hits in title
 *  3. Individual keyword hits in body/selftext (lower weight)
 *  4. Coverage — % of query keywords found anywhere
 *  5. Proximity — how close keywords sit in the title
 *  6. Long-title penalty for unfocused results
 *
 * Reddit score (upvotes) breaks ties.
 */
function rankResults(posts, query, maxResults) {
  const keywords = extractKeywords(query);
  if (keywords.length === 0) return posts.slice(0, maxResults);

  const queryWords = getWords(query); // full words for structural phrase matching
  const W = RANK_WEIGHTS;

  const scored = posts.map((post) => {
    const titleWords = getWords(post.title);
    const bodyWords = getWords(post.selftext || '');
    const titleKws = extractKeywords(post.title);
    const titleWordSet = new Set(titleWords);
    const bodyWordSet = new Set(bodyWords);

    let score = 0;

    // 1. Phrase matches — best of full-word and keyword phrase matching.
    //    Full-word catches structural patterns ("what are you building").
    //    Keyword catches semantic patterns when stop words shuffle order.
    const fullPhraseLen = longestPhraseMatch(queryWords, titleWords);
    const kwPhraseLen = longestPhraseMatch(keywords, titleKws);
    const phraseLen = Math.max(fullPhraseLen, kwPhraseLen);
    if (phraseLen >= 2) {
      score += W.PHRASE_2 + Math.max(0, phraseLen - 2) * W.PHRASE_EXTRA;
    }

    // 2. Single keyword hits in title
    let titleHits = 0;
    for (const kw of keywords) {
      if (titleWordSet.has(kw)) titleHits++;
    }
    score += titleHits * W.TITLE_KW;

    // 3. Single keyword hits in body (only keywords NOT already in title)
    let bodyOnlyHits = 0;
    for (const kw of keywords) {
      if (!titleWordSet.has(kw) && bodyWordSet.has(kw)) bodyOnlyHits++;
    }
    score += bodyOnlyHits * W.BODY_KW;

    // 4. Coverage — fraction of query keywords found anywhere
    let totalFound = 0;
    for (const kw of keywords) {
      if (titleWordSet.has(kw) || bodyWordSet.has(kw)) totalFound++;
    }
    score += (totalFound / keywords.length) * W.COVERAGE;

    // 5. Proximity — how close keywords sit within the title
    score += proximityScore(keywords, titleWords) * W.PROXIMITY;

    // 6. Long title penalty
    if (titleWords.length > LONG_TITLE_THRESHOLD) {
      score += W.LONG_PENALTY;
    }

    return { post, relevanceScore: score };
  });

  scored.sort((a, b) => {
    const diff = b.relevanceScore - a.relevanceScore;
    return diff !== 0 ? diff : b.post.score - a.post.score;
  });

  return scored.slice(0, maxResults).map((s) => s.post);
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

  // Use Reddit's title: field search so the API returns posts with query
  // keywords in their titles (not buried in body text or matched on stop words).
  // This mimics Reddit's own search bar behavior much more closely.
  const apiQuery = buildTitleSearchQuery(query);
  const { posts, fromCache } = await searchSubreddit(subreddit.trim(), apiQuery);

  const settings = await loadSettings();
  const results = rankResults(posts, query, settings.maxResults);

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
