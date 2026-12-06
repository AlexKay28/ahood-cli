import { apiJson } from "../http.js";
import { confirm } from "../confirm.js";
import { assertJsonHasConsent, printJson } from "../json-output.js";
import { parseOwnerSkill, parseOwnerSkillVersion } from "../spec.js";
import { fetchVersionMeta } from "./add.js";
import { parseArgs, YES_FLAGS } from "../flags.js";
import { sanitizeForTerminal } from "../terminal-safe.js";
import { ensureRemoteKind, type KindScope } from "../kinds.js";
import { usageLine } from "../help.js";


// yankVersion's response is `ok: true` plus an optional latest_version_warning
// when the post-yank latest_version_id recompute failed -- see the comment at
// its call site below.
type YankResponse = {
  latest_version_warning?: string;
};

// A bare "owner/skill" has no "@" at all, so lastIndexOf("@") is -1 and this
// is a whole-skill unpublish (preserves the exact pre-existing behavior).
// "owner/skill@1.2.3" has an "@" at index > 0 and is a single-version yank
// instead -- parseOwnerSkillVersion is reused rather than re-parsing "@" by
// hand, so the same version-format validation (spec.ts's SEMVER_RE / the
// "latest" literal) applies here as it already does for `add`/`view`.
function isVersioned(spec: string): boolean {
  return spec.lastIndexOf("@") > 0;
}

export async function unpublish(args: string[], scope?: KindScope): Promise<void> {
  const USAGE = usageLine(scope?.noun ?? "skill", "unpublish");
  // Strict, and first (ahood-cli#260): `unpublish a/b --dry-run --yes` used to
  // ignore the flag it didn't know and delete the skill for everyone.
  const parsed = parseArgs(args, { usage: USAGE, booleans: [...YES_FLAGS, "--json"], min: 1, max: 1 });
  const yes = parsed.has(...YES_FLAGS);
  const jsonOutput = parsed.has("--json");
  assertJsonHasConsent(jsonOutput, yes, USAGE);
  const spec = parsed.positionals[0];

  if (isVersioned(spec)) {
    const { owner, skill, version: parsedVersion } = parseOwnerSkillVersion(spec, USAGE);
    // Before resolving "latest", before the prompt, before the DELETE.
    await ensureRemoteKind(scope, owner, skill, "unpublish", "yank a version of");

    // parseOwnerSkillVersion only validates *syntax* -- an omitted "@version"
    // or an explicit "@latest" both parse to the literal string "latest".
    // But the yank request below hits DELETE .../versions/{version}, which
    // does an exact match against skill_versions.version (ahood-cli#62):
    // there is no "latest" row there, only the download endpoint resolves
    // that literal server-side. So "latest" has to be resolved to a real
    // version string client-side, up front, or the DELETE just 404s with a
    // generic "Not found" that gives no hint the problem is the word
    // "latest". add.ts's fetchVersionMeta already solves exactly this (GET
    // /api/v1/skills/{owner}/{skill}, whose response is joined against
    // latest_version_id) for its own metadata lookup -- reused verbatim here
    // rather than duplicating the resolution logic, and it already throws a
    // clear "<owner>/<skill> has no published version" error for the
    // no-versions-yet edge case instead of leaving that to a confusing 404.
    // An explicit @1.2.3 skips this lookup entirely -- it's already a
    // literal the DELETE endpoint understands, so no extra request is made.
    const version =
      parsedVersion === "latest" ? (await fetchVersionMeta(owner, skill, "latest")).version : parsedVersion;
    const key = `${owner}/${skill}@${version}`;

    // Yanking is less destructive than a whole-skill delete (existing
    // lockfile-pinned installs keep resolving/verifying against it -- see
    // add.ts's yanked_at warning), so the prompt wording says so instead of
    // reusing the whole-skill "permanently delete ... for everyone" text,
    // which would overstate what actually happens here.
    const confirmed = yes
      ? true
      : await confirm(
          `Yank ${key}? Existing installs keep working; new installs will be warned. Type "yes" to confirm: `,
        );

    if (!confirmed) {
      console.log("Aborted.");
      return;
    }

    // DELETE on the version resource itself (no separate /yank sub-route):
    // the server treats this the same way whole-skill DELETE already does
    // (a soft delete that sets a timestamp column, never removes the row),
    // just scoped one level down to skill_versions.yanked_at/yanked_reason
    // instead of skills.deleted_at. Mirroring that existing verb/path
    // convention rather than inventing a new one.
    const result = await apiJson<YankResponse>(
      `/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(skill)}/versions/${encodeURIComponent(version)}`,
      { method: "DELETE" },
    );
    if (jsonOutput) {
      // latest_version_warning rides along in the document as well as on
      // stderr below: it is the one signal a stale latest pointer leaves.
      printJson({
        owner,
        skill,
        version,
        yanked: true,
        ...(result.latest_version_warning ? { latest_version_warning: result.latest_version_warning } : {}),
      });
    } else {
      console.log(`Yanked ${key}. Existing lockfile pins still resolve; new installs will be warned off it.`);
    }
    // yankVersion (lib/skills/mutations.ts) still returns ok:true here even
    // when the yank itself succeeded but the latest_version_id recompute
    // that follows it failed -- it attaches this field instead of failing
    // the whole request, since the yank already took effect. Discarding the
    // response body would silently drop that signal (ahood-cli#68): the
    // pointer could now be stale with nothing in the terminal to say so, and
    // a later `ahood skill add owner/skill` trusts latest_version_id completely.
    if (result.latest_version_warning) {
      console.warn(`WARNING: ${sanitizeForTerminal(result.latest_version_warning)}`);
    }
    return;
  }

  const { owner, skill } = parseOwnerSkill(spec, USAGE);
  const key = `${owner}/${skill}`;
  await ensureRemoteKind(scope, owner, skill, "unpublish", "unpublish");

  // --yes bypasses the prompt for scripts/CI; otherwise a closed stdin (no
  // TTY, no piped answer either) now throws via confirm()'s "close" handling
  // instead of silently exiting 0 with nothing prompted, confirmed, or done.
  const confirmed = yes
    ? true
    : await confirm(`This will permanently delete ${key} for everyone who has installed it. Type "yes" to confirm: `);

  if (!confirmed) {
    console.log("Aborted.");
    return;
  }

  await apiJson(`/api/v1/skills/${encodeURIComponent(owner)}/${encodeURIComponent(skill)}`, { method: "DELETE" });
  if (jsonOutput) {
    printJson({ owner, skill, unpublished: true });
    return;
  }
  console.log(`Unpublished ${key}. Run \`ahood skill remove ${key}\` to also remove your local copy.`);
}
