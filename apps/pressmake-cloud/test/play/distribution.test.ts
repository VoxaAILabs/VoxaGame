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
  const { data } = await (await h.fetch(api + "/releases/" + game.id + "/manifest")).json() as { data: unknown };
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
  const response = await h.fetch(portal + "/play");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("set-cookie")).toContain("__Host-pm_play=");
  const html = await response.text();
  expect(html).toContain('rel="preload" as="image"');
  expect(html).toContain(id + ".webp");
  expect(html).not.toMatch(/<iframe|<script>/);
  expect(await (await h.fetch(api + "/releases/" + id + "/manifest")).json()).toEqual({ ok: true, data: manifest });
  const mount = await h.fetch(portal + "/play/mount/" + id);
  expect(mount.status).toBe(200);
  const csp = mount.headers.get("content-security-policy")!;
  expect(csp.split("; ")).toContain("frame-src " + origin);
  expect(csp).not.toContain("*");
  expect(csp).toContain("frame-ancestors 'self'");
  const markup = await mount.text();
  expect(markup.match(/<iframe/g)).toHaveLength(1);
  expect(markup).toContain('sandbox="allow-scripts allow-same-origin"');
  expect(markup).toContain('src="/api/v1/play/mount.js"');
  const script = await (await h.fetch(api + "/mount.js")).text();
  const child = { postMessage: vi.fn() };
  const parent = { postMessage: vi.fn() };
  const config = JSON.parse(markup.match(/data-config="([^"]+)"/)![1]!.replaceAll("&quot;", '"'));
  const declarations = markup.match(/data-declarations="([^"]+)"/)![1]!.replaceAll("&quot;", '"');
  const frame = { contentWindow: child, style: {}, dataset: { origin, src: origin, config: JSON.stringify(config), declarations } };
  const listeners = new Map<string, (event: unknown) => void>();
  runInNewContext(script, {
    parent, window: {}, location: { origin: portal }, innerWidth: 390, innerHeight: 844, TextEncoder,
    document: { getElementById: () => frame },
    addEventListener: listeners.set.bind(listeners), removeEventListener: listeners.delete.bind(listeners),
  });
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
