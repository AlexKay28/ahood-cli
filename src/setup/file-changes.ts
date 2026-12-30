// Planning and applying file edits for `ahood setup` (ahood#980). Every
// harness module only PLANS: it reads the current file and returns the bytes
// it wants there. This module is the single writer, so the rules hold for
// every harness at once:
//   - unchanged content is never rewritten and never backed up (idempotent);
//   - a file that is no longer what the plan was made from stops the whole set
//     before the first write (ahood ADR 0015, section 8);
//   - an existing file is copied to <file>.ahood-backup-<timestamp> before it
//     is edited or deleted -- unless it is byte-identical to what setup itself
//     would write, i.e. regenerable;
//   - --dry-run computes and prints the same plan and writes nothing;
//   - an edited file keeps its permission bits (or gets `mode`), and a file
//     holding a token never has that token copied into a backup (ahood#990).
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../lockfile.js";
import { FilesChangedError, SetupRefusedError } from "./errors.js";
import { displayPath } from "./paths.js";

export type FileChange = {
  path: string;
  /** Current content, or null when the file does not exist. */
  before: string | null;
  /** Desired content, or null to delete the file. */
  after: string | null;
  /** What this file is for, shown in the summary. */
  what: string;
  /** Content setup itself would have written here; a file equal to it needs no backup. */
  regenerable?: string;
  /** Permission bits to give the written file (0o600 for a token file setup creates or the user let it tighten). */
  mode?: number;
  /** Token values in `before`/`after`: redacted from any backup, which is itself written 0600. */
  secrets?: string[];
};

/** "restrict": the content stays, only the permission bits change to `mode`. */
export type ChangeAction = "create" | "update" | "delete" | "restrict" | "unchanged";

export type AppliedChange = { path: string; what: string; action: ChangeAction; backup?: string };

export function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf-8") : null;
}

export function actionOf(change: FileChange): ChangeAction {
  if (change.before === change.after) return change.before !== null && change.mode !== undefined && fileMode(change.path) !== change.mode ? "restrict" : "unchanged";
  if (change.before === null) return "create";
  if (change.after === null) return "delete";
  return "update";
}

function needsBackup(change: FileChange): boolean {
  if (change.before === null) return false;
  return change.regenerable === undefined || change.before !== change.regenerable;
}

export function backupStamp(now: Date = new Date()): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

/**
 * The single backup writer for every harness: copies `path` to
 * <path>.ahood-backup-<stamp>, or -<stamp>-1, -2, ... when that name is taken,
 * so a backup is never overwritten -- an install and a remove within the same
 * millisecond would otherwise replace the user's original with our own edit.
 * COPYFILE_EXCL makes the "not taken" check and the copy one atomic step.
 */
export function writeBackup(path: string, stamp: string, secrets: string[] = []): string {
  const redact = secrets.filter(Boolean);
  for (let n = 0; ; n++) {
    const candidate = `${path}.ahood-backup-${stamp}${n === 0 ? "" : `-${n}`}`;
    try {
      if (redact.length === 0) {
        copyFileSync(path, candidate, fsConstants.COPYFILE_EXCL);
      } else {
        let content = readFileSync(path, "utf-8");
        for (const secret of redact) content = content.split(secret).join(REDACTED_TOKEN);
        writeFileSync(candidate, content, { flag: "wx", mode: 0o600 });
        chmodSync(candidate, 0o600);
      }
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** What a backup holds in place of a token setup stored. */
export const REDACTED_TOKEN = "<ahood token removed from this backup>";

/** The permission bits of `path`, or null when it does not exist. */
export function fileMode(path: string): number | null {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return null;
  }
}

// Delegates to the shared atomic writer so a symlinked harness config (stow,
// chezmoi dotfiles) is written THROUGH instead of being replaced by a regular
// file, and the temp file is unpredictable, sits next to the resolved target
// and is removed on failure (ahood-cli#254, same fix as #144 for .mcp.json).
// An explicit `mode` is enforced even on an existing file (a token file must
// end up 0600); without one the file keeps its current bits, since the rename
// swaps in a new inode that would otherwise take the umask default.
function writeAtomic(path: string, content: string, mode: number | undefined): void {
  writeFileAtomic(path, content, mode, { enforceMode: true });
}

/**
 * Refuses the set when a file it would write or delete was edited, created or removed since `before` was read, for
 * example while the question was open. An editor saving in the instant between this and the write is not seen.
 */
function assertUnchangedSincePlanned(changes: FileChange[]): void {
  const stale = changes.filter((c) => actionOf(c) !== "unchanged" && readIfExists(c.path) !== c.before);
  if (stale.length === 0) return;
  throw new FilesChangedError(`${stale.map((c) => displayPath(c.path)).join(", ")} changed after ahood read it, so nothing was written. Run the command again to work from the current version.`);
}

/**
 * A deletion through a link (a dotfiles folder) would take the link away and leave the content, a stored token included,
 * in the file it leads to. That file is the user's to delete: it is emptied, and the link stays.
 */
function throughLink(change: FileChange): FileChange {
  if (change.after !== null || change.before === null || !lstatSync(change.path, { throwIfNoEntry: false })?.isSymbolicLink()) return change;
  return { ...change, after: change.path.endsWith(".json") ? "{}\n" : "", what: `${change.what} (a link; the file it leads to is emptied, not deleted)` };
}

export function applyChanges(planned: FileChange[], opts: { dryRun: boolean; stamp: string }): AppliedChange[] {
  const changes = planned.map(throughLink);
  if (!opts.dryRun) assertUnchangedSincePlanned(changes);
  const results: AppliedChange[] = [];
  for (const change of changes) {
    const action = actionOf(change);
    const result: AppliedChange = { path: change.path, what: change.what, action };
    const backupWanted = action !== "unchanged" && action !== "restrict" && needsBackup(change);
    if (backupWanted) result.backup = `${change.path}.ahood-backup-${opts.stamp}`;
    results.push(result);
    if (opts.dryRun || action === "unchanged") continue;
    if (backupWanted) result.backup = writeBackup(change.path, opts.stamp, change.secrets);
    if (action === "restrict") chmodSync(change.path, change.mode!);
    else if (change.after === null) {
      unlinkSync(change.path);
      removeEmptyDir(dirname(change.path));
    } else {
      writeAtomic(change.path, change.after, change.mode);
    }
  }
  return results;
}

// A dir setup created for one file (~/.codex/skills/ahood/) goes with it --
// only when empty, so a backup left beside the file keeps it.
function removeEmptyDir(dir: string): void {
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // best effort
  }
}

export function formatChanges(results: AppliedChange[], dryRun: boolean): string[] {
  const verb: Record<ChangeAction, string> = dryRun
    ? { create: "would create", update: "would update", delete: "would delete", restrict: "would restrict", unchanged: "unchanged" }
    : { create: "created", update: "updated", delete: "deleted", restrict: "restricted", unchanged: "unchanged" };
  return results.map((r) => {
    const backup = r.backup ? ` (backup: ${displayPath(r.backup)})` : "";
    const what = r.action === "restrict" ? "user-only, so that the token in it stays private" : r.what;
    return `  ${verb[r.action].padEnd(12)} ${displayPath(r.path)} -- ${what}${backup}`;
  });
}
