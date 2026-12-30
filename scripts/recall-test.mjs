#!/usr/bin/env node
// The owner's test of recall (ahood#2133, docs/recall-test.md). A throwaway tool: it is not in the npm package and the CLI
// does not know it. It turns ONE project's Claude Code transcripts into the entries recall's hooks would have written,
// using only the fields a hook is given, and searches them. Nothing is sent anywhere and nothing is captured.
//
//   node scripts/recall-test.mjs convert <project folder> <new output folder> [--transcripts <folder>]
//   node scripts/recall-test.mjs search <output folder> "<words>"
//   node scripts/recall-test.mjs show <output folder> <turn id>
//   node scripts/recall-test.mjs --delete <output folder>
//
// `convert` prints counts and never content. The output is private text: the folder is 0700, its files 0600.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
if (!existsSync(path.join(DIST, "recall", "capture.js"))) {
  console.error("dist/ is missing: run `npm run build` first.");
  process.exit(1);
}
const load = (file) => import(pathToFileURL(path.join(DIST, file)).href);
const { captureHook } = await load("recall/capture.js");
const { turnsOf } = await load("recall/turns.js");
const { search } = await load("recall/search.js");
const { freshnessOf } = await load("recall/freshness.js");
const { renderSearch, renderTurn } = await load("recall/render.js");
const { nearestGitRoot, resolveProjectRoot } = await load("tracker/consent-read.js");

const MARKER = "recall-test.json";
const KIND = "ahood-recall-test";
const HASH_LIMIT = 1024 * 1024;

class Refused extends Error {}

const git = (root, ...args) => {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return "";
  }
};

// --- convert ------------------------------------------------------------------------------

/** Claude Code's folder name for a working directory. */
const folderOf = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, "-");

