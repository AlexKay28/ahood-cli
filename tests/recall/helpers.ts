import { readFileSync } from "node:fs";
import { join } from "node:path";
import { captureHook, type CaptureContext, type Entry } from "../../src/recall/capture.js";
import { turnsOf, type Turn } from "../../src/recall/turns.js";
import { wordsOf } from "../../src/recall/search.js";

// Made-up sessions as Claude Code hook inputs. No real transcript was read for any of them.

export const ROOT = "/work/repo";
export const NOW = new Date("2026-12-25T12:00:00Z");
const DIR = join(import.meta.dirname, "..", "fixtures", "recall");

export type Hook = Record<string, unknown>;
export const ctx = (over: Partial<CaptureContext> = {}): CaptureContext => ({ now: NOW, root: ROOT, ...over });
export const ask = (prompt: string, over: Hook = {}): Hook => ({ hook_event_name: "UserPromptSubmit", session_id: "s", prompt_id: "p1", cwd: ROOT, prompt, ...over });
export const bash = (command: string, over: Hook = {}): Hook => ({ hook_event_name: "PostToolUse", session_id: "s", prompt_id: "p1", cwd: ROOT, tool_name: "Bash", tool_use_id: "t1", tool_input: { command }, tool_response: { stdout: "OUTPUT-CANARY", stderr: "" }, ...over });
export const failed = (command: string, code: number, over: Hook = {}): Hook => bash(command, { hook_event_name: "PostToolUseFailure", tool_response: undefined, error: `Exit code ${code}\nOUTPUT-CANARY`, ...over });
export const edit = (file_path: string, over: Hook = {}): Hook => ({ hook_event_name: "PostToolUse", session_id: "s", prompt_id: "p1", cwd: ROOT, tool_name: "Edit", tool_use_id: "t2", tool_input: { file_path, old_string: "OLD-CANARY", new_string: "NEW-CANARY" }, ...over });
export const stop = (last_assistant_message: string, over: Hook = {}): Hook => ({ hook_event_name: "Stop", session_id: "s", prompt_id: "p1", cwd: ROOT, last_assistant_message, ...over });

export const lines = (entries: (Entry | null)[]): string => entries.filter((e) => e !== null).map((e) => `${JSON.stringify(e)}\n`).join("");

type Session = { session: string; day: string; branch: string; turns: { ask: string; commands: [string, number | null][]; edits?: string[]; answer: string }[] };

/** The fixture project through the capture code, so what is searched is what would be stored. */
export function fixtureTurns(): Turn[] {
  const sessions = JSON.parse(readFileSync(join(DIR, "project-a.json"), "utf-8")) as Session[];
  return sessions.flatMap((s) => {
    let minute = 0;
    const entries = s.turns.flatMap((t, n) => {
      const prompt_id = `p${n}`;
      const at = () => ctx({ now: new Date(`${s.day}T10:${String(minute++).padStart(2, "0")}:00Z`), branch: s.branch });
      return [
        captureHook(ask(t.ask, { prompt_id }), at()),
        ...t.commands.map(([command, exit], i) => {
          const over = { prompt_id, tool_use_id: `${s.session}-${n}-${i}` };
          return captureHook(exit === null ? bash(`${command} | tail`, over) : exit === 0 ? bash(command, over) : failed(command, exit, over), at());
        }),
        ...(t.edits ?? []).map((f, i) => captureHook(edit(`${ROOT}/${f}`, { prompt_id, tool_use_id: `${s.session}-${n}-e${i}` }), at())),
        captureHook(stop(t.answer, { prompt_id }), at()),
      ];
    });
    return turnsOf(s.session, lines(entries));
  });
}

export const questions = JSON.parse(readFileSync(join(DIR, "questions.json"), "utf-8")) as { known: [string, string][]; reworded: [string, string][]; absent: string[]; heldOut: [string, string][]; heldOutAbsent: string[] };

const textOf = (t: Turn): string => [t.ask, ...t.commands.map((c) => c.text), ...t.edits.map((f) => f.p), t.answer].join("\n");

/**
 * What the search has to beat: how many different words of the query a turn holds, newest first among equals. With
 * `share`, a turn that holds less than that share of the words, or only one of several, is no match.
 */
export function plainSearch(turns: Turn[], query: string, share = 0, limit = 3): Turn[] {
  const words = [...new Set(wordsOf(query))];
  const best = new Map<string, { turn: Turn; n: number }>();
  for (const turn of turns) {
    const have = new Set(wordsOf(textOf(turn)));
    const n = words.filter((w) => have.has(w)).length;
    if (n > 0 && n >= words.length * share && (share === 0 || n >= Math.min(2, words.length)) && n > (best.get(turn.session)?.n ?? 0)) best.set(turn.session, { turn, n });
  }
  return [...best.values()].sort((a, b) => b.n - a.n || b.turn.at.localeCompare(a.turn.at)).slice(0, limit).map((x) => x.turn);
}
