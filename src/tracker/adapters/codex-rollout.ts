import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { codexHome } from "../../setup/paths.js";

// The exit code of ONE shell command, from the session file ("rollout") Codex keeps on this machine (ahood-cli#320).
// Codex's PostToolUse hook carries only output text, but Codex writes an `item_completed` record for the command whose
// `item.id` is the hook's `tool_use_id`. The evidence is in ahood's docs/research/codex-exit-codes-2151.md.
//
// What leaves this module is a number from 0 to 255, or null for "not reported". The rest of the record (it holds the
// command and its output) is parsed in memory and dropped. Every doubt is null: no record, another shape, a status that
// contradicts the code, two records of one id that do not agree, or a record of another turn (an id used again).
//
// It is read in the hook and not in the worker: Codex 0.178.0 waits for the record to be flushed before it runs the
// hook, a local-only project has no worker, and Codex does not wait for this hook (it is asynchronous). A command that
// went on running may get its record from another task, hence the short wait.

/** How much of the end of the file is read. A command's record is the newest thing in it, or nearly. */
export const TAIL_BYTES = 1024 * 1024;
/** How long to wait for a record that is not there yet, and how often to look. */
export const EXIT_WAIT_MS = 200;
const STEP_MS = 40;

const ROLLOUT_NAME = /^rollout-[A-Za-z0-9_.-]+\.jsonl$/;
const CALL_ID = /^[A-Za-z0-9_.:@-]{1,128}$/;

/** AHOOD_CODEX_EXIT_CODES=off (or 0, false, no) leaves the rollout alone; every shell result is then "not reported". */
export const codexExitCodesOn = (env: Record<string, string | undefined> = process.env): boolean => !/^(0|off|false|no)$/i.test(env.AHOOD_CODEX_EXIT_CODES ?? "");

/** The end of the rollout, or null when it cannot be read or is not a plain file inside the Codex folder, links resolved. */
function readTail(path: string): { bytes: Buffer; cut: boolean } | null {
  let fd: number | undefined;
  try {
    const real = realpathSync(path);
    if (!real.startsWith(realpathSync(codexHome()) + sep) || !ROLLOUT_NAME.test(basename(real))) return null;
    // Not through a link put there meanwhile, and without blocking on a pipe. Windows has neither flag.
    fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const bytes = Buffer.alloc(stat.size - start);
    let got = 0;
    while (got < bytes.length) {
      const n = readSync(fd, bytes, got, bytes.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
    return { bytes: bytes.subarray(0, got), cut: start > 0 };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

type Json = Record<string, unknown> | null | undefined;

/** What one line says about the command: undefined when it is not its record, null when it is and cannot be used. */
function exitOfLine(line: string, callId: string, turnId: string): number | null | undefined {
  if (!line.includes('"item_completed"') || !line.includes('"CommandExecution"')) return undefined;
  let record: Json;
  try {
    record = JSON.parse(line) as Json;
  } catch {
    return undefined; // half-written, or cut by the window
  }
  const payload = record?.payload as Json;
  const item = payload?.item as Json;
  if (record?.type !== "event_msg" || payload?.type !== "item_completed" || item?.type !== "CommandExecution" || item.id !== callId || payload.turn_id !== turnId) return undefined;
  const code = item.exit_code;
  if (typeof code !== "number" || !Number.isInteger(code) || code < 0 || code > 255) return null;
  return item.status === (code === 0 ? "completed" : "failed") ? code : null;
}

/** Like exitOfLine, for all lines of the tail together. */
function exitInTail(tail: { bytes: Buffer; cut: boolean }, callId: string, turnId: string): number | null | undefined {
  const { bytes, cut } = tail;
  const needle = `"${callId}"`;
  let found: number | null | undefined;
  for (let at = bytes.indexOf(needle); at !== -1; ) {
    const from = bytes.lastIndexOf(10, at) + 1;
    const newline = bytes.indexOf(10, at);
    const to = newline === -1 ? bytes.length : newline;
    const exit = from === 0 && cut ? undefined : exitOfLine(bytes.toString("utf-8", from, to), callId, turnId);
    if (exit === null || (exit !== undefined && found !== undefined && exit !== found)) return null;
    found = exit ?? found;
    at = bytes.indexOf(needle, to);
  }
  return found;
}

/** The exit code of the command `callId` of turn `turnId` from the rollout at `path`, or null for "not reported". Never throws. */
export async function readCodexExit(path: unknown, callId: unknown, turnId: unknown, waitMs: number = EXIT_WAIT_MS): Promise<number | null> {
  if (typeof path !== "string" || !isAbsolute(path) || !ROLLOUT_NAME.test(basename(path))) return null;
  if (typeof callId !== "string" || !CALL_ID.test(callId) || typeof turnId !== "string") return null;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const tail = readTail(path);
    const exit = tail && exitInTail(tail, callId, turnId);
    if (exit !== undefined && tail !== null) return exit;
    if (Date.now() + STEP_MS > deadline) return null;
    await sleep(STEP_MS);
  }
}
