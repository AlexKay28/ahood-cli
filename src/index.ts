#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { login } from "./commands/login.js";
import { logout } from "./commands/logout.js";
import { whoami } from "./commands/whoami.js";
import { search } from "./commands/search.js";
import { add } from "./commands/add.js";
import { update } from "./commands/update.js";
import { remove } from "./commands/remove.js";
import { publish } from "./commands/publish.js";
import { token } from "./commands/token.js";
import { edit } from "./commands/edit.js";
import { unpublish } from "./commands/unpublish.js";
import { listSkills } from "./commands/list.js";
import { star, unstar } from "./commands/star.js";
import { vote } from "./commands/vote.js";
import { share, unshare } from "./commands/share.js";
import { view } from "./commands/view.js";
import { read } from "./commands/read.js";
import { versions } from "./commands/versions.js";
import { diff } from "./commands/diff.js";
import { completion } from "./commands/completion.js";
import { status } from "./commands/status.js";
import { sync } from "./commands/sync.js";
import { pin, unpin } from "./commands/pin.js";
import { review } from "./commands/review.js";
import { evolution } from "./commands/evolution.js";
import { find } from "./commands/find.js";
import { stats } from "./commands/stats.js";
import { feedback } from "./commands/feedback.js";
import { track } from "./commands/track.js";
import { activity } from "./commands/activity.js";
import { setup } from "./setup/setup-command.js";
import { doctor } from "./setup/doctor-command.js";
import { CLI_KINDS, extractKindFlag, isCliKind, resolveScope, type CliKind, type KindScope } from "./kinds.js";
import { INSTALL_VERBS, isInstalledKind, KINDS } from "./kind-info.js";
import { promptGet } from "./commands/prompt-get.js";
import { findProjectGuides } from "./commands/project-guides.js";
import { UsageError } from "./usage-error.js";
import { init } from "./commands/init.js";
import {
  createGroup,
  listGroups,
  groupMembers,
  inviteLink,
  joinGroup,
  removeMember,
  leaveGroup,
  deleteGroup,
} from "./commands/group.js";
import {
  createSnap,
  listSnaps,
  searchSnaps,
  showSnap,
  removeSnap,
  shareSnap,
  unshareSnap,
  tagsSnap,
  SNAP_CREATE_FLAGS,
} from "./commands/snap.js";
import { newTask, listTasks, showTask, noteTask, checkTask, addItemTask, startTask, doneTask, dropTask, syncTasks } from "./commands/task.js";
import { importTasks } from "./commands/task-import.js";
import { formatHelp, formatKindHelp, formatGroupHelp, formatSnapHelp, formatTaskHelp, formatCommandHelp, findCommandHelp } from "./help.js";
import { ApiError } from "./http.js";
import { exitCodeFor } from "./exit-code.js";
import { jsonError, jsonRequested, printJson } from "./json-output.js";
import { CLI_NAME, CLI_VERSION } from "./version.js";
import { maybeNotifyUpdate, performRefresh, REFRESH_COMMAND } from "./update-notifier.js";
import { runWorkerMain, WORKER_COMMAND } from "./tracker/worker.js";

// Every registry verb, reached as `ahood <noun> <verb>` for every registry
// noun (skill, agent, mcp, doc, project, loop, prompt) -- one handler per verb shared by
// every noun
// (see dispatchRegistry() below), never a copy per kind. "show" is an alias
// for "view" (issue #30). A handler gets a second, KindScope argument only
// when the verb runs kind-scoped; the legacy `ahood skill <verb>` call is
// exactly `handler(args)`, as it was before ahood-cli#172.
type RegistryHandler = (args: string[], scope?: KindScope) => Promise<void>;

