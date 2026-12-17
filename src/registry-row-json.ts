// ahood#2172: the registry is a search provider plus your personal library, not
// a public social surface. Its rows may still carry popularity and visibility
// columns from an older server; the CLI never prints them, in text or --json.
const DROPPED_FIELDS = [
  "stars_count",
  "upvotes_count",
  "downvotes_count",
  "net_score",
  "visibility",
  "is_starred",
  "my_vote",
  "stats",
] as const;

export function withoutDroppedFields<T extends object>(row: T): T {
  const copy = { ...row } as Record<string, unknown>;
  for (const field of DROPPED_FIELDS) delete copy[field];
  return copy as T;
}
