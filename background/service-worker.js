'use strict';

/* =========================================================================
 *  Repost Guard — Background Service Worker
 *  Handles Reddit API communication, caching, rate limiting,
 *  keyword extraction, and similarity scoring.
 *  No external dependencies.
 * ========================================================================= */

// Cross-browser API support (Chrome & Firefox)
const browser_api = typeof browser !== 'undefined' ? browser : chrome;

// ── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  showOnCreate: true,
  showOnView: true,
  similarityThreshold: 0.15,
  maxResults: 5,
});

const STOP_WORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'also',
  'already', 'always', 'am', 'an', 'and', 'another', 'any', 'anything',
  'anywhere', 'are', "aren't", 'as', 'at', 'be', 'because', 'been',
  'before', 'being', 'below', 'between', 'both', 'but', 'by', 'can',
  "can't", 'cannot', 'could', "couldn't", 'did', "didn't", 'do', 'does',
  "doesn't", 'doing', "don't", 'down', 'during', 'each', 'else', 'even',
  'every', 'everyone', 'everything', 'few', 'for', 'from', 'further',
  'get', 'going', 'gonna', 'got', 'gotta', 'had', "hadn't", 'happens',
  'has', "hasn't", 'have', "haven't", 'having', 'he', 'help', 'her',
  'here', "here's", 'hers', 'herself', 'him', 'himself', 'his', 'how',
  'however', 'i', 'if', 'in', 'instead', 'into', 'is', "isn't", 'it',
  'its', 'itself', 'just', 'know', 'let', 'like', 'll', 'many', 'maybe',
  'me', 'might', 'more', 'most', 'much', 'must', 'my', 'myself', 'need',
  'never', 'new', 'no', 'nor', 'not', 'nothing', 'now', 'of', 'off',
  'often', 'ok', 'okay', 'on', 'once', 'one', 'only', 'or', 'other',
  'our', 'ours', 'ourselves', 'out', 'over', 'own', 'please', 'quite',
  're', 'really', 'right', 's', 'same', 'say', 'see', 'she', 'should',
  "shouldn't", 'since', 'so', 'some', 'someone', 'something', 'still',
  'such', 'sure', 't', 'take', 'tell', 'than', 'that', 'the', 'their',
  'theirs', 'them', 'themselves', 'then', 'there', 'these', 'they',
  'thing', 'think', 'this', 'those', 'though', 'through', 'to', 'too',
  'try', 'trying', 'under', 'until', 'up', 'us', 'use', 'using', 've',
  'very', 'want', 'was', "wasn't", 'way', 'we', 'well', 'went', 'were',
  "weren't", 'what', "what's", 'when', 'whenever', 'where', 'which',
  'while', 'who', 'whom', 'why', 'will', 'with', "won't", 'would',
  "wouldn't", 'you', 'your', 'yours', 'yourself', 'yourselves',
]);

const CACHE_MAX_ENTRIES = 50;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const RATE_LIMIT_MS = 6500;          // ~9 QPM
const REDDIT_SEARCH_LIMIT = 15;
const USER_AGENT = 'RepostGuard/1.0.0';
const MAX_KEYWORDS = 6;
const SELFTEXT_TRUNCATE = 200;

// ── Keyword Extraction ───────────────────────────────────────────────────────

/**
 * Extract the most significant keywords from combined title and body text.
 * Tokenizes, lowercases, strips non-alphanumeric characters, removes stop
 * words, deduplicates, and returns the top keywords sorted by length desc.
 */
function extractKeywords(title, body) {
  const raw = `${title ?? ''} ${body ?? ''}`;
  const tokens = raw
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9]/g, ''))
    .filter((t) => t.length > 0 && !STOP_WORDS.has(t));

  const unique = [...new Set(tokens)];
  unique.sort((a, b) => b.length - a.length);
  return unique.slice(0, MAX_KEYWORDS);
}

