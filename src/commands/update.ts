import { LOCKFILE_PATH, parseOwnerSkill } from "../spec.js";
import { readLockfile } from "../lockfile.js";
import { add, fetchVersionMeta, readMcpConfig, updateMcpEntry } from "./add.js";
import { UsageError } from "../usage-error.js";
import { NotInstalledError } from "../not-installed-error.js";
import { exitCodeFor } from "../exit-code.js";
import { parseArgs } from "../flags.js";
import { sanitizeDocumentForTerminal } from "../terminal-safe.js";
import { assertKind, isCliKind, isPinnedFileKind, KINDS, localInstalledKind, strictKind, type KindScope } from "../kinds.js";
import { usageLine } from "../help.js";


// `update` is the only command that moves the lockfile pin forward -- `add`
// always resolves and pins whatever version it's given (or latest, once,
// at install time), matching the ADR's "reproducible by default" design.

// One row of `--dry-run` output: what's currently pinned vs. what "latest"
// resolves to right now, for a single skill. `changelog_md` is only ever
// populated when the versions actually differ -- an up-to-date skill has
// nothing to show, and resolving/printing a changelog nobody asked about
// would just be noise.
type UpdatePreview = {
  skill: string;
  current_version: string | null;
  latest_version: string;
  up_to_date: boolean;
  changelog_md: string | null;
};

function toPreview(ownerSlashSkill: string, currentVersion: string | null, meta: { version: string; changelog_md?: string | null }): UpdatePreview {
  const upToDate = currentVersion === meta.version;
  return {
    skill: ownerSlashSkill,
    current_version: currentVersion,
    latest_version: meta.version,
    up_to_date: upToDate,
    changelog_md: upToDate ? null : meta.changelog_md ?? null,
  };
}

// Whether .mcp.json currently holds something that could actually start this
// skill's server (ahood-cli#139). Anything ahood itself writes is a non-empty
// JSON object -- buildMcpServerConfig always emits at least a `command` or a
// `url` -- so a missing key, `null`, `{}`, or a bare scalar all mean the same
// thing operationally: the server is gone, whatever the lockfile still pins.
// An emptied entry is reported broken but is NOT self-healed by overwriting:
// falling through hands it to updateMcpEntry, whose fingerprint check refuses
// it (before any download or prompt) with the "delete it by hand, then
// `ahood skill add`" message. ahood never writes `{}` or `null`, so something
// else did, and quietly stamping over an entry ahood cannot prove is its own
// is exactly what that check exists to prevent -- an actionable refusal beats
// both a silent overwrite and today's false "already up to date".
//
// Deliberately narrow: an entry that is present and non-empty but doesn't
// match its recorded fingerprint is NOT reported as broken here. That's a
// hand-edit, `update` has always left those alone when the pin was already at
// latest, and turning every locally-tweaked entry into a per-entry failure
// would be a regression of its own.
//
// readMcpConfig() throws on an unreadable or malformed .mcp.json rather than
// being caught and treated as "no entry": update.ts's per-entry catch turns
// that into one `Failed to update <skill>: ...` line and a non-zero exit
// without stopping the rest of the batch, which is what the version-differs
// path has always done (updateMcpEntry reads the same file through the same
// function). Swallowing it here would instead print "already up to date"
// about an entry sitting in a file nothing can parse -- the same false
// all-clear #139 is about.
function mcpEntryIsIntact(skill: string): boolean {
  const mcpServers = readMcpConfig().mcpServers as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(mcpServers, skill)) return false;
  const entry = mcpServers[skill];
  return typeof entry === "object" && entry !== null && Object.keys(entry).length > 0;
}

function padRow(cells: string[], widths: number[]): string {
  return cells.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd();
}

