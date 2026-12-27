import { describe, expect, it } from "vitest";
import { CHECK_LABELS } from "../../src/tracker/agent-activity/schema.js";
import { checkExitHidden, checkKey, checkLabel, classifyCommand } from "../../src/tracker/classify.js";

// ahood-cli#322: the common ways of running a check that used to be `other`, and the look-alikes that must stay so.
const SECRET = Buffer.alloc(32, 7);

describe("wrappers no longer hide the check behind them", () => {
  it.each([
    ["flock /tmp/heavy.lock npm test", "test"],
    ["flock -w 600 /tmp/heavy.lock npx vitest run", "test"],
    ["flock -n -E 5 /tmp/heavy.lock make lint", "lint"],
    ["flock --timeout=600 /tmp/heavy.lock make build", "build"],
    ["flock /tmp/heavy.lock -c 'npm test'", "test"],
    ["flock /tmp/a.lock env CI=1 timeout 600 nice -n 10 npx vitest run", "test"],
    ["env -u CI NODE_ENV=test npx vitest run", "test"],
    ["env -C app npm test", "test"],
    ["nice -n 10 npm run lint", "lint"],
    ["nice -10 npm test", "test"],
    ["ionice -c 3 npm test", "test"],
    ["stdbuf -oL npm test", "test"],
    ["timeout -k 5 600 npm test", "test"],
    ["timeout --signal=KILL 10m go test ./...", "test"],
    ["sudo -u ci npm test", "test"],
    ["/usr/bin/time -f %e npm test", "test"],
    ["exec npm test", "test"],
    ["uv run --with pytest-cov pytest", "test"],
    ["uv run --python 3.12 mypy .", "lint"],
    ["npx -p typescript tsc --noEmit", "lint"],
    ["bash -c 'npm test'", "test"],
    ["bash -lc 'cd app && npx tsc --noEmit'", "lint"],
    ["flock /tmp/a.lock bash -c 'cd app && npm test'", "test"],
    ["make -C packages/app test", "test"],
    ["make -j 4 test", "test"],
    ["command npm test", "test"],
    ["command -p npm test", "test"],
  ])("%j is %s", (command, category) => {
    expect(classifyCommand(command)).toBe(category);
  });

  it("the exit code goes through a wrapper, and is judged inside a nested shell", () => {
    expect(checkExitHidden("flock /tmp/a.lock timeout 600 npm test")).toBe(false);
    expect(checkExitHidden("flock /tmp/a.lock npm test | tail")).toBe(true);
    expect(checkExitHidden("bash -c 'cd app && npm test'")).toBe(false);
    expect(checkExitHidden("bash -c 'npm test | tail'")).toBe(true);
    expect(checkExitHidden("bash -o pipefail -c 'npm test | tail'")).toBe(false);
    expect(checkExitHidden("bash -euo pipefail -c 'npm test | tail; echo done'")).toBe(false);
    // the outer shell's pipefail does not reach the inner one, and the outer one expands "$?" before the inner runs
    expect(checkExitHidden("set -o pipefail; bash -c 'npm test | tail'")).toBe(true);
    expect(checkExitHidden("bash -c 'npm test; exit $?'")).toBe(false);
    expect(checkExitHidden('bash -c "npm test; exit $?"')).toBe(true);
  });

  it("a wrapped check has the same key as the bare one", () => {
    const bare = checkKey(SECRET, "npm test");
    for (const c of ["flock -w 9 /tmp/a.lock npm test", "nice -n 10 npm test", "bash -c 'npm test'", "PATH=$(ls | tail -1):$PATH npm test"]) expect(checkKey(SECRET, c), c).toBe(bare);
    expect(checkKey(SECRET, "make -C app test")).toBe(checkKey(SECRET, "make test"));
  });
});

describe("a substitution before the check does not hide it", () => {
  it.each([
    ["env PATH=$(ls -d $HOME/.nvm/versions/node/v24*/bin | tail -1):$PATH npx vitest run", "test"],
    ["PATH=$(ls -d ~/x/* | tail -1):$PATH npm run lint", "lint"],
    ['PATH="$(ls -d "$HOME"/x/* | tail -1):$PATH" npm test', "test"],
    ["PATH=`ls -d x/* | tail -1`:$PATH npm test", "test"],
    ["$(npm bin)/vitest run", "test"],
    ["flock /tmp/a.lock env PATH=$(ls | tail -1):$PATH make test", "test"],
    ["cd $(git rev-parse --show-toplevel) && npm test", "test"],
  ])("%j is %s", (command, category) => {
    expect(classifyCommand(command)).toBe(category);
    expect(checkExitHidden(command)).toBe(false);
  });
});

