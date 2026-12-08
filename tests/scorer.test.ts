import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  LIVE_STATE_BONUS,
  computeBaseScore,
  fuzzyMatch,
  normalizeQuery,
  rankCatalog,
  recencyScore,
  scoreItem,
} from "../shared/try-core/scorer.ts";
import { makeItem } from "./fakes.ts";

const HOUR = 3_600_000;
const NOW = 1_000 * HOUR;

describe("scorer: time decay & base score", () => {
  it("recency follows 3.0 / sqrt(hours + 1)", () => {
    assert.equal(recencyScore(NOW, NOW), 3.0);
    assert.equal(recencyScore(NOW - 3 * HOUR, NOW), 1.5);
    assert.equal(recencyScore(NOW + 5 * HOUR, NOW), 3.0, "future activity clamps to zero delta");
  });

  it("adds +2.0 for date prefix and live-state bonuses", () => {
    const plain = makeItem({ basename: "foo", effectiveActivityMs: NOW });
    const dated = makeItem({ basename: "2026-12-08-foo", effectiveActivityMs: NOW });
    assert.equal(computeBaseScore(plain, NOW), 3.0);
    assert.equal(computeBaseScore(dated, NOW), 5.0);
    for (const state of ["needs_input", "running", "attention", "idle"] as const) {
      const item = makeItem({ basename: "foo", effectiveActivityMs: NOW, aggregateState: state });
      assert.equal(computeBaseScore(item, NOW), 3.0 + LIVE_STATE_BONUS[state]);
    }
    assert.equal(LIVE_STATE_BONUS.needs_input, 4.0);
    assert.equal(LIVE_STATE_BONUS.running, 3.0);
    assert.equal(LIVE_STATE_BONUS.attention, 1.5);
    assert.equal(LIVE_STATE_BONUS.idle, 0.6);
  });

  it("empty query returns everything ordered by base score", () => {
    const old = makeItem({ basename: "old", effectiveActivityMs: NOW - 100 * HOUR });
    const fresh = makeItem({ basename: "fresh", effectiveActivityMs: NOW });
    // 3/sqrt(51) + 3.0 (running bonus) ~= 3.42 > fresh idle-less 3.0
    const running = makeItem({ basename: "busy", effectiveActivityMs: NOW - 50 * HOUR, aggregateState: "running" });
    const ranked = rankCatalog([old, fresh, running], "   ", { nowMs: NOW });
    assert.deepEqual(
      ranked.map((r) => r.item.basename),
      ["busy", "fresh", "old"],
    );
    assert.ok(ranked.every((r) => r.highlightPositions.length === 0 && r.matchedField === null));
  });
});

