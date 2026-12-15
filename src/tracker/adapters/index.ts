import type { Harness } from "../agent-activity/schema.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { opencodeAdapter } from "./opencode.js";
import type { CaptureAdapter, CaptureChange, CaptureInspection } from "./types.js";

// The registry of capture adapters (ahood#2140). `ahood track enable|disable|status` and `ahood doctor` read this
// list and never name a harness. Adding a harness is one module that satisfies CaptureAdapter plus one line here.

export const ADAPTERS: readonly CaptureAdapter[] = [opencodeAdapter, claudeAdapter, codexAdapter];

export function adapterFor(id: Harness): CaptureAdapter | undefined {
  return ADAPTERS.find((a) => a.id === id);
}

/** The adapters whose harness is on this machine: what `enable` would install capture for. */
export function detectedAdapters(): CaptureAdapter[] {
  return ADAPTERS.filter((a) => a.detect().detected);
}

/** Installs capture for every detected harness. One failing harness never stops the others. */
export function installCaptures(projectRoot: string): CaptureChange[] {
  return detectedAdapters().map((a) => a.installCapture(projectRoot));
}

/** Removes what `installCaptures` added, for EVERY adapter (a harness uninstalled since still has a record to clean up). */
export function removeCaptures(projectRoot: string): CaptureChange[] {
  return ADAPTERS.map((a) => a.removeCapture(projectRoot)).filter((c) => c.changed || c.error !== null || c.note !== null);
}

/** After an upgrade: lets each adapter repoint what its capture runs from. One adapter failing never stops the others. */
export function refreshCaptures(): void {
  for (const a of ADAPTERS) {
    try {
      a.refresh?.();
    } catch {
      // the previous copy keeps running
    }
  }
}

export function inspectCaptures(projectRoot: string): CaptureInspection[] {
  return ADAPTERS.map((a) => a.inspectCapture(projectRoot));
}

export type { CaptureAdapter, CaptureChange, CaptureInspection, CaptureState } from "./types.js";
