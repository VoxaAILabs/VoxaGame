import { readFileSync } from "node:fs";
import type { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CheckingSchema, PublishedSchema, STUDIO_V2_ACCEPT, type StudioBuild,
} from "@pressmake/cloud-contract";
import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { bytesToBase64Url, sha256Hex } from "../../src/auth/pkce.js";
import { CloudD1Repo } from "../../src/storage/d1-repo.js";
import { commit } from "../../src/studio/index.js";
import { encode } from "../../src/studio/core.js";
import { store, storeJson, tenant } from "../../src/studio/sources.js";
import { api, artifact, check, context, data, encoder, harness, hex, owner, portal, sealed, template, viewer } from "./harness.js";

let h: Awaited<ReturnType<typeof harness>>;
const token = "s".repeat(40);
let keys: webcrypto.CryptoKeyPair;
beforeEach(async () => {
  h = await harness();
  keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as webcrypto.CryptoKeyPair;
  Object.assign(h.env, {STUDIO_POLICY_VERSION: "p1", STUDIO_CHECKER_ID: "checker1",
    STUDIO_CHECK_TOOLCHAIN: hex("a"), STUDIO_RUNNER_TOKEN: token,
    STUDIO_CHECK_PUBLIC_KEY: bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)))});
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(h.db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  h.close();
});
const rpc = (name: string, input: object) => api(h, "/supervisor/" + name, input, token);

async function receipt(b: StudioBuild, lease: object, checkId: string, purpose: "boot" | "play" = "boot") {
  const challenge = await data(rpc("challenge", {lease, buildId: b.buildId, purpose}));
  const {receiptDigest: _, ...fields} = check(h, b);
  const claims = {...fields, purpose, checkId, challengeDigest: await sha256Hex(challenge)};
  const proof = {check: claims, toolchainDigest: hex("a"), outputDigest: hex("b"),
    environment: {environmentClass: "headless_chromium", browserSandboxActive: true, gpuBackend: "software"}};
  const message = encoder.encode("studio-check-receipt-v1\n" + encode(proof));
  const signed = {...proof, check: {...claims, receiptDigest: await sha256Hex(message)},
    signature: bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, message)))};
  return data(rpc("receipt", {lease, signed}));
}

async function project(verified = true, feed = false) {
  const ctx = context(h);
  const {lease, src} = await template(h);
  const b = await sealed(h, lease, src);
  const {publish, bytes} = await artifact();
  const play = {...starterManifests[0], projectId: b.projectId, artifactDigest: b.artifactDigest,
    runtimeVersion: b.runtimeVersion, files: publish.files.map(f => ({path: f.path, digest: f.sha256Hex,
      mime: f.contentType, bytes: f.bytes, estimatedTransferBytes: f.bytes, stage: "first_paint"}))};
  const hash = await storeJson(ctx, play);
  await store(ctx, tenant(ctx) + "/build/" + b.buildId + "/play", hash, await sha256Hex(hash));
  if (verified) await receipt(b, lease, "boot1");
  if (feed) await receipt(b, lease, "play1", "play");
  await commit(ctx, lease, {buildId: b.buildId});
  const path = "/projects/" + b.projectId;
  const input = {commandId: "publish1", revision: b.revision, buildId: b.buildId, artifactDigest: b.artifactDigest,
    title: "Little Fox", ifMetadataVersion: 0, expectedLatestReleaseId: null};
  return {path, input, b, play, bytes, jobId: lease.jobId, send: () => api(h, path + "/publish", input)};
}