const SKILL_COMMANDS: Record<string, RegistryHandler> = {
  search,
  view,
  show: view,
  read,
  versions,
  diff,
  list: listSkills,
  add,
  update,
  // A discoverable name for what `update --dry-run` already does (ahood-cli#91)
  // -- forces --dry-run regardless of what the caller passes, so `outdated`
  // can never accidentally move a pin forward. Reuses update()'s existing
  // "no targets = every installed skill, explicit targets = just those"
  // behavior as-is; no new logic.
  outdated: (args, scope) => (scope ? update([...args, "--dry-run"], scope) : update([...args, "--dry-run"])),
  remove,
  edit,
  unpublish,
  star,
  unstar,
  vote,
  share,
  unshare,
  init,
  publish,
};

// ahood#995: the legacy, cross-kind `ahood skill update` and `ahood skill
// outdated` (deprecated in ahood#990) are gone -- the top-level commands that
// replaced them cover every project on this machine. The handlers stay in
// SKILL_COMMANDS for the kind-scoped verbs (`ahood agent update`, `ahood mcp
// outdated`, ...), which are not deprecated; only the `skill` noun refuses
// them, naming the replacement.
const REMOVED_SKILL_VERBS = new Map<string, string>([
  ["update", "ahood sync"],
  ["outdated", "ahood status"],
]);

function removedSkillVerbHint(verb: string): string | undefined {
  const replacement = REMOVED_SKILL_VERBS.get(verb);
  return replacement && `\`ahood skill ${verb}\` was removed -- use \`${replacement}\`, which covers every project on this machine.`;
}

// Verbs only one kind has, on top of SKILL_COMMANDS: `ahood prompt get`
// (ahood-cli#206), which fills a prompt and prints it -- the verb that
// replaces add/update/outdated/remove for a kind that is never installed.
// Not reachable as `ahood skill get` or under any other noun.
const KIND_VERBS: Partial<Record<CliKind, Record<string, RegistryHandler>>> = {
  prompt: { get: promptGet },
};

// Every group-entity verb, reached only as `ahood group <verb>` -- see
// dispatchGroup() below. Named GROUP_VERBS (not GROUP_COMMANDS) specifically
// to avoid colliding with the pre-existing GROUP_COMMANDS Set below, which
// means something unrelated ("entities that own their own sub-dispatch").
const GROUP_VERBS: Record<string, (args: string[]) => Promise<void>> = {
  create: createGroup,
  list: listGroups,
  members: groupMembers,
  "invite-link": inviteLink,
  join: joinGroup,
  "remove-member": removeMember,
  leave: leaveGroup,
  delete: deleteGroup,
};

// Every snap-entity verb, reached only as `ahood snap <verb>` -- see
// dispatchSnap() below. Mirrors GROUP_VERBS above exactly; a snap is a pure
// API-client entity like a group, with no local filesystem footprint.
const SNAP_VERBS: Record<string, (args: string[]) => Promise<void>> = {
  create: createSnap,
  list: listSnaps,
  search: searchSnaps,
  show: showSnap,
  remove: removeSnap,
  share: shareSnap,
  unshare: unshareSnap,
  tags: tagsSnap,
};

// Every task-entity verb, reached only as `ahood task <verb>` (ahood#1991).
// A pure API-client entity like snap, so it mirrors SNAP_VERBS.
const TASK_VERBS: Record<string, (args: string[]) => Promise<void>> = {
  new: newTask,
  ls: listTasks,
  show: showTask,
  note: noteTask,
  check: checkTask,
  "add-item": addItemTask,
  start: startTask,
  done: doneTask,
  drop: dropTask,
  sync: syncTasks,
  import: (args) => importTasks(args),
};

