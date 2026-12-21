import { type PlayManifest, type PlayProfile } from "@pressmake/cloud-contract";
import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { trustDigest } from "../../src/studio/receipts.js";
import { sha256Hex } from "../../src/auth/pkce.js";
import { releaseCoverKey, releaseFileKey } from "../../src/storage/r2-store.js";
import { createTestCloudHarness, type TestCloudHarness } from "../../src/test-harness/in-memory-bindings.js";

export const portal = "https://play.bigsmart.cc";
export const api = portal + "/api/v1/play";
export const createHarness = (throughMigration?: string) => createTestCloudHarness({
  ...(throughMigration ? {throughMigration} : {}),
  envOverrides: { PLAY_FEED_ENABLED: "1", RUNTIME_DOMAIN: "play.bigsmart.cc",
    STUDIO_CHECKER_ID: "checker", STUDIO_POLICY_VERSION: "policy",
    STUDIO_CHECK_TOOLCHAIN: "a".repeat(64), STUDIO_CHECK_PUBLIC_KEY: "A".repeat(43) },
});

export async function seed(h: TestCloudHarness, n: number, options: {
  project?: string | null;
  device?: PlayProfile["deviceProfile"];
  eligibility?: PlayProfile["eligibility"];
  title?: string;
  manifest?: Partial<PlayManifest>;
  bytes?: number;
  expires?: string;
} = {}) {
  const db = h.db.sqlite;
  const id = "game" + String(n).padStart(8, "0");
  const project = options.project === undefined ? "project" + n : options.project;
  const device = options.device ?? "touch_portrait";
  const eligibility = options.eligibility ?? "eligible";
  const html = "<!DOCTYPE html><title>Play</title>";
  const bytes = Uint8Array.from({ length: options.bytes ?? 256 }, (_, i) => i % 256);
  const poster = await sha256Hex("poster");
  const index = await sha256Hex(html);
  const asset = await sha256Hex(bytes);
  const manifest: PlayManifest = {
    ...starterManifests[0], releaseId: id, projectId: project, artifactDigest: await sha256Hex(id + index + asset),
    splash: { ...starterManifests[0].splash, poster: { extension: "webp", digest: poster } },
    remix: { allowed: false, editableSnapshot: false },
    files: [
      { path: "index.html", digest: index, bytes: html.length, mime: "text/html; charset=utf-8",
        stage: "first_paint", estimatedTransferBytes: html.length },
      { path: "assets/mesh.glb", digest: asset, bytes: bytes.length, mime: "model/gltf-binary",
        stage: "high_detail", estimatedTransferBytes: bytes.length },
    ],
    ...options.manifest,
  };
  const serialized = JSON.stringify(manifest);
  const digest = await sha256Hex(serialized);
  db.exec(`
    INSERT OR IGNORE INTO users (id,handle,display_name,created_at,updated_at)
      VALUES ('alice','alice','Alice','now','now');
    INSERT INTO studio_projects (project_id,owner_id,engine,created_at,updated_at)
      VALUES ('draft${n}','alice','phaser-2d','now','now');
    INSERT INTO studio_jobs (job_id,project_id,user_id,command_id,payload_digest,base_revision,
      kind,stage,status,claimable_at) VALUES ('job${n}','draft${n}','alice','cmd${n}','hash',0,
      'build','built','succeeded','now');
    INSERT INTO studio_revisions VALUES ('draft${n}',1,NULL,'job${n}','b','c','src','a','f','now');
  `);
  db.prepare(`INSERT INTO studio_builds VALUES (? ,?,1,'src','compiler','lock',?,'overlay',
    'config','policy',?,'formal','verified')`).run("build" + n, "draft" + n, manifest.runtimeVersion, manifest.artifactDigest);
  db.prepare(`INSERT INTO studio_checks VALUES (?,?,?,?,?,'policy','checker','trusted_checker',?,?,
    '2026-01-01T00:00:00Z',?,'passed')`).run("check" + n, "build" + n, manifest.artifactDigest,
    eligibility === "featured" ? "featured" : "play", device, await sha256Hex("challenge" + n),
    await sha256Hex("receipt" + n), options.expires ?? "2099-01-01T00:00:00Z");
  db.prepare(`INSERT INTO studio_checks VALUES (?,?,?,'boot','desktop_pointer','policy','checker',
    'trusted_checker',?,?,'2026-01-01T00:00:00Z','2099-01-01T00:00:00Z','passed')`)
    .run("boot" + n, "build" + n, manifest.artifactDigest, await sha256Hex("boot-challenge" + n), await sha256Hex("boot-receipt" + n));
  db.prepare("UPDATE releases SET is_project_latest=0 WHERE project_key=?").run(project);
  db.prepare(`INSERT INTO releases (release_id,author_id,title,title_lower,description,description_lower,tags_json,
    engine_id,serving_profile,visibility,status,entry,total_bytes,file_count,artifact_digest_hex,cover_extension,
    cover_bytes,published_at,updated_at,project_key,studio_build_id,studio_check_id)
    VALUES (?,'alice',?,'play','','','[]','phaser-2d','standard-static','public','active',
      'index.html',?,2,?,'webp',6,'2026-02-02','now',?,?,?)`)
    .run(id, options.title ?? "Game " + n, html.length + bytes.length, manifest.artifactDigest, project, "build" + n, "boot" + n);
  if (project) {
    db.prepare(`INSERT INTO projects(project_id,author_id,project_key,slug,latest_release_id,created_at,updated_at,visibility)
      VALUES (?,'alice',?,?,?,'now','now','public')
      ON CONFLICT(project_id) DO UPDATE SET latest_release_id=excluded.latest_release_id`).run(project, project, project, id);
  }
  for (const file of manifest.files) {
    db.prepare("INSERT INTO release_files VALUES (?,?,?,?,?)").run(id, file.path, file.bytes, file.digest, file.mime);
    await h.bucket.put(releaseFileKey(id, file.path), file.path === "index.html" ? html : bytes, {
      sha256: file.digest, customMetadata: { sha256Hex: file.digest },
    });
  }
  await h.bucket.put(releaseCoverKey(id, "webp"), "poster", { sha256: poster, customMetadata: { sha256Hex: poster } });
  db.prepare("INSERT INTO play_profiles VALUES (?,?,?,1,?,?,?,?,?,'fast',NULL,?,?,?)")
    .run(id, manifest.artifactDigest, digest, manifest.viewportMode, device,
      JSON.stringify(manifest.inputCapabilities), JSON.stringify(manifest.graphics), serialized,
      "check" + n, eligibility, 100 - n);
  if (h.db.appliedMigrations.length >= 9) db.prepare("UPDATE play_profile_checks SET trust_digest=? WHERE release_id=?")
    .run(await trustDigest(h.env), id);
  return { id, manifest, digest, bytes, origin: "https://g-" + id + ".bigsmart.cc" };
}
