import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consentFor, enableProject, resolveConsentRoot, resolveProjectRoot } from "../../src/tracker/consent.js";
import { recordEvent } from "../../src/tracker/record.js";
import { tempTrackerHome } from "./helpers.js";

// ahood#2175: a linked worktree's `.git` is a file; its sessions belong to the main repository. Real git, real directories.

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

describe("project root of a git worktree", () => {
  const saved = process.env.AHOOD_TRACKER_HOME;
  let base: string;
  let repo: string;

  beforeEach(() => {
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    base = realpathSync(mkdtempSync(join(tmpdir(), "ahood-worktree-test-")));
    repo = join(base, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    writeFileSync(join(repo, "a.txt"), "a");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved;
    rmSync(base, { recursive: true, force: true });
  });

  it("a worktree inside the repository resolves to the repository", () => {
    const wt = join(repo, ".claude", "worktrees", "x");
    git(repo, "worktree", "add", "-q", wt, "-b", "x");
    expect(resolveProjectRoot(wt)).toBe(repo);
  });

  it("a worktree outside the repository resolves to the repository", () => {
    const wt = join(base, "elsewhere");
    git(repo, "worktree", "add", "-q", wt, "-b", "y");
    expect(resolveProjectRoot(wt)).toBe(repo);
  });

  it("a nested subdirectory of a worktree resolves to the repository", () => {
    const wt = join(base, "wt");
    git(repo, "worktree", "add", "-q", wt, "-b", "z");
    mkdirSync(join(wt, "src", "deep"), { recursive: true });
    expect(resolveProjectRoot(join(wt, "src", "deep"))).toBe(repo);
  });

  it("a plain repository still resolves to itself, and a directory with no repository to itself", () => {
    mkdirSync(join(repo, "sub"));
    expect(resolveProjectRoot(join(repo, "sub"))).toBe(repo);
    const loose = join(base, "loose");
    mkdirSync(loose);
    expect(resolveProjectRoot(loose)).toBe(loose);
  });

  it("a submodule stays its own project", () => {
    const upstream = join(base, "upstream");
    mkdirSync(upstream);
    git(upstream, "init", "-q");
    writeFileSync(join(upstream, "u.txt"), "u");
    git(upstream, "add", ".");
    git(upstream, "commit", "-q", "-m", "init");
    execFileSync("git", ["-c", "protocol.file.allow=always", "-c", "user.email=t@example.com", "-c", "user.name=t", "submodule", "add", "-q", upstream, "vendor/sub"], { cwd: repo, stdio: "pipe" });
    const sub = join(repo, "vendor", "sub");
    expect(resolveProjectRoot(sub)).toBe(sub);
  });

  it("a broken pointer falls back to the directory holding the .git file", () => {
    const dir = join(base, "broken");
    mkdirSync(dir);
    writeFileSync(join(dir, ".git"), `gitdir: ${join(base, "nowhere", ".git", "worktrees", "gone")}\n`);
    expect(resolveProjectRoot(dir)).toBe(dir);
    const garbage = join(base, "garbage");
    mkdirSync(garbage);
    writeFileSync(join(garbage, ".git"), "not a pointer");
    expect(resolveProjectRoot(garbage)).toBe(garbage);
  });

  it("a worktree whose main repository is gone falls back to the worktree", () => {
    const wt = join(base, "orphan");
    git(repo, "worktree", "add", "-q", wt, "-b", "o");
    rmSync(repo, { recursive: true, force: true });
    expect(resolveProjectRoot(wt)).toBe(wt);
  });

  it("consent recorded for the repository covers its worktree", () => {
    const wt = join(base, "wt");
    git(repo, "worktree", "add", "-q", wt, "-b", "c");
    enableProject(repo);
    expect(resolveConsentRoot(wt)).toBe(repo);
    expect(recordEvent(wt, {}).status).not.toBe("skipped");
  });

  it("consent recorded under the worktree's own path (before this fix) is still honoured", () => {
    const wt = join(base, "wt");
    git(repo, "worktree", "add", "-q", wt, "-b", "l");
    enableProject(wt);
    expect(resolveProjectRoot(wt)).toBe(repo);
    expect(resolveConsentRoot(wt)).toBe(wt);
    expect(consentFor(resolveConsentRoot(wt))?.enabled).toBe(true);
  });

  it("with consent for both, the repository wins; with neither, the repository is named", () => {
    const wt = join(base, "wt");
    git(repo, "worktree", "add", "-q", wt, "-b", "b");
    expect(resolveConsentRoot(wt)).toBe(repo);
    enableProject(wt);
    enableProject(repo);
    expect(resolveConsentRoot(wt)).toBe(repo);
  });
});
