import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "../../lockfile.js";
import { CLI_VERSION } from "../../version.js";
import { ensureDir, FILE_MODE, runtimeDir, trackerHome } from "../paths.js";
import { importClosure } from "../worker.js";

// The Claude Code hook's code on disk (ahood#2141, decision D1 in #2135). Claude's settings name ONE command, and it
// never changes across releases, so an upgrade never has to edit anyone's settings:
//
//   <tracker home>/hooks/ahood-claude-hook.mjs      the stable shim, byte-identical in every release
//   <tracker home>/hooks/ahood-claude-hook.current  a pointer to the entry of the current copy (rewritten on upgrade)
//   <tracker home>/runtime/hook-<version>-<sha8>/   the compiled hook and what it imports, outside any npx cache
//
// The shim reads the pointer and imports the entry. If anything is missing it does nothing and exits 0.

export const HOOK_SCRIPT_NAME = "ahood-claude-hook.mjs";
const POINTER_NAME = "ahood-claude-hook.current";

export const hooksDir = () => join(trackerHome(), "hooks");
export const hookShimPath = () => join(hooksDir(), HOOK_SCRIPT_NAME);
export const hookPointerPath = () => join(hooksDir(), POINTER_NAME);

/** Never templated with a version or a path: a byte-for-byte constant is what "never changes" means. */
export const HOOK_SHIM_SOURCE = `// Written by \`ahood\`. Claude Code runs this for the tracking hooks of a project that turned tracking on.
// It only forwards to the current copy of the hook (see ahood-claude-hook.current) and always exits 0.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
try {
  const entry = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "${POINTER_NAME}"), "utf-8").trim();
  await import(pathToFileURL(entry).href);
} catch {
  // nothing to forward to: do nothing
}
`;

/** The compiled hook entry that sits next to this module (dist/), or the repo's dist/ when running from sources (tests). */
export function hookSource(): string | null {
  for (const candidate of ["./claude-hook-main.js", "../../../dist/tracker/adapters/claude-hook-main.js"]) {
    const path = fileURLToPath(new URL(candidate, import.meta.url));
    if (existsSync(path)) return path;
  }
  return null;
}

export type RuntimeResult = { shim: string; entry: string; copied: boolean };

/**
 * Makes the shim and the current copy of the hook exist and point at each other. Idempotent and cheap when nothing
 * changed. The copy also carries the worker entry, because a hook in sync mode may have to start the worker and
 * that needs its stable entry next to the code that asks. Returns null when there is no compiled hook to copy.
 */
export function installHookRuntime(source: string | null = hookSource()): RuntimeResult | null {
  if (!source) return null;
  const distRoot = dirname(dirname(dirname(source)));
  const worker = join(dirname(dirname(source)), "worker-main.js");
  const entries = existsSync(worker) ? [source, worker] : [source];
  const closures = entries.map((e) => importClosure(e));
  const files = [...new Set(closures.flatMap((c) => c.files))].sort();
  const bare = closures.flatMap((c) => c.bare);
  if (bare.length > 0) return null; // a copy could not resolve a third-party package; better no hook than a broken one
  const hash = createHash("sha256");
  for (const f of files) hash.update(relative(distRoot, f)).update("\0").update(readFileSync(f)).update("\0");
  const dir = join(runtimeDir(), `hook-${CLI_VERSION}-${hash.digest("hex").slice(0, 8)}`);
  const entry = join(dir, "dist", relative(distRoot, source));
  let copied = false;
  if (!existsSync(join(dir, ".complete"))) {
    ensureDir(runtimeDir());
    const tmp = `${dir}.tmp-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    for (const f of files) {
      const to = join(tmp, "dist", relative(distRoot, f));
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      writeFileSync(to, readFileSync(f), { mode: 0o600 });
    }
    writeFileSync(join(tmp, "package.json"), `${JSON.stringify({ name: "ahood-tracker-runtime", version: CLI_VERSION, type: "module" })}\n`, { mode: 0o600 });
    writeFileSync(join(tmp, ".complete"), "", { mode: 0o600 });
    try {
      renameSync(tmp, dir);
      copied = true;
    } catch {
      rmSync(tmp, { recursive: true, force: true }); // another installer finished the same copy first
    }
  }
  ensureDir(hooksDir());
  const shim = hookShimPath();
  if (!existsSync(shim) || readFileSync(shim, "utf-8") !== HOOK_SHIM_SOURCE) writeFileAtomic(shim, HOOK_SHIM_SOURCE, FILE_MODE);
  const pointer = hookPointerPath();
  if (!existsSync(pointer) || readFileSync(pointer, "utf-8").trim() !== entry) writeFileAtomic(pointer, `${entry}\n`, FILE_MODE);
  pruneOldCopies(dir);
  return { shim, entry, copied };
}

/** Older hook copies are removed after a week: a hook that started before the pointer moved has long finished. */
function pruneOldCopies(current: string): void {
  try {
    for (const name of readdirSync(runtimeDir())) {
      const path = join(runtimeDir(), name);
      if (!name.startsWith("hook-") || path === current) continue;
      if (Date.now() - statSync(path).mtimeMs > 7 * 24 * 3600 * 1000) rmSync(path, { recursive: true, force: true });
    }
  } catch {
    // best effort
  }
}

/** Refreshes the copy after an upgrade, but only on a machine where a capture was ever installed. */
export function refreshHookRuntime(): RuntimeResult | null {
  return existsSync(hookShimPath()) ? installHookRuntime() : null;
}
