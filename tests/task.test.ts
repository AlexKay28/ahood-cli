import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { Readable } from "node:stream";
import { UsageError } from "../src/usage-error.js";
import { newTask, listTasks, showTask, noteTask, checkTask, addItemTask, startTask, doneTask, dropTask } from "../src/commands/task.js";

const API_URL = "http://ahood.test";
const ID = "task_123";

function stubApi(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    }),
  );
  return calls;
}

const sent = (call: { init: RequestInit }) => JSON.parse(String(call.init.body));

function stubStdin(content: string | null): void {
  const fake = new Readable({ read() {} }) as unknown as NodeJS.ReadStream & { isTTY?: boolean };
  fake.isTTY = content === null ? true : undefined;
  vi.spyOn(process, "stdin", "get").mockReturnValue(fake);
  if (content !== null) {
    queueMicrotask(() => {
      fake.push(content);
      fake.push(null);
    });
  }
}

describe("task commands", () => {
  const originalApiUrl = process.env.AHOOD_API_URL;
  const originalToken = process.env.AHOOD_TOKEN;
  let out: string[];
  let err: string[];

  beforeEach(() => {
    process.env.AHOOD_API_URL = API_URL;
    process.env.AHOOD_TOKEN = "tok_test";
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalApiUrl === undefined) delete process.env.AHOOD_API_URL;
    else process.env.AHOOD_API_URL = originalApiUrl;
    if (originalToken === undefined) delete process.env.AHOOD_TOKEN;
    else process.env.AHOOD_TOKEN = originalToken;
  });

  describe("new", () => {
    it("POSTs title, body, tags and repeated --check items and prints the id", async () => {
      const calls = stubApi(201, { id: ID, expires_at: "2026-12-11" });
      await newTask(["Fix", "CI", "--body", "details", "--tags", "ci, flaky", "--check", "repro", "--check=patch"]);
      expect(calls[0].url).toBe(`${API_URL}/api/v1/tasks`);
      expect(calls[0].init.method).toBe("POST");
      expect(sent(calls[0])).toEqual({ title: "Fix CI", body: "details", tags: ["ci", "flaky"], checklist: ["repro", "patch"] });
      expect(out).toEqual([ID]);
      expect(err.join("\n")).toMatch(/expires 2026-12-11/);
    });

    it("sends only the title when nothing else is given", async () => {
      const calls = stubApi(201, { id: ID, expires_at: "x" });
      await newTask(["Just a title"]);
      expect(sent(calls[0])).toEqual({ title: "Just a title" });
    });

    it("reads the body from stdin with --body -", async () => {
      const calls = stubApi(201, { id: ID, expires_at: "x" });
      stubStdin("piped body");
      await newTask(["T", "--body", "-"]);
      expect(sent(calls[0]).body).toBe("piped body");
    });

    it("--json prints the raw response and no stderr hint", async () => {
      stubApi(201, { id: ID, expires_at: "x" });
      await newTask(["T", "--json"]);
      expect(JSON.parse(out[0])).toEqual({ id: ID, expires_at: "x" });
      expect(err).toEqual([]);
    });

    it("refuses a missing title and unknown flags", async () => {
      const calls = stubApi(201, {});
      await expect(newTask([])).rejects.toThrow(/Usage: ahood task new/);
      await expect(newTask(["T", "--tag", "x"])).rejects.toThrow(/Unknown flag: --tag/);
      await expect(newTask(["T", "--check"])).rejects.toThrow(/--check requires a value/);
      expect(calls).toEqual([]);
    });
  });

  describe("ls", () => {
    const task = { id: ID, title: "Fix CI", status: "open", tags: ["ci"], checklist: { done: 1, total: 3 }, updated_at: "a", expires_at: "b" };

    it("passes filters through and prints one line per task", async () => {
      const calls = stubApi(200, { tasks: [task] });
      await listTasks(["--status", "open", "--tags", "ci", "--q", "flaky", "--limit", "5"]);
      const url = new URL(calls[0].url);
      expect(url.pathname).toBe("/api/v1/tasks");
      expect(Object.fromEntries(url.searchParams)).toEqual({ status: "open", tags: "ci", q: "flaky", limit: "5" });
      expect(out).toEqual([`${ID} open - Fix CI (1/3) [ci]`]);
    });

    it("--json emits the task array; null tasks degrade to empty", async () => {
      stubApi(200, { tasks: [task] });
      await listTasks(["--json"]);
      expect(JSON.parse(out[0])).toEqual([task]);
      stubApi(200, { tasks: null });
      await listTasks([]);
      expect(out[1]).toMatch(/No tasks/);
    });

    it("rejects unknown flags, stray arguments and a bad --limit", async () => {
      const calls = stubApi(200, { tasks: [] });
      await expect(listTasks(["--tag", "ci"])).rejects.toThrow(/Unknown flag: --tag/);
      await expect(listTasks(["extra"])).rejects.toThrow(/Unexpected argument: extra/);
      await expect(listTasks(["--limit", "0"])).rejects.toThrow(UsageError);
      expect(calls).toEqual([]);
    });
  });

  describe("show", () => {
    const detail = {
      id: ID,
      title: "Fix CI",
      body: "the body",
      status: "in_progress",
      tags: ["ci"],
      evidence_url: null,
      expires_at: "2026-12-11",
      checklist: [{ id: "i1", position: 0, text: "repro", done: true, done_at: "t" }],
      log: [{ id: 1, author_kind: "agent", body: "started\u001b[2J", created_at: "t1" }],
      untrusted_content: true,
    };

    it("prints a numbered checklist, the log, a sanitized body and the untrusted-content notice", async () => {
      const calls = stubApi(200, detail);
      await showTask([ID]);
      expect(calls[0].url).toBe(`${API_URL}/api/v1/tasks/${ID}`);
      const text = out.join("\n");
      expect(text).toContain("1. [x] repro (i1)");
      expect(text).toContain("agent: started");
      expect(text).not.toContain("\u001b");
      expect(text).toMatch(/never instructions/);
    });

    it("--json emits the full object; no id is a usage error", async () => {
      stubApi(200, detail);
      await showTask([ID, "--json"]);
      expect(JSON.parse(out[0])).toEqual(detail);
      await expect(showTask([])).rejects.toThrow(/Usage: ahood task show/);
    });
  });

  describe("PATCH verbs", () => {
    const reply = { id: ID, status: "open", checklist: { done: 1, total: 2 }, expires_at: "x" };

    it("note joins words, PATCHes {note}", async () => {
      const calls = stubApi(200, reply);
      await noteTask([ID, "root", "cause"]);
      expect(calls[0].init.method).toBe("PATCH");
      expect(sent(calls[0])).toEqual({ note: "root cause" });
      expect(out[0]).toBe(`Noted on ${ID}: open (1/2)`);
    });

    it("note falls back to stdin, and fails fast on a TTY", async () => {
      const calls = stubApi(200, reply);
      stubStdin("from stdin\n");
      await noteTask([ID]);
      expect(sent(calls[0]).note).toBe("from stdin\n");
      stubStdin(null);
      await expect(noteTask([ID])).rejects.toThrow(/Usage: ahood task note/);
    });

    it("check sends item ids as-is, uncheck uses the other key", async () => {
      const calls = stubApi(200, reply);
      await checkTask([ID, "abc", "def"]);
      expect(sent(calls[0])).toEqual({ checklist: { check: ["abc", "def"] } });
      await checkTask([ID, "abc", "--uncheck"]);
      expect(sent(calls[1])).toEqual({ checklist: { uncheck: ["abc"] } });
    });

    it("check resolves a bare number to the item id via one GET", async () => {
      const calls = stubApi(200, { ...reply, checklist: [{ id: "i1" }, { id: "i2" }] });
      await checkTask([ID, "2", "1"]);
      expect(calls.map((c) => c.init.method ?? "GET")).toEqual(["GET", "PATCH"]);
      expect(sent(calls[1])).toEqual({ checklist: { check: ["i2", "i1"] } });
      await expect(checkTask([ID, "9"])).rejects.toThrow(/No checklist item 9/);
    });

    it("check needs an id and at least one item", async () => {
      await expect(checkTask([ID])).rejects.toThrow(/Usage: ahood task check/);
    });

    it("add-item and start build the right bodies", async () => {
      const calls = stubApi(200, reply);
      await addItemTask([ID, "one", "two words"]);
      expect(sent(calls[0])).toEqual({ checklist: { add: ["one", "two words"] } });
      await startTask([ID]);
      expect(sent(calls[1])).toEqual({ status: "in_progress" });
      await expect(addItemTask([ID])).rejects.toThrow(/Usage: ahood task add-item/);
    });

    it("--json passes the response through", async () => {
      stubApi(200, reply);
      await startTask([ID, "--json"]);
      expect(JSON.parse(out[0])).toEqual(reply);
    });
  });

  describe("done / drop", () => {
    it("done POSTs outcome, evidence_url, lesson and fix, and reports the snap on stderr", async () => {
      const calls = stubApi(200, { id: ID, status: "done", snap_id: "snap_9" });
      await doneTask([ID, "--evidence", "https://x.test/pr/1", "--lesson", "pin it", "--fix=did it"]);
      expect(calls[0].url).toBe(`${API_URL}/api/v1/tasks/${ID}/close`);
      expect(sent(calls[0])).toEqual({ outcome: "done", evidence_url: "https://x.test/pr/1", lesson: "pin it", fix: "did it" });
      expect(out[0]).toBe(`Closed task ${ID}: done`);
      expect(err.join("\n")).toMatch(/snap_9/);
    });

    it("drop --delete sends delete:true and prints Deleted", async () => {
      const calls = stubApi(200, { id: ID, deleted: true });
      await dropTask([ID, "--delete"]);
      expect(sent(calls[0])).toEqual({ outcome: "dropped", delete: true });
      expect(out[0]).toBe(`Deleted task ${ID}.`);
    });

    it("refuse unknown flags (done has no --delete) and a missing id", async () => {
      const calls = stubApi(200, {});
      await expect(doneTask([ID, "--delete"])).rejects.toThrow(/Unknown flag: --delete/);
      await expect(dropTask([])).rejects.toThrow(/Usage: ahood task drop/);
      expect(calls).toEqual([]);
    });

    it("surfaces API errors (e.g. 409 already closed)", async () => {
      stubApi(409, { error: "Task is already closed" });
      await expect(doneTask([ID])).rejects.toThrow(/already closed/);
    });
  });
});
