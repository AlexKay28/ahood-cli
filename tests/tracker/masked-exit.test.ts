import { describe, expect, it } from "vitest";
import { mapClaudeHook, newSessionState } from "../../src/tracker/adapters/claude-map.js";
import { createOpencodeMapper, type RawOpencodeEvent } from "../../src/tracker/adapters/opencode-map.js";
import { validateEvent } from "../../src/tracker/agent-activity/schema.js";
import { checkExitHidden, classifyCommand, toolInfoFromShell } from "../../src/tracker/classify.js";

// ahood-cli#323: whether the exit code a harness reports is the check's own is decided from the SHAPE of the command.
// "Kept" means: exit 0 cannot happen unless the check ran and passed.
const SECRET = Buffer.alloc(32, 7);

describe("shapes that keep the check's exit code", () => {
  it.each([
    "npm test",
    "npm test;",
    "npm test # | tail, it's only a comment",
    "npm test > out.log 2>&1",
    "npm test &> out.log",
    "npm test >& out.log",
    "npm test 2>&1 >/dev/null",
    "npm test > >(tee out.log) 2>&1",
    "npm test <<< input",
    "npm test -- -t 'a | b; c || true'",
    'npm test -- -t "a | b && c; echo $?"',
    "npm test -- -t a\\|b",
    "npm test -- \\\n  --reporter dot",
    "cd app && npm test",
    "cd app; npm test",
    "npm run lint && npm test",
    "npm run build && npm test && echo ok",
    "ls | tail -1; npm test",
    "sleep 5 & npm test",
    "[ -d node_modules ] || npm ci && npm test",
    "echo input | npm test",
    "(cd app && npm test)",
    "{ cd app; npm test; }",
    "for i in 1 2; do sleep 1; done; npm test",
    "[[ -f a && -f b ]] && npm test",
    // pipefail
    "set -o pipefail; npm test | tail -5",
    "set -o pipefail && npm test 2>&1 | tail -5",
    "set -euo pipefail\nnpm test | tee out.log",
    "cd app && set -o pipefail && npm test | tail",
    "(set -o pipefail; npm test | tail)",
    "set -o pipefail; (npm test | tail)",
    // set -e and PIPESTATUS count only in a bash of their own: see the hidden list
    "bash -c 'set -e; npm test; echo done'",
    "bash -ec 'npm test; echo done'",
    "bash -c 'set -eo pipefail; npm test | tail; echo done'",
    "bash -c 'npm test | tail; exit ${PIPESTATUS[0]}'",
    "bash -c 'npm test 2>&1 | tail -5; rc=${PIPESTATUS[0]}; echo $rc; exit $rc'",
    "bash -ec 'npm test; echo done' && echo ok",
    "bash -ec '(npm test && echo ok); echo done'",
    "bash -ec '{ npm test && echo ok; }'",
    // printing the saved status, with its name in the text, does not change it
    'npm test; code=$?; echo "exit code: $code"; exit $code',
    'npm test; status=$?; echo "status $status"; exit $status',
    'npm test; code=$?; echo "code=${code}"; exit $code',
    'npm test; code=$?; echo "code ${code:-none}" >&2; exit $code',
    "npm test; code=$?; printf 'code %s\\n' \"$code\"; exit $code",
    // a failure branch that cannot succeed
    "npm test || exit 1",
    "npm test || false",
    "npm test || { echo failed; exit 1; }",
    "npm test || { rc=$?; tail out.log; exit $rc; }",
    // the status is saved and handed back
    "npm test; exit $?",
    "npm test > out.log 2>&1; rc=$?; tail -5 out.log; exit $rc",
    'npm test > out.log; rc=$?; tail out.log; echo "exit=$rc"; exit "${rc}"',
    "make -k test",
    "make -Cnative test",
    "flock -n /tmp/a.lock npm test",
    "flock -E 5 /tmp/a.lock npm test",
    // an assignment    // an assignment has the status of its substitution
    "out=$(npm test 2>&1)",
    'out="$(npm test 2>&1)"; rc=$?; echo "$out"; exit $rc',
  ])("%j", (command) => {
    expect(["test", "lint", "build"]).toContain(classifyCommand(command));
    expect(checkExitHidden(command)).toBe(false);
  });
});

