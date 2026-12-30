import { readFileSync } from "node:fs";
import type { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  OFFICIAL_CERT_DOMAIN, STATIC_DOMAIN, STATIC_SCANNER, CheckingSchema, PublishedSchema, PlayRenewalClaimSchema, type PlayRenewalClaim, STUDIO_V2_ACCEPT, type StudioBuild,
} from "@pressmake/cloud-contract";
import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { declaredRule } from "@pressmake/cloud-contract/studio/device-rule";
import * as protocol from "@pressmake/protocol";
import { bytesToBase64Url, sha256Hex } from "../../src/auth/pkce.js";
import { CloudD1Repo } from "../../src/storage/d1-repo.js";
import { claim, commit } from "../../src/studio/index.js";
import { resolveCloudConfig } from "../../src/env.js";
import { recordStatic, staticChallenge } from "../../src/studio/static.js";
import { digest, encode } from "../../src/studio/core.js";
import { store, storeJson, tenant } from "../../src/studio/sources.js";
import { api, artifact, check, context, data, encoder, harness, hex, owner, portal, sealed, source, template, viewer } from "./harness.js";

let h: Awaited<ReturnType<typeof harness>>;
const token = "s".repeat(40);
let keys: webcrypto.CryptoKeyPair;
beforeEach(async () => {
  h = await harness();
  h.clock.set(new Date(Date.now() - 23 * 3600000));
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

async function signedCheck(b: StudioBuild, checkId: string, purpose: string, deviceProfile: string,
  challenge: string, result = "passed", hours = 24, details: object = {}) {
  const {receiptDigest: _, ...fields} = check(h, b);
  const claims = {...fields, purpose, checkId, deviceProfile, result, challengeDigest: await sha256Hex(challenge),
    expiresAt: new Date(+h.clock.now() + hours * 3600000).toISOString()};
  const proof = {check: claims, toolchainDigest: hex("a"), outputDigest: hex("b"),
    environment: {environmentClass: "headless_chromium", browserSandboxActive: true, gpuBackend: "software", ...details}};
  const message = encoder.encode("studio-check-receipt-v1\n" + encode(proof));
  return {...proof, check: {...claims, receiptDigest: await sha256Hex(message)},
    signature: bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, message)))};
}
async function receipt(b: StudioBuild, lease: object, checkId: string, purpose: "boot" | "play" = "boot",
  deviceProfile = "desktop_pointer") {
  const challenge = await data(rpc("challenge", {lease, buildId: b.buildId, purpose, deviceProfile}));
  const signed = await signedCheck(b, checkId, purpose, deviceProfile, challenge);
  return data(rpc("receipt", {lease, signed}));
}

async function privateBuild(design?: object) {
  const ctx = context(h);
  const {lease, src} = await template(h, design);
  const b = await sealed(h, lease, src);
  const {publish, bytes} = await artifact();
  const play = {...starterManifests[0], projectId: b.projectId, artifactDigest: b.artifactDigest,
    runtimeVersion: b.runtimeVersion, files: publish.files.map(f => ({path: f.path, digest: f.sha256Hex,
      mime: f.contentType, bytes: f.bytes, estimatedTransferBytes: f.bytes, stage: "first_paint"}))};
  const hash = await storeJson(ctx, play);
  await store(ctx, tenant(ctx) + "/build/" + b.buildId + "/play", hash, await sha256Hex(hash));
  return {ctx, lease, b, play, bytes};
}

async function project(verified = true, feed = false, dual = false) {
  const {ctx, lease, b, play, bytes} = await privateBuild();
  if (verified) await receipt(b, lease, "boot1");
  if (feed) await receipt(b, lease, "play1", "play");
  if (dual) {
    const challenge = await data(rpc("challenge", {lease, buildId: b.buildId, purpose: "play"}));
    const desktop = await data(rpc("challenge", {lease, buildId: b.buildId, purpose: "play", deviceProfile: "desktop_pointer"}));
    expect(challenge).not.toBe(desktop);
    const wrong = await signedCheck(b, "cross", "play", "desktop_pointer", challenge);
    expect((await rpc("receipt", {lease, signed: wrong})).status).toBe(403);
    await receipt(b, lease, "play2", "play", "touch_portrait");
  }
  await commit(ctx, lease, {buildId: b.buildId});
  const path = "/projects/" + b.projectId;
  const input = {commandId: "publish1", revision: b.revision, buildId: b.buildId, artifactDigest: b.artifactDigest,
    title: "Little Fox", ifMetadataVersion: 0, expectedLatestReleaseId: null};
  return {path, input, b, play, bytes, jobId: lease.jobId, send: () => api(h, path + "/publish", input)};
}

async function releaseForRenewal() {
  Object.assign(h.env, {PLAY_FEED_ENABLED: "1"});
  const {path, input, bytes, b} = await project(true, true, true);
  const {mount: {identity}} = await data(api(h, "/builds/" + b.buildId + "/preview", {}));
  const cover = new Uint8Array(readFileSync(new URL("../../../../website/assets/covers/pixel-dash.webp", import.meta.url)));
  const query = new URLSearchParams({revision: "1", buildId: b.buildId,
    mountId: identity.mountId, generation: String(identity.generation)});
  const {coverId} = await data(api(h, path + "/covers?" + query, undefined, owner, {
    method: "POST", body: cover, headers: {"content-type": "image/webp"},
  }));
  const release = await data(api(h, path + "/publish", {...input, coverId}));
  expect(release.feed).toEqual([{deviceProfile:"desktop_pointer",status:"eligible"},
    {deviceProfile:"touch_portrait",status:"eligible"}]);
  expect(h.db.sqlite.prepare("SELECT * FROM play_profiles").all()).toHaveLength(1);
  expect(h.db.sqlite.prepare("SELECT * FROM projects").all()).toHaveLength(1);
  return {path, bytes, b, cover, coverId, release};
}

const claimRenewal = async () => PlayRenewalClaimSchema.parse(await data(rpc("claimRenewal", {})));
const signRenewal = (item: PlayRenewalClaim, checkId: string, result = "passed", hours = 24) =>
  signedCheck(item.build, checkId, item.purpose, item.lease.deviceProfile, item.challenge, result, hours);
