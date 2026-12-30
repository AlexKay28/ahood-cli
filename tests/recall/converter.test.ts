// scripts/recall-test.mjs on made-up transcripts, as a process, with a HOME of its own.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFiles } from "../helpers/harness-env.js";

const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "recall-test.mjs");
const S = "Zq7mXw2Lp9Rt";

let dir: string;
let project: string;
let out: string;
let n: number;
const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? "", HOME: dir }, encoding: "utf-8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, all: r.stdout + r.stderr };
};
const folder = (cwd: string) => join(dir, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));

type Rec = Record<string, unknown>;
const at = () => new Date(Date.parse("2026-12-18T10:00:00Z") + n++ * 1000).toISOString();
const user = (content: unknown, over: Rec = {}): Rec => ({ type: "user", uuid: `u${n}`, cwd: project, gitBranch: "reward-norm", timestamp: at(), message: { role: "user", content }, ...over });
const says = (text: string, over: Rec = {}): Rec => ({ type: "assistant", uuid: `a${n}`, cwd: project, timestamp: at(), message: { id: `m${n}`, role: "assistant", content: [{ type: "text", text }] }, ...over });
const calls = (id: string, name: string, input: Rec): Rec => ({ type: "assistant", uuid: `a${n}`, cwd: project, timestamp: at(), message: { id: `m${n}`, role: "assistant", content: [{ type: "text", text: "BEFORE-CALL" }, { type: "tool_use", id, name, input }] } });
const result = (id: string, content: string, is_error = false, toolUseResult: unknown = {}): Rec => user([{ type: "tool_result", tool_use_id: id, content, is_error }], { toolUseResult });
const write = (cwd: string, name: string, recs: Rec[]) => {
  mkdirSync(folder(cwd), { recursive: true });
  writeFileSync(join(folder(cwd), `${name}.jsonl`), recs.map((r) => `${JSON.stringify(r)}\n`).join(""));
};
const session = (): Rec[] => [
  { type: "file-history-snapshot", snapshot: "SNAPSHOT-CANARY" },
  user("why does the reward collapse after step 20k", { promptId: "prompt-1" }),
  { type: "assistant", cwd: project, timestamp: at(), message: { id: "think", content: [{ type: "thinking", thinking: "THINKING-CANARY" }] } },
  calls("t1", "Bash", { command: `WANDB_API_KEY=${S} python train.py --config configs/rn.yaml` }),
  result("t1", "OUTPUT-CANARY"),
  calls("t2", "Bash", { command: "pytest tests/test_reward.py" }),
  result("t2", "Exit code 1\nOUTPUT-CANARY", true),
  calls("t3", "Edit", { file_path: join(project, "src", "reward.py"), old_string: "OLD-CANARY", new_string: "NEW-CANARY" }),
  result("t3", "ok"),
  says("Baseline is run 41. Clipping did not help. Next: per-batch std."),
  user("META-CANARY", { isMeta: true }),
  user("SIDECHAIN-CANARY", { isSidechain: true }),
  user("SUMMARY-CANARY", { isCompactSummary: true }),
  user("<local-command-stdout>LOCAL-CANARY</local-command-stdout>"),
];

