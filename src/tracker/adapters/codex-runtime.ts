import { hookRuntime, type RuntimeResult } from "./hook-runtime.js";

// The Codex hook's code on disk (ahood#2146, decision D1 in #2135): the stable shim, its pointer and the versioned
// copy, all from the shared module (hook-runtime.ts). Codex's hooks.json names ONE command and it never changes
// across releases: a changed command string needs a new hook review, a changed script behind it does not (R0 spike
// C6). The copy folders carry the prefix "codex-hook-" so the Claude lane's pruning ("hook-") never reaches them.

export const CODEX_SHIM_NAME = "ahood-codex-hook.mjs";

const runtime = hookRuntime({
  shimName: CODEX_SHIM_NAME,
  pointerName: "ahood-codex-hook.current",
  copyPrefix: "codex-hook-",
  entryFile: "codex-hook-main.js",
  shimIntro: "Codex runs this for the tracking hooks; it only does anything for a project that turned tracking on.",
});

export type CodexRuntimeResult = RuntimeResult;
export const codexShimPath = runtime.shimPath;
export const codexPointerPath = runtime.pointerPath;
export const CODEX_SHIM_SOURCE = runtime.shimSource;
export const codexHookSource = runtime.source;
export const installCodexRuntime = runtime.install;
export const refreshCodexRuntime = runtime.refresh;
export const removeCodexRuntime = runtime.remove;
