import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { failureFixtures } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { createTestCloudHarness, type TestCloudHarness } from "./test-harness/in-memory-bindings.js";
import * as play from "./play/index.js";
import * as studio from "./studio/index.js";

const portal = "https://play.bigsmart.cc";
const { releaseId } = failureFixtures.revokedCacheHit;
const preview = "https://" + failureFixtures.expiredPreview.grant.host;
let h: TestCloudHarness;
beforeEach(() => { h = createTestCloudHarness(); });
afterEach(() => { vi.restoreAllMocks(); h.close(); });

function seed() {
  h.db.sqlite.exec(`
    INSERT INTO users (id, handle, display_name, created_at, updated_at)
      VALUES ('user1','one','One','now','now'), ('user2','two','Two','now','now');
    INSERT INTO studio_projects (project_id, owner_id, engine, created_at, updated_at)
      VALUES ('draft1','user1','phaser-2d','now','now');
    INSERT INTO studio_jobs (job_id, project_id, user_id, command_id, payload_digest,
      base_revision, kind, stage, status, claimable_at)
      VALUES ('job1','draft1','user1','cmd','hash',0,'author','new','queued','now');
    INSERT INTO releases (release_id, author_id, title, title_lower, description, description_lower,
      tags_json, engine_id, serving_profile, visibility, status, entry, total_bytes, file_count,
      artifact_digest_hex, published_at, updated_at)
      VALUES ('${releaseId}','user1','Dash','dash','','','[]','phaser-2d','standard-static',
        'public','active','index.html',3,1,'artifact','now','now');
  `);
}

