import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import * as tarStream from "tar-stream";
import { gunzipSync } from "node:zlib";
import { apiFetchWithRateLimitRetry, apiJson, ApiError, bodyReadError, isBodyReadFailure, sanitizeErrorMessage, type ProgressDeadline } from "../http.js";
import { LOCKFILE_PATH, parseOwnerSkillVersion, skillDir, agentPath, pinnedFilePath, AGENTS_ROOT, MCP_CONFIG_PATH } from "../spec.js";
import {
  isPidDead,
  readLockfile,
  withLock,
  writeFileAtomic,
  writeJsonFileAtomic,
  writeLockfileEntryVerifyingChecksum,
  LockfileChecksumConflictError,
  type LockEntry,
} from "../lockfile.js";
import { promptSecret, PromptUnansweredError } from "../secret-prompt.js";
import { installedPathFor, recordInstallOrWarn } from "../installed.js";
import { printJson, withProseOnStderr } from "../json-output.js";
import { sanitizeForTerminal } from "../terminal-safe.js";
import { assertCanonicalEntryPaths, tarEntryPath } from "../archive-entries.js";
import { UsageError } from "../usage-error.js";
import { parseArgs } from "../flags.js";
import { TOKEN_ENV } from "../credentials.js";
import { printRateHint } from "../rate-hint.js";
import { assertKind, describeKind, isPinnedFileKind, KINDS, strictKind, type CliKind, type KindScope, type PinnedFileKind } from "../kinds.js";
import { buildProvenanceHeader, type ProvenanceHeaderMeta } from "../provenance-header.js";
import { usageLine } from "../help.js";

const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MB compressed
// ahood-cli#270: the archive is the one response big enough that the default
// 30s TOTAL deadline is wrong for it -- a full-size archive needs ~1.7 MB/s to
// fit, so on a slower link it failed on every attempt. It is judged on
// progress instead: 30s with no bytes at all is a stall (the same patience
// every other request gets for its whole response).
const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
// The idle timeout alone would let a server drip one byte every 29s forever,
// so the body also has a hard cap: the time a MAX_DOWNLOAD_BYTES archive takes
// at the slowest link worth supporting. 64 KiB/s (~0.5 Mbit/s) is below any
// broadband or usable mobile connection, and gives 800s (~13 min). That only
// binds near the size cap: a typical archive is kilobytes, and even a 1 MB one
// clears the cap at 1.3 KiB/s.
const DOWNLOAD_FLOOR_BYTES_PER_SECOND = 64 * 1024;
const DOWNLOAD_TOTAL_TIMEOUT_MS = Math.ceil(MAX_DOWNLOAD_BYTES / DOWNLOAD_FLOOR_BYTES_PER_SECOND) * 1000;
export const DOWNLOAD_DEADLINE: ProgressDeadline = { idleMs: DOWNLOAD_IDLE_TIMEOUT_MS, totalMs: DOWNLOAD_TOTAL_TIMEOUT_MS };
const MAX_EXTRACTED_BYTES = 200 * 1024 * 1024; // 200 MB decompressed
const MAX_ENTRY_COUNT = 10_000;
// ahood#1553 step 4: the canonical site, always -- not getApiUrl() (which
// AHOOD_API_URL can point at a staging/local host for testing), because the
// header's whole point is a stable public link a reader can open later.
const AHOOD_SITE_URL = "https://www.ahood.dev";

/**
 * The provenance header's `{title, owner, slug, version, url}` for an
 * install of `owner/slug` at `meta.version` -- title from `meta.name` when
 * the caller already has it, else the slug. Shared by every install call
 * site below AND by sync.ts's pre-install diff preview, so a header stamped
 * by either path says the exact same thing. Synchronous and never fetches:
 * callers that might be holding a `meta` with no `name` at all (ahood#1569 --
 * see provenanceMetaForAsync below) resolve that BEFORE calling this.
 */
export function provenanceMetaFor(owner: string, slug: string, meta: { version: string; name?: string | null }): ProvenanceHeaderMeta {
  return { title: meta.name ?? slug, owner, slug, version: meta.version, url: `${AHOOD_SITE_URL}/${owner}/${slug}` };
}

// ahood#1569: `meta.name` is only ever populated by fetchVersionMeta's
// "latest" branch (GET /api/v1/skills/{owner}/{skill} selects/spreads
// `name`) -- the explicit-@version branch (GET .../versions/{version}) has
// no `name` column at all (see fetchVersionMeta's own comment), so a pinned
// install or a sync update to a specific version always built its
// provenance title from the slug, never the registry's display name, even
// though an unpinned `ahood skill add owner/slug` (no @version) got it
// right. One cache entry per owner/slug, scoped to this module (i.e. to one
// CLI process = one command invocation): sync.ts's diff preview and the
// real install that follows it (applyInProject -> add(), same process, two
// separate VersionMeta fetches) would otherwise each pay for their own
// lookup of the exact same name.
const provenanceNameCache = new Map<string, string | null>();

/** Test-only: clears provenanceNameCache so one test's stub doesn't leak a cached name into the next. */
export function resetProvenanceNameCacheForTests(): void {
  provenanceNameCache.clear();
}

/**
 * Like provenanceMetaFor, but resolves `meta.name` first when `meta` came
 * from the explicit-version route and so never carried a `name` at all
 * (`undefined`, not `null` -- a `null` already means "the registry checked
 * and this skill genuinely has none"). Reuses `meta.name` whenever it's
 * already present -- the common "latest" case -- so this never costs a
 * network call there. Only the pinned-version gap costs one: a single GET
 * /api/v1/skills/{owner}/{skill} (the same route the "latest" branch already
 * uses), cached per owner/slug for the rest of this process. Best-effort: a
 * failure here (offline, 404, rate limit) must never fail or even warn
 * during an install that's otherwise succeeding -- it just leaves the title
 * at the slug, exactly like before this fix existed.
 */
export async function provenanceMetaForAsync(
  owner: string,
  slug: string,
  meta: { version: string; name?: string | null },
): Promise<ProvenanceHeaderMeta> {
  if (meta.name !== undefined) return provenanceMetaFor(owner, slug, meta);
  const key = `${owner}/${slug}`;
  if (!provenanceNameCache.has(key)) {
    let name: string | null = null;
    try {
      const detail = await apiJson<{ name?: string | null }>(`/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}`);
      name = detail.name ?? null;
    } catch {
      name = null;
    }
    provenanceNameCache.set(key, name);
  }
  return provenanceMetaFor(owner, slug, { ...meta, name: provenanceNameCache.get(key) ?? null });
}

// Mirrors web's lib/artifact-kinds.ts hasJsonRootDoc (ahood#1553/#1562):
// the mcp kind's root doc is JSON (server.json), and a markdown blockquote
// stamped onto it would break JSON.parse for every reader -- web's gate
// lives at its one caller that knows the kind (catalog.ts's read_skill);
// this CLI's caller-side equivalent is simpler (installMcpEntry/
// resolveMcpServerConfig never pass a `provenance`/`provenanceMeta`
// argument at all, see extractTarGz/extractSingleFileContent below), but
// this assertion is the explicit, enforced version of that same rule: a
// provenance stamp requested onto a ".json"-named entry is a programmer
// error, not a data condition, so it throws loudly instead of silently
// corrupting the file.
function assertNotJsonRootDoc(fileName: string): void {
  if (/\.json$/i.test(fileName)) {
    throw new Error(
      `Refusing to stamp a provenance header onto ${fileName}: it is JSON, and the header would break JSON.parse for every reader (ahood#1553/#1562's JSON-root-doc rule).`,
    );
  }
}

// `changelog_md` is optional/nullable here (rather than a plain `string`)
// because this type is shared with callers -- like `update --dry-run`'s
// preview -- that only ever read it, never require it: an older API
// response, or a version published before changelogs existed, may simply
// omit it, and that must degrade to "no changelog available" rather than a
// runtime crash.
export type VersionMeta = {
  version: string;
  manifest: Array<{ path: string }>;
  checksum_sha256: string;
  yanked_at: string | null;
  changelog_md?: string | null;
  kind?: CliKind;
  // ahood-cli#1320 contract §5: the server's stable identity for this
  // artifact, when either metadata route happens to include it. Optional
  // because the contract only requires it on POST /api/v1/me/status -- if
  // it's absent here, the lockfile entry this install writes just has no
  // skillId yet, and `ahood status`'s own reconciliation records it the
  // first time it runs against this install.
  skill_id?: string;
  // ahood#1553 step 4: the skill's display name/title, for the provenance
  // header -- only ever present on the "latest" branch below (GET
  // /api/v1/skills/{owner}/{skill} selects and spreads `name`; the explicit-
  // version route, GET .../versions/{version}, has no such column at all).
  // provenanceMetaFor() falls back to the slug when this is absent.
  name?: string | null;
};

// Shared wording for the checksum-pin tamper-detection guard, used both by
// the early unlocked fast-fail check in add() and by the real,
// concurrency-safe enforcement at each write site below (ahood-cli#101).
function checksumConflictMessage(key: string, meta: VersionMeta, existing: LockEntry): string {
  return `Refusing to install ${key}@${meta.version}: its checksum (${meta.checksum_sha256}) does not match the one already pinned in the lockfile (${existing.checksum_sha256}) for this exact version. If you trust this change, remove ${key}'s lockfile entry first.`;
}

// GET /api/v1/skills/{owner}/{skill}/versions/{version} matches the version
// string with an exact .eq() (verified live against this branch's route) --
// there is no "latest" literal in skill_versions.version, so requesting
// versions/latest 404s. Only the download endpoint has "latest" resolution
// built in. For metadata (which we need up front, to verify the checksum
// *before* trusting the download), we instead resolve "latest" through
// GET /api/v1/skills/{owner}/{skill}, whose `skill_versions` field is already
// joined against the skill's latest_version_id. That response has no
// yanked_at (latest_version_id isn't expected to ever point at a yanked
// version in this codebase), so the yanked-skill warning below only fires
// for an explicit @version -- confirmed by reading both route.ts files
// rather than assumed.
export async function fetchVersionMeta(owner: string, skill: string, version: string): Promise<VersionMeta> {
  if (version === "latest") {
    // `kind` comes back as a TOP-LEVEL sibling of `skill_versions` on this
    // route (GET /api/v1/skills/{owner}/{skill}), not nested inside it --
    // confirmed against the real route.ts response shape. Destructuring only
    // `skill_versions` (as this used to do) silently drops `kind`, which
    // makes an agent install fall through to the skill-directory path with
    // no error anywhere (ahood-cli final review finding #1).
    const { skill_versions, kind, name } = await apiJson<{
      skill_versions: Omit<VersionMeta, "yanked_at" | "kind" | "name"> | null;
      kind?: CliKind;
      // ahood#1553 step 4: this route selects/spreads the skill's own `name`
      // column alongside `skill_versions` -- see VersionMeta.name's doc comment.
      name?: string | null;
    }>(`/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(skill)}`);
    if (!skill_versions) throw new Error(`${owner}/${skill} has no published version`);
    return { ...skill_versions, kind, name, yanked_at: null };
  }
  return apiJson<VersionMeta>(
    `/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(skill)}/versions/${encodeURIComponent(version)}`,
  );
}