const cards = async (profile: string) =>
  (await (await h.fetch(portal + "/api/v1/play/feed?profile=" + profile)).json() as {data: {cards: unknown[]}}).data.cards;

it("renews a sealed archived public head with independently signed, single-use device leases", async () => {
  const {path, b, bytes, cover, coverId, release} = await releaseForRenewal();
  const db = h.db.sqlite;
  await data(api(h, path, undefined, owner, {method:"DELETE"}));
  expect((await api(h, path)).status).toBe(404);
  const snapshot = () => db.prepare("SELECT * FROM studio_projects").all();
  const previous = snapshot();
  const old = db.prepare("SELECT * FROM studio_checks ORDER BY rowid").all();
  expect(old).toHaveLength(3);
  expect(await cards("desktop_pointer")).toHaveLength(1);
  expect(await cards("touch_portrait")).toHaveLength(1);
  h.clock.advanceSeconds(18 * 3600 - 1);
  await h.runScheduled();
  expect(await data(rpc("claimRenewal", {}))).toBeNull();
  expect(db.prepare("SELECT * FROM play_profile_checks WHERE next_attempt_at IS NOT NULL").all()).toHaveLength(0);
  h.clock.advanceSeconds(1);
  await h.runScheduled();
  expect(db.prepare("SELECT * FROM play_profile_checks WHERE next_attempt_at IS NOT NULL").all()).toHaveLength(2);
  h.clock.advanceSeconds(900);
  const [a,b2] = await Promise.all([claimRenewal(),claimRenewal()]);
  expect(a.lease.deviceProfile).not.toBe(b2.lease.deviceProfile);
  expect(a.lease.releaseId).toBe(release.releaseId);
  expect(a.targetBuildId).toBe(b.buildId);
  expect(a.play.splash.poster.digest).toBe(coverId);
  expect(await data(rpc("claimRenewal", {}))).toBeNull();
  const {lease} = a;
  const read = (digest: string) => rpc("readRenewalArtifact", {lease,digest});
  expect(new Uint8Array(await (await read(a.play.files[0]!.digest)).arrayBuffer())).toEqual(bytes);
  expect(new Uint8Array(await (await read(coverId)).arrayBuffer())).toEqual(cover);
  expect((await read(b.sourceManifestDigest)).status).toBe(404);
  for (const action of ["put","read","author","build","complete","operation","heartbeat"]) {
    expect((await rpc(action, {lease})).ok).toBe(false);
  }
  const signed = await signRenewal(a, "renewed");
  expect((await rpc("completeRenewal", {lease:b2.lease,signed})).status).toBe(403);
  expect((await rpc("completeRenewal", {lease,signed:{...signed, signature:"A".repeat(86)}})).status).toBe(403);
  expect((await rpc("completeRenewal", {lease,signed:await signRenewal(a,"long","passed",25)})).status).toBe(403);
  const revision = () => Number(db.prepare("SELECT play_catalog_revision AS n FROM community_feed_revision").get()!.n);
  const before = revision();
  const responses = await Promise.all([rpc("completeRenewal",{lease,signed}),rpc("completeRenewal",{lease,signed})]);
  expect(responses.map(r => r.status).sort()).toEqual([200,409]);
  expect(revision()).toBeGreaterThan(before);
  expect((await read(coverId)).status).toBe(409);
  expect(db.prepare("SELECT * FROM studio_checks ORDER BY rowid").all().slice(0,3)).toEqual(old);
  expect(db.prepare("SELECT * FROM studio_checks").all()).toHaveLength(4);
  expect(db.prepare("SELECT check_id FROM play_profile_checks WHERE device_profile=?").get(lease.deviceProfile))
    .toEqual({check_id:"renewed"});
  const failed = await signRenewal(b2,"regression","failed");
  expect(await data(rpc("completeRenewal",{lease:b2.lease,signed:failed}))).toMatchObject({status:"revoked"});
  expect(await cards(b2.lease.deviceProfile)).toEqual([]);
  expect(await cards(lease.deviceProfile)).toHaveLength(1);
  expect(snapshot()).toEqual(previous);
  expect(db.prepare("SELECT * FROM studio_operations").all()).toHaveLength(0);
  Object.assign(h.env,{STUDIO_CHECK_PUBLIC_KEY:"B".repeat(43)});
  expect(await cards(lease.deviceProfile)).toEqual([]);
});

it("rolls back both devices on an interrupted unpublish and fences both leases on success", async () => {
  const {release} = await releaseForRenewal();
  const db = h.db.sqlite;
  h.clock.advanceSeconds(18*3600);
  await h.runScheduled();
  h.clock.advanceSeconds(900);
  const first = await claimRenewal();
  const second = await claimRenewal();
  const remove = () => h.fetch(portal + "/api/v1/releases/" + release.releaseId,{
    method:"DELETE",headers:{authorization:"Bearer "+owner,"content-type":"application/json"},
    body:JSON.stringify({scope:"project"}),
  });
  db.exec("CREATE TRIGGER fail_end BEFORE UPDATE OF status ON releases BEGIN SELECT RAISE(ABORT,'test'); END;");
  expect((await remove()).status).toBe(500);
  expect(db.prepare("SELECT * FROM play_profile_checks WHERE eligibility='eligible' AND lease_owner IS NOT NULL").all())
    .toHaveLength(2);
  db.exec("DROP TRIGGER fail_end");
  expect((await remove()).status).toBe(200);
  expect(db.prepare("SELECT * FROM play_profile_checks WHERE eligibility='revoked' AND lease_owner IS NULL").all())
    .toHaveLength(2);
  for (const {lease,play} of [first,second])
    expect((await rpc("readRenewalArtifact",{lease,digest:play.files[0]!.digest})).status).toBe(409);
});

