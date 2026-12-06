import { existsSync, rmdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { confirm } from "../confirm.js";
import { assertJsonHasConsent, jsonError, printJson } from "../json-output.js";
import { readLockfile, removeLockfileEntry, withLock, writeJsonFileAtomic, type LockEntry } from "../lockfile.js";
import {
  LOCKFILE_PATH, parseOwnerSkill, skillDir, agentPath, docPath, pinnedFilePath, MCP_CONFIG_PATH,
  SKILLS_ROOT, AGENTS_ROOT, DOCS_ROOT, LOOPS_ROOT,
} from "../spec.js";
import { readMcpConfig, matchesMcpConfigHash } from "./add.js";
import { parseArgs, YES_FLAGS } from "../flags.js";
import { forgetInstallOrWarn } from "../installed.js";
import {
  assertKind,
  ensureRemoteKind,
  KindMismatchError,
  describeKind,
  isPinnedFileKind,
  localInstalledKind,
  strictKind,
  type KindScope,
} from "../kinds.js";
import { usageLine } from "../help.js";

// `ahood agent remove` / `ahood mcp remove` (ahood-cli#172): decide whether
// this install really is the scope's kind BEFORE the prompt and every delete
// below. Local evidence first -- remove has always worked offline, and the
// footprint answers it for every install made by a current CLI. Only a pin
// whose footprint is ambiguous (a pre-fingerprint mcp pin, or a skill whose
// directory was deleted by hand) asks the registry, and if that can't answer
// either, nothing is removed.
async function assertInstalledKind(scope: KindScope, owner: string, skill: string, lockEntry: LockEntry | undefined): Promise<void> {
  const key = `${owner}/${skill}`;
  const local = localInstalledKind(owner, skill, lockEntry);
  if (local !== undefined) {
    assertKind(scope, key, local, "remove", "remove");
    return;
  }
  try {
    await ensureRemoteKind(scope, owner, skill, "remove", "remove");
  } catch (error) {
    if (error instanceof KindMismatchError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not confirm that ${key} is installed as ${describeKind(strictKind(scope)!)}: its local files don't say, and the registry lookup failed (${reason}). ` +
        `Nothing was removed. Use \`ahood skill remove ${key}\` (legacy, any kind) to remove it anyway.`,
    );
  }
}


// Only a kind's own root (.claude/skills, agents, docs, loops) -- never
// .claude itself -- and rmdirSync refuses a non-empty directory anyway.
const KIND_ROOTS = new Set([SKILLS_ROOT, AGENTS_ROOT, DOCS_ROOT, LOOPS_ROOT]);
function removeIfEmptyKindRoot(path: string): void {
  if (!KIND_ROOTS.has(path)) return;
  try {
    rmdirSync(path);
  } catch {
    // not empty, already gone, or not ours to remove -- leave it
  }
}

export async function remove(args: string[], scope?: KindScope): Promise<void> {
  const USAGE = usageLine(scope?.noun ?? "skill", "remove");
  // Any order (ahood-cli#260): `remove --yes a/b` used to exit 2 -- it read
  // args[0] as the spec -- while `unpublish --yes a/b` went through.
  const parsed = parseArgs(args, { usage: USAGE, booleans: [...YES_FLAGS, "--json"], min: 1, max: 1 });
  const yes = parsed.has(...YES_FLAGS);
  const jsonOutput = parsed.has("--json");
  assertJsonHasConsent(jsonOutput, yes, USAGE);
  const { owner, skill } = parseOwnerSkill(parsed.positionals[0], USAGE);
  const key = `${owner}/${skill}`;

  // Flat owner@skill directory (see skillDir's comment in spec.ts) -- no
  // owner-namespace folder to sweep afterward, unlike the old nested layout.
  const dir = skillDir(owner, skill);
  const dirExisted = existsSync(dir);
  // An agent installs as a single flat file (.claude/agents/<owner>@<skill>.md),
  // never a directory under .claude/skills/ -- distinct from the dir check above.
  const agentFile = agentPath(owner, skill);
  const agentExisted = existsSync(agentFile);
  const lockEntry = readLockfile(LOCKFILE_PATH)[key];
  // A doc or project guide installs as one pinned file (ahood-cli#182, #185).
  // A doc's path is derived from its own key, so it is found even without a
  // pin; the project guide's path is shared, so only this key's pin claims it.
  const pinnedFile = isPinnedFileKind(lockEntry?.kind) ? pinnedFilePath(lockEntry.kind, owner, skill) : docPath(owner, skill);
  const pinnedFileExisted = existsSync(pinnedFile);
  const hadLockfileEntry = lockEntry !== undefined;
  // A pin whose install left nothing on disk is the defining shape of an
  // mcp-kind install: its only footprint is this pin plus a live .mcp.json
  // entry. Kept as evidence for the unreadable-.mcp.json warning at the
  // bottom because, unlike mcp_config_hash, it exists for entries installed
  // before that field did (lockfile.ts: "absent for any mcp entry installed
  // before this field existed") and it is computed HERE, above the .mcp.json
  // read -- so it survives the case where that read throws (ahood-cli#143).
  const hadNoOnDiskFootprint =
    !dirExisted && !agentExisted && !pinnedFileExisted && !isPinnedFileKind(lockEntry?.kind) && hadLockfileEntry;

  if (!dirExisted && !agentExisted && !pinnedFileExisted && !hadLockfileEntry) {
    const message = `${key} was not installed -- nothing to remove.`;
    console.error(message);
    // Reported here rather than thrown, so main()'s catch never writes the
    // --json failure document for it; this branch owes it (ahood-cli#251).
    if (jsonOutput) printJson(jsonError(message, 1));
    process.exitCode = 1;
    return;
  }

  if (scope && strictKind(scope) !== undefined) await assertInstalledKind(scope, owner, skill, lockEntry);

  // Matches unpublish.ts/group.ts's confirm-before-destroy pattern (CLAUDE.md:
  // "Destructive commands ... prompt for confirmation unless --yes is passed").
  // Checked only once something is actually installed, so a no-op remove of an
  // uninstalled skill never blocks on a prompt (ahood-cli#98).
  const confirmed = yes ? true : await confirm(`Remove ${key} from this project? Type "yes" to confirm: `);
  if (!confirmed) {
    console.log("Aborted.");
    return;
  }

  // Every artifact the pin points at is deleted BEFORE the pin itself, which
  // is cleared exactly once at the end of this function. The two interruption
  // states are not symmetric, which is the whole reason for the ordering: a
  // pin left behind after its artifact is gone is a dangling reference that a
  // re-run of this same command finds (hadLockfileEntry) and clears, while an
  // artifact left behind after its pin is gone is invisible to list/update
  // forever -- and for an mcp-kind install that artifact is a live .mcp.json
  // entry holding a resolved secret (ahood-cli#142). The rule is applied
  // uniformly rather than per-kind: the directory and agent file are lower
  // stakes (no secret, and a re-run's own existsSync rediscovers them), but
  // ordering them by stakes would just make the invariant harder to keep.
  //
  // `force: true` on both, rather than trusting the existsSync taken at the
  // top: an unbounded confirm() prompt sits between that check and here, so
  // the path may legitimately be gone by now. Without it, unlinkSync threw a
  // raw ENOENT that propagated out and skipped the pin clear below, leaving
  // the pin behind for a file that no longer existed (ahood-cli#142).
  if (dirExisted) rmSync(dir, { recursive: true, force: true });
  if (agentExisted) rmSync(agentFile, { force: true });
  if (pinnedFileExisted) rmSync(pinnedFile, { force: true });
  if (dirExisted) removeIfEmptyKindRoot(dirname(dir));
  if (agentExisted) removeIfEmptyKindRoot(dirname(agentFile));
  if (pinnedFileExisted) removeIfEmptyKindRoot(dirname(pinnedFile));

  // An mcp-kind install has no directory or agent file on disk -- its only
  // footprint is the lockfile entry (cleared below, once this block has run)
  // and a live entry in .mcp.json (which add.ts's installMcpEntry merged in,
  // possibly holding a resolved secret in its `env`). Real removal (delete
  // that one key) only happens when the on-disk entry's fingerprint matches
  // what was recorded at install/update time -- same posture as add.ts's
  // own assertNoCollision: never blind-write/delete something this process
  // didn't verify it still owns. Without SOME check here, "Removed" would
  // repeat the exact false-assurance bug already fixed once for agent
  // installs above (a user told it's gone while the MCP server, and its
  // credential, still runs on the next Claude Code start) -- but a hand-
  // edited entry (fingerprint mismatch, or no fingerprint recorded at all,
  // e.g. an mcp entry installed before this field existed) is left in
  // place and warned about instead, exactly as before this fix.
  let removedMcpEntry = false;
  let mcpEntryModified = false;
  let mcpEntryPresent = false;
  let mcpConfigUnreadable: string | undefined;
  let recordedHash: string | undefined;
  try {
    const fileContents = readMcpConfig();
    const mcpServers = fileContents.mcpServers as Record<string, unknown>;
    mcpEntryPresent = Object.prototype.hasOwnProperty.call(mcpServers, skill);
    if (mcpEntryPresent) {
      recordedHash = lockEntry?.mcp_config_hash;
      if (recordedHash !== undefined) {
        mcpEntryModified = !matchesMcpConfigHash(mcpServers[skill], recordedHash);
      }
    }
  } catch (error) {
    // A malformed .mcp.json still isn't this command's problem to fix or
    // crash on -- add.ts's readMcpConfig is the strict validator for that
    // path. But leaving every flag false here meant the unreadable case
    // printed a bare "Removed" with the entry (and its secret) still live,
    // the very false-assurance bug the block above exists to prevent
    // (ahood-cli#115). Both the lockfile's mcp_config_hash and
    // hadNoOnDiskFootprint, read at the top of this function, are evidence
    // that ahood DID install an entry into this file, so record why the read
    // failed and warn off that instead of off a shape we can't inspect.
    mcpConfigUnreadable = error instanceof Error ? error.message : String(error);
  }

  if (mcpEntryPresent && recordedHash !== undefined && !mcpEntryModified) {
    // Rebound to a const so the `!== undefined` narrowing above survives into
    // the closure below -- `recordedHash` is a `let`, which TypeScript widens
    // back to `string | undefined` inside a callback.
    const verifiedHash = recordedHash;
    try {
      // Re-check under lock rather than trusting the read above -- another
      // process could have changed or removed the entry in between,
      // mirroring add.ts's own re-check-under-lock before it writes. This
      // try/catch is deliberately separate from the read above: a failure
      // HERE (a lock-acquisition timeout, an EACCES/ENOSPC/etc. write
      // failure) must still fall through to the warning below rather than
      // being silently swallowed -- letting it share the read's catch block
      // was the exact bug that let a failed delete print a bare "Removed"
      // with the credential still live (the false-assurance case this
      // whole mechanism exists to prevent).
      withLock(MCP_CONFIG_PATH, () => {
        const fresh = readMcpConfig();
        const freshServers = fresh.mcpServers as Record<string, unknown>;
        if (
          Object.prototype.hasOwnProperty.call(freshServers, skill) &&
          matchesMcpConfigHash(freshServers[skill], verifiedHash)
        ) {
          delete freshServers[skill];
          writeJsonFileAtomic(MCP_CONFIG_PATH, fresh);
          removedMcpEntry = true;
        }
      });
    } catch {
      // removedMcpEntry stays false -- falls through to the warning below.
    }
  }

  // Last, per the ordering note above: everything this pin could point at has
  // now either been deleted or been diagnosed and warned about below, so the
  // pin has no surviving work left to surface (ahood-cli#142).
  removeLockfileEntry(LOCKFILE_PATH, key);
  forgetInstallOrWarn(owner, skill);

  // What became of the .mcp.json entry, for --json (ahood-cli#251): the two
  // warnings below are the only notice that an entry -- and the secret in it
  // -- outlived a "removed", and a caller reading stdout must not miss it.
  let mcpEntry: "none" | "removed" | "left" | "unchecked" = removedMcpEntry ? "removed" : "none";
  if (mcpConfigUnreadable !== undefined && (lockEntry?.mcp_config_hash !== undefined || hadNoOnDiskFootprint)) {
    mcpEntry = "unchecked";
    // Two independent pieces of evidence, because mcp_config_hash alone is
    // not sufficient: it is absent for any mcp entry installed before that
    // field existed, and for such a legacy pin the unreadable read also
    // leaves mcpEntryPresent false -- so the `else if` below could not fire
    // either and #115's fix silently did not apply, printing the bare
    // "Removed" with the entry and its credential still live (ahood-cli#143).
    // hadNoOnDiskFootprint closes that hole without needing the missing
    // field. It cannot be narrowed further from the lockfile alone (LockEntry
    // records no `kind`), so a skill whose directory was deleted by hand
    // before this ran looks identical to a legacy mcp pin and warns too --
    // deliberately, since the only thing that could tell them apart is the
    // .mcp.json read that just failed, and a hedged sentence is the cheaper
    // error of the two. A plain skill install still has its directory, so
    // that far more common shape stays silent as ahood-cli#115 requires.
    //
    // Its own wording rather than the branch below's: "remove it manually"
    // isn't actionable while the file doesn't parse, and we can't say the
    // entry is definitely still there -- only that one was installed and
    // we couldn't check (ahood-cli#115).
    // Only readMcpConfig's diagnosis, not the "-- fix or remove it before
    // running this command" advice two of its three messages carry: "remove
    // it" means deleting .mcp.json, which is shared with other MCP clients
    // (see CLAUDE.md), so repeating it here would offer to destroy other
    // servers' config in the same breath as this warning's own, correctly
    // scoped advice (ahood-cli#115).
    const diagnosis = mcpConfigUnreadable.split(" -- ")[0];
    const reason = diagnosis.endsWith(".") ? diagnosis : `${diagnosis}.`;
    console.warn(
      `WARNING: ${key} may still have an entry in ${MCP_CONFIG_PATH} (which may contain secrets you entered), ` +
        `but ahood could not check: ${reason}` +
        ` Fix the file, then delete the "${skill}" entry from mcpServers by hand.`,
    );
  } else if (mcpEntryPresent && !removedMcpEntry) {
    mcpEntry = "left";
    console.warn(
      `WARNING: ${key} still has an entry in ${MCP_CONFIG_PATH} (which may contain secrets you entered)` +
        (mcpEntryModified ? " -- it appears to have been modified since install" : "") +
        ` -- remove it manually.`,
    );
  }

  if (jsonOutput) {
    printJson({ owner, skill, removed: true, mcp_entry: mcpEntry });
    return;
  }
  console.log(removedMcpEntry ? `Removed ${key} (including its ${MCP_CONFIG_PATH} entry)` : `Removed ${key}`);
}