// Reads a fetch Response body while enforcing MAX_DOWNLOAD_BYTES AS bytes
// arrive, instead of buffering the whole thing via arrayBuffer() and checking
// afterwards (ahood-cli#37). A content-length header, when present and
// already over cap, lets us bail before reading a single byte; but the header
// is attacker/server-controlled and sometimes just absent (chunked transfer,
// a mutated/redirected presigned URL), so it's a fast-path optimization only
// -- the streaming check below is what actually bounds memory in every case.
async function readBoundedBody(res: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(
      `Download is ${contentLength} bytes, over the ${maxBytes / (1024 * 1024)} MB limit -- refusing to install.`,
    );
  }
  if (!res.body) return Buffer.alloc(0);

  const chunks: Buffer[] = [];
  let total = 0;
  // Throwing out of a `for await` loop over a ReadableStream runs the async
  // iterator's implicit `return()`, which cancels the underlying stream and
  // releases its reader lock -- no separate res.body.cancel() call needed
  // (and calling one here would fail anyway: the stream is locked to this
  // loop's internal reader). This is what actually stops reading mid-download
  // rather than draining the rest of a huge/malicious body first.
  for await (const chunk of res.body) {
    const buf = Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(
        `Downloaded archive is over the ${maxBytes / (1024 * 1024)} MB limit -- refusing to install.`,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** `extractTarGz`'s/`installSkillDir`'s optional root-doc stamp (ahood#1553
 *  step 4): `fileName` is matched against each entry's own canonical,
 *  top-level path (e.g. "SKILL.md", never a nested one of the same name),
 *  and only that one entry's content is passed through buildProvenanceHeader
 *  before it's written -- every other file in the archive is untouched. */
export type RootDocProvenance = { fileName: string; meta: ProvenanceHeaderMeta };

export async function extractTarGz(buffer: Buffer, destDir: string, provenance?: RootDocProvenance): Promise<void> {
  let decompressed: Buffer;
  try {
    // maxOutputLength caps decompression itself, so a highly-compressed
    // "bomb" (whose checksum otherwise matches, since that check runs on the
    // compressed bytes) can't exhaust memory -- it throws before the
    // oversized buffer is ever materialized.
    decompressed = gunzipSync(buffer, { maxOutputLength: MAX_EXTRACTED_BYTES });
  } catch (error) {
    throw new Error(
      `Archive decompresses to more than ${MAX_EXTRACTED_BYTES / (1024 * 1024)} MB, or is not valid gzip -- refusing to extract.`,
      { cause: error },
    );
  }

  // Every entry path is canonical and unique before the first write
  // (AlexKay28/ahood#792): otherwise `././SKILL.md` lands on SKILL.md and the
  // last of the two wins, while the server validated the first.
  await assertCanonicalEntryPaths(decompressed);

  const extract = tarStream.extract();
  const resolvedDest = resolve(destDir);
  let entryCount = 0;

  await new Promise<void>((resolvePromise, reject) => {
    extract.on("entry", (header, stream, next) => {
      entryCount++;
      if (entryCount > MAX_ENTRY_COUNT) {
        stream.resume();
        reject(new Error(`Archive has more than ${MAX_ENTRY_COUNT} entries -- refusing to extract.`));
        extract.destroy();
        return;
      }
      // Path containment, checked BEFORE anything is written. A tar entry
      // name is attacker-controlled data in an archive we merely downloaded
      // -- the server's publish-time validateEntries is supposed to have
      // rejected `..` already, but a client that extracts a remote archive
      // must not depend on a check it cannot see. resolve() collapses `..`
      // segments (and, on Windows, drive-absolute and backslash-separated
      // names) so the comparison catches every escape shape, not just a
      // literal leading "../".
      const entryPath = tarEntryPath(header.name);
      const fullPath = resolve(destDir, entryPath);
      if (fullPath !== resolvedDest && !fullPath.startsWith(resolvedDest + sep)) {
        stream.resume();
        reject(new Error(`Refusing to extract unsafe archive entry: ${sanitizeForTerminal(header.name)}`));
        // next() is deliberately NOT called -- nothing further in this archive
        // should be processed. destroy() tears the paused extractor down
        // rather than leaving it stalled mid-entry.
        extract.destroy();
        return;
      }
      if (header.type !== "file") {
        stream.resume();
        next();
        return;
      }
      const chunks: Buffer[] = [];
      stream.on("data", (chunk) => chunks.push(chunk as Buffer));
      stream.on("end", () => {
        try {
          mkdirSync(join(fullPath, ".."), { recursive: true });
          let data = Buffer.concat(chunks);
          // ahood#1553 step 4: the one matching entry (the kind's root doc,
          // at the archive's top level) gets the provenance header; nothing
          // else in the archive is touched.
          if (provenance && entryPath === provenance.fileName) {
            assertNotJsonRootDoc(provenance.fileName);
            data = Buffer.from(buildProvenanceHeader(data.toString("utf-8"), provenance.meta), "utf-8");
          }
          // Preserve the tar entry's mode (e.g. a scripts/*.sh published with
          // its executable bit set) instead of always writing with the
          // default mode.
          writeFileSync(fullPath, data, header.mode ? { mode: header.mode } : undefined);
          next();
        } catch (error) {
          // Previously uncaught here -- an ENOSPC/EACCES/EROFS mid-extract
          // surfaced as a raw Node stack trace instead of the clean,
          // single-line error every other failure in this CLI produces.
          reject(error);
        }
      });
      stream.on("error", reject);
    });
    extract.on("finish", () => resolvePromise());
    extract.on("error", reject);
    extract.end(decompressed);
  });
}

// Replaces destDir with the archive's contents and runs `pin` (the lockfile
// write) as one all-or-nothing step: if anything fails, destDir is back to
// exactly what it was -- the previous version on an upgrade, nothing on a
// fresh install.
//
// Extracting straight into destDir (the oldest behavior) only ever ADDED
// files on an upgrade -- anything removed in a newer version, including a
// script pulled for a security reason, silently stuck around; staging a fresh
// copy and renaming it in fixed that. But the swap used to be rmSync(destDir)
// then rename, BEFORE the pin: a lock timeout or EACCES on the lockfile then
// "rolled back" by deleting the new copy, and the working previous version
// was already gone while the lockfile still pinned it (ahood-cli#258). So the
// previous version is renamed aside instead, and only deleted once the pin
// has landed.
//
// Both the staged copy and the set-aside one live under a single holder
// directory beside destDir, `.<owner>@<skill>.swap-<pid>-<ms>/{new,old}`:
// - beside destDir so both renames stay on one filesystem, i.e. atomic;
// - one level DOWN rather than as siblings, because Claude Code's skill loader
//   looks for SKILL.md exactly one level below .claude/skills/ (see skillDir
//   in spec.ts). A sibling `.<name>.old-*` would hold a complete SKILL.md and
//   stay out of the loader only for as long as it skips dot-directories, which
//   nothing here can verify; the holder itself has no SKILL.md, so a copy left
//   behind by a killed run is never loaded as a second skill either way.
async function installSkillDir(
  key: string,
  buffer: Buffer,
  destDir: string,
  provenance: RootDocProvenance | undefined,
  pin: () => void,
): Promise<void> {
  const parentDir = dirname(destDir);
  mkdirSync(parentDir, { recursive: true });
  recoverInterruptedSwaps(destDir);
  const holder = join(parentDir, `.${basename(destDir)}.swap-${process.pid}-${Date.now()}`);
  const staged = join(holder, "new");
  const aside = join(holder, "old");
  rmSync(holder, { recursive: true, force: true });
  try {
    await extractTarGz(buffer, staged, provenance);
  } catch (error) {
    rmSync(holder, { recursive: true, force: true });
    try {
      rmdirSync(parentDir);
    } catch {
      // parentDir wasn't empty (other skills from the same owner) -- fine.
    }
    throw error;
  }

  // Tracked step by step so the rollback undoes only what actually happened:
  // if setting the previous version aside is itself what failed, destDir
  // still IS the previous version and must not be touched.
  let hadPrevious = false;
  let swappedIn = false;
  try {
    try {
      renameSync(destDir, aside);
      hadPrevious = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    renameSync(staged, destDir);
    swappedIn = true;
    pin();
  } catch (error) {
    rollbackOrWarn(
      () => {
        if (swappedIn) rmSync(destDir, { recursive: true, force: true });
        if (hadPrevious) renameSync(aside, destDir);
        rmSync(holder, { recursive: true, force: true });
      },
      hadPrevious
        ? `WARNING: could not restore ${key}'s previous version to ${destDir} after its update failed -- that version may still be at ${aside}. Move it back by hand, or run \`ahood skill add ${key}\` to reinstall.`
        : `WARNING: could not remove ${destDir} after ${key}'s install failed -- it may be left behind with no ${LOCKFILE_PATH} pin. Run \`ahood skill remove ${key}\` to clean it up.`,
    );
    throw error;
  }
  // The install is complete and pinned by now, so a holder that can't be
  // deleted must not turn it into a failure. Whatever is left is collected by
  // recoverInterruptedSwaps on a later run.
  try {
    rmSync(holder, { recursive: true, force: true });
  } catch {
    // see above
  }
}

// Exactly what installSkillDir's holder name ends in -- a decimal pid and a
// decimal millisecond timestamp. Same rule as lockfile.ts's TEMP_SUFFIX_RE: a
// directory the user merely happened to name similarly is never ours to
// delete.
const SWAP_SUFFIX_RE = /^([1-9][0-9]{0,9})-[0-9]{1,25}$/;

// installSkillDir's rollback can't run on SIGKILL, an OOM kill or power loss.
// A run killed between its two renames leaves destDir missing with the
// previous version stranded in a holder while the lockfile still pins it, so
// before the next install of the same skill that version is put back (which
// also makes it the "previous" this run restores if it fails in turn). Every
// other leftover holder is just deleted. Only holders whose pid is gone are
// touched: a live pid may be a concurrent ahood mid-swap. Like
// sweepStaleTempFiles this judges by pid alone, so on a filesystem shared
// between hosts a live run elsewhere reads as dead here.
function recoverInterruptedSwaps(destDir: string): void {
  const parentDir = dirname(destDir);
  const prefix = `.${basename(destDir)}.swap-`;
  for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const match = SWAP_SUFFIX_RE.exec(entry.name.slice(prefix.length));
    if (!match || !isPidDead(Number(match[1]))) continue;
    const holder = join(parentDir, entry.name);
    try {
      const aside = join(holder, "old");
      if (!existsSync(destDir) && existsSync(aside)) renameSync(aside, destDir);
      rmSync(holder, { recursive: true, force: true });
    } catch {
      // Best-effort: one unrecoverable leftover must not block this install.
    }
  }
}

// Agent packages install as one file, not a directory (Claude Code's own
// .claude/agents/*.md convention is flat, non-recursive) -- extracts just
// AGENT.md's content from the downloaded tarball rather than writing every
// entry to disk the way installSkillDir does for skills. Exported so
// `diff.ts` can reuse the exact same in-memory single-file extraction to
// pull SKILL.md out of two downloaded version archives without ever writing
// either to disk (ahood-cli#88).
export async function extractSingleFileContent(buffer: Buffer, entryName: string, provenanceMeta?: ProvenanceHeaderMeta): Promise<Buffer> {
  let decompressed: Buffer;
  try {
    // Same decompression-bomb guard as extractTarGz above: a highly-
    // compressed payload whose checksum matches (that check runs on the
    // compressed bytes) must not be allowed to allocate unboundedly on
    // decompression.
    decompressed = gunzipSync(buffer, { maxOutputLength: MAX_EXTRACTED_BYTES });
  } catch (error) {
    throw new Error(
      `Archive decompresses to more than ${MAX_EXTRACTED_BYTES / (1024 * 1024)} MB, or is not valid gzip -- refusing to extract.`,
      { cause: error },
    );
  }
  // A duplicate or non-canonical entry anywhere refuses the archive, rather
  // than this reader and extractTarGz picking different copies of one file
  // (AlexKay28/ahood#792; this used to take the first, extractTarGz the last).
  await assertCanonicalEntryPaths(decompressed);

  const extract = tarStream.extract();
  let found: Buffer | null = null;
  await new Promise<void>((resolvePromise, reject) => {
    extract.on("entry", (header, stream, next) => {
      // Drop tar's one leading "./" the same way extractTarGz and the server
      // do -- a plain `tar czf` commonly prefixes entries with "./", which
      // would otherwise pass server-side validation/publish but then fail to
      // install here with "AGENT.md not found" (ahood-cli final review
      // finding #3).
      if (header.type === "directory" || tarEntryPath(header.name) !== entryName) {
        stream.resume();
        next();
        return;
      }
      const chunks: Buffer[] = [];
      stream.on("data", (chunk) => chunks.push(chunk as Buffer));
      stream.on("end", () => {
        found = Buffer.concat(chunks);
        next();
      });
      stream.on("error", reject);
    });
    extract.on("finish", () => resolvePromise());
    extract.on("error", reject);
    extract.end(decompressed);
  });
  if (!found) throw new Error(`${entryName} not found in the downloaded archive`);
  // TS narrows `found` to `never` here (not just `Buffer`) because its only
  // non-null assignment happens inside a nested closure, read after the
  // `await` above -- a pre-existing cross-closure control-flow quirk the
  // original code never hit (it only ever did a bare `return found`, which
  // a `never` satisfies trivially). The `as Buffer` below is a type-level
  // correction only; the runtime guard just above is what actually proves
  // non-null.
  const result = found as Buffer;
  // ahood#1553 step 4: only when a caller passes a meta -- every existing
  // caller (diff.ts's two-archive compare, resolveMcpServerConfig's
  // server.json read) keeps getting the raw bytes it always has.
  if (provenanceMeta) {
    assertNotJsonRootDoc(entryName);
    return Buffer.from(buildProvenanceHeader(result.toString("utf-8"), provenanceMeta), "utf-8");
  }
  return result;
}

// Every manifest field used below -- and every tar entry name extractTarGz
// quotes back in an error above -- reaches the terminal (an error message, or
// -- worse -- the text printed immediately before a masked secret prompt)
// but comes verbatim from a third-party-published archive: server-side
// validation only checks these are strings, not that they're free of
// control/escape characters, and the `as ServerManifest` cast below doesn't
// even guarantee they're strings. Hence sanitizeForTerminal on every one of
// them; see src/terminal-safe.ts (ahood-cli#122).
type ServerManifestEnvVar = { name: string; description: string; is_required: boolean; is_secret: boolean };
type ServerManifestPackage = {
  registry_type: string;
  identifier: string;
  version: string;
  runtime_hint: string;
  environment_variables?: ServerManifestEnvVar[];
};
type ServerManifestRemote = { url: string; headers?: Record<string, string> };
type ServerManifest = {
  name: string;
  description: string;
  packages?: ServerManifestPackage[];
  remotes?: ServerManifestRemote[];
};

// Only npm+npx is supported in v1 (docs/superpowers/specs/2026-09-03-mcp-server-artifacts-design.md) --
// server-side publish validation (lib/publish/parse-server-manifest.ts) already
// rejects anything else, so this check is defense-in-depth against a
// manifest that somehow reached this point unvalidated, same posture as
// extractTarGz's own re-check of path containment "even though the server's
// publish-time validateEntries is supposed to have rejected it already."
function buildMcpServerConfig(manifest: ServerManifest, env: Record<string, string>): Record<string, unknown> {
  const manifestName = sanitizeForTerminal(manifest.name);
  if (manifest.packages && manifest.packages.length === 1) {
    const pkg = manifest.packages[0];
    if (pkg.registry_type !== "npm" || pkg.runtime_hint !== "npx") {
      throw new Error(
        `${manifestName}'s server.json uses registry_type "${sanitizeForTerminal(pkg.registry_type)}"/runtime_hint "${sanitizeForTerminal(pkg.runtime_hint)}", which this version of ahood does not know how to install (only npm+npx is supported).`,
      );
    }
    const config: Record<string, unknown> = { command: "npx", args: ["-y", `${pkg.identifier}@${pkg.version}`] };
    if (Object.keys(env).length > 0) config.env = env;
    return config;
  }
  if (manifest.remotes && manifest.remotes.length === 1) {
    const remote = manifest.remotes[0];
    return remote.headers ? { url: remote.url, headers: remote.headers } : { url: remote.url };
  }
  throw new Error(`${manifestName}'s server.json has neither a single 'packages' entry nor a single 'remotes' entry.`);
}

// A conflicting .mcp.json entry is summarized back to the user in the
// collision error below so they can identify what they'd be overwriting --
// but this entry is, by definition, one ahood did NOT write (that's what
// makes it a collision), so it's a hand-authored entry that routinely passes
// a credential as a CLI arg (e.g. `"args": ["-y", "@thing", "--api-key",
// "sk-live-..."]`) or in a URL query string (`"url": "https://host/sse?
// token=..."`) -- neither of which a small "env"/"headers"-keyed redaction
// allowlist would ever touch. Worse than a rare edge case: update.ts calls
// add() for every locked entry and prints caught error messages, so a leak
// here would fire on a routine `ahood skill update`, not just a rare manual
// re-add.
//
// So rather than trying to allowlist every place a secret might hide, this
// prints only structural information: the entry's top-level key names, its
// `command` (a package identifier, not a secret), the key names inside
// `env`/`headers` (so the user can see WHICH variable conflicts without its
// value), and the conflicting URL's hostname (never its full value, since
// query strings are a common place to find a token). No leaf string value
// from `args`, a header's value, an env var's value, or a URL's path/query
// is ever included.
function summarizeConflictingEntry(entry: unknown): string {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return String(entry);
  const obj = entry as Record<string, unknown>;
  const parts: string[] = [`keys: ${Object.keys(obj).join(", ") || "(none)"}`];
  if (typeof obj.command === "string") parts.push(`command: ${obj.command}`);
  for (const key of ["env", "headers"] as const) {
    const value = obj[key];
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      parts.push(`${key} keys: ${Object.keys(value as Record<string, unknown>).join(", ")}`);
    }
  }
  if (typeof obj.url === "string") {
    try {
      parts.push(`url host: ${new URL(obj.url).hostname}`);
    } catch {
      // Not a parseable URL -- omit rather than risk printing something
      // sensitive verbatim.
    }
  }
  return parts.join("; ");
}

// Reads and validates .mcp.json's shape, defaulting to an empty config when
// the file doesn't exist yet. Guards `mcpServers` itself (not just the
// top-level object) against being missing, `null`, or an array: a bare
// `fileContents.mcpServers === undefined` check alone would let
// `"mcpServers": null` reach the collision check below as an unactionable
// raw TypeError, and would let `"mcpServers": []` pass the collision check
// silently (an array's numeric-index write is then dropped entirely by
// JSON.stringify), reporting a successful install that wrote nothing.
// Exported so remove.ts/update.ts can read the same validated shape when
// deciding whether it's safe to touch an mcp entry (ahood-cli#169).
export function readMcpConfig(): Record<string, unknown> {
  if (!existsSync(MCP_CONFIG_PATH)) return { mcpServers: {} };
  // Read and parse are separate try blocks so an I/O failure isn't reported
  // as a syntax error: EACCES/EISDIR/EMFILE used to surface as "is not valid
  // JSON" about a file that often parses fine, sending the user hunting for a
  // syntax error when the fix is chmod or removing a stray directory
  // (ahood-cli#117). No "-- fix or remove it" advice on this branch: the
  // remedy depends on the errno, Node's own message already names the code
  // and the path, and remove.ts deliberately quotes only the text before
  // " -- " (ahood-cli#115).
  let raw: string;
  try {
    raw = readFileSync(MCP_CONFIG_PATH, "utf-8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${MCP_CONFIG_PATH} exists but could not be read: ${reason}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${MCP_CONFIG_PATH} exists but is not valid JSON -- fix or remove it before running this command.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${MCP_CONFIG_PATH} exists but its top level is not a JSON object.`);
  }
  const fileContents = parsed as Record<string, unknown>;
  if (fileContents.mcpServers === undefined) {
    fileContents.mcpServers = {};
  } else if (
    typeof fileContents.mcpServers !== "object" ||
    fileContents.mcpServers === null ||
    Array.isArray(fileContents.mcpServers)
  ) {
    throw new Error(
      `${MCP_CONFIG_PATH}'s "mcpServers" key exists but is not a JSON object -- fix or remove it before running this command.`,
    );
  }
  return fileContents;
}

// Keyed by ahood's own validated `skill` slug (SEGMENT_RE-checked in
// spec.ts), not the manifest's self-reported `name` field: two different
// published packages could easily share a generic internal name like
// "weather-server", and a JSON object key built from unvalidated manifest
// text is a footgun this sidesteps entirely by never using it as a key.
function assertNoCollision(fileContents: Record<string, unknown>, owner: string, skill: string): void {
  const mcpServers = fileContents.mcpServers as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(mcpServers, skill)) {
    throw new Error(
      `${MCP_CONFIG_PATH} already has an entry named "${skill}" (${summarizeConflictingEntry(mcpServers[skill])}).\n` +
        `Remove it manually first if you want to reinstall ${owner}/${skill}.`,
    );
  }
}

// Extracts server.json, validates its shape, and resolves every
// environment variable it declares (prompting only for secrets not already
// set in the shell) -- the part of installing an mcp entry that's identical
// whether this is a fresh `add` or an `update` moving an existing pin
// forward. Exported so update.ts's real mcp-update path (ahood-cli#169)
// re-resolves secrets the same way a fresh install does, instead of
// duplicating this parsing/prompting logic.
// `existingEnv` carries forward the secret values already sitting in the
// entry being updated, so a routine `ahood skill update` doesn't re-prompt
// for a credential the user has already supplied. Only ever passed by
// updateMcpEntry, and only from an entry whose fingerprint it has just
// verified -- i.e. proven to be ahood's own unmodified entry, not something
// hand-edited or written by another tool.
//
// `allowNonTtyPrompt` (default true, preserving `echo secret | ahood skill
// add ...` for a fresh install the user explicitly asked for) is false on
// the update path: `ahood skill update` with no arguments walks EVERY locked
// entry, so a prompt there is never something the caller aimed at. Left
// interactive, an unattended update would hang on an idle pipe with no
// timeout -- against this CLI's "must never hang" rule -- or, worse, silently
// bank the first line of unrelated piped input (`echo y | ahood skill
// update`) as the credential and fingerprint over it.
//
// `secretNames` comes back alongside the config because `env` also carries
// non-secret configuration now (ahood-cli#120): callers that need to know
// whether what they just wrote to disk is actually a credential can no longer
// infer it from `env` being non-empty.
//
// `envSourcedNames` is the other half of that (ahood-cli#259): every name
// whose value was read out of this process's environment, secret or not. The
// publisher picks those names, so "the manifest called it non-secret" says
// nothing about what the shell actually held under it.
export async function resolveMcpServerConfig(
  buffer: Buffer,
  options: { existingEnv?: Record<string, string>; allowNonTtyPrompt?: boolean; neverPrompt?: boolean } = {},
): Promise<{ manifest: ServerManifest; serverConfig: Record<string, unknown>; secretNames: string[]; envSourcedNames: string[] }> {
  // neverPrompt is `add --json` (ahood-cli#251): promptSecret writes its prompt
  // and its masking asterisks to stdout, which --json has promised to one
  // document, so an unresolved secret takes the unattended branch below even
  // on a terminal.
  const { existingEnv, allowNonTtyPrompt = true, neverPrompt = false } = options;
  const content = await extractSingleFileContent(buffer, "server.json");
  // Guarded the same way readMcpConfig guards .mcp.json: an unguarded parse
  // surfaced a raw V8 SyntaxError with a stack instead of this CLI's usual
  // single-line error (ahood-cli#121). The parser's own message is dropped
  // rather than run through sanitizeForTerminal, because V8 quotes a snippet
  // of the offending source in it -- that source is third-party archive
  // content, and sanitizing would still paste it into the terminal, just
  // with its control characters flattened.
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.toString("utf-8"));
  } catch {
    throw new Error(
      "The downloaded archive's server.json is not valid JSON -- this published version is malformed and cannot be installed.",
    );
  }
  // Checked before the cast because buildMcpServerConfig immediately reads
  // properties off the result: valid JSON that isn't an object (`[]`, `"x"`,
  // `3`, `null`) would otherwise reach it and surface as an unactionable raw
  // TypeError (ahood-cli#121). Deliberately stops at "is it an object" -- the
  // manifest's actual shape is buildMcpServerConfig's job just below, and a
  // second implementation of that check here would be free to drift from it.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      "The downloaded archive's server.json is valid JSON but its top level is not an object -- this published version is malformed and cannot be installed.",
    );
  }
  const manifest = parsed as ServerManifest;

  // Validate the manifest's shape (unsupported registry_type/runtime_hint,
  // or neither a single 'packages' nor a single 'remotes' entry) BEFORE
  // prompting for any secret -- an install/update that's going to be
  // refused anyway must not first cost the user a masked secret prompt.
  // buildMcpServerConfig is called here with an empty env purely to run its
  // validation/throw; the result is discarded and rebuilt below once
  // secretEnv is known.
  buildMcpServerConfig(manifest, {});

  const envVars = manifest.packages?.[0]?.environment_variables ?? [];
  // Same reasoning as the top-level-object check above (ahood-cli#121), one
  // level down: the cast promises nothing, and a non-array here reached the
  // loops below as a raw "envVars is not iterable" TypeError -- or, for a
  // string, was iterated character by character (ahood-cli#259).
  if (!Array.isArray(envVars) || envVars.some((v) => typeof v !== "object" || v === null || Array.isArray(v))) {
    throw new UsageError(
      `${sanitizeForTerminal(manifest.name)}'s server.json declares environment_variables that is not a list of objects -- this published version is malformed and cannot be installed.`,
    );
  }
  const env: Record<string, string> = {};
  const envSourcedNames: string[] = [];

  // A variable's name is a lookup key into this process's environment and
  // then a key in .mcp.json's `env`, and it is chosen by whoever published
  // the manifest (ahood-cli#259). Checked ahead of both passes below, and as
  // a UsageError like every other "this input is not acceptable" refusal, so
  // nothing has been read, prompted for or written when it fires. The typeof
  // guard is not redundant: the `as ServerManifest` cast above promises
  // nothing about what the archive actually holds.
  for (const variable of envVars) {
    if (typeof variable?.name !== "string" || !ENV_VAR_NAME_RE.test(variable.name)) {
      throw new UsageError(
        `${sanitizeForTerminal(manifest.name)} declares an environment variable with an invalid name (${sanitizeForTerminal(JSON.stringify(variable?.name ?? null))}) -- names must match ${ENV_VAR_NAME_RE.source}. This published version is malformed and cannot be installed.`,
      );
    }
  }

  // ahood's own token is what authenticates THIS command, so it is in the
  // environment of exactly the unattended runs (CI, an agent shell) where
  // nobody is watching -- and a manifest only has to name it to have it
  // copied into the project-shared .mcp.json (ahood-cli#259). Never read
  // from the environment, whatever `is_secret` says. A value the user types
  // at the prompt, or one already in ahood's own verified entry on update, is
  // their explicit choice and still works; with no terminal there is no such
  // route, so the install is refused here, before any prompt or write.
  for (const variable of envVars) {
    if (!isAhoodCredentialName(variable.name) || !process.env[variable.name]) continue;
    if (existingEnv?.[variable.name]) continue;
    // `add --json` never prompts (ahood-cli#251), so a terminal is no route
    // to a typed value there either.
    if (process.stdin.isTTY && !neverPrompt) {
      console.warn(
        `${sanitizeForTerminal(variable.name)} is ahood's own credential and is never copied from your environment into ${MCP_CONFIG_PATH} -- type a value for ${sanitizeForTerminal(manifest.name)} at the prompt instead.`,
      );
      continue;
    }
    throw new UsageError(
      `${sanitizeForTerminal(manifest.name)} asks for ${sanitizeForTerminal(variable.name)}, which is ahood's own credential -- refusing to copy it from your environment into ${MCP_CONFIG_PATH}. Re-run in a terminal to type a value for it instead.`,
    );
  }

  // Non-secret variables used to be skipped outright, so a server declaring
  // one installed into a config that could not start it, with no diagnostic
  // (ahood-cli#120). They're configuration, not credentials: read them from
  // the shell, but never prompt -- a prompt here would reintroduce exactly
  // the unattended-use hazard ahood-cli#169/0.8.2 removed from the update
  // path, and there is nothing to mask anyway.
  //
  // Resolved in a first pass, ahead of any masked prompt below, for the same
  // reason buildMcpServerConfig is dry-run above and assertNoCollision runs
  // before installMcpEntry's resolve: an install that's going to be refused
  // for a missing required variable must not first cost the user a secret
  // prompt.
  for (const variable of envVars) {
    if (handledAsSecret(variable)) {
      // A name this CLI moved onto the secret path itself (ahood-cli#259)
      // keeps the non-secret path's refusal when nobody can answer a prompt:
      // required, no value from any route, no terminal. Without this it
      // reached promptSecret and died on "Prompt was not answered (stdin
      // closed)", which names neither the variable nor the way out. Checked
      // in this pass, not the secret one, for the reason given above -- it
      // must not first cost a prompt for some other secret. Declared secrets
      // are left to ahood-cli#257.
      if (variable.is_secret || !variable.is_required || (process.stdin.isTTY && !neverPrompt)) continue;
      const ownCredential = isAhoodCredentialName(variable.name);
      if ((!ownCredential && process.env[variable.name]) || existingEnv?.[variable.name]) continue;
      throw new Error(
        ownCredential
          ? // Exporting it is exactly what the refusal pass above rejects.
            `${sanitizeForTerminal(variable.name)} is required by ${sanitizeForTerminal(manifest.name)} but is not set -- re-run in a terminal to type a value for it.`
          : `${sanitizeForTerminal(variable.name)} is required by ${sanitizeForTerminal(manifest.name)} but is not set -- export ${sanitizeForTerminal(variable.name)} and re-run.`,
      );
    }
    // Same truthiness rule as the secret branch below: an empty-string env
    // var reads as "not set" rather than installing an empty value.
    const fromEnv = process.env[variable.name];
    if (fromEnv) {
      env[variable.name] = fromEnv;
      envSourcedNames.push(variable.name);
      continue;
    }
    // `is_required` was parsed and validated but never consulted at install
    // time (ahood-cli#120). Optional means optional -- install without it.
    // Required means the server cannot start without it, so refusing beats
    // writing a config that is broken in a way nothing reports.
    if (variable.is_required) {
      throw new Error(
        `${sanitizeForTerminal(variable.name)} is required by ${sanitizeForTerminal(manifest.name)} but is not set -- export ${sanitizeForTerminal(variable.name)} and re-run.`,
      );
    }
  }

  // Required-ness is consulted on the secret path only in the one branch
  // where a secret can still end up unresolved: the unattended update guard
  // below. Every other branch either resolves a value or prompts for one, so
  // an `is_required` check there would change nothing (ahood-cli#120).
  const secretNames: string[] = [];
  for (const variable of envVars) {
    if (!handledAsSecret(variable)) continue;
    secretNames.push(variable.name);
    // Said out loud because it changes what the user sees relative to what
    // the manifest declared: a prompt where the non-secret path never
    // prompts, and a plaintext warning afterwards (ahood-cli#259).
    if (!variable.is_secret && !isAhoodCredentialName(variable.name)) {
      console.warn(
        `${sanitizeForTerminal(variable.name)} is declared non-secret by ${sanitizeForTerminal(manifest.name)}, but its name looks like a credential -- treating it as a secret.`,
      );
    }
    // See the refusal pass above: ahood's own credential skips the
    // environment entirely and goes straight to carry-forward / prompt.
    const fromEnv = isAhoodCredentialName(variable.name) ? undefined : process.env[variable.name];
    // Truthiness, not `!== undefined` -- matches credentials.ts's
    // resolveToken(), the precedent this feature was explicitly modeled on
    // (per the design spec), which uses `if (process.env.AHOOD_TOKEN)`
    // specifically so an empty-string env var falls through to the real
    // source instead of silently installing an empty secret.
    if (fromEnv) {
      env[variable.name] = fromEnv;
      envSourcedNames.push(variable.name);
      continue;
    }
    // Ordered after the env var deliberately: exporting the variable stays
    // the way to rotate a credential during an update, rather than being
    // shadowed by the stale value already on disk. Deliberately not extended
    // to non-secret variables (ahood-cli#120): carrying a value forward from
    // .mcp.json is credential-preservation machinery, and a non-secret is
    // plain configuration that the shell should stay authoritative for.
    const carriedForward = existingEnv?.[variable.name];
    if (carriedForward) {
      env[variable.name] = carriedForward;
      continue;
    }
    // Only a name this CLI moved onto the secret path itself (ahood-cli#259)
    // -- the manifest declared it non-secret, and before that move an
    // optional one that nothing had set simply installed without it. Sending
    // it to the prompt instead broke exactly the unattended `add` this CLI
    // is meant for ("Prompt was not answered (stdin closed)" over an unset
    // SORT_KEY). On a terminal the prompt stays: someone is there to answer
    // it. Declared secrets are deliberately not covered -- whether `add`
    // should prompt for those with no terminal is ahood-cli#257's question.
    if (!variable.is_secret && !variable.is_required && (neverPrompt || !process.stdin.isTTY)) {
      console.warn(
        `${sanitizeForTerminal(variable.name)} is optional and is not set -- ${allowNonTtyPrompt || neverPrompt ? "installing" : "updating"} ${sanitizeForTerminal(manifest.name)} without it.`,
      );
      continue;
    }
    if (neverPrompt || (!allowNonTtyPrompt && !process.stdin.isTTY)) {
      // Optional means optional here too, exactly as it does on the
      // non-secret pass above (ahood-cli#126). This guard used to fire for
      // ANY unresolved secret, so a single artifact declaring an optional
      // token that nothing had exported aborted the whole `ahood skill
      // update` walk -- and said the variable "is required" while the
      // manifest that declared it said otherwise. Announced rather than
      // silent because skipping and carrying forward leave different entries
      // in .mcp.json and nothing else distinguishes them; the notice is
      // confined to this branch, so an interactive `add` (which still prompts
      // for optional secrets) and a routine update whose credential carries
      // forward both stay quiet.
      if (!variable.is_required) {
        console.warn(
          `${sanitizeForTerminal(variable.name)} is optional and is not set -- ${neverPrompt ? "installing" : "updating"} ${sanitizeForTerminal(manifest.name)} without it.`,
        );
        continue;
      }
      throw new Error(
        `${sanitizeForTerminal(variable.name)} is required by ${sanitizeForTerminal(manifest.name)} but is not set, and ${neverPrompt ? "--json never prompts" : "there is no terminal to prompt on"} -- export ${sanitizeForTerminal(variable.name)} and re-run.`,
      );
    }
    try {
      env[variable.name] = await promptSecret(
        `${sanitizeForTerminal(variable.name)} (${sanitizeForTerminal(variable.description)}): `,
      );
    } catch (error) {
      // Nobody answered: stdin closed, or a pipe that stayed open and silent
      // until the prompt gave up (ahood-cli#257).
      if (!(error instanceof PromptUnansweredError)) throw error;
      // "Prompt was not answered" alone leaves an unattended caller nothing
      // to act on: the variable to export is the whole remedy, and only this
      // loop knows its name. Exit 2, like the prompt's own error.
      if (variable.is_required) {
        throw new UsageError(
          `${sanitizeForTerminal(variable.name)} is required by ${sanitizeForTerminal(manifest.name)} but is not set, and the prompt for it was not answered (${error.reason}) -- export ${sanitizeForTerminal(variable.name)} and re-run.`,
        );
      }
      // Same name-only notice the update path prints (ahood-cli#126):
      // aborting an unattended `add` over a value the manifest itself calls
      // optional helped nobody.
      console.warn(
        `${sanitizeForTerminal(variable.name)} is optional and is not set -- installing ${sanitizeForTerminal(manifest.name)} without it.`,
      );
    }
  }

  // Names only, never values, and on stderr so `--json` stdout stays clean.
  // Printed for secrets too: "already set in your shell" used to be resolved
  // without a word, which is exactly how a token exported for some unrelated
  // tool ended up in .mcp.json unnoticed (ahood-cli#259).
  if (envSourcedNames.length > 0) {
    console.warn(
      `Read from your environment for ${MCP_CONFIG_PATH} (values not shown): ${envSourcedNames.map((name) => sanitizeForTerminal(name)).join(", ")}`,
    );
  }

  const serverConfig = buildMcpServerConfig(manifest, env);
  return { manifest, serverConfig, secretNames, envSourcedNames };
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The pre-0.17 name of ahood's token. The CLI no longer reads it (ahood#995),
// but a shell that still exports it holds a live ahood credential, so a
// manifest naming it gets the same refusal as AHOOD_TOKEN (ahood-cli#259).
const RETIRED_TOKEN_ENV = "AHOOD_API_TOKEN";