// Prints a side-by-side current/latest table for every previewed skill, then
// -- for only the skills that actually have an update available -- the
// changelog for the version they'd move to. Nothing here touches disk or the
// network beyond the read-only resolution already done by the caller before toPreview().
function printDryRunTable(previews: UpdatePreview[], firstColumn: string): void {
  const header = [firstColumn, "CURRENT", "LATEST", "STATUS"];
  const rows = previews.map((p) => [
    p.skill,
    p.current_version ?? "(not installed)",
    p.latest_version,
    p.up_to_date ? "up to date" : "update available",
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  console.log(padRow(header, widths));
  for (const row of rows) console.log(padRow(row, widths));

  const changed = previews.filter((p) => !p.up_to_date);
  if (changed.length === 0) {
    console.log("\nAll skills are already up to date.");
    return;
  }
  for (const p of changed) {
    console.log(`\n${p.skill}: ${p.current_version ?? "(not installed)"} -> ${p.latest_version}`);
    console.log(p.changelog_md ? sanitizeDocumentForTerminal(p.changelog_md) : "(no changelog available)");
  }
}

// Kind scoping for update/outdated (ahood-cli#172). Returns true when `key`
// should be skipped as out of scope, throws when it must be refused, and
// returns false when it is in scope.
//
//   explicit target, wrong kind -> refused (counts as that entry's failure)
//   no-arg run, wrong kind      -> silently out of scope: `ahood agent update`
//                                  only ever considers installed agents
//   no-arg run, kind unknown    -> skipped with a warning rather than guessed
//                                  into (or out of) the run
function outOfScope(scope: KindScope | undefined, key: string, actual: unknown, implicit: boolean): boolean {
  const kind = strictKind(scope);
  if (kind === undefined || actual === kind) return false;
  if (!implicit) {
    assertKind(scope, key, actual, "update", "update");
    return false; // unreachable: assertKind throws for every actual !== kind
  }
  if (!isCliKind(actual)) {
    console.warn(`WARNING: skipping ${key} -- the registry did not report a kind ahood can match against ${KINDS[kind].plural}.`);
  }
  return true;
}

export async function update(args: string[], scope?: KindScope): Promise<void> {
  // The unscoped (cross-kind) path has no help entry since `ahood skill
  // update` was removed (ahood#995); only kind-scoped callers reach this from
  // the CLI, so its usage names the generic form.
  const USAGE = scope ? usageLine(scope.noun, "update") : "Usage: ahood <kind> update [<owner>/<slug> ...] [--dry-run] [--json]";
  const kind = strictKind(scope);
  // Every non-flag token is a target, so an undeclared flag used to become
  // one: `update --yes` went looking for an installed skill named "--yes"
  // (ahood-cli#260).
  const parsed = parseArgs(args, { usage: USAGE, booleans: ["--dry-run", "--json"] });
  const dryRun = parsed.has("--dry-run");
  const jsonOutput = parsed.has("--json");
  if (jsonOutput && !dryRun) {
    throw new UsageError(`--json is only supported together with --dry-run.\n${USAGE}`);
  }
  const targets = parsed.positionals;

  const lockfile = readLockfile(LOCKFILE_PATH);
  const implicit = targets.length === 0;
  let skillKeys = implicit ? Object.keys(lockfile) : targets;
  if (implicit && kind) {
    // A cheap local pre-filter so a pin this project's own files already
    // show to be another kind costs no request (and can't fail the run).
    // Unknown footprints stay in and are settled by the registry's answer.
    skillKeys = skillKeys.filter((key) => {
      const parts = key.split("/");
      if (parts.length !== 2) return true; // let the loop report the bad key as before
      const local = localInstalledKind(parts[0], parts[1], lockfile[key]);
      return local === undefined || local === kind;
    });
  }
  const verb = dryRun ? "check" : "update";
  const noneMessage = `No installed ${kind ? KINDS[kind].plural : "skills"} to ${verb}.`;
  if (skillKeys.length === 0) {
    // --json promises a machine-readable array; an empty set is still one.
    console.log(jsonOutput ? JSON.stringify([]) : noneMessage);
    return;
  }

  if (dryRun) {
    // Read-only preview: resolves "latest" for each skill via the same
    // fetchVersionMeta() add() itself uses, but never calls add() -- so
    // nothing is downloaded, extracted, or written to the lockfile.
    const previews: UpdatePreview[] = [];
    const failures: string[] = [];
    for (const key of skillKeys) {
      try {
        const { owner, skill } = parseOwnerSkill(key, USAGE);
        const meta = await fetchVersionMeta(owner, skill, "latest");
        if (outOfScope(scope, key, meta.kind, implicit)) continue;
        previews.push(toPreview(key, lockfile[key]?.version ?? null, meta));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Failed to resolve latest version for ${key}: ${message}`);
        failures.push(key);
      }
    }

    if (jsonOutput) {
      console.log(JSON.stringify(previews));
    } else if (previews.length > 0) {
      printDryRunTable(previews, kind ? KINDS[kind].label.toUpperCase() : "SKILL");
    }

    if (failures.length > 0) {
      console.error(`${failures.length} of ${skillKeys.length} skill(s) could not be resolved: ${failures.join(", ")}`);
      process.exitCode = 1;
    }
    return;
  }

  const failures: string[] = [];
  const notInstalled: string[] = [];
  let inScope = 0;
  for (const ownerSlashSkill of skillKeys) {
    if (!lockfile[ownerSlashSkill]) {
      // Reachable two ways. When targets came from the lockfile itself, the
      // entry vanished out from under us mid-loop: nobody asked for it by
      // name, so skip it quietly. When it was named on the command line it
      // was never installed (`ahood skill add` is the right command for that
      // -- `update` must not silently install and pin it), and that used to
      // be the same quiet skip with exit 0, so `update <typo>` looked like a
      // successful update of nothing (ahood-cli#255). Still not an abort:
      // the rest of the batch updates, and the exit code reports it below.
      if (implicit) {
        console.warn(`Skipping ${ownerSlashSkill}: not currently installed.`);
      } else {
        console.error(`${ownerSlashSkill} is not installed -- nothing to update. Install it with \`ahood skill add ${ownerSlashSkill}\`.`);
        notInstalled.push(ownerSlashSkill);
      }
      continue;
    }
    try {
      // add() always hits the .mcp.json collision check for an mcp-kind
      // entry that's already installed (that's the very definition of
      // "already installed" for that kind), so it can never be called
      // unconditionally here the way it is for skill/agent kinds below --
      // fetchVersionMeta resolves `kind` as part of the normal "latest"
      // lookup add() itself does, so resolving it here first lets an
      // mcp-kind entry route to updateMcpEntry (ahood-cli#169's real
      // mcp-update support) instead.
      const { owner, skill } = parseOwnerSkill(ownerSlashSkill, USAGE);
      const meta = await fetchVersionMeta(owner, skill, "latest");
      if (outOfScope(scope, ownerSlashSkill, meta.kind, implicit)) continue;
      inScope++;
      if (meta.kind === "mcp") {
        const currentEntry = lockfile[ownerSlashSkill];
        if (currentEntry && currentEntry.version === meta.version && mcpEntryIsIntact(skill)) {
          // Matches skill/agent update's own "nothing to do" case for a
          // pin that's already at latest -- not a warning (nothing's
          // wrong), and, unlike skill/agent (which always blindly
          // re-extracts even when nothing changed), skipped here
          // specifically so an up-to-date mcp entry with a secret in its
          // env never re-triggers a masked prompt for no reason.
          //
          // Conditioned on the entry actually being there (ahood-cli#139):
          // .mcp.json is merged into rather than owned (see CLAUDE.md), so
          // losing an entry to a merge or a hand cleanup is ordinary, and
          // matching versions alone said "already up to date" about a server
          // that no longer existed -- the one kind `update` could not repair,
          // where skill/agent are restored by add() below regardless of
          // version. Falling through runs updateMcpEntry's self-heal (see the
          // "If the entry is missing entirely" case in add.ts), which does
          // have to prompt for secrets there is no on-disk entry to carry
          // forward; on the unattended path its allowNonTtyPrompt: false
          // turns that into a named-variable error instead of a hang.
          console.log(`${ownerSlashSkill} is already up to date (v${meta.version}).`);
          continue;
        }
        await updateMcpEntry(owner, skill, meta, currentEntry);
        continue;
      }
      // no @version -- resolves to latest again. A strict scope is passed on so
      // add() re-checks the kind it resolves itself before writing anything.
      // A doc or project pin under legacy `ahood skill update` is moved
      // forward through its own scope (ahood-cli#182, #185): legacy add
      // refuses those kinds, but legacy update has always covered every pin.
      if (kind) await add([ownerSlashSkill], scope);
      else if (isPinnedFileKind(meta.kind)) await add([ownerSlashSkill], { noun: meta.kind, kind: meta.kind });
      else await add([ownerSlashSkill]);
    } catch (error) {
      // One skill being removed/yanked/unreachable must not stop every other
      // skill in the batch from updating.
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to update ${ownerSlashSkill}: ${message}`);
      failures.push(ownerSlashSkill);
    }
  }

  if (implicit && kind && inScope === 0 && failures.length === 0) {
    console.log(noneMessage);
  }

  if (failures.length > 0) {
    console.error(`${failures.length} of ${skillKeys.length} skill(s) failed to update: ${failures.join(", ")}`);
    process.exitCode = 1;
  } else if (notInstalled.length > 0) {
    // Only when nothing else failed: a batch that also hit a real update
    // failure keeps the general 1 above, since 5 would claim every problem
    // was a not-installed name. Derived from exitCodeFor so this path can
    // never drift from what remove/pin exit with (ahood-cli#255).
    process.exitCode = exitCodeFor(new NotInstalledError());
  }
}
