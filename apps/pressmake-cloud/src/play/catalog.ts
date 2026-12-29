import {
  CLOUD_LIMITS, scanTextForSecrets, PlayManifestSchema, PlayProfileSchema, StudioCheckSchema, isValidReleaseId,
  type PlayManifest, type PlayProfile,
} from "@pressmake/cloud-contract";
import { bytesToHex, generateOpaqueId, sha256Hex } from "../auth/pkce.js";
import type { FeatureServices } from "../feature-routes.js";
import { releaseCoverKey, releaseFileKey, releasePrefix } from "../storage/r2-store.js";
import { latestReceipt, trustDigest, type CheckerTrust } from "../studio/receipts.js";
import { verifyOfficial } from "./official-proof.js";
import type { Device } from "./authority.js";

const MAX_CANDIDATES = 512;
const SLATE_MS = 30 * 60_000;
const PREFIX = "snapshots/play-v1/";
export interface Slate {
  batchId: string;
  profile: Device;
  revision: number;
  expires: number;
  ids: string[];
}

export async function revision({ repository }: FeatureServices) {
  const value = await repository.prepare("SELECT play_catalog_revision FROM community_feed_revision WHERE id=1")
    .first<number>("play_catalog_revision");
  if (value === null) throw new Error("Missing play catalog revision");
  return value;
}

// A slate fixes order only. Neither a sealed release nor its position in a
// snapshot grants permission to display a card, mount a game or post a play.
// Start each slate with a device range. Live requests instead seek by
// (release_id, device_profile). Keep the joins ordered so older SQLite
// planners cannot repeat the device range for every public release.
const fromEligible = (scope: "slate" | "live") => `
  FROM play_profile_checks d ${scope === "slate" ? "INDEXED BY play_profile_candidates" : ""}
  CROSS JOIN play_profiles f USING(release_id,artifact_digest)
  CROSS JOIN play_public_builds v USING(release_id,artifact_digest)
  CROSS JOIN releases r ON r.release_id=f.release_id
  LEFT JOIN projects p ON p.author_id=r.author_id AND p.project_key=r.project_key
  CROSS JOIN studio_builds b ON b.build_id=v.build_id
  LEFT JOIN studio_checks c ON c.check_id=d.check_id AND c.artifact_digest=d.artifact_digest AND c.build_id=v.build_id
    AND d.eligibility IN ('eligible','featured')
    AND c.authority='trusted_checker' AND c.result='passed' AND c.device_profile=d.device_profile
    AND c.purpose=CASE WHEN d.eligibility='featured' THEN 'featured' ELSE 'play' END
    AND c.policy_version=v.policy_version AND c.checker_id=v.checker_id
    AND c.policy_version=?3 AND c.checker_id=?4 AND (d.trust_digest=?5 OR d.trust_digest IS NULL)
    AND julianday(c.checked_at)<=julianday(?1) AND julianday(c.expires_at)>julianday(?1)
    AND NOT EXISTS (SELECT 1 FROM studio_checks x WHERE x.build_id=v.build_id AND x.device_profile=d.device_profile
      AND x.purpose IN ('play','featured') AND x.result='failed' AND julianday(x.checked_at)>=julianday(c.checked_at))
    AND NOT EXISTS (SELECT 1 FROM official_certifications_v2 x WHERE x.release_id=d.release_id
      AND x.device_profile=d.device_profile AND x.verdict='failed' AND julianday(x.checked_at)>=julianday(c.checked_at))
  LEFT JOIN official_certifications_v2 o ON o.rowid=(
    SELECT x.rowid FROM official_certifications_v2 x WHERE x.release_id=d.release_id
      AND x.device_profile=d.device_profile ORDER BY julianday(x.checked_at) DESC,x.rowid DESC LIMIT 1)
    AND o.verdict='passed' AND o.project_id=p.project_id AND o.build_id=b.build_id
    AND o.artifact_digest=f.artifact_digest AND o.manifest_digest=f.manifest_digest AND o.policy_version=?3
    AND julianday(o.checked_at)<=julianday(?1) AND julianday(o.expires_at)>julianday(?1)
    AND NOT EXISTS (SELECT 1 FROM studio_checks x WHERE x.build_id=v.build_id AND x.device_profile=d.device_profile
      AND x.purpose IN ('play','featured') AND x.result='failed' AND julianday(x.checked_at)>=julianday(o.checked_at))
    AND NOT EXISTS (SELECT 1 FROM official_certifications_v2 x WHERE x.release_id=d.release_id
      AND x.device_profile=d.device_profile AND x.verdict='failed' AND julianday(x.checked_at)>=julianday(o.checked_at))
  LEFT JOIN official_distribution_permits_v2 grant2 ON grant2.rowid=(
    SELECT g.rowid FROM official_distribution_permits_v2 g WHERE g.certification_id=o.certification_id
      AND julianday(g.issued_at)<=julianday(?1) AND julianday(g.expires_at)>julianday(?1)
      ORDER BY julianday(g.issued_at) DESC,g.rowid DESC LIMIT 1)
  WHERE d.device_profile=?2 AND d.eligibility NOT IN ('rejected','revoked')
    AND f.eligibility NOT IN ('rejected','revoked')
    AND (c.check_id IS NOT NULL OR grant2.permit_id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM official_revocations_v2 WHERE scope='release' AND target=d.release_id)
    AND NOT EXISTS (SELECT 1 FROM official_blocked_v2 x WHERE x.release_id=d.release_id AND x.device_profile=d.device_profile)`;