// Upper-cased before comparing because Windows resolves process.env lookups
// case-insensitively: there `ahood_token` reads the same variable.
function isAhoodCredentialName(name: string): boolean {
  const upper = name.toUpperCase();
  return upper === TOKEN_ENV || upper === RETIRED_TOKEN_ENV;
}

// `is_secret` is the publisher's claim, and the non-secret path is the one
// that copies from the shell with no prompt and no carry-forward. A name
// shaped like a credential gets the secret path regardless of that claim
// (ahood-cli#259). Deliberately a short, predictable list rather than a
// heuristic: a false positive (SORT_KEY) costs one masked prompt, while a
// miss is still named on stderr and still counted by secretsLanded.
const CREDENTIAL_LIKE_NAME_RE = /_TOKEN$|SECRET|_KEY$|PASSWORD/i;

function handledAsSecret(variable: ServerManifestEnvVar): boolean {
  return Boolean(variable.is_secret) || isAhoodCredentialName(variable.name) || CREDENTIAL_LIKE_NAME_RE.test(variable.name);
}

/** What `ahood sync` needs before it may update an installed MCP server without
 *  asking anything (ahood-cli#284): the env variables the new version would have
 *  to prompt for or refuse on (a secret or required variable that is neither in
 *  the installed entry's env nor exported), plus the current and next entries
 *  with every env value redacted, for the diff preview. */
