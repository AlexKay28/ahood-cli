import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { credentialsDir } from "../credentials.js";
import { flagValue, unrecognizedArgs } from "../flags.js";
import { UsageError } from "../usage-error.js";
import { usageLine } from "../help.js";
import { sanitizeForTerminal } from "../terminal-safe.js";

const clean = (text: string) => sanitizeForTerminal(text, 500);
import { reportQueued, writeOrQueue } from "../task-queue.js";
import { createTask } from "./task.js";

// Read from help.ts, the entry --help renders (ahood-cli#250/#280).
export const IMPORT_USAGE = usageLine("task", "import");

// One source item becomes one atomic task; nothing is nested. `marker` is the
// idempotency key written into the task body and into the local ledger.
export type ImportItem = { marker: string; title: string; body: string; tags: string[]; status: "open" | "in_progress" | "done" };

export type GhRunner = (args: string[]) => string;
const defaultGh: GhRunner = (args) => execFileSync("gh", args, { encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 });

const markerLine = (marker: string) => `Imported from ${marker}`;
const withMarker = (body: string, marker: string, extra = "") =>
  [body.trim(), extra, markerLine(marker)].filter(Boolean).join("\n\n");
const tagsOf = (labels: unknown): string[] =>
  (Array.isArray(labels) ? labels : [])
    .map((l) => (typeof l === "string" ? l : (l as { name?: string } | null)?.name ?? ""))
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
const str = (v: unknown) => (typeof v === "string" ? v : "");

// Claude Code Tasks: ~/.claude/tasks/<list-id>/<n>.json
export function parseClaude(listArg: string | undefined, includeDone: boolean, claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")): ImportItem[] {
  const root = join(claudeHome, "tasks");
  let dir: string;
  if (listArg) {
    dir = existsSync(listArg) && statSync(listArg).isDirectory() ? resolve(listArg) : join(root, listArg);
  } else {
    const lists = existsSync(root)
      ? readdirSync(root).map((n) => join(root, n)).filter((p) => statSync(p).isDirectory())
      : [];
    if (lists.length === 0) throw new UsageError(`No Claude Code task lists found under ${root}. Pass --list <dir|id>.`);
    dir = lists.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new UsageError(`Claude task list not found: ${dir}`);
  const listId = dir.split("/").filter(Boolean).pop()!;
  const items: ImportItem[] = [];
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort((a, b) => parseInt(a) - parseInt(b));
  for (const file of files) {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(readFileSync(join(dir, file), "utf-8"));
    } catch {
      continue;
    }
    const title = str(raw.subject).trim();
    if (!title) continue;
    const status = raw.status === "completed" ? "done" : raw.status === "in_progress" ? "in_progress" : "open";
    if (status === "done" && !includeDone) continue;
    const marker = `claude:${listId}/${str(raw.id) || file.replace(/\.json$/, "")}`;
    items.push({ marker, title, body: withMarker(str(raw.description), marker), tags: [], status });
  }
  return items;
}

// Beads: .beads/issues.jsonl, one issue per line.
export function parseBeads(path: string, includeDone: boolean): ImportItem[] {
  if (!existsSync(path)) throw new UsageError(`Beads file not found: ${path}. Pass --path <issues.jsonl>.`);
  const items: ImportItem[] = [];
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const title = str(raw.title).trim();
    if (!title || !raw.id) continue;
    const status = raw.status === "closed" ? "done" : raw.status === "in_progress" ? "in_progress" : "open";
    if (status === "done" && !includeDone) continue;
    const marker = `beads:${str(raw.id)}`;
    items.push({ marker, title, body: withMarker(str(raw.description), marker), tags: tagsOf(raw.labels), status });
  }
  return items;
}

// GitHub: open issues through the `gh` CLI. One-way only.
export function parseGithub(repo: string | undefined, label: string | undefined, gh: GhRunner): ImportItem[] {
  const args = ["issue", "list", "--json", "number,title,body,labels,url", "--state", "open", "--limit", "200"];
  if (repo) args.push("--repo", repo);
  if (label) args.push("--label", label);
  let out: string;
  try {
    out = gh(args);
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    throw new UsageError(
      missing ? "The `gh` CLI is required for --from github (https://cli.github.com) and was not found on PATH." : `gh issue list failed: ${error instanceof Error ? error.message : error}`,
    );
  }
  const issues = JSON.parse(out) as Record<string, unknown>[];
  return issues.map((i) => {
    const url = str(i.url);
    const slug = /github\.com\/([^/]+\/[^/]+)\/issues\//.exec(url)?.[1] ?? repo ?? "";
    const marker = `github:${slug}#${i.number}`;
    return { marker, title: str(i.title).trim(), body: withMarker(str(i.body), marker, url ? `Issue: ${url}` : ""), tags: tagsOf(i.labels), status: "open" as const };
  }).filter((i) => i.title);
}

