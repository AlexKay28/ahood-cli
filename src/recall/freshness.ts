import { isAbsolute, join } from "node:path";
import type { FileRef, Look } from "./capture.js";
import type { Turn } from "./turns.js";

// What can be said today about the files a turn relied on. A file that was only read with the Read tool is not recorded, so
// the best verdict is "no recorded file changed", never "still valid".

export type FileState = "same" | "changed" | "missing" | "unknown";

export type Freshness = {
  files: { p: string; state: FileState }[];
  /** Another branch or commit than the turn's; null when one of the two is not known. */
  branchChanged: boolean | null;
  commitChanged: boolean | null;
};

export type Today = { root: string; branch?: string; commit?: string; look: Look };

const differs = (then: string | null, now: string | undefined, same: (a: string, b: string) => boolean): boolean | null => (then && now ? !same(then, now) : null);

export function freshnessOf(turn: Turn, today: Today): Freshness {
  // The last state recorded for a path is the one the turn ended with.
  const refs = new Map<string, FileRef>();
  for (const f of [...turn.commands.flatMap((c) => c.files ?? []), ...turn.edits]) {
    if (f.h !== undefined || !refs.has(f.p)) refs.set(f.p, f);
  }
  const files = [...refs.values()].map(({ p, h }) => {
    const now = today.look(isAbsolute(p) ? p : join(today.root, p));
    const state: FileState = now === null ? "missing" : h === undefined || now.h === undefined ? "unknown" : now.h === h ? "same" : "changed";
    return { p, state };
  });
  return {
    files,
    branchChanged: differs(turn.branch, today.branch, (a, b) => a === b),
    commitChanged: differs(turn.commit, today.commit, (a, b) => a.startsWith(b) || b.startsWith(a)),
  };
}

/** One word per situation, for the renderer: which of these it is decides what may be claimed. */
export function verdictOf(f: Freshness): "changed" | "unchanged" | "unknown" {
  if (f.files.some((x) => x.state === "changed" || x.state === "missing")) return "changed";
  return f.files.length > 0 && f.files.every((x) => x.state === "same") ? "unchanged" : "unknown";
}
