'use strict';

/**
 * Test with the ACTUAL posts the extension returned vs the posts Reddit's
 * web search showed. Proves the ranker handles both sets correctly.
 *
 * Run: node tests/vibecoding-real.test.js
 */

// ── Ranking functions (copied from service-worker.js) ───────────────────────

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

function getWords(text) {
  return (text || '').toLowerCase().split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9]/g, '')).filter((t) => t.length > 0);
}
function extractKeywords(text) {
  return getWords(text).filter((w) => !STOP_WORDS.has(w));
}

const RANK_WEIGHTS = {
  PHRASE_2: 15, PHRASE_EXTRA: 5, TITLE_KW: 4, BODY_KW: 1.5,
  COVERAGE: 5, PROXIMITY: 3, LONG_PENALTY: -2,
};
const LONG_TITLE_THRESHOLD = 10;

function longestPhraseMatch(a, b) {
  if (a.length < 2 || b.length < 2) return 0;
  let best = 0;
  for (let q = 0; q < a.length; q++)
    for (let t = 0; t < b.length; t++) {
      let len = 0;
      while (q+len < a.length && t+len < b.length && a[q+len] === b[t+len]) len++;
      if (len > best) best = len;
    }
  return best;
}
function proximityScore(keywords, words) {
  const pos = []; const found = new Set();
  for (const kw of keywords) {
    if (found.has(kw)) continue;
    for (let i = 0; i < words.length; i++)
      if (words[i] === kw) { pos.push(i); found.add(kw); break; }
  }
  if (pos.length < 2) return 0;
  pos.sort((a, b) => a - b);
  let gap = 0;
  for (let i = 1; i < pos.length; i++) gap += pos[i] - pos[i-1];
  return Math.max(0, 1 - (gap / (pos.length - 1) - 1) / 10);
}

function rankAndScore(posts, query) {
  const keywords = extractKeywords(query);
  const queryWords = getWords(query);
  const W = RANK_WEIGHTS;
  return posts.map((post) => {
    const titleWords = getWords(post.title);
    const bodyWords = getWords(post.selftext || '');
    const titleKws = extractKeywords(post.title);
    const ts = new Set(titleWords), bs = new Set(bodyWords);
    let score = 0;
    const pl = Math.max(longestPhraseMatch(queryWords, titleWords), longestPhraseMatch(keywords, titleKws));
    if (pl >= 2) score += W.PHRASE_2 + Math.max(0, pl - 2) * W.PHRASE_EXTRA;
    let th = 0; for (const k of keywords) if (ts.has(k)) th++;
    score += th * W.TITLE_KW;
    let bh = 0; for (const k of keywords) if (!ts.has(k) && bs.has(k)) bh++;
    score += bh * W.BODY_KW;
    let tf = 0; for (const k of keywords) if (ts.has(k) || bs.has(k)) tf++;
    score += (tf / keywords.length) * W.COVERAGE;
    score += proximityScore(keywords, titleWords) * W.PROXIMITY;
    if (titleWords.length > LONG_TITLE_THRESHOLD) score += W.LONG_PENALTY;
    return { title: post.title, score: +score.toFixed(2), reddit: post.score, phraseLen: pl, src: post._src };
  }).sort((a, b) => b.score - a.score || b.reddit - a.reddit);
}

// ── Test data ───────────────────────────────────────────────────────────────

const QUERY = 'what are we building today?';