it("fails closed on real expiry, then recovers from the original seal without renewing boot", async () => {
  const expires = Date.now()+1400;
  h.clock.set(new Date(expires - 86400000));
  const {release} = await releaseForRenewal();
  expect(await cards("touch_portrait")).toHaveLength(1);
  await new Promise(resolve => setTimeout(resolve, expires - Date.now() + 10));
  h.clock.set(new Date());
  expect(await cards("touch_portrait")).toHaveLength(0);
  expect(await cards("desktop_pointer")).toHaveLength(0);
  await h.runScheduled();
  const claim = await claimRenewal();
  expect(h.db.sqlite.prepare("SELECT eligibility FROM play_profile_checks WHERE device_profile=?")
    .get(claim.lease.deviceProfile)).toEqual({eligibility:"pending"});
  const response = await data(rpc("completeRenewal",{lease:claim.lease,signed:await signRenewal(claim,"recovered")}));
  expect(response).toEqual({status:"renewed",checkId:"recovered"});
  expect(await cards(claim.lease.deviceProfile)).toHaveLength(1);
  expect(h.db.sqlite.prepare("SELECT studio_check_id FROM releases WHERE release_id=?").get(release.releaseId))
    .toEqual({studio_check_id:"boot1"});
  expect(h.db.sqlite.prepare("SELECT expires_at FROM studio_checks WHERE check_id='boot1'").get())
    .toEqual({expires_at:new Date(expires).toISOString()});
});

it("rebinds fresh boot evidence on visibility expansion without rewriting the original publication", async () => {
  const {release,b,path} = await releaseForRenewal();
  const visibility = (value: string) => h.fetch(portal + "/api/v1/releases/" + release.releaseId, {
    method:"PATCH",headers:{authorization:"Bearer "+owner,"content-type":"application/json"},
    body:JSON.stringify({visibility:value}),
  });
  expect((await visibility("unlisted")).status).toBe(200);
  h.clock.advanceSeconds(24*3600+1);
  expect((await visibility("public")).status).toBe(403);
  await data(api(h,path+"/commands",{commandId:"recheck",baseRevision:1,change:{kind:"check"}}));
  const {job:lease} = await data(rpc("claim",{}));
  await receipt(b,lease,"fresh_boot");
  await data(rpc("complete",{lease,buildId:b.buildId,checkId:"fresh_boot"}));
  expect((await visibility("public")).status).toBe(200);
  expect(h.db.sqlite.prepare(`SELECT r.studio_check_id,s.studio_check_id AS session,s.original_studio_check_id AS prior
    FROM releases r JOIN publish_sessions s USING(release_id)`).get())
    .toEqual({studio_check_id:"fresh_boot",session:"fresh_boot",prior:"boot1"});
  expect(await cards("desktop_pointer")).toEqual([]);
});

it("fences renewal heartbeats by the exact unexpired device lease", async () => {
  await releaseForRenewal();
  h.clock.advanceSeconds(18 * 3600);
  await h.runScheduled();
  h.clock.advanceSeconds(901);
  const {lease} = await claimRenewal();
  const other = await claimRenewal();
  h.clock.advanceSeconds(240);
  const beat = (value: object) => rpc("heartbeatRenewal", value);
  for (const patch of [{generation: lease.generation + 1}, {renewalKey: "a".repeat(64)}, {leaseOwner: "other"}])
    expect((await beat({...lease, ...patch})).status).toBe(409);
  const updated = await data(beat(lease));
  expect(updated).toEqual({...lease, leaseUntil: new Date(+h.clock.now() + 600_000).toISOString()});
  expect((await beat(lease)).status).toBe(409);
  const live = await data(beat(other.lease));
  h.clock.advanceSeconds(400);
  const signed = await signRenewal(other, "afterHeartbeat");
  expect((await rpc("completeRenewal", {lease: other.lease, signed})).status).toBe(409);
  expect(await data(rpc("completeRenewal", {lease: live, signed}))).toMatchObject({status: "renewed"});
  h.clock.advanceSeconds(201);
  expect((await beat(updated)).status).toBe(409);
});

it("prioritizes authors, backs off transient faults, warns before expiry and fences a withdrawn release", async () => {
  const {path,release} = await releaseForRenewal();
  const db = h.db.sqlite;
  h.clock.advanceSeconds(18 * 3600);
  await h.runScheduled();
  h.clock.advanceSeconds(900);
  const job = await data(api(h, path + "/commands", {commandId: "edit", baseRevision: 1,
    change:{kind:"prompt",prompt:"Make the fox blue"}}));
  expect(await data(rpc("claimRenewal",{}))).toBeNull();
  await data(api(h, "/jobs/" + job.jobId + "/cancel", {commandId:"stop"}));
  let claim = await claimRenewal();
  const {lease} = await claimRenewal();
  const other = lease.deviceProfile;
  const refund = async (item: PlayRenewalClaim) =>
    data(rpc("completeRenewal", {lease:item.lease,errorCode:"ISOLATION_UNAVAILABLE"}));
  for (const minutes of [15,30,60]) {
    const result = await refund(claim);
    expect(Date.parse(result.nextAttemptAt) - +h.clock.now()).toBe(minutes*60000);
    expect(await cards(claim.lease.deviceProfile)).toHaveLength(1);
    expect(await data(rpc("claimRenewal",{}))).toBeNull();
    h.clock.advanceSeconds(minutes*60);
    const next = await claimRenewal();
    expect(next.lease.renewalKey).not.toBe(claim.lease.renewalKey);
    expect(next.lease.generation).toBeGreaterThan(claim.lease.generation);
    claim = next;
  }
  expect(await refund(claim)).toEqual({status:"review"});
  expect(await data(rpc("claimRenewal",{}))).toBeNull();
  expect((await rpc("completeRenewal", {lease,errorCode:"STALE"})).status).toBe(409);
  const warn = vi.spyOn(console,"warn").mockImplementation(() => {});
  h.clock.advanceSeconds(3*3600+120);
  await h.runScheduled();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("play_receipt_expiring"));
  expect(db.prepare("SELECT last_renewal_error FROM play_profile_checks WHERE device_profile=?").get(other))
    .toEqual({last_renewal_error:"LEASE_EXPIRED"});
  h.clock.advanceSeconds(3600);
  expect(await cards(other)).toEqual([]);
  const stale = await claimRenewal();
  db.prepare("UPDATE releases SET status='taken_down' WHERE release_id=?").run(release.releaseId);
  expect((await rpc("completeRenewal",{lease:stale.lease,signed:await signRenewal(stale,"late")})).status).toBe(409);
  expect(db.prepare("SELECT * FROM play_profile_checks WHERE eligibility='revoked' AND lease_owner IS NULL").all())
    .toHaveLength(2);
});

