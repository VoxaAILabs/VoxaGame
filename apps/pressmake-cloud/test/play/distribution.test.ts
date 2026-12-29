import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PlayFeedPageSchema, type PlayFeedPage, type PlayObservationBatch } from "@pressmake/cloud-contract";
import { failureFixtures } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { hashWithPepper, sha256Hex } from "../../src/auth/pkce.js";
import { releaseFileKey } from "../../src/storage/r2-store.js";
import type { TestCloudHarness } from "../../src/test-harness/in-memory-bindings.js";
import { api, createHarness, portal, seed } from "./seed.js";

let h: TestCloudHarness;
beforeEach(() => { h = createHarness(); });
afterEach(() => { h.close(); });

const feed = (query = "", session = "test") =>
  h.fetch(api + "/feed?profile=touch_portrait&sessionId=" + session + query);
async function page(query = "", session?: string) {
  const response = await feed(query, session);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return PlayFeedPageSchema.parse((await response.json() as { data: unknown }).data);
}
const revision = () => h.db.sqlite.prepare("SELECT play_catalog_revision FROM community_feed_revision")
  .get()!.play_catalog_revision;
function resource(path: string, page: PlayFeedPage, profile = page.cards[0]!.deviceProfile, session = "test") {
  const { ticket, candidateId, projectIdentity } = page.cards[0]!;
  const query = new URLSearchParams({profile, batchId: page.batchId, ticket, candidateId, projectIdentity});
  return h.fetch(path + "?" + query, { headers: {cookie: "__Host-pm_play=" + session} });
}

type Sample = PlayObservationBatch["observations"][number];
function sample(page: PlayFeedPage, patch: Partial<Sample> = {}): Sample {
  const { candidateId, projectIdentity, releaseId, ticket } = page.cards[0]!;
  return { candidateId, projectIdentity, releaseId, ticket, seq: 1, seen: true, activeMs: 0,
    replayCount: 0, completed: false, ...patch };
}
function post(page: PlayFeedPage, observations: Sample[], sessionId = "test", origin = portal) {
  return h.fetch(api + "/observations", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ batchId: page.batchId, sessionId, observations }),
  });
}