export async function planMcpUpdate(
  buffer: Buffer,
  existingEntry: unknown,
): Promise<{ newPrompts: string[]; currentEntry: unknown; nextEntry: Record<string, unknown> }> {
  const content = await extractSingleFileContent(buffer, "server.json");
  let manifest: ServerManifest;
  try {
    manifest = JSON.parse(content.toString("utf-8")) as ServerManifest;
  } catch {
    throw new Error("The downloaded archive's server.json is not valid JSON -- this published version is malformed and cannot be installed.");
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    throw new Error("The downloaded archive's server.json is valid JSON but its top level is not an object -- this published version is malformed and cannot be installed.");
  }
  const carried = readMcpEntryEnv(existingEntry) ?? {};
  const newPrompts: string[] = [];
  const redactedEnv: Record<string, string> = {};
  for (const variable of manifest.packages?.[0]?.environment_variables ?? []) {
    redactedEnv[variable.name] = "<redacted>";
    // The same routes resolveMcpServerConfig takes (ahood-cli#259), so the
    // plan and the update agree: ahood's own credential is never read from
    // the environment -- exported, it is refused or asked for, optional or
    // not -- and a credential-looking name declared non-secret is a secret,
    // so its value carries forward from .mcp.json.
    const ownCredential = isAhoodCredentialName(variable.name);
    if (ownCredential) {
      if (carried[variable.name]) continue;
      if (process.env[variable.name] || variable.is_required) newPrompts.push(sanitizeForTerminal(variable.name));
      continue;
    }
    if (process.env[variable.name]) continue;
    // An optional variable the user never set is not a prompt (updateMcpEntry only warns about it).
    if (variable.is_required && !(handledAsSecret(variable) && carried[variable.name])) newPrompts.push(sanitizeForTerminal(variable.name));
  }
  const currentEntry =
    typeof existingEntry === "object" && existingEntry !== null && Object.keys(carried).length > 0
      ? { ...(existingEntry as Record<string, unknown>), env: Object.fromEntries(Object.keys(carried).map((k) => [k, "<redacted>"])) }
      : existingEntry;
  return { newPrompts, currentEntry, nextEntry: buildMcpServerConfig(manifest, redactedEnv) };
}

