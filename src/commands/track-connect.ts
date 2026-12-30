import { hostname, platform } from "node:os";
import { confirm, isInteractive } from "../confirm.js";
import { getApiUrl } from "../config.js";
import { parseArgs } from "../flags.js";
import { trackUsage } from "../help.js";
import { ApiError, apiJson } from "../http.js";
import { printJson } from "../json-output.js";
import { sanitizeForTerminal } from "../terminal-safe.js";
import { UsageError } from "../usage-error.js";
import { deviceFlow } from "./login.js";
import { deleteConnection, readConnection, writeConnection } from "../tracker/connection.js";
import { consentFor, enableProject, resolveConsentRoot, setSyncMode, SYNC_CONSENT_TEXT, SYNC_CONSENT_VERSION } from "../tracker/consent.js";
import { discardPending, keepLocalOnly, pendingCount } from "../tracker/queue.js";
import { fieldPaths, NEVER_RECORDED, sampleToolEvent } from "../tracker/record.js";
import { abandonInflight, readSyncState, updateSyncState } from "../tracker/sync-state.js";
import { describeUploadContext, uploadContext } from "../tracker/upload-context.js";

// `ahood track connect` (ahood#2143): turns local tracking into syncing. It shows what will be sent and where,
// asks for consent that is its own decision (a generic --yes never suffices), runs the device flow for a token
// that can only upload activity, and keeps that token apart from the CLI login.

const PROBE_TIMEOUT_MS = 10_000;

/** The account the CLI is logged in as, for the "destination" line; null when logged out or unreachable. */
async function loginAccount(): Promise<string | null> {
  try {
    const profile = await apiJson<{ username?: unknown }>("/api/v1/profile");
    return typeof profile.username === "string" ? profile.username : null;
  } catch {
    return null;
  }
}

/** The account a freshly minted tracker token belongs to. The profile route is open to any authenticated caller. */
async function tokenAccount(apiUrl: string, token: string): Promise<string | null> {
  try {
    const res = await fetch(`${apiUrl}/api/v1/profile`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!res.ok) return null;
    const body = (await res.json()) as { username?: unknown };
    return typeof body.username === "string" ? body.username : null;
  } catch {
    return null;
  }
}

/**
 * Whether this server has the upload route at all, asked BEFORE a device flow starts. An unauthenticated POST
 * gets 401 from a server that has the route and 404 from one that does not. The question matters because a
 * server that predates the tracker ignores `purpose: "tracker"` and would hand back an ordinary full-scope
 * login token, which must never end up stored as an upload credential.
 */
async function serverHasUploadRoute(apiUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${apiUrl}/api/v1/activity/batches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await res.text().catch(() => "");
    return res.status !== 404;
  } catch (error) {
    throw new ApiError(503, `Could not reach ${apiUrl} to check that it accepts tracking uploads (${error instanceof Error ? error.message : String(error)}).`);
  }
}

