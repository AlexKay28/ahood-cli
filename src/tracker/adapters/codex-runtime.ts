import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "../../lockfile.js";
import { CLI_VERSION } from "../../version.js";
import { ensureDir, FILE_MODE, runtimeDir, trackerHome } from "../paths.js";
import { importClosure } from "../worker.js";

// The Codex hook's code on disk (ahood#2146, decision D1 in #2135). Codex's hooks.json names ONE command, and it
// never changes across releases -- a changed command string needs a new hook review, a changed script behind it does
// not (R0 spike C6) -- so an upgrade never edits anyone's hooks.json and never asks anyone to trust again:
//
//   <tracker home>/hooks/ahood-codex-hook.mjs      the stable shim, byte-identical in every release
//   <tracker home>/hooks/ahood-codex-hook.current  a pointer to the entry of the current copy (rewritten on upgrade)
//   <tracker home>/runtime/codex-hook-<version>-<sha8>/   the compiled hook and what it imports, outside any npx cache
//
// The shim reads the pointer and imports the entry. If anything is missing it does nothing and exits 0.
//
// DUPLICATION, KNOWINGLY: the Claude Code lane (ahood#2141, claude-runtime.ts) has the same design. The two were
// written in parallel; the copy folders carry different prefixes ("hook-" vs "codex-hook-") so neither lane's
// pruning can remove the other's code. Folding both into one hook-runtime module is a follow-up once both are on main.

export const CODEX_SHIM_NAME = "ahood-codex-hook.mjs";
const POINTER_NAME = "ahood-codex-hook.current";
const COPY_PREFIX = "codex-hook-";

export const hooksDir = () => join(trackerHome(), "hooks");
export const codexShimPath = () => join(hooksDir(), CODEX_SHIM_NAME);
export const codexPointerPath = () => join(hooksDir(), POINTER_NAME);

/** Never templated with a version or a path: a byte-for-byte constant is what "never changes" means. */
export const CODEX_SHIM_SOURCE = `// Written by \`ahood\`. Codex runs this for the tracking hooks; it only does anything for a project that turned tracking on.
// It only forwards to the current copy of the hook (see ahood-codex-hook.current) and always exits 0.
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
export function codexHookSource(): string | null {
  for (const candidate of ["./codex-hook-main.js", "../../../dist/tracker/adapters/codex-hook-main.js"]) {
    const path = fileURLToPath(new URL(candidate, import.meta.url));
    if (existsSync(path)) return path;
  }
  return null;
}

export type CodexRuntimeResult = { shim: string; entry: string; copied: boolean };

/**
 * Makes the shim and the current copy of the hook exist and point at each other. Idempotent and cheap when nothing
 * changed. The copy also carries the worker entry, because a hook in sync mode may have to start the worker and that
 * needs its stable entry next to the code that asks. Returns null when there is no compiled hook to copy.
 */
export function installCodexRuntime(source: string | null = codexHookSource()): CodexRuntimeResult | null {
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
  const dir = join(runtimeDir(), `${COPY_PREFIX}${CLI_VERSION}-${hash.digest("hex").slice(0, 8)}`);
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
  const shim = codexShimPath();
  if (!existsSync(shim) || readFileSync(shim, "utf-8") !== CODEX_SHIM_SOURCE) writeFileAtomic(shim, CODEX_SHIM_SOURCE, FILE_MODE);
  const pointer = codexPointerPath();
  if (!existsSync(pointer) || readFileSync(pointer, "utf-8").trim() !== entry) writeFileAtomic(pointer, `${entry}\n`, FILE_MODE);
  pruneOldCopies(dir);
  return { shim, entry, copied };
}

/** Older hook copies are removed after a week: a hook that started before the pointer moved has long finished. */
function pruneOldCopies(current: string): void {
  try {
    for (const name of readdirSync(runtimeDir())) {
      const path = join(runtimeDir(), name);
      if (!name.startsWith(COPY_PREFIX) || path === current) continue;
      if (Date.now() - statSync(path).mtimeMs > 7 * 24 * 3600 * 1000) rmSync(path, { recursive: true, force: true });
    }
  } catch {
    // best effort
  }
}

/** Takes the shim, its pointer and every copy away: for the last tracked project's removal. */
export function removeCodexRuntime(): void {
  rmSync(codexShimPath(), { force: true });
  rmSync(codexPointerPath(), { force: true });
  try {
    for (const name of readdirSync(runtimeDir())) if (name.startsWith(COPY_PREFIX)) rmSync(join(runtimeDir(), name), { recursive: true, force: true });
  } catch {
    // no runtime folder
  }
}

/** Refreshes the copy after an upgrade, but only on a machine where a Codex capture was ever installed. */
export function refreshCodexRuntime(): CodexRuntimeResult | null {
  return existsSync(codexShimPath()) ? installCodexRuntime() : null;
}