// ── Rate-Limited Fetch Queue ─────────────────────────────────────────────────

const fetchQueue = [];
let lastFetchTime = 0;
let processingQueue = false;

/**
 * Enqueue a fetch request that respects rate-limiting.
 * Returns a Promise that resolves with the Response.
 */
function rateLimitedFetch(url, options = {}, front = false) {
  return new Promise((resolve, reject) => {
    const entry = { url, options, resolve, reject };
    if (front) {
      fetchQueue.unshift(entry);
    } else {
      fetchQueue.push(entry);
    }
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

    const { url, options, resolve, reject } = fetchQueue.shift();
    lastFetchTime = Date.now();

    try {
      const response = await fetch(url, {
        ...options,
        headers: { 'User-Agent': USER_AGENT, ...(options.headers ?? {}) },
      });

      if (response.status === 429) {
        const retryAfter = parseRetryAfter(response);
        await sleep(retryAfter);
        // Re-enqueue at front and continue loop
        fetchQueue.unshift({ url, options, resolve, reject });
        continue;
      }

      resolve(response);
    } catch (err) {
      reject(err);
    }
  }

  processingQueue = false;
}

/** Parse the Retry-After header (seconds) and return milliseconds to wait. */
function parseRetryAfter(response) {
  const header = response.headers.get('Retry-After');
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : RATE_LIMIT_MS;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── In-Memory Cache ──────────────────────────────────────────────────────────

const cache = new Map(); // key → { data, timestamp }

function buildCacheKey(subreddit, query, sort) {
  return `${subreddit}|${query}|${sort}`;
}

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
  // Evict oldest entry when at capacity
  if (cache.size >= CACHE_MAX_ENTRIES && !cache.has(key)) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
  cache.set(key, { data, timestamp: Date.now() });
}

// ── Reddit Search ────────────────────────────────────────────────────────────

/**
 * Build a Reddit search URL for a given subreddit, query, sort, and time range.
 */
function buildSearchUrl(subreddit, query, sort, time) {
  const params = new URLSearchParams({
    q: query,
    restrict_sr: '1',
    sort,
    t: time,
    limit: String(REDDIT_SEARCH_LIMIT),
    type: 'link',
  });
  return `https://www.reddit.com/r/${encodeURIComponent(subreddit)}/search.json?${params}`;
}

/**
 * Execute a single Reddit search. Returns an array of normalized post objects.
 * Uses cache when available.
 */
async function searchReddit(subreddit, query, sort, time) {
  const cacheKey = buildCacheKey(subreddit, query, sort);
  const cached = cacheGet(cacheKey);
  if (cached) return { posts: cached, fromCache: true };

  const url = buildSearchUrl(subreddit, query, sort, time);
  const response = await rateLimitedFetch(url);

  if (!response.ok) {
    throw new Error(`Reddit API returned ${response.status}`);
  }

  const json = await response.json();
  const posts = normalizePosts(json);
  cacheSet(cacheKey, posts);
  return { posts, fromCache: false };
}

/**
 * Normalize the raw Reddit API response into a flat array of post objects.
 */
function normalizePosts(json) {
  const children = json?.data?.children;
  if (!Array.isArray(children)) return [];

  return children.map(({ data }) => ({
    id: data.id,
    title: data.title ?? '',
    url: `https://www.reddit.com${data.permalink}`,
    score: data.score ?? 0,
    ups: data.ups ?? 0,
    numComments: data.num_comments ?? 0,
    createdUtc: data.created_utc ?? 0,
    author: data.author ?? '[deleted]',
    selftext: truncate(data.selftext ?? '', SELFTEXT_TRUNCATE),
  }));
}

function truncate(str, maxLen) {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen) + '…';
}

/**
 * Perform a dual search (relevance + new), merge, and deduplicate results.
 */
