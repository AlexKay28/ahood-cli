import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importTasks, parseBeads, parseClaude, parseGithub } from "../src/commands/task-import.js";

describe("task import", () => {
  const saved = { ...process.env };
  let dir: string;
  let out: string[];
  let calls: { method: string; url: string; body: any }[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ahood-imp-"));
    process.env.XDG_CONFIG_HOME = join(dir, "cfg");
    process.env.AHOOD_API_URL = "http://ahood.test";
    process.env.AHOOD_TOKEN = "tok";
    out = [];
    calls = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation(() => {});
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ method: String(init.method), url: String(url).replace("http://ahood.test", ""), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ id: `task_${++n}`, status: "open", expires_at: "x" }), { status: 200 });
    }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    process.env = { ...saved };
    rmSync(dir, { recursive: true, force: true });
  });

  function claudeHome() {
    const home = join(dir, "claude");
    const list = join(home, "tasks", "list-a");
    mkdirSync(list, { recursive: true });
    const w = (id: string, o: object) => writeFileSync(join(list, `${id}.json`), JSON.stringify({ id, blocks: [], blockedBy: [], ...o }));
    w("1", { subject: "Pending", description: "d1", status: "pending" });
    w("2", { subject: "Running", description: "d2", status: "in_progress" });
    w("10", { subject: "Finished", description: "d3", status: "completed" });
    return home;
  }

  it("parses Claude tasks, mapping status and skipping completed by default", () => {
    const home = claudeHome();
    const items = parseClaude(undefined, false, home);
    expect(items.map((i) => [i.title, i.status])).toEqual([["Pending", "open"], ["Running", "in_progress"]]);
    expect(items[0].body).toContain("Imported from claude:list-a/1");
    expect(parseClaude("list-a", true, home).map((i) => i.status)).toEqual(["open", "in_progress", "done"]);
  });

  it("parses Beads JSONL with labels as tags", () => {
    const file = join(dir, "issues.jsonl");
    writeFileSync(file, [
      { id: "bd-1", title: "A", description: "x", status: "blocked", labels: ["Bug", "ui"] },
      { id: "bd-2", title: "B", status: "closed" },
      { id: "bd-3", title: "C", status: "in_progress" },
    ].map((o) => JSON.stringify(o)).join("\n"));
    const items = parseBeads(file, false);
    expect(items.map((i) => [i.title, i.status, i.tags])).toEqual([["A", "open", ["bug", "ui"]], ["C", "in_progress", []]]);
    expect(parseBeads(file, true)).toHaveLength(3);
  });

  it("parses GitHub issues through an injected gh runner and fails clearly without gh", () => {
    const gh = vi.fn(() => JSON.stringify([{ number: 7, title: "Bug", body: "b", labels: [{ name: "bug" }], url: "https://github.com/o/r/issues/7" }]));
    const items = parseGithub("o/r", "bug", gh);
    expect(gh.mock.calls[0][0]).toEqual(expect.arrayContaining(["--repo", "o/r", "--label", "bug", "--state", "open"]));
    expect(items[0]).toMatchObject({ marker: "github:o/r#7", tags: ["bug"] });
    expect(items[0].body).toContain("https://github.com/o/r/issues/7");
    const missing = () => { throw Object.assign(new Error("spawn gh"), { code: "ENOENT" }); };
    expect(() => parseGithub(undefined, undefined, missing)).toThrow(/gh.*required/);
  });

  it("dry-run creates nothing", async () => {
    const file = join(dir, "i.jsonl");
    writeFileSync(file, JSON.stringify({ id: "bd-1", title: "A", status: "open" }));
    await importTasks(["--from", "beads", "--path", file, "--dry-run"]);
    expect(calls).toHaveLength(0);
    expect(out.join("\n")).toContain("would create [open] A");
  });

  it("creates, follows up on status, and dedupes on a second run", async () => {
    const file = join(dir, "i.jsonl");
    writeFileSync(file, [
      { id: "bd-1", title: "A", status: "open", labels: ["x"] },
      { id: "bd-2", title: "B", status: "in_progress" },
      { id: "bd-3", title: "C", status: "closed" },
    ].map((o) => JSON.stringify(o)).join("\n"));
    await importTasks(["--from", "beads", "--path", file, "--include-done"]);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/v1/tasks",
      "POST /api/v1/tasks",
      "PATCH /api/v1/tasks/task_2",
      "POST /api/v1/tasks",
      "POST /api/v1/tasks/task_4/close",
    ]);
    expect(calls[0].body).toMatchObject({ title: "A", tags: ["x"] });
    expect(calls[0].body.body).toContain("Imported from beads:bd-1");
    expect(calls[4].body).toEqual({ outcome: "done" });
    calls.length = 0;
    await importTasks(["--from", "beads", "--path", file, "--include-done"]);
    expect(calls).toHaveLength(0);
    expect(out.at(-1)).toContain("skipped 3");
  });

  it("rejects an unknown source", async () => {
    await expect(importTasks(["--from", "jira"])).rejects.toThrow(/--from must be/);
  });
});