const ALL_POSTS = [
  // Posts from Reddit's WEB SEARCH (screenshot) — these are the "good" matches
  { _src: 'REDDIT-WEB', title: 'What are you building this Sunday?', selftext: '', score: 8 },
  { _src: 'REDDIT-WEB', title: 'What are you building this week?', selftext: 'Hey vibecoders! What you guys working this week?', score: 22 },
  { _src: 'REDDIT-WEB', title: 'What are you guys building?', selftext: '', score: 9 },
  { _src: 'REDDIT-WEB', title: 'What are you building? Share your project!', selftext: '', score: 20 },
  { _src: 'REDDIT-WEB', title: "Who's actually building something serious?", selftext: '', score: 15 },

  // Posts the EXTENSION actually returned — these are what the API gave back
  { _src: 'API', title: "Fortune 500 companies started requiring vibe coding in their job specs. I spent weeks building this app. Be brutal: did I waste my time?",
    selftext: "Hi everyone, I've spent the last few weeks and a significant amount of money building VibeHub.", score: 19 },
  { _src: 'API', title: 'Vibecoders building consumer are DEEPLY wrong',
    selftext: 'Recently Brian Chesky gave a talk to TSBN saying people should build more consumer apps.', score: 162 },
  { _src: 'API', title: 'After 13 Years Building Mobile Apps, 1 Exit, and 1 Year Into Vibecoding: The Real Opportunity',
    selftext: "People think vibecoding will make them rich overnight or dismiss it as hype. Both are wrong.", score: 102 },
];

// ── Run ─────────────────────────────────────────────────────────────────────

console.log('='.repeat(80));
console.log(`QUERY: "${QUERY}"`);
console.log(`Keywords: [${extractKeywords(QUERY).join(', ')}]`);
console.log(`Full words: [${getWords(QUERY).join(', ')}]`);
console.log('='.repeat(80));

const ranked = rankAndScore(ALL_POSTS, QUERY);

console.log('\nALL POSTS RANKED (Reddit web + API results combined):\n');
ranked.forEach((r, i) => {
  const tag = r.src === 'REDDIT-WEB' ? '  [WEB]' : '  [API]';
  const bar = '#'.repeat(Math.max(0, Math.round(r.score)));
  const short = r.title.length > 70 ? r.title.slice(0, 67) + '...' : r.title;
  console.log(`  ${String(i+1).padStart(2)}. [${r.score.toFixed(1).padStart(5)}]${tag}  ${short}`);
  console.log(`      ${bar}   (phrase=${r.phraseLen}-word, reddit=${r.reddit})`);
});

// ── Assertions ──────────────────────────────────────────────────────────────

console.log('\n' + '='.repeat(80));
console.log('ASSERTIONS:\n');

let passed = 0, failed = 0;
function assert(c, n) { if (c) { passed++; console.log(`  ✓ ${n}`); } else { failed++; console.error(`  ✗ ${n}`); } }

const webPosts = ranked.filter((r) => r.src === 'REDDIT-WEB');
const apiPosts = ranked.filter((r) => r.src === 'API');

// All structural "What are you building" posts (phrase score 21.5) should rank
// above any post that just contains "building" without the phrase (score ≤ 6.5)
const phraseMatched = ranked.filter((r) => r.score > 10);
const nonPhrase = ranked.filter((r) => r.score <= 10);
assert(phraseMatched.length === 4,
  `4 posts get phrase-match bonus (got ${phraseMatched.length})`);
assert(phraseMatched.every((r) => r.src === 'REDDIT-WEB'),
  'all phrase-matched posts are the structural "What are you building" variants');

// "What are you building this week?" should be #1 (phrase + highest reddit score)
assert(ranked[0].title === 'What are you building this week?',
  'rank #1: "What are you building this week?"');

// API noise posts with "building" in different context should all score < 10
for (const p of apiPosts) {
  assert(p.score < 10,
    `API post "${p.title.slice(0, 50)}..." scores ${p.score} (< 10, despite ${p.reddit} reddit pts)`);
}

// With maxResults=4 (default), all 4 shown results would be phrase-matched posts
// — the API noise would be cut off entirely
const top4 = ranked.slice(0, 4);
assert(top4.every((r) => r.score > 10),
  'top 4 results are all phrase-matched posts (API noise excluded from view)');

console.log(`\n${'='.repeat(80)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(80));
console.log('\n>> CONCLUSION: The ranker correctly prioritizes "What are you building..."');
console.log('>> variants over posts that just happen to contain "building".');
console.log('>> If the extension showed the wrong results, it means the Reddit API');
console.log('>> did not return the "What are you building..." posts in its response.\n');

process.exit(failed > 0 ? 1 : 0);