describe("make targets and runner scripts: only a name that says test, lint or build", () => {
  it.each([
    ["make test-changed", "test"],
    ["make test_unit", "test"],
    ["make test/api", "test"],
    ["make unit-tests", "test"],
    ["make e2e-test", "test"],
    ["make run-tests", "test"],
    ["make lint-web", "lint"],
    ["make typecheck", "lint"],
    ["make type-check", "lint"],
    ["make build-plugin", "build"],
    ["make -C test", "build"], // the default target, in a folder that happens to be called test
    ["tsx --test", "test"],
    ["tsx scripts/run-tests.ts", "test"],
    ["npx tsx tests/api.test.ts", "test"],
    ["node --import tsx tests/api.test.ts", "test"],
    ["node scripts/lint.mjs", "lint"],
    ["node build.mjs", "build"],
    ["bash scripts/test.sh", "test"],
    ["bash -x scripts/run-tests.sh", "test"],
    ["sh scripts/typecheck.sh", "lint"],
    ["./scripts/build.sh --prod", "build"],
    ["scripts/test-unit.sh", "test"],
  ])("%j is %s", (command, category) => {
    expect(classifyCommand(command)).toBe(category);
  });

  // Not guessed: the name does not say which kind of check it is, or says that no check runs.
  it.each([
    "make ci",
    "make ci-quick",
    "make check",
    "make verify",
    "make release-gate",
    "make perf-check",
    "make latest",
    "make contest",
    "make deploy-test",
    "make test-setup",
    "make test-db-up",
    "make test-clean",
    "make test-deps",
    "make test-deploy",
    "make test-db-create",
    "make test-keys",
    "make test-email",
    "make test-connection",
    "make build-push",
    // make prints, asks or touches: no check runs
    "make -n test",
    "make -kn test",
    "make --dry-run test",
    "make -q test",
    // a lookup, not a run
    "command -v vitest",
    "command -V eslint",
    "command -pv npx",
    "make build-clean",
    "make rebuild",
    "make -f build.mk deploy",
    "node scripts/ci-quick.mjs",
    "node scripts/build-index.mjs",
    "node scripts/deploy.js",
    "node server.js",
    "node -e 'run()' test.js",
    "tsx scripts/seed.ts",
    "bash scripts/setup-tests.sh",
    "bash -n scripts/test.sh",
    "bash scripts/deploy.sh test",
    "sh install.sh",
    "./test",
    "cat scripts/test.sh",
    "flock /tmp/a.lock sleep 5",
    "flock -u 9",
    "flock 9",
    "timeout 5 curl http://localhost/test",
    "env",
    "nice",
    "bash",
    "bash -c 'echo npm test'",
    "echo $(ls test | tail -1)",
    "PATH=$(ls | tail -1):$PATH node server.js",
    "which vitest eslint",
    "xargs npm test",
    "ssh host npm test",
    "git commit -m 'npm test'",
  ])("%j stays other", (command) => {
    expect(classifyCommand(command)).toBe("other");
  });

  it("labels stay in the closed vocabulary: the kind of the target, never its name", () => {
    expect(checkLabel("make test-changed")).toBe("make test");
    expect(checkLabel("make lint-web")).toBe("make lint");
    expect(checkLabel("make build-plugin")).toBe("make build");
    expect(checkLabel("make -C app test")).toBe("make test");
    for (const c of ["make typecheck", "make unit-tests", "bash scripts/test.sh", "node build.mjs"]) expect(checkLabel(c), c).toBe("shell check");
    for (const c of ["flock /tmp/a.lock npm test", "bash -c 'npm test'"]) expect(checkLabel(c), c).toBe("npm test");
    for (const c of ["make test-acme-secret", "bash acme-test.sh"]) expect(CHECK_LABELS).toContain(checkLabel(c));
  });

  it("two targets are two checks", () => {
    expect(checkKey(SECRET, "make test-unit")).not.toBe(checkKey(SECRET, "make test-api"));
  });
});