describe("shapes that hide the check's exit code", () => {
  it.each([
    "npm test | tail -5",
    "npm test 2>&1 | tail -5",
    "npm test |& tee out.log",
    "npm test 2>&1 | grep -E 'a|b' | head",
    "cd app && npm test | tail",
    "npm test || true",
    "npm test || :",
    "npm test || echo failed",
    "npm test || exit 0",
    "npm test || { echo failed; exit 0; }",
    "npm test; echo $?",
    'npm test; echo "exit=$?"',
    "npm test\necho done",
    "npm test; true",
    "npm test && echo ok || echo failed",
    "npm run lint; npm test",
    "npm test &",
    "npm test > out.log 2>&1 &",
    "npm test & wait",
    "! npm test",
    "(npm test | tail)",
    "(npm test) | tail",
    "{ npm test; } 2>&1 | tail",
    "(npm test; echo done)",
    "npm test | tail; echo ${PIPESTATUS[0]}",
    "npm test | tail; exit $?",
    "npm test | tail; exit ${PIPESTATUS[1]}",
    "cat x | npm test | tail; exit ${PIPESTATUS[0]}",
    "npm test; rc=$?; echo $rc",
    "npm test; rc=$?; rc=0; exit $rc",
    "npm test; rc=$?; other; exit $status",
    "npm test; rc='$?'; exit $rc",
    // pipefail that is not in force
    "set -o pipefail; set +o pipefail; npm test | tail",
    "(set -o pipefail); npm test | tail",
    "false && set -o pipefail; npm test | tail",
    "npm test | tail; set -o pipefail",
    "echo 'set -o pipefail'; npm test | tail",
    // Claude Code runs `eval '<command>' && pwd`, and on the left of `&&` bash ignores set -e everywhere in it
    "set -e; npm test; echo done",
    "set -eo pipefail; npm test | tail; echo done",
    "(set -e; npm test; echo done)",
    "out=$(set -e; npm test; echo done)",
    // zsh calls it pipestatus: there `exit ${PIPESTATUS[0]}` is a bare `exit`, with the last command's code
    "npm test | tail; exit ${PIPESTATUS[0]}",
    "npm test 2>&1 | tail -5; rc=${PIPESTATUS[0]}; echo $rc; exit $rc",
    "zsh -c 'npm test | tail; exit ${PIPESTATUS[0]}'",
    // the saved status is changed before it is handed back
    "npm test; rc=$?; : $((rc=0)); exit $rc",
    "npm test; rc=$?; ((rc=0)); exit $rc",
    "npm test; rc=$?; rc+=0; exit $rc",
    "npm test; rc=$?; let rc-=1; exit $rc",
    "npm test; rc=$?; read -r rc < f; exit $rc",
    "npm test; rc=$?; unset rc; exit $rc",
    "npm test; rc=$?; . ./env.sh; exit $rc",
    "npm test; rc=$?; eval \"$x\"; exit $rc",
    "npm test || { rc=$?; ((rc=0)); exit $rc; }",
    "npm test; code=$?; printf -v code 0; exit $code",
    "npm test; code=$?; printf '%n' code; exit $code",
    'npm test; code=$?; echo "code $((code=0))"; exit $code',
    'npm test; code=$?; echo "code $((1 + (code=0)))"; exit $code',
    'npm test; code=$?; echo "code $[code=0]"; exit $code',
    'npm test; code=$?; echo "${code:=0}"; exit $code',
    'npm test; code=$?; echo "${x:=$((code=0))}"; exit $code',
    'npm test; code=$?; echo "code $(code=0)"; exit $code',
    // set -e ignores a brace group whose failure came from the left of an and-or list in it
    "bash -ec '{ npm test && echo ok; }; echo done'",
    "bash -ec '{ { npm test && echo ok; }; }; echo done'",
    "bash -ec '{ { npm test && echo ok; }; echo a; }; echo done'",
    "bash -ec '(npm test && echo ok; echo a); echo done'",
    "bash -ec 'npm test && echo ok; echo done'",
    // the tool itself is told to say 0
    "make -i test",
    "make -ki test",
    "make --ignore-errors test",
    "flock -n -E 0 /tmp/a.lock npm test",
    "flock -nE0 /tmp/a.lock npm test",
    "flock -n --conflict-exit-code=0 /tmp/a.lock npm test",
    "flock -n -E 0 /tmp/a.lock -c 'npm test'",
    // set -e does not reach a check on the left of an and-or list
    "set -e; npm test && echo ok; echo done",
    "set -e; npm test || true; echo done",
    "(set -e; npm test; echo done) && echo ok",
    "bash -c '(set -e; npm test; echo done) && echo ok'",
    // the check may not have run at all
    "[ -f skip ] || npm test",
    "[ -f skip ] && exit 0; npm test",
    "if [ -f skip ]; then exit 0; fi; npm test",
    // loops, conditions and functions
    "if npm test; then echo ok; fi",
    "for i in 1 2 3; do npm test; done",
    "while ! npm test; do sleep 1; done",
    "f() { npm test; }; cd x && npm test",
    // a substitution whose status goes nowhere
    'echo "$(npm test)"',
    "export OUT=$(npm test)",
    "out=$(npm test | tail)",
    "npm test; trap",
    // unbalanced: the shape is not known
    "npm test 'unterminated",
  ])("%j", (command) => {
    expect(["test", "lint", "build"]).toContain(classifyCommand(command));
    expect(checkExitHidden(command)).toBe(true);
  });
});

