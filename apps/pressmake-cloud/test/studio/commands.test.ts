import { afterEach, beforeEach, expect, it } from "vitest";
import { StudioProjectSchema, StudioRevisionSchema } from "@pressmake/cloud-contract";
import { failureFixtures, studioStarts } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { claim, commit, heartbeat, reclaimExpired, restoreInputs } from "../../src/studio/index.js";
import { StudioProgressSchema } from "../../src/studio/wire.js";
import { api, context, data, harness, owner, portal, queued, source, template, viewer } from "./harness.js";

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {h = await harness();});
afterEach(() => {
  expect(h.db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  h.close();
});

it("authenticates before commands and serves only the deployed creation shell", async () => {
  expect((await h.fetch(portal + "/api/v1/studio/forks", {method: "POST"})).status).toBe(401);
  expect((await h.fetch(portal + "/create")).status).toBe(503);
  await h.bucket.put("studio/portal/index.html", "<main>Studio</main>");
  const page = await h.fetch(portal + "/create?remix=ignored");
  expect(page.headers.get("content-security-policy")).toContain("frame-src https://*.preview.example");
  expect(await page.text()).toBe("<main>Studio</main>");
  expect((await api(h, "/projects", studioStarts[0], owner, {headers: {origin: "https://other.example"}})).status).toBe(403);
});

it("creates one immutable root and command under simultaneous retries, preserving the complete brief", async () => {
  const input = {...studioStarts[0], prompt: "  Make the fox jump.\nKeep the tower.  ", constraints: ["No audio."],
    modelChoice: {mode: "explicit", provider: "codex", model: "studio", effort: "high"}};
  const [j, retry] = await Promise.all([queued(h, input), queued(h, input)]);
  expect(j).toEqual(retry);
  const root = StudioRevisionSchema.parse(await data(api(h, "/projects/" + j.projectId + "/revisions/1")));
  expect(root.parentRevision).toBeNull();
  expect(root.sourceManifestDigest).not.toBe(root.briefDigest);
  const p = StudioProjectSchema.parse(await data(api(h, "/projects/" + j.projectId)));
  expect(p).toMatchObject({currentRevision: 1, bestRevision: null, revisionCount: 1, source: null});
  const lease = await claim(context(h), j.jobId, "worker");
  expect(await restoreInputs(context(h), lease)).toMatchObject({brief: input.prompt, constraints: input.constraints,
    command: input});
  expect((await queued(h, input)).jobId).toBe(j.jobId);
  const conflict = await api(h, "/projects", {...input, prompt: "Other"});
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({error: {code: "COMMAND_CONFLICT"}});
  expect((await queued(h, input, viewer)).projectId).not.toBe(j.projectId);
  expect(await data(api(h, "/projects"))).toHaveLength(1);
  expect(() => h.db.sqlite.exec("UPDATE studio_revisions SET brief_digest='forged'")).toThrow(/append-only/);
});

it("rejects project, revision, command, events and cancellation across owners", async () => {
  const {j} = await template(h);
  const path = "/projects/" + j.projectId;
  for (const key of [path, path + "/revisions/1", "/jobs/" + j.jobId, "/jobs/" + j.jobId + "/events"]) {
    expect((await api(h, key, undefined, viewer)).status).toBe(404);
  }
  expect((await api(h, "/jobs/" + j.jobId + "/cancel", {commandId: "cancel"}, viewer)).status).toBe(404);
  expect((await api(h, path + "/commands", {commandId: "steal", baseRevision: 1,
    change: {kind: "keep", revision: 1}}, viewer)).status).toBe(404);
  expect((await api(h, "/projects", {...studioStarts[0], sourceManifestDigest: failureFixtures.crossTenant.digest},
    viewer)).status).toBe(400);
  await expect(claim(context(h, viewer), j.jobId, "attacker")).rejects.toMatchObject({status: 404});
});

it("reclaims an expired lease and fences the former generation even with the same worker identity", async () => {
  const ctx = context(h);
  const j = await queued(h);
  const stale = await claim(ctx, j.jobId, "runner1");
  await heartbeat(ctx, stale, {stage: "draft", checkpoint: {turn: 4}});
  await expect(reclaimExpired(ctx, j.jobId)).rejects.toMatchObject({code: "STALE_LEASE"});
  h.clock.advanceSeconds(61);
  await expect(heartbeat(ctx, stale)).rejects.toMatchObject({code: "STALE_LEASE"});
  await reclaimExpired(ctx, j.jobId);
  const fresh = await claim(ctx, j.jobId, stale.leaseOwner);
  expect(fresh.generation).toBeGreaterThan(stale.generation);
  expect((await restoreInputs(ctx, fresh)).checkpoint).toEqual({turn: 4});
  await expect(commit(ctx, stale, {source: await source(), keep: true})).rejects.toMatchObject({code: "STALE_LEASE"});
  await expect(heartbeat(ctx, stale)).rejects.toMatchObject({code: "STALE_LEASE"});
  const path = "/projects/" + j.projectId;
  expect(await data(api(h, path))).toMatchObject({currentRevision: 1, bestRevision: null});
  await commit(ctx, fresh, {source: await source(), keep: true});
  expect(await data(api(h, path))).toMatchObject({currentRevision: 2, bestRevision: 2});
  const root = await data(api(h, path + "/revisions/1"));
  const restored = await data(api(h, path + "/commands", {commandId: "restore", baseRevision: 2,
    change: {kind: "restore", revision: 1}}));
  expect(restored.status).toBe("succeeded");
  expect(await data(api(h, path + "/revisions/3"))).toMatchObject({
    parentRevision: 2, sourceManifestDigest: root.sourceManifestDigest});
  expect(await data(api(h, path + "/revisions/1"))).toEqual(root);
  await data(api(h, path + "/commands", {commandId: "keep", baseRevision: 3, change: {kind: "keep", revision: 1}}));
  expect(await data(api(h, path))).toMatchObject({currentRevision: 3, bestRevision: 1});
});

it("rejects competing jobs on one base and rolls back a cancellation during sealing", async () => {
  const ctx = context(h);
  const j = await queued(h);
  const path = "/projects/" + j.projectId;
  await data(api(h, "/jobs/" + j.jobId + "/cancel", {commandId: "cancel1"}));
  const {jobs, baseRevision} = failureFixtures.writeConflict;
  const writers = await Promise.all(jobs.map(commandId => api(h, "/commands",
    {projectId: j.projectId, baseRevision, commandId, change: {kind: "prompt", prompt: "More speed."}})));
  expect(writers.map(w => w.status).sort()).toEqual([200, 409]);
  const winner = await data(Promise.resolve(writers.find(w => w.ok)!));
  const lease = await claim(ctx, winner.jobId, "r");
  const src = await source();
  let cancelled = false;
  await expect(commit(ctx, lease, {source: {...src, async read(name) {
    if (!cancelled) {
      cancelled = true;
      await data(api(h, "/jobs/" + winner.jobId + "/cancel", {commandId: "cancel2"}));
    }
    return src.read(name);
  }}, keep: true})).rejects.toMatchObject({code: "STALE_LEASE"});
  expect(await data(api(h, path))).toMatchObject({currentRevision: 1, bestRevision: null, writerJobId: null});
  expect((await api(h, path + "/revisions/2")).status).toBe(404);
});

it("resumes a bounded SSE page and resets gaps with an authoritative HTTP snapshot", async () => {
  const ctx = context(h);
  const j = await queued(h);
  const path = "/jobs/" + j.jobId;
  const lease = await claim(ctx, j.jobId, "r");
  await heartbeat(ctx, lease, {stage: "editing"});
  const first = await api(h, path + "/events?afterSeq=1");
  expect(first.headers.get("content-type")).toContain("text/event-stream");
  const text = await first.text();
  expect(text.match(/id: \d+/g)).toEqual(["id: 2", "id: 3"]);
  for (const line of text.split("\n").filter(s => s.startsWith("data: "))) {
    expect(StudioProgressSchema.parse(JSON.parse(line.slice(6))).type).toBe("event");
  }
  const resume = await api(h, path + "/events?afterSeq=0", undefined, owner, {headers: {"Last-Event-ID": "2"}});
  expect((await resume.text()).match(/id: \d+/g)).toEqual(["id: 3"]);
  h.db.sqlite.exec("DELETE FROM studio_events");
  const snapshot = await data(api(h, path + "/events?afterSeq=1"));
  expect(snapshot).toMatchObject({type: "snapshot", data: {seq: 3, stage: "editing", revision: 1}});
  await commit(ctx, lease, {source: await source()});
  expect(await (await api(h, path + "/events?afterSeq=3")).text()).toContain("id: 4");
  h.db.sqlite.exec("DELETE FROM studio_events");
  expect(await data(api(h, path + "/snapshot"))).toMatchObject({data: {seq: 4, revision: 2, status: "succeeded"}});
});

it("exposes only recognized Studio text providers on the creation shell", async () => {
  await h.bucket.put("studio/portal/index.html", '<main id="app"></main>');
  const page = async () => (await h.fetch(portal + "/create")).text();
  expect(await page()).toContain('data-studio-providers="deepseek,gemini,codex,claude"');
  Object.assign(h.env, { STUDIO_ENABLED_PROVIDERS: 'codex, deepseek,unknown",deepseek' });
  const restricted = await page();
  expect(restricted).toContain('data-studio-providers="deepseek,codex"');
  expect(restricted).not.toContain("unknown");
});
