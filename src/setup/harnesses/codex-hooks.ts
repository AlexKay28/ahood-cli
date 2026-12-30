import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parse, printParseErrorCode, type ParseError, parseTree } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { CODEX_HOOK_EVENTS, CODEX_HOOK_STATE_NAMES, type CodexHookEvent } from "../../tracker/adapters/codex-map.js";
import { SetupRefusedError } from "../errors.js";
import { addProperty, appendToArray, holdsComment, removeArrayElement, removeProperty, replaceValue } from "../json-text-edit.js";
import type { FileChange } from "../file-changes.js";
import { readIfExists } from "../file-changes.js";
import { codexHome, displayPath } from "../paths.js";

// The Codex capture hooks (ahood#2146): five entries in the USER-level $CODEX_HOME/hooks.json, planned here and
// written by the shared writer in setup/file-changes.ts (timestamped backup, no rewrite of an unchanged file,
// atomic write). Nothing in this module writes.
//
// WHY THE USER-LEVEL FILE (owner decision D1 on ahood#2135, checked against 0.177.3). A project's
// `.codex/hooks.json` would be the narrower file, but it lives inside the repository's working tree (visible in
// `git status`, with this machine's absolute shim path in it), needs its own hook review in every project on top of the
// folder trust Codex already asks for, and is silently inert until the folder is trusted. The user-level file is one
// install and one review (five hooks) for every project, and the hook itself is what is narrow: it reads the
// tracker's consent first and does nothing at all for a project that did not opt in.
//
// WHY ONE FIXED COMMAND. Codex stores trust per hook as a hash of its definition, in the user's config.toml
// (`[hooks.state."<hooks.json>:<event>:<group>:<handler>"] trusted_hash`). A changed definition is dropped, silently,
// per event, until it is reviewed again (R0 spike C6: a script change behind an unchanged command needs no review;
// a changed command string does). So the definition below is a constant, `node "<shim>"`, and an upgrade only moves
// what the shim points at (tracker/adapters/codex-runtime.ts). Changing ANYTHING in `desiredHandler` re-asks every
// user once; do not.

export const CODEX_HOOK_SCRIPT_NAME = "ahood-codex-hook.mjs";

/**
 * Whether Codex waits for each hook (`async: true` = it does not). Measured on codex-cli 0.177.3 (ahood#2146): Codex
 * accepts the flag, hands the hook its input on stdin and carries on, but a hook still running when the Codex process
 * exits is killed. In `codex exec`, which exits right after the last request and Stop, that lost the final
 * PostModelRequest (its token usage) and the Stop in 3 of 3 runs. So only the events that are NOT the tail of a turn
 * are async; the others are synchronous, which costs one hook process (about 70-100 ms of node) each:
 *   SessionStart       sync   once per session, and it must be recorded before the events that follow it
 *   PostModelRequest   sync   carries the token usage; the last one of a turn is the one a quick exit would kill
 *   Stop               sync   the end of the turn
 *   PostToolUse        async  the frequent ones (several per request): the agent never waits for them
 *   PermissionRequest  async  must not delay the approval prompt the person is about to answer
 * Changing a flag changes the hook's definition and asks every user to review the hooks again: do not.
 */
export const CODEX_HOOK_ASYNC: Record<CodexHookEvent, boolean> = {
  SessionStart: false,
  PostModelRequest: false,
  PostToolUse: true,
  PermissionRequest: true,
  Stop: false,
};
/** Seconds Codex lets a hook run. The hook gives up sooner (1.2 s). */
export const CODEX_HOOK_TIMEOUT_S = 5;

export const hooksFilePath = () => join(codexHome(), "hooks.json");
export const codexConfigPath = () => join(codexHome(), "config.toml");

/** The one command string: it names a script that never changes (the shim), so it never changes. */
export const codexHookCommand = (shimPath: string) => `node "${shimPath}"`;

type Handler = { type?: unknown; command?: unknown; async?: unknown; timeout?: unknown };
type Group = { matcher?: unknown; hooks?: unknown };

const isOurs = (h: unknown): boolean =>
  typeof h === "object" && h !== null && typeof (h as Handler).command === "string" && ((h as Handler).command as string).includes(CODEX_HOOK_SCRIPT_NAME);

