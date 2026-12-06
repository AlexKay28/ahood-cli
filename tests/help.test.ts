import { describe, expect, it } from "vitest";
import {
  formatHelp,
  formatSkillHelp,
  formatGroupHelp,
  findCommandHelp,
  TOP_LEVEL_COMMANDS_HELP,
  SKILL_COMMANDS_HELP,
  GROUP_COMMANDS_HELP,
  usageWithAliases,
  formatLinks,
} from "../src/help.js";
import { CLI_VERSION } from "../src/version.js";

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// Wrapped output splits a row's usage + summary across multiple lines (see
// formatCommandTable in help.ts) -- this collapses everything from a row's
// usage line up to (but not including) the next line that starts a new
// usage entry back into one whitespace-normalized string, so tests can
// assert content regardless of exactly how it wrapped.
function rowText(help: string, usagePrefix: string): string {
  const lines = help.split("\n");
  const startIndex = lines.findIndex((l) => l.trim().startsWith(usagePrefix.trim()));
  if (startIndex === -1) return "";
  const rest = lines.slice(startIndex + 1);
  const nextRowOffset = rest.findIndex((l) => /^  \S/.test(l));
  const block = nextRowOffset === -1 ? lines.slice(startIndex) : lines.slice(startIndex, startIndex + 1 + nextRowOffset);
  return normalizeWhitespace(block.join(" "));
}

describe("formatHelp", () => {
  it("includes every top-level command's usage line and a quick-start section", () => {
    const help = formatHelp();
    for (const entry of TOP_LEVEL_COMMANDS_HELP) {
      expect(help).toContain(usageWithAliases(entry));
    }
    expect(help).toContain("Quick start:");
    expect(help).toContain("ahood login");
    expect(help).toContain("ahood skill search");
    expect(help).toContain("ahood skill add");
  });

  it("does not list skill verbs individually, only the 'ahood skill <command>' group line", () => {
    const help = formatHelp();
    const commandsSection = help.slice(help.indexOf("Commands:"));
    expect(commandsSection).toContain("ahood skill <command>");
    for (const entry of SKILL_COMMANDS_HELP) {
      expect(commandsSection).not.toContain(entry.usage);
    }
  });

  it("points at `ahood skill --help` for the full skill command list", () => {
    const help = formatHelp();
    expect(help).toContain("ahood skill --help");
  });

  it("ends with a Links section: docs, llms.txt, and a commands.json spec pinned to this CLI's version", () => {
    const help = formatHelp();
    const links = help.slice(help.indexOf("Links:"));
    expect(help.indexOf("Links:")).toBeGreaterThan(help.indexOf("Exit codes:"));
    expect(links).toContain("https://www.ahood.dev/docs/cli");
    expect(links).toContain("https://www.ahood.dev/docs/llms.txt");
    expect(links).toContain("https://www.ahood.dev/docs/llms-full.txt");
    expect(links).toContain('ahood feedback "<message>"');
    // Agents fetch these verbatim, so a bare "/docs/..." path would be useless.
    for (const line of links.split("\n").slice(1)) {
      expect(line, line).not.toMatch(/(^|\s)\/[a-z]/);
    }
    expect(links).toContain(`https://unpkg.com/@ahood/cli@${CLI_VERSION}/commands.json`);
    expect(formatLinks("9.9.9").join("\n")).toContain("https://unpkg.com/@ahood/cli@9.9.9/commands.json");
  });

  it("every top-level command's summary is a genuinely single sentence", () => {
    for (const { usage, summary } of TOP_LEVEL_COMMANDS_HELP) {
      expect(summary, `${usage} summary should not embed a second sentence`).not.toContain(". ");
      expect(summary, `${usage} summary should end with exactly one period`).toMatch(/[^.]\.$/);
    }
  });
});

