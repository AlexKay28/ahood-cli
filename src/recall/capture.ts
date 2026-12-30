import { isAbsolute, relative, resolve, sep } from "node:path";
import { exitCodeFromError, runsInBackground } from "../tracker/adapters/claude-map.js";
import { checkExitHidden } from "../tracker/classify.js";
import { isSecretFile, maskAndCut, maskSecrets, cut, REMOVED } from "./mask.js";

// One Claude Code hook input in, at most one recall entry out (ahood#2133). Pure: no disk and no clock of its own. What an
// entry can hold is listed here and nowhere else: the prompt without code blocks, the command, its exit code, names and
// hashes of files, and the final answer -- each masked. Output, error text, file contents and diffs are never read.

export type FileRef = {
  /** Relative to the project, or absolute when the file is outside it. */
  p: string;
  /** Start of the SHA-256 of the contents at that time; absent when it was not taken. */
  h?: string;
};

type Common = { v: 1; id: string; turn: string; at: string };
export type AskEntry = Common & { k: "ask"; text: string; branch?: string; commit?: string };
export type CommandEntry = Common & { k: "cmd"; text: string; exit: number | null; ms?: number; files?: FileRef[] };
export type EditEntry = Common & { k: "edit"; files: FileRef[] };
export type EndEntry = Common & { k: "end"; text: string };
/** The turn read recall itself: it is ranked lower, so that recall does not feed on its own output. */
export type RecallEntry = Common & { k: "recall" };
export type Entry = AskEntry | CommandEntry | EditEntry | EndEntry | RecallEntry;

export const MAX_ASK = 1000;
export const MAX_COMMAND = 600;
/** The answer keeps this many characters of its start and as many of its end, where the conclusion is. */
export const MAX_ANSWER_PART = 1000;
export const MAX_FILES = 20;
/** File names are looked for in this much of a command. */
const MAX_LOOKED_AT = 20_000;

/** What a file is right now: null when it is not there; `h` is left out when it was not hashed. */
export type Look = (absolutePath: string) => { h?: string } | null;

export type CaptureContext = {
  now: Date;
  /** The project root: edits outside it are not kept. */
  root: string;
  branch?: string;
  commit?: string;
  /** Without it a path is kept as it was named, not known to exist. */
  look?: Look;
};

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const idOf = (v: unknown): string | null => {
  const id = str(v)?.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 100);
  return id ? id : null;
};

const FENCE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|$(?![\s\S]))/gm;
const withoutCode = (text: string): string => text.replace(FENCE, "[code]");