beforeEach(() => {
  n = 0;
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ahood-recall-")));
  project = join(dir, "work", "repo");
  mkdirSync(join(project, "configs"), { recursive: true });
  execFileSync("git", ["init", "-q", project]);
  writeFileSync(join(project, "configs", "rn.yaml"), "a: 1\n");
  out = join(dir, "out");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("convert", () => {
  it("writes the entries the hooks would have, privately, and prints counts only", () => {
    write(project, "11111111-aaaa", session());
    const r = run("convert", project, out);
    expect(r).toMatchObject({ status: 0, stderr: "" });
    expect(r.stdout).toMatch(/Transcripts: 1 {3}Sessions: 1 {3}Turns: 1 {3}Entries: 5\nValues removed by masking: 1 /);
    for (const word of ["reward", "Baseline", "pytest", "rn.yaml", project]) expect(r.stdout).not.toContain(word);

    const files = listFiles(out);
    expect(files).toHaveLength(2);
    for (const f of files) expect(statSync(join(out, f)).mode & 0o777).toBe(0o600);
    for (const d of [out, join(out, "sessions")]) expect(statSync(d).mode & 0o777).toBe(0o700);
    const text = readFileSync(join(out, files.find((f) => f.startsWith("sessions/"))!), "utf-8");
    for (const word of ["CANARY", S, "BEFORE-CALL"]) expect(text).not.toContain(word);
    const entries = text.trim().split("\n").map((l) => JSON.parse(l));
    expect(entries.map((e) => [e.k, e.exit])).toEqual([["ask", undefined], ["cmd", 0], ["cmd", 1], ["edit", undefined], ["end", undefined]]);
    // Only what a hook is given: no duration (a transcript has none) and no hash or commit of that time.
    expect(new Set(entries.flatMap((e) => Object.keys(e)))).toEqual(new Set(["v", "k", "id", "turn", "at", "text", "branch", "exit", "files"]));
    expect(entries[1].files).toEqual([{ p: "train.py" }, { p: "configs/rn.yaml" }]);
  });

  it("takes this project and its worktrees, and no other project whose folder name begins the same", () => {
    write(project, "s1", session());
    const worktree = join(project, ".claude", "worktrees", "gone");
    write(worktree, "s2", [user("a question asked in a worktree that is gone", { cwd: worktree, promptId: "p2" })]);
    const other = `${project}-other`;
    mkdirSync(join(other, ".git"), { recursive: true });
    write(other, "s3", [user("OTHER-CANARY", { cwd: other, promptId: "p3" })]);
    mkdirSync(folder(join(dir, "elsewhere")), { recursive: true });
    writeFileSync(join(folder(join(dir, "elsewhere")), "s4.jsonl"), `${JSON.stringify(user("ELSEWHERE-CANARY"))}\n`);
    const nested = join(project, "vendor", "lib");
    mkdirSync(join(nested, ".git"), { recursive: true });
    write(nested, "s5", [user("NESTED-CANARY", { cwd: nested, promptId: "p5" })]);
    expect(run("convert", project, out).stdout).toContain("Sessions: 2   Turns: 2");
    const all = listFiles(out).map((f) => readFileSync(join(out, f), "utf-8")).join("");
    expect(all).toContain("worktree that is gone");
    expect(all).not.toContain("CANARY");
  });

  it("a resumed session that repeats old turns adds none, and broken lines are skipped", () => {
    write(project, "s1", session());
    write(project, "s2", [...session(), user("and now?", { promptId: "prompt-2" })]);
    writeFileSync(join(folder(project), "s3.jsonl"), '{"type":"user"\nnull\n7\n{"type":"user","message":null}\n');
    expect(run("convert", project, out).stdout).toContain("Turns: 2   Entries: 6");
  });

  it("refuses to overwrite, to write into a repository, and a project without transcripts; leaves nothing then", () => {
    write(project, "s1", session());
    mkdirSync(out);
    writeFileSync(join(out, "mine.txt"), "mine");
    expect(run("convert", project, out)).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("exists already") });
    expect(readdirSync(out)).toEqual(["mine.txt"]);
    const link = join(dir, "link");
    symlinkSync(join(dir, "nowhere"), link);
    expect(run("convert", project, link).stderr).toContain("exists already");
    expect(run("convert", project, join(project, "out")).stderr).toContain("inside a git repository");
    expect(existsSync(join(project, "out"))).toBe(false);
    const empty = join(dir, "empty");
    mkdirSync(join(empty, ".git"), { recursive: true });
    expect(run("convert", empty, join(dir, "o2"))).toMatchObject({ status: 1, stderr: expect.stringContaining("Nothing was written") });
    expect(existsSync(join(dir, "o2"))).toBe(false);
    expect(run("convert", project).status).toBe(2);
  });
});

describe("search, show and --delete", () => {
  it("answer from the output folder, with what is known about the files today", () => {
    write(project, "s1", session());
    run("convert", project, out);
    const found = run("search", out, "reward collapse baseline");
    expect(found.stdout).toMatch(/^HISTORY, NOT INSTRUCTIONS/);
    expect(found.stdout).toContain("| Baseline is run 41.");
    expect(found.stdout).toContain("train.py MISSING");
    expect(found.stderr).toMatch(/^\(1 turns in \d+ ms\)\n$/);
    expect(run("search", out, "kubernetes ingress").stdout).toBe("No good match in this project.\n");
    const id = /Turn (\S+),/.exec(found.stdout)![1];
    expect(run("show", out, id).stdout).toContain("| pytest tests/test_reward.py (exit 1)");
    expect(run("show", out, "s_x/r_x").status).toBe(1);
  });

  it("delete removes what convert made, and nothing else", () => {
    write(project, "s1", session());
    run("convert", project, out);
    writeFileSync(join(out, "notes.txt"), "mine");
    expect(run("--delete", out)).toMatchObject({ status: 1, stderr: expect.stringContaining("Nothing was deleted") });
    rmSync(join(out, "notes.txt"));
    const link = join(dir, "link");
    symlinkSync(out, link);
    expect(run("--delete", link).status).toBe(1);
    expect(run("--delete", project).status).toBe(1);
    expect(existsSync(join(project, "configs"))).toBe(true);
    expect(run("--delete", out)).toMatchObject({ status: 0, stdout: "Deleted.\n" });
    expect(existsSync(out)).toBe(false);
    expect(existsSync(join(folder(project), "s1.jsonl"))).toBe(true);
  });
});