it("commits once across duplicate requests, lost replies and later metadata changes", async () => {
  const {path, input, send, b} = await project();
  expect((await api(h, path + "/publish", input, viewer)).status).toBe(404);
  const responses = await Promise.all([send(), send()]);
  const statuses = responses.map(r => r.status);
  expect(statuses).toContain(200);
  for (const r of responses) {
    if (r.status !== 200) {
      expect(r.status).toBe(409);
      expect(await r.json()).toMatchObject({error: {code: "PUBLISH_COMMIT_IN_PROGRESS", retryable: true}});
    }
  }
  const result = PublishedSchema.parse(await data(send()));
  expect(result).toMatchObject({revision: 1, shareUrl: portal + "/g/" + result.releaseId,
    feed: [{deviceProfile: "desktop_pointer", status: "pending"}]});
  expect((await h.fetch(result.shareUrl)).status).toBe(200);
  expect(h.db.sqlite.prepare("SELECT studio_build_id,allow_remix,remix_source_digest FROM releases").all())
    .toEqual([{studio_build_id: b.buildId, allow_remix: 0, remix_source_digest: null}]);
  expect(h.db.sqlite.prepare("SELECT * FROM play_profiles").all()).toHaveLength(1);
  expect(h.db.sqlite.prepare("SELECT * FROM studio_messages WHERE kind='publish'").all()).toHaveLength(1);
  const snapshot = await data(api(h, path, undefined, owner, {headers: {accept: STUDIO_V2_ACCEPT}}));
  expect(snapshot.published).toMatchObject({revision: 1, releaseId: result.releaseId});
  expect(snapshot.published.cover).toBeUndefined();
  await data(api(h, path, {op: "rename", title: "New name", ifMetadataVersion: 0}, owner, {method: "PATCH"}));
  expect(await data(send())).toEqual(result);
  expect((await api(h, path + "/publish", {...input, title: "Changed"})).status).toBe(409);
  expect((await api(h, path + "/publish", {...input, commandId: "new", ifMetadataVersion: 1})).status).toBe(409);
  await data(api(h, path, undefined, owner, {method: "DELETE"}));
  expect((await h.fetch(result.shareUrl)).status).toBe(200);
  expect((await send()).status).toBe(404);
});

it("checks exact historical sealed bytes with a current writer, then publishes without moving pointers", async () => {
  const {path, b, send, play, bytes, input} = await project(false);
  await data(api(h, path + "/commands", {commandId: "restore", baseRevision: 1, change: {kind: "restore", revision: 1}}));
  expect((await api(h, path + "/publish", {...input, revision: 2})).status).toBe(409);
  expect((await api(h, path + "/publish", {...input, artifactDigest: hex("c")})).status).toBe(409);
  h.db.sqlite.exec(`CREATE TRIGGER prevent_pointer_update BEFORE UPDATE OF current_revision,best_revision ON studio_projects
    BEGIN SELECT RAISE(ABORT,'Read-only check moved the project'); END;`);
  const response = await send();
  expect(response.status).toBe(202);
  const pending = CheckingSchema.parse((await response.json() as {data: unknown}).data);
  expect(pending).toMatchObject({state: "checking", revision: 1});
  expect(await (await send()).json()).toMatchObject({data: pending});
  const {job: lease, checkTarget} = await data(rpc("claim", {}));
  expect(lease).toMatchObject({baseRevision: 2, kind: "check", jobId: pending.jobId});
  expect(checkTarget).toMatchObject({targetRevision: 1, targetBuildId: b.buildId, play, build: b});
  expect((await rpc("read", {lease, digest: b.sourceManifestDigest})).status).toBe(404);
  expect(new Uint8Array(await (await rpc("read", {lease, digest: play.files[0]!.digest})).arrayBuffer())).toEqual(bytes);
  expect((await rpc("put", {lease, digest: hex("f"), bytes: ""})).status).toBe(403);
  expect((await rpc("build", {lease})).status).toBe(403);
  await receipt(b, lease, "fresh");
  await data(rpc("complete", {lease, buildId: b.buildId, checkId: "fresh",
    checks: [{purpose: "boot", profile: "desktop_pointer", result: "passed"}]}));
  const snapshot = await data(api(h, "/jobs/" + pending.jobId + "/snapshot"));
  expect(snapshot.data.revision).toBe(1);
  expect(await data(send())).toMatchObject({state: "published", revision: 1});
  expect(await data(api(h, path))).toMatchObject({currentRevision: 2, bestRevision: null, writerJobId: null});
});