// Top level is now just account/auth-scoped commands (not entity-specific --
// same reasoning `gh auth login` isn't `gh account login`) plus the `skill`,
// `group`, and `snap` entity groups. Future entities get their own entry
// here alongside these.
const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
  login,
  logout,
  whoami,
  token,
  completion,
  // ahood#979: the user-level install record (~/.ahood/installed.json) and
  // the owner's evolution review queue. Top-level, not under a kind noun:
  // they span every kind and every project at once.
  status,
  sync,
  pin,
  unpin,
  review,
  evolution,
  // ahood#1019: the discovery and owner verbs the /ahood plugin commands call.
  // `find` is `skill search` across kinds with --kind/--sort (one request,
  // search.ts); `try` IS `ahood skill read` (the legacy, any-kind handler,
  // unchanged) under the name the plugin uses; `stats` is the owner's numbers.
  find,
  try: (args) => read(args, undefined, "try"),
  stats,
  // ahood#1673: product feedback to the ahood team (works logged out).
  feedback,
  // ahood#2139: local-only activity tracking -- consent and control (`track`)
  // and the local overview of what it kept (`activity`). Off until enabled.
  track,
  activity,
  // ahood#980: wire ahood into Claude Code / Codex / opencode, and check it.
  setup,
  doctor,
  mcp: dispatchMcp,
  skill: dispatchSkill,
  agent: dispatchAgent,
  doc: dispatchDoc,
  project: dispatchProject,
  loop: dispatchLoop,
  prompt: dispatchPrompt,
  group: dispatchGroup,
  snap: dispatchSnap,
  task: dispatchTask,
};

// Commands whose handler owns its own --help handling (at both the group
// level, e.g. `ahood skill --help` / `ahood group --help`, and the per-verb
// level, e.g. `ahood skill add --help` / `ahood group create --help`)
// instead of the generic top-level interception in main(). Despite the
// name, this Set has nothing to do with the "Groups" feature -- "group"
// here just means "a command that owns its own sub-verb dispatch", the same
// sense "skill" already used before "group" (the entity) existed. "snap"
// joins this set for the exact same reason (ahood-cli#107).
// Every registry noun joins it (ahood-cli#172), taken from the kind table so
// a new kind (doc #182, project #185, loop ahood#858, prompt #206) needs no edit here.
const GROUP_COMMANDS = new Set<string>([...CLI_KINDS, "group", "snap", "task"]);

function levenshtein(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

function closestOf(input: string, candidates: string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const name of candidates) {
    const distance = levenshtein(input, name);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = name;
    }
  }
  return bestDistance <= 2 ? best : undefined;
}

// An unknown command or verb exits before any handler runs, so main()'s catch
// never sees it -- but under --json it owes stdout the same failure document
// as every other error (ahood-cli#251).
function exitUnknown(lines: string[], args: string[]): never {
  for (const line of lines) console.error(line);
  if (jsonRequested(args)) printJson(jsonError(lines.join("\n"), 2));
  process.exit(2);
}

function closestCommand(input: string): string | undefined {
  return closestOf(input, Object.keys(COMMANDS));
}

// Plural alias (ahood-cli#190): `ahood skills`, `ahood agents`, `ahood mcps`,
// `ahood docs`, `ahood projects`, `ahood loops`, `ahood prompts` dispatch exactly as the
// singular kind would. A straight trailing-`s` strip-and-match
// against the KINDS registry is enough -- every current and planned kind
// pluralizes this way, and no COMMANDS key is a kind name plus "s" (checked in index.test.ts), so a
// real top-level command can never be shadowed by this (`status` ends in "s"
// but "statu" is no kind, and a real command is matched first anyway). Scoped to CLI_KINDS
// only, not "group"/"snap" (those are separate entities, not kinds).
function pluralKindAlias(word: string): CliKind | undefined {
  if (!word.endsWith("s")) return undefined;
  const singular = word.slice(0, -1);
  return isCliKind(singular) ? singular : undefined;
}

function closestSkillCommand(input: string): string | undefined {
  return closestOf(
    input,
    Object.keys(SKILL_COMMANDS).filter((verb) => !REMOVED_SKILL_VERBS.has(verb)),
  );
}

function closestGroupVerb(input: string): string | undefined {
  return closestOf(input, Object.keys(GROUP_VERBS));
}

function closestSnapVerb(input: string): string | undefined {
  return closestOf(input, Object.keys(SNAP_VERBS));
}

function closestTaskVerb(input: string): string | undefined {
  return closestOf(input, Object.keys(TASK_VERBS));
}