it("upgrades a live 0008 database without granting expired or mismatched attestations", async () => {
  h.close();
  h = createHarness("0008_studio_project_workspace.sql");
  const first = await seed(h, 1);
  const expires = Date.now() + 750;
  await seed(h, 2, {expires: new Date(expires).toISOString()});
  await seed(h, 3, {eligibility: "pending"});
  const db = h.db.sqlite;
  // Let a legitimate live row expire under SQLite's own UTC clock.
  await new Promise(resolve => setTimeout(resolve, expires - Date.now() + 5));
  db.exec(readFileSync(new URL("../../migrations/0009_play_profile_checks_and_renewal.sql", import.meta.url), "utf8"));
  expect(db.prepare("SELECT eligibility FROM play_profile_checks ORDER BY release_id").all().map(r => r.eligibility))
    .toEqual(["eligible","pending","pending"]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  const update = db.prepare("UPDATE play_profile_checks SET eligibility='eligible',check_id=? WHERE release_id=?");
  expect(() => update.run("check2","game00000002")).toThrow(/attestation/);
  expect(() => update.run("boot1", first.id)).toThrow(/attestation/);
  expect(() => update.run("check2", first.id)).toThrow(/attestation/);
  for (const [suffix,checker,policy,device] of [["a","other","policy","touch_portrait"],
    ["b","checker","other","touch_portrait"],["c","checker","policy","desktop_pointer"]]) {
    db.prepare(`INSERT INTO studio_checks SELECT ?,build_id,artifact_digest,'play',?,?,?,authority,?,?,
      checked_at,expires_at,result FROM studio_checks WHERE check_id='check1'`)
      .run(suffix!,device!,policy!,checker!,suffix!,suffix!);
    expect(() => update.run(suffix!, first.id)).toThrow(/attestation/);
  }
  expect(() => db.exec(`INSERT INTO play_profile_checks(release_id,device_profile,artifact_digest,check_id,eligibility,sort_key)
    SELECT release_id,'desktop_pointer',artifact_digest,check_id,eligibility,sort_key
    FROM play_profiles WHERE release_id='${first.id}'`)).toThrow(/attestation/);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("resolves empty no-store shells in explicit, host cookie, mobile hint, UA and desktop order", async () => {
  for (const [suffix, headers, expected] of [
    ["", {}, "desktop_pointer"], ["", {"user-agent":"Mozilla/5.0 (Macintosh)"}, "desktop_pointer"],
    ["", {"user-agent":"Mozilla/5.0 (iPhone)"}, "touch_portrait"],
    ["", {"sec-ch-ua-mobile":"?1"}, "touch_portrait"],
    ["", {"sec-ch-ua-mobile":"?1", cookie:"__Host-pm_play_profile=desktop_pointer"}, "desktop_pointer"],
    ["", {cookie:"__Host-pm_play_profile=touch_landscape"}, "touch_landscape"],
    ["&profile=touch_portrait", {cookie:"__Host-pm_play_profile=desktop_pointer"}, "touch_portrait"],
  ] as const) {
    const response = await h.fetch(portal + "/play?featured=1" + suffix, {headers});
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("set-cookie")).not.toContain("pm_play_profile");
    expect(await response.text()).toContain(`data-profile="${expected}" data-filters="featured=1"`);
  }
  for (const suffix of ["bad","","desktop_pointer&profile=touch_portrait"])
    expect((await h.fetch(portal + "/play?profile=" + suffix)).status).toBe(400);
});

it("partitions slates, presentations and seen state for two devices on one public head", async () => {
  const {id} = await seed(h, 1);
  const db = h.db.sqlite;
  db.exec(`INSERT INTO studio_checks SELECT 'desktop',build_id,artifact_digest,'play','desktop_pointer',
    policy_version,checker_id,authority,'${"a".repeat(64)}','${"b".repeat(64)}',checked_at,expires_at,result
    FROM studio_checks WHERE check_id='check1';
    INSERT INTO play_profile_checks(release_id,device_profile,artifact_digest,check_id,eligibility,sort_key,trust_digest)
    SELECT release_id,'desktop_pointer',artifact_digest,'desktop',eligibility,sort_key,trust_digest FROM play_profile_checks;`);
  const touch = await page();
  const desktop = async () => (await (await h.fetch(api + "/feed?profile=desktop_pointer&sessionId=test"))
    .json() as {data: PlayFeedPage}).data;
  const other = await desktop();
  expect(other.batchId).not.toEqual(touch.batchId);
  expect(other.cards[0]?.releaseId).toBe(id);
  for (const path of [api + "/releases/" + id + "/manifest", portal + "/play/mount/" + id]) {
    expect((await resource(path, other)).status).toBe(200);
    expect((await resource(path, touch)).status).toBe(200);
    expect((await resource(path, touch, "desktop_pointer")).ok).toBe(false);
    expect((await resource(path, other, "desktop_pointer","alien")).ok).toBe(false);
  }
  expect((await post(other, [sample(touch)])).status).toBe(403);
  expect((await post(touch, [sample(touch)])).status).toBe(200);
  expect((await page()).cards).toEqual([]);
  expect((await desktop()).cards).toHaveLength(1);
  expect((await post(other, [sample(other)])).status).toBe(200);
  expect(db.prepare("SELECT * FROM play_sessions").all()).toHaveLength(2);
  await seed(h, 2, {project:"project1"});
  expect(db.prepare("SELECT eligibility FROM play_profile_checks WHERE release_id=?").all(id))
    .toEqual([{eligibility:"revoked"},{eligibility:"revoked"}]);
  db.exec("UPDATE users SET suspended_at='now' WHERE id='alice'");
  expect(db.prepare("SELECT * FROM play_profile_checks WHERE eligibility<>'revoked'").all()).toEqual([]);
});

it("bounds scheduler work, prioritizes the managed allowlist and staggers pending rows deterministically", async () => {
  Object.assign(h.env,{STUDIO_ENABLED:"1"});
  for (let i=1; i<=10; i++) await seed(h,i,{eligibility:"pending"});
  await h.bucket.put("platform/play/curated.json",JSON.stringify(["draft10"]));
  const scheduled = () => h.db.sqlite.prepare(`SELECT release_id,next_attempt_at FROM play_profile_checks
    WHERE next_attempt_at IS NOT NULL ORDER BY release_id`).all();
  await h.runScheduled();
  const first = scheduled();
  expect(first).toHaveLength(8);
  expect(first.map(r => r.release_id)).toContain("game00000010");
  expect(new Set(first.map(r => r.next_attempt_at)).size).toBeGreaterThan(1);
  for (const row of first) {
    const delay = Date.parse(String(row.next_attempt_at)) - +h.clock.now();
    expect(delay).toBeGreaterThanOrEqual(0);
    expect(delay).toBeLessThan(900000);
  }
  await h.runScheduled();
  expect(scheduled()).toHaveLength(10);
  expect(scheduled()).toEqual(expect.arrayContaining(first));
});

it("distinguishes direct sharing, editorial selection and attested device capabilities", async () => {
  const shared = await seed(h, 1, { eligibility: "pending" });
  const featured = await seed(h, 2, { eligibility: "featured", project: null });
  const normal = await seed(h, 3, { manifest: { sharedRuntime: {
    version: "v1", digest: "a".repeat(64), dependencyLock: "b".repeat(64),
    singleton: true, fallback: "index.html",
  } } });
  const keyboard = [{ devices: ["keyboard" as const], touchPoints: 0, gestures: [] }];
  const landscape = { viewportMode: failureFixtures.landscapeTrap.manifest.viewportMode, inputCapabilities: keyboard };
  await seed(h, 4, { manifest: landscape });
  const desktop = await seed(h, 5, { manifest: landscape, device: "desktop_pointer" });
  const horizontal = await seed(h, 6, { device: "touch_landscape", manifest: { viewportMode: "landscape" } });
  await seed(h, 7, { manifest: { minViewport: { width: 800, height: 500 } } });
  await seed(h, 8, { manifest: { graphics: { backend: "webgpu", memoryRisk: "high" } } });
  expect((await h.fetch(shared.origin)).status).toBe(200);
  expect((await h.fetch(api + "/releases/" + shared.id + "/manifest")).status).toBe(404);
  expect((await page()).cards.map(card => card.releaseId)).toEqual([featured.id, normal.id]);
  expect((await page("&featured=1")).cards.map(card => card.projectIdentity)).toEqual([featured.id]);
  expect((await page("&width=320")).cards).toEqual([]);
  for (const [profile, id] of [["desktop_pointer", desktop.id], ["touch_landscape", horizontal.id]]) {
    const response = await h.fetch(api + "/feed?profile=" + profile);
    expect(await response.json()).toMatchObject({ data: { cards: [{ releaseId: id }] } });
  }
});

it("skips missing, stale, malformed, unlisted, expired or purged releases even on a hot slate", async () => {
  for (let n = 1; n <= 8; n++) await seed(h, n);
  expect((await page()).cards).toHaveLength(8);
  await h.bucket.delete(releaseFileKey("game00000001", "assets/mesh.glb"));
  h.db.sqlite.exec(`
    DELETE FROM release_files WHERE release_id='game00000002' AND rel_path='index.html';
    UPDATE studio_builds SET status='rejected' WHERE build_id='build3';
    UPDATE releases SET visibility='unlisted' WHERE release_id='game00000004';
    UPDATE play_profiles SET declarations_json='{}' WHERE release_id='game00000005';
    UPDATE releases SET assets_purged=1 WHERE release_id='game00000006';
    UPDATE projects SET status='hidden_under_review' WHERE project_id='project7';
    UPDATE play_profiles SET eligibility='revoked' WHERE release_id='game00000008';
  `);
  expect((await page()).cards).toEqual([]);
  expect((await h.fetch(portal + "/play/mount/game00000001")).status).toBe(503);
  expect((await h.fetch(api + "/releases/game00000008/manifest")).status).toBe(404);
  await seed(h, 9);
  expect((await page()).cards).toHaveLength(1);
  h.clock.set(new Date("2099-01-01T00:00:01Z"));
  expect((await page()).cards).toHaveLength(0);
});

it("authenticates and pins the batch while scanning exactly through the last emitted card", async () => {
  for (let n = 1; n <= 6; n++) await seed(h, n);
  const first = await page("&limit=1");
  expect(first.cards[0]?.title).toBe("Game 1");
  const cursor = first.nextCursor!;
  const next = "&limit=2&cursor=" + cursor;
  const forged = cursor.slice(0, -1) + (cursor.endsWith("A") ? "B" : "A");
  for (const request of [
    feed("&cursor=" + forged), feed(next, "other"), feed(next + "&featured=1"), feed(next + "&batchId=other"),
    feed(next + "&width=390"), feed("&cursor=bad"),
    h.fetch(api + "/feed?profile=desktop_pointer&sessionId=test" + next),
  ]) expect((await request).status).toBe(400);
  h.db.sqlite.exec(`
    UPDATE releases SET status='taken_down' WHERE title='Game 2';
    UPDATE play_profiles SET sort_key=1000 WHERE release_id='game00000006';
    UPDATE play_profiles SET eligibility='revoked' WHERE release_id='game00000004';
  `);
  await h.runScheduled();
  expect((await page()).batchId).not.toBe(first.batchId);
  const second = await page(next);
  expect(second.batchId).toBe(first.batchId);
  expect(second.cards.map(card => card.title)).toEqual(["Game 3", "Game 5"]);
  const tail = await page("&cursor=" + second.nextCursor);
  expect(tail.cards.map(card => card.title)).toEqual(["Game 6"]);
  expect(tail.nextCursor).toBeNull();
  h.clock.advanceSeconds(1800);
  expect((await feed(next)).status).toBe(400);
});

it("accepts a full 64-item batch across pages and resumes after a whole window of seen items", async () => {
  for (let n = 1; n <= 65; n++) await seed(h, n);
  const first = await page("&limit=48");
  const second = await page("&limit=16&cursor=" + first.nextCursor);
  const observations = [...first.cards, ...second.cards].map(card => sample({ ...first, cards: [card] }));
  expect(observations).toHaveLength(64);
  expect((await post(first, [...observations, observations[0]!])).status).toBe(400);
  expect(await (await post(first, observations)).json()).toMatchObject({ data: { accepted: 64, views: 0 } });
  const seen = await page();
  expect(seen.cards).toEqual([]);
  const tail = await page("&cursor=" + seen.nextCursor);
  expect(tail.cards.map(card => card.title)).toEqual(["Game 65"]);
  expect(tail.nextCursor).toBeNull();
});

it("refreshes the catalog on permission changes without exposing a revoked remix grant", async () => {
  const game = await seed(h, 1, { manifest: { remix: { allowed: true, editableSnapshot: true } } });
  h.db.sqlite.exec("UPDATE releases SET allow_remix=1");
  const prior = await page();
  expect(prior.cards[0]!.remix).toEqual({ allowed: true, editableSnapshot: false });
  h.db.sqlite.exec("UPDATE releases SET allow_remix=0");
  const after = await page();
  expect(after.catalogRevision).toBeGreaterThan(prior.catalogRevision);
  expect(after.cards[0]!.remix).toEqual({ allowed: false, editableSnapshot: false });
  const { data } = await (await resource(api + "/releases/" + game.id + "/manifest", after)).json() as { data: unknown };
  expect(await sha256Hex(JSON.stringify(data))).toBe(after.cards[0]!.manifestDigest);
  expect((await post(prior, [sample(prior)])).status).toBe(403);
});

it("keeps impressions, first plays and cumulative replays distinct and idempotent", async () => {
  await seed(h, 1);
  const first = await page();
  const before = revision();
  const db = h.db.sqlite;
  const state = () => db.prepare("SELECT * FROM play_sessions").get();
  const legacy = () => db.prepare("SELECT view_count,total_view_count FROM releases,projects").get();
  expect(state()).toBeUndefined();
  await post(first, [sample(first, { seen: false, activeMs: 60000, completed: true })]);
  expect(state()).toBeUndefined();
  h.clock.advanceSeconds(1);
  await post(first, [sample(first, { activeMs: 50000, gameSignal: "game_over", completed: true, replayCount: 20 })]);
  expect(state()).toMatchObject({ active_ms: 1000, completed: 0, replay_count: 0 });
  expect(legacy()).toMatchObject({ view_count: 0, total_view_count: 0 });
  const seen = state()!.seen_at;
  h.clock.advanceSeconds(5);
  const valid = sample(first, { seq: 2, activeMs: 4500 });
  const concurrent = await Promise.all([post(first, [valid]), post(first, [valid])]);
  expect(concurrent.map(r => r.status)).toEqual([200, 200]);
  expect(state()).toMatchObject({ active_ms: 4500, seen_at: seen, last_seq: 2 });
  h.clock.advanceSeconds(6);
  const replay = sample(first, { seq: 3, activeMs: 9200, completed: true, replayCount: 1 });
  expect((await post(first, [replay, valid])).status).toBe(200);
  await post(first, [sample(first, { seq: 4, activeMs: 1 })]);
  expect(state()).toMatchObject({ active_ms: 9200, completed: 1, replay_count: 1, last_seq: 4, seen_at: seen });
  const another = await page("", "other");
  h.clock.advanceSeconds(5);
  await post(another, [sample(another, { activeMs: 5000 })], "other");
  expect(legacy()).toMatchObject({ view_count: 1, total_view_count: 1 });
  expect(db.prepare("SELECT * FROM release_view_dedupe").all()).toHaveLength(1);
  expect(db.prepare("SELECT * FROM play_sessions").all()).toHaveLength(2);
  expect(revision()).toEqual(before);
});

it("preserves the 1800 second viewer window and counts only the first threshold crossing per session", async () => {
  await seed(h, 1);
  h.clock.advanceSeconds(1790);
  const first = await page();
  h.clock.advanceSeconds(5);
  const valid = sample(first, { activeMs: 5000 });
  expect(await (await post(first, [valid])).json()).toMatchObject({ data: { views: 1 } });
  h.clock.advanceSeconds(5);
  const again = { ...valid, activeMs: 10000, seq: 2 };
  expect(await (await post(first, [again])).json()).toMatchObject({ data: { views: 0 } });
  const second = await page("", "second");
  h.clock.advanceSeconds(5);
  await post(second, [sample(second, { activeMs: 5000 })], "second");
  const rows = h.db.sqlite.prepare("SELECT viewer_hash,window_bucket FROM release_view_dedupe ORDER BY window_bucket").all();
  expect(rows).toHaveLength(2);
  expect(rows[0]!.viewer_hash).toBe(await hashWithPepper(h.env.SECRET_HASH_PEPPER!, "view_ip", "127.0.0.1"));
  expect(rows[1]!.window_bucket).toBe(Number(rows[0]!.window_bucket) + 1);
});

it("binds tickets to the current account and preserves authenticated legacy quotas for a mixed batch", async () => {
  await seed(h, 1);
  await seed(h, 2);
  Object.assign(h.env, { QUOTA_VIEW_RECORDS_PER_ACCOUNT_PER_HOUR: "1" });
  const db = h.db.sqlite;
  db.prepare("INSERT INTO sessions VALUES (?,'alice','web','2099-01-01',NULL,'now','now')")
    .run(await sha256Hex("test-login"));
  const cookie = "__Host-pm_session=test-login";
  const response = await h.fetch(api + "/feed?profile=touch_portrait", { headers: { cookie } });
  const sessionId = response.headers.get("x-play-session-id")!;
  const first = PlayFeedPageSchema.parse((await response.json() as { data: unknown }).data);
  const observations = first.cards.map(card => sample({ ...first, cards: [card] }, { activeMs: 5000 }));
  h.clock.advanceSeconds(10);
  expect((await post(first, observations, sessionId)).status).toBe(403);
  const result = await h.fetch(api + "/observations", {
    method: "POST", headers: { origin: portal, cookie: cookie + "; __Host-pm_play=" + sessionId },
    body: JSON.stringify({ sessionId, batchId: first.batchId, observations }),
  });
  expect(await result.json()).toMatchObject({ data: { accepted: 2, views: 1 } });
  expect(db.prepare("SELECT viewer_hash FROM release_view_dedupe").get()!.viewer_hash)
    .toBe(await hashWithPepper(h.env.SECRET_HASH_PEPPER!, "view_user", "alice"));
  expect(db.prepare("SELECT * FROM play_sessions").all()).toHaveLength(2);
});

it("rolls back both legacy engagement and session updates on a failed D1 batch", async () => {
  await seed(h, 1);
  const first = await page();
  const db = h.db.sqlite;
  db.exec("CREATE TRIGGER fail_play BEFORE INSERT ON play_sessions BEGIN SELECT RAISE(ABORT,'test'); END;");
  h.clock.advanceSeconds(5);
  const valid = sample(first, { activeMs: 4000 });
  expect((await post(first, [valid])).status).toBe(500);
  expect(db.prepare("SELECT * FROM release_view_dedupe").all()).toHaveLength(0);
  expect(db.prepare("SELECT view_count FROM releases").get()!.view_count).toBe(0);
  expect(db.prepare("SELECT total_view_count FROM projects").get()!.total_view_count).toBe(0);
  db.exec("DROP TRIGGER fail_play");
  expect(await (await post(first, [valid])).json()).toMatchObject({ data: { accepted: 1, views: 1 } });
});

it("withdraws a project atomically from warm play, community, detail and sandbox routes", async () => {
  const first = await seed(h, 1, { project: "aurora" });
  const latest = await seed(h, 2, { project: "aurora" });
  const standalone = await seed(h, 3, { project: null });
  const secondStandalone = await seed(h, 4, { project: null });
  const db = h.db.sqlite;
  db.prepare("INSERT INTO sessions VALUES (?, 'alice', 'web', '2099-01-01', NULL, 'now', 'now')")
    .run(await sha256Hex("alice-session"));
  const headers = { cookie: "__Host-pm_session=alice-session", origin: portal };
  const remove = (id: string) => h.fetch(portal + "/api/v1/releases/" + id, {
    method: "DELETE", headers, body: JSON.stringify({ scope: "project" }),
  });
  const ids = async () => (await page()).cards.map(card => card.releaseId);
  expect(await ids()).toContain(latest.id);
  expect(await (await h.fetch(portal + "/")).text()).toContain(latest.id);
  expect((await h.fetch(latest.origin + "/index.html")).status).toBe(200);
  const before = revision();
  db.exec(`CREATE TRIGGER fail_withdraw BEFORE UPDATE OF status ON releases
    BEGIN SELECT RAISE(ABORT, 'test rollback'); END;`);
  expect((await remove(first.id)).status).toBe(500);
  expect(revision()).toBe(before);
  expect(db.prepare("SELECT * FROM moderation_audit_logs").all()).toEqual([]);
  expect(await ids()).toContain(latest.id);
  db.exec("DROP TRIGGER fail_withdraw");

  expect((await remove(first.id)).status).toBe(200);
  expect(Number(revision())).toBeGreaterThan(Number(before));
  expect(await ids()).not.toContain(latest.id);
  expect(db.prepare("SELECT COUNT(*) AS n FROM play_profiles WHERE eligibility='revoked'").get()).toEqual({ n: 2 });
  expect(db.prepare("SELECT COUNT(*) AS n FROM moderation_audit_logs WHERE action='author_unpublish'").get()).toEqual({ n: 2 });
  for (const path of ["/", "/?mine=1", "/?mine=1&all_versions=1"]) {
    const html = await (await h.fetch(portal + path, { headers })).text();
    expect(html).not.toContain(first.id);
    expect(html).not.toContain(latest.id);
    expect(html).toContain(standalone.id);
  }
  for (const { id, origin } of [first, latest]) {
    expect((await h.fetch(portal + "/g/" + id)).status).toBe(404);
    expect((await h.fetch(portal + "/cdn/covers/" + id + ".webp")).status).toBe(404);
    expect((await h.fetch(origin + "/index.html")).status).toBe(404);
    expect(await h.bucket.head(releaseFileKey(id, "index.html"))).toBeNull();
  }
  expect((await remove(standalone.id)).status).toBe(200);
  expect(await ids()).toEqual([secondStandalone.id]);
});

it("deduplicates a seen project across versions and slates, then expires the session", async () => {
  await seed(h, 1, { project: "durable" });
  const first = await page();
  expect(first.cards[0]?.projectIdentity).toBe("durable");
  expect((await post(first, [sample(first)])).status).toBe(200);
  expect((await page()).cards).toEqual([]);
  const replacement = await seed(h, 2, { project: "durable" });
  await h.runScheduled();
  expect((await page()).cards).toEqual([]);
  expect((await post(first, [sample(first, { seq: 2 })])).status).toBe(403);
  expect((await page("", "fresh")).cards[0]?.releaseId).toBe(replacement.id);
  h.clock.advanceSeconds(86401);
  await h.runScheduled();
  expect(h.db.sqlite.prepare("SELECT * FROM play_sessions").all()).toHaveLength(0);
  expect((await page()).cards[0]?.releaseId).toBe(replacement.id);
});

it("rejects forged, mismatched and stale presentation tickets before any partial batch write", async () => {
  await seed(h, 1);
  const first = await page();
  const valid = sample(first);
  for (const bad of [{ ticket: valid.ticket + "x" }, { candidateId: "other" },
    { releaseId: "game00000002" }, { projectIdentity: "other" }]) {
    expect((await post(first, [valid, { ...valid, ...bad }])).status).toBe(403);
  }
  expect((await post(first, [valid], "other")).status).toBe(403);
  expect((await post(first, [valid], "test", "https://g-game00000001.bigsmart.cc")).status).toBe(403);
  expect((await post({ ...first, batchId: "other" }, [valid])).status).toBe(403);
  h.clock.advanceSeconds(900);
  expect((await post(first, [valid])).status).toBe(403);
  expect(h.db.sqlite.prepare("SELECT * FROM play_sessions").all()).toHaveLength(0);
});

it("returns escaped SSR metadata, a detached manifest and one exact same-origin mount relay", async () => {
  const { id, manifest, origin } = await seed(h, 1, { title: '</template><script>alert("bad")</script>' });
  const response = await h.fetch(portal + "/play?profile=touch_portrait");
  const first = await page();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("set-cookie")).toContain("__Host-pm_play=");
  const html = await response.text();
  expect(html).toContain('rel="preload" as="image"');
  expect(html).toContain(id + ".webp");
  expect(html).not.toMatch(/<iframe|<script>/);
  expect(await (await resource(api + "/releases/" + id + "/manifest", first)).json()).toEqual({ ok: true, data: manifest });
  const mount = await resource(portal + "/play/mount/" + id, first);
  expect(mount.status).toBe(200);
  const csp = mount.headers.get("content-security-policy")!;
  expect(csp.split("; ")).toContain("frame-src " + origin);
  expect(csp).not.toContain("*");
  expect(csp).toContain("frame-ancestors 'self'");
  const markup = await mount.text();
  expect(markup.match(/<iframe/g)).toHaveLength(1);
  expect(markup).toContain('sandbox="allow-scripts allow-same-origin"');
  expect(markup).toContain('data-src="' + origin + '/index.html?lang=en"');
  expect(mount.headers.get("cache-control")).toBe("no-store");
  expect(markup).toContain('src="/api/v1/play/mount.js?v=2"');
  const relay = await h.fetch(api + "/mount.js?v=2");
  expect(relay.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(relay.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  const { ticket, candidateId, projectIdentity, deviceProfile } = first.cards[0]!;
  const zhParams = new URLSearchParams({
    profile: deviceProfile,
    batchId: first.batchId,
    ticket,
    candidateId,
    projectIdentity,
    lang: "zh-CN",
  });
  const zhMount = await h.fetch(portal + "/play/mount/" + id + "?" + zhParams.toString(), {
    headers: { cookie: "__Host-pm_play=test" },
  });
  expect(zhMount.status).toBe(200);
  expect(await zhMount.text()).toContain('data-src="' + origin + '/index.html?lang=zh-CN"');
  const script = await relay.text();
  const child = { postMessage: vi.fn() };
  const parent = { postMessage: vi.fn() };
  const config = JSON.parse(markup.match(/data-config="([^"]+)"/)![1]!.replaceAll("&quot;", '"'));
  const declarations = markup.match(/data-declarations="([^"]+)"/)![1]!.replaceAll("&quot;", '"');
  const frame = { contentWindow: child, style: {}, dataset: { origin, src: origin, config: JSON.stringify(config), declarations } };
  const listeners = new Map<string, (event: unknown) => void>();
  runInNewContext(script, {
    parent, window: {}, location: { origin: portal }, innerWidth: 390, innerHeight: 844, TextEncoder,
    document: { getElementById: () => ({content:{firstElementChild:frame}, replaceWith:vi.fn()}) },
    addEventListener: listeners.set.bind(listeners), removeEventListener: listeners.delete.bind(listeners),
  });
  expect(parent.postMessage).toHaveBeenCalledWith({
    kind:"voxa:play:mount-ack", ...config.identity, challenge:config.challenge, status:"ready",
  }, portal);
  parent.postMessage.mockClear();
  const message = { ...config.identity, type: "HELLO", requestId: "hello", version: 1, seq: 1,
    payload: { challenge: config.challenge, declarations: JSON.parse(declarations) } };
  const event = { source: child, origin, data: message, ports: [] };
  const receive = listeners.get("message")!;
  receive({ ...event, source: parent });
  receive({ ...event, origin: "https://other.example" });
  receive({ ...event, data: { ...message, generation: 2 } });
  receive({ ...event, data: { ...message, payload: { ...message.payload, challenge: "wrong" } } });
  receive({ ...event, data: { ...message, payload: { ...message.payload, declarations: {} } } });
  expect(parent.postMessage).not.toHaveBeenCalled();
  receive(event);
  receive(event);
  expect(parent.postMessage).toHaveBeenCalledTimes(1);
  const port = {};
  receive({ source: parent, origin: portal, data: { ...message, type: "READY" }, ports: [port] });
  expect(child.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "READY" }), origin, [port]);
  expect(listeners.has("message")).toBe(false);
});