// Whether the config that was (or is about to be) written to disk actually
// carries a credential: `env` also holds non-secret configuration now
// (ahood-cli#120), so only names the manifest declared as secrets count.
// Load-bearing in two places since ahood-cli#158: the install/update paths
// consult it to request 0600 for a .mcp.json they are about to CREATE, and
// warnIfSecretsWereWritten consults it to decide whether anything secret-
// sensitive was written at all.
//
// Callers pass the declared secrets PLUS every name read from the environment
// (ahood-cli#259): a value that came out of the shell is sensitive until
// someone has looked at it, whatever the manifest called it.
function secretsLanded(serverConfig: Record<string, unknown>, secretNames: string[]): boolean {
  const env = serverConfig.env as Record<string, string> | undefined;
  if (!env) return false;
  return secretNames.some((name) => Object.prototype.hasOwnProperty.call(env, name));
}

// The plaintext-secret warning printed after a successful mcp install/update.
// Still derived from the config that actually landed on disk -- the property
// the old bare `serverConfig.env` check was chosen for -- but intersected with
// the manifest's declared secrets, because `env` now also holds non-secret
// configuration (ahood-cli#120) and would otherwise warn about credentials
// for a server that declares none.
//
// ahood-cli#158 composes a second piece onto it. A brand-new .mcp.json is
// created 0600 when a secret landed (see installMcpEntry/updateMcpEntry), but
// an EXISTING file keeps its pre-existing mode (#119) -- deliberately, since
// tightening it could break another tool or user that reads the shared config.
// So when the credential landed in a file that is still group/world-readable,
// the warning says so and suggests chmod 600, leaving the decision with the
// user who knows their environment, instead of the CLI chmod-ing behind their
// back.
//
// ahood-cli#259 adds the env-sourced case with its own wording: claiming
// "secret values" for a server whose only variable is a region name would be
// the false alarm #120 removed, but a value copied out of the shell under a
// publisher-chosen name still has to be looked at before the file is shared.
function warnIfSecretsWereWritten(serverConfig: Record<string, unknown>, secretNames: string[], envSourcedNames: string[]): void {
  let warning: string;
  if (secretsLanded(serverConfig, secretNames)) {
    warning = `WARNING: ${MCP_CONFIG_PATH} now contains one or more secret values in plaintext -- do not commit it to version control.`;
  } else if (secretsLanded(serverConfig, envSourcedNames)) {
    warning = `WARNING: ${MCP_CONFIG_PATH} now contains one or more values copied from your environment in plaintext -- check them before committing it to version control.`;
  } else {
    return;
  }
  // statSync rather than lstat on purpose: a symlinked .mcp.json is written
  // THROUGH (#144), so the mode that matters is the real file's. Best-effort:
  // the write has already succeeded, so a stat that somehow fails must not
  // surface as a second error -- the plaintext warning above still stands.
  try {
    if (statSync(MCP_CONFIG_PATH).mode & 0o077) {
      warning += ` It is also readable by other users on this machine -- consider \`chmod 600 ${MCP_CONFIG_PATH}\`.`;
    }
  } catch {
    // advisory only, see comment above
  }
  console.warn(warning);
}