it("applies the workspace, text receipt and read index migrations", () => {
  const db = h.db.sqlite;
  expect(h.db.appliedMigrations).toHaveLength(16);
  expect(h.db.appliedMigrations.at(-1)).toBe("0016_studio_active_reads.sql");
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toHaveLength(49);
  expect(db.prepare("PRAGMA table_info(studio_text_receipts)").all().map(row => row.name))
    .toEqual(["operation_id", "usage_digest", "reply_digest"]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.prepare("PRAGMA index_list(studio_messages)").all()).toContainEqual(
    expect.objectContaining({name: "idx_studio_messages_user_turn", partial: 1}));
  expect(db.prepare("PRAGMA index_list(studio_messages)").all()).toContainEqual(
    expect.objectContaining({name: "idx_studio_messages_repair", partial: 1}));
  expect(db.prepare("PRAGMA index_list(studio_preview_grants)").all()).toContainEqual(
    expect.objectContaining({name: "idx_studio_preview_grants_active", partial: 1}));
  for (const [name, columns] of [
    ["studio_messages_page", ["project_id", "message_id"]],
    ["idx_studio_messages_milestone", ["project_id", "revision", "message_id"]],
    ["idx_studio_messages_user_turn", ["project_id", "job_id", "message_id"]],
    ["idx_studio_revisions_job", ["project_id", "job_id", "revision"]],
    ["idx_studio_messages_repair", ["project_id", "revision", "message_id"]],
    ["idx_studio_checks_build_profile", ["build_id", "purpose", "device_profile"]],
    ["idx_studio_preview_grants_active", ["project_id", "user_id"]],
    ["studio_job_claim", ["status", "claimable_at", "job_id"]],
    ["studio_ledger_operation", ["account_id", "operation_id"]],
    ["play_candidates", ["eligibility", "device_profile", "sort_key", "release_id"]],
  ] as const) {
    expect(db.prepare("PRAGMA index_info(" + name + ")").all().map(row => row.name)).toEqual(columns);
  }
});
it("defaults off and separates feature flags, trusted hosts and origin checks", async () => {
  const mount = "/play/mount/" + releaseId;
  for (const path of ["/play", mount, "/create", "/api/v1/studio/forks", "/api/v1/play/feed"]) {
    expect((await h.fetch(portal + path)).status).toBe(404);
  }
  expect((await h.fetch(preview)).status).toBe(404);
  Object.assign(h.env, { PLAY_FEED_ENABLED: "1", STUDIO_ENABLED: "true" });
  expect((await h.fetch(portal + "/play")).status).toBe(200);
  expect((await h.fetch(portal + mount)).status).toBe(503);
  expect((await h.fetch(portal + mount + "/other")).status).toBe(404);
  expect((await h.fetch(portal + "/api/v1/play/feed")).status).toBe(400);
  expect((await h.fetch(portal + "/create")).status).toBe(404);
  Object.assign(h.env, { STUDIO_ENABLED: "1", PLAY_FEED_ENABLED: "0" });
  expect((await h.fetch(portal + "/play")).status).toBe(404);
  expect((await h.fetch(portal + "/create?remix=" + releaseId)).status).toBe(503);
  const fork = portal + "/api/v1/studio/forks";
  expect((await h.fetch(fork, { method: "POST" })).status).toBe(401);
  expect((await h.fetch(fork, { method: "POST", headers: { origin: "https://other.example" } })).status).toBe(403);
  expect((await h.fetch("https://g-" + releaseId + ".bigsmart.cc/api/v1/studio/forks")).status).toBe(404);
});
it("enforces the portal and single-release CSP on delegated HTML", async () => {
  Object.assign(h.env, { PLAY_FEED_ENABLED: "1" });
  vi.spyOn(play, "handlePlayPortal").mockImplementation(async () =>
    new Response("shell", { headers: { "content-security-policy": "frame-src *" } }));
  const home = await h.fetch(portal + "/play");
  const mount = await h.fetch(portal + "/play/mount/" + releaseId);
  expect(home.headers.get("content-security-policy")).toContain("frame-src " + portal + "/play/mount/");
  expect(mount.headers.get("content-security-policy")).toContain("frame-src https://g-" + releaseId + ".bigsmart.cc");
  expect(mount.headers.get("content-security-policy")).not.toContain("*");
});
it("never forwards preview credentials, secrets or account responses", async () => {
  Object.assign(h.env, { STUDIO_ENABLED: "1", PREVIEW_DOMAIN: "preview.example" });
  expect((await h.fetch(preview + "/index.html")).status).toBe(404);
  const spy = vi.spyOn(studio, "handleStudioPreview").mockResolvedValue(new Response(null, {
    headers: { "set-cookie": "bad=value", "cache-control": "public" },
  }));
  const response = await h.fetch(preview + "/index.html", { headers: { cookie: "x=1", authorization: "Bearer x" } });
  const context = spy.mock.calls[0]![0];
  expect(context.request.credentials).toBe("omit");
  expect([...context.request.headers]).toEqual([]);
  expect(context).not.toHaveProperty("config");
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect((await h.fetch(preview + "/api/v1/play/feed")).status).toBe(404);
  expect((await h.fetch(preview, { method: "POST" })).status).toBe(405);
  expect((await h.fetch(preview, { headers: { host: "play.bigsmart.cc" } })).status).toBe(404);
  expect(spy).toHaveBeenCalledTimes(1);
});
it("preserves the event high water mark across expiry and rejects cross-owner commands", () => {
  seed();
  const db = h.db.sqlite;
  const event = db.prepare("INSERT INTO studio_events VALUES ('job1',?,'stage','{}','now')");
  event.run(1);
  event.run(2);
  db.exec("DELETE FROM studio_events");
  expect(() => event.run(1)).toThrow(/Stale/);
  expect(() => db.exec("UPDATE studio_jobs SET last_seq = 0")).toThrow(/Stale/);
  expect(() => db.exec("UPDATE studio_jobs SET user_id = 'user2'")).toThrow(/FOREIGN KEY/);
  expect(() => db.exec(`INSERT INTO studio_jobs (job_id, project_id, user_id, command_id, payload_digest,
    base_revision, kind, stage, status, claimable_at)
    VALUES ('job2','draft1','user1','cmd','different',0,'author','new','queued','now')`)).toThrow(/UNIQUE/);
});
it("rejects competing revision writes and immutable history replacement", () => {
  seed();
  const db = h.db.sqlite;
  const { baseRevision, projectId } = failureFixtures.writeConflict;
  const add = "INSERT INTO studio_revisions VALUES ('draft1',1,NULL,'job1','b','c','src','a','f','now')";
  db.exec(add);
  expect(() => db.exec(add.replace("INSERT", "INSERT OR REPLACE"))).toThrow(/append-only/);
  db.exec("UPDATE studio_projects SET current_revision=1, revision_count=1");
  const claim = db.prepare("UPDATE studio_projects SET generation=generation+1 WHERE project_id=? AND current_revision=? AND generation=0");
  expect(claim.run(projectId, baseRevision).changes).toBe(1);
  expect(claim.run(projectId, baseRevision).changes).toBe(0);
});
it("binds the independent check, owner and build to an immutable artifact", () => {
  seed();
  const db = h.db.sqlite;
  db.exec(`INSERT INTO studio_revisions VALUES ('draft1',1,NULL,'job1','b','c','src','a','f','now');
    INSERT INTO studio_builds VALUES ('build1','draft1',1,'src','compiler','lock','v1','overlay',
      'config','policy','artifact','formal','verified');`);
  const check = db.prepare(`INSERT INTO studio_checks VALUES ('proof','build1',?,'boot','desktop_pointer',
    'policy','checker',?,'challenge','receipt','2026-01-01','2099-01-01','passed')`);
  expect(() => check.run("artifact", "device_diagnostic")).toThrow();
  expect(() => check.run("other", "trusted_checker")).toThrow();
  check.run("artifact", "trusted_checker");
  expect(() => db.exec("DELETE FROM studio_checks")).toThrow(/append-only/);
  expect(() => db.exec("UPDATE releases SET studio_build_id='build1'")).toThrow(/binding/);
  expect(() => db.exec("UPDATE releases SET studio_build_id='build1', studio_check_id='proof'")).toThrow(/binding/);
  db.exec(`DELETE FROM releases;
    INSERT INTO releases (release_id,author_id,title,title_lower,description,description_lower,tags_json,
      engine_id,serving_profile,visibility,status,entry,total_bytes,file_count,artifact_digest_hex,
      published_at,updated_at,studio_build_id,studio_check_id)
    VALUES ('${releaseId}','user1','Dash','dash','','','[]','phaser-2d','standard-static','public','active',
      'index.html',3,1,'artifact','now','now','build1','proof')`);
  expect(() => db.exec(`INSERT INTO play_profiles VALUES ('${releaseId}','artifact','manifest',1,'portrait',
    'desktop_pointer','[]','{}','{}','heavy',NULL,'proof','eligible',1)`)).toThrow(/attestation/);
  db.exec("UPDATE releases SET status='taken_down'");
  db.exec("UPDATE studio_builds SET status='rejected'");
  expect(() => db.exec("UPDATE releases SET status='active'")).toThrow(/binding/);
  const grant = db.prepare(`INSERT INTO studio_preview_grants VALUES ('hash',?,'draft1','build1','origin',
    'host','mount',1,'later',NULL)`);
  expect(() => grant.run(failureFixtures.crossTenant.viewer)).toThrow(/FOREIGN KEY/);
  grant.run(failureFixtures.crossTenant.owner);
});
it("settles a logical operation only once, even with a different retry key", () => {
  seed();
  const db = h.db.sqlite;
  const { operationId, attempts, expectedSettlements } = failureFixtures.doubleCharge;
  db.exec(`INSERT INTO studio_accounts VALUES ('acct','user1','credits',100,2,1);
    INSERT INTO studio_operations VALUES ('${operationId}','acct','job1','gemini','model','high','hash',
      NULL,2,2,'receipt','settled')`);
  const record = db.prepare("INSERT OR REPLACE INTO studio_ledger VALUES (?,'acct',?,'settle',0,-2,'now')");
  record.run(attempts[0], operationId);
  expect(() => record.run(attempts[1], operationId)).toThrow(/append-only/);
  expect(() => db.exec("UPDATE studio_operations SET model='cheaper'")).toThrow(/immutable/);
  expect(() => db.exec("UPDATE studio_ledger SET reserved_delta=10")).toThrow(/append-only/);
  expect(db.prepare("SELECT * FROM studio_ledger").all()).toHaveLength(expectedSettlements);
});
it("keeps seen projects and counters monotonic without churning play snapshots", async () => {
  seed();
  const db = h.db.sqlite;
  const revision = () => db.prepare("SELECT revision,play_catalog_revision AS play FROM community_feed_revision").get()!;
  const before = revision();
  db.exec(`INSERT INTO projects (project_id, author_id, project_key, slug, latest_release_id, created_at, updated_at)
      VALUES ('p','user1','k','slug','${releaseId}','now','now');
    UPDATE projects SET total_view_count=1;
    UPDATE releases SET view_count=1, like_count=1;`);
  expect(revision().revision).toBeGreaterThan(before.revision);
  expect(revision().play).toBe(before.play);
  const add = db.prepare("INSERT INTO play_sessions VALUES ('hash','p',?,1,10,0,0,'now','later')");
  add.run(releaseId);
  expect(() => add.run(releaseId)).toThrow(/Stale/);
  expect(() => db.exec("UPDATE play_sessions SET last_seq=1")).toThrow(/Stale/);
  expect(() => db.exec("UPDATE play_sessions SET last_seq=2,active_ms=9")).toThrow(/Stale/);
  db.exec("UPDATE play_sessions SET last_seq=2,active_ms=12");
  db.exec(`INSERT INTO play_profiles VALUES ('${releaseId}','artifact','manifest',1,'portrait',
    'touch_portrait','[]','{}','{}','heavy',NULL,NULL,'pending',1)`);
  const afterProfile = revision().play;
  expect(afterProfile).toBeGreaterThan(before.play);
  db.exec("UPDATE play_profiles SET sort_key=2");
  expect(revision().play).toBe(afterProfile);
  db.exec("UPDATE play_profiles SET eligibility='revoked'");
  expect(revision().play).toBeGreaterThan(afterProfile);
  const beforeRemoval = revision().play;
  const url = "https://g-" + releaseId + ".bigsmart.cc/";
  await h.cache.put(new Request(url), new Response("cached"));
  expect((await h.fetch(url)).headers.get("x-pm-cache")).toBe("HIT");
  db.exec("UPDATE releases SET status='taken_down'");
  expect(revision().play).toBeGreaterThan(beforeRemoval);
  expect((await h.fetch(url)).status).toBe(failureFixtures.revokedCacheHit.expected);
});