it("separates signed v1 and v2 cursors and finishes already issued signed tickets across a trial rollback", async () => {
  await seed(h, 1);
  await seed(h, 2);
  const v1 = await page("&limit=1");
  expect(v1.cards[0]).not.toHaveProperty("kind");
  Object.assign(h.env,{UGC_STATIC_PUBLISH_ENABLED:"1", UGC_TRIAL_FEED_ENABLED:"1"});
  const v2 = await page("&limit=1&v=2");
  expect(v2.version).toBe(2);
  expect(v2.cards[0]!.kind).toBe("signed_autoplay");
  expect(v2.cards[0]!.ticket).not.toBe(v1.cards[0]!.ticket);
  expect((await feed("&cursor=" + v2.nextCursor)).status).toBe(400);
  expect((await feed("&v=2&cursor=" + v1.nextCursor)).status).toBe(400);
  expect((await page("&v=2&cursor=" + v2.nextCursor)).cards).toHaveLength(1);
  Object.assign(h.env,{UGC_TRIAL_FEED_ENABLED:"0"});
  for (const issued of [v1,v2]) {
    expect((await resource(api + "/releases/" + issued.cards[0]!.releaseId + "/manifest", issued)).status).toBe(200);
  }
});

it("denies a newer signed regression even if a legacy projection still references the passing check",async()=>{
  await seed(h,1);
  expect((await page()).cards).toHaveLength(1);
  const db=h.db.sqlite;
  db.prepare(`INSERT INTO studio_checks SELECT 'failed',build_id,artifact_digest,purpose,device_profile,
    policy_version,checker_id,authority,?,?,?,expires_at,'failed' FROM studio_checks WHERE check_id='check1'`)
    .run(await sha256Hex("new challenge"),await sha256Hex("new receipt"),h.clock.now().toISOString());
  expect(db.prepare("SELECT eligibility FROM play_profile_checks").get()).toEqual({eligibility:"eligible"});
  expect((await page()).cards).toEqual([]);
});

