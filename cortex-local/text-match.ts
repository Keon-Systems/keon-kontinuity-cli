/**
 * Cortex Local text search. SPDX-License-Identifier: FSL-1.1-Apache-2.0
 *
 * Keep whitespace boundaries and lowercase normalization compatible with existing
 * SQLite term indexes. Punctuation stays attached, including tags such as [note].
 */
export function splitTerms(text: string): string[] {
  return text.toLowerCase().match(/\S+/gu) ?? [];
}

/** Fraction of distinct query terms present, independent of word frequency. */
export function termOverlapScore(query: string, content: string): number {
  const terms = new Set(splitTerms(query));
  if (!terms.size) return 0;
  const words = new Set(splitTerms(content));
  return [...terms].filter(term => words.has(term)).length / terms.size;
}

export const LOCAL_SEARCH_VERSION = "local-text-recency/1";

interface Match {
  relevance: number;
  row: { created_at: string; shard_id: string };
}

/** Matching terms first, then newest creation time. IDs stabilize same-time ties. */
export function compareMatches(a: Match, b: Match): number {
  return b.relevance - a.relevance
    || b.row.created_at.localeCompare(a.row.created_at)
    || a.row.shard_id.localeCompare(b.row.shard_id);
}