// `ahood <noun> <verb> [...]` for every registry noun (kind-info.ts KINDS) --
// owns its own help handling at both the noun level (`ahood agent` /
// `ahood agent --help`) and the per-verb level (`ahood agent <verb> --help`),
// since neither should fall through to main()'s generic top-level --help
// interception (see GROUP_COMMANDS).
//
// Scope (ahood-cli#172): `--kind <k|all>` is consumed here, never by a
// handler, and resolved by resolveScope(): agent/mcp are strict for their own
// kind (a contradictory --kind is a usage error), while skill stays legacy
// cross-kind unless --kind narrows it. `ahood skill publish` is the one
// exception: its --kind has always been publish's own "what kind of artifact
// is this folder" flag, so it is passed through untouched.
async function dispatchRegistry(noun: CliKind, args: string[]): Promise<void> {
  const [sub, ...rest] = args;

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(formatKindHelp(noun));
    return;
  }

  const kindVerbs = KIND_VERBS[noun] ?? {};
  const removedHint = noun === "skill" ? removedSkillVerbHint(sub) : undefined;
  const handler = removedHint ? undefined : (kindVerbs[sub] ?? SKILL_COMMANDS[sub]);
  if (!handler) {
    const known = [...Object.keys(kindVerbs), ...Object.keys(SKILL_COMMANDS)].filter(
      (verb) => noun !== "skill" || !REMOVED_SKILL_VERBS.has(verb),
    );
    const suggestion = removedHint ? undefined : closestOf(sub, known);
    exitUnknown(
      [
        `Unknown ${noun} command: ${sub}`,
        ...(removedHint ? [removedHint] : suggestion ? [`Did you mean '${suggestion}'?`] : []),
        `Run \`ahood ${noun} --help\` for a list of commands.`,
      ],
      rest,
    );
  }

  if (rest.includes("--help") || rest.includes("-h")) {
    const entry = findCommandHelp(noun, sub);
    console.log(entry ? formatCommandHelp(entry) : formatKindHelp(noun));
    return;
  }

  if (noun === "skill" && sub === "publish") {
    await handler(rest);
    return;
  }

  // A kind-only verb takes its args untouched: `ahood prompt get`'s
  // `--<key> value` inputs may include one named `kind`.
  if (kindVerbs[sub]) {
    await handler(rest, { noun, kind: noun });
    return;
  }

  const { kind, rest: handlerArgs } = extractKindFlag(rest);
  const scope = resolveScope(noun, kind);
  // A kind that is never installed (prompt, ahood-cli#206) has nothing to
  // add, pin, update or remove: refused before any request, whichever noun
  // reached it (`ahood prompt add`, `ahood skill add --kind prompt`).
  if (scope.kind !== "all" && !isInstalledKind(scope.kind) && (INSTALL_VERBS as readonly string[]).includes(sub)) {
    const { label, placeholder } = KINDS[scope.kind];
    throw new UsageError(
      `${label[0].toUpperCase()}${label.slice(1)}s are never installed, so there is nothing to ${sub}. ` +
        `Use \`ahood ${scope.kind} get <owner>/${placeholder} [--<key> <value> ...]\` to fill one in and print it.`,
    );
  }
  if (scope.kind === "all") {
    // Legacy: the exact pre-#172 call, minus an explicit `--kind all`.
    await handler(kind === undefined ? rest : handlerArgs);
    return;
  }
  await handler(handlerArgs, scope);
}

async function dispatchSkill(args: string[]): Promise<void> {
  await dispatchRegistry("skill", args);
}

async function dispatchAgent(args: string[]): Promise<void> {
  await dispatchRegistry("agent", args);
}

async function dispatchDoc(args: string[]): Promise<void> {
  await dispatchRegistry("doc", args);
}

// `ahood loop` (ahood-cli, ahood#858): a loop is portable across
// repositories (unlike `project`), so it has no bare-command listing of its
// own -- every verb is the shared registry dispatch, help included, the
// same shape as dispatchDoc above.
async function dispatchLoop(args: string[]): Promise<void> {
  await dispatchRegistry("loop", args);
}

