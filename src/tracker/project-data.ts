import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withLock, writeFileAtomic } from "../lockfile.js";
import type { Harness } from "./agent-activity/schema.js";
import { deleteConnection } from "./connection.js";
import { disableProject, idIsShared, markDeleting } from "./consent.js";
import { projectForgotten, readConsent } from "./consent-read.js";
import { deleteInside, FILE_MODE, hookStateDir, isMissing, isProjectId, trackerHome } from "./paths.js";
import { deleteQueue, readEvents } from "./queue.js";

// Everything the tracker keeps on this machine for ONE project, and how it goes away (`track disable --delete-data`):
//
//   consent.json                       its record; marked first and removed last (forgetProject)
//   queue/<project id>/                events, cursor, drop counts, sync state and the unacknowledged batch
//   connections/<project id>.json      the upload credential
//   hooks/state|codex-state/<session>  what the hooks remember of a session; `projects` in it says whose it is
//   capture.json, skipped.json         its entries; removed by removeCaptures and clearSkippedRoot
//
// device.key, worker.pid and runtime/ belong to the device, not to a project, and stay.
//
// Nothing written back. The record is marked before the files go, and whoever writes for a project (a hook, the opencode
// plugin, the worker) looks at it once more AFTER writing, with dropForgotten. Either that look comes before the mark, and
// the deletion finds the files, or it comes after, and the writer deletes them. A deleted id is never used again.
//
// A deletion that fails leaves the marked record, so the next `disable` or `enable` in that project finishes it.

const STATE_HARNESSES = ["claude-code", "codex"] as const satisfies readonly Harness[];

/** The sessions of a project's queued events, as `<harness>/<session id>`. */
function sessionsOf(projectId: string): Set<string> {
  return new Set(readEvents(projectId).events.map((e) => `${e.harness}/${e.session_id}`));
}

function queuedProjects(): string[] {
  try {
    return readdirSync(join(trackerHome(), "queue")).filter(isProjectId);
  } catch {
    return [];
  }
}

/** Deletes the session state of one project. State it shares with another project stays, without this one's id. */
function deleteSessionStates(projectId: string, failed: (path: string, error: unknown) => void): boolean {
  let removed = false;
  // State files written before they named their project are told apart by the sessions in the queues.
  let known: { mine: Set<string>; others: Set<string>; alone: boolean } | undefined;
  const isMine = (session: string): boolean => {
    known ??= {
      mine: sessionsOf(projectId),
      others: new Set(queuedProjects().filter((id) => id !== projectId).flatMap((id) => [...sessionsOf(id)])),
      alone: ((c) => !c.unreadable && c.projects.every((p) => p.project_id === projectId))(readConsent()),
    };
    return !known.others.has(session) && (known.alone || known.mine.has(session));
  };
  for (const harness of STATE_HARNESSES) {
    const dir = hookStateDir(harness);
    let names: string[] = [];
    try {
      names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => e.name);
    } catch (error) {
      if (!isMissing(error)) failed(dir, error); // else this harness never kept any
    }
    for (const name of names) {
      const file = join(dir, name);
      try {
        withLock(file, () => {
          let state: { projects?: unknown };
          try {
            state = JSON.parse(readFileSync(file, "utf-8")) as { projects?: unknown };
          } catch {
            return; // gone meanwhile, or not a state file
          }
          const projects = Array.isArray(state.projects) ? state.projects : null;
          if (projects ? !projects.includes(projectId) : !isMine(`${harness}/${name.slice(0, -".json".length)}`)) return;
          const rest = projects?.filter((id) => id !== projectId) ?? [];
          if (rest.length > 0) writeFileAtomic(file, JSON.stringify({ ...state, projects: rest }), FILE_MODE);
          else deleteInside(dir, file);
          removed = true;
        });
      } catch (error) {
        if (existsSync(file)) failed(file, error);
      }
    }
  }
  return removed;
}

/**
 * Deletes what is listed above for `projectId`, except its entries in shared files. Whether there was anything. One
 * failure does not stop the rest; it throws at the end, naming what is left.
 */
export function deleteProjectData(projectId: string): boolean {
  if (!isProjectId(projectId)) throw new Error(`${JSON.stringify(projectId)} is not a project id.`);
  const left: string[] = [];
  const failed = (path: string, error: unknown) => void left.push(`${path} (${error instanceof Error ? error.message : String(error)})`);
  let removed = deleteSessionStates(projectId, failed);
  // The queue last: while old session state is left, only the queue says whose it is.
  for (const [what, remove] of [["the upload credential", deleteConnection], ["queue", deleteQueue]] as const) {
    if (what === "queue" && left.length > 0) break;
    try {
      removed = remove(projectId) || removed;
    } catch (error) {
      failed(what === "queue" ? join(trackerHome(), "queue", projectId) : what, error);
    }
  }
  if (left.length > 0) throw new Error(left.join("; "));
  return removed;
}

/**
 * Turns tracking off for a project and deletes its data, its record last. Whether there was any data. When another
 * record has the same id only the record goes: the data stays for that one.
 */
export function forgetProject(root: string, projectId: string): boolean {
  if (idIsShared(root)) {
    disableProject(root, false);
    return false;
  }
  markDeleting(root);
  let removed: boolean;
  try {
    removed = deleteProjectData(projectId);
  } catch (error) {
    throw new Error(`Tracking is off for this project, but some of its data could not be deleted: ${(error as Error).message}. Fix that and run \`ahood track disable --delete-data\` again to finish.`);
  }
  disableProject(root, false);
  return removed;
}

/** For a writer, right after it wrote: takes it all back when the project was deleted in the meantime. Never throws. */
export function dropForgotten(projectId: string): void {
  try {
    if (projectForgotten(projectId)) deleteProjectData(projectId);
  } catch {
    // What is left is what a failed `disable` leaves; a hook or the worker has no one to tell.
  }
}