const desiredHandler = (command: string, event: CodexHookEvent) => ({ type: "command", command, async: CODEX_HOOK_ASYNC[event], timeout: CODEX_HOOK_TIMEOUT_S });
const isDesired = (h: Handler, command: string, event: CodexHookEvent) =>
  h.type === "command" && h.command === command && (h.async === true) === CODEX_HOOK_ASYNC[event] && h.timeout === CODEX_HOOK_TIMEOUT_S;

function parseOrRefuse(text: string, path: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    throw new SetupRefusedError(`${displayPath(path)} is not valid JSON (${printParseErrorCode(errors[0].error)}); nothing was changed. Fix or remove the file, then try again.`);
  }
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SetupRefusedError(`${displayPath(path)} is not a JSON object; nothing was changed.`);
  const hooks = (value as Record<string, unknown>).hooks;
  if (hooks !== undefined && (typeof hooks !== "object" || hooks === null || Array.isArray(hooks))) {
    throw new SetupRefusedError(`${displayPath(path)}: "hooks" is not an object; nothing was changed.`);
  }
  return value as Record<string, unknown>;
}

/** [group index, handler index] of every handler of ours under `event`. */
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

function groupsOf(root: Record<string, unknown>, event: string, path: string): Group[] | undefined {
  const groups = (root.hooks as Record<string, unknown> | undefined)?.[event];
  if (groups !== undefined && !Array.isArray(groups)) throw new SetupRefusedError(`${displayPath(path)}: hooks.${event} is not a list; nothing was changed.`);
  return groups as Group[] | undefined;
}

/** `text` with exactly one correct handler of ours under each captured event. Other keys and other hooks are never touched. */
export function withCaptureHooks(text: string, command: string, path: string): string {
  // An empty file, or one with a comment and nothing else, gets the object that the hooks go into.
  let out = parseTree(text) === undefined ? `${text.trim() === "" ? "" : `${text.trimEnd()}\n`}{}\n` : text;
  for (const event of CODEX_HOOK_EVENTS) {
    const root = parseOrRefuse(out, path);
    groupsOf(root, event, path);
    const own = ownHandlers(root, event);
    if (own.length === 1) {
      const [gi, hi] = own[0];
      const h = ((root.hooks as Record<string, Group[]>)[event][gi].hooks as Handler[])[hi];
      if (isDesired(h, command, event)) continue;
      out = replaceValue(out, ["hooks", event, gi, "hooks", hi], desiredHandler(command, event));
      continue;
    }
    if (own.length > 1) out = withoutCaptureHooks(out, path, event);
    const groups = groupsOf(parseOrRefuse(out, path), event, path);
    // A new group goes LAST: Codex's trust key holds the group's index, so the user's own hooks keep theirs.
    const group = { hooks: [desiredHandler(command, event)] };
    if (groups) out = appendToArray(out, ["hooks", event], group);
    else if (parseOrRefuse(out, path).hooks !== undefined) out = addProperty(out, ["hooks"], event, [group]);
    else out = addProperty(out, [], "hooks", { [event]: [group] });
  }
  return out;
}