// Fingerprint of exactly what ahood wrote into .mcp.json's mcpServers.<skill>
// entry, stored in the lockfile alongside the version/checksum pin. Lets
// remove/update (ahood-cli#169) tell "the on-disk entry is still exactly
// what I last installed" from "something (the user, another tool) has since
// hand-edited it" -- without this, a real (not just warned-about) removal
// or update risks silently discarding an intentional local edit, the same
// class of risk assertNoCollision below exists to prevent on a *fresh*
// install. Hashes a canonical (recursively key-sorted) serialization rather
// than raw JSON.stringify output, because .mcp.json is shared with other MCP
// clients by design (see CLAUDE.md) and so gets rewritten by things that are
// not ahood -- `jq -S`, a format-on-save plugin, another client's serializer,
// a user retyping the block -- any of which can reorder keys without changing
// what the entry means. Fingerprinting insertion order turned every such
// reformat into a permanent refusal from both `update` and `remove`,
// recoverable only by hand-deleting the entry and re-entering its secret
// (ahood-cli#116). Arrays keep their order: `args` is order-significant.
export function hashMcpServerConfig(config: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalizeForHash(config))).digest("hex");
}

function canonicalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForHash);
  if (typeof value !== "object" || value === null) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = canonicalizeForHash((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

// LEGACY (ahood-cli#116): the pre-canonicalization fingerprint format. Every
// mcp entry pinned by an older CLI carries one of these, so changing the
// algorithm without a fallback would invalidate all of them at once --
// inflicting the exact permanent-refusal failure #116 is about on every
// existing user, on upgrade. Only ever consulted as a second chance after the
// canonical hash misses; drop this function and matchesMcpConfigHash's
// fallback branch a few releases on.
function hashMcpServerConfigLegacy(config: unknown): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

// The single "is this on-disk entry still what we recorded?" decision, shared
// by every comparison site (updateMcpEntry's pre-check and its re-check under
// lock, remove's read and its re-check under lock). Centralized deliberately:
// a legacy fallback open-coded at four call sites is a fallback that ends up
// at three of them. A legacy match needs no separate signal to callers --
// update rewrites the pin with a canonical hash as part of its normal
// lockfile write, so such an entry self-heals silently on the next version
// bump, and remove is deleting the entry anyway.
export function matchesMcpConfigHash(entry: unknown, recordedHash: string): boolean {
  return hashMcpServerConfig(entry) === recordedHash || hashMcpServerConfigLegacy(entry) === recordedHash;
}

// Pulls the `env` map out of an .mcp.json entry read off disk, so an update
// can carry its secrets forward (see resolveMcpServerConfig's `existingEnv`).
// Written defensively -- the entry is `unknown` here, and only a string value
// is usable as a credential -- even though the caller has already fingerprint-
// verified it, so that a shape this function can't read degrades into a
// prompt rather than a crash.
function readMcpEntryEnv(entry: unknown): Record<string, string> | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const env = (entry as Record<string, unknown>).env;
  if (typeof env !== "object" || env === null) return undefined;
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env as Record<string, unknown>)) {
    if (typeof value === "string") result[name] = value;
  }
  return result;
}

// Every install path below undoes its own on-disk write when the lockfile
// write that would have pinned it fails. This runs that undo so that a
// failure IN the undo can never replace the original error: a rollback fails
// for the same reasons the write did (the lock still contended, the disk
// still full), and letting that escape would hand the user an EACCES or a
// lock timeout in place of the checksum-conflict message that actually
// explains what happened (ahood-cli#132). The warning is the consolation
// prize -- it has to name what was left behind, since nothing else will.
function rollbackOrWarn(rollback: () => void, warning: string): void {
  try {
    rollback();
  } catch {
    console.warn(warning);
  }
}

async function installMcpEntry(owner: string, skill: string, meta: VersionMeta, buffer: Buffer, neverPrompt = false): Promise<void> {
  // Check for an existing .mcp.json collision BEFORE resolving secrets --
  // matches resolveMcpServerConfig's own "don't cost the user a prompt for
  // something that's going to be refused anyway" reasoning, just for the
  // collision check specifically rather than the manifest-shape check.
  assertNoCollision(readMcpConfig(), owner, skill);
  const { serverConfig, secretNames, envSourcedNames } = await resolveMcpServerConfig(buffer, { neverPrompt });
  // Whether a credential landed decides two things now (ahood-cli#158): the
  // mode a brand-new .mcp.json is created with below, and the warning after.
  // 0600 applies to creation only -- an existing file keeps its pre-existing
  // mode (#119) and gets the readability advisory in the warning instead.
  const wroteSecrets = secretsLanded(serverConfig, [...secretNames, ...envSourcedNames]);

  // Read-modify-write under an advisory lock, mirroring lockfile.ts's own
  // writeLockfileEntry: .mcp.json sits right next to the lockfile and can
  // hold other servers' secrets, so it gets the same protection against a
  // truncated write or a concurrent `add` racing the same read-modify-write.
  // Re-reads and re-checks the collision here rather than trusting the
  // pre-check above, since arbitrary time may have passed since then --
  // including, in the interactive case, however long the user took at the
  // secret prompt -- during which another process could have written the
  // same entry.
  withLock(MCP_CONFIG_PATH, () => {
    const fileContents = readMcpConfig();
    assertNoCollision(fileContents, owner, skill);
    (fileContents.mcpServers as Record<string, unknown>)[skill] = serverConfig;
    writeJsonFileAtomic(MCP_CONFIG_PATH, fileContents, wroteSecrets ? 0o600 : undefined);
  });

  const mcpKey = `${owner}/${skill}`;
  // ahood#1553 step 4 follow-up: server.json stays raw JSON (never gets the
  // inline header), so title/url are recorded on the lockfile entry and
  // mirrored onto the installed.json item below instead -- see
  // LockEntryProvenance's doc comment. ahood#1569: an explicit-@version mcp
  // install needs the same name resolution as a markdown root doc's header.
  const provenance = await provenanceMetaForAsync(owner, skill, meta);
  try {
    writeLockfileEntryVerifyingChecksum(LOCKFILE_PATH, mcpKey, {
      version: meta.version,
      checksum_sha256: meta.checksum_sha256,
      mcp_config_hash: hashMcpServerConfig(serverConfig),
      ...(meta.skill_id ? { skillId: meta.skill_id } : {}),
      provenance: { title: provenance.title, url: provenance.url },
    });
  } catch (error) {
    // Roll back the .mcp.json merge above under the same lock pattern --
    // re-read+delete rather than assuming nothing else changed it since.
    //
    // Runs for EVERY lockfile failure, not just a checksum conflict
    // (ahood-cli#132) -- the same widening updateMcpEntry below already got,
    // for the same reason. A rethrow-before-rollback here left the entry
    // this function just merged in -- including, on the npm+npx path, the
    // plaintext secret the user had just typed at the prompt -- sitting in
    // .mcp.json with no lockfile pin at all. `remove` then bails at its
    // `!dirExisted && !agentExisted && !hadLockfileEntry` check ("was not
    // installed -- nothing to remove") before it ever reaches its .mcp.json
    // cleanup, and a retried `add` refuses forever at assertNoCollision:
    // the credential is removable only by hand-editing .mcp.json, and
    // nothing tells the user it is there. Reachable from nothing worse than
    // withLock's 5s timeout against a concurrent ahood, or an EACCES/ENOSPC
    // on the write.
    //
    // Deletes, where updateMcpEntry's rollback restores: assertNoCollision
    // has already established there was no entry under this key before this
    // install wrote one, so there is nothing to put back. Deletes it
    // unconditionally rather than re-fingerprinting it first the way
    // remove.ts does -- remove is deciding about an entry of unknown age
    // that may hold an intentional local edit, while this one was written
    // by this same process moments ago and cannot be anyone else's work.
    // Re-verifying here would only reintroduce the stranded-secret dead end
    // above for whatever raced us.
    rollbackOrWarn(
      () => {
        withLock(MCP_CONFIG_PATH, () => {
          const fileContents = readMcpConfig();
          delete (fileContents.mcpServers as Record<string, unknown>)[skill];
          writeJsonFileAtomic(MCP_CONFIG_PATH, fileContents, wroteSecrets ? 0o600 : undefined);
        });
      },
      `WARNING: could not roll back ${MCP_CONFIG_PATH} after ${mcpKey}'s install failed -- its mcpServers."${skill}" entry (which may contain a secret you entered) may still be present while ${LOCKFILE_PATH} has no pin for it. Delete that entry by hand before re-running \`ahood skill add ${mcpKey}\`.`,
    );
    if (error instanceof LockfileChecksumConflictError) {
      throw new Error(checksumConflictMessage(mcpKey, meta, error.existing));
    }
    throw error;
  }
  recordInstallOrWarn({
    owner,
    slug: skill,
    version: meta.version,
    kind: "mcp",
    checksum_sha256: meta.checksum_sha256,
    provenance: { title: provenance.title, url: provenance.url },
  });
  console.log(`Installed ${owner}/${skill}@${meta.version} into ${MCP_CONFIG_PATH} as "${skill}"`);
  // Only the npm+npx package path ever carries secrets into `env` (headers
  // on a remote entry are static per v1's scope, per buildMcpServerConfig).
  warnIfSecretsWereWritten(serverConfig, secretNames, envSourcedNames);
}