async function dualSearch(subreddit, query) {
  const [relevanceResult, newResult] = await Promise.all([
    searchReddit(subreddit, query, 'relevance', 'all'),
    searchReddit(subreddit, query, 'new', 'year'),
  ]);

  const fromCache = relevanceResult.fromCache && newResult.fromCache;
  const merged = deduplicatePosts([
    ...relevanceResult.posts,
    ...newResult.posts,
  ]);

  return { posts: merged, fromCache };
}

/**
 * Remove duplicate posts by ID, keeping the first occurrence.
 */
function deduplicatePosts(posts) {
  const seen = new Set();
  return posts.filter((post) => {
    if (seen.has(post.id)) return false;
    seen.add(post.id);
    return true;
  });
}

// ── Similarity Scoring ───────────────────────────────────────────────────────

/**
 * Tokenize a string into a set of filtered, lowercased tokens.
 */
function tokenize(text) {
  return new Set(
    (text ?? '')
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/[^a-z0-9]/g, ''))
      .filter((t) => t.length > 0 && !STOP_WORDS.has(t))
  );
}

/**
 * Jaccard similarity: |intersection| / |union|.
 */
function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 && setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }

  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Compute engagement bonus from upvotes and comment count.
 * Capped at 0.15.
 */
function engagementBonus(ups, numComments) {
  const engagement = Math.max(1, ups + numComments);
  return Math.min(0.15, Math.log10(engagement) * 0.03);
}

/**
 * Score, filter, and sort candidate posts by engagement (like Reddit search).
 * Posts are ranked by upvotes + comments, matching Reddit's native search behavior.
 */
function scoreAndRank(posts, sourceTitle, sourceBody, threshold, maxResults) {
  const sourceTokens = tokenize(`${sourceTitle ?? ''} ${sourceBody ?? ''}`);

  // Filter posts that contain at least one keyword from the source
  const scored = posts
    .map((post) => {
      const postTokens = tokenize(`${post.title} ${post.selftext}`);
      const similarity = jaccardSimilarity(sourceTokens, postTokens);
      return { ...post, score: similarity };
    })
    .filter((p) => p.score > 0) // Keep only posts with matching keywords
    .map((p) => {
      // Re-score by engagement (mimics Reddit's sorting)
      const engagement = (p.ups ?? 0) + (p.numComments ?? 0);
      const engagementScore = Math.min(1, Math.log10(Math.max(1, engagement)) / 3);
      return { ...p, score: engagementScore };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults);

  return scored;
}

// ── Input Validation ─────────────────────────────────────────────────────────

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

/**
 * Validate and sanitize settings before saving.
 * Returns a clean settings object with only known, correctly-typed fields.
 */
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
  if (typeof raw.similarityThreshold === 'number' && Number.isFinite(raw.similarityThreshold)) {
    clean.similarityThreshold = clamp(raw.similarityThreshold, 0, 1);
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
      return true; // async response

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

  const { subreddit, title, body } = payload;

  if (!isNonEmptyString(subreddit)) {
    throw new Error('Subreddit is required.');
  }
  if (!isNonEmptyString(title) && !isNonEmptyString(body)) {
    throw new Error('Title or body is required.');
  }

  const settings = await loadSettings();
  const keywords = extractKeywords(title, body);

  if (keywords.length === 0) {
    return { success: true, data: { posts: [], query: '', fromCache: false } };
  }

  const query = keywords.join(' ');
  const { posts, fromCache } = await dualSearch(subreddit.trim(), query);

  const ranked = scoreAndRank(
    posts,
    title,
    body,
    settings.similarityThreshold,
    settings.maxResults
  );

  return { success: true, data: { posts: ranked, query, fromCache } };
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

/**
 * Load settings from browser_api.storage.sync, falling back to defaults.
 */
function loadSettings() {
  return new Promise((resolve) => {
    browser_api.storage.sync.get({ settings: DEFAULT_SETTINGS }, (result) => {
      resolve({ ...DEFAULT_SETTINGS, ...result.settings });
    });
  });
}