/** `text` without any handler of ours (or only under `only`), and the empty groups, events and `hooks` that leaves. */
export function withoutCaptureHooks(text: string, path: string, only?: string): string {
  let out = text;
  const events = only ? [only] : Object.keys((parseOrRefuse(out, path).hooks as Record<string, unknown>) ?? {});
  for (const event of events) {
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
  if (typeof left === "object" && left !== null && Object.keys(left).length === 0 && !holdsComment(out, ["hooks"])) out = removeProperty(out, [], "hooks");
  return out;
}

export type HooksPlan = {
  path: string;
  /** null: nothing to change (already in place / nothing of ours there). */
  change: FileChange | null;
};

export function planHooksInstall(command: string): HooksPlan {
  const path = hooksFilePath();
  const before = readIfExists(path);
  const after = withCaptureHooks(before ?? "", command, path);
  if (before === after) return { path, change: null };
  // Re-read what was planned: a plan that does not parse back to our five hooks is never applied.
  const root = parseOrRefuse(after, path);
  for (const event of CODEX_HOOK_EVENTS) {
    if (ownHandlers(root, event).length !== 1) throw new SetupRefusedError(`Adding the ahood hooks to ${displayPath(path)} would not yield a working file; nothing was changed.`);
  }
  return { path, change: { path, before, after, what: "ahood activity-capture hooks (SessionStart, PostModelRequest, PostToolUse, PermissionRequest, Stop)" } };
}

export function planHooksRemove(): HooksPlan {
  const path = hooksFilePath();
  const before = readIfExists(path);
  if (before === null) return { path, change: null };
  const after = withoutCaptureHooks(before, path);
  if (after === before) return { path, change: null };
  // A file that held nothing but our hooks goes with them (the writer backs it up first).
  const empty = Object.keys(parseOrRefuse(after, path)).length === 0 && !/\/[/*]/.test(after);
  return { path, change: { path, before, after: empty ? null : after, what: "ahood activity-capture hooks removed" } };
}

// ---- what is in place, and whether Codex trusts it ------------------------------------------------------------------

export type HookSlot = { event: CodexHookEvent; location: [number, number] | null; exact: boolean };

export type HooksInspection = {
  path: string;
  present: boolean;
  /** The file exists but cannot be read as hooks.json. */
  error: string | null;
  slots: HookSlot[];
};

export function inspectHooks(command: string): HooksInspection {
  const path = hooksFilePath();
  const text = readIfExists(path);
  const none = CODEX_HOOK_EVENTS.map((event) => ({ event, location: null, exact: false }));
  if (text === null) return { path, present: false, error: null, slots: none };
  let root: Record<string, unknown>;
  try {
    root = parseOrRefuse(text, path);
  } catch (error) {
    return { path, present: true, error: error instanceof Error ? error.message : String(error), slots: none };
  }
  const slots: HookSlot[] = CODEX_HOOK_EVENTS.map((event) => {
    const own = ownHandlers(root, event);
    if (own.length === 0) return { event, location: null, exact: false };
    const [gi, hi] = own[0];
    const h = ((root.hooks as Record<string, Group[]>)[event][gi].hooks as Handler[])[hi];
    return { event, location: [gi, hi] as [number, number], exact: own.length === 1 && isDesired(h, command, event) };
  });
  return { path, present: true, error: null, slots };
}

export type TrustReading =
  /** config.toml could not be read: trust is not known. */
  | { known: false; why: string }
  | { known: true; trusted: CodexHookEvent[]; untrusted: CodexHookEvent[] };

/**
 * Which of our hooks Codex has been told to trust, from `[hooks.state."<hooks.json>:<event>:<group>:<handler>"]` in
 * the user's config.toml (0.177.3). It reads whether a trusted_hash EXISTS for the hook's current position, not
 * whether it matches the definition: Codex's hash is not ours to compute. A stale hash therefore reads as trusted
 * here and is caught by "no event arrived" (inspectCapture's not_firing).
 */
export function readHookTrust(hooks: HooksInspection): TrustReading {
  const configPath = codexConfigPath();
  const text = readIfExists(configPath);
  if (text === null) return { known: true, trusted: [], untrusted: hooks.slots.filter((s) => s.location).map((s) => s.event) };
  let state: Record<string, unknown> = {};
  try {
    const parsed = parseToml(text) as { hooks?: { state?: unknown } };
    if (typeof parsed.hooks?.state === "object" && parsed.hooks.state !== null) state = parsed.hooks.state as Record<string, unknown>;
  } catch (error) {
    return { known: false, why: `${displayPath(configPath)} is not valid TOML (${error instanceof Error ? error.message.split("\n")[0] : String(error)})` };
  }
  const paths = [hooks.path];
  try {
    if (existsSync(hooks.path)) paths.push(realpathSync(hooks.path));
  } catch {
    // the plain path stands
  }
  const trusted: CodexHookEvent[] = [];
  const untrusted: CodexHookEvent[] = [];
  for (const slot of hooks.slots) {
    if (!slot.location) continue;
    const keys = paths.map((p) => `${p}:${CODEX_HOOK_STATE_NAMES[slot.event]}:${slot.location![0]}:${slot.location![1]}`);
    const entry = keys.map((k) => state[k]).find((e) => typeof e === "object" && e !== null) as { trusted_hash?: unknown; enabled?: unknown } | undefined;
    const ok = entry !== undefined && typeof entry.trusted_hash === "string" && entry.trusted_hash !== "" && entry.enabled !== false;
    (ok ? trusted : untrusted).push(slot.event);
  }
  return { known: true, trusted, untrusted };
}

/** The words that tell a person how to trust the hooks; the same in `enable`, `status` and `doctor`. */
export const TRUST_HINT = "start Codex in a trusted folder and review the hooks it offers (\"Hooks need review\": Review, then Trust all), or open `/hooks` inside Codex";