const remixInfo = (id: string) => data(h.fetch(portal + "/api/v1/play/releases/" + id + "/remix"));
const sharePaths = (id: string) => {
  const project = h.db.sqlite.prepare("SELECT project_slug FROM releases WHERE release_id=?").get(id);
  return ["/g/" + id, "/p/" + project!.project_slug];
};

async function checkShare(path: string, id: string | null, lang = "en") {
  const response = await h.fetch(portal + path + "?lang=" + lang);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html.match(/href="\/create\?remix=[^"]+"/g) ?? []).toEqual(id ? ['href="/create?remix=' + id + '"'] : []);
  if (id) expect(html).toContain(lang === "zh" ? "改编同款" : "Remix");
  expect(html).not.toMatch(/studio\/remix|tenant\/|sourceManifestDigest/);
  return html;
}

it("keeps live static shares unlisted and uneditable even with an approved digest", async () => {
  h.clock.set(new Date());
  const {b, ctx, lease, play} = await privateBuild();
  Object.assign(h.env, {PLAY_FEED_ENABLED: "1", UGC_STATIC_PUBLISH_ENABLED: "1",
    UGC_SANDBOX_HOST_PATTERN: "g-{releaseId}.ugc.example", UGC_STATIC_KID: "scanner",
    UGC_STATIC_PUBLIC_KEY: h.env.STUDIO_CHECK_PUBLIC_KEY, STUDIO_CHECK_PUBLIC_KEY: "",
    UGC_BUILD_TOOLCHAIN: b.compilerDigest, UGC_REVIEW_VERSION: "review",
    UGC_MODERATION: {fetch: async (request: Request) => Response.json({state: "approved",
      digest: await sha256Hex(Buffer.from(request.headers.get("x-review-input")!, "base64url"))})}});
  await h.bucket.put("studio/approved/" + b.sourceManifestDigest, "v1");
  const manifestDigest = await digest(play);
  const claims = {ownerId: owner, projectId: b.projectId, revision: b.revision, studioBuildId: b.buildId,
    sourceDigest: b.sourceManifestDigest, artifactDigest: b.artifactDigest, manifestDigest,
    compilerDigest: b.compilerDigest, dependencyLock: b.dependencyLock, overlayDigest: b.overlayDigest,
    publishConfigDigest: b.publishConfigDigest, sdkVersion: b.runtimeVersion, scannerVersion: STATIC_SCANNER,
    policyVersion: b.policyVersion, issuerKid: "scanner", checkedAt: h.clock.now().toISOString(), result: "passed",
    challengeDigest: await sha256Hex(await staticChallenge(lease, b, manifestDigest))};
  const message = encoder.encode(STATIC_DOMAIN + encode(claims));
  await recordStatic(ctx, resolveCloudConfig(h.env), lease, {claims, signatureDigest: await sha256Hex(message),
    signature: bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, message)))});
  await commit(ctx, lease, {buildId: b.buildId});
  const path = "/projects/" + b.projectId;
  const cover = readFileSync(new URL("../../../../website/assets/covers/pixel-dash.webp", import.meta.url));
  const {coverId} = await data(api(h, path + "/covers?revision=1&buildId=" + b.buildId, undefined, owner, {
    method: "POST", body: cover, headers: {"content-type": "image/webp"},
  }));
  const input = {revision: 1, buildId: b.buildId, title: "Static", coverId, ifMetadataVersion: 0, expectedLatestReleaseId: null};
  expect((await api(h, path + "/publish", {...input, commandId: "bad", allowRemix: true})).status).toBe(403);
  const release = await data(api(h, path + "/publish", {...input, commandId: "good", allowRemix: false}));
  expect(release.channel).toBe("static");
  for (const url of sharePaths(release.releaseId)) await checkShare(url, null);
  expect(await remixInfo(release.releaseId)).toEqual({allowed: false, editableSnapshot: false});
});

it("only offers the owner an approved signed build and never upgrades a previous opt-out", async () => {
  Object.assign(h.env, {PLAY_FEED_ENABLED: "1"});
  const {b, input, path} = await project();
  const options = path + "/publish?buildId=" + b.buildId;
  const grant = "studio/approved/" + b.sourceManifestDigest;
  expect((await api(h, options, undefined, viewer)).status).toBe(404);
  expect(await data(api(h, options))).toEqual({eligible: false, defaultOn: false});
  expect((await api(h, path + "/publish", {...input, commandId: "forged", allowRemix: true})).status).toBe(403);
  await h.bucket.put(grant, "v1");
  Object.assign(h.env, {UGC_STATIC_PUBLISH_ENABLED: "1"});
  expect(await data(api(h, options))).toEqual({eligible: false, defaultOn: false});
  Object.assign(h.env, {UGC_STATIC_PUBLISH_ENABLED: "0"});
  const response = await api(h, options);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({ok: true, data: {eligible: true, defaultOn: true}});
  const {releaseId} = await data(api(h, path + "/publish", {...input, allowRemix: false}));
  expect(await data(api(h, options))).toEqual({eligible: true, defaultOn: false});
  expect(await remixInfo(releaseId)).toMatchObject({allowed: false, editableSnapshot: false});
  for (const url of sharePaths(releaseId)) await checkShare(url, null);
  expect([...h.bucket.objects.keys()].some(key => key.startsWith("studio/remix/"))).toBe(false);
});

