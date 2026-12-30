import { isValidReleaseId, isValidSha256Hex, PlayManifestSchema, RemixProvenanceSchema, scanTextForSecrets } from "@pressmake/cloud-contract";
import { sha256Hex } from "../auth/pkce.js";
import type { FeatureServices } from "../feature-routes.js";
import { StudioError } from "../studio/core.js";
import { loadSource, remixQuery } from "../studio/sources.js";

type Catalog = Pick<FeatureServices, "repository" | "objects">;

export async function approvedLicense(ctx: Pick<Catalog, "objects">, digest: string) {
  if (!isValidSha256Hex(digest)) return null;
  const grant = await ctx.objects.get("studio/approved/" + digest);
  if (!grant || grant.size > 80) return null;
  const license = await grant.text();
  return /^[a-zA-Z0-9_-]{1,80}$/.test(license) ? license : null;
}

// The published build and editable grant must still agree on this exact
// release. A newer project head never substitutes for a withdrawn grant.
export async function remixProvenance(ctx: Catalog, releaseId: string) {
  if (!isValidReleaseId(releaseId)) return null;
  const row = await ctx.repository.prepare(`SELECT r.title,r.engine_id,f.manifest_digest,f.declarations_json,EXISTS (${remixQuery}) AS editable,
    f.artifact_digest,r.remix_source_digest,r.remix_license_version FROM play_public_builds v
    JOIN play_profiles f USING(release_id,artifact_digest) JOIN releases r USING(release_id)
    WHERE v.release_id=? AND r.channel='signed' AND f.eligibility NOT IN ('revoked','rejected')
    AND NOT EXISTS (SELECT 1 FROM official_revocations_v2 WHERE scope='release' AND target=r.release_id)`)
    .bind(releaseId, releaseId).first<{
      title: string; engine_id: string; manifest_digest: string; declarations_json: string;
      artifact_digest: string; editable: number; remix_source_digest: string | null; remix_license_version: string | null;
    }>();
  if (!row || await sha256Hex(row.declarations_json) !== row.manifest_digest ||
      scanTextForSecrets(row.title).length || scanTextForSecrets(row.declarations_json).length) return null;
  let manifest;
  try {
    manifest = PlayManifestSchema.safeParse(JSON.parse(row.declarations_json)).data;
  } catch {
    return null;
  }
  if (!manifest || manifest.releaseId !== releaseId || manifest.engine !== row.engine_id ||
      manifest.artifactDigest !== row.artifact_digest) return null;
  let allowed = false;
  if (row.editable && manifest.remix.allowed && manifest.remix.editableSnapshot &&
      row.remix_source_digest && row.remix_license_version &&
      await approvedLicense(ctx, row.remix_source_digest) === row.remix_license_version) {
    const snapshot = await loadSource(ctx, "studio/remix/" + releaseId, row.remix_source_digest).catch(error => {
      if (error instanceof StudioError || error instanceof SyntaxError) return null;
      throw error;
    });
    allowed = snapshot?.manifest.engine === manifest.engine;
  }
  return RemixProvenanceSchema.safeParse({ ...manifest.remix, allowed, editableSnapshot: allowed, releaseId, title: row.title,
    engine: manifest.engine, expectedManifestDigest: row.manifest_digest, coreAction: manifest.experience.coreAction }).data ?? null;
}

export async function remixSource(ctx: Catalog, releaseId: string) {
  const info = await remixProvenance(ctx, releaseId);
  return info?.allowed && info.editableSnapshot ? info : null;
}