it("falls back to fixed recycled slate on /play SSR and recycles cleanly via includeSeen=1 without inflating views", async () => {
  const desktopManifest = {
    inputCapabilities: [{ devices: ["keyboard" as const, "pointer" as const], touchPoints: 0, gestures: [] }],
  };
  const g1 = await seed(h, 1, { device: "desktop_pointer", manifest: desktopManifest });
  const g2 = await seed(h, 2, { device: "desktop_pointer", manifest: desktopManifest });
  const g3 = await seed(h, 3, { device: "desktop_pointer", manifest: desktopManifest });

  const fetchDesktop = (query = "", session = "seen24h") =>
    h.fetch(api + "/feed?profile=desktop_pointer&sessionId=" + session + query);
  const parsePage = async (res: Response) => {
    expect(res.status).toBe(200);
    return PlayFeedPageSchema.parse((await res.json() as { data: unknown }).data);
  };

  const initial = await parsePage(await fetchDesktop());
  expect(initial.cards.map(c => c.releaseId)).toEqual([g1.id, g2.id, g3.id]);

  // Observe all 3 games with valid active play so each earns exactly 1 legitimate view.
  const byId = new Map(initial.cards.map(c => [c.releaseId, c]));
  for (const id of [g2.id, g3.id, g1.id]) {
    h.clock.advanceSeconds(10);
    const card = byId.get(id)!;
    const obsRes = await post(initial, [sample({ ...initial, cards: [card] }, { activeMs: 5000 })], "seen24h");
    expect(obsRes.status).toBe(200);
  }
  const db = h.db.sqlite;
  expect(db.prepare("SELECT count(*) AS n FROM release_view_dedupe").get()).toEqual({ n: 3 });
  expect(db.prepare("SELECT release_id, view_count FROM releases ORDER BY release_id").all()).toEqual([
    { release_id: g1.id, view_count: 1 },
    { release_id: g2.id, view_count: 1 },
    { release_id: g3.id, view_count: 1 },
  ]);
  const originalSeenAt = db.prepare("SELECT project_identity, seen_at FROM play_sessions ORDER BY project_identity").all();

  // Plain unseen API call still preserves the unseen-first contract and returns empty once all are seen.
  expect((await parsePage(await fetchDesktop())).cards).toEqual([]);

  // /play SSR with the same 24h cookie automatically falls back to playable cards in fixed slate order instead of empty.
  const ssrRes = await h.fetch(portal + "/play?profile=desktop_pointer", {
    headers: { cookie: "__Host-pm_play=seen24h" },
  });
  expect(ssrRes.status).toBe(200);
  const ssrHtml = await ssrRes.text();
  expect(ssrHtml).toContain(`data-include-seen="1"`);
  expect(ssrHtml).toContain(g1.id + ".webp");
  expect(ssrHtml).not.toContain("No more games for this device.");
  const embeddedMatch = ssrHtml.match(/<script type="application\/json" id="voxa-play-initial-feed"[^>]*>([^<]+)<\/script>/);
  expect(embeddedMatch).not.toBeNull();
  const ssrPage = PlayFeedPageSchema.parse(JSON.parse(embeddedMatch![1]!));
  expect(ssrPage.cards.map(c => c.releaseId)).toEqual([g1.id, g2.id, g3.id]);

  // Explicit includeSeen=1 keeps fixed slate order; afterProject stably rotates the active project to the tail.
  const recycled = await parsePage(await fetchDesktop("&includeSeen=1"));
  expect(recycled.cards.map(c => c.releaseId)).toEqual([g1.id, g2.id, g3.id]);
  expect(recycled.cards[0]!.candidateId).not.toBe(byId.get(g1.id)!.candidateId);
  expect(recycled.cards[0]!.ticket.startsWith("r1.")).toBe(true);

  const rotated = await parsePage(await fetchDesktop("&includeSeen=1&afterProject=project1"));
  expect(rotated.cards.map(c => c.releaseId)).toEqual([g2.id, g3.id, g1.id]);

  // Strict query validation and cryptographic filterHash cursor binding for includeSeen & afterProject.
  for (const invalid of [
    "&includeSeen=2",
    "&includeSeen=true",
    "&afterProject=project2",
    "&includeSeen=0&afterProject=project2",
    "&includeSeen=1&afterProject=bad!project",
  ]) {
    expect((await fetchDesktop(invalid)).status).toBe(400);
  }
  const paged1 = await parsePage(await fetchDesktop("&limit=1&includeSeen=1"));
  expect(paged1.cards.map(c => c.releaseId)).toEqual([g1.id]);
  expect(paged1.nextCursor).toBeTruthy();
  for (const tampered of [
    "&limit=1&cursor=" + paged1.nextCursor,
    "&limit=1&includeSeen=0&cursor=" + paged1.nextCursor,
    "&limit=1&includeSeen=1&afterProject=project1&cursor=" + paged1.nextCursor,
  ]) {
    expect((await fetchDesktop(tampered)).status).toBe(400);
  }
  const paged2 = await parsePage(await fetchDesktop("&limit=1&includeSeen=1&cursor=" + paged1.nextCursor));
  expect(paged2.cards.map(c => c.releaseId)).toEqual([g2.id]);
  const paged3 = await parsePage(await fetchDesktop("&limit=1&includeSeen=1&cursor=" + paged2.nextCursor));
  expect(paged3.cards.map(c => c.releaseId)).toEqual([g3.id]);
  expect(paged3.nextCursor).toBeNull();

  // Replaying recycled cards never inflates release_view_dedupe, view_count, total_view_count, or seen_at.
  h.clock.advanceSeconds(10);
  const replayObsSeq1 = recycled.cards.map(card =>
    sample({ ...recycled, cards: [card] }, { seq: 1, activeMs: 6000 }),
  );
  const replayObsSeq2 = recycled.cards.map(card =>
    sample({ ...recycled, cards: [card] }, { seq: 2, activeMs: 8000 }),
  );
  expect(await (await post(recycled, replayObsSeq1, "seen24h")).json()).toMatchObject({ data: { accepted: 0, views: 0 } });
  expect(await (await post(recycled, replayObsSeq2, "seen24h")).json()).toMatchObject({ data: { accepted: 3, views: 0 } });
  expect(db.prepare("SELECT count(*) AS n FROM release_view_dedupe").get()).toEqual({ n: 3 });
  expect(db.prepare("SELECT release_id, view_count FROM releases ORDER BY release_id").all()).toEqual([
    { release_id: g1.id, view_count: 1 },
    { release_id: g2.id, view_count: 1 },
    { release_id: g3.id, view_count: 1 },
  ]);
  expect(db.prepare("SELECT project_id, total_view_count FROM projects ORDER BY project_id").all()).toEqual([
    { project_id: "project1", total_view_count: 1 },
    { project_id: "project2", total_view_count: 1 },
    { project_id: "project3", total_view_count: 1 },
  ]);
  expect(db.prepare("SELECT project_identity, seen_at FROM play_sessions ORDER BY project_identity").all()).toEqual(originalSeenAt);
});

