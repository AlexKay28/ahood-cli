// opencode plugin (ahood#1009): packages/opencode-plugin, published as
// @ahood/opencode-plugin. This module renders the package's generated files
// -- package.json at the CLI's version, and src/generated.ts holding the
// /ahood command prompts (templates/opencode.ts, from AHOOD_COMMANDS), the MCP
// entry and the snap prompt (ahood-commands.ts) -- so the plugin says exactly
// what the other shells say. `npm run sync-plugin` writes them and
// tests/opencode-plugin.test.ts fails when they drift. The plugin's code
// (packages/opencode-plugin/src/server.ts) is hand-written; it only reads them.
//
// What an opencode v2 plugin can do, verified against opencode v2.1.2 (the
// @opencode/cli binary) and its authoring package @opencode/plugin@2.1.2
// (dist/promise/{plugin,command,mcp,session,event}.d.ts), 2026-10-29:
//   - Config: plugins are listed under `plugins` (plural) in opencode.json(c),
//     as an npm package name, a git specifier, a local path, or
//     `{ package, options }` (@opencode/schema config/plugin.d.ts); opencode
//     installs a missing npm package itself on load. A package's entry is its
//     `<name>/server` export, else `<name>` (@opencode/plugin dist/host.js),
//     whose default export is `{ id, setup(context) }`.
//   - Commands: context.command.transform(e => e.add({ name, description,
//     execute })) -- the same call opencode's own config-file commands go
//     through; `execute` sends the prompt with context.session.prompt.
//   - MCP servers: context.mcp.transform(e => e.set(name, config)), the same
//     remote config shape as `mcp.servers.<name>`. A same-named entry in the
//     user's opencode.json is already in the editor when ours runs, so the
//     plugin leaves it alone (that is how `--store-token`'s entry wins).
//     `{env:NAME}` is a config-file substitution only; the plugin reads the
//     token from its own environment, which is the same server process.
//   - Snap hook: context.event.subscribe() sees `session.execution.succeeded`
//     when a turn ends, and context.session.synthetic({ sessionID, text })
//     queues a message that resumes the session -- what opencode's subagent
//     completion notice does -- the counterpart of a Claude Code Stop hook's
//     {"decision":"block","reason"}.
//   - Session notice (ahood#1565 item 1): context.event.subscribe() also sees
//     `session.created` -- the earliest event opencode fires for a session,
//     confirmed 2026-11-20 against @opencode/plugin@2.1.2's own
//     dist/promise/generated/types.d.ts (`SessionCreated`: `data.sessionID`,
//     `data.parentID`, emitted once, never repeated the way
//     `session.execution.*` is per turn) -- fired once per session, never a
//     child/subagent one (data.parentID set). It shells out to the pinned
//     CLI's `status --json`, the same command and flags the Claude Code
//     plugin's SessionStart hook runs (ahood-cli #237), with the same
//     short execFile timeout, and never on the hot path: the call is async,
//     off the event handler, so it can never block the session. Only if the
//     server returned a `notices[]` entry does it queue one synthetic
//     message, at most once per session (a marker file, like the snap
//     prompt's). Respects AHOOD_NO_UPDATE_NOTIFIER=1, the one opt-out this
//     family of passive ahood notices already shares (the CLI's own passive
//     update notifier, src/update-notifier.ts) -- the Claude Code hook
//     itself checks no env switch today, so there is nothing else to mirror.
//     Failure-silent throughout: no token, no network, a timeout, a
//     non-zero exit, a malformed response -- none of these may surface as
//     an error or a delay.
// The first three were exercised end to end with the real opencode v2.1.2
// server (a local-path plugin, a mock model provider): the command reached
// the model with its arguments, the MCP server connected, and the snap
// prompt resumed the session exactly once. The session notice's event name
// and data shape are the real @opencode/plugin@2.1.2 package's own shipped
// types (`npm pack` + dist/promise/generated/types.d.ts, not a guess); its
// handler is exercised by the fake-context unit tests below, not a live
// model run.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CLI_NAME, CLI_VERSION } from "../../version.js";
import { WORKER_COMMAND } from "../../tracker/paths.js";
import { NO_UPDATE_NOTIFIER_ENV } from "../../update-notifier.js";
import {
  AHOOD_CLIENT_HEADER,
  AHOOD_COMMANDS,
  AHOOD_MCP_TOKEN_ENV,
  AHOOD_MCP_URL,
  AHOOD_SNAP_HOOK_ENV,
  AHOOD_SNAP_PROMPT,
  ahoodClientHeaderValue,
} from "./ahood-commands.js";
import { opencodeCommandTemplate } from "./opencode.js";

export const OPENCODE_PLUGIN_DIR = "packages/opencode-plugin";
export const OPENCODE_PLUGIN_PACKAGE = "@ahood/opencode-plugin";
/** The plugin's `id` (opencode refuses two plugins with one id). */
export const OPENCODE_PLUGIN_ID = "ahood";
export const OPENCODE_MCP_SERVER_NAME = "ahood";