describe("scorer: fuzzy matching", () => {
  it("normalizes whitespace and case", () => {
    assert.equal(normalizeQuery("  KV  Cache "), "kvcache");
  });

  it("returns precise highlight positions on the original basename", () => {
    const item = makeItem({ basename: "2026-12-08-kv-cache", effectiveActivityMs: NOW });
    const scored = scoreItem(item, "kv", NOW);
    assert.ok(scored !== null);
    assert.deepEqual(scored.highlightPositions, [11, 12]);
    assert.equal(scored.matchedField, "basename");
    const multi = scoreItem(item, "KV cache", NOW);
    assert.ok(multi !== null);
    assert.equal(multi.highlightPositions.map((p) => item.basename[p]).join(""), "kvcache");
    const positions = multi.highlightPositions;
    for (let i = 1; i < positions.length; i += 1) assert.ok((positions[i] ?? 0) > (positions[i - 1] ?? 0));
  });

  it("chooses the optimal placement instead of greedy leftmost", () => {
    const result = fuzzyMatch("a-ab", "ab", 0);
    assert.ok(result !== null);
    assert.deepEqual(result.positions, [2, 3]);
  });

  it("rejects out-of-order or missing characters", () => {
    assert.equal(fuzzyMatch("abc", "ca", 0), null);
    assert.equal(fuzzyMatch("abc", "abcd", 0), null);
    assert.equal(fuzzyMatch("abc", "z", 0), null);
    const ranked = rankCatalog([makeItem({ basename: "alpha" }), makeItem({ basename: "beta" })], "zz", { nowMs: NOW });
    assert.equal(ranked.length, 0);
  });

  it("rewards word boundaries", () => {
    const boundary = makeItem({ basename: "ab-cd", effectiveActivityMs: NOW });
    const midWord = makeItem({ basename: "abxcd", effectiveActivityMs: NOW });
    const ranked = rankCatalog([midWord, boundary], "ac", { nowMs: NOW });
    assert.deepEqual(
      ranked.map((r) => r.item.basename),
      ["ab-cd", "abxcd"],
    );
  });

  it("rewards contiguous matches and span density", () => {
    const tight = makeItem({ basename: "abc-x", effectiveActivityMs: NOW });
    const spread = makeItem({ basename: "a-b-c", effectiveActivityMs: NOW });
    const ranked = rankCatalog([spread, tight], "abc", { nowMs: NOW });
    assert.equal(ranked[0]?.item.basename, "abc-x");
    assert.ok((ranked[0]?.score ?? 0) > (ranked[1]?.score ?? 0));
  });

  it("rewards compact (short) names", () => {
    const short = makeItem({ basename: "kv", effectiveActivityMs: NOW });
    const long = makeItem({ basename: "kv-cache-experiment-long", effectiveActivityMs: NOW });
    const ranked = rankCatalog([long, short], "kv", { nowMs: NOW });
    assert.deepEqual(
      ranked.map((r) => r.item.basename),
      ["kv", "kv-cache-experiment-long"],
    );
  });

  it("matches final score formula exactly", () => {
    const item = makeItem({ basename: "kv", effectiveActivityMs: NOW });
    // base 3.0; points: k@0 (1+1) + v@1 (1 + 2/sqrt(1)) = 5; density 2/2; compact 10/12
    const scored = scoreItem(item, "kv", NOW);
    assert.ok(scored !== null);
    assert.ok(Math.abs(scored.score - (3 + 5) * 1 * (10 / 12)) < 1e-9);
  });

  it("falls back to graduatedFromTryName aliases", () => {
    const graduated = makeItem({
      basename: "foo",
      tier: "code",
      graduatedFromTryName: "2026-12-08-oldname",
      effectiveActivityMs: NOW,
    });
    const scored = scoreItem(graduated, "oldname", NOW);
    assert.ok(scored !== null);
    assert.equal(scored.matchedField, "graduatedFromTryName");
    assert.equal(scored.highlightPositions.map((p) => "2026-12-08-oldname"[p]).join(""), "oldname");
    const byDate = scoreItem(makeItem({ ...graduated, graduatedFromTryName: "2026-12-08-foo" }), "12-08 foo", NOW);
    assert.ok(byDate !== null);
    assert.equal(byDate.matchedField, "graduatedFromTryName");
    const primary = scoreItem(graduated, "foo", NOW);
    assert.equal(primary?.matchedField, "basename");
  });

  it("supports tier filter, limit and deterministic tie-breaks", () => {
    const items = [
      makeItem({ basename: "b-proj", tier: "code" }),
      makeItem({ basename: "a-proj", tier: "code" }),
      makeItem({ basename: "c-proj", tier: "try" }),
    ];
    const code = rankCatalog(items, "", { nowMs: NOW, tierFilter: "code" });
    assert.deepEqual(
      code.map((r) => r.item.basename),
      ["a-proj", "b-proj"],
    );
    assert.equal(rankCatalog(items, "proj", { nowMs: NOW, limit: 1 }).length, 1);
    const again = rankCatalog([...items].reverse(), "", { nowMs: NOW });
    assert.deepEqual(
      again.map((r) => r.item.basename),
      rankCatalog(items, "", { nowMs: NOW }).map((r) => r.item.basename),
    );
  });
});