it("keeps 2-page recycled pagination stable without dropping card #9 when page 1 is observed mid-pass", async () => {
  const desktopManifest = {
    inputCapabilities: [{ devices: ["keyboard" as const, "pointer" as const], touchPoints: 0, gestures: [] }],
  };
  const seeded: string[] = [];
  for (let i = 1; i <= 10; i += 1) {
    seeded.push((await seed(h, i, { device: "desktop_pointer", manifest: desktopManifest })).id);
  }
  const fetchDesktop = (query: string) =>
    h.fetch(api + "/feed?profile=desktop_pointer&sessionId=stable10" + query);
  const parsePage = async (res: Response) => {
    expect(res.status).toBe(200);
    return PlayFeedPageSchema.parse((await res.json() as { data: unknown }).data);
  };

  // Page 1 of recycled pass with afterProject=project10 returns cards 1..8.
  const page1 = await parsePage(await fetchDesktop("&includeSeen=1&afterProject=project10&limit=8"));
  expect(page1.cards.map(c => c.releaseId)).toEqual(seeded.slice(0, 8));
  expect(page1.nextCursor).toBeTruthy();

  // Mutate play_sessions by observing card #1 between page 1 and page 2.
  h.clock.advanceSeconds(5);
  expect((await post(page1, [sample({ ...page1, cards: [page1.cards[0]!] }, { activeMs: 5000 })], "stable10")).status).toBe(200);

  // Page 2 MUST still return [card #9, card #10] with zero duplicates and zero dropped cards!
  const page2 = await parsePage(await fetchDesktop("&includeSeen=1&afterProject=project10&limit=8&cursor=" + page1.nextCursor));
  expect(page2.cards.map(c => c.releaseId)).toEqual(seeded.slice(8, 10));
  expect(page2.nextCursor).toBeNull();
});