// `ahood prompt` (ahood-cli#206, ahood#1007): the shared registry dispatch,
// plus `get` (KIND_VERBS above); a prompt is never installed, so the install
// verbs are refused there too.
async function dispatchPrompt(args: string[]): Promise<void> {
  await dispatchRegistry("prompt", args);
}

// `ahood project` (ahood-cli#185): with no verb -- nothing, or only its own
// flags -- it lists the project guides for this repository's git remote
// (commands/project-guides.ts). Everything else is the shared registry
// dispatch, help included.
async function dispatchProject(args: string[]): Promise<void> {
  const first = args[0];
  if (first === undefined || (first.startsWith("--") && first !== "--help")) {
    await findProjectGuides(args);
    return;
  }
  await dispatchRegistry("project", args);
}

// `ahood mcp` (ahood#1018): the shared registry dispatch for mcp-kind entries
// (server.json manifests), help included. The local stdio MCP server that
// bare `ahood mcp` / `ahood mcp serve` used to start was removed in 0.17.0
// (the plugin brings the hosted one), and its one-release notice in 0.18.0.
async function dispatchMcp(args: string[]): Promise<void> {
  await dispatchRegistry("mcp", args);
}

// `ahood group <verb> [...]` -- owns its own help handling at both the
// group level (`ahood group` / `ahood group --help`) and the per-verb level
// (`ahood group <verb> --help`), exactly mirroring dispatchSkill() above.
async function dispatchGroup(args: string[]): Promise<void> {
  const [sub, ...rest] = args;

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(formatGroupHelp());
    return;
  }

  const handler = GROUP_VERBS[sub];
  if (!handler) {
    const suggestion = closestGroupVerb(sub);
    exitUnknown(
      [
        `Unknown group command: ${sub}`,
        ...(suggestion ? [`Did you mean '${suggestion}'?`] : []),
        "Run `ahood group --help` for a list of commands.",
      ],
      rest,
    );
  }

  if (rest.includes("--help") || rest.includes("-h")) {
    const entry = findCommandHelp("group", sub);
    console.log(entry ? formatCommandHelp(entry) : formatGroupHelp());
    return;
  }

  await handler(rest);
}

// `ahood snap <verb> [...]` -- owns its own help handling at both the
// group level (`ahood snap` / `ahood snap --help`) and the per-verb level
// (`ahood snap <verb> --help`), exactly mirroring dispatchSkill()/
// dispatchGroup() above.
async function dispatchSnap(args: string[]): Promise<void> {
  const [sub, ...rest] = args;

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(formatSnapHelp());
    return;
  }

  // `ahood snap --lesson "..." "note"` (ahood#979): a create flag in verb
  // position is a create with the verb left out. Only create's own flags
  // route here, so a typo'd verb still fails as an unknown command.
  if (SNAP_CREATE_FLAGS.some((f) => sub === f || sub.startsWith(`${f}=`))) {
    if (args.includes("--help") || args.includes("-h")) {
      const entry = findCommandHelp("snap", "create");
      console.log(entry ? formatCommandHelp(entry) : formatSnapHelp());
      return;
    }
    await createSnap(args);
    return;
  }

  const handler = SNAP_VERBS[sub];
  if (!handler) {
    const suggestion = closestSnapVerb(sub);
    exitUnknown(
      [
        `Unknown snap command: ${sub}`,
        ...(suggestion ? [`Did you mean '${suggestion}'?`] : []),
        "Run `ahood snap --help` for a list of commands.",
      ],
      rest,
    );
  }

  if (rest.includes("--help") || rest.includes("-h")) {
    const entry = findCommandHelp("snap", sub);
    console.log(entry ? formatCommandHelp(entry) : formatSnapHelp());
    return;
  }

  await handler(rest);
}

