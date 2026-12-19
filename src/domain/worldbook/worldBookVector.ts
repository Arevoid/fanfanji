import type { WorldBookEntry } from "../../types";
import { buildSemanticVectorFromTokens, cosineSimilarity, tokenizeMemoryText } from "../memory/semanticVector";

/** Similarity cutoff tuned for the deterministic local vector fallback. */
export const WORLD_BOOK_VECTOR_MATCH_THRESHOLD = 0.3;
const WORLD_BOOK_VECTOR_RESULT_LIMIT = 8;
const WORLD_BOOK_VECTOR_CACHE_LIMIT = 256;

interface WorldBookVectorCandidate {
  entry: WorldBookEntry;
  score: number;
}

interface CachedEntryVector {
  title: string;
  keywords: string;
  content: string;
  tokens: Set<string>;
  vector: number[];
}

// Entries are re-parsed from storage on every generation, so object identity
// never repeats; key by id and validate the source fields verbatim instead.
// Bounded so deleted entries cannot pin their content in memory forever.
const entryVectorCache = new Map<string, CachedEntryVector>();

function cachedEntryVector(entry: WorldBookEntry): CachedEntryVector {
  const keywords = entry.keywords || "";
  const cached = entryVectorCache.get(entry.id);
  if (cached && cached.title === entry.title && cached.keywords === keywords && cached.content === entry.content) {
    // Refresh recency so frequently matched entries survive eviction.
    entryVectorCache.delete(entry.id);
    entryVectorCache.set(entry.id, cached);
    return cached;
  }
  const entryText = `${entry.title}\n${keywords}\n${entry.content}`;
  const tokenList = tokenizeMemoryText(entryText);
  const fresh: CachedEntryVector = {
    title: entry.title,
    keywords,
    content: entry.content,
    tokens: new Set(tokenList),
    vector: buildSemanticVectorFromTokens(tokenList),
  };
  entryVectorCache.delete(entry.id);
  entryVectorCache.set(entry.id, fresh);
  while (entryVectorCache.size > WORLD_BOOK_VECTOR_CACHE_LIMIT) {
    const oldest = entryVectorCache.keys().next().value;
    if (oldest === undefined) break;
    entryVectorCache.delete(oldest);
  }
  return fresh;
}

export function rankWorldBookVectorEntries(
  queryText: string,
  entries: readonly WorldBookEntry[],
  limit = WORLD_BOOK_VECTOR_RESULT_LIMIT,
  threshold = WORLD_BOOK_VECTOR_MATCH_THRESHOLD,
): WorldBookVectorCandidate[] {
  const queryTokenList = tokenizeMemoryText(queryText);
  const queryVector = buildSemanticVectorFromTokens(queryTokenList);
  const queryTokens = new Set(queryTokenList);
  return entries
    .map((entry) => {
      const { tokens: entryTokens, vector: entryVector } = cachedEntryVector(entry);
      const overlap = [...queryTokens].filter((token) => entryTokens.has(token)).length;
      const lexicalBoost = overlap / Math.max(1, Math.min(queryTokens.size, entryTokens.size));
      return {
        entry,
        // Cosine similarity provides the semantic signal; the small token
        // overlap boost stabilizes short Chinese queries where hashing alone
        // can under-weight a meaningful shared bigram.
        score: cosineSimilarity(queryVector, entryVector) + lexicalBoost * 0.5,
      };
    })
    .filter((candidate) => candidate.score >= threshold)
    .sort((left, right) => right.score - left.score || left.entry.id.localeCompare(right.entry.id))
    .slice(0, Math.max(1, limit));
}
