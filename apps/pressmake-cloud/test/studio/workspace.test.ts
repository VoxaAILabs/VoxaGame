import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  EnvelopeSchema, MeSchema, PageSchema, STUDIO_V2_ACCEPT, StudioProjectSchema, SummarySchema, WorkspaceSchema,
} from "@pressmake/cloud-contract";
import { studioStarts } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { createTestCloudHarness } from "../../src/test-harness/in-memory-bindings.js";
import { sha256Hex } from "../../src/auth/pkce.js";
import { resolveCloudConfig } from "../../src/env.js";
import { beginSubmission, claim, commit, handleCreatePortal, heartbeat, openAccount, reconcile, reserve, restoreInputs, sealCatalogSource } from "../../src/studio/index.js";
import { api, context, data, harness, owner, portal, queued, sealed, source, template, viewer } from "./harness.js";

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {h = await harness();});
afterEach(() => {
  expect(h.db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  h.close();
});
const headers = {accept: STUDIO_V2_ACCEPT};
const get = (path: string, user = String(owner)) => api(h, path, undefined, user, {headers});
const patch = (path: string, input: unknown, user = String(owner)) => api(h, path, input, user, {method: "PATCH"});
const remove = (path: string, user = String(owner)) => api(h, path, undefined, user, {method: "DELETE"});

it("reads unchanged v1 rows on both sides of 0008 and never invents old messages", async () => {
  h.close();
  h = createTestCloudHarness({throughMigration: "0007_studio_and_play.sql", envOverrides: {STUDIO_ENABLED: "1"}});
  const sql = h.db.sqlite;
  const now = h.clock.now().toISOString();
  sql.prepare("INSERT INTO users(id,handle,display_name,created_at,updated_at) VALUES (?,?,?,?,?)")
    .run(owner, owner, owner, now, now);
  sql.prepare("INSERT INTO sessions(token_hash,user_id,session_type,expires_at,created_at,last_seen_at) VALUES (?,?,'desktop','2099-01-01T00:00:00Z',?,?)")
    .run(await sha256Hex(owner), owner, now, now);
  sql.prepare("INSERT INTO studio_projects(project_id,owner_id,engine,created_at,updated_at) VALUES ('legacy',?,'phaser-2d',?,?)")
    .run(owner, now, now);
  const v1 = StudioProjectSchema.parse(await data(api(h, "/projects/legacy")));
  expect(await data(api(h, "/projects"))).toEqual([v1]);
  sql.exec(readFileSync(new URL("../../migrations/0008_studio_project_workspace.sql", import.meta.url), "utf8"));
  expect(await data(api(h, "/projects/legacy"))).toEqual(v1);
  expect(await data(api(h, "/projects"))).toEqual([v1]);
  expect(sql.prepare("SELECT title FROM studio_projects").get()?.title).toBeNull();
  expect(WorkspaceSchema.parse(await data(get("/projects/legacy")))).toMatchObject({
    messages: {items: []}, project: {metadataVersion: 0}, activeJob: null, best: null,
  });
});

it("allows anonymous me with a safe login target, then projects only the user's balances", async () => {
  const read = (value: string) => h.fetch(portal + "/api/v1/studio/me?return_to=" + encodeURIComponent(value));
  const r = await read("/create?template=pixel-dash&prompt=secret&key=value#fragment");
  expect(r.headers.get("cache-control")).toBe("private, no-store");
  expect(r.headers.get("vary")).toBe("Accept, Cookie, Authorization");
  expect(EnvelopeSchema(MeSchema).parse(await r.json())).toMatchObject({ok: true, data: {
    authenticated: false, user: null, balances: [],
    loginUrl: "/api/v1/auth/github/start?intent=web&return_to=" + encodeURIComponent("/create?template=pixel-dash"),
  }});
  for (const value of ["//other.test", "/create/preview/mount_foo/1", "/create/a%2fb", "/create/../private"])
    expect((await data(read(value))).loginUrl).toMatch(/return_to=%2Fcreate$/);
  await openAccount(context(h), "tokens", 0);
  await openAccount(context(h), "image", 3);
  await openAccount(context(h, viewer), "tokens", 9);
  expect(MeSchema.parse(await data(api(h, "/me")))).toEqual({authenticated: true,
    user: {id: owner, handle: owner, displayName: owner, avatarUrl: null},
    balances: [{unit: "image", available: 3, reserved: 0}, {unit: "tokens", available: 0, reserved: 0}]});
  h.db.sqlite.prepare("UPDATE users SET suspended_at=? WHERE id=?").run(h.clock.now().toISOString(), owner);
  expect((await api(h, "/me")).status).toBe(403);
});

it("paginates tied timestamps, validates cursors and separates metadata CAS from the writer", async () => {
  const jobs = await Promise.all(["a", "b", "c"].map(commandId => queued(h, {...studioStarts[0], commandId})));
  const first = PageSchema(SummarySchema).parse(await data(get("/projects?limit=2")));
  expect(first.items).toHaveLength(2);
  const last = await data(get("/projects?cursor=" + first.nextCursor));
  expect([...first.items, ...last.items].map(p => p.projectId)).toEqual(jobs.map(j => j.projectId).sort());
  expect(last.nextCursor).toBeNull();
  for (const q of ["limit=0", "limit=51", "limit=1&limit=2", "cursor=", "cursor=invalid", "ownerId=other"])
    expect((await get("/projects?" + q)).status).toBe(400);
  const p = first.items[0]!;
  const path = "/projects/" + p.projectId;
  const lease = await claim(context(h), jobs.find(j => j.projectId === p.projectId)!.jobId, "runner");
  h.clock.advanceSeconds(2);
  expect(await data(patch(path, {op: "opened"}))).toEqual({...p, activeJobStatus: "running"});
  const rename = {op: "rename", title: "  My Game  ", ifMetadataVersion: 0};
  expect((await patch(path, rename, viewer)).status).toBe(404);
  expect(await data(patch(path, rename))).toMatchObject({title: "My Game", metadataVersion: 1});
  expect((await patch(path, rename)).status).toBe(409);
  expect((await patch(path, {...rename, title: "a\nb"})).status).toBe(400);
  await heartbeat(context(h), lease);
  const w = WorkspaceSchema.parse(await data(get(path)));
  expect(w.project.lastOpenedAt).toBe(h.clock.now().toISOString());
  expect(w.activeJob).toMatchObject({jobId: lease.jobId, status: "running"});
  expect((await get(path, viewer)).status).toBe(404);
});

it("keeps the full private prompt, paginates messages and revisions, and restores to a new build", async () => {
  const prompt = "a".repeat(16383) + "\u{1f680}".repeat(80);
  const j = await queued(h, {...studioStarts[0], prompt});
  const path = "/projects/" + j.projectId;
  const ctx = context(h);
  const lease = await claim(ctx, j.jobId, "author");
  expect((await restoreInputs(ctx, lease)).brief).toBe(prompt);
  await commit(ctx, lease, {source: await source(), keep: true});
  expect(await data(api(h, "/projects/" + lease.projectId))).toMatchObject({bestRevision: null});
  await data(api(h, "/projects/" + lease.projectId + "/commands", {commandId: "explicitKeep", baseRevision: 2,
    change: {kind: "keep", revision: 2}}));
  const w = WorkspaceSchema.parse(await data(get(path)));
  expect(w.messages.items[0]).toMatchObject({body: "a".repeat(16383), meta: {args: {truncated: true}}});
  expect(w.messages.items[1]?.meta).toMatchObject({beforeRevision: 1, afterRevision: 2,
    files: expect.arrayContaining([{op: "edit", path: "src/main.ts"}])});
  expect(w.best?.revision).toBe(2);
  for (let revision = 2; revision < 23; revision++) {
    await data(api(h, path + "/commands", {commandId: "r" + revision, baseRevision: revision, change: {kind: "restore", revision: 1}}));
  }
  const add = h.db.sqlite.prepare(`INSERT INTO studio_messages(project_id,revision,kind,body,dedupe_key,created_at)
    VALUES (?,1,'milestone','Milestone',?,?)`);
  for (let i = 0; i < 41; i++) add.run(j.projectId, "m" + i, h.clock.now().toISOString());
  const latest = WorkspaceSchema.parse(await data(get(path)));
  expect(latest.messages.items.map(m => m.messageId)).toEqual(Array.from({length: 40}, (_, i) => i + 5));
  expect(latest.revisions.items).toHaveLength(20);
  const older = WorkspaceSchema.parse(await data(get(path + "?beforeMessageId=" + latest.messages.nextCursor +
    "&beforeRevision=" + latest.revisions.nextCursor)));
  expect(older.messages.items).toHaveLength(4);
  expect(older.revisions.items.map(r => r.revision)).toEqual([3, 2, 1]);
  expect(older.best).toEqual(w.best);
  expect(await data(patch(path, {op: "keep", revision: 1, commandId: "keep", baseRevision: 23})))
    .toMatchObject({bestRevision: 1});
  const restore = {op: "restore", revision: 1, commandId: "restore", baseRevision: 23};
  const pending = await data(patch(path, restore));
  expect(pending).toMatchObject({project: {currentRevision: 24, activeJobStatus: "queued"}});
  expect(await data(patch(path, restore))).toEqual(pending);
});

it("archives atomically with multiple grants and an active writer, fencing all further access", async () => {
  const {j, lease, src} = await template(h);
  const path = "/projects/" + j.projectId;
  const b = await sealed(h, lease, src);
  const issue = () => api(h, "/builds/" + b.buildId + "/preview", {});
  const grants = await Promise.all([data(issue()), data(issue())]);
  const w = WorkspaceSchema.parse(await data(get(path)));
  expect(w.preview).toMatchObject({revision: 1, buildId: b.buildId});
  expect(JSON.stringify(w)).not.toContain(grants[0].mount.identity.mountId);
  expect((await remove(path, viewer)).status).toBe(404);
  expect(await data(remove(path))).toEqual({archived: true, cancelledJobId: j.jobId});
  expect(await data(remove(path))).toEqual({archived: true, cancelledJobId: j.jobId});
  expect(h.db.sqlite.prepare("SELECT status,lease_owner,generation FROM studio_jobs").get())
    .toMatchObject({status: "cancelled", lease_owner: null, generation: lease.generation + 1});
  expect(h.db.sqlite.prepare("SELECT * FROM studio_preview_grants WHERE revoked_at IS NULL").all()).toEqual([]);
  for (const g of grants) expect((await h.fetch(g.url)).status).toBe(404);
  for (const request of [get(path), api(h, path), issue(), api(h, "/jobs/" + j.jobId + "/events"),
    patch(path, {op: "opened"}), api(h, path + "/commands", {commandId: "edit", baseRevision: 1, change: {kind: "build"}})])
    expect((await request).status).toBe(404);
  expect(await data(get("/projects"))).toEqual({items: [], nextCursor: null});
  expect(await data(api(h, "/projects"))).toEqual([]);
  await expect(heartbeat(context(h), lease)).rejects.toMatchObject({code: "STALE_LEASE"});
});

it("injects the trusted shell outside the app root while preserving HEAD, CSP and configuration", async () => {
  const url = new URL(portal + "/create/project_1");
  const page = (method: string) => handleCreatePortal({
    ...context(h), url, request: new Request(url, {method}), config: resolveCloudConfig(h.env),
    cache: h.cache, waitUntil: () => {}, authenticate: async () => ({kind: "unauthenticated", hadCookie: false, hadBearer: false}),
  }, "<nav>Studio</nav>");
  expect((await page("GET")).status).toBe(503);
  await h.bucket.put("studio/portal/index.html", '<body><main id="app"></main></body>');
  const head = await page("HEAD");
  expect(await head.text()).toEqual("");
  const response = await page("GET");
  expect(response.headers.get("content-security-policy")).toEqual(head.headers.get("content-security-policy"));
  const html = await response.text();
  expect(html).toContain('<nav>Studio</nav><main id="app" data-studio="1"');
  expect(html).toContain('data-preview-domain="preview.example"');
});

it("settles a submitted operation after archive exactly once without reactivating the writer", async () => {
  const ctx = context(h);
  const j = await queued(h);
  const lease = await claim(ctx, j.jobId, "runner");
  const {accountId} = await openAccount(ctx, "tokens", 100);
  const request = {operationId: "billing", accountId, provider: "gemini" as const, model: "cloud",
    effort: "high", requestDigest: "a".repeat(64), reserved: 40};
  await reserve(ctx, lease, request);
  await beginSubmission(ctx, lease, request.operationId);
  await data(remove("/projects/" + j.projectId));
  expect(h.db.sqlite.prepare("SELECT status FROM studio_operations").get()?.status).toBe("reconciling");
  for (let i = 0; i < 2; i++) await reconcile(ctx, request.operationId, {actual: 21, receiptDigest: "d".repeat(64)});
  expect(await data(api(h, "/accounts/" + accountId))).toMatchObject({available: 79, reserved: 0});
  expect(h.db.sqlite.prepare("SELECT * FROM studio_ledger WHERE kind='settle'").all()).toHaveLength(1);
  expect(h.db.sqlite.prepare("SELECT status FROM studio_jobs").get()?.status).toBe("cancelled");
});

it("rejects replacement, cross-project references and oversized message bodies in SQLite", async () => {
  const j = await queued(h);
  const other = await queued(h, {...studioStarts[0], commandId: "other"});
  const db = h.db.sqlite;
  expect(() => db.exec("UPDATE studio_messages SET body='changed'")).toThrow(/append-only/);
  expect(() => db.exec("DELETE FROM studio_messages")).toThrow(/append-only/);
  const insert = db.prepare(`INSERT OR REPLACE INTO studio_messages(project_id,job_id,kind,body,dedupe_key,created_at)
    VALUES (?,?,'user',?,?,?)`);
  const write = (jobId: string, body: string, key: string) => insert.run(j.projectId, jobId, body, key, h.clock.now().toISOString());
  expect(() => write(j.jobId, "changed", j.jobId + ":turn")).toThrow(/append-only/);
  expect(() => write(other.jobId, "cross", "cross")).toThrow(/FOREIGN KEY/);
  expect(() => write(j.jobId, "\u{1f680}".repeat(4097), "oversized")).toThrow(/CHECK constraint/);
});

it("assigns canonical English titles when starting official templates with an empty prompt", async () => {
  const src = await source();
  const skyport = {
    ...studioStarts[1],
    commandId: "tpl-brasswind",
    templateId: "brasswind-skyport",
    prompt: "",
  };
  await sealCatalogSource(context(h), skyport, src);
  const job = await queued(h, skyport);
  const row = h.db.sqlite.prepare("SELECT title FROM studio_projects WHERE project_id=?").get(job.projectId);
  expect(row?.title).toBe("Brasswind Skyport");
});