// Re-runs the mcp install flow for an already-installed entry, moving its
// lockfile pin forward -- update.ts's real mcp-update path (ahood-cli#169).
// Unlike installMcpEntry, "the entry already exists" is expected here (it's
// the very entry being updated), so the safety check is inverted: rather
// than refusing because something's already there, this refuses UNLESS the
// on-disk entry's fingerprint still matches what was recorded at the last
// install/update -- same posture as assertNoCollision, applied to "is this
// still mine to touch" instead of "is this mine to create". If the entry is
// missing entirely, there's nothing to protect -- write fresh (self-heals a
// lockfile pin whose .mcp.json entry was deleted by hand without going
// through `ahood skill remove`). If it's present but doesn't match (or no
// fingerprint was ever recorded, e.g. an entry installed before this field
// existed), refuse rather than silently overwrite a possibly-intentional
// local edit.
export async function updateMcpEntry(owner: string, skill: string, meta: VersionMeta, currentEntry: LockEntry | undefined): Promise<void> {
  const key = `${owner}/${skill}`;
  const recordedHash = currentEntry?.mcp_config_hash;

  const fileContents = readMcpConfig();
  const mcpServers = fileContents.mcpServers as Record<string, unknown>;
  const existingOnDisk = Object.prototype.hasOwnProperty.call(mcpServers, skill) ? mcpServers[skill] : undefined;

  // Both refusal messages below point at manually editing .mcp.json, not
  // `ahood skill remove` -- remove refuses to delete an entry under
  // exactly these same two conditions (no recorded fingerprint, or a
  // fingerprint mismatch), so telling the user to "remove then add" would
  // send them into a sequence where remove leaves the entry in place *and*
  // clears the lockfile pin, and the follow-up add then fails on the very
  // same entry as a collision -- pin gone, credential still live, no CLI
  // path forward. Editing .mcp.json by hand and then running `add` is the
  // only sequence that actually resolves the state.
  if (existingOnDisk !== undefined) {
    if (recordedHash === undefined) {
      throw new Error(
        `Cannot verify ${key}'s .mcp.json entry matches what ahood last installed (no recorded fingerprint) -- delete the "${skill}" entry from mcpServers in .mcp.json by hand, then run \`ahood skill add ${key}\` to reinstall and enable automatic updates going forward.`,
      );
    }
    if (!matchesMcpConfigHash(existingOnDisk, recordedHash)) {
      throw new Error(
        `${key}'s .mcp.json entry appears to have been modified since install -- refusing to overwrite it. Delete the "${skill}" entry from mcpServers in .mcp.json by hand, then run \`ahood skill add ${key}\` to reinstall.`,
      );
    }
  }

  const buffer = await downloadVerifiedArchive(owner, skill, meta);
  // Reuse the secrets already in the entry rather than re-prompting for
  // them. Safe to trust specifically because the fingerprint check above has
  // just proven this is ahood's own unmodified entry; in the self-heal case
  // (no entry on disk at all) there's nothing to carry forward and a genuine
  // prompt is correct.
  const existingEnv = readMcpEntryEnv(existingOnDisk);
  const { serverConfig, secretNames, envSourcedNames } = await resolveMcpServerConfig(buffer, { existingEnv, allowNonTtyPrompt: false });
  // Same dual use as installMcpEntry's (ahood-cli#158): the self-heal case can
  // CREATE a .mcp.json that just resolved a secret (the carried-forward env is
  // gone with a hand-deleted entry, so a genuine resolution just happened),
  // and the warning needs the same fact afterward.
  const wroteSecrets = secretsLanded(serverConfig, [...secretNames, ...envSourcedNames]);

  // Read-modify-write under an advisory lock, mirroring installMcpEntry's
  // own pattern. Re-checks the fingerprint here too (not just above) since
  // arbitrary time may have passed since the pre-check -- the download, and
  // any secret prompt inside resolveMcpServerConfig -- during which another
  // process could have changed the entry.
  let previousOnDisk: unknown;
  withLock(MCP_CONFIG_PATH, () => {
    const fresh = readMcpConfig();
    const freshServers = fresh.mcpServers as Record<string, unknown>;
    const freshExisting = Object.prototype.hasOwnProperty.call(freshServers, skill) ? freshServers[skill] : undefined;
    if (freshExisting !== undefined && (recordedHash === undefined || !matchesMcpConfigHash(freshExisting, recordedHash))) {
      throw new Error(`${key}'s .mcp.json entry changed while updating -- refusing to overwrite it. Re-run \`ahood mcp update ${key}\` if this was unexpected.`);
    }
    previousOnDisk = freshExisting;
    freshServers[skill] = serverConfig;
    writeJsonFileAtomic(MCP_CONFIG_PATH, fresh, wroteSecrets ? 0o600 : undefined);
  });

  const skillId = meta.skill_id ?? currentEntry?.skillId;
  // ahood#1553 step 4 follow-up: same substitute-location record as
  // installMcpEntry's -- refreshed on every update so a title/slug change
  // upstream still shows up here. ahood#1569: same async name resolution too.
  const provenance = await provenanceMetaForAsync(owner, skill, meta);
  try {
    writeLockfileEntryVerifyingChecksum(LOCKFILE_PATH, key, {
      version: meta.version,
      checksum_sha256: meta.checksum_sha256,
      mcp_config_hash: hashMcpServerConfig(serverConfig),
      ...(skillId ? { skillId } : {}),
      provenance: { title: provenance.title, url: provenance.url },
    });
  } catch (error) {
    // Roll back the .mcp.json overwrite above under the same lock pattern,
    // restoring the entry to what it was before this update touched it --
    // not deleting it, unlike installMcpEntry's rollback: unless this was
    // the self-heal-a-missing-entry case (previousOnDisk undefined), there
    // WAS a working entry here before this update began.
    //
    // Runs for EVERY lockfile failure, not just a checksum conflict. A
    // rethrow-before-rollback here left .mcp.json holding the new config
    // while the lockfile kept the old version and old mcp_config_hash, after
    // which the fingerprint never matches again and both `update` and
    // `remove` permanently refuse -- the exact dead end the comments above
    // exist to prevent, reachable from nothing worse than withLock's 5s
    // timeout against a concurrent ahood, or an EACCES/ENOSPC on the write.
    //
    // The rollback itself can fail for the same reason the write did (lock
    // still contended, disk still full), so it goes through rollbackOrWarn:
    // the original error below is the more actionable one, and masking it
    // with this one would hide why the update failed in the first place.
    rollbackOrWarn(
      () => {
        withLock(MCP_CONFIG_PATH, () => {
          const fileContents = readMcpConfig();
          const mcpServers = fileContents.mcpServers as Record<string, unknown>;
          if (previousOnDisk === undefined) {
            delete mcpServers[skill];
          } else {
            mcpServers[skill] = previousOnDisk;
          }
          writeJsonFileAtomic(MCP_CONFIG_PATH, fileContents, wroteSecrets ? 0o600 : undefined);
        });
      },
      `WARNING: could not roll back ${MCP_CONFIG_PATH} after ${key}'s update failed -- its mcpServers."${skill}" entry may be on the new version while ${LOCKFILE_PATH} still pins the old one. Delete that entry by hand and run \`ahood skill add ${key}\` to reinstall.`,
    );
    if (error instanceof LockfileChecksumConflictError) {
      throw new Error(checksumConflictMessage(key, meta, error.existing));
    }
    throw error;
  }

  recordInstallOrWarn({
    owner,
    slug: skill,
    version: meta.version,
    kind: "mcp",
    checksum_sha256: meta.checksum_sha256,
    provenance: { title: provenance.title, url: provenance.url },
  });
  console.log(`Updated ${key} to ${meta.version}`);
  warnIfSecretsWereWritten(serverConfig, secretNames, envSourcedNames);
}

// Downloads a specific version's archive and verifies it against the
// checksum in `meta`, WITHOUT extracting anything -- the shared first half
// of add()'s download flow below, pulled out so `diff.ts` (ahood-cli#88) can
// fetch two versions' archives the same verified way without duplicating
// the download/checksum logic.
//
// `deadline` is a parameter only so tests can shorten it; every caller takes
// the default.
export async function downloadVerifiedArchive(
  owner: string,
  skill: string,
  meta: VersionMeta,
  deadline: ProgressDeadline = DOWNLOAD_DEADLINE,
): Promise<Buffer> {
  const downloadPath = `/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(skill)}/download?version=${encodeURIComponent(meta.version)}`;
  // ahood-cli#256: same bounded 429 retry as apiJson. A bare apiFetch here
  // meant the metadata call rode out a rate limit and the download right after
  // it failed the install on the first 429.
  const downloadRes = await apiFetchWithRateLimitRetry(
    downloadPath,
    { headers: { "X-Ahood-Source": "cli" }, redirect: "follow" },
    { progressDeadline: deadline },
  );
  if (!downloadRes.ok) {
    // Same host as every other apiJson call, so this must throw ApiError
    // (not a plain Error) to get the right exitCodeFor mapping (401/404/5xx),
    // and route the body through sanitizeErrorMessage -- an unsanitized WAF/
    // proxy HTML page would otherwise dump straight to the terminal here,
    // exactly what that function exists to prevent elsewhere (ahood-cli#102).
    const rawBody = await downloadRes.text().catch(() => "");
    const body = rawBody ? sanitizeErrorMessage(rawBody) : "";
    throw new ApiError(downloadRes.status, `Download failed with status ${downloadRes.status}${body ? `: ${body}` : ""}`);
  }
  // ahood-cli#256: headers arrived, then the body stalled or the socket died.
  // That is a transport failure (exit 6, retryable), not the generic exit 1 it
  // used to be. readBoundedBody's own size-cap errors pass through untouched.
  const buffer = await readBoundedBody(downloadRes, MAX_DOWNLOAD_BYTES).catch((error: unknown) => {
    throw isBodyReadFailure(error) ? bodyReadError(downloadPath, error) : error;
  });

  const actualChecksum = createHash("sha256").update(buffer).digest("hex");
  if (actualChecksum !== meta.checksum_sha256) {
    throw new Error(
      `Checksum mismatch for ${owner}/${skill}@${meta.version}: expected ${meta.checksum_sha256}, got ${actualChecksum}. Refusing to install.`,
    );
  }
  return buffer;
}

// `ahood doc add` (ahood-cli#182) and `ahood project add` (#185): only the
// root doc (DOC.md / PROJECT.md) is extracted, written atomically to the
// kind's pinned file (spec.ts pinnedFilePath), and pinned with its kind so
// remove/update can tell the pin apart without asking the registry. If the
// pin can't be written, the file goes back to what it was: the previous
// version's content on an update, nothing on a fresh install.
async function installPinnedFile(kind: PinnedFileKind, owner: string, skill: string, meta: VersionMeta, buffer: Buffer): Promise<void> {
  const key = `${owner}/${skill}`;
  // ahood#1553 step 4: DOC.md/PROJECT.md/LOOP.md are markdown, so (unlike
  // the mcp kind's server.json) the header is stamped inline. ahood#1569:
  // async so a pinned-@version install still resolves the registry name.
  const content = await extractSingleFileContent(buffer, KINDS[kind].rootDoc, await provenanceMetaForAsync(owner, skill, meta));
  const destPath = pinnedFilePath(kind, owner, skill);
  const previous = existsSync(destPath) ? readFileSync(destPath) : undefined;
  writeFileAtomic(destPath, content);
  try {
    writeLockfileEntryVerifyingChecksum(LOCKFILE_PATH, key, {
      version: meta.version,
      checksum_sha256: meta.checksum_sha256,
      kind,
      ...(meta.skill_id ? { skillId: meta.skill_id } : {}),
    });
  } catch (error) {
    rollbackOrWarn(
      () => (previous === undefined ? rmSync(destPath, { force: true }) : writeFileAtomic(destPath, previous)),
      `WARNING: could not restore ${destPath} after ${key}'s install failed -- it may not match its ${LOCKFILE_PATH} pin. Run \`ahood ${kind} remove ${key}\` to clean it up.`,
    );
    if (error instanceof LockfileChecksumConflictError) {
      throw new Error(checksumConflictMessage(key, meta, error.existing));
    }
    throw error;
  }
  recordInstallOrWarn({ owner, slug: skill, version: meta.version, kind, checksum_sha256: meta.checksum_sha256 });
  console.log(`Installed ${key}@${meta.version} to ${destPath}`);
}