const REPO_URL = "https://github.com/AlexKay28/ahood-cli";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function packageJson(): string {
  return json({
    name: OPENCODE_PLUGIN_PACKAGE,
    version: CLI_VERSION,
    description:
      "ahood in opencode: ahood's hosted MCP server (search a shared skill pool, manage your personal skill library), the /ahood hub and its commands (find, try, install, " +
      "prompt, loop, project, publish, stats, sync, review, snap), and an opt-in snap prompt.",
    license: "MIT",
    homepage: "https://www.ahood.dev/docs#mcp",
    repository: { type: "git", url: `git+${REPO_URL}.git`, directory: OPENCODE_PLUGIN_DIR },
    keywords: ["opencode", "opencode-plugin", "ahood", "mcp", "skills", "snaps"],
    type: "module",
    main: "./dist/server.js",
    exports: { ".": "./dist/server.js", "./server": "./dist/server.js" },
    files: ["dist"],
    scripts: { build: "tsc -p tsconfig.json", prepublishOnly: "npm run build" },
  });
}

const GENERATED_NOTE =
  "// Generated from src/setup/templates/ahood-commands.ts by `npm run sync-plugin`; edit that file, not this one.";

function generatedModule(): string {
  const commands = AHOOD_COMMANDS.map((c) => ({ name: c.name, description: c.description, template: opencodeCommandTemplate(c) }));
  const constant = (name: string, value: unknown) => `export const ${name} = ${JSON.stringify(value)};`;
  return [
    GENERATED_NOTE,
    "",
    constant("PLUGIN_ID", OPENCODE_PLUGIN_ID),
    constant("MCP_SERVER_NAME", OPENCODE_MCP_SERVER_NAME),
    constant("MCP_URL", AHOOD_MCP_URL),
    // ahood#1552 step 6: the extra header name/value server.ts's mcpEntry()
    // sends alongside Authorization, baked in at the CLI's version like
    // every other generated constant here.
    constant("CLIENT_HEADER_NAME", AHOOD_CLIENT_HEADER),
    constant("CLIENT_HEADER_VALUE", ahoodClientHeaderValue("opencode-plugin")),
    constant("TOKEN_ENV", AHOOD_MCP_TOKEN_ENV),
    constant("SNAP_HOOK_ENV", AHOOD_SNAP_HOOK_ENV),
    constant("SNAP_PROMPT", AHOOD_SNAP_PROMPT),
    // ahood#1565 item 1: the session notice's argv, pinned to this plugin's
    // CLI version exactly like SESSION_START_ARGV in claude-plugin.ts's
    // claudePluginSessionStartHook(), and its budget/opt-out env, shared
    // with the CLI's own passive update notifier (src/update-notifier.ts).
    constant("STATUS_ARGV", ["npx", "-y", `${CLI_NAME}@${CLI_VERSION}`, "status", "--json"]),
    constant("STATUS_BUDGET_MS", 3000),
    constant("NOTICE_OPT_OUT_ENV", NO_UPDATE_NOTIFIER_ENV),
    // ahood#2140: how capture starts the upload worker for a project in sync mode when no stable copy exists yet.
    constant("TRACKER_WORKER_ARGV", ["npx", "-y", `${CLI_NAME}@${CLI_VERSION}`, WORKER_COMMAND]),
    "",
    "/** The /ahood commands; `template` is the prompt, with $ARGUMENTS standing for what the user typed after the name. */",
    `export const COMMANDS: ReadonlyArray<{ name: string; description: string; template: string }> = ${JSON.stringify(commands, null, 2)};`,
    "",
  ].join("\n");
}

/**
 * The CLI sources the plugin ships verbatim copies of (ahood#2140), as paths under src/tracker/. The plugin cannot
 * import CLI code, and capture must map, validate and queue events exactly as the CLI does, so these are copied,
 * never rewritten. They import each other with the same relative paths, which the copy keeps by mirroring the folder.
 * Add a file here only if it imports nothing outside this list and nothing but node: built-ins.
 */
export const OPENCODE_PLUGIN_VENDORED = [
  "agent-activity/schema.ts",
  "classify.ts",
  "shell-parse.ts",
  "shell-shape.ts",
  "redact.ts",
  "paths.ts",
  "queue-append.ts",
  "consent-read.ts",
  "tool-kinds.ts",
  "adapters/opencode-map.ts",
] as const;

/** Where the copies live in the plugin package. */
export const OPENCODE_PLUGIN_VENDOR_DIR = `${OPENCODE_PLUGIN_DIR}/src/tracker`;

/**
 * src/tracker/<rel> in the CLI's repo, found from this module whether it runs as src/ (tests) or dist/ (sync-plugin):
 * both sit three folders below the repo root. Read only when the plugin files are rendered, never in a published CLI.
 */
function trackerSource(rel: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../src/tracker/${rel}`, import.meta.url)), "utf-8");
}

/**
 * The opencode plugin files this module owns, as paths relative to the repo
 * root. The package's code, tsconfig and README are hand-written.
 */
export function opencodePluginFiles(): Array<{ file: string; content: string }> {
  return [
    { file: `${OPENCODE_PLUGIN_DIR}/package.json`, content: packageJson() },
    { file: `${OPENCODE_PLUGIN_DIR}/src/generated.ts`, content: generatedModule() },
    ...OPENCODE_PLUGIN_VENDORED.map((rel) => ({ file: `${OPENCODE_PLUGIN_VENDOR_DIR}/${rel}`, content: trackerSource(rel) })),
  ];
}