it("counts a first valid play on pass 2 when monotonic seq advances, and never double-counts on pass 3", async () => {
  const desktopManifest = {
    inputCapabilities: [{ devices: ["keyboard" as const, "pointer" as const], touchPoints: 0, gestures: [] }],
  };
  const g1 = await seed(h, 1, { device: "desktop_pointer", manifest: desktopManifest });
  const fetchDesktop = (query = "") =>
    h.fetch(api + "/feed?profile=desktop_pointer&sessionId=seqpromo" + query);
  const parsePage = async (res: Response) =>
    PlayFeedPageSchema.parse((await res.json() as { data: unknown }).data);

  // Pass 1: impression only (seq=1, activeMs=0 -> 0 views); unseen card omits seqFloor.
  const pass1 = await parsePage(await fetchDesktop());
  expect(pass1.cards[0]).not.toHaveProperty("seqFloor");
  h.clock.advanceSeconds(2);
  expect(await (await post(pass1, [sample(pass1, { seq: 1, activeMs: 0 })], "seqpromo")).json())
    .toMatchObject({ data: { accepted: 1, views: 0 } });
  expect(h.db.sqlite.prepare("SELECT view_count FROM releases WHERE release_id=?").get(g1.id)).toEqual({ view_count: 0 });

  // Pass 2 (recycled): server advertises seqFloor=1 so even a fresh tab with empty storage emits seq=2!
  const pass2 = await parsePage(await fetchDesktop("&includeSeen=1"));
  expect(pass2.cards[0]!.seqFloor).toBe(1);
  h.clock.advanceSeconds(6);
  expect(await (await post(pass2, [sample(pass2, { seq: 2, activeMs: 5000 })], "seqpromo")).json())
    .toMatchObject({ data: { accepted: 1, views: 1 } });
  expect(h.db.sqlite.prepare("SELECT view_count FROM releases WHERE release_id=?").get(g1.id)).toEqual({ view_count: 1 });
  expect(h.db.sqlite.prepare("SELECT count(*) AS n FROM release_view_dedupe").get()).toEqual({ n: 1 });

  // Pass 3 (recycled again): server advertises seqFloor=2; user plays 6s with seq=3 -> accepted, 0 extra views!
  const pass3 = await parsePage(await fetchDesktop("&includeSeen=1"));
  expect(pass3.cards[0]!.seqFloor).toBe(2);
  h.clock.advanceSeconds(7);
  expect(await (await post(pass3, [sample(pass3, { seq: 3, activeMs: 6000 })], "seqpromo")).json())
    .toMatchObject({ data: { accepted: 1, views: 0 } });
  expect(h.db.sqlite.prepare("SELECT view_count FROM releases WHERE release_id=?").get(g1.id)).toEqual({ view_count: 1 });
  expect(h.db.sqlite.prepare("SELECT count(*) AS n FROM release_view_dedupe").get()).toEqual({ n: 1 });
});