// `ahood task <verb> [...]` -- owns its own help handling like dispatchSnap().
async function dispatchTask(args: string[]): Promise<void> {
  const [sub, ...rest] = args;

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(formatTaskHelp());
    return;
  }

  const handler = TASK_VERBS[sub];
  if (!handler) {
    const suggestion = closestTaskVerb(sub);
    exitUnknown(
      [
        `Unknown task command: ${sub}`,
        ...(suggestion ? [`Did you mean '${suggestion}'?`] : []),
        "Run `ahood task --help` for a list of commands.",
      ],
      rest,
    );
  }

  if (rest.includes("--help") || rest.includes("-h")) {
    const entry = findCommandHelp("task", sub);
    console.log(entry ? formatCommandHelp(entry) : formatTaskHelp());
    return;
  }

  await handler(rest);
}

// The follow-up line main() prints under an auth failure, or null for none.
export function authHint(command: string, error: unknown): string | null {
  if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) return null;
  if (error.status === 403 && /scopes do not include/.test(error.message)) {
    // ahood#978: a narrowed personal token. Logging in again mints a
    // full-scope CLI token; a CI token needs re-minting with that scope.
    return "Your token is missing a scope this command needs -- run `ahood login` again, or create a token with that scope (ahood token create).";
  }
  // The token endpoints require a logged-in browser session and refuse API
  // tokens on purpose, so AHOOD_TOKEN is no way in for them.
  if (command === "token") return "Run `ahood login` first.";
  return "Run `ahood login` first (or set AHOOD_TOKEN).";
}