it("pins every shared remix to its signed release and credits the exact original after republishing", async () => {
  Object.assign(h.env, {PLAY_FEED_ENABLED: "1"});
  const {b, input, path, play} = await project();
  await h.bucket.put("studio/approved/" + b.sourceManifestDigest, "v1");
  const publish = (commandId: string, title: string, expectedLatestReleaseId: string | null, allowRemix = true) =>
    data(api(h, path + "/publish", {...input, commandId, title, expectedLatestReleaseId, allowRemix}));
  const first = await publish("one", "First", null);
  const second = await publish("two", "Fox & Moon", first.releaseId);
  const [fixed, stable] = sharePaths(second.releaseId);
  for (const lang of ["en", "zh"]) {
    await checkShare(fixed!, second.releaseId, lang);
    await checkShare(stable!, second.releaseId, lang);
  }
  expect(await (await h.fetch(portal + fixed + "?embed=1")).text()).not.toContain("/create?remix=");
  const info = await remixInfo(second.releaseId);
  expect(info).toMatchObject({allowed: true, editableSnapshot: true, title: "Fox & Moon", releaseId: second.releaseId});
  expect(JSON.stringify(info)).not.toContain(b.sourceManifestDigest);
  const fork = await data(api(h, "/forks", {commandId: "copy", releaseId: second.releaseId,
    expectedManifestDigest: info.expectedManifestDigest}));
  const job = await data(api(h, "/projects/" + fork.projectId));
  const ctx = context(h);
  const lease = await claim(ctx, job.writerJobId, "builder");
  const next = await sealed(h, lease, await source());
  const hash = await storeJson(ctx, {...play, projectId: fork.projectId});
  await store(ctx, tenant(ctx) + "/build/" + next.buildId + "/play", hash, await sha256Hex(hash));
  await receipt(next, lease, "boot2");
  await commit(ctx, lease, {buildId: next.buildId});
  const child = await data(api(h, "/projects/" + fork.projectId + "/publish",
    {...input, buildId: next.buildId, commandId: "child", title: "New moon", allowRemix: true}));
  for (const url of sharePaths(child.releaseId)) {
    for (const lang of ["en", "zh"]) {
      const page = await checkShare(url, child.releaseId, lang);
      expect(page).toContain((lang === "zh" ? "改编自" : "Remixed from") + " Fox &amp; Moon v2");
      expect(page).toContain('href="/g/' + second.releaseId + '"');
      expect(page).not.toContain(fork.projectId);
    }
  }
  const third = await publish("three", "Third", second.releaseId);
  // Advancing the project pointer revokes the prior profile in migration 0009.
  expect(await checkShare(fixed!, null)).toContain('data-play-release-id="' + second.releaseId + '"');
  expect(await remixInfo(second.releaseId)).toEqual({allowed: false, editableSnapshot: false});
  await checkShare(stable!, third.releaseId);
  expect(info.expectedManifestDigest).not.toBe((await remixInfo(third.releaseId)).expectedManifestDigest);
  for (const url of sharePaths(child.releaseId))
    expect(await checkShare(url, child.releaseId)).toContain("Remixed from Fox &amp; Moon v2");
  await publish("four", "Fourth", third.releaseId, false);
  await checkShare(stable!, null);
  h.db.sqlite.prepare("UPDATE projects SET visibility='unlisted' WHERE project_key=?").run(b.projectId);
  for (const url of sharePaths(child.releaseId))
    expect(await checkShare(url, child.releaseId)).not.toContain("Fox &amp; Moon");
});

it.each(["author", "project", "release", "profile", "revocation", "grant", "license", "snapshot", "manifest", "noneditable"])(
  "denies both shares, anonymous provenance and a retained fork command after loss of %s permission", async kind => {
    Object.assign(h.env, {PLAY_FEED_ENABLED: "1"});
    const {b, input, path} = await project();
    const grant = "studio/approved/" + b.sourceManifestDigest;
    await h.bucket.put(grant, "v1");
    const {releaseId} = await data(api(h, path + "/publish", {...input, allowRemix: true}));
    const info = await remixInfo(releaseId);
    expect(info.allowed).toBe(true);
    const options = path + "/publish?buildId=" + b.buildId;
    expect(await data(api(h, options))).toEqual({eligible: true, defaultOn: true});
    const db = h.db.sqlite;
    if (kind === "author") db.exec("UPDATE releases SET allow_remix=0");
    if (kind === "project") db.exec("UPDATE projects SET visibility='unlisted'");
    if (kind === "release") db.exec("UPDATE releases SET visibility='unlisted'");
    if (kind === "profile") db.exec("UPDATE play_profiles SET eligibility='revoked'");
    if (kind === "revocation") db.prepare("INSERT INTO official_revocations_v2 VALUES ('release',?,?,'incident')")
      .run(releaseId, h.clock.now().toISOString());
    if (kind === "grant") await h.bucket.delete(grant);
    if (kind === "license") await h.bucket.put(grant, "other");
    if (kind === "snapshot") await h.bucket.delete("studio/remix/" + releaseId + "/manifest/" + b.sourceManifestDigest);
    if (kind === "manifest") db.exec("UPDATE play_profiles SET declarations_json='{}'");
    if (kind === "noneditable") {
      const m = JSON.parse(String(db.prepare("SELECT declarations_json FROM play_profiles").get()!.declarations_json));
      m.remix.editableSnapshot = false;
      db.prepare("UPDATE play_profiles SET declarations_json=?,manifest_digest=?")
        .run(JSON.stringify(m), await sha256Hex(JSON.stringify(m)));
    }
    expect(await remixInfo(releaseId)).toMatchObject({allowed: false, editableSnapshot: false});
    expect(await data(api(h, options))).toMatchObject({defaultOn: false});
    for (const url of sharePaths(releaseId)) await checkShare(url, null);
    const retained = {commandId: "late", releaseId, expectedManifestDigest: info.expectedManifestDigest};
    expect((await api(h, "/forks", retained, viewer)).status).toBe(410);
    expect((await api(h, "/projects", {...retained, kind: "remix", prompt: "", constraints: []}, viewer)).status).toBe(410);
  });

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

