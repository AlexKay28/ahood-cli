// The one closed vocabulary a tool call is reduced to (ahood#2178). An adapter looks a harness's tool NAME up here
// and records only the resulting kind: never the name, the input, a path or the output. A name nobody listed is
// "other", so a new tool in a harness still counts as activity without anything about it leaving the machine.
//
// Imports nothing: @ahood/opencode-plugin ships a verbatim copy of this file (see OPENCODE_PLUGIN_VENDORED).

export const TOOL_KINDS = ["shell", "edit", "mcp", "read", "search", "web", "agent", "other"] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];

const table = (entries: Record<string, ToolKind>): ReadonlyMap<string, ToolKind> => new Map(Object.entries(entries));

/** Claude Code tool names (exact, case-sensitive). `mcp__<server>__<tool>` is matched by prefix. */
export const CLAUDE_TOOL_KINDS = table({
  Bash: "shell",
  Edit: "edit",
  Write: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Read: "read",
  NotebookRead: "read",
  Grep: "search",
  Glob: "search",
  LS: "search",
  WebFetch: "web",
  WebSearch: "web",
  Task: "agent",
  Agent: "agent",
});

/** OpenCode tool names (lower case; matched case-insensitively). A name starting `mcp__` or `mcp_` is "mcp". */
export const OPENCODE_TOOL_KINDS = table({
  shell: "shell",
  bash: "shell",
  edit: "edit",
  write: "edit",
  multiedit: "edit",
  patch: "edit",
  apply_patch: "edit",
  read: "read",
  grep: "search",
  glob: "search",
  list: "search",
  ls: "search",
  webfetch: "web",
  websearch: "web",
  task: "agent",
  subagent: "agent",
  agent: "agent",
});

export function claudeToolKind(name: string): ToolKind {
  if (name.startsWith("mcp__")) return "mcp";
  return CLAUDE_TOOL_KINDS.get(name) ?? "other";
}

export function opencodeToolKind(name: string): ToolKind {
  const lower = name.toLowerCase();
  if (lower.startsWith("mcp__") || lower.startsWith("mcp_")) return "mcp";
  return OPENCODE_TOOL_KINDS.get(lower) ?? "other";
}