async function main() {
  const [command, ...args] = process.argv.slice(2);

  // ahood#1552 step 5: the detached background refresh this CLI spawns on
  // itself (update-notifier.ts's spawnBackgroundRefresh) -- hidden, never in
  // help/suggestions, never reached by a real user. Returns before anything
  // else below (including the --version/-v check) runs.
  if (command === REFRESH_COMMAND) {
    await performRefresh(args[0]);
    return;
  }

  // ahood#2143: the tracker's upload worker, same shape as the refresh above. Normally started from its own
  // standalone entry (tracker/worker-main.js, from the stable copy under the tracker home); this spelling is
  // for running one by hand and shares the code. Hidden, never in help.
  if (command === WORKER_COMMAND) {
    await runWorkerMain();
    return;
  }

  if (command === "--version" || command === "-v") {
    console.log(`${CLI_NAME} ${CLI_VERSION}`);
    return;
  }

  if (command === "help") {
    const sub = args[0];
    if (isCliKind(sub)) {
      const verb = args[1];
      const entry = verb ? findCommandHelp(sub, verb) : undefined;
      console.log(entry ? formatCommandHelp(entry) : formatKindHelp(sub));
      return;
    }
    if (sub === "group") {
      const verb = args[1];
      const entry = verb ? findCommandHelp("group", verb) : undefined;
      console.log(entry ? formatCommandHelp(entry) : formatGroupHelp());
      return;
    }
    if (sub === "snap") {
      const verb = args[1];
      const entry = verb ? findCommandHelp("snap", verb) : undefined;
      console.log(entry ? formatCommandHelp(entry) : formatSnapHelp());
      return;
    }
    if (sub === "task") {
      const verb = args[1];
      const entry = verb ? findCommandHelp("task", verb) : undefined;
      console.log(entry ? formatCommandHelp(entry) : formatTaskHelp());
      return;
    }
    const entry = sub ? findCommandHelp(sub) : undefined;
    console.log(entry ? formatCommandHelp(entry) : formatHelp());
    return;
  }

  // Bare invocation and an explicit help request both just want to see
  // what's available -- neither is an error.
  if (!command || command === "--help" || command === "-h") {
    console.log(formatHelp());
    return;
  }

  // Resolve a plural kind alias (ahood-cli#190) before the generic lookup, so
  // everything downstream -- the handler itself and the GROUP_COMMANDS
  // --help interception below -- treats `ahood projects` exactly like
  // `ahood project`. Only applies when `command` isn't already a real
  // command (so it never shadows one).
  const resolvedCommand = COMMANDS[command] ? command : (pluralKindAlias(command) ?? command);

  const handler = COMMANDS[resolvedCommand];
  if (!handler) {
    // Every previously-flat skill command moved under `ahood skill <verb>`
    // in this release -- if the typo looks like one of those, point at the
    // new form specifically rather than just the generic top-level list.
    // `version` is one edit from the skill verb `versions`, but what someone
    // typing it wants is the CLI's own version (ahood-cli#250). A removed
    // skill verb typed at the top level names its replacement (ahood#995).
    const skillSuggestion = command === "version" ? undefined : closestSkillCommand(command);
    const replacement = REMOVED_SKILL_VERBS.get(command);
    const suggestion =
      command === "version"
        ? "ahood --version"
        : replacement
          ? replacement
          : skillSuggestion
            ? `ahood skill ${skillSuggestion}`
            : closestCommand(command);
    exitUnknown(
      [
        `Unknown command: ${command}`,
        ...(suggestion ? [`Did you mean '${suggestion}'?`] : []),
        "Run `ahood help` for a list of commands.",
      ],
      args,
    );
  }

  // Entities with their own sub-dispatch ("skill", "group", "snap" --
  // GROUP_COMMANDS despite the name, unrelated to the "group" entity itself)
  // own their own --help handling at both the entity and per-verb level --
  // don't intercept here.
  if (!GROUP_COMMANDS.has(resolvedCommand) && (args.includes("--help") || args.includes("-h"))) {
    const entry = findCommandHelp(resolvedCommand);
    console.log(entry ? formatCommandHelp(entry) : formatHelp());
    return;
  }

  try {
    await handler(args);
    // ahood#1552 step 5: one passive stderr line, after the command's own
    // output, when a newer CLI is out. maybeNotifyUpdate is synchronous and
    // never touches the network itself, so this can never delay the
    // process exiting. `status` is excluded here: it already calls the
    // notifier itself, with the server's own (optional) `ahood.client`
    // block when one comes back, which is fresher than the local cache --
    // calling it again here would risk a duplicate line.
    if (resolvedCommand !== "status") maybeNotifyUpdate({ json: args.includes("--json") });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    const hint = authHint(resolvedCommand, error);
    if (hint) console.error(hint);
    const exitCode = exitCodeFor(error);
    // The one error convention under --json (ahood-cli#251), here rather than
    // in each handler because that is how it drifted: `publish` printed
    // {error}, `whoami` {authenticated: null, error}, and every other command
    // left stdout empty, so a caller parsing stdout got nothing to parse on
    // exactly the runs it most needed to. stderr and the exit code are
    // unchanged; stdout gains {error, exit_code}. The message is the one
    // http.ts already ran through sanitizeErrorMessage, and JSON.stringify
    // escapes whatever control characters are left.
    if (jsonRequested(args)) printJson(jsonError(message, exitCode));
    process.exit(exitCode);
  }
}

// Only auto-run when this module is the actual entrypoint (i.e. invoked as
// `ahood ...` / `node dist/index.js ...`), not when it's imported by a test
// -- process.argv[1] is dist/index.js in the former case, something else
// (the test runner) in the latter. Comparing realpaths (not raw argv[1])
// is required here: npm's installed `ahood` binary is a symlink to
// dist/index.js, so process.argv[1] is the symlink's path while
// import.meta.url resolves through the symlink to the real file -- a raw
// string comparison never matches for any real npm-installed invocation,
// which silently skipped main() entirely (every command exited 0 with no
// output, since nothing ever ran).
const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === `file://${realpathSync(process.argv[1])}`;
if (isEntrypoint) {
  main();
}

// Exported for tests only -- the CLI itself only ever calls main() above.
export { main, dispatchSkill, dispatchAgent, dispatchDoc, dispatchProject, dispatchLoop, dispatchPrompt, dispatchMcp, dispatchRegistry, dispatchGroup, dispatchSnap, dispatchTask, COMMANDS, SKILL_COMMANDS, GROUP_VERBS, SNAP_VERBS, TASK_VERBS };