type Catalog = FeatureServices & { trust: CheckerTrust };
async function bindings(ctx: Catalog, profile: Device) {
  const trust = ctx.trust;
  return [ctx.now().toISOString(), profile, trust.STUDIO_POLICY_VERSION ?? "", trust.STUDIO_CHECKER_ID ?? "",
    await trustDigest(trust)];
}

const snapshotKey = (profile: Device, id: string) => PREFIX + profile + "/" + id + ".json";

async function buildSlate(ctx: Catalog, profile: Device, current: number): Promise<Slate> {
  const now = ctx.now();
  const rows = await ctx.repository.prepare(`
    SELECT f.release_id ${fromEligible("slate")}
    ORDER BY (d.eligibility='featured') DESC, d.sort_key DESC, r.published_at DESC, f.release_id DESC
    LIMIT ${MAX_CANDIDATES}`).bind(...await bindings(ctx, profile)).all<{ release_id: string }>();
  const slate: Slate = {
    batchId: generateOpaqueId("slate"), profile, revision: current,
    expires: now.getTime() + SLATE_MS, ids: rows.results.map(row => row.release_id),
  };
  const value = JSON.stringify(slate);
  const stored = await ctx.objects.put(snapshotKey(profile, slate.batchId), value, {
    onlyIf: new Headers({ "if-none-match": "*" }),
  });
  if (!stored) throw new Error("Could not persist play slate");
  await ctx.objects.put(snapshotKey(profile, "latest"), value);
  return slate;
}

export async function loadSlate(ctx: Catalog, profile: Device, current: number, batchId?: string) {
  const object = await ctx.objects.get(snapshotKey(profile, batchId ?? "latest"));
  if (object) {
    const slate = await object.json<Slate>().catch(() => null);
    if (slate && slate.profile === profile && slate.expires > ctx.now().getTime()
      && /^slate_[\w-]{16}$/.test(slate.batchId)
      && Array.isArray(slate.ids) && slate.ids.length <= MAX_CANDIDATES && slate.ids.every(id => isValidReleaseId(id))
      && (batchId ? slate.batchId === batchId : slate.revision === current)) return slate;
  }
  return batchId ? null : buildSlate(ctx, profile, current);
}