describe("formatSkillHelp", () => {
  it("includes every skill command's usage line (aliases folded in)", () => {
    const help = formatSkillHelp();
    for (const entry of SKILL_COMMANDS_HELP) {
      expect(help).toContain(usageWithAliases(entry));
    }
  });

  it("surfaces the 'show' alias next to 'view'", () => {
    const help = formatSkillHelp();
    expect(help).toMatch(/ahood skill view\|show\b/);
  });

  it("does not silently truncate multi-sentence descriptions on the first '. '", () => {
    const help = formatSkillHelp();
    expect(rowText(help, "ahood skill publish ")).toMatch(/creat(es|ing) the skill( first)? if it doesn't (already )?exist/);
  });

  // A long usage string (e.g. publish's, with every flag spelled out) wraps
  // its summary onto its own indented line(s) rather than sharing the usage
  // line -- see formatCommandTable in help.ts (ahood-cli#81). This asserts
  // the summary still appears in full somewhere in that row's block of
  // lines, not that it shares a single line with the usage.
  it("prints every skill command's summary in full within its listing block", () => {
    const help = formatSkillHelp();
    for (const entry of SKILL_COMMANDS_HELP) {
      const usage = usageWithAliases(entry);
      expect(rowText(help, usage), `expected a listing block for ${usage}`).toContain(normalizeWhitespace(entry.summary));
    }
  });

  it("every skill command's summary is a genuinely single sentence", () => {
    for (const { usage, summary } of SKILL_COMMANDS_HELP) {
      expect(summary, `${usage} summary should not embed a second sentence`).not.toContain(". ");
      expect(summary, `${usage} summary should end with exactly one period`).toMatch(/[^.]\.$/);
    }
  });

  it("has a group header and a per-command --help footer", () => {
    const help = formatSkillHelp();
    expect(help).toContain("ahood skill -- manage skills in the ahood registry");
    expect(help).toContain("ahood skill <command> --help");
  });
});

describe("formatGroupHelp", () => {
  it("includes every group command's usage line", () => {
    const help = formatGroupHelp();
    for (const entry of GROUP_COMMANDS_HELP) {
      expect(help).toContain(usageWithAliases(entry));
    }
  });

  it("has a group header and a per-command --help footer", () => {
    const help = formatGroupHelp();
    expect(help).toContain("ahood group -- create private groups");
    expect(help).toContain("ahood group <command> --help");
  });

  it("every group command's summary is a genuinely single sentence", () => {
    for (const { usage, summary } of GROUP_COMMANDS_HELP) {
      expect(summary, `${usage} summary should not embed a second sentence`).not.toContain(". ");
      expect(summary, `${usage} summary should end with exactly one period`).toMatch(/[^.]\.$/);
    }
  });
});

describe("formatHelp with the group entity", () => {
  it("points at `ahood group --help` for the full group command list, without listing group verbs individually", () => {
    const help = formatHelp();
    expect(help).toContain("ahood group <command>");
    expect(help).toContain("ahood group --help");
    const commandsSection = help.slice(help.indexOf("Commands:"));
    for (const entry of GROUP_COMMANDS_HELP) {
      expect(commandsSection).not.toContain(entry.usage);
    }
  });
});

describe("usageWithAliases", () => {
  it("folds an alias into the verb position for a skill-entity usage string", () => {
    const entry = SKILL_COMMANDS_HELP.find((c) => c.usage.startsWith("ahood skill view "));
    expect(entry).toBeDefined();
    expect(usageWithAliases(entry!)).toMatch(/^ahood skill view\|show /);
  });

  it("leaves a top-level usage string with no alias untouched", () => {
    const entry = TOP_LEVEL_COMMANDS_HELP.find((c) => c.usage === "ahood login");
    expect(entry).toBeDefined();
    expect(usageWithAliases(entry!)).toBe("ahood login");
  });
});

describe("findCommandHelp", () => {
  it("finds an exact-match top-level command (no arguments)", () => {
    expect(findCommandHelp("login")?.usage).toBe("ahood login");
  });

  it("finds a top-level command whose usage line has arguments", () => {
    expect(findCommandHelp("whoami")?.usage).toMatch(/^ahood whoami/);
  });

  it("returns undefined for a top-level command with no help entry", () => {
    expect(findCommandHelp("nonexistent")).toBeUndefined();
  });

  it("finds a skill verb via the two-token form", () => {
    expect(findCommandHelp("skill", "search")?.usage).toMatch(/^ahood skill search /);
    expect(findCommandHelp("skill", "add")?.usage).toMatch(/^ahood skill add /);
  });

  it("resolves the 'show' alias to 'view' via the two-token form", () => {
    expect(findCommandHelp("skill", "show")?.usage).toMatch(/^ahood skill view /);
  });

  it("returns undefined for a skill verb with no help entry", () => {
    expect(findCommandHelp("skill", "nonexistent")).toBeUndefined();
  });

  it("does not find old flat skill-command names at the top level", () => {
    expect(findCommandHelp("search")).toBeUndefined();
    expect(findCommandHelp("add")).toBeUndefined();
  });

  it("finds a group verb via the two-token form", () => {
    expect(findCommandHelp("group", "create")?.usage).toMatch(/^ahood group create /);
    expect(findCommandHelp("group", "list")?.usage).toMatch(/^ahood group list/);
  });

  it("returns undefined for a group verb with no help entry", () => {
    expect(findCommandHelp("group", "nonexistent")).toBeUndefined();
  });
});

describe("kind-scoped help (ahood-cli#172)", () => {
  it("agent and mcp offer every registry verb skill has, plus update/outdated (gone from skill, ahood#995), with one-sentence summaries", async () => {
    const { AGENT_COMMANDS_HELP, MCP_COMMANDS_HELP } = await import("../src/help.js");
    const verbs = (list: typeof SKILL_COMMANDS_HELP) => list.map((c) => c.usage.split(" ")[2]).filter(Boolean);
    const skillVerbs = verbs(SKILL_COMMANDS_HELP);
    expect(skillVerbs).not.toContain("update");
    expect(skillVerbs).not.toContain("outdated");
    const withoutRemoved = (list: typeof SKILL_COMMANDS_HELP) => verbs(list).filter((v) => v !== "update" && v !== "outdated");
    expect(withoutRemoved(AGENT_COMMANDS_HELP)).toEqual(skillVerbs);
    expect(withoutRemoved(MCP_COMMANDS_HELP)).toEqual(skillVerbs);
    for (const list of [AGENT_COMMANDS_HELP, MCP_COMMANDS_HELP]) expect(verbs(list)).toEqual(expect.arrayContaining(["update", "outdated"]));
    for (const { usage, summary } of [...AGENT_COMMANDS_HELP, ...MCP_COMMANDS_HELP]) {
      expect(summary, `${usage} summary should not embed a second sentence`).not.toContain(". ");
      expect(summary, `${usage} summary should end with exactly one period`).toMatch(/[^.]\.$/);
    }
  });

  it("finds agent/mcp verbs and the show alias via the two-token form; `mcp serve` is gone (ahood#1018)", () => {
    expect(findCommandHelp("agent", "add")?.usage).toMatch(/^ahood agent add <owner>\/<agent>/);
    expect(findCommandHelp("agent", "show")?.usage).toMatch(/^ahood agent view /);
    expect(findCommandHelp("mcp", "serve")).toBeUndefined();
    expect(findCommandHelp("mcp", "init")?.usage).toBe("ahood mcp init [name] [--json]");
  });

  it("`ahood help useme` is no longer a help entry (ahood#1018); bare `ahood mcp` is not an account command", () => {
    expect(TOP_LEVEL_COMMANDS_HELP.some((c) => c.usage.includes("useme"))).toBe(false);
    expect(TOP_LEVEL_COMMANDS_HELP.some((c) => c.usage === "ahood mcp")).toBe(false);
  });
});
