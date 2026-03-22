'use strict';

/**
 * Comparison test: ranks "what are we building today?" against actual
 * r/vibecoding posts from Reddit's search results (screenshot reference).
 *
 * Run: node tests/vibecoding-comparison.test.js
 */

// ── Copied ranking functions from service-worker.js ─────────────────────────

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
  return (text || '')
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9]/g, ''))
    .filter((t) => t.length > 0);
}

function extractKeywords(text) {
  return getWords(text).filter((w) => !STOP_WORDS.has(w));
}

const RANK_WEIGHTS = {
  PHRASE_2:      15,
  PHRASE_EXTRA:   5,
  TITLE_KW:       4,
  BODY_KW:        1.5,
  COVERAGE:       5,
  PROXIMITY:      3,
  LONG_PENALTY:  -2,
};
const LONG_TITLE_THRESHOLD = 10;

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
      ) { len++; }
      if (len > best) best = len;
    }
  }
  return best;
}

function proximityScore(keywords, words) {
  const positions = [];
  const found = new Set();
  for (const kw of keywords) {
    if (found.has(kw)) continue;
    for (let i = 0; i < words.length; i++) {
      if (words[i] === kw) { positions.push(i); found.add(kw); break; }
    }
  }
  if (positions.length < 2) return 0;
  positions.sort((a, b) => a - b);
  let totalGap = 0;
  for (let i = 1; i < positions.length; i++) totalGap += positions[i] - positions[i - 1];
  const avgGap = totalGap / (positions.length - 1);
  return Math.max(0, 1 - (avgGap - 1) / 10);
}

function rankResultsDetailed(posts, query) {
  const keywords = extractKeywords(query);
  const queryWords = getWords(query);
  const W = RANK_WEIGHTS;

  return posts.map((post) => {
    const titleWords = getWords(post.title);
    const bodyWords = getWords(post.selftext || '');
    const titleKws = extractKeywords(post.title);
    const titleWordSet = new Set(titleWords);
    const bodyWordSet = new Set(bodyWords);

    const fullPhraseLen = longestPhraseMatch(queryWords, titleWords);
    const kwPhraseLen = longestPhraseMatch(keywords, titleKws);
    const phraseLen = Math.max(fullPhraseLen, kwPhraseLen);
    const phraseScore = phraseLen >= 2
      ? W.PHRASE_2 + Math.max(0, phraseLen - 2) * W.PHRASE_EXTRA
      : 0;

    let titleHits = 0;
    for (const kw of keywords) { if (titleWordSet.has(kw)) titleHits++; }
    const titleKwScore = titleHits * W.TITLE_KW;

    let bodyOnlyHits = 0;
    for (const kw of keywords) {
      if (!titleWordSet.has(kw) && bodyWordSet.has(kw)) bodyOnlyHits++;
    }
    const bodyKwScore = bodyOnlyHits * W.BODY_KW;

    let totalFound = 0;
    for (const kw of keywords) {
      if (titleWordSet.has(kw) || bodyWordSet.has(kw)) totalFound++;
    }
    const coverageScore = (totalFound / keywords.length) * W.COVERAGE;

    const proxScore = proximityScore(keywords, titleWords) * W.PROXIMITY;

    const longPenalty = titleWords.length > LONG_TITLE_THRESHOLD ? W.LONG_PENALTY : 0;

    const total = phraseScore + titleKwScore + bodyKwScore + coverageScore + proxScore + longPenalty;

    return {
      title: post.title,
      redditScore: post.score,
      breakdown: {
        phrase: phraseScore,
        phraseLen,
        titleKw: titleKwScore,
        bodyKw: bodyKwScore,
        coverage: +coverageScore.toFixed(2),
        proximity: +proxScore.toFixed(2),
        longPenalty,
      },
      total: +total.toFixed(2),
    };
  }).sort((a, b) => {
    const diff = b.total - a.total;
    return diff !== 0 ? diff : b.redditScore - a.redditScore;
  });
}

// ── Simulated r/vibecoding search results (from screenshot) ─────────────────

