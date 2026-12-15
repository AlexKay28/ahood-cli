import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFileAtomic } from "../lockfile.js";
import { connectionFile, ensureDir, FILE_MODE, trackerHome } from "./paths.js";

// The tracker's own upload credential (ahood#2143), one per project connection.
//
// It is NOT the CLI login token: it comes from a device flow with purpose "tracker" and the server limits it
// to `activity:write`. It lives here, 0600 under the tracker home, and never in `credentials.json` and never
// in an environment variable -- a hook process inherits the agent's environment and reads whatever it likes,
// so the only reader of this file is the worker. The API host it was minted by is stored with it: the token
// goes to that host and no other, whatever AHOOD_API_URL says when the worker later runs.

export type TrackerConnection = {
  version: 1;
  project_id: string;
  token: string;
  api_url: string;
  /** The account the token belongs to (its username), as the server reported it right after minting. */
  account: string | null;
  created_at: string;
};

export function readConnection(projectId: string): TrackerConnection | null {
  const path = connectionFile(projectId);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<TrackerConnection>;
    if (typeof parsed.token !== "string" || typeof parsed.api_url !== "string" || parsed.project_id !== projectId) return null;
    return {
      version: 1,
      project_id: projectId,
      token: parsed.token,
      api_url: parsed.api_url,
      account: typeof parsed.account === "string" ? parsed.account : null,
      created_at: String(parsed.created_at ?? ""),
    };
  } catch {
    return null;
  }
}

export function writeConnection(connection: TrackerConnection): void {
  ensureDir(join(trackerHome(), "connections"));
  const path = connectionFile(connection.project_id);
  writeJsonFileAtomic(path, connection, FILE_MODE);
  chmodSync(path, FILE_MODE);
}

/** Removes the token from this machine. Returns whether there was one. */
export function deleteConnection(projectId: string): boolean {
  const path = connectionFile(projectId);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}
