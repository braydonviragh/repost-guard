'use strict';

/**
 * Tests for the search result ranking functions in service-worker.js.
 * Run: node tests/rank-results.test.js
 */

// ── Extract the pure functions we need to test ──────────────────────────────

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
      ) {
        len++;
      }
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
  return Math.max(0, 1 - (avgGap - 1) / 10);
}

function rankResults(posts, query, maxResults) {
  const keywords = extractKeywords(query);
  if (keywords.length === 0) return posts.slice(0, maxResults);
  const queryWords = getWords(query);
  const W = RANK_WEIGHTS;
  const scored = posts.map((post) => {
    const titleWords = getWords(post.title);
    const bodyWords = getWords(post.selftext || '');
    const titleKws = extractKeywords(post.title);
    const titleWordSet = new Set(titleWords);
    const bodyWordSet = new Set(bodyWords);
    let score = 0;
    const fullPhraseLen = longestPhraseMatch(queryWords, titleWords);
    const kwPhraseLen = longestPhraseMatch(keywords, titleKws);
    const phraseLen = Math.max(fullPhraseLen, kwPhraseLen);
    if (phraseLen >= 2) {
      score += W.PHRASE_2 + Math.max(0, phraseLen - 2) * W.PHRASE_EXTRA;
    }
    let titleHits = 0;
    for (const kw of keywords) {
      if (titleWordSet.has(kw)) titleHits++;
    }
    score += titleHits * W.TITLE_KW;
    let bodyOnlyHits = 0;
    for (const kw of keywords) {
      if (!titleWordSet.has(kw) && bodyWordSet.has(kw)) bodyOnlyHits++;
    }
    score += bodyOnlyHits * W.BODY_KW;
    let totalFound = 0;
    for (const kw of keywords) {
      if (titleWordSet.has(kw) || bodyWordSet.has(kw)) totalFound++;
    }
    score += (totalFound / keywords.length) * W.COVERAGE;
    score += proximityScore(keywords, titleWords) * W.PROXIMITY;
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

// ── Test Helpers ────────────────────────────────────────────────────────────

function makePost(title, selftext = '', score = 1) {
  return { id: title.slice(0, 6), title, selftext, score, numComments: 0, createdUtc: 0 };
}

let passed = 0;
let failed = 0;

function assert(condition, name) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}`);
  }
}

function assertOrder(posts, expectedTitleOrder, name) {
  const actual = posts.map((p) => p.title);
  const ok = expectedTitleOrder.every((t, i) => actual[i] === t);
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error(`    expected: ${JSON.stringify(expectedTitleOrder)}`);
    console.error(`    actual:   ${JSON.stringify(actual)}`);
  }
}

// ── Tests ───────────────────────────────────────────────────────────────────

console.log('\n--- extractKeywords ---');
{
  const kw = extractKeywords('what are we building today');
  assert(kw.length === 2, 'strips stop words from "what are we building today"');
  assert(kw[0] === 'building' && kw[1] === 'today', 'keeps "building" and "today"');

  const kw2 = extractKeywords('best gaming laptop 2024');
  assert(kw2.length === 4, '"best gaming laptop 2024" → 4 keywords');

  const kw3 = extractKeywords('the and or but');
  assert(kw3.length === 0, 'all stop words → empty');

  const kw4 = extractKeywords('');
  assert(kw4.length === 0, 'empty string → empty');
}

console.log('\n--- longestPhraseMatch ---');
{
  assert(longestPhraseMatch(['building', 'today'], ['building', 'today']) === 2,
    'exact 2-word phrase match');
  assert(longestPhraseMatch(['best', 'gaming', 'laptop'], ['best', 'gaming', 'laptop', 'guide']) === 3,
    '3-word phrase at start');
  assert(longestPhraseMatch(['gaming', 'laptop'], ['best', 'gaming', 'laptop']) === 2,
    '2-word phrase match offset in target');
  assert(longestPhraseMatch(['building', 'today'], ['building', 'stuff', 'today']) === 1,
    'no consecutive match → 1 (not counted as phrase)');
  assert(longestPhraseMatch(['cats'], ['cats', 'dogs']) === 0,
    'single keyword query → 0');
  assert(longestPhraseMatch([], ['cats']) === 0,
    'empty query → 0');
}

console.log('\n--- proximityScore ---');
{
  const s1 = proximityScore(['building', 'today'], ['building', 'today']);
  assert(s1 === 1, 'consecutive keywords → 1.0');

  const s2 = proximityScore(['building', 'today'], ['building', 'stuff', 'today']);
  assert(s2 > 0.5, 'gap of 2 → > 0.5');
  assert(s2 < 1, 'gap of 2 → < 1.0');

  const s3 = proximityScore(['cats'], ['cats', 'dogs']);
  assert(s3 === 0, 'single keyword → 0');

  const s4 = proximityScore(['a', 'b'], ['x', 'y', 'z']);
  assert(s4 === 0, 'no keywords found → 0');
}

console.log('\n--- rankResults: basic ordering ---');
{
  const query = 'what are we building today';
  const posts = [
    makePost('random unrelated post'),
    makePost('building today'),
    makePost('started building something cool today'),
    makePost('building'),
  ];

  const ranked = rankResults(posts, query, 4);

  assertOrder(ranked, [
    'building today',
    'started building something cool today',
    'building',
    'random unrelated post',
  ], 'exact phrase match ranks first, partial match second');
}

console.log('\n--- rankResults: phrase length matters ---');
{
  const query = 'best gaming laptop 2024';
  const posts = [
    makePost('gaming laptop recommendations'),
    makePost('best gaming laptop 2024 review'),
    makePost('best gaming laptop buyers guide'),
  ];

  const ranked = rankResults(posts, query, 3);

  assert(ranked[0].title === 'best gaming laptop 2024 review',
    '4-keyword phrase match ranks first');
  assert(ranked[1].title === 'best gaming laptop buyers guide',
    '3-keyword phrase match ranks second');
  assert(ranked[2].title === 'gaming laptop recommendations',
    '2-keyword phrase match ranks third');
}

console.log('\n--- rankResults: title keywords beat body keywords ---');
{
  const query = 'cats tricks';
  const posts = [
    makePost('tricks for dogs', 'my cats love these', 10),
    makePost('cats doing tricks', '', 1),
  ];

  const ranked = rankResults(posts, query, 2);

  assert(ranked[0].title === 'cats doing tricks',
    'both keywords in title beats split title/body');
}

console.log('\n--- rankResults: body keywords still count ---');
{
  const query = 'python debugging tips';
  const posts = [
    makePost('totally unrelated post', '', 100),
    makePost('python guide', 'here are some debugging tips'),
  ];

  const ranked = rankResults(posts, query, 2);

  assert(ranked[0].title === 'python guide',
    'post with title+body keyword matches beats no matches');
}

console.log('\n--- rankResults: coverage bonus ---');
{
  const query = 'red blue green yellow';
  const posts = [
    makePost('red blue', '', 10),
    makePost('red blue green yellow', '', 1),
  ];

  const ranked = rankResults(posts, query, 2);

  assert(ranked[0].title === 'red blue green yellow',
    '100% coverage beats 50% coverage despite lower reddit score');
}

console.log('\n--- rankResults: long title penalty ---');
{
  const query = 'cats';
  const posts = [
    makePost('cats are the best animals in the entire world and everyone knows it forever', '', 1),
    makePost('cats rule', '', 1),
  ];

  const ranked = rankResults(posts, query, 2);

  assert(ranked[0].title === 'cats rule',
    'short focused title beats long rambling title');
}

console.log('\n--- rankResults: empty/all-stopword query ---');
{
  const posts = [makePost('aaa'), makePost('bbb'), makePost('ccc')];

  const r1 = rankResults(posts, '', 2);
  assert(r1.length === 2, 'empty query returns first maxResults posts');
  assert(r1[0].title === 'aaa', 'preserves original order for empty query');

  const r2 = rankResults(posts, 'the and or', 2);
  assert(r2.length === 2, 'all-stopword query returns first maxResults posts');
}

console.log('\n--- rankResults: reddit score tiebreaker ---');
{
  const query = 'cats';
  const posts = [
    makePost('cats', '', 10),
    makePost('cats', '', 500),
  ];

  const ranked = rankResults(posts, query, 2);

  assert(ranked[0].score === 500,
    'higher reddit score wins when relevance is tied');
}

console.log('\n--- rankResults: proximity matters ---');
{
  const query = 'gaming laptop review';
  const posts = [
    makePost('gaming laptop review'),
    makePost('gaming accessories for your laptop setup and review'),
  ];

  const ranked = rankResults(posts, query, 2);

  assert(ranked[0].title === 'gaming laptop review',
    'tight proximity beats spread-out keywords');
}

console.log('\n--- rankResults: structural phrase matching (r/vibecoding scenario) ---');
{
  // Real-world scenario: query "what are you building this week" on r/vibecoding.
  // Reddit shows many "what are you building" variants ranked high.
  // Full-word phrase matching catches the shared structure.
  const query = 'what are you building this week';
  const posts = [
    makePost('What are you building this week?', '', 22),
    makePost('What are you building this Sunday?', '', 8),
    makePost('What are you building? Share your project!', '', 20),
    makePost('What are you guys building?', '', 9),
    makePost("Who's actually building something serious?", '', 15),
    makePost("You can build anything in a weekend now. But 65% of builders say their real problem isn't building.", '', 13),
    makePost('random unrelated post about coding', '', 50),
  ];

  const ranked = rankResults(posts, query, 7);

  // Exact match should be first
  assert(ranked[0].title === 'What are you building this week?',
    'exact structural match ranks #1');

  // "What are you building this Sunday?" shares 5-word structural phrase
  assert(ranked[1].title === 'What are you building this Sunday?',
    '5-word structural phrase ranks #2');

  // All "what are you building" variants should outrank unrelated posts
  const topTitles = ranked.slice(0, 4).map((p) => p.title);
  const allBuilding = topTitles.every((t) => t.toLowerCase().includes('building'));
  assert(allBuilding, 'top 4 results all contain "building"');

  // Unrelated post should be last
  assert(ranked[ranked.length - 1].title === 'random unrelated post about coding',
    'unrelated post ranks last');
}

// ── Summary ─────────────────────────────────────────────────────────────────

console.log(`\n${'='.repeat(40)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(40));

process.exit(failed > 0 ? 1 : 0);