it("keeps /play SSR and includeSeen=1 cleanly empty when the catalog has zero eligible games", async () => {
  const ssrRes = await h.fetch(portal + "/play?profile=desktop_pointer");
  expect(ssrRes.status).toBe(200);
  const ssrHtml = await ssrRes.text();
  expect(ssrHtml).toContain("No more games for this device.");
  expect(ssrHtml).not.toContain(`data-include-seen="1"`);

  const apiRes = await h.fetch(api + "/feed?profile=desktop_pointer&includeSeen=1&sessionId=emptytest");
  expect(apiRes.status).toBe(200);
  const recycled = PlayFeedPageSchema.parse((await apiRes.json() as { data: unknown }).data);
  expect(recycled.cards).toEqual([]);
  expect(recycled.nextCursor).toBeNull();
});


it("seeds only verified public shares for both the fixed release and stable project", async () => {
  const { id } = await seed(h, 1, { project: "direct-play" });
  for (const path of ["/g/" + id, "/p/direct-play"]) {
    const html = await (await h.fetch(portal + path)).text();
    expect(html).toContain('data-src="https://g-' + id);
    expect(html).toContain("<noscript>");
    expect(html).toContain('href="?plain=1"');
    expect(html).toContain('aria-live="polite"');
    const plain = await (await h.fetch(portal + path + "?plain=1")).text();
    expect(plain).not.toContain("data-src=");
    expect(plain).toContain('src="https://g-' + id);
  }
  await h.bucket.delete(releaseFileKey(id, "index.html"));
  expect(await (await h.fetch(portal + "/g/" + id)).text()).not.toContain("data-src=");
});