describe("what is recorded", () => {
  it("a hidden status is null for a check, whatever the harness reported", () => {
    for (const exitCode of [0, 1]) expect(toolInfoFromShell({ command: "npm test | tail", exitCode }, SECRET)).toMatchObject({ category: "test", exit_code: null, failure_class: null });
    expect(toolInfoFromShell({ command: "npm test", exitCode: 1 }, SECRET)).toMatchObject({ exit_code: 1, failure_class: "exit_nonzero" });
  });

  it("a command that is not a check keeps the code of the whole line", () => {
    expect(toolInfoFromShell({ command: "ls | head", exitCode: 0 }, SECRET)).toMatchObject({ category: "other", exit_code: 0 });
    expect(checkExitHidden("ls | head")).toBe(false);
  });

  it("a heredoc body and a quoted commit message are not commands", () => {
    expect(classifyCommand("cat > run.sh <<'EOF'\nnpm test | tail\nEOF")).toBe("other");
    expect(classifyCommand("git commit -m \"$(cat <<'EOF'\nit's (a) fix; npm test | tail\nEOF\n)\"")).toBe("other");
    expect(checkExitHidden("cat <<EOF > x\nit's | odd\nEOF\nnpm test")).toBe(false);
  });

  it("reads a long or deeply nested command quickly and without throwing", () => {
    const start = performance.now();
    expect(classifyCommand(`cat > f <<'EOF'\n${"it's (a | b) && $( `x\n".repeat(40000)}EOF\nnpm test`)).toBe("test");
    for (const c of ["(".repeat(50000), "$(".repeat(50000), '"$('.repeat(20000), "`".repeat(50001), "a=(".repeat(20000), "${".repeat(50000), "$((".repeat(20000), "[[ ".repeat(20000)]) expect(() => toolInfoFromShell({ command: `npm test ${c}`, exitCode: 0 }, SECRET)).not.toThrow();
    expect(performance.now() - start).toBeLessThan(1500);
  });
});

const ctx = { now: new Date("2026-12-15T12:00:00Z"), projectId: "prj_test", secret: SECRET, readRequests: () => [] };
const claude = (over: Record<string, unknown>) =>
  mapClaudeHook({ session_id: "s1", tool_name: "Bash", tool_use_id: "toolu_1", ...over }, newSessionState(ctx.now), ctx)[0] as Record<string, unknown>;

describe("Claude Code", () => {
  it("PostToolUse of a piped check is completed with a null exit code, and says why", () => {
    const e = claude({ hook_event_name: "PostToolUse", tool_input: { command: "npm test 2>&1 | tail -5" } });
    expect(e).toMatchObject({ event: "tool.completed", tool: { category: "test", exit_code: null, failure_class: null }, provenance: { exit_code: "derived:hidden_by_shape" } });
    expect(validateEvent({ ...e, seq: 1 }).ok).toBe(true);
  });

  it("a non-zero code that belongs to a later command is not a failed check either", () => {
    const e = claude({ hook_event_name: "PostToolUseFailure", tool_input: { command: "npm test | grep FAIL" }, error: "Exit code 1\n" });
    expect(e).toMatchObject({ event: "tool.completed", tool: { exit_code: null, failure_class: null } });
  });

  it("a hidden check that was interrupted or never ran to an exit code is still a failed tool call", () => {
    const interrupted = claude({ hook_event_name: "PostToolUseFailure", tool_input: { command: "npm test | tail" }, error: "Exit code 137\n", is_interrupt: true });
    expect(interrupted).toMatchObject({ event: "tool.failed", tool: { exit_code: null, failure_class: "interrupted" } });
    const refused = claude({ hook_event_name: "PostToolUseFailure", tool_input: { command: "npm test | tail" }, error: "refused" });
    expect(refused).toMatchObject({ event: "tool.failed", tool: { exit_code: null, failure_class: "tool_error" } });
  });

  it("a command that was only started in the background has no exit code yet", () => {
    for (const over of [
      { tool_input: { command: "npm test", run_in_background: true } },
      { tool_input: { command: "npm test", run_in_background: "true" } },
      { tool_input: { command: "npm test" }, tool_response: { backgroundTaskId: "b1", stdout: "" } },
      { tool_input: { command: "sleep 100", run_in_background: true } },
    ]) {
      expect(claude({ hook_event_name: "PostToolUse", ...over })).toMatchObject({ event: "tool.completed", tool: { exit_code: null, failure_class: null }, provenance: { exit_code: "derived:background" } });
    }
    for (const tool_response of [undefined, "backgroundTaskId", { stdout: "backgroundTaskId" }, { backgroundTaskId: null }]) {
      expect(claude({ hook_event_name: "PostToolUse", tool_input: { command: "npm test", run_in_background: false }, tool_response })).toMatchObject({ tool: { exit_code: 0 } });
    }
  });

  it("plain checks and pipefail keep the real code", () => {
    expect(claude({ hook_event_name: "PostToolUse", tool_input: { command: "npm test" } })).toMatchObject({ tool: { exit_code: 0 }, provenance: { exit_code: "inferred:post_tool_use" } });
    expect(claude({ hook_event_name: "PostToolUseFailure", tool_input: { command: "set -o pipefail; npm test | tail" }, error: "Exit code 1\n" })).toMatchObject({ event: "tool.failed", tool: { exit_code: 1 } });
  });
});

describe("OpenCode", () => {
  const run = (command: string, exit: number) => {
    const mapper = createOpencodeMapper({ projectId: "prj_test", secret: SECRET });
    const at = (type: string, data: Record<string, unknown>, n: number) => mapper.map({ id: `evt_${n}`, type, created: 1765800000000 + n, data: { sessionID: "ses_1", ...data } } as unknown as RawOpencodeEvent);
    at("session.created", {}, 1);
    at("session.tool.input.started", { id: "call_1", name: "shell" }, 2);
    at("session.tool.called", { id: "call_1", input: { command } }, 3);
    return at("session.tool.success", { id: "call_1", metadata: { exit } }, 4).at(-1) as unknown as Record<string, unknown>;
  };

  it("applies the same rule to the exit code in the event's metadata", () => {
    for (const exit of [0, 1]) expect(run("npm test | tail", exit)).toMatchObject({ event: "tool.completed", tool: { exit_code: null, failure_class: null }, provenance: { exit_code: "derived:hidden_by_shape" } });
    expect(run("npm test", 1)).toMatchObject({ event: "tool.failed", tool: { exit_code: 1 } });
  });
});
