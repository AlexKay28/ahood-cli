// Ported from AlexKay28/ahood tests/lib/agent-activity-exact-sums.test.ts @34cb7756 (without the web-only quarter hours).
import { describe, expect, it } from "vitest";
import { addRequest, noRequests, project, totalsOfSums, type UsageAndCost } from "../../src/tracker/agent-activity/project.js";
import type { Cost, Usage } from "../../src/tracker/agent-activity/schema.js";
import { ev, seeded, shuffled } from "./agent-activity-helpers.js";

// #2269: a checkpoint adds the requests of a session in another order than a full read, so a total must not depend on it.

const USAGE: Usage = { input: 1, output: 1, cache_read: null, cache_write: null, reasoning: null, input_includes_cache: true };
const totalsOf = (requests: readonly { usage: Usage; cost: Cost }[]): UsageAndCost => {
  const sums = noRequests();
  for (const r of requests) addRequest(sums, r);
  return totalsOfSums(sums);
};
const estimated = (usd: number): { usage: Usage; cost: Cost } => ({ usage: USAGE, cost: { estimated_usd: usd, billed_usd: null } });
/** Costs in tenths of a billionth: one sum in ten lies on the edge between two billionths, where a float's last bit decides. */
const fineCosts = (seed: number, n: number): number[] => {
  const random = seeded(seed);
  return Array.from({ length: n }, () => Math.floor(random() * 5e8) / 1e10);
};
const billed = (usd: number): { usage: Usage; cost: Cost } => ({ usage: USAGE, cost: { estimated_usd: null, billed_usd: usd } });

describe("sums are the same in every order", () => {
  it("of costs finer than a billionth of a dollar", () => {
    for (let round = 0; round < 300; round++) {
      const costs = fineCosts(round, 200).map((usd, i) => (i % 2 ? billed : estimated)(usd));
      const expected = JSON.stringify(totalsOf(costs));
      for (const seed of [1, 2, 3]) expect(JSON.stringify(totalsOf(shuffled(costs, seed)))).toBe(expected);
    }
  });

  it("of a session, whatever its request ids are", () => {
    for (let round = 0; round < 60; round++) {
      const costs = fineCosts(round, 100);
      const session = (idOf: (i: number) => string) =>
        costs.map((usd, i) => ev("model.request.completed", i, { request_id: idOf(i), model: null, duration_ms: null, ...estimated(usd) }, { id: `e${i}` }));
      const forward = session((i) => `r${1000 + i}`);
      const backward = session((i) => `r${9000 - i}`);
      expect(project(backward).totals.cost).toEqual(project(forward).totals.cost);
    }
  });

  it("of values no session has, which the event format allows", () => {
    const huge = [1e300, 3.5, 1e16, 0.1, Number.MAX_VALUE, 1e15 + 1].map((n) => ({ usage: { ...USAGE, input: Math.ceil(n), cache_read: Math.ceil(n), input_includes_cache: false }, cost: { estimated_usd: n, billed_usd: null } }));
    const expected = JSON.stringify(totalsOf(huge));
    expect(expected).not.toMatch(/"(usd|input)":null/);
    for (let seed = 1; seed < 20; seed++) expect(JSON.stringify(totalsOf(shuffled(huge, seed)))).toBe(expected);
  });
});

describe("a sum is what the amounts add up to", () => {
  const usd = (...costs: number[]) => totalsOf(costs.map(estimated)).cost.usd;

  it("rounded to a billionth, half up", () => {
    expect(usd(0.1, 0.2)).toBe(0.3);
    expect(usd(...Array.from({ length: 10 }, () => 0.1))).toBe(1);
    expect(usd(0.0000000005)).toBe(0.000000001);
    expect(usd(0.0000000004)).toBe(0);
    expect(usd(...Array.from({ length: 5 }, () => 0.0000000001))).toBe(0.000000001);
    expect(usd(1.9999999996)).toBe(2);
    expect(usd(1234.56, 0.44)).toBe(1235);
  });

  it("billed and estimated are added before the rounding, as before", () => {
    expect(totalsOf([billed(0.0000000004), estimated(0.0000000004)]).cost).toEqual({ billed_usd: 0, estimated_usd: 0, usd: 0.000000001, unknown_requests: 0 });
  });

  it("is what plain addition gave, for costs in whole billionths", () => {
    const random = seeded(11);
    for (let round = 0; round < 300; round++) {
      const nano = Array.from({ length: 100 }, () => Math.floor(random() * 5e7));
      expect(usd(...nano.map((n) => n / 1e9))).toBe(nano.reduce((a, b) => a + b, 0) / 1e9);
    }
  });
});