it("does not requeue a failed check or treat diagnostics as a receipt", async () => {
  const {send} = await project(false);
  expect((await send()).status).toBe(202);
  const {job: lease} = await data(rpc("claim", {}));
  await data(rpc("complete", {lease, errorCode: "CHECK_REQUIRED",
    checks: [{purpose: "boot", profile: "desktop_pointer", result: "failed", reason: "BLANK_FRAME"}]}));
  for (let i = 0; i < 2; i++) {
    const failed = await send();
    expect(failed.status).toBe(422);
    expect(await failed.json()).toMatchObject({error: {code: "BLANK_FRAME", action: "repair", diagnosticId: lease.jobId}});
  }
  expect(h.db.sqlite.prepare("SELECT * FROM studio_jobs WHERE kind='check'").all()).toHaveLength(1);
  expect(h.db.sqlite.prepare("SELECT * FROM studio_checks").all()).toHaveLength(0);
  expect(h.db.sqlite.prepare("SELECT * FROM releases").all()).toHaveLength(0);
});

it("rolls back a release when the draft is archived after storage promotion", async () => {
  const {path, send} = await project();
  const original = CloudD1Repo.prototype.commitPublishSessionAtomic;
  vi.spyOn(CloudD1Repo.prototype, "commitPublishSessionAtomic").mockImplementationOnce(async function(this: CloudD1Repo, args) {
    await data(api(h, path, undefined, owner, {method: "DELETE"}));
    return original.call(this, args);
  });
  const result = await send();
  expect(result.status, await result.text()).toBe(409);
  for (const table of ["releases", "play_profiles", "projects"]) expect(h.db.sqlite.prepare("SELECT * FROM " + table).all()).toEqual([]);
  expect(h.db.sqlite.prepare("SELECT * FROM studio_messages WHERE kind='publish'").all()).toEqual([]);
});

it("routes private faults, repairs and candidate covers through the Worker and publishes only the bound bytes", async () => {
  const {path, input, b, jobId} = await project(true, true);
  const grant = await data(api(h, "/builds/" + b.buildId + "/preview", {}));
  const {mountId, generation} = grant.mount.identity;
  const fault = {v: 1, type: "runtime_fault", ...grant.mount.identity, jobId, projectId: b.projectId,
    revision: b.revision, seq: 1, kind: "error", phase: "boot", message: "Missing player",
    frames: [{file: "index.html", line: 1, col: 4}]};
  expect((await api(h, path + "/diagnostics", fault, viewer)).status).toBe(404);
  const {diagnosticId} = await data(api(h, path + "/diagnostics", fault));
  const repair = {commandId: "fix", baseRevision: 1, change: {kind: "repair", diagnosticId}};
  const job = await data(api(h, path + "/commands", repair));
  expect(await data(api(h, path + "/commands", repair))).toEqual(job);
  const work = await data(rpc("claim", {}));
  expect(work.job).toMatchObject({kind: "author", jobId: job.jobId});
  expect(work.command.change.prompt).toContain("Missing player");
  expect(work.command.change.prompt).toContain("index.html");
  expect(work.command.change.prompt).not.toContain(mountId);
  await data(api(h, "/jobs/" + job.jobId + "/cancel", {commandId: "stop"}));

  const cover = new Uint8Array(readFileSync(new URL("../../../../website/assets/covers/pixel-dash.webp", import.meta.url)));
  const coverId = await sha256Hex(cover);
  const send = () => api(h, path + "/publish", {...input, coverId});
  expect((await send()).status).toBe(422);
  const query = new URLSearchParams({revision: "1", buildId: b.buildId, mountId, generation: String(generation)});
  const upload = (user: string) => api(h, path + "/covers?" + query, undefined, user, {
    method: "POST", body: cover, headers: {"content-type": "image/webp"},
  });
  expect((await upload(viewer)).status).toBe(404);
  expect(await data(upload(owner))).toEqual({coverId});
  // A candidate cannot advance the private shelf pointer ahead of the publication transaction.
  const read = (user: string) => api(h, path + "/cover?digest=" + coverId, undefined, user);
  expect((await read(owner)).status).toBe(404);
  const release = await data(send());
  expect(release.feed).toEqual([{deviceProfile: "desktop_pointer", status: "eligible"}]);
  expect(await data(send())).toEqual(release);
  expect((await read(viewer)).status).toBe(404);
  const response = await read(owner);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("content-type")).toBe("image/webp");
  expect(await sha256Hex(new Uint8Array(await response.arrayBuffer()))).toBe(coverId);
  expect(h.db.sqlite.prepare("SELECT cover_blob_digest,metadata_version FROM studio_projects").get())
    .toEqual({cover_blob_digest: coverId, metadata_version: 1});
  const workspace = () => data(api(h, path, undefined, owner, {headers: {accept: STUDIO_V2_ACCEPT}}));
  expect((await workspace()).published.cover).toEqual({buildId: b.buildId, digest: coverId});
  h.db.sqlite.prepare("UPDATE studio_projects SET cover_blob_digest=? WHERE project_id=?").run(hex("f"), b.projectId);
  expect((await workspace()).published.cover).toBeUndefined();
});

