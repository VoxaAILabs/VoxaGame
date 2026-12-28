import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CLOUD_LIMITS, StudioProjectSchema, StudioRevisionSchema } from "@pressmake/cloud-contract";
import { failureFixtures, studioStarts } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { claim, commit, heartbeat, reclaimExpired, restoreInputs } from "../../src/studio/index.js";
import { digest } from "../../src/studio/core.js";
import { sha256Hex } from "../../src/auth/pkce.js";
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

it("recovers a lost creation reply only in the expected active account", async () => {
  const input = studioStarts[0];
  const path = "/commands/" + input.commandId;
  const asOwner = {headers: {"x-studio-owner": owner}};
  expect((await api(h, path)).status).toBe(404);
  const j = await queued(h, input);
  const reply = await api(h, path, undefined, owner, asOwner);
  expect(reply.headers.get("cache-control")).toContain("no-store");
  expect((await reply.json() as {data: unknown}).data).toEqual({
    jobId: j.jobId, projectId: j.projectId, userId: owner, commandId: input.commandId,
  });
  expect((await api(h, path, undefined, viewer)).status).toBe(404);
  for (const endpoint of [path, "/me", "/projects", "/publish", "/projects/" + j.projectId + "/publish"]) {
    const body = [path, "/me"].includes(endpoint) ? undefined : input;
    expect((await api(h, endpoint, body, viewer, asOwner)).status).toBe(403);
  }
  expect((await api(h, path, undefined, viewer)).status).toBe(404);
  const other = await queued(h, input, viewer);
  expect(await data(api(h, path, undefined, viewer))).toEqual({
    jobId: other.jobId, projectId: other.projectId, userId: viewer, commandId: input.commandId,
  });
  expect((await api(h, "/projects/" + j.projectId, undefined, owner, {method: "DELETE"})).status).toBe(200);
  expect((await api(h, path)).status).toBe(404);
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
  expect(await data(api(h, "/projects/" + fresh.projectId))).toMatchObject({bestRevision: null});
  await data(api(h, "/projects/" + fresh.projectId + "/commands", {commandId: "explicitKeep", baseRevision: 2,
    change: {kind: "keep", revision: 2}}));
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

it("retains the exact reply checkpoint when an object read fails during reclaim", async () => {
  const j = await queued(h);
  const token = "s".repeat(40);
  Object.assign(h.env, {STUDIO_RUNNER_TOKEN: token});
  const pull = () => api(h, "/supervisor/claim", {}, token);
  const first = await data(pull());
  const checkpoint = {manifest: first.source, phase: {stage: "reply",
    reply: {tool: {name: "list_dir"}, usage: 30}}};
  const checkpointDigest = await digest(checkpoint);
  await data(api(h, "/supervisor/author", { lease: first.job, expectedCheckpoint: null,
    update: { checkpoint, checkpointDigest, status: "running" } }, token));
  h.clock.advanceSeconds(61);
  const fault = vi.spyOn(h.bucket, "get").mockRejectedValueOnce(new Error("temporary storage interruption"));
  try { expect((await pull()).ok).toBe(false); }
  finally { fault.mockRestore(); }
  expect(await data(api(h, "/jobs/" + j.jobId))).toMatchObject({status: "running", checkpointDigest});
  h.clock.advanceSeconds(61);
  const resumed = await data(pull());
  expect(resumed.job.jobId).toBe(j.jobId);
  expect(resumed.checkpoint).toEqual(checkpoint);
});

it("binds answers to a particular question even for identical text and protects legacy retries", async () => {
  const j = await queued(h);
  const token = "r".repeat(40);
  Object.assign(h.env, {STUDIO_RUNNER_TOKEN: token});
  const rpc = (action: string, payload: object) => api(h, "/supervisor/" + action, payload, token);
  const ask = async (step: number) => {
    const work = await data(rpc("claim", {}));
    const checkpoint = {step, manifest: work.source, phase: {stage: "waiting_decision", question: "Allow?"}};
    await data(rpc("author", {lease: work.job, expectedCheckpoint: work.job.checkpointDigest,
      update: {checkpoint, checkpointDigest: await digest(checkpoint), status: "waiting"}}));
    return (await data(api(h, "/projects/" + j.projectId, undefined, owner,
      {headers: {accept: "application/vnd.voxa.studio.v2+json"}}))).activeJob;
  };
  const first = await ask(1);
  const path = "/jobs/" + j.jobId + "/answer";
  const reply = {commandId: "first", answer: "No", decisionSeq: first.lastSeq};
  await data(api(h, path, reply));
  const second = await ask(2);
  expect(second.question).toBe(first.question);
  expect(second.lastSeq).toBeGreaterThan(first.lastSeq);
  expect(await data(api(h, path, reply))).toMatchObject({stage: "waiting_decision"});
  expect((await api(h, path, {...reply, decisionSeq: second.lastSeq})).status).toBe(409);
  expect((await api(h, path, {...reply, commandId: "stale", answer: "Yes"})).status).toBe(409);
  expect((await api(h, path, {commandId: "legacy", answer: "Yes"})).status).toBe(409);
  expect(h.db.sqlite.prepare("SELECT * FROM studio_messages WHERE body='Yes'").all()).toHaveLength(0);
  await data(api(h, path, {commandId: "new", answer: "Yes", decisionSeq: second.lastSeq}));
  expect((await data(rpc("claim", {}))).resume).toEqual({kind: "decision", answer: "Yes"});
});

it("answers a waiting decision once, survives a lost lease and consumes resume on save", async () => {
  const j = await queued(h);
  const token = "r".repeat(40);
  Object.assign(h.env, {STUDIO_RUNNER_TOKEN: token});
  const rpc = (action: string, payload: object) => api(h, "/supervisor/" + action, payload, token);
  const work = await data(rpc("claim", {}));
  const checkpoint = {manifest: work.source, phase: {stage: "waiting_decision", question: "Which color?"}};
  const save = (lease: object, expectedCheckpoint: string | null, update: object) =>
    rpc("author", {lease, expectedCheckpoint, update});
  const checkpointDigest = await digest(checkpoint);
  await data(save(work.job, null, {checkpoint, checkpointDigest, status: "waiting"}));
  const w = await data(api(h, "/projects/" + j.projectId, undefined, owner,
    {headers: {accept: "application/vnd.voxa.studio.v2+json"}}));
  expect(w.activeJob.question).toBe("Which color?");
  const path = "/jobs/" + j.jobId + "/answer";
  const answer = {commandId: "answer1", answer: "Blue."};
  expect((await api(h, path, answer, viewer)).status).toBe(404);
  expect((await api(h, path, {...answer, answer: "a".repeat(2001)})).status).toBe(400);
  expect(await data(api(h, path, answer))).toMatchObject({jobId: j.jobId, status: "queued"});
  expect((await api(h, path, {...answer, answer: "Red."})).status).toBe(409);
  expect((await api(h, path, {...answer, commandId: "new"})).status).toBe(409);
  const first = await data(rpc("claim", {}));
  expect(first.resume).toEqual({kind: "decision", answer: answer.answer});
  expect(first.job.checkpointDigest).toBe(checkpointDigest);
  h.clock.advanceSeconds(61);
  const fresh = await data(rpc("claim", {}));
  expect(fresh.resume).toEqual(first.resume);
  const next = {...checkpoint, phase: {stage: "editing"}};
  await data(save(fresh.job, checkpointDigest, {checkpoint: next, checkpointDigest: await digest(next)}));
  expect(await restoreInputs(context(h), fresh.job)).not.toHaveProperty("resume");
  expect(await data(api(h, path, answer))).toMatchObject({status: "running"});
  expect(h.db.sqlite.prepare("SELECT * FROM studio_messages WHERE body='Blue.'").all()).toHaveLength(1);
  await data(api(h, "/jobs/" + j.jobId + "/cancel", {commandId: "stop"}));
  expect((await api(h, path, {...answer, commandId: "another"})).status).toBe(409);
});

it("normalizes only bound repair evidence and replays without a second author", async () => {
  const j = await queued(h);
  const path = "/projects/" + j.projectId + "/commands";
  const ctx = context(h);
  const lease = await claim(ctx, j.jobId, "runner");
  const diagnostic = {kind: "tsc" as const, diagnostics: [{file: "src/main.ts", line: 1,
    col: 2, code: "TS2339", message: "Unknown property."}]};
  await commit(ctx, lease, {errorCode: "REPAIR_EXHAUSTED", diagnostic});
  const meta = JSON.parse(String(h.db.sqlite.prepare("SELECT meta_json FROM studio_messages WHERE kind='repair'").get()?.meta_json));
  const modelChoice = {mode: "explicit", provider: "codex", model: "studio", effort: "xhigh"};
  const change = {kind: "repair", diagnosticId: meta.error.diagnosticId, modelChoice};
  const input = {commandId: "fix", baseRevision: 1, change};
  expect((await api(h, path, {...input, change: {...change, prompt: "unbound"}})).status).toBe(400);
  expect((await api(h, path, {...input, change: {...change, diagnosticId: "missing"}})).status).toBe(422);
  const task = await data(api(h, path, input));
  expect(task.kind).toBe("author");
  expect(await data(api(h, path, input))).toEqual(task);
  expect((await api(h, path, {...input, change: {...change, diagnosticId: "other"}})).status).toBe(409);
  const {command} = await restoreInputs(ctx, await claim(ctx, task.jobId, "runner"));
  expect(command).toMatchObject({change: {kind: "prompt", modelChoice, prompt: expect.stringContaining("TS2339")}});
  expect(JSON.stringify(h.db.sqlite.prepare("SELECT * FROM studio_messages").all())).not.toContain("Unknown property");
});

it("validates binary supervisor uploads before storage and preserves the digest receipt on retry", async () => {
  const {lease} = await template(h);
  const token = "s".repeat(40);
  Object.assign(h.env, {STUDIO_RUNNER_TOKEN: token});
  const put = (bytes: string, digest: string) => api(h, "/supervisor/put", {lease, bytes, digest}, token);
  const sample = Buffer.from([0, 255, 128, 254, 1]);
  const hash = await sha256Hex(sample);
  const encoded = sample.toString("base64");
  const start = h.bucket.putCalls;
  for (const bytes of ["invalid!", btoa("wrong")]) {
    const response = await put(bytes, hash);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({error: {code: "INVALID_SOURCE"}});
  }
  expect(h.bucket.putCalls).toBe(start);
  expect(await data(put(encoded, hash))).toBe(hash);
  expect(await data(put(encoded, hash))).toBe(hash);
  const saved = await h.bucket.get("tenant/" + owner + "/cas/" + hash);
  expect(Buffer.from(await saved!.arrayBuffer())).toEqual(sample);
  h.clock.advanceSeconds(61);
  const expired = await put("invalid!", hash);
  expect(expired.status).toBe(409);
  expect(await expired.json()).toMatchObject({error: {code: "STALE_LEASE"}});
});

it("accepts a full-size supervisor upload but rejects the extra decoded byte hidden by base64 padding", async () => {
  const {lease} = await template(h);
  const token = "s".repeat(40);
  Object.assign(h.env, {STUDIO_RUNNER_TOKEN: token});
  const bytes = Buffer.alloc(CLOUD_LIMITS.maxSingleFileBytes + 1, 0xff);
  for (const value of [bytes, bytes.subarray(0, -1)]) {
    const hash = await sha256Hex(value);
    const response = await api(h, "/supervisor/put", {lease, digest: hash, bytes: value.toString("base64")}, token);
    const saved = await h.bucket.head("tenant/" + owner + "/cas/" + hash);
    if (value === bytes) {
      expect(response.status).toBe(400);
      expect(saved).toBeNull();
    } else {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ok: true, data: hash});
      expect(saved?.size).toBe(CLOUD_LIMITS.maxSingleFileBytes);
    }
  }
});