export async function connect(args: string[]): Promise<void> {
  if (args.some((a) => a === "--yes" || a === "-y")) {
    throw new UsageError(`--yes does not start syncing: consent to uploading is its own flag. Pass --consent (or answer the prompt in a terminal).\n${trackUsage("connect")}`);
  }
  const p = parseArgs(args, { usage: trackUsage("connect"), booleans: ["--json", "--consent", "--discard-queued"], max: 0 });
  const json = p.has("--json");
  const root = resolveConsentRoot();
  const apiUrl = getApiUrl();
  const before = consentFor(root);

  const loginName = await loginAccount();
  const existingConn = before?.enabled && before.mode === "sync" ? readConnection(before.project_id) : null;
  // Already syncing, and not asked to switch: logged out, or logged in as the account that is already the destination.
  const already = before && existingConn && !readSyncState(before.project_id).halted && (loginName === null || loginName === existingConn.account) ? { project: before, conn: existingConn } : null;
  const reportAlready = (consentVersion: number): void => {
    const { project, conn } = already!;
    const doc = { connected: true, already_connected: true, mode: "sync", project_id: project.project_id, destination: { api_url: conn.api_url, account: conn.account }, sync_consent_version: consentVersion };
    if (json) printJson(doc);
    else console.log(`Already syncing ${sanitizeForTerminal(root, 300)} to ${conn.account ?? "your account"} at ${conn.api_url}. \`ahood track status\` shows progress; \`ahood track disable\` stops it.`);
  };
  // Agreed to an older text: running `connect` again is where the current one is asked about (ahood#2162), when it can be.
  const agreed = already?.project.sync?.consent_version ?? 0;
  if (already && (agreed >= SYNC_CONSENT_VERSION || (!p.has("--consent") && (json || !isInteractive())))) return reportAlready(agreed);

  const projectId = before?.project_id ?? null;
  const priorAccount = projectId ? readSyncState(projectId).account : null;
  const sample = sampleToolEvent(projectId ?? undefined);
  const fields = fieldPaths(sample);
  const context = uploadContext(SYNC_CONSENT_VERSION);
  const discard = p.has("--discard-queued");

  // What the user is agreeing to, on stderr so --json callers keep a clean stdout and still have the words in their logs.
  const say = (line: string) => console.error(line);
  say(already ? "This project already syncs. What syncing sends has changed since you agreed to it; with your consent it will send:" : "Connecting this project to ahood. Syncing will send:");
  say(`  Destination: ${already ? already.conn.api_url : apiUrl} -- ${already ? `account ${sanitizeForTerminal(already.conn.account ?? "of the stored credential", 80)}` : loginName ? `account ${sanitizeForTerminal(loginName, 80)} (your CLI login; you approve the account in the browser next)` : "the account you approve in the browser next"}`);
  say(`  Device:      ${sanitizeForTerminal(hostname(), 80)} (${platform()}) -- the name stays on this machine; events carry random ids only`);
  say(`  Project:     ${sanitizeForTerminal(root, 300)}${projectId ? ` (${projectId})` : ""}`);
  say(`  Fields:      ${fields.join(", ")}; with each upload: ${describeUploadContext(context)}`);
  say(`  Never sent:  ${NEVER_RECORDED.join(", ")}`);
  for (const line of SYNC_CONSENT_TEXT) say(line);

  if (!p.has("--consent")) {
    if (json || !isInteractive()) {
      throw new UsageError(
        `Syncing sends activity to your ahood account, so it needs your explicit consent. ${json ? "--json leaves" : "There is"} no terminal to ask on: re-run with --consent (a generic --yes or -y never starts syncing).\n${trackUsage("connect")}`,
      );
    }
    if (!(await confirm(already ? "Type yes to agree to this: " : "Type yes to start syncing this project: "))) {
      console.error(already ? "Nothing was changed: this project keeps syncing as before, without the operating system family." : "Aborted. Nothing was uploaded and no credential was stored.");
      return;
    }
  }
  if (already) {
    setSyncMode(root);
    return reportAlready(SYNC_CONSENT_VERSION);
  }

  // A queue still holding events for another account's connection is not handed to this one.
  const refuseMismatch = (account: string | null) => {
    if (priorAccount && account && priorAccount !== account && projectId && before?.mode === "sync" && pendingCount(projectId) > 0 && !discard) {
      throw new UsageError(
        `This project's unsent activity is bound to account ${sanitizeForTerminal(priorAccount, 80)}, not ${sanitizeForTerminal(account, 80)}, and is not uploaded to a different account. ` +
          `Run \`ahood track connect --discard-queued\` to drop that backlog and connect as ${sanitizeForTerminal(account, 80)}, or log in as ${sanitizeForTerminal(priorAccount, 80)}.`,
      );
    }
  };
  refuseMismatch(loginName);

  if (!(await serverHasUploadRoute(apiUrl))) {
    throw new ApiError(404, "Tracking is unavailable on this server: it has no activity upload yet. Local tracking still works (`ahood track enable --local`); nothing was uploaded and no credential was stored.");
  }

  const token = await deviceFlow({ purpose: "tracker", log: say, retryCommand: "ahood track connect" });
  const account = await tokenAccount(apiUrl, token);
  try {
    refuseMismatch(account);
  } catch (error) {
    say("The credential just approved was not stored. It stays listed as \"Tracker\" among your tokens on ahood.dev; revoke it there.");
    throw error;
  }

  // Agreement recorded; from here the project is a syncing one.
  const { consent: enabled } = enableProject(root);
  const wasSync = before?.mode === "sync";
  abandonInflight(enabled.project_id);
  if (priorAccount && account && priorAccount !== account && discard) discardPending(enabled.project_id, "account_changed");
  else if (!wasSync) keepLocalOnly(enabled.project_id);
  writeConnection({ version: 1, project_id: enabled.project_id, token, api_url: apiUrl, account, created_at: new Date().toISOString() });
  updateSyncState(enabled.project_id, (s) => {
    s.account = account;
    s.connections = {};
    s.halted = null;
    s.server_paused = null;
    s.failures = 0;
    s.next_attempt_at = null;
    s.last_error = null;
  });
  const synced = setSyncMode(root);
  if (!synced) {
    deleteConnection(enabled.project_id);
    throw new Error("Could not record the sync consent for this project; no credential was kept.");
  }

  const doc = {
    connected: true,
    already_connected: false,
    mode: "sync",
    project_id: enabled.project_id,
    root,
    destination: { api_url: apiUrl, account },
    device: { hostname: hostname(), platform: platform() },
    fields,
    upload_fields: context,
    sync_consent_version: SYNC_CONSENT_VERSION,
    recorded_before_connect: "stays local",
  };
  if (json) printJson(doc);
  else
    console.log(
      `Syncing is on for ${sanitizeForTerminal(root, 300)} -> ${account ? `account ${sanitizeForTerminal(account, 80)}` : "your account"} at ${apiUrl}. ` +
        `Activity recorded from now on is uploaded by a background worker that starts with the next event; what was recorded before stays on this machine. ` +
        "`ahood track status` shows progress, `ahood track pause` stops it at once, `ahood track disable` removes the credential.",
    );
}