/** The transcripts that can belong to the project: only these folders are opened. */
function transcriptFiles(root, home) {
  const worktrees = git(root, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
  const names = [...new Set([root, ...worktrees])].map(folderOf);
  if (!existsSync(home)) return [];
  return readdirSync(home, { withFileTypes: true })
    .filter((d) => d.isDirectory() && names.some((n) => d.name === n || d.name.startsWith(`${n}-`)))
    .flatMap((d) => readdirSync(path.join(home, d.name), { withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith(".jsonl")).map((f) => path.join(home, d.name, f.name)))
    .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
}

/** Whether a session in `cwd` is one of this project; a folder of that name prefix may be another project's. */
function belongsTo(root) {
  const known = new Map();
  return (cwd) => {
    if (typeof cwd !== "string") return false;
    if (!known.has(cwd)) known.set(cwd, existsSync(cwd) ? resolveProjectRoot(realpathSync(cwd)) === root : cwd.startsWith(root + path.sep));
    return known.get(cwd);
  };
}

const NOT_A_PROMPT = /^\s*(?:<(?:command-|local-command|bash-|task-notification|system-reminder)|\[Request interrupted|Caveat:)/;
const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n") : "");

/** One transcript as the hook inputs Claude Code would have given, in order: `emit(input, time, branch)`. */
async function replay(file, belongs, emit) {
  let turn = null;
  let last = { message: null, text: "", at: null, cwd: null };
  const tools = new Map();
  const session = path.basename(file, ".jsonl");
  const base = (rec) => ({ session_id: session, prompt_id: turn, cwd: rec.cwd });
  const stop = () => {
    if (turn && last.text.trim() !== "") emit({ ...base(last), hook_event_name: "Stop", last_assistant_message: last.text }, last.at);
    last = { message: null, text: "", at: null, cwd: null };
  };
  for await (const line of createInterface({ input: createReadStream(file, "utf-8"), crlfDelay: Infinity })) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec === null || typeof rec !== "object" || (rec.type !== "user" && rec.type !== "assistant")) continue;
    if (rec.isSidechain || rec.isMeta || rec.isCompactSummary || rec.isVisibleInTranscriptOnly || rec.isApiErrorMessage || !belongs(rec.cwd) || Number.isNaN(Date.parse(rec.timestamp))) continue;
    const content = rec.message?.content;
    const blocks = Array.isArray(content) ? content : [];
    if (rec.type === "assistant") {
      if (rec.message?.id !== last.message) last = { message: rec.message?.id, text: "", at: null, cwd: null };
      const text = textOf(content);
      if (text) last = { message: last.message, text: last.text ? `${last.text}\n${text}` : text, at: rec.timestamp, cwd: rec.cwd };
      for (const b of blocks) {
        if (b?.type !== "tool_use") continue;
        tools.set(b.id, { name: b.name, input: b.input });
        last = { ...last, text: "" }; // what was said before a tool call is not the last message
      }
      continue;
    }
    const results = blocks.filter((b) => b?.type === "tool_result");
    for (const r of results) {
      const tool = tools.get(r.tool_use_id);
      tools.delete(r.tool_use_id);
      if (!tool || !turn) continue;
      const common = { ...base(rec), tool_name: tool.name, tool_input: tool.input, tool_use_id: r.tool_use_id };
      const interrupted = rec.toolUseResult?.interrupted === true;
      if (r.is_error) emit({ ...common, hook_event_name: "PostToolUseFailure", error: textOf(r.content), is_interrupt: interrupted }, rec.timestamp);
      else emit({ ...common, hook_event_name: "PostToolUse", is_interrupt: interrupted, tool_response: { backgroundTaskId: rec.toolUseResult?.backgroundTaskId } }, rec.timestamp);
    }
    const prompt = textOf(content);
    if (results.length > 0 || prompt.trim() === "" || NOT_A_PROMPT.test(prompt)) continue;
    stop();
    turn = typeof rec.promptId === "string" ? rec.promptId : rec.uuid;
    emit({ ...base(rec), hook_event_name: "UserPromptSubmit", prompt }, rec.timestamp, rec.gitBranch);
  }
  stop();
}

/** Short names for ids, never the same one twice. */
function shortener(prefix) {
  const names = new Map();
  const taken = new Set();
  return (id) => {
    if (!names.has(id)) {
      const hash = createHash("sha256").update(id).digest("hex");
      let n = 8;
      while (taken.has(hash.slice(0, n))) n++;
      taken.add(hash.slice(0, n));
      names.set(id, prefix + hash.slice(0, n));
    }
    return names.get(id);
  };
}

async function convert(projectArg, outArg, transcripts) {
  if (!existsSync(projectArg) || !statSync(projectArg).isDirectory()) throw new Refused("The project folder does not exist.");
  const root = resolveProjectRoot(realpathSync(projectArg));
  const out = path.resolve(outArg);
  if (lstatSync(out, { throwIfNoEntry: false })) throw new Refused("The output folder exists already. Name a new one, or delete it with --delete.");
  const parent = path.dirname(out);
  if (!existsSync(parent)) throw new Refused("The folder that is to hold the output folder does not exist.");
  if (existsSync(path.join(nearestGitRoot(realpathSync(parent)), ".git"))) throw new Refused("The output folder is inside a git repository, where private text could be committed. Name one outside.");

  const files = transcriptFiles(root, transcripts);
  const belongs = belongsTo(root);
  const sessionName = shortener("s_");
  const turnName = shortener("r_");
  const owner = new Map(); // a resumed session repeats old turns in a new file: a turn belongs to the first
  const count = { sessions: 0, turns: 0, entries: 0, masked: 0, bytes: 0 };
  let oldest = Infinity;
  mkdirSync(out, { mode: 0o700 });
  try {
    writeFileSync(path.join(out, MARKER), `${JSON.stringify({ kind: KIND, version: 1, root })}\n`, { flag: "wx", mode: 0o600 });
    mkdirSync(path.join(out, "sessions"), { mode: 0o700 });
    for (const file of files) {
      const name = sessionName(file);
      let fd;
      const seen = new Set();
      try {
        await replay(file, belongs, (input, at, branch) => {
          if (!owner.has(input.prompt_id)) owner.set(input.prompt_id, file);
          if (owner.get(input.prompt_id) !== file) return;
          const entry = captureHook({ ...input, prompt_id: turnName(input.prompt_id) }, { now: new Date(at), root, ...(typeof branch === "string" && branch !== "HEAD" && { branch }) });
          if (!entry) return;
          const line = `${JSON.stringify(entry)}\n`;
          fd ??= openSync(path.join(out, "sessions", `${name}.jsonl`), "wx", 0o600);
          writeSync(fd, line);
          seen.add(entry.turn);
          count.entries++;
          count.bytes += Buffer.byteLength(line);
          count.masked += line.split("[removed]").length - 1;
          oldest = Math.min(oldest, Date.parse(at));
        });
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      if (fd !== undefined) count.sessions++;
      count.turns += seen.size;
    }
  } catch (error) {
    rmSync(out, { recursive: true, force: true });
    throw error;
  }
  if (count.entries === 0) {
    rmSync(out, { recursive: true, force: true });
    throw new Refused(`No transcript of this project was found (${files.length} file(s) looked at). Nothing was written.`);
  }
  console.log(`Transcripts: ${files.length}   Sessions: ${count.sessions}   Turns: ${count.turns}   Entries: ${count.entries}`);
  console.log(`Values removed by masking: ${count.masked}   Size: ${Math.ceil(count.bytes / 1024)} KB   Oldest: ${Math.floor((Date.now() - oldest) / 86_400_000)} day(s) ago`);
  console.log("The output is private text, and masking can miss a secret. Delete it with --delete when the test is done.");
}

// --- reading it back ----------------------------------------------------------------------

/** The marker of an output folder made by `convert`; refuses anything else. */
function openOutput(dir) {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  let marker = null;
  try {
    if (stat?.isDirectory()) marker = JSON.parse(readFileSync(path.join(dir, MARKER), "utf-8"));
  } catch {
    // not ours
  }
  if (marker?.kind !== KIND) throw new Refused("This is not an output folder of `convert`.");
  return marker;
}

function readTurns(dir) {
  const folder = path.join(dir, "sessions");
  return readdirSync(folder).filter((f) => f.endsWith(".jsonl")).flatMap((f) => turnsOf(f.slice(0, -6), readFileSync(path.join(folder, f), "utf-8")));
}

function today(root) {
  const commit = git(root, "rev-parse", "HEAD");
  const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD");
  return {
    root,
    ...(commit && { commit }),
    ...(branch && branch !== "HEAD" && { branch }),
    look(file) {
      const stat = statSync(file, { throwIfNoEntry: false });
      if (!stat) return null;
      if (!stat.isFile() || stat.size > HASH_LIMIT || !file.startsWith(root + path.sep)) return {};
      try {
        return { h: createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12) };
      } catch {
        return {};
      }
    },
  };
}

function runSearch(dir, words) {
  const { root } = openOutput(dir);
  const started = performance.now();
  const turns = readTurns(dir);
  const hits = search(turns, words, new Date());
  const ms = Math.round(performance.now() - started);
  const now = today(root);
  process.stdout.write(renderSearch(hits.map(({ turn }) => ({ turn, freshness: freshnessOf(turn, now) })), new Date()));
  console.error(`(${turns.length} turns in ${ms} ms)`);
}

function show(dir, id) {
  const { root } = openOutput(dir);
  const turn = readTurns(dir).find((t) => t.id === id);
  if (!turn) throw new Refused("There is no turn with this id.");
  process.stdout.write(renderTurn({ turn, freshness: freshnessOf(turn, today(root)) }, new Date()));
}

function remove(dir) {
  openOutput(dir);
  const strange = readdirSync(dir).filter((n) => n !== MARKER && n !== "sessions");
  if (strange.length > 0) throw new Refused(`The folder also holds ${strange.length} file(s) that \`convert\` did not write. Nothing was deleted.`);
  rmSync(dir, { recursive: true });
  console.log("Deleted.");
}

// --- arguments ----------------------------------------------------------------------------

const USAGE = `Usage:
  node scripts/recall-test.mjs convert <project folder> <new output folder> [--transcripts <folder>]
  node scripts/recall-test.mjs search <output folder> "<words>"
  node scripts/recall-test.mjs show <output folder> <turn id>
  node scripts/recall-test.mjs --delete <output folder>`;

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "convert" && (args.length === 2 || (args.length === 4 && args[2] === "--transcripts"))) {
    await convert(args[0], args[1], args[3] ?? path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "projects"));
  } else if (command === "search" && args.length >= 2) runSearch(path.resolve(args[0]), args.slice(1).join(" "));
  else if (command === "show" && args.length === 2) show(path.resolve(args[0]), args[1]);
  else if (command === "--delete" && args.length === 1) remove(path.resolve(args[0]));
  else {
    console.error(USAGE);
    process.exitCode = 2;
  }
} catch (error) {
  // Of an unexpected error only its kind: a message can quote what was being read.
  console.error(error instanceof Refused ? error.message : `Failed (${error?.code ?? error?.name ?? "error"}). Nothing of the output was kept.`);
  process.exitCode = 1;
}