export async function refreshPlayCatalog(ctx: Catalog): Promise<void> {
  const current = await revision(ctx);
  for (const profile of ["touch_portrait", "touch_landscape", "desktop_pointer"] as const) {
    await buildSlate(ctx, profile, current);
  }
  const now = ctx.now();
  await ctx.repository.prepare("DELETE FROM play_sessions WHERE expires_at<=?").bind(now.toISOString()).run();
  const objects = await ctx.objects.list({ prefix: PREFIX, limit: 1000 });
  const expired = objects.objects.filter(o =>
    /\/slate_[\w-]{16}\.json$/.test(o.key) && o.uploaded.getTime() + SLATE_MS < now.getTime());
  if (expired.length) await ctx.objects.delete(expired.map(o => o.key));
}

interface Row {
  author_id: string;
  trust_digest: string | null;
  release_id: string;
  title: string;
  artifact_digest: string;
  manifest_digest: string;
  project_id: string | null;
  declarations_json: string;
  viewport_mode: string;
  input_capabilities_json: string;
  graphics_json: string;
  device_profile: Device;
  transfer_tier: string;
  eligibility: string;
  sort_key: number;
  entry: string;
  engine_id: string;
  runtime_version: string;
  cover_extension: string;
  cover_bytes: number;
  allow_remix: number;
  editable: number;
  receipt: string;
  proof: string;
  proof_signature: string;
  grant_claims: string | null;
  grant_signature: string;
  last_seq?: number | null;
}

export interface Candidate {
  authorId: string;
  manifest: PlayManifest;
  profile: PlayProfile;
  title: string;
  projectIdentity: string;
  coverBytes: number;
  lastSeq: number;
}

// declarations_json holds the complete detached public PlayManifest. Hash
// the original UTF-8 serialization before parsing or projecting live rights.
async function candidate(ctx: Catalog, row: Row): Promise<Candidate | null> {
  if (await sha256Hex(row.declarations_json) !== row.manifest_digest) return null;
  const raw = JSON.parse(row.declarations_json) as PlayManifest;
  const parsed = PlayManifestSchema.safeParse(raw);
  const receipt = StudioCheckSchema.safeParse(JSON.parse(row.receipt));
  if (!parsed.success) return null;
  const cert = row.grant_claims && await verifyOfficial(ctx.config.official,
    {claims: row.proof, signature: row.proof_signature},
    {claims: row.grant_claims, signature: row.grant_signature}, +ctx.now());
  let checkId: string;
  let eligibility = row.eligibility;
  if (cert && cert.title === row.title && cert.releaseId === row.release_id &&
      cert.deviceProfile === row.device_profile && cert.manifestDigest === row.manifest_digest &&
      cert.artifactDigest === row.artifact_digest && cert.projectId === row.project_id) {
    checkId = cert.certificationId;
    eligibility = "eligible";
  } else if (!receipt.success) return null;
  else if (row.trust_digest) checkId = receipt.data.checkId;
  else {
    const check = receipt.data;
    checkId = check.checkId;
    const signed = await latestReceipt({...ctx, ownerId: row.author_id}, ctx.trust, check, check.purpose,
      check.checkId, row.device_profile).catch(() => null);
    if (!signed || signed.receiptDigest !== check.receiptDigest) return null;
  }
  const { schemaVersion, projectId, entry, engine, runtimeVersion, splash, files, sharedRuntime, ...declarations } = parsed.data;
  if (scanTextForSecrets(row.title).length || scanTextForSecrets(row.declarations_json).length) return null;
  if (projectId !== row.project_id || entry !== row.entry || engine !== row.engine_id ||
    runtimeVersion !== row.runtime_version || splash.poster.extension !== row.cover_extension ||
    raw.releaseId !== row.release_id || raw.artifactDigest !== row.artifact_digest ||
    raw.viewportMode !== row.viewport_mode || !row.title.trim() || row.title.length > CLOUD_LIMITS.maxTitleLength ||
    JSON.stringify(raw.inputCapabilities) !== JSON.stringify(JSON.parse(row.input_capabilities_json)) ||
    JSON.stringify(raw.graphics) !== JSON.stringify(JSON.parse(row.graphics_json))) return null;
  const allowed = !!row.allow_remix && raw.remix.allowed;
  const editableSnapshot = allowed && !!row.editable && raw.remix.editableSnapshot;
  let manifest = raw;
  let manifestDigest = row.manifest_digest;
  if (allowed !== raw.remix.allowed || editableSnapshot !== raw.remix.editableSnapshot) {
    manifest = { ...raw, remix: { ...raw.remix, allowed, editableSnapshot } };
    manifestDigest = await sha256Hex(JSON.stringify(manifest));
  }
  const profile = PlayProfileSchema.safeParse({
    ...declarations, remix: manifest.remix, manifestDigest, checkId,
    deviceProfile: row.device_profile, eligibility, sortKey: row.sort_key, transferTier: row.transfer_tier,
  });
  if (!profile.success) return null;
  if (row.device_profile === "desktop_pointer" && !raw.inputCapabilities.some(group =>
    group.devices.every(device => ["keyboard", "pointer", "relative_pointer"].includes(device)))) return null;
  return { authorId: row.author_id, manifest, profile: profile.data, title: row.title, projectIdentity: projectId ?? raw.releaseId,
    coverBytes: row.cover_bytes, lastSeq: typeof row.last_seq === "number" && row.last_seq > 0 ? row.last_seq : 0 };
}

