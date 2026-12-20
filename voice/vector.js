/**
 * VoiceAtEase — voice/vector.js
 *
 * Pure text-vector helpers shared by the browser Drive vault and Node tests.
 * Documents are split into chunks, each chunk becomes a sparse TF-IDF vector
 * (term -> count; IDF is computed over the whole index at search time), and
 * queries are ranked by cosine similarity. No network, no storage, no keys:
 * the index itself (chunks + term counts) is what gets persisted — in the
 * user's own Google Drive (see drive-vault.js), so there is no external
 * vector database to pay for or sync.
 */

const STOPWORDS = new Set(
  ("the a an and or but if then else when while of at by for with about into through after over between out against during without before under around among is are was were be been being have has had do does did will would shall should can could may might must i you he she it we they me him her us them my your his its our their this that these those am to in on for please tell show give what how when where who why").split(" "),
);

/**
 * Lowercase, split on anything that is not a letter/number (Unicode-aware,
 * so Tamil/CJK/etc. survive), drop 1-char tokens and common stopwords.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  if (!text) return [];
  // \p{M} (combining marks) keeps Tamil/Indic vowel signs attached to
  // their consonants instead of splitting every syllable apart.
  const parts = String(text).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];
  return parts.filter((w) => w.length >= 2 && !STOPWORDS.has(w));
}

/** Term -> occurrence count for a token list. */
export function termCounts(tokens) {
  const counts = {};
  for (const t of tokens) counts[t] = (counts[t] || 0) + 1;
  return counts;
}

/**
 * Split text into overlapping chunks on paragraph/sentence boundaries where
 * possible. Every chunk is non-empty; chunking always terminates.
 * @param {string} text
 * @param {{maxChars?: number, overlap?: number}} [opts]
 * @returns {string[]}
 */
export function chunkText(text, { maxChars = 1200, overlap = 200 } = {}) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const chunks = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + maxChars, clean.length);
    if (end < clean.length) {
      // Prefer a sentence/word boundary near the limit.
      const window = clean.slice(start, end);
      const cut = Math.max(window.lastIndexOf(". "), window.lastIndexOf(" "));
      if (cut > maxChars * 0.4) end = start + cut + 1;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return chunks;
}

/**
 * Inverse-document-frequency weights for every term in an index's chunks:
 * idf(term) = ln(1 + N / df) + 1, where df is the number of chunks using it.
 * @param {Array<{terms: object}>} chunks
 * @returns {object} term -> idf weight
 */
export function computeIdf(chunks) {
  const df = new Map();
  for (const chunk of chunks || []) {
    for (const term of Object.keys(chunk.terms || {})) df.set(term, (df.get(term) || 0) + 1);
  }
  const idf = {};
  const n = Math.max(1, (chunks || []).length);
  for (const [term, freq] of df) idf[term] = Math.log(1 + n / freq) + 1;
  return idf;
}

/** Sparse TF-IDF vector (L2-normalized) from term counts and an IDF table. */
export function tfidfVector(counts, idf) {
  const vec = {};
  let norm = 0;
  for (const [term, count] of Object.entries(counts || {})) {
    const w = (1 + Math.log(count)) * (idf?.[term] ?? 1);
    vec[term] = w;
    norm += w * w;
  }
  norm = Math.sqrt(norm) || 1;
  for (const term of Object.keys(vec)) vec[term] /= norm;
  return vec;
}

/** Cosine similarity of two L2-normalized sparse vectors. */
export function cosine(a, b) {
  if (!a || !b) return 0;
  const [small, large] = Object.keys(a).length <= Object.keys(b).length ? [a, b] : [b, a];
  let sum = 0;
  for (const term of Object.keys(small)) {
    if (large[term]) sum += small[term] * large[term];
  }
  return sum;
}

/**
 * Rank chunks against a query. Returns copies annotated with `score`,
 * best first; zero-score hits are dropped.
 * @param {Array<object>} chunks index chunks ({terms, text, ...})
 * @param {string} queryText
 * @param {number} [topK=5]
 * @returns {Array<object>}
 */
export function searchChunks(chunks, queryText, topK = 5) {
  const list = chunks || [];
  if (!list.length) return [];
  const idf = computeIdf(list);
  const queryVec = tfidfVector(termCounts(tokenize(queryText)), idf);
  if (!Object.keys(queryVec).length) return [];
  return list
    .map((chunk) => ({ ...chunk, score: cosine(queryVec, tfidfVector(chunk.terms, idf)) }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, topK));
}