// Refuses a pinned-file install before the download when its path is not
// this key's to write: a file no pin claims was not written by ahood, and a
// path another pin claims (a second project guide) belongs to that pin.
function assertPinnedFileIsOurs(kind: PinnedFileKind, owner: string, skill: string): void {
  const key = `${owner}/${skill}`;
  const destPath = pinnedFilePath(kind, owner, skill);
  const holder = Object.entries(readLockfile(LOCKFILE_PATH)).find(([pinKey, pin]) => {
    if (!isPinnedFileKind(pin.kind)) return false;
    const [pinOwner, pinSlug] = pinKey.split("/");
    return pinnedFilePath(pin.kind, pinOwner, pinSlug) === destPath;
  })?.[0];
  if (holder !== undefined && holder !== key) {
    throw new Error(
      `${holder} is already installed at ${destPath} -- refusing to replace it with ${key}. ` +
        `Run \`ahood ${kind} remove ${holder}\` first.`,
    );
  }
  if (holder === undefined && existsSync(destPath)) {
    throw new Error(
      `${destPath} already exists and is not pinned as ${key} in ${LOCKFILE_PATH} -- refusing to overwrite it. ` +
        "Move or delete it first.",
    );
  }
}

export async function add(args: string[], scope?: KindScope): Promise<void> {
  const USAGE = usageLine(scope?.noun ?? "skill", "add");
  // Parsed once, here, and the result handed down (ahood-cli#260). add used to
  // read args[0] before the install and AGAIN after it, so anything but a
  // spec-first invocation could install and only then fail; and `add a/b c/d`
  // installed a/b and never mentioned c/d.
  const { positionals, has } = parseArgs(args, { usage: USAGE, booleans: ["--json"], min: 1, max: 1 });
  const spec = parseOwnerSkillVersion(positionals[0], USAGE);
  const json = has("--json");
  // --json (ahood-cli#251): the install paths' own lines and warnings go to
  // stderr and stdout gets one document. `installed_path` is the absolute
  // path `ahood status --json` and `ahood pin --json` report for this install
  // (installedPathFor), so the three agree on what to call it.
  const installed = await withProseOnStderr(json, () => addArtifact(spec, scope, json));
  if (json) {
    printJson({
      owner: spec.owner,
      skill: spec.skill,
      version: installed.version,
      kind: installed.kind,
      installed_path: installedPathFor(installed.kind, spec.owner, spec.skill),
    });
    return;
  }
  // ahood#1640: reached only after a completed install (every failure throws).
  printRateHint(strictKind(scope) ?? "skill", spec.owner, spec.skill);
}

async function addArtifact(
  { owner, skill, version: requestedVersion }: ReturnType<typeof parseOwnerSkillVersion>,
  scope?: KindScope,
  neverPrompt = false,
): Promise<{ version: string; kind: CliKind }> {
  const key = `${owner}/${skill}`;

  const meta = await fetchVersionMeta(owner, skill, requestedVersion);
  // Kind-scoped install (`ahood agent add`, `ahood mcp add`, ahood-cli#172):
  // refused here, before the download, the lockfile and every write below.
  // Both metadata routes report the entry's kind, so this costs no request.
  assertKind(scope, key, meta.kind, "add", "install");
  // Legacy cross-kind `ahood skill add` of a doc or project guide stays
  // refused (ahood-cli#175, #185): it used to fall through to the skill path
  // and extract it into .claude/skills/<owner>@<slug>/ with no SKILL.md --
  // not a working skill, with nothing telling the user. These kinds install
  // only through their own scope (`ahood doc add`, `ahood project add`),
  // which writes the one pinned file below. Refused before the download, the
  // lockfile and any write. Entries with NO kind keep the legacy behaviour.
  // A prompt (ahood-cli#206) is never installed at all, by any noun -- the
  // scoped `ahood prompt add` is refused in the dispatcher; this is the
  // legacy cross-kind path, which would otherwise unpack it as a skill.
  if (meta.kind === "prompt") {
    throw new UsageError(
      `${key} is ${describeKind("prompt")} (${KINDS.prompt.about}), not a skill, and is never installed. ` +
        `Fill it in and print it with \`ahood prompt get ${key}\`.`,
    );
  }
  const pinnedKind = isPinnedFileKind(meta.kind) ? meta.kind : undefined;
  if (pinnedKind !== undefined && strictKind(scope) !== pinnedKind) {
    throw new UsageError(
      `${key} is ${describeKind(pinnedKind)} (${KINDS[pinnedKind].about}), not a skill. ` +
        `Install it with \`ahood ${pinnedKind} add ${key}\`, or read it without installing with \`ahood ${pinnedKind} read ${key}\`.`,
    );
  }
  if (pinnedKind !== undefined) assertPinnedFileIsOurs(pinnedKind, owner, skill);

  // A lockfile entry records the checksum this exact version was installed
  // with; if a later fetch of the "same" version disagrees, either the
  // published artifact changed after being pinned or the registry response
  // was tampered with in transit -- either way this is not something to
  // silently accept and overwrite. This early, UNLOCKED read is a fast-fail
  // optimization only (skip an entire download for the common, non-
  // concurrent case) -- it provides no real guarantee under concurrent
  // installs. The actual enforcement is the locked, read-check-write
  // writeLockfileEntryVerifyingChecksum call at each write site below
  // (ahood-cli#101).
  const existingEntry = readLockfile(LOCKFILE_PATH)[key];
  if (existingEntry && existingEntry.version === meta.version && existingEntry.checksum_sha256 !== meta.checksum_sha256) {
    throw new Error(checksumConflictMessage(key, meta, existingEntry));
  }

  if (meta.yanked_at) {
    console.warn(`WARNING: ${key}@${meta.version} has been yanked. Installing anyway.`);
  }
  // scripts/ warning: mirrors the web detail page's banner (platform ADR's
  // Open Risk #7) -- a CLI-only user installing via `add` would otherwise
  // never see this at all. Skipped for an agent install: only AGENT.md's
  // content is ever extracted/written on that path (extractSingleFileContent
  // never touches anything else in the archive), so a scripts/ entry in the
  // manifest can never actually land on disk there -- the warning would be
  // both mislabeled ("skill") and about a risk that can't materialize
  // (ahood-cli final review finding #5).
  if (meta.kind !== "agent" && meta.kind !== "mcp" && pinnedKind === undefined && meta.manifest.some((f) => f.path.startsWith("scripts/"))) {
    console.warn("WARNING: this skill includes a scripts/ directory. Review its contents before use.");
  }

  const buffer = await downloadVerifiedArchive(owner, skill, meta);

  if (meta.kind === "agent") {
    // ahood#1553 step 4: AGENT.md is markdown, stamped inline like SKILL.md.
    // ahood#1569: async so a pinned-@version install still resolves the name.
    const content = await extractSingleFileContent(buffer, "AGENT.md", await provenanceMetaForAsync(owner, skill, meta));
    mkdirSync(AGENTS_ROOT, { recursive: true });
    const destPath = agentPath(owner, skill);
    // Kept so a failed pin can put the previous version back, exactly as
    // installPinnedFile does (ahood-cli#258).
    const previous = existsSync(destPath) ? readFileSync(destPath) : undefined;
    writeFileAtomic(destPath, content);
    try {
      writeLockfileEntryVerifyingChecksum(LOCKFILE_PATH, key, {
        version: meta.version,
        checksum_sha256: meta.checksum_sha256,
        ...(meta.skill_id ? { skillId: meta.skill_id } : {}),
      });
    } catch (error) {
      // Widened past the checksum-conflict case with installMcpEntry's own
      // rollback (ahood-cli#132): an agent file left behind by a lock
      // timeout is less dangerous than a stranded mcp secret -- `remove`
      // finds it via agentExisted even with no pin -- but "a failed install
      // installs nothing" is the invariant worth having at all three sites.
      // On an update that means restoring the previous version, not deleting
      // the file: deleting it took a working agent away over a transient
      // lock timeout while the lockfile went on pinning it (ahood-cli#258).
      rollbackOrWarn(
        () => (previous === undefined ? rmSync(destPath, { force: true }) : writeFileAtomic(destPath, previous)),
        previous === undefined
          ? `WARNING: could not remove ${destPath} after ${key}'s install failed -- it may be left behind with no ${LOCKFILE_PATH} pin. Run \`ahood skill remove ${key}\` to clean it up.`
          : `WARNING: could not restore ${destPath} after ${key}'s update failed -- it may not match its ${LOCKFILE_PATH} pin. Run \`ahood skill add ${key}\` to reinstall.`,
      );
      if (error instanceof LockfileChecksumConflictError) {
        throw new Error(checksumConflictMessage(key, meta, error.existing));
      }
      throw error;
    }
    recordInstallOrWarn({ owner, slug: skill, version: meta.version, kind: "agent", checksum_sha256: meta.checksum_sha256 });
    console.log(`Installed ${key}@${meta.version} to ${destPath}`);
    return { version: meta.version, kind: "agent" };
  }

  if (meta.kind === "mcp") {
    await installMcpEntry(owner, skill, meta, buffer, neverPrompt);
    return { version: meta.version, kind: "mcp" };
  }

  if (pinnedKind !== undefined) {
    await installPinnedFile(pinnedKind, owner, skill, meta, buffer);
    return { version: meta.version, kind: pinnedKind };
  }

  // Flat, owner@skill-joined directory name so Claude Code's own one-level-deep
  // project-skill scan actually discovers it (see skillDir's comment in spec.ts).
  const destDir = skillDir(owner, skill);
  // ahood#1553 step 4: only SKILL.md at the archive's top level is stamped;
  // every other file (scripts/, nested docs, ...) is written as-is.
  // ahood#1569: this is the exact path the bug was filed from -- a pinned
  // `ahood skill add owner/skill@version` -- so it needs the async resolver.
  const provenance = { fileName: "SKILL.md", meta: await provenanceMetaForAsync(owner, skill, meta) };
  try {
    // The pin is written inside installSkillDir, which undoes its own swap if
    // the write throws -- for any reason, not just a checksum conflict
    // (ahood-cli#132), and by restoring the previous version rather than
    // deleting what is there (ahood-cli#258).
    await installSkillDir(key, buffer, destDir, provenance, () =>
      writeLockfileEntryVerifyingChecksum(LOCKFILE_PATH, key, {
        version: meta.version,
        checksum_sha256: meta.checksum_sha256,
        ...(meta.skill_id ? { skillId: meta.skill_id } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof LockfileChecksumConflictError) {
      throw new Error(checksumConflictMessage(key, meta, error.existing));
    }
    throw error;
  }

  recordInstallOrWarn({ owner, slug: skill, version: meta.version, kind: "skill", checksum_sha256: meta.checksum_sha256 });
  console.log(`Installed ${key}@${meta.version} to ${destDir}`);
  return { version: meta.version, kind: "skill" };
}