it("promotes an author checkpoint and appends one stable diff before the build result", async () => {
  const j = await queued(h);
  const token = "s".repeat(40);
  Object.assign(h.env, {STUDIO_RUNNER_TOKEN: token});
  const rpc = (action: string, payload: object) => api(h, "/supervisor/" + action, payload, token);
  const {job: lease, source: manifest} = await data(rpc("claim", {}));
  const files = manifest.files.filter((f: {path: string}) => f.path !== "src/main.ts");
  for (const path of ["src/z.ts", "src/a.ts", ...Array.from({length: 12}, (_, i) => "src/file" + i + ".ts")]) {
    const content = "export const value = 1;";
    const hash = await digest(content);
    const bytes = JSON.stringify(content);
    await data(rpc("put", {lease, digest: hash, bytes: btoa(bytes)}));
    files.push({path, digest: hash, bytes: bytes.length, usage: "code"});
  }
  const next = {...manifest, files};
  const checkpoint = {manifest: next, phase: {stage: "waiting_playtest", target: {sourceManifestDigest: await digest(next)}}};
  const payload = {lease, expectedCheckpoint: null, update: {checkpoint, checkpointDigest: await digest(checkpoint)}};
  await data(rpc("author", payload));
  expect((await rpc("author", payload)).status).toBe(409);
  const messages = h.db.sqlite.prepare("SELECT * FROM studio_messages WHERE kind='milestone'").all();
  expect(messages).toHaveLength(1);
  const meta = JSON.parse(String(messages[0]!.meta_json));
  expect(meta).toMatchObject({beforeRevision: 1, afterRevision: 2, omitted: 3});
  expect(meta.files).toHaveLength(12);
  expect(meta.files[0]).toEqual({path: "src/a.ts", op: "add"});
  await data(rpc("complete", {lease, errorCode: "ISOLATION_UNAVAILABLE"}));
  expect(await data(api(h, "/projects/" + j.projectId))).toMatchObject({currentRevision: 2, bestRevision: null});
});

it("requires every supplied keep guard value and rejects stale Best, digest and generation", async () => {
  const j = await queued(h);
  const ctx = context(h);
  const lease = await claim(ctx, j.jobId, "runner");
  await commit(ctx, lease, {source: await source()});
  const path = "/projects/" + j.projectId;
  const project = await data(api(h, path));
  const {sourceManifestDigest} = await data(api(h, path + "/revisions/2"));
  const guard = {candidateDigest: sourceManifestDigest, generation: project.generation, expectedBest: null};
  const keep = (patch: object) => api(h, path + "/commands", {commandId: "adopt", baseRevision: 2,
    change: {kind: "keep", revision: 2, guard: {...guard, ...patch}}});
  for (const stale of [{expectedBest: 1}, {generation: project.generation + 1}, {candidateDigest: "f".repeat(64)}]) {
    expect((await keep(stale)).status).toBe(409);
    expect((await data(api(h, path))).bestRevision).toBeNull();
  }
  await data(keep({}));
  expect((await data(api(h, path))).bestRevision).toBe(2);
});
