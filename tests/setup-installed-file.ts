// ahood#979: every install now also records itself in the user-level
// ~/.ahood/installed.json. Many suites install into a temp project without
// pointing HOME anywhere, so without this the test run would write into the
// real home directory of whoever runs it. Each worker gets its own temp file;
// a test that wants a specific path sets AHOOD_INSTALLED_FILE itself.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.AHOOD_INSTALLED_FILE = join(mkdtempSync(join(tmpdir(), "ahood-installed-")), "installed.json");

// ahood#1018 step B: `ahood setup` asks GitHub whether the `release` branch
// exists before installing from it. No test reaches GitHub: the branch
// "exists" unless a test swaps in another answer (setReleaseProbeForTests).
import { setReleaseProbeForTests } from "../src/setup/release-channel.js";
setReleaseProbeForTests(async () => true);

// No test talks to the live site. A test that needs a server starts a fake one or stubs fetch; child processes get
// AHOOD_API_URL from the test that starts them.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
  if (/(^|\.)ahood\.dev$/.test(host)) return Promise.reject(new Error(`A test tried to reach ${host}.`));
  return realFetch(input, init);
};

// ahood#2139: the local tracker keeps consent, a device secret and a queue under
// its own state home. Each worker gets a folder that does not exist yet, so a
// test that expects "nothing was created" is checking the real default, and a
// test that enables tracking never touches the developer's ~/.config/ahood.
process.env.AHOOD_TRACKER_HOME = join(mkdtempSync(join(tmpdir(), "ahood-tracker-")), "tracker");