export const FILE_GRAPH = `r.file_count=json_array_length(f.declarations_json,'$.files')
      AND r.file_count=(SELECT COUNT(*) FROM release_files WHERE release_id=r.release_id)
      AND r.total_bytes=(SELECT SUM(bytes) FROM release_files WHERE release_id=r.release_id)
      AND NOT EXISTS (
        SELECT 1 FROM json_each(f.declarations_json,'$.files') j
        LEFT JOIN release_files a ON a.release_id=f.release_id
          AND a.rel_path=CASE WHEN j.type='object' THEN json_extract(j.value,'$.path') END
        WHERE a.rel_path IS NULL OR a.bytes IS NOT json_extract(j.value,'$.bytes')
          OR a.sha256_hex IS NOT json_extract(j.value,'$.digest') OR a.content_type IS NOT json_extract(j.value,'$.mime')
      )`;

export const candidateKey = (releaseId: string, device: Device) => device + ":" + releaseId;

// Recycled pagination keeps the immutable slate order fixed across cursor pages,
// only rotating an explicit afterProject stably to the tail so mid-pass observations
// can never shift indices, duplicate cards, or drop entries between pages.
export async function orderSlateForRecycle(
  ctx: Catalog,
  ids: string[],
  afterProject: string | null = null,
): Promise<string[]> {
  if (!afterProject || ids.length <= 1) return ids;
  const rows = await ctx.repository.prepare(`
    SELECT f.release_id, COALESCE(p.project_id, r.release_id) AS project_identity
    FROM play_profiles f
    JOIN releases r ON r.release_id=f.release_id
    LEFT JOIN projects p ON p.author_id=r.author_id AND p.project_key=r.project_key
    WHERE f.release_id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(ids))
    .all<{ release_id: string; project_identity: string }>();
  const projectByRelease = new Map(rows.results.map(row => [row.release_id, row.project_identity]));
  const head: string[] = [];
  const tail: string[] = [];
  for (const id of ids) {
    if (projectByRelease.get(id) === afterProject) tail.push(id);
    else head.push(id);
  }
  return tail.length ? [...head, ...tail] : ids;
}

export async function eligible(
  ctx: Catalog,
  device: Device,
  ids: string[],
  sessionHash: string | null = null,
  includeSeen = false,
) {
  const rows = await ctx.repository.prepare(`
    SELECT r.author_id,d.trust_digest,f.release_id, f.artifact_digest, f.manifest_digest, f.declarations_json, f.viewport_mode,
      f.input_capabilities_json, f.graphics_json, d.device_profile, f.transfer_tier, d.eligibility, d.sort_key,
      o.claims AS proof,o.signature AS proof_signature,grant2.claims AS grant_claims,grant2.signature AS grant_signature,
      r.title, r.entry, r.engine_id, r.cover_extension, r.cover_bytes, r.allow_remix,
      b.runtime_version, p.project_id,
      (length(r.remix_license_version)>0 AND length(r.remix_source_digest)=64
        AND r.remix_source_digest=f.remix_source_digest) AS editable,
      json_object('checkId',c.check_id,'buildId',c.build_id,'artifactDigest',c.artifact_digest,
        'purpose',c.purpose,'deviceProfile',c.device_profile,'policyVersion',c.policy_version,
        'checkerId',c.checker_id,'authority',c.authority,'challengeDigest',c.challenge_digest,
        'receiptDigest',c.receipt_digest,'checkedAt',c.checked_at,'expiresAt',c.expires_at,'result',c.result) AS receipt,
      CASE WHEN ?8=1 AND ?7 IS NOT NULL THEN (
        SELECT v.last_seq FROM play_sessions v WHERE v.session_hash=?7
          AND v.project_identity=COALESCE(p.project_id,r.release_id) AND v.expires_at>?1
      ) END AS last_seq
    ${fromEligible("live")}
      AND f.release_id IN (SELECT value FROM json_each(?6))
      AND (?8=1 OR NOT EXISTS (SELECT 1 FROM play_sessions v WHERE v.session_hash=?7
        AND v.project_identity=COALESCE(p.project_id,r.release_id) AND v.expires_at>?1))
      AND ${FILE_GRAPH}`).bind(...await bindings(ctx, device), JSON.stringify(ids), sessionHash, includeSeen ? 1 : 0).all<Row>();
  const result = new Map<string, Candidate>();
  for (const row of rows.results) {
    const item = await candidate(ctx, row);
    if (item) result.set(candidateKey(row.release_id, row.device_profile), item);
  }
  return result;
}

// Metadata can truncate well below R2's key limit. Reject missing or looping cursors.
export async function intact(ctx: Pick<FeatureServices, "objects">, { manifest, coverBytes }: Pick<Candidate, "manifest" | "coverBytes">, onMismatch?: () => Promise<void>) {
  const id = manifest.releaseId;
  const entries = new Map<string, import("../cf-types.js").R2Object>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await ctx.objects.list({ prefix: releasePrefix(id), include: ["customMetadata"], limit: 1000,
      ...(cursor ? {cursor} : {}) });
    for (const o of page.objects) entries.set(o.key, o);
    if (!page.truncated) break;
    if (!page.cursor || cursors.has(page.cursor) || cursors.size >= manifest.files.length + 2) return false;
    cursor = page.cursor;
    cursors.add(cursor);
  }
  const poster = manifest.splash.poster;
  let mismatch = false;
  function matches(key: string, bytes: number, digest: string) {
    const entry = entries.get(key);
    if (!entry) return false;
    mismatch ||= entry.size !== bytes || (!!entry.checksums?.sha256 &&
      bytesToHex(new Uint8Array(entry.checksums.sha256)) !== digest) ||
      (!!entry.customMetadata?.sha256Hex && entry.customMetadata.sha256Hex !== digest);
    return !mismatch && entry.customMetadata?.sha256Hex === digest;
  }
  const ok = coverBytes > 0 && matches(releaseCoverKey(id, poster.extension), coverBytes, poster.digest) &&
    manifest.files.every(file => matches(releaseFileKey(id, file.path), file.bytes, file.digest));
  if (mismatch) await onMismatch?.();
  return ok;
}
