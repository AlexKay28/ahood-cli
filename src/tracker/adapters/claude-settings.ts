import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { writeFileAtomic } from "../../lockfile.js";
import { addProperty, appendToArray, holdsComment, removeArrayElement, removeProperty, replaceValue } from "../../setup/json-text-edit.js";
import { CLAUDE_HOOK_EVENTS } from "./claude-map.js";
import { HOOK_SCRIPT_NAME } from "./claude-runtime.js";

// The hook entries of the Claude capture, in `<project>/.claude/settings.local.json` (ahood#2141, D1 in #2135).
// That file is Claude's per-user, per-project, git-ignored settings: tracking is installed for one consented project
// on one machine, and nothing here touches the auto-updating plugin or any other key of the file.
//
// The editing is text-local and byte-exact (setup/json-text-edit.ts, ahood#2153): only the bytes of our own entries
// are added or taken away, so comments and the user's own formatting and hooks are never reflowed, and an install
// followed by a removal gives the file back exactly as it was. It refuses a file it cannot parse rather than
// rewriting it, writes a timestamped backup before changing an existing file, and removes exactly what it added:
// a hook handler is ours when its command names the stable script (HOOK_SCRIPT_NAME), and nothing else is.

/** Claude kills a hook past this; the hook itself gives up sooner. */
export const HOOK_TIMEOUT_S = 5;

export const settingsPath = (projectRoot: string) => join(projectRoot, ".claude", "settings.local.json");

/** The one command string, which names a script that never changes: `node "<tracker home>/hooks/ahood-claude-hook.mjs"`. */
export const hookCommand = (shimPath: string) => `node "${shimPath}"`;

export class SettingsRefusedError extends Error {}

type Handler = { type?: unknown; command?: unknown; async?: unknown; timeout?: unknown };
type Group = { matcher?: unknown; hooks?: unknown };

const isOurs = (h: unknown): boolean =>
  typeof h === "object" && h !== null && typeof (h as Handler).command === "string" && ((h as Handler).command as string).includes(HOOK_SCRIPT_NAME);

const desired = (command: string) => ({ type: "command", command, async: true, timeout: HOOK_TIMEOUT_S });
const isDesired = (h: Handler, command: string) => h.type === "command" && h.command === command && h.async === true && h.timeout === HOOK_TIMEOUT_S;

function parseOrRefuse(text: string, path: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    throw new SettingsRefusedError(`${path} is not valid JSON (${printParseErrorCode(errors[0].error)}); nothing was changed. Fix or remove the file, then try again.`);
  }
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SettingsRefusedError(`${path} is not a JSON object; nothing was changed.`);
  return value as Record<string, unknown>;
}

/** Where the hook handlers of each event are: [group index, handler index] of every handler that is ours. */
function ownHandlers(root: Record<string, unknown>, event: string): [number, number][] {
  const hooks = root.hooks;
  const groups = typeof hooks === "object" && hooks !== null ? (hooks as Record<string, unknown>)[event] : undefined;
  const found: [number, number][] = [];
  if (!Array.isArray(groups)) return found;
  groups.forEach((g: Group, gi) => {
    if (typeof g !== "object" || g === null || !Array.isArray(g.hooks)) return;
    g.hooks.forEach((h, hi) => {
      if (isOurs(h)) found.push([gi, hi]);
    });
  });
  return found;
}

/** Text with our handlers present and exact for every tracked event. Other keys and other hooks are never touched. */
export function withCaptureEntries(text: string, command: string, path = "settings.local.json"): string {
  let out = text.trim() === "" ? "{}\n" : text;
  for (const event of CLAUDE_HOOK_EVENTS) {
    const root = parseOrRefuse(out, path);
    if (root.hooks !== undefined && (typeof root.hooks !== "object" || root.hooks === null || Array.isArray(root.hooks))) {
      throw new SettingsRefusedError(`${path}: "hooks" is not an object; nothing was changed.`);
    }
    const own = ownHandlers(root, event);
    // Exactly one correct handler, no stray copies.
    if (own.length === 1) {
      const [gi, hi] = own[0];
      const h = ((root.hooks as Record<string, Group[]>)[event][gi].hooks as Handler[])[hi];
      if (isDesired(h, command)) continue;
      out = replaceValue(out, ["hooks", event, gi, "hooks", hi], desired(command));
      continue;
    }
    if (own.length > 1) out = withoutCaptureEntries(out, path, event);
    const groups = (parseOrRefuse(out, path).hooks as Record<string, unknown> | undefined)?.[event];
    if (groups !== undefined && !Array.isArray(groups)) throw new SettingsRefusedError(`${path}: hooks.${event} is not a list; nothing was changed.`);
    // A new group goes LAST, so the user's own groups keep their index.
    const group = { hooks: [desired(command)] };
    if (Array.isArray(groups)) out = appendToArray(out, ["hooks", event], group);
    else if (parseOrRefuse(out, path).hooks !== undefined) out = addProperty(out, ["hooks"], event, [group]);
    else out = addProperty(out, [], "hooks", { [event]: [group] });
  }
  return out;
}

