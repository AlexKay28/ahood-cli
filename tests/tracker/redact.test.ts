import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { enableProject, readDeviceSecret } from "../../src/tracker/consent.js";
import { toolInfoFromShell } from "../../src/tracker/classify.js";
import { appendEvent, readDropped, readEvents } from "../../src/tracker/queue.js";
import { admitEvent, looksSecret } from "../../src/tracker/redact.js";
import { recordEvent, sampleToolEvent } from "../../src/tracker/record.js";
import { trackerHome } from "../../src/tracker/paths.js";
import { allFiles, makeEvent, tempTrackerHome } from "./helpers.js";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Credentials the tracker must never write, in the shapes they leak in. Prefixes are split so
// the repository's own push protection does not mistake these fakes for real tokens.
const SECRETS = [
  "sk-ant-api03-Zk9QxLmN3pRsTuVwXyZ0123456789abcdEFGH",
  "gh" + "p_1234567890abcdefghijklmnopqrstuvwxyzAB",
  "github" + "_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz0123",
  "AKIAIOSFODNN7EXAMPLE",
  "xo" + "xb-1234567890-abcdefghijklmnop",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r",
  "hunter2-correct-horse-battery",
  "s3cr3tP4ssw0rd!",
];

describe("redaction: planted credentials never reach the queue", () => {
  let project: string;
  let cwd: string;
  const saved = process.env.AHOOD_TRACKER_HOME;

  beforeEach(() => {
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    cwd = mkdtempSync(join(tmpdir(), "ahood-redact-cwd-"));
    mkdirSync(join(cwd, ".git"));
    project = enableProject(cwd).consent.project_id;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AHOOD_TRACKER_HOME;
    else process.env.AHOOD_TRACKER_HOME = saved;
  });

  function eventFor(command: string, output: string) {
    const secret = readDeviceSecret()!;
    return makeEvent(project, {
      event: "tool.failed",
      turn_id: undefined,
      tool: toolInfoFromShell({ command, exitCode: 1, output }, secret),
    });
  }

  it("credentials in a command's arguments, env and URL, and in its output, leave nothing in any file", () => {
    const commands = [
      `ANTHROPIC_API_KEY=${SECRETS[0]} npm test`,
      `GITHUB_TOKEN=${SECRETS[1]} npm run build`,
      `curl -H "Authorization: Bearer ${SECRETS[5]}" https://api.example.com && npm test`,
      `npm test -- --token=${SECRETS[2]} --password ${SECRETS[7]}`,
      `git clone https://deploy:${SECRETS[6]}@github.com/acme/private.git && pytest`,
      `AWS_ACCESS_KEY_ID=${SECRETS[3]} make test`,
      `SLACK=${SECRETS[4]} eslint .`,
    ];
    for (const command of commands) {
      const output = `FAIL\nAuthorization: Bearer ${SECRETS[5]}\npassword=${SECRETS[7]}\n${SECRETS.join("\n")}`;
      const result = recordEvent(cwd, eventFor(command, output));
      expect(result.status, command).toBe("queued");
    }
    const files = allFiles(trackerHome());
    expect(files.some((f) => f.path.includes("seg-"))).toBe(true);
    for (const f of files) {
      for (const secret of SECRETS) expect(f.text, `${f.path} leaks ${secret.slice(0, 8)}`).not.toContain(secret);
      expect(f.text).not.toMatch(/Authorization|Bearer|password|ANTHROPIC|GITHUB_TOKEN|curl|git clone/i);
    }
  });

  it("a credential smuggled into an identifier field is caught by the scan, dropped and counted", () => {
    for (const [i, secret] of SECRETS.slice(0, 4).entries()) {
      const r = appendEvent(project, makeEvent(project, { task_ref: secret, event_id: `evt_s${i}` }));
      expect(r).toEqual({ status: "dropped", reason: "secret" });
    }
    expect(readEvents(project).events).toEqual([]);
    expect(readDropped(project)).toMatchObject({ secret: 4, total: 4 });
    for (const f of allFiles(trackerHome())) for (const s of SECRETS) expect(f.text).not.toContain(s);
  });

  it("an event with an unlisted field cannot be enqueued, and the field's value is not kept anywhere", () => {
    for (const key of ["prompt", "command", "path", "error", "output", "env"]) {
      const r = appendEvent(project, makeEvent(project, { [key]: "unlisted-value-xyz" }));
      expect(r).toEqual({ status: "dropped", reason: "invalid" });
    }
    const nested = makeEvent(project, { event: "tool.completed", turn_id: undefined, tool: { kind: "shell", category: "test", command: "npm test unlisted-value-xyz" } });
    expect(appendEvent(project, nested)).toEqual({ status: "dropped", reason: "invalid" });
    expect(readEvents(project).events).toEqual([]);
    expect(readDropped(project).invalid).toBe(7);
    for (const f of allFiles(trackerHome())) expect(f.text).not.toContain("unlisted-value-xyz");
  });

  it("does not write when the event names another project", () => {
    expect(appendEvent(project, makeEvent("prj_someone_else"))).toEqual({ status: "dropped", reason: "wrong_project" });
    expect(readEvents(project).events).toEqual([]);
  });

  it("the preview sample is built through the gate and carries no command or output", () => {
    const sample = sampleToolEvent();
    expect(admitEvent(sample).ok).toBe(true);
    // The command's words never appear; the only trace of it is a member of the closed check_label vocabulary.
    const text = JSON.stringify(sample).replace('"check_label":"npm run test"', "");
    expect(text).not.toMatch(/sample-not-a-secret|API_TOKEN|Bearer|npm run test|--reporter/);
    expect((sample as { tool: { check_label?: string } }).tool.check_label).toBe("npm run test");
  });

  it("looksSecret recognises the credential shapes and passes plain identifiers", () => {
    for (const s of SECRETS.slice(0, 6)) expect(looksSecret(s), s).toBe(true);
    expect(looksSecret("password=hunter2hunter2")).toBe(true);
    expect(looksSecret("https://u:p4ss@host/x")).toBe(true);
    for (const ok of ["evt_1a2b3c4d5e6f", "ck_0123456789abcdef", "claude-opus-4-5-20251101", "observed:hook", "turn_1", "550e8400-e29b-41d4-a716-446655440000"]) {
      expect(looksSecret(ok), ok).toBe(false);
    }
  });

  it("nothing is created for a directory with no consent", () => {
    const other = mkdtempSync(join(tmpdir(), "ahood-redact-other-"));
    const before = allFiles(trackerHome()).map((f) => f.path).sort();
    expect(recordEvent(other, makeEvent(project))).toEqual({ status: "skipped", reason: "not_enabled" });
    // The one thing a skip leaves is the note that this folder was not tracked (ahood#2176).
    expect(allFiles(trackerHome()).map((f) => f.path).sort()).toEqual([...before, join(trackerHome(), "skipped.json")].sort());
    expect(existsSync(join(trackerHome(), "queue", "prj_none"))).toBe(false);
  });
});
