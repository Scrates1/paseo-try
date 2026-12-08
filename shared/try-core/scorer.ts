/**
 * Time-decay x word-boundary fuzzy scorer with precise highlight positions.
 *
 * baseScore   = 3.0 / sqrt(hoursSinceActivity + 1) + (datePrefix ? 2.0 : 0) + liveStateBonus
 * matchPoints = sum(1 + boundaryBonus) + sum(2.0 / sqrt(gap + 1))
 * finalScore  = (baseScore + matchPoints) * k / (lastPos + 1) * 10 / (|T| + 10)
 */

import type { LiveWorkspaceState, ProjectTier, ScoredCatalogItem, TryCatalogItem } from "./types.ts";

export const LIVE_STATE_BONUS: Readonly<Record<LiveWorkspaceState, number>> = {
  needs_input: 4.0,
  running: 3.0,
  attention: 1.5,
  idle: 0.6,
  archiving: 0,
  unregistered: 0,
};

const MAX_QUERY_LENGTH = 64;
const HOUR_MS = 3_600_000;
const ALNUM_RE = /[\p{L}\p{N}]/u;

export function recencyScore(effectiveActivityMs: number, nowMs: number): number {
  const deltaHours = Math.max(0, nowMs - effectiveActivityMs) / HOUR_MS;
  return 3.0 / Math.sqrt(deltaHours + 1.0);
}

export function computeBaseScore(item: TryCatalogItem, nowMs: number): number {
  return (
    recencyScore(item.effectiveActivityMs, nowMs) +
    (item.datePrefix !== null ? 2.0 : 0) +
    LIVE_STATE_BONUS[item.aggregateState]
  );
}

/** Lowercases and removes whitespace; bounded to 64 characters. */
export function normalizeQuery(query: string): string {
  return query.toLowerCase().replace(/\s+/g, "").slice(0, MAX_QUERY_LENGTH);
}

export interface FuzzyMatchResult {
  readonly score: number;
  readonly matchPoints: number;
  readonly positions: readonly number[];
}

function isBoundary(target: string, index: number): boolean {
  if (index === 0) return true;
  return !ALNUM_RE.test(target.charAt(index - 1));
}

/**
 * Finds the optimal ordered subsequence placement of `normalizedQuery` inside
 * `target` (dynamic programming over all placements) maximizing the final
 * score formula for the given `baseScore`. Returns `null` when any query
 * character cannot be matched in order.
 */
export function fuzzyMatch(target: string, normalizedQuery: string, baseScore: number): FuzzyMatchResult | null {
  const k = normalizedQuery.length;
  const n = target.length;
  if (k === 0 || k > n) return null;
  const lowered: string[] = [];
  for (let j = 0; j < n; j += 1) lowered.push(target.charAt(j).toLowerCase());

  // Candidate positions per query character.
  const candidates: number[][] = [];
  for (let i = 0; i < k; i += 1) {
    const ch = normalizedQuery.charAt(i);
    const list: number[] = [];
    for (let j = 0; j < n; j += 1) if (lowered[j] === ch) list.push(j);
    if (list.length === 0) return null;
    candidates.push(list);
  }

  // best[i] maps position -> best matchPoints for q[0..i] ending at that position.
  const best: Map<number, number>[] = [];
  const prev: Map<number, number>[] = [];
  const first = new Map<number, number>();
  for (const j of candidates[0] ?? []) first.set(j, 1 + (isBoundary(target, j) ? 1 : 0));
  best.push(first);
  prev.push(new Map());

  for (let i = 1; i < k; i += 1) {
    const layer = new Map<number, number>();
    const back = new Map<number, number>();
    const before = best[i - 1] ?? new Map<number, number>();
    for (const j of candidates[i] ?? []) {
      let bestValue = Number.NEGATIVE_INFINITY;
      let bestPrev = -1;
      for (const [jp, value] of before) {
        if (jp >= j) continue;
        const gap = j - jp - 1;
        const candidate = value + 2.0 / Math.sqrt(gap + 1);
        if (candidate > bestValue) {
          bestValue = candidate;
          bestPrev = jp;
        }
      }
      if (bestPrev === -1) continue;
      layer.set(j, bestValue + 1 + (isBoundary(target, j) ? 1 : 0));
      back.set(j, bestPrev);
    }
    if (layer.size === 0) return null;
    best.push(layer);
    prev.push(back);
  }

  const compactness = 10.0 / (n + 10.0);
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestEnd = -1;
  let bestPoints = 0;
  for (const [j, points] of best[k - 1] ?? new Map<number, number>()) {
    const score = (baseScore + points) * (k / (j + 1)) * compactness;
    if (score > bestScore) {
      bestScore = score;
      bestEnd = j;
      bestPoints = points;
    }
  }
  if (bestEnd === -1) return null;

  const positions: number[] = new Array<number>(k);
  let cursor = bestEnd;
  for (let i = k - 1; i >= 0; i -= 1) {
    positions[i] = cursor;
    if (i > 0) cursor = prev[i]?.get(cursor) ?? -1;
  }
  return { score: bestScore, matchPoints: bestPoints, positions };
}

/** Scores one catalog item; `null` when the query does not match. */
export function scoreItem(item: TryCatalogItem, query: string, nowMs: number): ScoredCatalogItem | null {
  const base = computeBaseScore(item, nowMs);
  const normalized = normalizeQuery(query);
  if (normalized.length === 0) {
    return { item, score: base, highlightPositions: [], matchedField: null };
  }
  const primary = fuzzyMatch(item.basename, normalized, base);
  if (primary !== null) {
    return { item, score: primary.score, highlightPositions: primary.positions, matchedField: "basename" };
  }
  if (item.graduatedFromTryName !== null) {
    const alias = fuzzyMatch(item.graduatedFromTryName, normalized, base);
    if (alias !== null) {
      return {
        item,
        score: alias.score,
        highlightPositions: alias.positions,
        matchedField: "graduatedFromTryName",
      };
    }
  }
  return null;
}

export interface RankOptions {
  readonly nowMs: number;
  readonly limit?: number;
  readonly tierFilter?: "all" | ProjectTier;
}

/**
 * Ranks catalog items: empty query => base score order; otherwise fuzzy
 * filtered. Ties break by recency, then basename for determinism.
 */
export function rankCatalog(
  items: readonly TryCatalogItem[],
  query: string,
  options: RankOptions,
): ScoredCatalogItem[] {
  const filter = options.tierFilter ?? "all";
  const scored: ScoredCatalogItem[] = [];
  for (const item of items) {
    if (filter !== "all" && item.tier !== filter) continue;
    const result = scoreItem(item, query, options.nowMs);
    if (result !== null) scored.push(result);
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.item.effectiveActivityMs !== a.item.effectiveActivityMs) {
      return b.item.effectiveActivityMs - a.item.effectiveActivityMs;
    }
    return a.item.basename < b.item.basename ? -1 : a.item.basename > b.item.basename ? 1 : 0;
  });
  if (options.limit !== undefined && options.limit >= 0) return scored.slice(0, options.limit);
  return scored;
}
