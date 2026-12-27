import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { withLock, writeFileAtomic } from "../lockfile.js";
import type { Harness } from "./agent-activity/schema.js";
import { deleteConnection } from "./connection.js";
import { projectForgotten, readConsent } from "./consent-read.js";
import { FILE_MODE, hookStateDir, trackerHome } from "./paths.js";
import { deleteQueue, readEvents } from "./queue.js";

// Everything the tracker keeps on this machine for ONE project, and how it goes away (`track disable --delete-data`):
//
//   consent.json                       its record; removed first, by disableProject
//   queue/<project id>/                events, cursor, drop counts, sync state and the unacknowledged batch
//   connections/<project id>.json      the upload credential
//   hooks/state|codex-state/<session>  what the hooks remember of a session; `projects` in it says whose it is
//   capture.json, skipped.json         its entries; removed by removeCaptures and clearSkippedRoot
//
// device.key, worker.pid and runtime/ belong to the device, not to a project, and stay.
//
// Nothing written back. Consent goes first and the files second, and whoever writes for a project (a hook, the opencode
// plugin, the worker) looks at consent once more AFTER writing, with dropForgotten. Either that look comes before consent
// goes, and the deletion finds the files, or it comes after, and the writer deletes them. A project id is never used again.

const STATE_HARNESSES = ["claude-code", "codex"] as const satisfies readonly Harness[];

/** The sessions of a project's queued events, as `<harness>/<session id>`. */
function sessionsOf(projectId: string): Set<string> {
  return new Set(readEvents(projectId).events.map((e) => `${e.harness}/${e.session_id}`));
}

function queuedProjects(): string[] {
  try {
    return readdirSync(join(trackerHome(), "queue"));
  } catch {
    return [];
  }
}

/** Deletes the session state of one project. State it shares with another project stays, without this one's id. */
function deleteSessionStates(projectId: string): boolean {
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
    } catch {
      // this harness never kept any
    }
    for (const name of names) {
      const file = join(dir, name);
      try {
        withLock(file, () => {
          const state = JSON.parse(readFileSync(file, "utf-8")) as { projects?: unknown };
          const projects = Array.isArray(state.projects) ? state.projects : null;
          if (projects ? !projects.includes(projectId) : !isMine(`${harness}/${name.slice(0, -".json".length)}`)) return;
          const rest = projects?.filter((id) => id !== projectId) ?? [];
          if (rest.length > 0) writeFileAtomic(file, JSON.stringify({ ...state, projects: rest }), FILE_MODE);
          else rmSync(file, { force: true });
          removed = true;
        });
      } catch {
        // gone meanwhile, or not a state file
      }
    }
  }
  return removed;
}

/** Deletes what is listed above for `projectId`, except its entries in shared files. Whether there was anything. */
export function deleteProjectData(projectId: string): boolean {
  const states = deleteSessionStates(projectId); // before the queue, which says whose the old ones are
  const connection = deleteConnection(projectId);
  return deleteQueue(projectId) || states || connection;
}

/** For a writer, right after it wrote: takes it all back when the project was deleted in the meantime. */
export function dropForgotten(projectId: string): void {
  if (projectForgotten(projectId)) deleteProjectData(projectId);
}
