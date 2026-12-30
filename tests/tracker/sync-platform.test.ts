import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ui = vi.hoisted(() => ({ interactive: false, answer: true }));
vi.mock("../../src/confirm.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/confirm.js")>()),
  isInteractive: () => ui.interactive,
  confirm: vi.fn(async () => ui.answer),
}));

import { track } from "../../src/commands/track.js";
import { confirm } from "../../src/confirm.js";
import { readConnection } from "../../src/tracker/connection.js";
import { consentFor, SYNC_CONSENT_TEXT, SYNC_CONSENT_VERSION } from "../../src/tracker/consent.js";
import { consentFile } from "../../src/tracker/paths.js";
import { platformFamily, uploadContext } from "../../src/tracker/upload-context.js";
import { CLI_VERSION } from "../../src/version.js";
import { startFakeServer, type FakeServer } from "./fake-server.js";
import { tempTrackerHome } from "./helpers.js";
import { append, clockFor, newRepo, syncedProject, tev } from "./sync-helpers.js";

// ahood#2162 C4/C5: the operating system family goes with an upload only under sync consent version 2, which names it.

describe("platform on activity uploads", () => {
  const saved = { AHOOD_TRACKER_HOME: process.env.AHOOD_TRACKER_HOME, AHOOD_API_URL: process.env.AHOOD_API_URL, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, AHOOD_TOKEN: process.env.AHOOD_TOKEN };
  const cwd = process.cwd();
  const platform = platformFamily();
  let server: FakeServer;
  let repo: string;
  let xdg: string;
  let out: string[];
  let err: string[];
  const json = () => JSON.parse(out[out.length - 1]);

  /** What a project that connected with 1.0.4 or older has on disk. */
  function toVersion1(): void {
    const file = JSON.parse(readFileSync(consentFile(), "utf-8"));
    for (const p of file.projects) p.sync.consent_version = 1;
    writeFileSync(consentFile(), JSON.stringify(file));
  }
  async function send(projectId: string) {
    const c = clockFor(projectId);
    append(projectId, tev(projectId, "tool.failed", c.t), c.t);
    expect((await c.tick()).status).toBe("sent");
    return server.requests[server.requests.length - 1];
  }

  beforeEach(async () => {
    process.env.AHOOD_TRACKER_HOME = tempTrackerHome();
    process.env.XDG_CONFIG_HOME = xdg = mkdtempSync(join(tmpdir(), "ahood-sync-xdg-"));
    delete process.env.AHOOD_TOKEN;
    server = await startFakeServer();
    process.env.AHOOD_API_URL = server.url;
    repo = newRepo();
    process.chdir(repo);
    ui.interactive = false;
    ui.answer = true;
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  });
  afterEach(async () => {
    process.chdir(cwd);
    await server.stop();
    for (const dir of [repo, xdg]) rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("is one of four words", () => {
    expect(["darwin", "linux", "win32", "freebsd", "aix", "android", "", "Linux"].map(platformFamily)).toEqual(["darwin", "linux", "win32", "other", "other", "other", "other", "other"]);
    expect(uploadContext(2)).toEqual({ adapter_version: `cli-${CLI_VERSION}`, consent_version: "sync-2", platform });
    expect(uploadContext(1)).toEqual({ adapter_version: `cli-${CLI_VERSION}`, consent_version: "sync-1" });
  });

  it("consent 2 sends it beside adapter_version, and not in the events", async () => {
    const { projectId } = syncedProject(repo, server);
    const { envelope, events } = await send(projectId);
    expect(envelope).toMatchObject({ adapter_version: `cli-${CLI_VERSION}`, consent_version: "sync-2", platform });
    expect(JSON.stringify(events)).not.toContain("platform");
  });

  it("consent 1 leaves the key out and keeps syncing, unasked", async () => {
    const { projectId } = syncedProject(repo, server);
    toVersion1();
    const { envelope } = await send(projectId);
    expect(envelope).toMatchObject({ adapter_version: `cli-${CLI_VERSION}`, consent_version: "sync-1" });
    expect(envelope).not.toHaveProperty("platform");
  });

  it("a batch resent with the platform, first sent without it, is the same batch", async () => {
    const { projectId } = syncedProject(repo, server);
    const file = readFileSync(consentFile(), "utf-8");
    toVersion1();
    server.loseResponses = 1;
    const c = clockFor(projectId);
    append(projectId, tev(projectId, "tool.failed", c.t), c.t);
    expect((await c.tick()).status).toBe("retry");
    writeFileSync(consentFile(), file);
    c.advance(60_000);
    expect((await c.tick()).status).toBe("sent");
    const [first, second] = server.requests;
    expect(second.batch_id).toBe(first.batch_id);
    expect(second.events.slice(0, 1)).toEqual(first.events);
    expect([first.envelope.platform, second.envelope.platform]).toEqual([undefined, platform]);
    expect(server.conflicts).toBe(0);
    expect(server.allStored().filter((s) => s.event.event === "tool.failed")).toHaveLength(1);
  });

  it("connect and preview show both upload fields, in the words of consent 2", async () => {
    expect(SYNC_CONSENT_VERSION).toBe(2);
    expect(SYNC_CONSENT_TEXT.slice(0, 2)).toEqual([
      "Syncing sends the metadata-only activity events listed above from this project to your ahood account, so your sessions show up in the Live view.",
      "With each upload it also sends the version of the ahood CLI and your operating system family (macOS, Linux, Windows or other), never a device name.",
    ]);
    await track(["preview"]);
    expect(out.join("\n")).toContain(`With each upload, once you run \`ahood track connect\`: batch_id (random), connection_id (random), adapter_version (cli-${CLI_VERSION}), consent_version (sync-2), platform (${platform})`);
    await track(["connect", "--consent", "--json"]);
    expect(json()).toMatchObject({ sync_consent_version: 2, upload_fields: { adapter_version: `cli-${CLI_VERSION}`, consent_version: "sync-2", platform } });
    expect(err.join("\n")).toMatch(new RegExp(`Fields: .*with each upload: .*adapter_version \\(cli-[^)]+\\), .*platform \\(${platform}\\)`));
    // Everything the uploader puts beside the events is in the list.
    const { projectId } = syncedProject(newRepo(), server);
    const line = err.find((l) => l.includes("Fields: "))!;
    for (const field of Object.keys((await send(projectId)).envelope)) expect(line).toContain(field);
    expect(consentFor(repo)?.sync?.consent_version).toBe(2);
    await track(["preview", "--json"]);
    expect(json().upload_fields).toMatchObject({ adapter_version: `cli-${CLI_VERSION}`, consent_version: "sync-2", platform });
  }, 20_000);

  describe("a project that syncs under consent 1", () => {
    let projectId: string;
    beforeEach(() => {
      projectId = syncedProject(repo, server).projectId;
      toVersion1();
    });

    it("preview shows what is really sent for it", async () => {
      await track(["preview", "--json"]);
      expect(json().upload_fields).toMatchObject({ adapter_version: `cli-${CLI_VERSION}`, consent_version: "sync-1" });
      expect(json().upload_fields).not.toHaveProperty("platform");
    });

    it("`connect` asks again, and a yes raises the version without a new credential", async () => {
      const before = readConnection(projectId);
      ui.interactive = true;
      await track(["connect"]);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(err).toContain(SYNC_CONSENT_TEXT[1]);
      expect(consentFor(repo)).toMatchObject({ project_id: projectId, mode: "sync", sync: { consent_version: 2 } });
      expect(readConnection(projectId)).toEqual(before);
      expect(server.deviceStarts).toHaveLength(0);
      expect((await send(projectId)).envelope.platform).toBe(platform);
    });

    it("a no leaves it syncing as before", async () => {
      ui.interactive = true;
      ui.answer = false;
      await track(["connect"]);
      expect(consentFor(repo)).toMatchObject({ mode: "sync", sync: { consent_version: 1 } });
      expect(err.join("\n")).toMatch(/keeps syncing as before/);
      expect((await send(projectId)).envelope).not.toHaveProperty("platform");
    });

    it("without a terminal it changes nothing unless --consent is given; pause and resume do not raise it", async () => {
      await track(["connect", "--json"]);
      expect(json()).toMatchObject({ already_connected: true, sync_consent_version: 1 });
      await track(["pause", "--json"]);
      await track(["resume", "--json"]);
      expect(consentFor(repo)?.sync?.consent_version).toBe(1);
      await track(["connect", "--consent", "--json"]);
      expect(json()).toMatchObject({ already_connected: true, sync_consent_version: 2 });
      expect(consentFor(repo)?.sync?.consent_version).toBe(2);
      expect(server.deviceStarts).toHaveLength(0);
    });
  });
});
