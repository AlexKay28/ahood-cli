import { describe, expect, it } from "vitest";
import { checkKey, classifyCommand, classifyToolKind, failureClassFromExit, normalizedCheck, toolInfoFromShell } from "../../src/tracker/classify.js";
import { validateEvent } from "../../src/tracker/agent-activity/schema.js";

describe("classifyCommand", () => {
  it.each([
    ["npm test", "test"],
    ["npm t", "test"],
    ["npm run test:unit", "test"],
    ["pnpm test", "test"],
    ["pnpm -r test", "test"],
    ["pnpm --filter web test", "test"],
    ["yarn test", "test"],
    ["bun test", "test"],
    ["bun run test", "test"],
    ["npx vitest run", "test"],
    ["node_modules/.bin/vitest run tests/a.test.ts", "test"],
    ["jest --ci", "test"],
    ["pytest -q tests/", "test"],
    ["python -m pytest", "test"],
    ["uv run pytest", "test"],
    ["go test ./...", "test"],
    ["cargo test --workspace", "test"],
    ["make test", "test"],
    ["CI=1 npm test", "test"],
    ["cd app && npm test", "test"],
    ["npm test 2>&1 | tail -20", "test"],
    ["eslint .", "lint"],
    ["npx eslint src", "lint"],
    ["ruff check .", "lint"],
    ["tsc --noEmit", "lint"],
    ["npx tsc --noEmit -p tsconfig.json", "lint"],
    ["npm run lint", "lint"],
    ["npm run typecheck", "lint"],
    ["make lint", "lint"],
    ["cargo clippy", "lint"],
    ["go vet ./...", "lint"],
    ["tsc -p tsconfig.json", "build"],
    ["tsc", "build"],
    ["next build", "build"],
    ["npm run build", "build"],
    ["cargo build --release", "build"],
    ["go build ./...", "build"],
    ["make", "build"],
    ["make build", "build"],
    ["git apply fix.patch", "file_change"],
    ["sed -i s/a/b/ file.ts", "file_change"],
    ["ls -la", "other"],
    ["git status", "other"],
    ["npm install", "other"],
    ["make ci", "other"],
    ["", "other"],
  ])("%j is %s", (command, expected) => {
    expect(classifyCommand(command)).toBe(expected);
  });

  it("does not see test in an argument or a quoted string", () => {
    expect(classifyCommand('echo "npm test"')).toBe("other");
    expect(classifyCommand("grep -r test src")).toBe("other");
  });

  it("names the harness's edit tools as file changes", () => {
    for (const tool of ["Edit", "Write", "MultiEdit", "apply_patch"]) expect(classifyToolKind(tool)).toBe("file_change");
    expect(classifyToolKind("Bash")).toBe("other");
  });
});

describe("failureClassFromExit", () => {
  it("is null for success and for an unreported code (unknown is not zero)", () => {
    expect(failureClassFromExit(0)).toBeNull();
    expect(failureClassFromExit(null)).toBeNull();
    expect(failureClassFromExit(undefined)).toBeNull();
  });
  it.each([
    [1, "exit_nonzero"],
    [2, "exit_nonzero"],
    [124, "timeout"],
    [126, "not_executable"],
    [127, "command_not_found"],
    [130, "interrupted"],
    [137, "killed"],
    [139, "crashed"],
    [143, "terminated"],
    [134, "signal"],
  ])("%i is %s", (code, klass) => expect(failureClassFromExit(code)).toBe(klass));
});

describe("check_key", () => {
  const secret = Buffer.alloc(32, 7);
  const other = Buffer.alloc(32, 9);

  it("is stable across runs of the same check and independent of what varies", () => {
    const same = [
      "npm test",
      "npm run test",
      "cd packages/app && npm test",
      "CI=1 FOO=bar npm test",
      "npm test 2>&1 | tail -5",
      "sudo npm test",
    ].map((c) => checkKey(secret, c));
    expect(new Set(same).size).toBe(1);
    expect(checkKey(secret, "pytest tests/a.py -k one")).toBe(checkKey(secret, "pytest tests/b.py -k two"));
    expect(checkKey(secret, "vitest run --reporter=dot")).toBe(checkKey(secret, "vitest run --reporter=verbose"));
    expect(checkKey(secret, "pytest --maxfail 1 -q")).toBe(checkKey(secret, "pytest -q --maxfail 3"));
  });

  it("separates different checks", () => {
    const keys = ["npm test", "npm run lint", "npm run build", "go test ./...", "cargo test", "pytest", "eslint ."].map((c) => checkKey(secret, c));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("is keyed: another device's secret gives another key, and the key shape is opaque", () => {
    expect(checkKey(secret, "npm test")).not.toBe(checkKey(other, "npm test"));
    expect(checkKey(secret, "npm test")).toMatch(/^ck_[0-9a-f]{16}$/);
  });

  it("never contains anything from the command", () => {
    const key = checkKey(secret, "API_TOKEN=sk-live-abcdef1234567890 npm test --token=hunter2hunter2")!;
    expect(key).not.toMatch(/sk-live|hunter2|abcdef/);
    expect(normalizedCheck("npm test --token=hunter2hunter2")).not.toContain("hunter2");
  });

  it("normalization drops paths, values and numbers", () => {
    expect(normalizedCheck("pytest tests/unit/test_a.py -k name --maxfail=3")).toBe("pytest --maxfail -k");
    expect(normalizedCheck("go test ./pkg/... -run TestX")).toBe("go test -run");
    expect(normalizedCheck("cargo test foo")).toBe("cargo test");
    expect(normalizedCheck("make test")).toBe("make test");
  });

  it("returns null for an empty command", () => {
    expect(checkKey(secret, "")).toBeNull();
  });
});

describe("toolInfoFromShell", () => {
  const secret = Buffer.alloc(32, 7);

  it("yields a schema-valid ToolInfo with no command or output in it", () => {
    const info = toolInfoFromShell(
      { command: "ANTHROPIC_API_KEY=sk-ant-api03-ABCDEFGHIJKLMNOP npm test", exitCode: 1, durationMs: 1234.6, output: "Authorization: Bearer abcdef0123456789abcdef" },
      secret,
    );
    expect(info).toMatchObject({ kind: "shell", category: "test", exit_code: 1, failure_class: "exit_nonzero", duration_ms: 1235 });
    const text = JSON.stringify(info);
    expect(text).not.toMatch(/sk-ant|Bearer|abcdef0123|ANTHROPIC/);
    const event = {
      schema_version: 1,
      event: "tool.failed",
      event_id: "evt_1",
      seq: 1,
      timestamp: "2026-12-15T12:00:00Z",
      connection_id: "c",
      project_id: "p",
      harness: "codex",
      session_id: "s",
      agent_id: null,
      parent_agent_id: null,
      task_ref: null,
      provenance: {},
      tool: info,
    };
    expect(validateEvent(event).ok).toBe(true);
  });

  it("keeps exit_code null when the harness reported none", () => {
    expect(toolInfoFromShell({ command: "npm test" }, secret)).toMatchObject({ exit_code: null, failure_class: null });
  });
});