it.each(["mismatch", "matched", "wrong-plan", "pending"] as const)(
  "keeps the signed rule observation private and independent of device eligibility (%s)", async mode => {
    const quote = "Only one purchase";
    const design = {schemaVersion: 1, gameTitle: "Shop", engineId: "phaser-2d", creatorRequest: quote,
      coreFantasy: "Run a shop", coreLoop: "Buy once", keyChoices: ["Buy"], lockedRules: [],
      visualDirection: {palette: [], camera: "fixed", readabilityHierarchy: ["coins"], uiSafeZones: "edges"},
      audioDirection: {mood: "quiet"}, experienceProbe: {
        action: "Buy", expected: "One item", metric: {name: "items", equals: 1},
        desktop: [{type: "key", code: "Space"}], mobile: [{type: "tap", at: {x: 0.5, y: 0.5}}],
      }, gameplayRule: mode === "pending" ? {kind: "pending", quote} :
        {kind: "contrast", quote, path: "repeat", expected: "Denied", metric: {name: "denied", equals: true}}};
    const {lease, b} = await privateBuild(design);
    await receipt(b, lease, "boot");
    const profile = "touch_portrait";
    const challenge = await data(rpc("challenge", {lease, buildId: b.buildId, purpose: "play", deviceProfile: profile}));
    const plan = declaredRule(design);
    expect(plan).toBeDefined();
    if (mode !== "pending" && "boundGameplayContrast" in protocol) expect(plan).not.toBe("pending");
    const rule = {profile, sourceManifestDigest: b.sourceManifestDigest, phase: "contrast",
      planDigest: mode === "wrong-plan" ? hex("0") : await digest(plan),
      result: mode === "matched" ? "matched" : "mismatch"};
    await data(rpc("receipt", {lease, signed: await signedCheck(b, "touch", "play", profile, challenge, "passed", 24, {rule})}));
    await data(rpc("complete", {lease, buildId: b.buildId, ruleDeclared: true, checks: [
      {purpose: "boot", profile: "desktop_pointer", result: "passed"}, {purpose: "play", profile, result: "passed"},
    ]}));
    const path = "/projects/" + b.projectId;
    const load = (opt: boolean) => data(api(h, path, undefined, owner, {headers: {accept: STUDIO_V2_ACCEPT,
      ...(opt ? {"x-studio-rule-checks": "1"} : {})}}));
    const msg = (await load(true)).messages.items.at(-1);
    const legacy = (await load(false)).messages.items.at(-1);
    expect(legacy.meta.ruleChecks).toBeUndefined();
    expect(legacy.meta.error).toBeUndefined();
    expect(legacy.body).toBe("Startup check passed.");
    const expected = plan === "pending" || mode === "wrong-plan" ? "unverified" : mode;
    expect(msg.meta.ruleChecks.map((c: {result: string}) => c.result)).toEqual(["unverified", expected]);
    expect(msg.meta.checks[1].result).toBe("passed");
    expect(msg.kind).toBe(expected === "mismatch" ? "repair" : "assistant");
    expect(h.db.sqlite.prepare("SELECT count(*) n FROM studio_operations").get()?.n).toBe(0);
    if (expected === "mismatch") {
      expect(msg.meta.error.code).toBe("RULE_MISMATCH");
      await data(api(h, path + "/commands", {commandId: "fix", baseRevision: 1,
        change: {kind: "repair", diagnosticId: lease.jobId}}));
      const job = await data(rpc("claim", {}));
      expect(job.ruleChecks).toEqual(msg.meta.ruleChecks);
      expect(job.command.change.prompt).toContain("contrast");
      expect(job.command.change.prompt).toContain("latest explicit creator instruction takes priority");
      expect(job.command.change.prompt).toContain("request_decision before making changes");
      expect(job.command.change.prompt).not.toContain("Preserve the expected outcomes");
    }
  });