it("signals expired presentations without exposing game markup and refreshes only an intact release", async () => {
  const { id } = await seed(h, 1);
  await seed(h, 2);
  const first = await page();
  const { ticket, candidateId, projectIdentity, deviceProfile, artifactDigest } = first.cards[0]!;
  const query = new URLSearchParams({ profile: deviceProfile, ticket, candidateId, projectIdentity,
    artifactDigest, batchId:first.batchId, mountId:"mount1", generation:"4", challenge:"x".repeat(32) });
  h.clock.advanceSeconds(900);
  const rejected = await h.fetch(portal + "/play/mount/" + id + "?" + query, {
    headers: { cookie: "__Host-pm_play=test" },
  });
  expect(rejected.status).toBe(503);
  expect(rejected.headers.get("cache-control")).toBe("no-store");
  const html = await rejected.text();
  expect(html).not.toContain(ticket);
  expect(html).not.toContain("<iframe");
  const error = html.match(/data-error="([^"]+)"/)![1]!.replaceAll("&quot;", '"');
  const parent = { postMessage: vi.fn() };
  runInNewContext(await (await h.fetch(api + "/mount.js?v=2")).text(), {
    window:{}, parent, location:{origin:portal},
    document:{currentScript:{dataset:{error}}, getElementById:()=>null},
  });
  expect(parent.postMessage).toHaveBeenCalledWith({
    kind:"voxa:play:mount-ack", mountId:"mount1", generation:4, releaseId:id,
    artifactDigest, challenge:"x".repeat(32), status:"error", code:"MOUNT_UNAVAILABLE",
  }, portal);
  const negotiated = await h.fetch(portal + "/play/mount/" + id + "?" + query + "&relay=2", {
    headers: { cookie: "__Host-pm_play=test" },
  });
  expect(negotiated.status).toBe(200);
  expect(await negotiated.text()).toEqual(html);
  const refresh = "&includeSeen=1&refreshReleaseId=" + id;
  const updated = await page(refresh);
  expect(updated.cards.map(c => c.releaseId)).toEqual([id]);
  expect(updated.cards[0]!.ticket).not.toBe(ticket);
  expect((await resource(portal + "/play/mount/" + id, updated)).status).toBe(200);
  await h.bucket.delete(releaseFileKey(id, "index.html"));
  expect((await page(refresh)).cards).toEqual([]);
});
