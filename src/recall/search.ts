import type { Turn } from "./turns.js";

// Word search over turns (ahood#2133): BM25 with weights per field, no index and no model. It says nothing rather than
// something weak: a turn counts only when it carries enough of what makes the question rare. On the made-up fixture that
// rule is all it gains over counting words (tests/recall/core.test.ts); docs/recall-test.md is the test on real sessions.

export type Hit = { turn: Turn; score: number };

const COMMON = new Set(
  ("a about after all also am an and any are as at be been before but by can could did do does doing done for from get had has have he her here him his how i if in into is it its just last let " +
    "like make many me more most much my no not now of on one only or our out over please same she should so some than that the their them then there these they this those to try up us use was way we were what " +
    "when where which who why will with would you your " +
    "а без бы был была были было быть в вам вас ведь во вот все всё вы где да для до его ее её если есть ещё еще же за и из или им их к как какая какие какой когда кто ли мне мы на над не нет ни но ну о об он " +
    "она они оно от по под при про с со так там то тоже только тот ты у уже что чтобы чём эта эти это этот я").split(" "),
);

/** Words of a text: snake_case and camelCase are taken apart, common words are left out. */
export function wordsOf(text: string): string[] {
  const spaced = text.normalize("NFKC").replace(/\[(?:removed|code)\]/g, " ").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2");
  return (spaced.toLowerCase().replaceAll("ё", "е").match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => (w.length > 1 || /\d/.test(w)) && !COMMON.has(w));
}

const STEM = 5;

/** 1 for the same word, 0.6 for two forms of one word (a plural, or all but the endings is shared), else 0. */
export function likeness(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length > 2 && b.length > 2 && (a === `${b}s` || b === `${a}s`)) return 0.6;
  const short = Math.min(a.length, b.length);
  if (short < STEM || Math.abs(a.length - b.length) > 5) return 0;
  let shared = 0;
  while (shared < short && a[shared] === b[shared]) shared++;
  return shared >= STEM && shared >= short - 2 ? 0.6 : 0;
}

const WEIGHT = { ask: 3, work: 2, answer: 1 };
const K1 = 1.2;
const B = 0.75;
const HALF_LIFE_DAYS = 90;

type Doc = { turn: Turn; counts: Map<string, number>; length: number };

function docOf(turn: Turn): Doc {
  const counts = new Map<string, number>();
  let length = 0;
  const add = (text: string | null, weight: number): void => {
    if (!text) return;
    for (const w of wordsOf(text)) {
      counts.set(w, (counts.get(w) ?? 0) + weight);
      length += weight;
    }
  };
  add(turn.ask, WEIGHT.ask);
  for (const c of turn.commands) add(c.text, WEIGHT.work);
  for (const f of turn.edits) add(f.p, WEIGHT.work);
  add(turn.answer, WEIGHT.answer);
  return { turn, counts, length };
}

/**
 * The best turn of each session for `query`, best first, at most `limit`. Empty when nothing matches well enough: the
 * words found must carry half of the query's rarity and be at least two, or one rare word when the query has one word.
 */
export function search(turns: readonly Turn[], query: string, now: Date, limit = 3): Hit[] {
  const terms = [...new Set(wordsOf(query))];
  if (terms.length === 0 || turns.length === 0) return [];
  const docs = turns.map(docOf);
  const average = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;

  // Each different word of the history is compared with the query once.
  const like = new Map<string, number[]>();
  for (const d of docs) {
    for (const w of d.counts.keys()) if (!like.has(w)) like.set(w, terms.map((t) => likeness(t, w)));
  }
  const found = docs.map((d) => {
    const best = terms.map(() => 0);
    const amount = terms.map(() => 0);
    for (const [w, count] of d.counts) {
      like.get(w)!.forEach((l, i) => {
        if (l === 0) return;
        best[i] = Math.max(best[i], l);
        amount[i] += l * count;
      });
    }
    return { best, amount };
  });
  const holding = terms.map((_, i) => found.filter((f) => f.best[i] > 0).length);
  // A word that is nowhere counts like one that is somewhere once: that it is missing already counts against the match.
  const rarity = holding.map((n) => Math.log(1 + (docs.length - n + 0.5) / (Math.max(n, 1) + 0.5)));
  const whole = rarity.reduce((a, b) => a + b, 0);
  const rare = (i: number): boolean => holding[i] <= Math.max(2, docs.length * 0.1);

  const bySession = new Map<string, Hit>();
  docs.forEach((d, at) => {
    const { best, amount } = found[at];
    const matched = terms.map((_, i) => i).filter((i) => best[i] > 0);
    const carried = matched.reduce((n, i) => n + rarity[i] * best[i], 0);
    if (carried < whole / 2 || matched.length < Math.min(2, terms.length) || (terms.length === 1 && !rare(0))) return;
    let score = matched.reduce((n, i) => n + (rarity[i] * amount[i] * (K1 + 1)) / (amount[i] + K1 * (1 - B + (B * d.length) / average)), 0);
    if (d.turn.commands.some((c) => c.exit !== null)) score *= 1.1;
    const days = Math.max(0, now.getTime() - Date.parse(d.turn.at)) / 86_400_000;
    score *= 1 - 0.2 * Math.min(1, days / HALF_LIFE_DAYS);
    if (d.turn.usedRecall) score *= 0.5;
    const had = bySession.get(d.turn.session);
    if (!had || score > had.score) bySession.set(d.turn.session, { turn: d.turn, score });
  });
  return [...bySession.values()].sort((a, b) => b.score - a.score || b.turn.at.localeCompare(a.turn.at)).slice(0, limit);
}
