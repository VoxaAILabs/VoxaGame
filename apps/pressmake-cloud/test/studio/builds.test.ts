import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PlayMountConfigSchema, StudioForkResponseSchema } from "@pressmake/cloud-contract";
import { failureFixtures, starterManifests, studioStarts } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { sha256Hex } from "../../src/auth/pkce.js";
import {
  appendTrustedCheck, claim, commit, sealBuild, sealCatalogSource, validateManagedPublish,
} from "../../src/studio/index.js";
import { api, artifact, check, context, data, harness, hex, owner, portal, queued, sealed, source, template, tools, viewer } from "./harness.js";

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {h = await harness();});
afterEach(() => {
  vi.restoreAllMocks();
  expect(h.db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  h.close();
});

it("deduplicates the complete toolchain, verifies sealed bytes and keeps fast previews distinct", async () => {
  const ctx = context(h);
  const {lease, src} = await template(h);
  const {publish, bytes} = await artifact();
  const fast = await sealed(h, lease, src, "preview");
  expect(await sealed(h, lease, src, "preview")).toEqual(fast);
  const b = await sealed(h, lease, src);
  expect(b.buildId).not.toBe(fast.buildId);
  expect(b.artifactDigest).toBe(fast.artifactDigest);
  const input = tools(src, "formal");
  const other = await sealBuild(ctx, lease, {...input, compilerDigest: hex("e")}, publish, async () => bytes);
  expect(other.buildId).not.toBe(b.buildId);
  await expect(sealBuild(ctx, lease, {...input, policyVersion: "p2"}, publish, async () => Uint8Array.of(1)))
    .rejects.toMatchObject({code: "INVALID_SOURCE"});
  await expect(sealBuild(ctx, lease, {...input, dependencyLock: hex("f")}, publish, async () => bytes))
    .rejects.toMatchObject({code: "LOCK_MISMATCH"});
  await expect(appendTrustedCheck(ctx, check(h, fast), async () => true)).rejects.toMatchObject({status: 403});
  await expect(appendTrustedCheck(ctx, check(h, b), async () => false)).rejects.toMatchObject({status: 403});
  const receipt = check(h, b);
  const inputPublish = {projectId: b.projectId, revision: b.revision, sourceManifestDigest: b.sourceManifestDigest,
    buildId: b.buildId, checkId: receipt.checkId, artifactDigest: b.artifactDigest, policyVersion: b.policyVersion};
  await expect(validateManagedPublish(ctx, inputPublish)).rejects.toMatchObject({code: "CHECK_REQUIRED"});
  await appendTrustedCheck(ctx, receipt, async () => true);
  await expect(validateManagedPublish(ctx, inputPublish)).resolves.toMatchObject({studioBuildId: b.buildId});
  for (const mismatch of [{sourceManifestDigest: hex("a")}, {checkId: "other"}, {policyVersion: "p2"},
    {buildId: fast.buildId}, {artifactDigest: hex("c")}]) {
    await expect(validateManagedPublish(ctx, {...inputPublish, ...mismatch})).rejects.toMatchObject({status: 403});
  }
  await expect(validateManagedPublish(context(h, viewer), inputPublish)).rejects.toMatchObject({status: 404});
  h.clock.set(new Date(receipt.expiresAt));
  await expect(validateManagedPublish(ctx, inputPublish)).rejects.toMatchObject({status: 403});
});

it("pins each shared-site mount to a live owner's grant and a single first-level preview host", async () => {
  const {lease, src} = await template(h);
  const b = await sealed(h, lease, src, "preview");
  const issue = () => api(h, "/builds/" + b.buildId + "/preview", {});
  await h.bucket.put("studio/portal/index.html", '<main id="app"></main>');
  const shared = { PREVIEW_DOMAIN: "bigsmart.cc", PREVIEW_ALLOW_SAME_SITE: "1", PREVIEW_HOST_PREFIX: "px7m4k" };
  for (const flags of [{ PREVIEW_ALLOW_SAME_SITE: undefined }, { PREVIEW_ALLOW_SAME_SITE: "true" },
    { PREVIEW_DOMAIN: "sub.bigsmart.cc" }, { PREVIEW_HOST_PREFIX: "g" }]) {
    Object.assign(h.env, shared, flags);
    expect((await issue()).status).toBe(503);
    expect((await h.fetch(portal + "/create")).status).toBe(503);
  }
  Object.assign(h.env, shared);
  const page = await h.fetch(portal + "/create");
  expect(page.status).toBe(200);
  const csp = page.headers.get("content-security-policy")!;
  expect(csp.split("; ")).toContain("frame-src " + portal + "/create/preview/");
  expect(csp).not.toContain("*");
  const shell = await page.text();
  expect(shell).toContain('data-preview-domain="bigsmart.cc"');
  expect(shell).toContain('data-preview-host-prefix="px7m4k"');
  expect(shell).toContain('data-preview-same-site="1"');

  const preview = await data(issue());
  const url = new URL(preview.url);
  expect(url.host).toMatch(/^px7m4k-[a-f0-9]{32}\.bigsmart\.cc$/);
  const {mountId, generation} = PlayMountConfigSchema.parse(preview.mount).identity;
  const grant = mountId + "/" + generation;
  const frame = (user?: string) => h.fetch(portal + "/create/preview/" + grant,
    {headers: user ? {authorization: "Bearer " + user} : {}});
  expect((await frame()).status).toBe(404);
  expect((await frame(viewer)).status).toBe(404);
  const mount = await frame(owner);
  expect(mount.status).toBe(200);
  const policy = mount.headers.get("content-security-policy")!;
  expect(policy.split("; ")).toContain("frame-src " + url.origin);
  expect(policy).toContain("frame-ancestors 'self'");
  expect(policy).not.toContain("*");
  const body = await mount.text();
  expect(body).not.toContain(url.pathname.split("/")[3]!);
  expect(policy.split("; ").filter(rule => rule.startsWith("script-src"))).toEqual([
    "script-src " + portal + "/create/preview-relay.js",
  ]);
  const relay = '<script src="/create/preview-relay.js"></script>';
  expect(body).toContain(relay);
  expect(body.replace(relay, "")).not.toMatch(/<script\b/i);
  const read = await h.fetch(preview.url);
  expect(read.status).toBe(200);
  expect(await read.text()).toContain("Sealed game");
  expect((await h.fetch(preview.url, {method: "HEAD"})).status).toBe(200);
  for (const host of [url.host.replace("px7m4k", "d"), url.host.replace("px7m4k", "other"),
    url.host.replace("px7m4k", "g"), url.host + ".example", "play.bigsmart.cc"]) {
    expect((await h.fetch(preview.url.replace(url.host, host))).status).toBe(404);
  }
  Object.assign(h.env, { PREVIEW_HOST_PREFIX: "changed" });
  expect((await h.fetch(preview.url)).status).toBe(404);
  expect((await frame(owner)).status).toBe(404);
  Object.assign(h.env, { PREVIEW_HOST_PREFIX: "px7m4k" });
  await data(api(h, "/previews/" + grant, undefined, owner, {method: "DELETE"}));
  expect((await frame(owner)).status).toBe(404);
  expect((await h.fetch(preview.url)).status).toBe(404);
  expect((await h.fetch(preview.url, {method: "HEAD"})).status).toBe(404);
  const next = await data(issue());
  expect(new URL(next.url).origin).not.toBe(url.origin);
  const nextMount = portal + "/create/preview/" + next.mount.identity.mountId + "/" + next.mount.identity.generation;
  h.clock.advanceSeconds(301);
  expect((await h.fetch(nextMount, { headers: { authorization: "Bearer " + owner } })).status).toBe(404);
  expect((await h.fetch(next.url)).status).toBe(404);
});

it("binds preview reads to a hashed path secret and checks revocation and expiry even for HEAD", async () => {
  const {lease, src} = await template(h);
  const b = await sealed(h, lease, src, "preview");
  await commit(context(h), lease, {buildId: b.buildId});
  h.db.sqlite.exec("DELETE FROM studio_events");
  expect(await data(api(h, "/jobs/" + lease.jobId + "/snapshot"))).toMatchObject({
    type: "snapshot", data: {buildId: b.buildId, revision: b.revision, status: "succeeded"},
  });
  const path = "/builds/" + b.buildId;
  expect((await api(h, path, undefined, viewer)).status).toBe(404);
  expect((await api(h, path + "/preview", {}, viewer)).status).toBe(404);
  const preview = await data(api(h, path + "/preview", {}));
  const {identity} = PlayMountConfigSchema.parse(preview.mount);
  const url = new URL(preview.url);
  expect(url.host).toMatch(/^d-[a-f0-9]{32}\.preview\.example$/);
  const secret = url.pathname.split("/")[3]!;
  const saved = h.db.sqlite.prepare("SELECT * FROM studio_preview_grants").get()!;
  expect(saved.capability_hash).toBe(await sha256Hex(secret));
  expect(JSON.stringify(saved)).not.toContain(secret);
  const grant = "/previews/" + identity.mountId + "/" + identity.generation;
  expect(await data(api(h, grant))).not.toHaveProperty("capabilityHash");
  expect((await api(h, grant, undefined, viewer)).status).toBe(404);
  expect((await api(h, grant, undefined, viewer, {method: "DELETE"})).status).toBe(404);
  const response = await h.fetch(preview.url);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-security-policy")).toContain("frame-ancestors https://play.bigsmart.cc");
  expect(await response.text()).toContain("Sealed game");
  const calls = h.bucket.getCalls;
  expect((await h.fetch(preview.url, {method: "HEAD"})).status).toBe(200);
  expect(h.bucket.getCalls).toBe(calls);
  const next = await data(api(h, "/previews", {buildId: b.buildId}));
  for (const wrong of [preview.url.replace(secret, "b".repeat(43)), preview.url.replace("/1/", "/2/"),
    preview.url.replace(url.host, new URL(next.url).host), url.origin + "/index.html",
    preview.url.replace("index.html", "other.html"), preview.url + "?test=1"]) {
    expect((await h.fetch(wrong)).status).toBe(404);
  }
  await data(api(h, grant, undefined, owner, {method: "DELETE"}));
  const reads = h.bucket.getCalls;
  expect((await h.fetch(preview.url)).status).toBe(404);
  expect((await h.fetch(preview.url, {method: "HEAD"})).status).toBe(404);
  h.clock.set(new Date(failureFixtures.expiredPreview.now));
  expect((await h.fetch(next.url)).status).toBe(404);
  expect(h.bucket.getCalls).toBe(reads);
});

it("allows only bound private diagnostics and denies even well-formed client check claims", async () => {
  const {lease, src} = await template(h);
  const b = await sealed(h, lease, src);
  const {mount} = await data(api(h, "/previews", {buildId: b.buildId}));
  const events = await (await api(h, "/jobs/" + lease.jobId + "/events")).text();
  expect(events).toContain('"kind":"mount"');
  const receipt = {...failureFixtures.blockedTouch, hitTarget: true, ...mount.identity, jobId: lease.jobId};
  expect((await api(h, "/checks", check(h, b))).status).toBe(403);
  expect((await api(h, "/diagnostics", check(h, b))).status).toBe(400);
  expect((await api(h, "/diagnostics", receipt, viewer)).status).toBe(404);
  expect((await api(h, "/diagnostics", {...receipt, authority: "trusted_checker"})).status).toBe(400);
  expect(await data(api(h, "/diagnostics", receipt))).toHaveProperty("digest");
  const frame = {...mount.identity, authority: "device_diagnostic", jobId: lease.jobId, revision: 1, seed: "seed1",
    actionId: "jump", viewport: receipt.viewport, phase: "before", tick: 1, atMs: 0,
    frameDigest: await sha256Hex("frame"), source: "same_render_frame"};
  expect(await data(api(h, "/captures", {frame, bytes: btoa("frame")}))).toHaveProperty("digest");
  expect((await api(h, "/captures", {frame, bytes: btoa("wrong")})).status).toBe(400);
  expect(h.db.sqlite.prepare("SELECT * FROM studio_checks").all()).toEqual([]);
});

const {releaseId} = starterManifests[0];

async function release() {
  const ctx = context(h);
  const {lease, src} = await template(h);
  const b = await sealed(h, lease, src);
  const proof = await appendTrustedCheck(ctx, check(h, b), async () => true);
  await commit(ctx, lease, {buildId: b.buildId});
  const editable = await source("export const editable = true;");
  const sourceHash = await sealCatalogSource(ctx, {releaseId}, editable);
  await h.bucket.put("studio/approved/" + sourceHash, "v1");
  const declarations = JSON.stringify({...starterManifests[0], artifactDigest: b.artifactDigest});
  const forkRequest = {releaseId, commandId: "fork", expectedManifestDigest: await sha256Hex(declarations)};
  h.db.sqlite.prepare(`INSERT INTO releases(release_id,author_id,title,title_lower,description,description_lower,
    tags_json,engine_id,serving_profile,visibility,status,entry,total_bytes,file_count,artifact_digest_hex,
    published_at,updated_at,allow_remix,studio_build_id,studio_check_id,remix_source_digest,remix_license_version)
    VALUES (?,?,'Dash','dash','','','[]','phaser-2d','standard-static','public','active','index.html',1,1,?,
      'now','now',1,?,?,?,'v1')`).run(releaseId, owner, b.artifactDigest, b.buildId, proof.checkId, sourceHash);
  h.db.sqlite.prepare(`INSERT INTO play_profiles(release_id,artifact_digest,manifest_digest,contract_version,
    viewport_mode,device_profile,input_capabilities_json,graphics_json,declarations_json,transfer_tier,
    remix_source_digest,eligibility,sort_key)
    VALUES (?,?,?,1,'portrait','touch_portrait','[]','{}',?,'fast',?,'pending',1)`)
    .run(releaseId, b.artifactDigest, forkRequest.expectedManifestDigest, declarations, sourceHash);
  return {b, sourceHash, editable, forkRequest};
}

it("forks exactly the authorized editable snapshot, including through the unified start endpoint", async () => {
  const {b, sourceHash, editable, forkRequest} = await release();
  const fork = StudioForkResponseSchema.parse(await data(api(h, "/forks", forkRequest, viewer)));
  expect(fork.projectId).not.toBe(b.projectId);
  expect(fork.sourceManifestDigest).toBe(sourceHash);
  expect(fork.sourceManifestDigest).not.toBe(b.sourceManifestDigest);
  expect(await data(api(h, "/forks", forkRequest, viewer))).toEqual(fork);
  const j = await queued(h, {...studioStarts[2], expectedManifestDigest: forkRequest.expectedManifestDigest}, viewer);
  expect(j.projectId).not.toBe(fork.projectId);
  expect(await data(api(h, "/projects/" + j.projectId, undefined, viewer))).toMatchObject({
    source: {licenseVersion: "v1", manifestDigest: sourceHash, releaseId}, currentRevision: 1, bestRevision: null});
  const keys = [...h.bucket.objects.keys()].filter(k => k.startsWith("tenant/" + viewer + "/"));
  for (const f of editable.manifest.files) expect(keys).toContain("tenant/" + viewer + "/cas/" + f.digest);
  expect(keys.some(k => k.includes(b.sourceManifestDigest))).toBe(false);
  expect((await api(h, "/forks", {...forkRequest, commandId: "wrong", expectedManifestDigest: hex("e")}, viewer)).status)
    .toBe(410);
  h.db.sqlite.exec("UPDATE releases SET allow_remix=0");
  expect((await api(h, "/forks", {...forkRequest, commandId: "revoked"}, viewer)).status).toBe(410);
  expect(await data(api(h, "/projects/" + j.projectId + "/revisions/1", undefined, viewer)))
    .toMatchObject({sourceManifestDigest: sourceHash});
});

it("rechecks permission atomically after copying and rejects corrupt snapshots", async () => {
  const {editable, forkRequest} = await release();
  const put = h.bucket.put.bind(h.bucket);
  vi.spyOn(h.bucket, "put").mockImplementationOnce(async (...args) => {
    h.db.sqlite.exec("UPDATE releases SET allow_remix=0");
    return put(...args);
  });
  expect((await api(h, "/forks", forkRequest, viewer)).status).toBe(410);
  h.db.sqlite.exec("UPDATE releases SET allow_remix=1");
  const key = "studio/remix/" + releaseId + "/cas/" + editable.manifest.files[0]!.digest;
  await put(key, "wrong");
  expect((await api(h, "/forks", forkRequest, viewer)).status).toBe(410);
  expect(await data(api(h, "/projects", undefined, viewer))).toEqual([]);
});

it("requires an actual trusted check and bound active release for check and publish completion", async () => {
  const ctx = context(h);
  const {b} = await release();
  for (const kind of ["check", "publish"]) {
    const j = await data(api(h, "/jobs", {projectId: b.projectId, commandId: kind, baseRevision: 1, change: {kind}}));
    const lease = await claim(ctx, j.jobId, "service");
    await expect(commit(ctx, lease, {buildId: b.buildId})).rejects.toMatchObject({code: "CHECK_REQUIRED"});
    const receipt = {buildId: b.buildId, checkId: "trusted1", ...kind === "publish" ? {publishedReleaseId: releaseId} : {}};
    await expect(commit(ctx, lease, {...receipt, checkId: "wrong"})).rejects.toMatchObject({code: "STALE_LEASE"});
    if (kind === "publish") {
      await expect(commit(ctx, lease, {...receipt, publishedReleaseId: "wrong0000001"})).rejects.toMatchObject({code: "STALE_LEASE"});
    }
    expect(await commit(ctx, lease, receipt)).toMatchObject({status: "succeeded"});
  }
});

it("does not return a preview revoked while the private object is loading", async () => {
  const {lease, src} = await template(h);
  const b = await sealed(h, lease, src, "preview");
  const preview = await data(api(h, "/previews", {buildId: b.buildId}));
  const get = h.bucket.get.bind(h.bucket);
  vi.spyOn(h.bucket, "get").mockImplementationOnce(async key => {
    const result = await get(key);
    h.db.sqlite.exec("UPDATE studio_preview_grants SET revoked_at='2026-06-01T12:00:00Z'");
    return result;
  });
  expect((await h.fetch(preview.url)).status).toBe(404);
});

it("fences grant issuance when an archive lands after the issuer read the build", async () => {
  const {lease, src} = await template(h);
  const b = await sealed(h, lease, src);
  const batch = h.db.batch.bind(h.db);
  vi.spyOn(h.db, "batch").mockImplementationOnce(async statements => {
    await data(api(h, "/projects/" + b.projectId, undefined, owner, {method: "DELETE"}));
    return batch(statements);
  });
  expect((await api(h, "/builds/" + b.buildId + "/preview", {})).status).toBe(409);
  expect(h.db.sqlite.prepare("SELECT * FROM studio_preview_grants").all()).toEqual([]);
  await expect(commit(context(h), lease, {buildId: b.buildId})).rejects.toMatchObject({code: "STALE_LEASE"});
});

it("restores and acquires the new build writer in one batch", async () => {
  const {lease, src} = await template(h);
  const b = await sealed(h, lease, src);
  await commit(context(h), lease, {buildId: b.buildId});
  const path = "/projects/" + b.projectId;
  const batch = vi.spyOn(h.db, "batch");
  const task = await data(api(h, path, {op: "restore", revision: 1, commandId: "build-copy", baseRevision: 1},
    owner, {method: "PATCH"}));
  expect(batch).toHaveBeenCalledTimes(1);
  const writer = await claim(context(h), task.jobId, "builder");
  expect(writer).toMatchObject({kind: "build", baseRevision: 2});
  await expect(commit(context(h), writer, {buildId: b.buildId})).rejects.toMatchObject({code: "STALE_LEASE"});
  const copy = await sealed(h, writer, src);
  expect(copy.revision).toBe(2);
  expect(copy.buildId).not.toEqual(b.buildId);
  await commit(context(h), writer, {buildId: copy.buildId});
});

it("rejects an unsigned success reported through completion metadata", async () => {
  const {lease, src} = await template(h);
  const b = await sealed(h, lease, src);
  await expect(commit(context(h), lease, {buildId: b.buildId,
    checks: [{purpose: "boot", profile: "desktop_pointer", result: "passed"}]}))
    .rejects.toMatchObject({code: "CHECK_REQUIRED"});
  expect(h.db.sqlite.prepare("SELECT * FROM studio_messages WHERE kind='assistant'").all()).toEqual([]);
  expect(h.db.sqlite.prepare("SELECT status FROM studio_builds").get()?.status).toBe("sealed");
});

it("accepts an edit only against the live owner's mounted source, then replays its receipt after expiry", async () => {
  const {lease, src} = await template(h);
  const b = await sealed(h, lease, src, "preview");
  await commit(context(h), lease, {buildId: b.buildId});
  const issue = async () => (await data(api(h, "/builds/" + b.buildId + "/preview", {}))).mount.identity;
  const identity = await issue();
  const observation = {action: "point", viewport: {width: 390, height: 680}, to: {x: 0.1, y: 0.7}};
  const moment = {identity, revision: 1, observation};
  const body = (sample: unknown) => ({projectId: b.projectId, baseRevision: 1, commandId: "mark",
    change: {kind: "prompt", prompt: "Light the lantern", moment: sample}});
  const post = (sample: unknown) => api(h, "/commands", body(sample));
  const writes = h.bucket.putCalls;
  for (const malicious of [{prompt: "replace"}, {authority: "trusted_checker"}, {image: "a"}, {key: "x"},
    {revision: 2}, {to: {x: 1.1, y: 0}}]) {
    expect((await post({...moment, observation: {...observation, ...malicious}})).status).toBe(400);
  }
  expect((await api(h, "/commands", body(moment), viewer)).status).toBe(404);
  expect((await post({...moment, revision: 2})).status).toBe(409);
  for (const patch of [{buildId: "wrong"}, {generation: 2}, {mountId: "mount_other"}, {artifactDigest: hex("a")}])
    expect((await post({...moment, identity: {...identity, ...patch}})).status).toBe(409);
  h.clock.advanceSeconds(301);
  expect((await post(moment)).status).toBe(409);
  const revoked = await issue();
  await data(api(h, "/previews/" + revoked.mountId + "/" + revoked.generation, undefined, owner, {method: "DELETE"}));
  expect((await post({...moment, identity: revoked})).status).toBe(409);
  expect(h.bucket.putCalls).toBe(writes);
  // A grant valid at admission may expire while staging the command.
  const late = {...moment, identity: await issue()};
  const put = h.bucket.put.bind(h.bucket);
  vi.spyOn(h.bucket, "put").mockImplementationOnce(async (...args) => {
    const result = await put(...args);
    h.clock.advanceSeconds(301);
    return result;
  });
  expect((await post(late)).status).toBe(409);
  expect(h.db.sqlite.prepare("SELECT 1 FROM studio_jobs WHERE command_id='mark'").get()).toBeUndefined();
  const valid = {...moment, identity: await issue()};
  const job = await data(post(valid));
  const acceptedWrites = h.bucket.putCalls;
  h.clock.advanceSeconds(301);
  expect((await data(post(valid))).jobId).toBe(job.jobId);
  expect(h.bucket.putCalls).toBe(acceptedWrites);
  expect((await post(moment)).status).toBe(409);
  const token = "r".repeat(40);
  Object.assign(h.env, {STUDIO_RUNNER_TOKEN: token});
  expect(await data(api(h, "/supervisor/claim", {}, token))).toBeNull();
  const work = await data(api(h, "/supervisor/claim", {moments: true}, token));
  expect(work.command).toEqual(body(valid));
  expect(work.priorEdits).toBeUndefined();
});
