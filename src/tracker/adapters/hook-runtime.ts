import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "../../lockfile.js";
import { CLI_VERSION } from "../../version.js";
import { ensureDir, FILE_MODE, runtimeDir, trackerHome } from "../paths.js";
import { importClosure } from "../worker.js";

// The hook code of one harness on disk, shared by the Claude Code and Codex captures (ahood#2141, #2146, folded
// into one module by ahood#2153). A harness's settings name ONE command, and it never changes across releases, so an
// upgrade never has to edit anyone's settings (and Codex never asks for a new hook review: its trust hash covers the
// command string, not the script behind it):
//
//   <tracker home>/hooks/<shim name>      the stable shim, byte-identical in every release
//   <tracker home>/hooks/<pointer name>   a pointer to the entry of the current copy (rewritten on upgrade)
//   <tracker home>/runtime/<prefix><version>-<sha8>/   the compiled hook and what it imports, outside any npx cache
//
// The shim reads the pointer and imports the entry. If anything is missing it does nothing and exits 0.
//
// What differs per harness is only data (`HookRuntimeSpec`): the file names, the comment at the top of the shim and
// the entry. The shim bytes are part of what a harness trusts or has written into its settings, so each spec renders
// to exactly the bytes its release has always had; tests pin them by hash.

export type HookRuntimeSpec = {
  /** File name of the stable shim in `<tracker home>/hooks/`. */
  shimName: string;
  /** File name of the pointer next to it. */
  pointerName: string;
  /** Prefix of the copy folders in `<tracker home>/runtime/`; no prefix may start with another, or pruning crosses lanes. */
  copyPrefix: string;
  /** The compiled hook entry, as a file name next to this module in dist/. */
  entryFile: string;
  /** First comment line of the shim (the only part of its text that names the harness). */
  shimIntro: string;
};

/** Never templated with a version or a path: a byte-for-byte constant is what "never changes" means. */
export function shimSourceOf(spec: HookRuntimeSpec): string {
  return `// Written by \`ahood\`. ${spec.shimIntro}
// It only forwards to the current copy of the hook (see ${spec.pointerName}) and always exits 0.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
try {
  const entry = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "${spec.pointerName}"), "utf-8").trim();
  await import(pathToFileURL(entry).href);
} catch {
  // nothing to forward to: do nothing
}
`;
}

export type RuntimeResult = { shim: string; entry: string; copied: boolean };

export type HookRuntime = {
  spec: HookRuntimeSpec;
  shimSource: string;
  shimPath: () => string;
  pointerPath: () => string;
  /** The compiled hook entry that sits next to this module (dist/), or the repo's dist/ when running from sources (tests). */
  source: () => string | null;
  install: (source?: string | null) => RuntimeResult | null;
  /** Refreshes the copy after an upgrade, but only on a machine where this harness's capture was ever installed. */
  refresh: () => RuntimeResult | null;
  /** Takes the shim, its pointer and every copy away: for the last tracked project's removal. */
  remove: () => void;
};

export const hooksDir = () => join(trackerHome(), "hooks");

export function hookRuntime(spec: HookRuntimeSpec): HookRuntime {
  const shimSource = shimSourceOf(spec);
  const shimPath = () => join(hooksDir(), spec.shimName);
  const pointerPath = () => join(hooksDir(), spec.pointerName);

  const source = (): string | null => {
    for (const candidate of [`./${spec.entryFile}`, `../../../dist/tracker/adapters/${spec.entryFile}`]) {
      const path = fileURLToPath(new URL(candidate, import.meta.url));
      if (existsSync(path)) return path;
    }
    return null;
  };

  /** Older hook copies are removed after a week: a hook that started before the pointer moved has long finished. */
  const pruneOldCopies = (current: string): void => {
    try {
      for (const name of readdirSync(runtimeDir())) {
        const path = join(runtimeDir(), name);
        if (!name.startsWith(spec.copyPrefix) || path === current) continue;
        if (Date.now() - statSync(path).mtimeMs > 7 * 24 * 3600 * 1000) rmSync(path, { recursive: true, force: true });
      }
    } catch {
      // best effort
    }
  };

  /**
   * Makes the shim and the current copy of the hook exist and point at each other. Idempotent and cheap when nothing
   * changed. The copy also carries the worker entry, because a hook in sync mode may have to start the worker and
   * that needs its stable entry next to the code that asks. Returns null when there is no compiled hook to copy.
   */
  const install = (from: string | null = source()): RuntimeResult | null => {
    if (!from) return null;
    const distRoot = dirname(dirname(dirname(from)));
    const worker = join(dirname(dirname(from)), "worker-main.js");
    const entries = existsSync(worker) ? [from, worker] : [from];
    const closures = entries.map((e) => importClosure(e));
    const files = [...new Set(closures.flatMap((c) => c.files))].sort();
    const bare = closures.flatMap((c) => c.bare);
    if (bare.length > 0) return null; // a copy could not resolve a third-party package; better no hook than a broken one
    const hash = createHash("sha256");
    for (const f of files) hash.update(relative(distRoot, f)).update("\0").update(readFileSync(f)).update("\0");
    const dir = join(runtimeDir(), `${spec.copyPrefix}${CLI_VERSION}-${hash.digest("hex").slice(0, 8)}`);
    const entry = join(dir, "dist", relative(distRoot, from));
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
    const shim = shimPath();
    if (!existsSync(shim) || readFileSync(shim, "utf-8") !== shimSource) writeFileAtomic(shim, shimSource, FILE_MODE);
    const pointer = pointerPath();
    if (!existsSync(pointer) || readFileSync(pointer, "utf-8").trim() !== entry) writeFileAtomic(pointer, `${entry}\n`, FILE_MODE);
    pruneOldCopies(dir);
    return { shim, entry, copied };
  };

  const refresh = (): RuntimeResult | null => (existsSync(shimPath()) ? install() : null);

  const remove = (): void => {
    rmSync(shimPath(), { force: true });
    rmSync(pointerPath(), { force: true });
    try {
      for (const name of readdirSync(runtimeDir())) if (name.startsWith(spec.copyPrefix)) rmSync(join(runtimeDir(), name), { recursive: true, force: true });
    } catch {
      // no runtime folder
    }
  };

  return { spec, shimSource, shimPath, pointerPath, source, install, refresh, remove };
}
