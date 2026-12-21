import {
  CLOUD_LIMITS, scanTextForSecrets, PlayManifestSchema, PlayProfileSchema, StudioCheckSchema, isValidReleaseId,
  type PlayManifest, type PlayProfile,
} from "@pressmake/cloud-contract";
import { bytesToHex, generateOpaqueId, sha256Hex } from "../auth/pkce.js";
import type { FeatureServices } from "../feature-routes.js";
import { releaseCoverKey, releaseFileKey, releasePrefix } from "../storage/r2-store.js";
import { latestReceipt, trustDigest, type CheckerTrust } from "../studio/receipts.js";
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
const FROM_ELIGIBLE = `
  FROM play_profile_checks d
  JOIN play_profiles f USING(release_id,artifact_digest)
  JOIN play_public_builds v USING(release_id,artifact_digest)
  JOIN releases r ON r.release_id=f.release_id
  LEFT JOIN projects p ON p.author_id=r.author_id AND p.project_key=r.project_key
  JOIN studio_checks c ON c.check_id=d.check_id AND c.artifact_digest=d.artifact_digest AND c.build_id=v.build_id
  JOIN studio_builds b ON b.build_id=v.build_id
  WHERE d.eligibility IN ('eligible','featured') AND d.device_profile=?2
    AND c.authority='trusted_checker' AND c.result='passed' AND c.device_profile=d.device_profile
    AND c.purpose=CASE WHEN d.eligibility='featured' THEN 'featured' ELSE 'play' END
    AND c.policy_version=v.policy_version AND c.checker_id=v.checker_id
    AND c.policy_version=?3 AND c.checker_id=?4 AND (d.trust_digest=?5 OR d.trust_digest IS NULL)
    AND julianday(c.checked_at)<=julianday(?1) AND julianday(c.expires_at)>julianday(?1)`;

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
    SELECT f.release_id ${FROM_ELIGIBLE}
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
}

export interface Candidate {
  manifest: PlayManifest;
  profile: PlayProfile;
  title: string;
  projectIdentity: string;
  coverBytes: number;
}

// declarations_json holds the complete detached public PlayManifest. Hash
// the original UTF-8 serialization before parsing or projecting live rights.
async function candidate(ctx: Catalog, row: Row): Promise<Candidate | null> {
  if (await sha256Hex(row.declarations_json) !== row.manifest_digest) return null;
  const raw = JSON.parse(row.declarations_json) as PlayManifest;
  const parsed = PlayManifestSchema.safeParse(raw);
  const receipt = StudioCheckSchema.safeParse(JSON.parse(row.receipt));
  if (!parsed.success || !receipt.success) return null;
  // Migrated 0008 receipts have no recorded key fingerprint. Revalidate
  // their retained envelope under today's trust root before serving.
  if (!row.trust_digest) {
    const check = receipt.data;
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
    ...declarations, remix: manifest.remix, manifestDigest, checkId: receipt.data.checkId,
    deviceProfile: row.device_profile, eligibility: row.eligibility, sortKey: row.sort_key, transferTier: row.transfer_tier,
  });
  if (!profile.success) return null;
  if (row.device_profile === "desktop_pointer" && !raw.inputCapabilities.some(group =>
    group.devices.every(device => ["keyboard", "pointer", "relative_pointer"].includes(device)))) return null;
  return { manifest, profile: profile.data, title: row.title, projectIdentity: projectId ?? raw.releaseId,
    coverBytes: row.cover_bytes };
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

export async function eligible(ctx: Catalog, device: Device, ids: string[], sessionHash: string | null = null) {
  const rows = await ctx.repository.prepare(`
    SELECT r.author_id,d.trust_digest,f.release_id, f.artifact_digest, f.manifest_digest, f.declarations_json, f.viewport_mode,
      f.input_capabilities_json, f.graphics_json, d.device_profile, f.transfer_tier, d.eligibility, d.sort_key,
      r.title, r.entry, r.engine_id, r.cover_extension, r.cover_bytes, r.allow_remix,
      b.runtime_version, p.project_id,
      (length(r.remix_license_version)>0 AND length(r.remix_source_digest)=64
        AND r.remix_source_digest=f.remix_source_digest) AS editable,
      json_object('checkId',c.check_id,'buildId',c.build_id,'artifactDigest',c.artifact_digest,
        'purpose',c.purpose,'deviceProfile',c.device_profile,'policyVersion',c.policy_version,
        'checkerId',c.checker_id,'authority',c.authority,'challengeDigest',c.challenge_digest,
        'receiptDigest',c.receipt_digest,'checkedAt',c.checked_at,'expiresAt',c.expires_at,'result',c.result) AS receipt
    ${FROM_ELIGIBLE}
      AND f.release_id IN (SELECT value FROM json_each(?6))
      AND NOT EXISTS (SELECT 1 FROM play_sessions v WHERE v.session_hash=?7
        AND v.project_identity=COALESCE(p.project_id,r.release_id) AND v.expires_at>?1)
      AND ${FILE_GRAPH}`).bind(...await bindings(ctx, device), JSON.stringify(ids), sessionHash).all<Row>();
  const result = new Map<string, Candidate>();
  for (const row of rows.results) {
    const item = await candidate(ctx, row);
    if (item) result.set(candidateKey(row.release_id, row.device_profile), item);
  }
  return result;
}

// A single bounded listing covers the entire sealed graph and poster without
// opening any game body or doing one R2 request per file.
export async function intact(ctx: Pick<FeatureServices, "objects">, { manifest, coverBytes }: Pick<Candidate, "manifest" | "coverBytes">) {
  const id = manifest.releaseId;
  const list = await ctx.objects.list({ prefix: releasePrefix(id), include: ["customMetadata"], limit: 1000 });
  if (list.truncated) return false;
  const entries = new Map(list.objects.map(o => [o.key, o]));
  const poster = manifest.splash.poster;
  function matches(key: string, bytes: number, digest: string) {
    const entry = entries.get(key);
    return entry?.size === bytes && entry.customMetadata?.sha256Hex === digest &&
      (!entry.checksums?.sha256 || bytesToHex(new Uint8Array(entry.checksums.sha256)) === digest);
  }
  return coverBytes > 0 && matches(releaseCoverKey(id, poster.extension), coverBytes, poster.digest) &&
    manifest.files.every(file => matches(releaseFileKey(id, file.path), file.bytes, file.digest));
}