const QUERY = 'what are we building today?';

const SEARCH_RESULTS = [
  // Posts visible in the Reddit screenshot (shuffled to simulate API order)
  { title: 'What are you guys building?', selftext: '', score: 9, numComments: 69 },
  { title: "Who's actually building something serious?", selftext: '', score: 15, numComments: 0 },
  { title: 'What are you building this week?', selftext: '', score: 22, numComments: 46 },
  { title: "You can build anything in a weekend now. But 65% of builders say their real problem isn't building. It's knowing WHAT to build", selftext: '', score: 13, numComments: 66 },
  { title: 'What are you building? Share your project!', selftext: '', score: 20, numComments: 131 },
  { title: 'What are you building this Sunday?', selftext: '', score: 8, numComments: 60 },
  // Extra noise posts to test filtering
  { title: 'How I learned to mass deploy microservices', selftext: '', score: 45, numComments: 12 },
  { title: 'Best AI tools for coding in 2025', selftext: '', score: 120, numComments: 88 },
  { title: 'Show off what you built this month', selftext: 'Share your projects and get feedback from the community', score: 30, numComments: 55 },
  { title: 'New to coding — where do I start?', selftext: '', score: 60, numComments: 200 },
];

// ── Run and display ─────────────────────────────────────────────────────────

console.log('='.repeat(70));
console.log(`QUERY: "${QUERY}"`);
console.log(`Keywords after stop-word removal: [${extractKeywords(QUERY).join(', ')}]`);
console.log(`Full words: [${getWords(QUERY).join(', ')}]`);
console.log('='.repeat(70));

const ranked = rankResultsDetailed(SEARCH_RESULTS, QUERY);

console.log('\nRANKED RESULTS:\n');
ranked.forEach((r, i) => {
  const bar = '#'.repeat(Math.max(0, Math.round(r.total)));
  console.log(`  ${i + 1}. [${r.total.toFixed(1).padStart(5)}] ${r.title}`);
  console.log(`          ${bar}`);
  console.log(`          phrase=${r.breakdown.phrase} (${r.breakdown.phraseLen}-word)  title_kw=${r.breakdown.titleKw}  body_kw=${r.breakdown.bodyKw}  coverage=${r.breakdown.coverage}  proximity=${r.breakdown.proximity}  long_pen=${r.breakdown.longPenalty}  reddit_score=${r.redditScore}`);
  console.log();
});

// ── Assertions ──────────────────────────────────────────────────────────────

console.log('='.repeat(70));
console.log('ASSERTIONS:\n');

let passed = 0;
let failed = 0;

function assert(cond, name) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else      { failed++; console.error(`  ✗ ${name}`); }
}

// ── Exact ranking order (must match user-specified target) ───────────────────

const EXPECTED_ORDER = [
  { rank: 1, score: 21.5, title: 'What are you building this week?' },
  { rank: 2, score: 21.5, title: 'What are you building? Share your project!' },
  { rank: 3, score: 21.5, title: 'What are you guys building?' },
  { rank: 4, score: 21.5, title: 'What are you building this Sunday?' },
  { rank: 5, score:  6.5, title: "Who's actually building something serious?" },
  { rank: 6, score:  4.5, title: "You can build anything in a weekend now. But 65% of builders say their real problem isn't building. It's knowing WHAT to build" },
];

for (const expected of EXPECTED_ORDER) {
  const actual = ranked[expected.rank - 1];
  assert(actual.title === expected.title,
    `rank #${expected.rank}: "${expected.title}"`);
  assert(actual.total === expected.score,
    `rank #${expected.rank} score = ${expected.score} (got ${actual.total})`);
}

// Noise posts must all rank below the 6 building-related posts
const noiseStartRank = 7;
for (let i = noiseStartRank - 1; i < ranked.length; i++) {
  assert(ranked[i].total === 0,
    `rank #${i + 1} is noise with score 0: "${ranked[i].title}"`);
}

console.log(`\n${'='.repeat(70)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(70));

process.exit(failed > 0 ? 1 : 0);
