import type { CommandEntry, Entry, FileRef } from "./capture.js";

// Stored lines -> turns. A turn is every entry of one prompt: what was asked, what was run and changed, the last answer.

export type Turn = {
  /** `<session>/<turn>`, unique in a project. */
  id: string;
  session: string;
  /** ISO time of its first entry. */
  at: string;
  ask: string | null;
  branch: string | null;
  commit: string | null;
  commands: CommandEntry[];
  edits: FileRef[];
  answer: string | null;
  usedRecall: boolean;
};

const isText = (v: unknown): v is string => typeof v === "string";
const isFiles = (v: unknown): v is FileRef[] =>
  Array.isArray(v) && v.every((f) => typeof f === "object" && f !== null && isText((f as FileRef).p) && ((f as FileRef).h === undefined || isText((f as FileRef).h)));

/** A stored line as an entry, or null for a torn line, another version or another shape. */
export function parseEntry(line: string): Entry | null {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof e !== "object" || e === null || e.v !== 1 || !isText(e.id) || !isText(e.turn) || !isText(e.at) || Number.isNaN(Date.parse(e.at))) return null;
  switch (e.k) {
    case "ask":
    case "end":
      return isText(e.text) ? (e as unknown as Entry) : null;
    case "cmd":
      return isText(e.text) && (e.exit === null || Number.isInteger(e.exit)) && (e.files === undefined || isFiles(e.files)) ? (e as unknown as Entry) : null;
    case "edit":
      return isFiles(e.files) ? (e as unknown as Entry) : null;
    case "recall":
      return e as unknown as Entry;
    default:
      return null;
  }
}

/** The turns of one session's file, oldest first. An id that comes again is ignored; of a turn's answers the last wins. */
export function turnsOf(session: string, text: string): Turn[] {
  const turns = new Map<string, Turn>();
  const seen = new Set<string>();
  const answered = new Map<string, string>();
  for (const line of text.split("\n")) {
    const e = line === "" ? null : parseEntry(line);
    if (!e || (e.k !== "end" && seen.has(e.id))) continue;
    seen.add(e.id);
    let turn = turns.get(e.turn);
    if (!turn) turns.set(e.turn, (turn = { id: `${session}/${e.turn}`, session, at: e.at, ask: null, branch: null, commit: null, commands: [], edits: [], answer: null, usedRecall: false }));
    if (Date.parse(e.at) < Date.parse(turn.at)) turn.at = e.at;
    if (e.k === "ask") {
      turn.ask = e.text;
      turn.branch = isText(e.branch) ? e.branch : null;
      turn.commit = isText(e.commit) ? e.commit : null;
    } else if (e.k === "cmd") turn.commands.push(e);
    else if (e.k === "edit") turn.edits.push(...e.files.filter((f) => !turn.edits.some((had) => had.p === f.p && had.h === f.h)));
    else if (e.k === "recall") turn.usedRecall = true;
    else if (e.at >= (answered.get(e.turn) ?? "")) {
      answered.set(e.turn, e.at);
      turn.answer = e.text;
    }
  }
  const all = [...turns.values()];
  // Hooks may finish out of order.
  for (const t of all) t.commands.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return all.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
