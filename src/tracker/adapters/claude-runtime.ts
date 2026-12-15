import { hookRuntime, hooksDir, type RuntimeResult } from "./hook-runtime.js";

// The Claude Code hook's code on disk (ahood#2141, decision D1 in #2135): the stable shim, its pointer and the
// versioned copy, all from the shared module (hook-runtime.ts). Claude's settings name ONE command
// (`node "<tracker home>/hooks/ahood-claude-hook.mjs"`) and it never changes across releases.

export const HOOK_SCRIPT_NAME = "ahood-claude-hook.mjs";

const runtime = hookRuntime({
  shimName: HOOK_SCRIPT_NAME,
  pointerName: "ahood-claude-hook.current",
  copyPrefix: "hook-",
  entryFile: "claude-hook-main.js",
  shimIntro: "Claude Code runs this for the tracking hooks of a project that turned tracking on.",
});

export { hooksDir };
export type { RuntimeResult };
export const hookShimPath = runtime.shimPath;
export const hookPointerPath = runtime.pointerPath;
export const HOOK_SHIM_SOURCE = runtime.shimSource;
export const hookSource = runtime.source;
export const installHookRuntime = runtime.install;
export const refreshHookRuntime = runtime.refresh;
