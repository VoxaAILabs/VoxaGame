import {
  CLOUD_LIMITS, SourceManifestSchema, isScannableTextPath, isValidSha256Hex, scanTextForSecrets,
  type SourceManifest, type StudioProject, type StudioRevision,
} from "@pressmake/cloud-contract";
import { sha256Hex } from "../auth/pkce.js";
import { digest, encode, id, parse, requireStudio, sql, StudioError, type StudioContext } from "./core.js";
import { PlayReleaseIdSchema, type StudioStart } from "./wire.js";

export interface StudioSource {
  manifest: SourceManifest;
  // An authenticated supervisor can stream one staged file at a time.
  read(path: string): Promise<Uint8Array>;
}
type File = SourceManifest["files"][number];
type Origin = NonNullable<StudioProject["source"]>;
type Catalog = {templateId: string; templateVersion: string} | {releaseId: string};

type SourceReader = StudioContext | {objects: Pick<StudioContext["objects"], "get">};
export const tenant = (ctx: Pick<StudioContext, "ownerId">) => "tenant/" + id(ctx.ownerId);

export async function store(ctx: StudioContext, key: string, bytes: string | Uint8Array, hash: string) {
  const result = await ctx.objects.put(key, bytes, {
    onlyIf: {etagDoesNotMatch: "*"}, sha256: hash, customMetadata: {sha256Hex: hash},
  });
  if (!result) await readVerified(ctx, key, hash);
}

export async function storeJson(ctx: StudioContext, value: unknown) {
  const data = encode(value);
  const hash = await sha256Hex(data);
  await store(ctx, tenant(ctx) + "/cas/" + hash, data, hash);
  return hash;
}

export async function readVerified(ctx: SourceReader, key: string, hash: string, size?: number) {
  const object = await ctx.objects.get(key);
  requireStudio(object && object.size <= CLOUD_LIMITS.maxSingleFileBytes &&
    (size === undefined || object.size === size), "INVALID_SOURCE", 410);
  const bytes = new Uint8Array(await object.arrayBuffer());
  requireStudio(await sha256Hex(bytes) === hash, "INVALID_SOURCE", 410);
  return bytes;
}

export async function readJson(ctx: SourceReader, key: string, hash: string) {
  return JSON.parse(new TextDecoder().decode(await readVerified(ctx, key, hash))) as unknown;
}

// A missing optional observation cannot authorize a repair or block a new
// edit. Keep storage outages and errors reading required inputs visible.
export async function readObservation(ctx: StudioContext, hash: string) {
  try {
    return await readJson(ctx, tenant(ctx) + "/cas/" + hash, hash);
  } catch (error) {
    if (error instanceof SyntaxError ||
        (error instanceof StudioError && error.code === "INVALID_SOURCE" && error.status === 410)) return;
    throw error;
  }
}

function validateManifest(value: unknown) {
  const manifest = parse(SourceManifestSchema, value);
  requireStudio(manifest.files.every(f => f.bytes <= CLOUD_LIMITS.maxSingleFileBytes) &&
    manifest.files.reduce((sum, f) => sum + f.bytes, 0) <= CLOUD_LIMITS.maxTotalBytes);
  requireStudio(manifest.files.some(f => f.usage === "code") &&
    manifest.files.some(f => f.usage === "lock" && f.digest === manifest.dependencyLock), "LOCK_MISMATCH");
  return manifest;
}

export async function validateFile(file: Pick<File, "path" | "digest" | "bytes" | "chunks">
  & Partial<Pick<File, "usage">>, bytes: Uint8Array) {
  requireStudio(bytes.byteLength === file.bytes && await sha256Hex(bytes) === file.digest);
  let offset = 0;
  for (const chunk of file.chunks ?? []) {
    requireStudio(await sha256Hex(bytes.subarray(offset, offset + chunk.bytes)) === chunk.digest);
    offset += chunk.bytes;
  }
  if (["code", "lock", "config"].includes(file.usage ?? "") || isScannableTextPath(file.path)
    || /\.(?:tsx?|jsx|ya?ml|lock)$/i.test(file.path)) {
    try {
      requireStudio(!scanTextForSecrets(new TextDecoder("utf-8", {fatal: true}).decode(bytes), file.path).length);
    } catch { throw new StudioError("INVALID_SOURCE", 400); }
  }
}

function catalogRoot(origin: Catalog) {
  if ("releaseId" in origin) return "studio/remix/" + parse(PlayReleaseIdSchema, origin.releaseId);
  requireStudio(/^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,159}$/.test(origin.templateVersion));
  return "studio/templates/" + id(origin.templateId) + "/" + origin.templateVersion;
}

async function saveSource(ctx: StudioContext, root: string, source: StudioSource) {
  const manifest = validateManifest(source.manifest);
  for (const file of manifest.files) {
    const bytes = await source.read(file.path);
    await validateFile(file, bytes);
    await store(ctx, root + "/cas/" + file.digest, bytes, file.digest);
  }
  const hash = await digest(manifest);
  await store(ctx, root + "/manifest/" + hash, encode(manifest), hash);
  return hash;
}

// Server-only ingestion for approved templates and separately reviewed,
// license-cleared editable snapshots. The caller supplies only approved bytes.
// No lookup in the original author's CAS is possible when consuming a snapshot.
export async function sealCatalogSource(ctx: StudioContext, origin: Catalog, source: StudioSource) {
  const root = catalogRoot(origin);
  const hash = await saveSource(ctx, root, source);
  if ("templateId" in origin) await store(ctx, root + "/root", hash, await sha256Hex(hash));
  return hash;
}