/** The command without the bodies of its heredocs. */
function withoutHeredocs(command: string): string {
  const out: string[] = [];
  const waiting: { end: string; tabs: boolean }[] = [];
  for (const line of command.split("\n")) {
    if (waiting.length > 0) {
      const [first] = waiting;
      if ((first.tabs ? line.replace(/^\t+/, "") : line) === first.end) waiting.shift();
      continue;
    }
    out.push(line);
    for (const m of line.matchAll(/(?<!<)<<(-?)\s*(?:"([^"\n]+)"|'([^'\n]+)'|\\?([A-Za-z_][\w.-]*))/g)) waiting.push({ end: m[2] ?? m[3] ?? m[4], tabs: m[1] === "-" });
  }
  return out.join("\n");
}

const USES_RECALL = /\bahood(?:@\S+|\/cli(?:@\S+)?)?\s+recall\b/;
const EDIT_TOOLS = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/;

/** A path as it is kept, or null when it is not to be kept at all. */
function pathOf(path: string, cwd: string, root: string): { p: string; absolute: string; inside: boolean } | null {
  const absolute = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
  if (absolute === root || isSecretFile(absolute)) return null;
  const inside = absolute.startsWith(root + sep);
  const p = maskSecrets(inside ? relative(root, absolute) : absolute);
  return p.includes(REMOVED) || p.length > 300 ? null : { p, absolute, inside };
}

/** Words of a command that read as a file: they have a slash or an extension, and no sign of a pattern, a URL or an option. */
function filesNamedIn(command: string, cwd: string, ctx: CaptureContext): FileRef[] {
  const found = new Map<string, FileRef>();
  for (const word of new Set(command.slice(0, MAX_LOOKED_AT).split(/[\s"'`;|&<>()=,]+/))) {
    if (found.size >= MAX_FILES) break;
    if (word.length < 3 || word.length > 300 || word.startsWith("-") || /[*?{}$\\[\]@:~]/.test(word)) continue;
    if (!/^(?:[^/]*\/)+[^/]+$/.test(word) && !/^[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(word)) continue;
    const kept = pathOf(word, cwd, ctx.root);
    if (!kept || found.has(kept.p)) continue;
    const seen = ctx.look?.(kept.absolute);
    if (seen === null) continue;
    found.set(kept.p, seen?.h !== undefined ? { p: kept.p, h: seen.h } : { p: kept.p });
  }
  return [...found.values()];
}

/** The entry a hook input stands for, or null: another hook, a tool that is not kept, or anything that goes wrong. */
export function captureHook(payload: unknown, ctx: CaptureContext): Entry | null {
  try {
    return typeof payload === "object" && payload !== null ? capture(payload as Raw, ctx) : null;
  } catch {
    return null; // nothing unmasked is ever kept, so a failure keeps nothing
  }
}

function capture(payload: Raw, ctx: CaptureContext): Entry | null {
  const turn = idOf(payload.prompt_id);
  // A subagent's prompt is written by an agent, and its commands belong to no question of the user.
  if (!turn || idOf(payload.agent_id)) return null;
  const at = ctx.now.toISOString();
  const cwd = str(payload.cwd) ?? ctx.root;
  const hook = payload.hook_event_name;

  if (hook === "UserPromptSubmit") {
    const text = cut(withoutCode(maskSecrets(str(payload.prompt) ?? "")).trim(), MAX_ASK);
    if (text === "") return null;
    const branch = ctx.branch && maskAndCut(ctx.branch, 100);
    return { v: 1, k: "ask", id: `${turn}:ask`, turn, at, text, ...(branch && { branch }), ...(ctx.commit && /^[0-9a-f]{7,64}$/.test(ctx.commit) && { commit: ctx.commit.slice(0, 12) }) };
  }
  if (hook === "Stop") {
    const text = maskSecrets(str(payload.last_assistant_message) ?? "").trim();
    if (text === "") return null;
    const long = text.length > 2 * MAX_ANSWER_PART;
    return { v: 1, k: "end", id: `${turn}:end`, turn, at, text: long ? `${cut(text, MAX_ANSWER_PART)} [...] ${text.slice(-MAX_ANSWER_PART).replace(/^[\udc00-\udfff]/, "")}` : text };
  }
  if (hook !== "PostToolUse" && hook !== "PostToolUseFailure") return null;

  const id = idOf(payload.tool_use_id);
  const tool = str(payload.tool_name) ?? "";
  const input = (typeof payload.tool_input === "object" && payload.tool_input !== null ? payload.tool_input : {}) as Raw;
  if (!id) return null;
  if (tool === "Bash") {
    const command = str(input.command);
    if (command === null || command.trim() === "") return null;
    if (USES_RECALL.test(command)) return { v: 1, k: "recall", id, turn, at };
    const failed = hook === "PostToolUseFailure";
    const unknown = checkExitHidden(command) || payload.is_interrupt === true || runsInBackground(input, payload.tool_response);
    const exit = unknown ? null : failed ? exitCodeFromError(payload.error) : 0;
    const ms = typeof payload.duration_ms === "number" && payload.duration_ms >= 0 ? Math.round(payload.duration_ms) : undefined;
    const files = filesNamedIn(withoutHeredocs(command), cwd, ctx);
    return { v: 1, k: "cmd", id, turn, at, text: cut(withoutHeredocs(maskSecrets(command)).trim(), MAX_COMMAND), exit, ...(ms !== undefined && { ms }), ...(files.length > 0 && { files }) };
  }
  if (EDIT_TOOLS.test(tool) && hook === "PostToolUse") {
    const named = str(input.file_path) ?? str(input.notebook_path);
    const kept = named === null ? null : pathOf(named, cwd, ctx.root);
    if (!kept?.inside) return null;
    const h = ctx.look?.(kept.absolute)?.h;
    return { v: 1, k: "edit", id, turn, at, files: [h !== undefined ? { p: kept.p, h } : { p: kept.p }] };
  }
  return null;
}