/** Text with every handler of ours removed (or only those of `only`), and the empty groups, events and `hooks` it leaves behind. */
export function withoutCaptureEntries(text: string, path = "settings.local.json", only?: string): string {
  let out = text;
  for (const event of only ? [only] : Object.keys(((parseOrRefuse(out, path).hooks as Record<string, unknown>) ?? {}) as Record<string, unknown>)) {
    // Highest indexes first, so removing one does not shift the next.
    const own = ownHandlers(parseOrRefuse(out, path), event).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
    for (const [gi, hi] of own) {
      const groups = (parseOrRefuse(out, path).hooks as Record<string, Group[]>)[event];
      const handlers = groups[gi].hooks as unknown[];
      if (handlers.length > 1) out = removeArrayElement(out, ["hooks", event, gi, "hooks"], hi);
      else if (groups.length > 1 || holdsComment(out, ["hooks", event])) out = removeArrayElement(out, ["hooks", event], gi);
      else out = removeProperty(out, ["hooks"], event);
    }
  }
  const left = parseOrRefuse(out, path).hooks;
  if (typeof left === "object" && left !== null && !Array.isArray(left) && Object.keys(left).length === 0 && !holdsComment(out, ["hooks"])) out = removeProperty(out, [], "hooks");
  return out;
}

export type EditResult = { changed: boolean; path: string; backup: string | null; removedFile: boolean };

const stamp = (now: Date) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** Backs the existing file up (never overwriting an earlier backup) before it is changed. */
function backUp(path: string, now: Date): string {
  let backup = `${path}.ahood-backup-${stamp(now)}`;
  for (let n = 1; existsSync(backup); n++) backup = `${path}.ahood-backup-${stamp(now)}-${n}`;
  copyFileSync(path, backup);
  return backup;
}

export function installSettings(projectRoot: string, command: string, now: Date = new Date()): EditResult {
  const path = settingsPath(projectRoot);
  const before = existsSync(path) ? readFileSync(path, "utf-8") : null;
  const after = withCaptureEntries(before ?? "", command, path);
  if (before === after) return { changed: false, path, backup: null, removedFile: false };
  const backup = before !== null ? backUp(path, now) : null;
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, after, 0o600);
  return { changed: true, path, backup, removedFile: false };
}

export function removeSettings(projectRoot: string, now: Date = new Date()): EditResult {
  const path = settingsPath(projectRoot);
  if (!existsSync(path)) return { changed: false, path, backup: null, removedFile: false };
  const before = readFileSync(path, "utf-8");
  const after = withoutCaptureEntries(before, path);
  if (before === after) return { changed: false, path, backup: null, removedFile: false };
  const backup = backUp(path, now);
  // A file that held nothing but our hooks has nothing left to keep.
  if (Object.keys(parseOrRefuse(after, path)).length === 0 && !/\/[/*]/.test(after)) {
    rmSync(path);
    return { changed: true, path, backup, removedFile: true };
  }
  writeFileAtomic(path, after, 0o600);
  return { changed: true, path, backup, removedFile: false };
}

export type SettingsInspection = { present: boolean; unreadable: boolean; installed: string[]; missing: string[]; stale: string[]; command: string | null };

/** What the settings file says about the capture, without changing anything. */
export function inspectSettings(projectRoot: string, command: string): SettingsInspection {
  const path = settingsPath(projectRoot);
  if (!existsSync(path)) return { present: false, unreadable: false, installed: [], missing: [...CLAUDE_HOOK_EVENTS], stale: [], command: null };
  let root: Record<string, unknown>;
  try {
    root = parseOrRefuse(readFileSync(path, "utf-8"), path);
  } catch {
    return { present: true, unreadable: true, installed: [], missing: [...CLAUDE_HOOK_EVENTS], stale: [], command: null };
  }
  const installed: string[] = [];
  const stale: string[] = [];
  let seen: string | null = null;
  for (const event of CLAUDE_HOOK_EVENTS) {
    const own = ownHandlers(root, event);
    if (own.length === 0) continue;
    const [gi, hi] = own[0];
    const h = ((root.hooks as Record<string, Group[]>)[event][gi].hooks as Handler[])[hi];
    seen ??= typeof h.command === "string" ? h.command : null;
    (own.length === 1 && isDesired(h, command) ? installed : stale).push(event);
  }
  const missing = CLAUDE_HOOK_EVENTS.filter((e) => !installed.includes(e) && !stale.includes(e));
  return { present: true, unreadable: false, installed, missing, stale, command: seen };
}