export async function loadSource(ctx: SourceReader, root: string, hash: string): Promise<StudioSource> {
  requireStudio(isValidSha256Hex(hash));
  const manifest = validateManifest(await readJson(ctx, root + "/manifest/" + hash, hash));
  const files = new Map(manifest.files.map(f => [f.path, f]));
  return {manifest, async read(path) {
    const file = files.get(path);
    requireStudio(file, "PROJECT_FORBIDDEN", 404);
    return readVerified(ctx, root + "/cas/" + file.digest, file.digest, file.bytes);
  }};
}

export async function sealRevision(ctx: StudioContext, source: StudioSource) {
  const sourceManifestDigest = await saveSource(ctx, tenant(ctx), source);
  const files = source.manifest.files;
  return {
    sourceManifestDigest,
    assetManifestDigest: await storeJson(ctx, files.filter(f => !["code", "lock", "config"].includes(f.usage))),
    configDigest: await storeJson(ctx, files.filter(f => f.usage === "config" || f.usage === "lock")),
  };
}

export function insertRevision(ctx: StudioContext, r: StudioRevision) {
  return sql(ctx, `INSERT INTO studio_revisions(project_id,revision,parent_revision,job_id,brief_digest,
    constraints_digest,source_manifest_digest,asset_manifest_digest,config_digest,created_at)
    SELECT project_id,?,?,?,?,?,?,?,?,? FROM studio_projects WHERE archived_at IS NULL AND project_id=? AND owner_id=?`,
    r.revision, r.parentRevision, r.jobId, r.briefDigest, r.constraintsDigest, r.sourceManifestDigest,
    r.assetManifestDigest, r.configDigest, r.createdAt, r.projectId, ctx.ownerId);
}

// expectedManifestDigest is public (the observed Play card). The private
// editable source digest is available only through the current release binding.
export const remixQuery = `SELECT r.remix_source_digest AS manifestDigest,
    r.remix_license_version AS licenseVersion, r.release_id AS releaseId, r.engine_id AS engine
  FROM releases r
  JOIN users u ON u.id=r.author_id AND u.suspended_at IS NULL
  LEFT JOIN projects p ON p.author_id=r.author_id AND p.project_key=r.project_key
  JOIN play_profiles f ON f.release_id=r.release_id AND f.artifact_digest=r.artifact_digest_hex
    AND f.remix_source_digest=r.remix_source_digest AND f.eligibility NOT IN ('rejected','revoked')
  JOIN studio_builds b ON b.build_id=r.studio_build_id AND b.artifact_digest=r.artifact_digest_hex
    AND b.kind='formal' AND b.status='verified'
  JOIN studio_projects s ON s.project_id=b.project_id AND s.owner_id=r.author_id AND s.engine=r.engine_id
  JOIN studio_checks c ON c.check_id=r.studio_check_id AND c.build_id=b.build_id
    AND c.result='passed' AND c.purpose='boot' AND c.authority='trusted_checker'
  WHERE r.status='active' AND r.visibility='public' AND r.allow_remix=1 AND r.assets_purged=0
    AND (p.project_id IS NULL OR (p.status='active' AND p.visibility='public'))
    AND r.remix_license_version IS NOT NULL AND r.release_id=?`;

export async function validateOrigin(ctx: StudioContext, origin: Origin) {
  const current = await sql(ctx, remixQuery + " AND r.remix_source_digest=? AND r.remix_license_version=?",
    origin.releaseId, origin.manifestDigest, origin.licenseVersion).first();
  requireStudio(current, "REMIX_REVOKED", 410);
}

async function blank(engine: SourceManifest["engine"]): Promise<StudioSource> {
  const encoder = new TextEncoder();
  const lock = encoder.encode(encode({engine, dependencies: {}}));
  const code = encoder.encode("export function createGame() {\n}\n");
  const dependencyLock = await sha256Hex(lock);
  return {
    manifest: {schemaVersion: 1, engine, engineVersion: "1", runtimeVersion: "1", dependencyLock,
      files: [
        {path: "dependencies.lock", usage: "lock", bytes: lock.length, digest: dependencyLock},
        {path: "src/main.ts", usage: "code", bytes: code.length, digest: await sha256Hex(code)},
      ]},
    async read(path) { return path === "dependencies.lock" ? lock : code; },
  };
}

export async function rootSource(ctx: StudioContext, start: StudioStart): Promise<{
  source: StudioSource; origin: Origin | null;
}> {
  if (start.kind === "blank") {
    // During rollout only a missing pointer can fall back to the previous immutable root.
    const versions = start.engine === "phaser-2d" ? ["round-input-v1", "7a2fc94a"] : ["7a2fc94a"];
    for (const templateVersion of versions) {
      const root = catalogRoot({templateId: "blank-" + start.engine, templateVersion});
      const pointer = await ctx.objects.get(root + "/root");
      if (!pointer) continue;
      const source = await loadSource(ctx, root, await pointer.text());
      requireStudio(source.manifest.engine === start.engine);
      return {source, origin: null};
    }
    return {source: await blank(start.engine), origin: null};
  }
  const root = catalogRoot(start);
  if (start.kind === "template") {
    const pointer = await ctx.objects.get(root + "/root");
    requireStudio(pointer && pointer.size === 64, "INVALID_SOURCE", 404);
    return {source: await loadSource(ctx, root, await pointer.text()), origin: null};
  }
  const row = await sql(ctx, remixQuery + " AND f.manifest_digest=?", start.releaseId,
    start.expectedManifestDigest).first<Origin & {engine: string}>();
  requireStudio(row, "REMIX_REVOKED", 410);
  const {engine, ...origin} = row;
  const source = await loadSource(ctx, root, origin.manifestDigest);
  requireStudio(source.manifest.engine === engine, "INVALID_SOURCE", 410);
  return {source, origin};
}