it.each(["repair", "edit", "missing", "lost-proof", "lost-note", "wrong", "expired", "rechecked", "older"] as const)(
  "binds device diagnostics to the current checked version (%s)", async mode => {
    const {path, b, send} = await project(false);
    if (mode === "older") await data(api(h, path + "/commands", {
      commandId: "restore", baseRevision: 1, change: {kind: "restore", revision: 1},
    }));
    expect((await send()).status).toBe(202);
    const {job: lease} = await data(rpc("claim", {}));
    await receipt(b, lease, "boot2");
    await receipt(b, lease, "keyboard", "play", "desktop_pointer");
    const profile = "touch_portrait";
    const challenge = await data(rpc("challenge", {lease, buildId: b.buildId, purpose: "play", deviceProfile: profile}));
    if (mode !== "missing") {
      const signed = await signedCheck(b, "touch", "play", profile, challenge, "failed", 24,
        {failureReason: mode === "wrong" ? "PAUSE_DRIFT" : "NO_INPUT_DELTA"});
      await data(rpc("receipt", {lease, signed}));
      if (mode === "lost-proof") {
        const key = await h.bucket.get(tenant(context(h)) + "/receipt/touch");
        await h.bucket.delete(tenant(context(h)) + "/cas/" + await key!.text());
      }
    }
    const checks = [{purpose: "boot", profile: "desktop_pointer", result: "passed"},
      {purpose: "play", profile, result: "failed", reason: "NO_INPUT_DELTA"},
      {purpose: "play", profile: "desktop_pointer", result: "passed"}];
    await data(rpc("complete", {lease, buildId: b.buildId, checkId: "boot2", checks}));
    const work = await data(api(h, path, undefined, owner, {headers: {accept: STUDIO_V2_ACCEPT}}));
    const msg = work.messages.items.at(-1);
    expect(work.activeJob).toBeNull();
    expect(h.db.sqlite.prepare("SELECT count(*) AS n FROM studio_operations").get()?.n).toBe(0);
    const repair = {kind: "repair", diagnosticId: lease.jobId};
    const submit = () => api(h, path + "/commands", {baseRevision: 1, commandId: "followup",
      change: mode === "edit" ? {kind: "prompt", prompt: "Make it blue"} : repair});
    if (["wrong","missing","lost-proof","older"].includes(mode)) {
      expect(msg.meta.error?.repairable).not.toBe(true);
      if (mode !== "older") expect(msg.meta.checks[1].result).toBe("unverifiable");
      expect((await submit()).status).toBe(mode === "older" ? 409 : 422);
      return;
    }
    expect(msg).toMatchObject({kind: "repair", revision: 1, meta: {checks,
      error: {code: "NO_INPUT_DELTA", diagnosticId: lease.jobId, repairable: true}}});
    expect((await api(h, path + "/commands", {baseRevision: 1, commandId: "other", change: repair}, viewer)).status).toBe(404);
    if (mode === "lost-note") {
      const row = h.db.sqlite.prepare("SELECT checkpoint_digest FROM studio_jobs WHERE job_id=?").get(lease.jobId)!;
      await h.bucket.delete(tenant(context(h)) + "/cas/" + row.checkpoint_digest);
      expect((await submit()).status).toBe(422);
      await data(api(h, path + "/commands", {baseRevision: 1, commandId: "manual",
        change: {kind: "prompt", prompt: "Make it blue"}}));
      expect((await data(rpc("claim", {}))).deviceChecks).toBeUndefined();
      return;
    }
    if (mode === "expired") h.clock.advanceSeconds(3601);
    if (mode === "rechecked") {
      await data(api(h, path + "/commands", {baseRevision: 1, commandId: "recheck", change: {kind: "check"}}));
      const {job: again} = await data(rpc("claim", {}));
      await receipt(b, again, "nowGood", "play", profile);
      await data(rpc("complete", {lease: again, buildId: b.buildId, checkId: "boot2"}));
    }
    if (mode === "expired" || mode === "rechecked") {
      expect((await submit()).status).toBe(422);
      return;
    }
    // A play failure is not a boot failure. Never start repairs on publish.
    expect(await data(send())).toMatchObject({state: "published"});
    const task = await data(submit());
    expect(await data(submit())).toEqual(task);
    const next = await data(rpc("claim", {}));
    expect(next.job.jobId).toBe(task.jobId);
    expect(next.deviceChecks).toEqual(checks);
    expect(next.command.change.prompt).toContain(mode === "repair" ? "NO_INPUT_DELTA" : "Make it blue");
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
  expect(release.feed).toEqual([{deviceProfile: "desktop_pointer", status: "eligible"},
    {deviceProfile: "touch_portrait", status: "pending"}]);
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

it("reserves renewal turns across projects without churning the catalog during a lease", async () => {
  await releaseForRenewal();
  const db = h.db.sqlite;
  const rev = () => db.prepare("SELECT play_catalog_revision FROM community_feed_revision").get();
  const before = rev();
  h.clock.advanceSeconds(18*3600);
  await h.runScheduled();
  h.clock.advanceSeconds(901);
  db.exec(`INSERT INTO studio_projects(project_id,owner_id,engine,created_at,updated_at)
    VALUES('unrelated','${owner}','phaser-2d','now','now');
    INSERT INTO studio_jobs(job_id,project_id,user_id,command_id,payload_digest,base_revision,kind,stage,status,claimable_at)
    VALUES('writer','unrelated','${owner}','edit','hash',0,'build','built','queued','2000-01-01');
    UPDATE studio_projects SET writer_job_id='writer' WHERE project_id='unrelated';`);
  expect(await data(rpc("claim",{includeRenewal:true}))).toEqual({renewalDue:true});
  const a = await claimRenewal();
  const signed = await signRenewal(a,"beforeHeartbeat");
  h.clock.advanceSeconds(200);
  const lease = await data(rpc("heartbeatRenewal",a.lease));
  db.exec("UPDATE releases SET view_count=view_count+1");
  expect(rev()).toEqual(before);
  expect(()=>db.exec("UPDATE play_profile_checks SET claimed_at=updated_at WHERE lease_owner IS NOT NULL")).toThrow(/Immutable/);
  expect(await data(rpc("completeRenewal",{lease,signed}))).toMatchObject({status:"renewed"});
});

it("moves to pending while extending a lease across real v1 expiry", async () => {
  const expiry = Date.now()+1500;
  h.clock.set(new Date(expiry-86400000));
  await releaseForRenewal();
  h.clock.set(new Date(expiry-1000));
  await h.runScheduled();
  const claim = await claimRenewal();
  await new Promise(resolve=>setTimeout(resolve,expiry-Date.now()+10));
  h.clock.set(new Date());
  const lease = await data(rpc("heartbeatRenewal",claim.lease));
  expect(h.db.sqlite.prepare("SELECT eligibility FROM play_profile_checks WHERE lease_owner=?").get(lease.leaseOwner))
    .toEqual({eligibility:"pending"});
  expect(await data(rpc("completeRenewal",{lease,signed:await signRenewal(claim,"midlease")}))).toMatchObject({status:"renewed"});
});

async function certified() {
  const {b,release} = await releaseForRenewal();
  const cert = await crypto.subtle.generateKey("Ed25519",true,["sign","verify"]) as webcrypto.CryptoKeyPair;
  const permit = await crypto.subtle.generateKey("Ed25519",true,["sign","verify"]) as webcrypto.CryptoKeyPair;
  const raw = async (k:webcrypto.CryptoKeyPair) => bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw",k.publicKey)));
  const root = {key:await raw(cert),policyVersion:"p1",probePlanVersion:"plan1",trustGeneration:1,
    runnerEnvironment:"ci_linux",browserVersion:"159.0",toolchainDigest:hex("a")};
  const certToken = "cert".repeat(10);
  const permitToken = "grant".repeat(10);
  Object.assign(h.env,{PLAY_LEGACY_RENEWAL_ENABLED:"0",PLAY_CERTIFIER_TOKEN:certToken,PLAY_PERMIT_TOKEN:permitToken,
    PLAY_OFFICIAL_PROJECTS:JSON.stringify({[b.projectId]:"Little Fox"}),PLAY_CERT_KEYS:JSON.stringify({old:root}),
    PLAY_PERMIT_KEYS:JSON.stringify({permit:await raw(permit)}),PLAY_PERMIT_KID:"permit",
    PLAY_PERMIT_PRIVATE_KEY:bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8",permit.privateKey)))});
  const {releaseId} = release;
  const deviceProfile = "desktop_pointer";
  const input = {releaseId,deviceProfile};
  expect((await rpc("officialTarget",input)).status).toBe(401);
  const action = (name:string,value:object) => api(h,"/supervisor/"+name,value,certToken);
  const target = await data(action("officialTarget",input));
  expect(target.title).toBe("Little Fox");
  expect((await action("readOfficialArtifact",{...input,manifestDigest:target.manifestDigest,digest:target.play.files[0].digest})).ok).toBe(true);
  const issue = async (verdict:string,certificationId:string) => {
    const {key,...attributes} = root;
    const claims = {...attributes,...input,projectId:b.projectId,buildId:b.buildId,title:target.title,certificationId,
      artifactDigest:b.artifactDigest,manifestDigest:target.manifestDigest,outputDigest:hex("d"),purpose:"play",
      kid:"old",checkedAt:h.clock.now().toISOString(),expiresAt:new Date(+h.clock.now()+30*86400000).toISOString(),verdict};
    const signature = bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("Ed25519",cert.privateKey,
      encoder.encode(OFFICIAL_CERT_DOMAIN+encode(claims)))));
    expect((await action("recordOfficial",{claims:{...claims,outputDigest:hex("e")},signature})).status).toBe(403);
    expect(await data(action("recordOfficial",{claims,signature}))).toEqual({certificationId,verdict});
  };
  await issue("passed","proof");
  return {releaseId,issue,root,permitToken};
}

it("refreshes only integrity permits with paginated R2 listings, rotated keys and disabled legacy checks", async () => {
  const {root,permitToken,releaseId} = await certified();
  const db = h.db.sqlite;
  const proofs = db.prepare("SELECT * FROM official_certifications_v2").all();
  const receipts = db.prepare("SELECT * FROM studio_checks").all();
  expect(()=>db.exec("UPDATE official_certifications_v2 SET signature='bad'")).toThrow(/append-only/);
  expect(()=>db.exec("DELETE FROM official_distribution_permits_v2")).toThrow(/append-only/);
  const prior = h.env.PLAY_CERT_KEYS;
  Object.assign(h.env,{PLAY_CERT_KEYS:"{}"});
  expect(await cards("desktop_pointer")).toHaveLength(1);
  Object.assign(h.env,{PLAY_CERT_KEYS:prior});
  const first = db.prepare("SELECT * FROM official_distribution_permits_v2").get()!;
  expect(Date.parse(String(first.expires_at))-Date.parse(String(first.issued_at))).toBe(86400000);
  Object.assign(h.env,{PLAY_CERT_KEYS:JSON.stringify({old:root,new:{...root,key:h.env.STUDIO_CHECK_PUBLIC_KEY}})});
  const list = h.bucket.list.bind(h.bucket);
  const spy = vi.spyOn(h.bucket,"list").mockImplementation(options=>list({...options,limit:1}));
  h.clock.advanceSeconds(19*3600);
  await h.runScheduled();
  expect(spy.mock.calls.some(([opt])=>opt?.cursor)).toBe(true);
  expect(db.prepare("SELECT * FROM official_distribution_permits_v2").all()).toHaveLength(2);
  expect(db.prepare("SELECT * FROM play_profile_checks WHERE next_attempt_at IS NOT NULL").all()).toEqual([]);
  h.clock.advanceSeconds(6*3600);
  expect(await cards("desktop_pointer")).toHaveLength(1);
  expect(await cards("touch_portrait")).toHaveLength(0);
  const share = () => h.fetch(portal + "/g/" + releaseId).then(response => response.text());
  expect(await share()).toContain('data-src="https://g-' + releaseId);
  expect(db.prepare("SELECT * FROM official_certifications_v2").all()).toEqual(proofs);
  expect(db.prepare("SELECT * FROM studio_checks").all()).toEqual(receipts);
  spy.mockImplementation(async opts=>({...await list(opts),truncated:true,cursor:"same"}));
  expect(await data(api(h,"/supervisor/refreshOfficial",{},permitToken))).toBe(0);
  expect(await cards("desktop_pointer")).toEqual([]);
  spy.mockRestore();
  h.clock.advanceSeconds(24*3600);
  expect(await cards("desktop_pointer")).toEqual([]);
  expect(await data(api(h,"/supervisor/refreshOfficial",{},permitToken))).toBe(1);
  expect(await cards("desktop_pointer")).toHaveLength(1);
  h.clock.advanceSeconds(31*86400);
  expect(await share()).not.toContain("data-src=");
  expect(await data(api(h,"/supervisor/refreshOfficial",{},permitToken))).toBe(0);
  expect(await cards("desktop_pointer")).toEqual([]);
});

it.each([["kid","old"],["kid","permit"],["certification","proof"],["release",""],["failed",""]])
  ("blocks stale v1 fallback on %s %s across feed, manifest, mount and observations",async (scope,value)=>{
    const {releaseId,issue} = await certified();
    const base = portal+"/api/v1/play";
    const page = await data(h.fetch(base+"/feed?profile=desktop_pointer&sessionId=test"));
    const {ticket,candidateId,projectIdentity} = page.cards[0];
    const query = new URLSearchParams({ticket,candidateId,projectIdentity,batchId:page.batchId,profile:"desktop_pointer"});
    const headers = {cookie:"__Host-pm_play=test",origin:portal,"content-type":"application/json"};
    const manifest = () => h.fetch(base+"/releases/"+releaseId+"/manifest?"+query,{headers});
    const mount = () => h.fetch(portal+"/play/mount/"+releaseId+"?"+query,{headers});
    expect((await manifest()).ok).toBe(true);
    expect((await mount()).ok).toBe(true);
    if (scope==="failed") { h.clock.advanceSeconds(1); await issue("failed","regression"); }
    else h.db.sqlite.prepare("INSERT INTO official_revocations_v2 VALUES (?,?,?,'incident')")
      .run(scope,value||releaseId,h.clock.now().toISOString());
    expect(await cards("desktop_pointer")).toEqual([]);
    expect((await manifest()).ok).toBe(false);
    expect((await mount()).ok).toBe(false);
    expect((await h.fetch(base+"/observations",{method:"POST",headers,body:JSON.stringify({
      batchId:page.batchId,sessionId:"test",observations:[{ticket,candidateId,projectIdentity,releaseId,seq:1,seen:true,
        activeMs:1000,replayCount:0,completed:false}]})})).status).toBe(403);
    if (scope!=="release") expect(await cards("touch_portrait")).toHaveLength(1);
  });