it("keeps the original managed publish route and response shape", async () => {
  const {b, input} = await project();
  const result = await data(api(h, "/publish", {...input, projectId: b.projectId}));
  expect(Object.keys(result)).toEqual(["releaseId"]);
  expect((await h.fetch(portal + "/g/" + result.releaseId)).status).toBe(200);
});

it("refreshes an expired boot receipt and never reports infrastructure failure as repairable", async () => {
  const {send} = await project();
  h.clock.set(new Date("2098-01-01T00:00:01.000Z"));
  expect((await send()).status).toBe(202);
  const {job: lease} = await data(rpc("claim", {}));
  await data(rpc("complete", {lease, errorCode: "ISOLATION_UNAVAILABLE", checks: [
    {purpose: "boot", profile: "desktop_pointer", result: "unverifiable", reason: "ISOLATION_UNAVAILABLE"},
  ]}));
  const result = await send();
  expect(result.status).toBe(503);
  expect(await result.json()).toMatchObject({error: {action: "retry_check", retryable: true}});
  expect(h.db.sqlite.prepare("SELECT * FROM studio_messages WHERE kind='repair'").all()).toEqual([]);
});

it("builds an unsealed current revision only once and stops when its target changes", async () => {
  const {path} = await project();
  await data(api(h, path + "/commands", {commandId: "restore", baseRevision: 1, change: {kind: "restore", revision: 1}}));
  const input = {commandId: "buildAndPublish", revision: 2, title: "New game",
    ifMetadataVersion: 0, expectedLatestReleaseId: null};
  const send = () => api(h, path + "/publish", input);
  const replies = await Promise.all([send(), send()]);
  const queued = await Promise.all(replies.map(async r => {
    expect(r.status).toBe(202);
    return CheckingSchema.parse((await r.json() as {data: unknown}).data);
  }));
  expect(queued[0]).toMatchObject({state: "building", revision: 2});
  expect(queued[1]).toEqual(queued[0]);
  await data(api(h, "/jobs/" + queued[0]!.jobId + "/cancel", {commandId: "cancelBuild"}));
  expect((await send()).status).toBe(409);
  await data(api(h, path + "/commands", {commandId: "other", baseRevision: 2, change: {kind: "restore", revision: 1}}));
  expect(await (await send()).json()).toMatchObject({error: {code: "REVISION_CONFLICT"}});
  expect(h.db.sqlite.prepare("SELECT * FROM releases").all()).toEqual([]);
});

it("rejects a metadata race inside the publish batch and will not reuse an old cover or command", async () => {
  const {path, send} = await project();
  const original = CloudD1Repo.prototype.commitPublishSessionAtomic;
  vi.spyOn(CloudD1Repo.prototype, "commitPublishSessionAtomic").mockImplementationOnce(async function(this: CloudD1Repo, args) {
    await data(api(h, path, {op: "rename", title: "Renamed", ifMetadataVersion: 0}, owner, {method: "PATCH"}));
    return original.call(this, args);
  });
  expect((await send()).status).toBe(409);
  expect(await (await send()).json()).toMatchObject({error: {code: "METADATA_CONFLICT"}});
  expect(h.db.sqlite.prepare("SELECT * FROM releases").all()).toEqual([]);
  expect(h.db.sqlite.prepare("SELECT title,cover_blob_digest FROM studio_projects").get())
    .toMatchObject({title: "Renamed", cover_blob_digest: null});
});
