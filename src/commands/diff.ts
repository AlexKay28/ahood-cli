import { createPatch } from "diff";
import { fetchVersionMeta, downloadVerifiedArchive, extractSingleFileContent, type VersionMeta } from "./add.js";
import { parseOwnerSkill, SEMVER_RE } from "../spec.js";
import { UsageError } from "../usage-error.js";
import { sanitizeDocumentForTerminal, sanitizeForTerminal } from "../terminal-safe.js";
import { unrecognizedArgs } from "../flags.js";
import { assertKind, isCliKind, KINDS, type KindScope } from "../kinds.js";
import { usageLine } from "../help.js";


// Both versions must be explicit semver here, unlike `add`'s
// parseOwnerSkillVersion which lets "latest" default the version -- a diff
// is meaningless without two concrete, unambiguous versions to compare, and
// "latest" would silently mean two different things if the registry gained
// a new version between resolving vA and vB.
function validateVersion(version: string, spec: string, USAGE: string): void {
  if (!SEMVER_RE.test(version)) {
    throw new UsageError(`Invalid version "${version}" in "${spec}" -- expected a semver like 1.2.3.\n${USAGE}`);
  }
}

// Extracts SKILL.md's content from a downloaded version archive. Unlike an
// agent's AGENT.md (always present, since that's the only file an agent
// package ever installs), a skill package could in principle omit
// SKILL.md's presence from the manifest we already fetched -- checked
// up front so a missing file produces a clean message instead of
// extractSingleFileContent's generic "not found in the downloaded archive".
//
// The file is the entry's root document (ahood-cli#182): SKILL.md for a skill
// or an entry with no kind (unchanged), AGENT.md, server.json or DOC.md for
// the other kinds, which have no SKILL.md to diff.
async function fetchSkillMdContent(owner: string, skill: string, meta: VersionMeta, rootDoc: string): Promise<string> {
  if (!meta.manifest.some((f) => f.path === rootDoc || f.path === `./${rootDoc}`)) {
    throw new Error(`${owner}/${skill}@${meta.version} has no ${rootDoc} in its manifest.`);
  }
  const buffer = await downloadVerifiedArchive(owner, skill, meta);
  const content = await extractSingleFileContent(buffer, rootDoc);
  return content.toString("utf-8");
}

export type ManifestDiff = { added: string[]; removed: string[]; changed: string[] };

// Compares two versions' manifests by path. VersionMeta.manifest only
// carries `{path}` (no per-file size or checksum), so "added"/"removed" are
// fully determined by path presence, but "changed" can only be reported for
// SKILL.md itself (the one file whose content we've already downloaded and
// diffed above) -- there is no way to tell whether some other common path's
// *content* differs without downloading and comparing it too, which is out
// of scope for this command (see the resolution-plan comment on issue #88).
function diffManifests(
  manifestA: VersionMeta["manifest"],
  manifestB: VersionMeta["manifest"],
  skillMdChanged: boolean,
  rootDoc: string,
): ManifestDiff {
  const pathsA = new Set(manifestA.map((f) => f.path));
  const pathsB = new Set(manifestB.map((f) => f.path));
  const added = [...pathsB].filter((p) => !pathsA.has(p)).sort();
  const removed = [...pathsA].filter((p) => !pathsB.has(p)).sort();
  const changed: string[] = [];
  if (skillMdChanged && pathsA.has(rootDoc) && pathsB.has(rootDoc)) {
    changed.push(rootDoc);
  }
  return { added, removed, changed };
}

export async function diff(args: string[], scope?: KindScope): Promise<void> {
  const USAGE = usageLine(scope?.noun ?? "skill", "diff");
  // Delegated to flags.ts's shared stripping helper rather than the naive
  // `args.filter((a) => !a.startsWith("--"))` this used to do, which silently
  // dropped any unrecognized "--" flag (a typo'd --jsonn proceeded as if never
  // typed) and silently discarded any stray extra positional beyond the three
  // expected -- the exact bug class #134/#135/#136 fixed for every sibling
  // command that already calls unrecognizedArgs.
  const positionals = unrecognizedArgs(args, ["--json"], []);
  const unknownFlag = positionals.find((a) => a.startsWith("-"));
  if (unknownFlag) throw new UsageError(`Unknown flag: ${unknownFlag}\n${USAGE}`);
  if (positionals.length > 3) throw new UsageError(`Unexpected argument "${positionals[3]}".\n${USAGE}`);
  const jsonOutput = args.includes("--json");
  const [spec, versionA, versionB] = positionals;
  if (!spec || !versionA || !versionB) throw new UsageError(USAGE);

  const { owner, skill } = parseOwnerSkill(spec, USAGE);
  validateVersion(versionA, `${spec} ${versionA}`, USAGE);
  validateVersion(versionB, `${spec} ${versionB}`, USAGE);

  const [metaA, metaB] = await Promise.all([
    fetchVersionMeta(owner, skill, versionA),
    fetchVersionMeta(owner, skill, versionB),
  ]);
  // Both version responses carry the entry's kind; checked before either archive is downloaded.
  assertKind(scope, `${owner}/${skill}`, metaA.kind, "diff", "diff");

  const rootDoc = isCliKind(metaA.kind) ? KINDS[metaA.kind].rootDoc : "SKILL.md";

  const [contentA, contentB] = await Promise.all([
    fetchSkillMdContent(owner, skill, metaA, rootDoc),
    fetchSkillMdContent(owner, skill, metaB, rootDoc),
  ]);

  // The --json key stays `skillmd_diff` whatever the root document is, so
  // the output shape never changes.
  const skillmdDiff = createPatch(rootDoc, contentA, contentB, versionA, versionB);
  const skillMdChanged = contentA !== contentB;
  const manifest = diffManifests(metaA.manifest, metaB.manifest, skillMdChanged, rootDoc);

  if (jsonOutput) {
    console.log(JSON.stringify({ skillmd_diff: skillMdChanged ? skillmdDiff : "", manifest }));
    return;
  }

  console.log(`${owner}/${skill}: ${versionA} -> ${versionB}`);
  console.log("");
  if (skillMdChanged) {
    console.log(sanitizeDocumentForTerminal(skillmdDiff));
  } else {
    console.log(`${rootDoc} is unchanged between these versions.`);
  }

  const summaryParts: string[] = [];
  if (manifest.added.length > 0) summaryParts.push(`Files added: ${manifest.added.map((p) => sanitizeForTerminal(p)).join(", ")}`);
  if (manifest.removed.length > 0) summaryParts.push(`Files removed: ${manifest.removed.map((p) => sanitizeForTerminal(p)).join(", ")}`);
  if (manifest.changed.length > 0) summaryParts.push(`Files changed: ${manifest.changed.map((p) => sanitizeForTerminal(p)).join(", ")}`);
  if (summaryParts.length > 0) {
    console.log("");
    for (const line of summaryParts) console.log(line);
  }
}