// Idempotency: a local ledger of markers already imported. A task expires 7 days
// after its last change, so an entry older than that no longer blocks a re-import.
const LEDGER_TTL_MS = 7 * 24 * 3600 * 1000;
const ledgerPath = () => join(credentialsDir(), "task-imported.json");
function readLedger(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(ledgerPath(), "utf-8"));
  } catch {
    return {};
  }
}
function writeLedger(ledger: Record<string, string>): void {
  mkdirSync(credentialsDir(), { recursive: true, mode: 0o700 });
  writeFileSync(ledgerPath(), JSON.stringify(ledger, null, 2), { mode: 0o600 });
}

export async function importTasks(args: string[], deps: { gh?: GhRunner; now?: () => number } = {}): Promise<void> {
  const flags = ["--from", "--list", "--path", "--repo", "--label"];
  const bools = ["--include-done", "--dry-run", "--json"];
  const extra = unrecognizedArgs(args, bools, flags)[0];
  if (extra !== undefined) throw new UsageError(`${extra.startsWith("--") ? "Unknown flag" : "Unexpected argument"}: ${extra}\n${IMPORT_USAGE}`);
  const from = flagValue(args, "--from");
  const includeDone = args.includes("--include-done");
  const dryRun = args.includes("--dry-run");
  const json = args.includes("--json");

  let items: ImportItem[];
  if (from === "claude") items = parseClaude(flagValue(args, "--list"), includeDone);
  else if (from === "beads") items = parseBeads(flagValue(args, "--path") ?? ".beads/issues.jsonl", includeDone);
  else if (from === "github") items = parseGithub(flagValue(args, "--repo"), flagValue(args, "--label"), deps.gh ?? defaultGh);
  else throw new UsageError(`--from must be claude, beads or github.\n${IMPORT_USAGE}`);

  const now = (deps.now ?? Date.now)();
  const ledger = readLedger();
  const fresh = (marker: string) => ledger[marker] !== undefined && now - Date.parse(ledger[marker]) < LEDGER_TTL_MS;
  const created: { marker: string; id: string }[] = [];
  const skipped: string[] = [];
  const planned: string[] = [];

  for (const item of items) {
    if (fresh(item.marker)) {
      skipped.push(item.marker);
      continue;
    }
    if (dryRun) {
      planned.push(item.marker);
      // Issue titles and labels are third-party text (ahood-cli#253): sanitized for the terminal.
      if (!json) console.log(`would create [${item.status}] ${clean(item.title)}${item.tags.length ? ` (${item.tags.map((t) => clean(t)).join(", ")})` : ""} <- ${clean(item.marker)}`);
      continue;
    }
    const body: Record<string, unknown> = { title: item.title, body: item.body };
    if (item.tags.length > 0) body.tags = item.tags;
    const outcome = await createTask(body);
    const id = outcome.queued ? outcome.id : outcome.created.id;
    if (item.status === "in_progress") await followUp(id, "PATCH", "", { status: "in_progress" });
    if (item.status === "done") await followUp(id, "POST", "/close", { outcome: "done" });
    ledger[item.marker] = new Date(now).toISOString();
    writeLedger(ledger);
    created.push({ marker: item.marker, id });
    if (!json) console.log(`${clean(id)} ${clean(item.title)} <- ${clean(item.marker)}`);
  }

  if (json) console.log(JSON.stringify({ dry_run: dryRun, would_create: planned, created, skipped }));
  else console.log(`${dryRun ? `Would create ${planned.length}` : `Created ${created.length}`}, skipped ${skipped.length} already imported.`);
}

async function followUp(id: string, method: string, suffix: string, body: unknown): Promise<void> {
  const outcome = await writeOrQueue(method, `/api/v1/tasks/${encodeURIComponent(id)}${suffix}`, body);
  if (outcome.queued) reportQueued(outcome);
}
