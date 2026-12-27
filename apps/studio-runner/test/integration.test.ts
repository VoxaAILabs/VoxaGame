import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { checkPolicies, type ProbeEvidence } from "@pressmake/playtest/voxa-play";
import { PlayFeedPageSchema } from "@pressmake/cloud-contract";
import { api, context, data, harness, owner, portal, viewer } from "../../pressmake-cloud/test/studio/harness.js";
import { readJson, storeJson, tenant } from "../../pressmake-cloud/src/studio/sources.js";
import { openAccount, reclaimExpired, sealCatalogSource } from "../../pressmake-cloud/src/studio/index.js";
import { verifyReceipt } from "../../pressmake-cloud/src/studio/receipts.js";
import { buildFileKey } from "../../pressmake-cloud/src/studio/builds.js";
import { compile } from "../src/build/isolated.js";
import { BuildDiagnosticsError } from "../src/launcher.js";
import { checkRoute, linuxWorkers } from "../src/linux.js";
import { ControlHttp } from "../src/control-http.js";
import { runNext, type Runtime } from "../src/daemon.js";
import { catalog, scaffoldOfficial, templateVersion } from "../src/catalog.js";
import { CloudRouter, digest, type AuthorTool } from "../src/author/index.js";
import { attestationBytes, runCheck, type AttestedOutput } from "../src/check/index.js";
import { deployment, pin, play, secret, stream } from "./author/support.js";
import { brokenConstraints } from "./author/project-json.fixture.js";
import { image, width, height } from "./author/pixels.js";
import { auditStatic } from "./static-browser.js";
import { CloudD1Repo } from "../../pressmake-cloud/src/storage/d1-repo.js";
import { hashWithPepper } from "../../pressmake-cloud/src/auth/pkce.js";
import { auditWaveC } from "./wave-c-browser.js";
import { defaultComposeContext } from "../src/author/context.js";
import { auditMoment, prepareLamp } from "./live-moment-browser.js";
import { auditWorkspace } from "./workspace-browser.js";
import { projectVersionDecision } from "@pressmake/core/authoring";
import { criticReply } from "./author/critic-fixture.js";
import { buildStaticHumanoidGlb } from "@pressmake/core/test-fixtures";
import { createConfiguredNodeIO, readOptimizationDocument, runLocalHumanoidAutoRig } from "@pressmake/core";
import { media, providers } from "../src/main.js";
import {
  createCloudStudioTransport,
  buildComparisonSideFromBuild,
  evaluatePairedComparison,
} from "../../../packages/studio-ui/src/runtime/index.js";

const keys = generateKeyPairSync("ed25519");
const signer = generateKeyPairSync("ed25519");
const toolchain = "b".repeat(64);
const token = "local-test-credential".repeat(2);
const signal = new AbortController().signal;

// Deterministic isolated process double. The real verifier binds every claim,
// validates evidence and signs it. The Worker verifies with a public key only.
async function check(
  { build, play: manifest, jobId, purpose, profile, challenge }: Parameters<NonNullable<Runtime["check"]>>[0],
  observed?: ProbeEvidence,
) {
  const { policy } = checkRoute(purpose, profile);
  const { width, height } = checkPolicies[policy];
  const step = {
    hitTarget: true,
    inputObserved: true,
    before: digest(0),
    controlBefore: digest(0),
    after: digest(1),
    controlAfter: digest(2),
    changedPixels: 100,
    baselinePixels: 0,
    motionPixels: 100,
  };
  const paused = { tick: 8, score: 0, dtMs: 16 };
  let result: AttestedOutput;
  const report = await runCheck(
    { jobId, toolchainDigest: toolchain, manifestDigest: digest(manifest) },
    {
      challenge,
      input: {
        build,
        manifest,
        policy,
        policyVersion: "v1",
      },
      trust: {
        toolchainDigest: toolchain,
        checkerIdentity: "checker",
        supervisorPublicKey: signer.publicKey,
        receiptPrivateKey: keys.privateKey,
        validityMs: 86_400_000,
      },
      supervisor: {
        async stageCheck(plan, bytes) {
          expect(plan.request.manifestDigest).toBe(sha256Hex(bytes));
        },
        async launch(_task, request) {
          const bytes = Buffer.from(
            JSON.stringify({
              request,
              policy,
              policyVersion: "v1",
              checkerIdentity: "checker",
              challenge,
              artifactDigest: build.artifactDigest,
              result: "passed",
              environment: {
                environmentClass: "headless_chromium",
                gpuBackend: "software",
                browserSandboxActive: true,
              },
              evidence: observed ?? {
                boot: {
                  viewport: { width, height },
                  reported: { width, height },
                  nonBlank: true,
                  frameDigest: digest(3),
                },
                pageErrors: 0,
                missingAssets: 0,
                blockedRequests: 0,
                feed: {
                  start: step,
                  action: step,
                  hidden: true,
                  audible: false,
                  audioState: "muted",
                  paused,
                  held: paused,
                  resumed: { ...paused, tick: 12 },
                  pauseFrame: digest(4),
                  heldFrame: digest(4),
                  pauseChangedPixels: 0,
                  pauseSolidPatch: false,
                  disposed: true,
                },
              },
            }),
          );
          const attestation = {
            task: "check" as const,
            request,
            checkerIdentity: "checker",
            browserSandboxActive: true,
            outputDigest: sha256Hex(bytes),
          };
          result = {
            bytes,
            attestation,
            signature: sign(null, attestationBytes(attestation), signer.privateKey).toString("base64url"),
          };
          return attestation;
        },
        async readAttestedOutput() {
          return result;
        },
      },
    },
  );
  if (report.result !== "passed") throw Error(report.reason);
  return report.receipt;
}

async function setup(live = false, captureCover = false, failProfile?: "touch_portrait" | "desktop_pointer", lamp = false) {
  const h = await harness();
  h.clock.set(new Date(Date.now()));
  Object.assign(h.env, {
    PLAY_FEED_ENABLED: "1",
    STUDIO_RUNNER_TOKEN: token,
    STUDIO_CHECKER_ID: "checker",
    STUDIO_POLICY_VERSION: "v1",
    STUDIO_CHECK_TOOLCHAIN: toolchain,
    STUDIO_CHECK_PUBLIC_KEY: keys.publicKey.export({ format: "jwk" }).x,
  });
  const dir = await mkdtemp(join(tmpdir(), "official-"));
  const template = { templateId: "gate-rush", templateVersion: templateVersion("gate-rush") };
  try {
    const manifest = await scaffoldOfficial(template.templateId as "gate-rush", dir);
    if (lamp) await prepareLamp(dir, manifest);
    const hash = await sealCatalogSource(context(h), template, {
      manifest,
      read: (path) => readFile(join(dir, path)),
    });
    await h.bucket.put("studio/approved/" + hash, "license1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const queue: AuthorTool[] = [
    { name: "apply_tuning_patch", key: "forwardSpeed", value: 270, path: "src/config.json", parentRevision: 1 },
    play,
  ];
  const send: typeof fetch = async (url, init) => {
    const res = await h.fetch(String(url), init);
    if (!res.ok) throw Error(String(url) + " " + res.status + " " + (await res.text()));
    return res;
  };
  let initial!: Parameters<NonNullable<Runtime["check"]>>[0];
  const runtime: Runtime = {
    http: new ControlHttp(portal, token, send),
    toolchain,
    checker: { id: "checker", toolchain },
    version: "v1",
    providers({ source }) {
      const { engine, engineVersion, runtimeVersion, dependencyLock } = source;
      return {
        router: new CloudRouter([deployment(async () => stream("deepseek", queue.shift()!))]),
        policy: {
          toolchainDigest: toolchain,
          permittedProviders: ["deepseek"],
          allowExternalAssets: false,
          media: {},
          text: { choice: pin, billingUnit: "tokens", budget: 1000 },
          source: {
            maxBytes: 1e8,
            maxFiles: 1000,
            maxTextBytes: 1e6,
            tuningFiles: ["src/config.json"],
            locks: [{ engine, engineVersion, runtimeVersion, digest: dependencyLock, pinned: [] }],
          },
        },
      };
    },
    build: (input, dir, signal) => compile(input, join(dir, "input/source"), join(dir, "out/artifact"), signal),
    async check(input) {
      initial ??= input;
      if (input.purpose === "play" && input.profile === failProfile)
        return { purpose: input.purpose, profile: input.profile, result: "failed", reason: "PAUSE_DRIFT" };
      let evidence: ProbeEvidence | undefined;
      if (live) {
        const { chromium } = await import("playwright-core");
        const { collectVoxaPlayEvidence, voxaPlayChromiumArgs } = await import("@pressmake/playtest/voxa-play");
        const { sealedArtifact, probeInput } = await import("../src/check/contract.js");
        const browser = await chromium.launch({
          headless: true,
          chromiumSandbox: true,
          args: [...voxaPlayChromiumArgs],
          executablePath: process.env.VOXA_WEB_SMOKE,
        });
        try {
          const probe = probeInput({
            jobId: input.jobId,
            build: input.build,
            manifest: input.play,
            policy: checkRoute(input.purpose, input.profile).policy,
            policyVersion: "v1",
            checkerIdentity: "checker",
            challenge: input.challenge,
            toolchainDigest: toolchain,
          });
          evidence = await collectVoxaPlayEvidence(
            browser,
            { ...sealedArtifact(input.play), outDir: join(input.dir, "out/artifact") },
            probe,
          );
          expect(evidence.boot.nonBlank).toBe(true);
          if (input.purpose === "play") expect(evidence.feed?.disposed).toBe(true);
        } finally {
          await browser.close();
        }
      }
      const receipt = await check(input, evidence);
      expect(await verifyReceipt({ ...receipt, outputDigest: digest("forged") }, h.env, input.build)).toBe(false);
      expect(await verifyReceipt({ ...receipt, signature: "A".repeat(86) }, h.env, input.build)).toBe(false);
      expect(await verifyReceipt(receipt, h.env, { ...input.build, buildId: "other" })).toBe(false);
      h.clock.set(new Date(Date.now() + 1000));
      return receipt;
    },
  };
  const transport = (user: string) =>
    createCloudStudioTransport({
      baseOrigin: portal,
      fetchImpl: send,
      headers: () => ({ authorization: "Bearer " + user }),
    });
  const j = await transport(owner).start(
    { kind: "template", ...template, commandId: "first", prompt: "", constraints: [] },
    signal,
  );
  expect((await api(h, "/supervisor/claim", {})).status).toBe(401);
  expect((await api(h, "/supervisor/claim", {}, token, { headers: { origin: portal } })).status).toBe(401);
  await runNext(runtime, signal);
  if (lamp) return { h, runtime, releaseId: "", transport, queue, send, initial };
  const snap = await transport(owner).fetchProgressSnapshot(j.jobId, signal);
  const input = {
    projectId: j.projectId,
    revision: 1,
    buildId: snap.data.buildId,
    title: "Gate Rush",
    commandId: "release",
    allowRemix: true,
  };
  expect((await api(h, "/publish", input, viewer)).status).toBe(404);
  if (captureCover && await auditWorkspace(h, j.projectId, "cover")) {
    const {published} = await transport(owner).loadWorkspace(j.projectId, signal);
    expect(published?.cover?.buildId).toBe(initial.build.buildId);
    return {h, runtime, releaseId: published!.releaseId, transport, queue, send, initial};
  }
  const { releaseId } = await data(api(h, "/publish", input));
  expect(await data(api(h, "/publish", input))).toEqual({ releaseId });
  return { h, runtime, releaseId, transport, queue, send, initial };
}

it("publishes a sealed formal build through static-only scope with zero browser checks", async () => {
  const { h, runtime, transport } = await setup();
  const db = h.db.sqlite;
  const staticKeys = generateKeyPairSync("ed25519");
  const check = vi.fn(runtime.check!);
  try {
    const before = db.prepare("SELECT * FROM studio_checks ORDER BY rowid").all();
    Object.assign(h.env, {UGC_STATIC_PUBLISH_ENABLED: "1", UGC_TRIAL_FEED_ENABLED: "1",
      UGC_SANDBOX_HOST_PATTERN: "g-{releaseId}.ugc.example", UGC_STATIC_KID: "scanner",
      UGC_STATIC_PUBLIC_KEY: staticKeys.publicKey.export({format:"jwk"}).x,
      UGC_BUILD_TOOLCHAIN: toolchain, UGC_REVIEW_VERSION: "moderation1"});
    const j = await transport(owner).start({kind:"template", templateId:"gate-rush",
      templateVersion: templateVersion("gate-rush"), commandId:"static1", prompt:"", constraints:[]}, signal);
    expect(await runtime.http.claim(signal)).toBeNull();
    const signStatic = vi.fn((bytes: Uint8Array) => {
      h.clock.set(new Date(Date.now() + 1000));
      return sign(null, bytes, staticKeys.privateKey).toString("base64url");
    });
    const http = new ControlHttp(portal, token, async (url, init) => {
      if (String(url).endsWith("/staticChallenge")) {
        const {lease,buildId} = JSON.parse(String(init?.body));
        for (const purpose of ["boot","play"]) {
          expect((await api(h, "/supervisor/challenge", {lease,buildId,purpose,checkScope:"full_signed"}, token)).status).toBe(403);
        }
        expect((await api(h, "/supervisor/complete", {lease,buildId}, token)).status).toBe(403);
      }
      if (String(url).endsWith("/staticAttestation")) {
        const {lease,signed} = JSON.parse(String(init?.body));
        const invalid = {...signed,signature:"A".repeat(86)};
        expect((await api(h, "/supervisor/staticAttestation", {lease,signed:invalid}, token)).status).toBe(403);
      }
      return h.fetch(String(url),init);
    });
    await runNext({...runtime, http, check, staticSigner:{issuer:"scanner", sign:signStatic}}, signal);
    expect(check).not.toHaveBeenCalled();
    expect(signStatic).toHaveBeenCalledOnce();
    expect(db.prepare("SELECT result FROM studio_static_attestations").all()).toEqual([{result:"passed"}]);
    const snap = await transport(owner).fetchProgressSnapshot(j.jobId, signal);
    expect(snap.data.status).toBe("succeeded");
    const buildId = snap.data.buildId!;
    const path = "/projects/" + j.projectId;
    const cover = await readFile(new URL("../../../website/assets/covers/gate-rush.webp", import.meta.url));
    const {coverId} = await data(api(h, path + "/covers?revision=1&buildId=" + buildId, undefined, owner, {
      method:"POST", body:cover, headers:{"content-type":"image/webp"},
    }));
    const payload = {recommend:true, commandId:"publishStatic", revision:1, buildId, title:"Gate Rush", coverId,
      ifMetadataVersion:0, expectedLatestReleaseId:null};
    const publish = () => api(h, path + "/publish", payload);
    expect((await publish()).status).toBe(503);
    Object.assign(h.env, {UGC_MODERATION:{fetch:async () => {throw Error("offline");}}});
    expect(await (await publish()).json()).toMatchObject({error:{code:"REVIEW_PENDING", retryable:true}});
    expect(db.prepare("SELECT 1 FROM releases WHERE channel='static'").get()).toBeUndefined();
    Object.assign(h.env, {UGC_MODERATION: {async fetch(request: Request) {
      const input = Buffer.from(request.headers.get("x-review-input")!, "base64url");
      expect(sha256Hex(new Uint8Array(await request.arrayBuffer()))).toBe(coverId);
      return Response.json({state:"approved", digest:sha256Hex(input), coverCluster:"image",templateCluster:"base",authorCluster:"artist"});
    }}});
    const commit = CloudD1Repo.prototype.commitPublishSessionAtomic;
    const race = vi.spyOn(CloudD1Repo.prototype, "commitPublishSessionAtomic").mockImplementationOnce(async function(
      this: CloudD1Repo, args) {
      db.prepare("UPDATE studio_projects SET metadata_version=metadata_version+1 WHERE project_id=?").run(j.projectId);
      return commit.call(this, args);
    });
    try {
      expect((await publish()).status).toBe(409);
      const staged = db.prepare("SELECT release_id FROM publish_sessions WHERE channel='static'").get()!;
      expect((await h.bucket.list({prefix:"releases/" + staged.release_id + "/"})).objects).toHaveLength(0);
      expect(db.prepare("SELECT * FROM ugc_publications").all()).toEqual([]);
    } finally { race.mockRestore(); }
    payload.ifMetadataVersion++;
    payload.commandId = "retryDifferentMetadata";
    const published = await data(publish());
    expect(published).toMatchObject({channel:"static", feed: []});
    expect(await data(publish())).toEqual(published);
    const id = published.releaseId;
    expect(db.prepare("SELECT * FROM studio_checks ORDER BY rowid").all()).toEqual(before);
    expect(db.prepare("SELECT status FROM studio_builds WHERE build_id=?").get(buildId)).toEqual({status:"sealed"});
    expect(db.prepare("SELECT * FROM play_profiles WHERE release_id=?").get(id)).toBeUndefined();
    expect(db.prepare("SELECT visibility,studio_check_id FROM releases WHERE release_id=?").get(id))
      .toEqual({visibility:"unlisted",studio_check_id:null});
    Object.assign(h.env,{PLAY_FEED_ENABLED:"0"});
    expect((await h.fetch(portal + "/play")).status).toBe(404);
    const page = await h.fetch(published.shareUrl);
    Object.assign(h.env,{PLAY_FEED_ENABLED:"1"});
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain("<iframe");
    expect((await h.fetch(published.shareUrl + "?embed=1")).status).toBe(404);
    expect((await h.fetch(portal + "/api/v1/releases/" + id)).status).toBe(404);
    expect((await h.fetch("https://g-" + id + ".ugc.example/")).status).toBe(403);
    expect((await h.fetch("https://g-" + id + ".bigsmart.cc/")).status).toBe(404);
    const p = db.prepare("SELECT project_slug AS slug FROM releases WHERE release_id=?").get(id)!;
    const urls = [published.shareUrl, portal + "/p/" + p.slug, portal + "/cdn/covers/" + id + ".webp"];
    for (const url of urls) expect((await h.fetch(url)).status, url).toBe(200);
    const bootId = before.find(row => row.purpose === "boot")!.check_id;
    for (const change of ["channel='signed'","static_attestation_id=NULL","studio_build_id=NULL",
      "studio_check_id='" + bootId + "'","allow_remix=1","visibility='public'","author_id='" + viewer + "'",
      "project_key='another'", "artifact_digest_hex='other'"]) {
      expect(() => db.exec("UPDATE releases SET " + change + " WHERE channel='static'"), change).toThrow();
    }
    expect((await h.fetch(portal + "/api/v1/projects/" + p.slug)).status).toBe(404);
    expect((await h.fetch(urls[1] + "?embed=1")).status).toBe(404);
    expect((await h.fetch(portal + "/api/v1/releases/" + id + "/reports", {method:"POST",
      headers:{"content-type":"application/json", origin:portal},
      body:JSON.stringify({reason:"other", details:"Report flow test",turnstileToken:"valid-turnstile-token"})})).ok).toBe(true);
    db.prepare(`INSERT INTO sessions(token_hash,user_id,session_type,expires_at,created_at,last_seen_at)
      VALUES (?,?,'web','2099-01-01T00:00:00Z','now','now')`).run(sha256Hex("viewerSession"),viewer);
    const headers = {cookie:"__Host-pm_play=posterSession; __Host-pm_session=viewerSession"};
    const launch = (body: string, origin = portal) => h.fetch(portal + "/ugc/launch/" + id, {
      method:"POST", body, headers:{origin, "sec-fetch-site":"same-origin", "sec-fetch-dest":"document",
        "sec-fetch-user":"?1", "content-type":"application/x-www-form-urlencoded", "content-length":String(body.length),
        ...headers},
    });
    const form = new URLSearchParams({until:html.match(/name="until" value="([^"]+)"/)![1]!,
      share:html.match(/name="share" value="([^"]+)"/)![1]!}).toString();
    expect((await launch(form,"https://other.example")).ok).toBe(false);
    const grant = await launch(form);
    expect(grant.status).toBe(200);
    const url = (await grant.text()).match(/data-src="([^"]+)"/)![1]!;
    const enter = () => h.fetch(url, {headers:{"sec-fetch-dest":"iframe"}});
    const entry = await enter();
    expect(entry.status).toBe(200);
    expect(entry.headers.get("permissions-policy")).toContain("autoplay=()");
    expect(entry.headers.get("content-security-policy")).not.toContain("pressmake:");
    expect((await enter()).status).toBe(403);
    for (const [key,value] of Object.entries({UGC_STATIC_PUBLISH_ENABLED:"0", UGC_STATIC_KID:"disabled",
      UGC_STATIC_PUBLIC_KEY:h.env.STUDIO_CHECK_PUBLIC_KEY, UGC_REVIEW_VERSION:"next", STUDIO_POLICY_VERSION:"next"})) {
      const old = h.env[key as keyof typeof h.env];
      Object.assign(h.env,{[key]:value});
      for (const url of urls) expect((await h.fetch(url)).ok,key).toBe(false);
      Object.assign(h.env,{[key]:old});
    }
    const revision = () => db.prepare("SELECT play_catalog_revision FROM community_feed_revision").get();
    db.exec("UPDATE releases SET visibility='unlisted' WHERE channel='signed'");
    const rev = revision();
    expect(db.prepare("SELECT opted_in FROM ugc_publications").get()).toEqual({opted_in:1});
    const feedUrl = portal + "/api/v1/play/feed?profile=touch_portrait&v=2";
    const browse = () => data(h.fetch(feedUrl,{headers}));
    const identity = await hashWithPepper(h.env.SECRET_HASH_PEPPER!, "trial_viewer",viewer);
    const credit = db.prepare("INSERT INTO trial_credits VALUES(?,?,?,0)");
    for (let i=0;i<8;i++) credit.run(identity,"seen"+i,h.clock.now().toISOString());
    Object.assign(h.env,{UGC_TRIAL_PERCENT:"10"});
    expect((await browse()).cards).toEqual([]);
    credit.run(identity,"seen8",h.clock.now().toISOString());
    Object.assign(h.env,{UGC_TRIAL_PERCENT:"0"});
    expect((await browse()).cards).toEqual([]);
    Object.assign(h.env,{UGC_TRIAL_PERCENT:"10"});
    expect((await data(h.fetch(feedUrl,{headers:{cookie:"__Host-pm_play=posterSession"}}))).cards).toEqual([]);
    if (process.env.VOXA_STATIC_AUDIT) await auditStatic(h, process.env.VOXA_STATIC_AUDIT);
    // Either concurrent request may reserve the only slot.
    const responses = await Promise.all([browse(), browse()]);
    expect(responses.map(r => r.cards.length).sort()).toEqual([0, 1]);
    const { cards } = responses.find(r => r.cards.length === 1)!;
    expect(db.prepare("SELECT count(*) AS n FROM trial_slots WHERE viewer_hash=?").get(identity)).toEqual({n:1});
    expect(cards).toMatchObject([{kind:"ugc_poster_click",releaseId:id}]);
    expect(cards[0]).not.toHaveProperty("entry");
    expect(cards[0]).not.toHaveProperty("eligibility");
    expect(db.prepare("SELECT state FROM trial_slots WHERE viewer_hash=?").get(identity)).toEqual({state:"issued"});
    const ticket = new URLSearchParams({candidateId:cards[0].candidateId, ticket:cards[0].ticket}).toString();
    expect((await launch(ticket + "x")).ok).toBe(false);
    const opened = await launch(ticket);
    expect(opened.status).toBe(200);
    const launchHtml = await opened.clone().text();
    const attemptId = launchHtml.match(/data-attempt="([^"]+)"/)![1];
    expect(db.prepare("SELECT state FROM trial_slots WHERE attempt_id=?").get(attemptId)).toEqual({state:"clicked"});
    const entryUrl = launchHtml.match(/data-src="([^"]+)"/)![1]!;
    expect(entryUrl).not.toContain(attemptId);
    expect((await h.fetch(entryUrl,{headers:{"sec-fetch-dest":"iframe"}})).ok).toBe(true);
    expect(db.prepare("SELECT state FROM trial_slots WHERE attempt_id=?").get(attemptId)).toEqual({state:"launch_consumed"});
    const end = (state:string) => h.fetch(portal+"/api/v1/play/trial-event",{method:"POST",
      headers:{...headers,origin:portal,"content-type":"application/json"},body:JSON.stringify({attemptId,state})});
    expect((await end("abandoned")).ok).toBe(true);
    expect((await end("abandoned")).ok).toBe(true);
    expect((await end("settled")).ok).toBe(false);
    expect(db.prepare("SELECT state FROM trial_slots WHERE attempt_id=?").get(attemptId)).toEqual({state:"abandoned"});
    expect((await launch(ticket)).ok).toBe(false);
    expect(revision()).toEqual(rev);
    for (const invalidation of [
      "UPDATE users SET suspended_at='now' WHERE id='" + owner + "'",
      "UPDATE releases SET title='Another name' WHERE channel='static'",
      "UPDATE releases SET is_project_latest=0 WHERE channel='static'",
      "UPDATE releases SET status='hidden_under_review' WHERE channel='static'",
      "UPDATE studio_builds SET status='rejected' WHERE build_id='" + buildId + "'",
    ]) {
      db.exec("SAVEPOINT invalidate");
      db.exec(invalidation);
      expect(db.prepare("SELECT generation FROM ugc_publications").get()!.generation).toBeGreaterThan(1);
      expect(db.prepare("SELECT * FROM ugc_live_publications").all()).toEqual([]);
      expect(() => db.exec("UPDATE ugc_distribution SET state='trial', generation=generation+1")).toThrow();
      expect((await h.fetch(published.shareUrl)).ok).toBe(false);
      db.exec("ROLLBACK TO invalidate; RELEASE invalidate");
    }
    db.exec("UPDATE releases SET status='hidden_under_review' WHERE channel='static'");
    const restore = () => h.fetch(portal + "/api/v1/admin/releases/" + id + "/restore", {
      method:"POST", headers:{"content-type":"application/json", authorization:"Bearer " + h.env.ADMIN_TOKEN},
      body:JSON.stringify({reason:"Reviewed the flagged release"}),
    });
    Object.assign(h.env,{UGC_STATIC_KID:"wrong"});
    expect((await restore()).status).toBe(403);
    Object.assign(h.env,{UGC_STATIC_KID:"scanner"});
    expect((await restore()).status).toBe(200);
    expect((await h.fetch(published.shareUrl)).ok).toBe(true);
    expect(db.prepare("SELECT * FROM ugc_live_distribution").all()).toEqual([]);
    expect((await launch(form)).ok).toBe(false);
    expect(db.prepare("SELECT opted_in FROM ugc_publications").get()).toEqual({opted_in:0});
    db.exec("INSERT INTO studio_static_revocations SELECT attestation_id,datetime('now'),'policy' FROM studio_static_attestations");
    for (const url of urls) expect((await h.fetch(url)).status, url).toBe(404);
    const revoked = (await opened.text()).match(/data-src="([^"]+)"/)![1]!;
    expect((await h.fetch(revoked, {headers:{"sec-fetch-dest":"iframe"}})).ok).toBe(false);
    expect(() => db.exec("DELETE FROM studio_static_revocations")).toThrow();
    expect(() => db.exec("UPDATE studio_static_revocations SET reason='ok'")).toThrow();
    db.exec("UPDATE releases SET title='After revoke', status='taken_down' WHERE channel='static'");
    expect(() => db.exec("UPDATE releases SET status='active' WHERE channel='static'")).toThrow(/binding/);
    expect((await restore()).ok).toBe(false);
    expect((await publish()).ok).toBe(false);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { h.close(); }
}, 30000);

it("binds three challenges to one release, serves each profile and rejects a valid signature for the wrong challenge", async () => {
  const { h, runtime, initial, releaseId, transport } = await setup();
  try {
    const db = h.db.sqlite;
    const checks = db.prepare("SELECT * FROM studio_checks ORDER BY rowid").all();
    expect(checks.map(c => [c.purpose, c.device_profile])).toEqual([
      ["boot", "desktop_pointer"], ["play", "touch_portrait"], ["play", "desktop_pointer"],
    ]);
    expect(new Set(checks.map(c => c.challenge_digest)).size).toBe(3);
    expect(db.prepare("SELECT release_id,studio_check_id FROM releases").all())
      .toEqual([{release_id: releaseId, studio_check_id: checks[0]!.check_id}]);
    expect(db.prepare("SELECT release_id,device_profile,check_id,eligibility FROM play_profile_checks ORDER BY device_profile")
      .all()).toEqual([checks[2]!, checks[1]!].map(c => ({ release_id: releaseId, device_profile: c.device_profile,
        check_id: c.check_id, eligibility: "eligible" })));
    for (const [profile, ua] of [["desktop_pointer", "Mozilla/5.0 (Macintosh)"], ["touch_portrait", "Mozilla/5.0 (iPhone)"]]) {
      for (const query of ["", "?profile=" + profile]) {
        const response = await h.fetch(portal + "/play" + query, { headers: { "user-agent": ua! } });
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain('data-profile="' + profile + '"');
        expect(html).toContain(releaseId);
      }
    }
    const base = portal + "/api/v1/play/releases/" + releaseId;
    expect((await h.fetch(base + "/manifest")).status).toBe(404);
    const info = await data(h.fetch(base + "/remix"));
    expect(info).toMatchObject({releaseId, title: "Gate Rush", allowed: true, editableSnapshot: true});
    expect(info).not.toHaveProperty("files");
    expect(JSON.stringify(info)).not.toContain(initial.build.sourceManifestDigest);
    await data(api(h, "/commands", {projectId: initial.build.projectId, commandId: "crossDevice",
      baseRevision: 1, change: {kind: "check"}}));
    const { job } = (await runtime.http.claim(signal))!;
    const { jobId, generation, leaseOwner } = job;
    const lease = { jobId, generation, leaseOwner };
    const challenge = await data(api(h, "/supervisor/challenge", { lease, buildId: initial.build.buildId,
      purpose: "play", deviceProfile: "touch_portrait" }, token));
    const signed = await check({ ...initial, jobId, purpose: "play", profile: "desktop_pointer", challenge });
    expect(await verifyReceipt(signed, h.env, initial.build)).toBe(true);
    expect((await api(h, "/supervisor/receipt", {lease, signed}, token)).status).toBe(403);
    expect(db.prepare("SELECT * FROM studio_checks ORDER BY rowid").all()).toEqual(checks);
    db.exec("UPDATE releases SET allow_remix=0");
    expect(await transport(viewer).fetchRemixProvenance(releaseId, signal)).toMatchObject({allowed: false, editableSnapshot: false});
  } finally {
    h.close();
  }
});

it("checks the exact published seal on both devices before acknowledging a legacy publish job", async () => {
  const { h, runtime, initial, releaseId } = await setup();
  try {
    const job = await data(api(h, "/commands", {projectId: initial.build.projectId, commandId: "ack",
      baseRevision: 1, change: {kind: "publish"}}));
    const build = vi.fn(runtime.build);
    const run = vi.fn(runtime.check!);
    await runNext({...runtime, build, check: run}, signal);
    expect(build).not.toHaveBeenCalled();
    expect(run.mock.calls.map(([c]) => [c.build.buildId, c.purpose, c.profile])).toEqual([
      [initial.build.buildId, "boot", "desktop_pointer"],
      [initial.build.buildId, "play", "touch_portrait"],
      [initial.build.buildId, "play", "desktop_pointer"],
    ]);
    expect(await data(api(h, "/jobs/" + job.jobId + "/snapshot"))).toMatchObject({data: {status: "succeeded"}});
    expect(h.db.sqlite.prepare("SELECT release_id FROM releases").all()).toEqual([{release_id: releaseId}]);
    expect(h.db.sqlite.prepare("SELECT DISTINCT challenge_digest FROM studio_checks").all()).toHaveLength(6);
  } finally { h.close(); }
});

it.each(["desktop_pointer", "touch_portrait"] as const)("keeps the other device eligible when %s fails", async failed => {
  const { h, releaseId } = await setup(false, false, failed);
  try {
    for (const profile of ["touch_portrait", "desktop_pointer"]) {
      const result = await data(h.fetch(portal + "/api/v1/play/feed?profile=" + profile));
      expect(result.cards).toEqual(profile === failed ? [] : [expect.objectContaining({releaseId, deviceProfile: profile})]);
      expect(h.db.sqlite.prepare("SELECT eligibility FROM play_profile_checks WHERE release_id=? AND device_profile=?")
        .get(releaseId, profile)).toEqual({eligibility: profile === failed ? "pending" : "eligible"});
    }
  } finally {
    h.close();
  }
});

// D1 validates timestamps against SQLite's real clock. Start in the past so
// the simulated renewal is due without minting future-dated evidence.
async function expiringRelease() {
  const clock = vi.spyOn(Date, "now").mockReturnValue(+new Date() - 20 * 3600_000);
  try { return await setup(); } finally { clock.mockRestore(); }
}

async function due(h: Awaited<ReturnType<typeof harness>>) {
  h.clock.advanceSeconds(18 * 3600);
  await h.runScheduled();
  expect(h.db.sqlite.prepare("SELECT * FROM play_profile_checks WHERE next_attempt_at IS NOT NULL").all()).toHaveLength(2);
  h.clock.advanceSeconds(901);
}

it("renews sealed bytes over HTTP, appends signed receipts and swaps only the leased device without a writer", async () => {
  const {h, runtime, send, initial, releaseId} = await expiringRelease();
  const db = h.db.sqlite;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => +h.clock.now() + 10);
  try {
    const originals = db.prepare("SELECT * FROM studio_checks ORDER BY rowid").all();
    const snapshot = () => ["studio_projects", "studio_jobs", "studio_operations", "studio_accounts", "releases"]
      .map(table => db.prepare("SELECT * FROM " + table).all());
    const revision = () => Number(db.prepare("SELECT play_catalog_revision AS rev FROM community_feed_revision").get()!.rev);
    const protectedState = snapshot();
    await due(h);
    const paths: string[] = [];
    const profiles = new Set<string>();
    const http = new ControlHttp(portal, token, async (url, init) => {
      const action = String(url).split("/").at(-1)!;
      paths.push(action);
      if (action === "claimRenewal") expect(JSON.parse(String(init!.body))).toEqual({});
      return send(url, init);
    });
    const worker = { ...runtime, http, providers: vi.fn(runtime.providers), build: vi.fn(runtime.build),
      check: vi.fn(runtime.check!) };
    for (let i = 0; i < 2; i++) {
      const rows = () => db.prepare("SELECT device_profile,check_id FROM play_profile_checks ORDER BY device_profile").all();
      const before = rows();
      const rev = revision();
      paths.length = 0;
      expect(await runNext(worker, signal)).toBe(true);
      const input = worker.check.mock.calls[i]![0];
      profiles.add(input.profile);
      expect(input.play.releaseId).toBe(releaseId);
      expect(input.build.buildId).toBe(initial.build.buildId);
      expect(paths).toEqual(["claim", "claimRenewal", ...input.play.files.map(() => "readRenewalArtifact"),
        ...input.play.files.some(f => f.digest === input.play.splash.poster.digest) ? [] : ["readRenewalArtifact"],
        "completeRenewal"]);
      const latest = db.prepare("SELECT * FROM studio_checks ORDER BY rowid DESC LIMIT 1").get()!;
      expect(latest).toMatchObject({device_profile: input.profile, challenge_digest: sha256Hex(input.challenge),
        result: "passed", purpose: "play", build_id: initial.build.buildId});
      expect(Date.parse(String(latest.expires_at)) - Date.parse(String(latest.checked_at))).toBe(86_400_000);
      expect(rows()).toEqual(before.map(row => row.device_profile === input.profile ? {...row, check_id: latest.check_id} : row));
      expect(revision()).toBeGreaterThan(rev);
      await expect(stat(input.dir)).rejects.toMatchObject({code: "ENOENT"});
    }
    expect(profiles.size).toBe(2);
    expect(await runNext(worker, signal)).toBe(false);
    const checks = db.prepare("SELECT * FROM studio_checks ORDER BY rowid").all();
    expect(checks).toHaveLength(5);
    expect(checks.slice(0, 3)).toEqual(originals);
    expect(snapshot()).toEqual(protectedState);
    expect(worker.providers).not.toHaveBeenCalled();
    expect(worker.build).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
    h.close();
  }
});

it("never polls renewal ahead of a delayed, queued or running author", async () => {
  const { h, runtime, initial, send, transport } = await expiringRelease();
  try {
    await h.bucket.put("platform/play/curated.json", JSON.stringify([initial.build.projectId]));
    await due(h);
    h.clock.set(new Date());
    await openAccount(context(h), "tokens", 1000);
    const edit = await transport(owner).edit({ projectId: initial.build.projectId, commandId: "priority",
      baseRevision: 1, change: { kind: "prompt", prompt: "Increase speed", modelChoice: pin } }, signal);
    const paths: string[] = [];
    const http = new ControlHttp(portal, token, async (url, init) => {
      paths.push(String(url).split("/").at(-1)!);
      return send(url, init);
    });
    h.db.sqlite.prepare("UPDATE studio_jobs SET claimable_at=? WHERE job_id=?")
      .run(new Date(+h.clock.now() + 5000).toISOString(), edit.jobId);
    expect(await runNext({...runtime, http}, signal)).toBe(false);
    h.clock.advanceSeconds(6);
    const build = vi.fn<Runtime["build"]>(async (...args) => {
      expect(await runNext({...runtime, http}, signal)).toBe(false);
      expect(await runtime.http.renewals(signal).claimRenewal({})).toBeNull();
      return runtime.build(...args);
    });
    expect(await runNext({...runtime, http, build}, signal)).toBe(true);
    expect(build).toHaveBeenCalledOnce();
    expect(paths).not.toContain("claimRenewal");
    expect(await http.claimNext(signal)).toEqual({renewalDue: true});
  } finally { h.close(); }
});

it("keeps slow checks fenced through multiple renewals and preserves the final timeout", async () => {
  const { h, runtime, send } = await expiringRelease();
  try {
    await due(h);
    const db = h.db.sqlite;
    const initial = db.prepare("SELECT * FROM studio_checks ORDER BY rowid").all();
    let downloading = false;
    const beats: string[] = [];
    const http = new ControlHttp(portal, token, async (url, init) => {
      const response = await send(url, init);
      if (!downloading && String(url).endsWith("/readRenewalArtifact")) {
        downloading = true;
        h.clock.advanceSeconds(241);
        await vi.advanceTimersByTimeAsync(241_000);
      }
      if (String(url).endsWith("/heartbeatRenewal")) beats.push(JSON.parse(String(init!.body)).leaseUntil);
      return response;
    });
    const check = async () => {
      expect(beats).toHaveLength(1);
      for (let i = 1; i < 4; i++) {
        h.clock.advanceSeconds(241);
        await vi.advanceTimersByTimeAsync(241_000);
        await vi.waitFor(() => expect(beats).toHaveLength(i + 1));
      }
      throw Error("TIMEOUT_CONTAINER");
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    expect(await runNext({ ...runtime, http, check }, signal)).toBe(true);
    expect(new Set(beats).size).toBe(4);
    expect(db.prepare("SELECT last_renewal_error FROM play_profile_checks WHERE renewal_attempts=1").all())
      .toEqual([{last_renewal_error: "TIMEOUT_CONTAINER"}]);
    expect(db.prepare("SELECT * FROM studio_checks ORDER BY rowid").all()).toEqual(initial);
  } finally { vi.useRealTimers(); h.close(); }
});

it("aborts an in-flight check without completing a lost renewal lease", async () => {
  const { h, runtime, send } = await expiringRelease();
  try {
    await due(h);
    const calls: string[] = [];
    const http = new ControlHttp(portal, token, async (url, init) => {
      const action = String(url).split("/").at(-1)!;
      calls.push(action);
      if (action === "heartbeatRenewal") throw Error("STALE_LEASE");
      return send(url, init);
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const check: NonNullable<Runtime["check"]> = async (_, active) => {
      await vi.advanceTimersByTimeAsync(241_000);
      active.throwIfAborted();
      throw Error("expected cancellation");
    };
    await expect(runNext({ ...runtime, http, check }, signal)).rejects.toThrow("STALE_LEASE");
    expect(calls).toContain("heartbeatRenewal");
    expect(calls).not.toContain("completeRenewal");
  } finally { vi.useRealTimers(); h.close(); }
});

it("reports corrupt artifact reads and missing sandbox evidence without issuing a renewal", async () => {
  const { h, runtime, send } = await expiringRelease();
  try {
    await h.bucket.put("platform/play/curated.json", "[]");
    await due(h);
    const before = h.db.sqlite.prepare("SELECT * FROM studio_checks ORDER BY rowid").all();
    let corrupt = true;
    const http = new ControlHttp(portal, token, async (url, init) => {
      const response = await send(url, init);
      if (corrupt && String(url).endsWith("/readRenewalArtifact")) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        bytes[0] = bytes[0]! ^ 1;
        return new Response(bytes);
      }
      return response;
    });
    const run = vi.fn<NonNullable<Runtime["check"]>>(async input => {
      const signed = await check(input);
      return {...signed, environment: {...signed.environment, browserSandboxActive: false}};
    });
    await runNext({...runtime, http, check: run}, signal);
    expect(run).not.toHaveBeenCalled();
    corrupt = false;
    await runNext({...runtime, http, check: run}, signal);
    expect(run).toHaveBeenCalledOnce();
    expect(h.db.sqlite.prepare("SELECT last_renewal_error FROM play_profile_checks WHERE lease_owner IS NULL AND renewal_attempts=1 ORDER BY 1").all())
      .toEqual([{last_renewal_error: "ARTIFACT_MISMATCH"}, {last_renewal_error: "CHECK_BINDING_MISMATCH"}]);
    expect(h.db.sqlite.prepare("SELECT * FROM studio_checks ORDER BY rowid").all()).toEqual(before);
  } finally { h.close(); }
});

it("serves a managed release without the runner and rejects hot assets immediately after takedown", async () => {
  const { h, releaseId } = await setup();
  try {
    const sql = h.db.sqlite;
    const revision = () =>
      sql.prepare("SELECT play_catalog_revision AS rev FROM community_feed_revision").get()!.rev;
    const before = revision();
    const html = await (await h.fetch(portal + "/play")).text();
    expect(html).toContain('id="voxa-play-initial-feed"');
    expect(html).toContain(releaseId);
    const response = await h.fetch(portal + "/api/v1/play/feed?profile=touch_portrait");
    const sessionId = response.headers.get("x-play-session-id");
    const { cards, batchId } = PlayFeedPageSchema.parse((await response.json()).data);
    const { ticket, projectIdentity, candidateId } = cards[0]!;
    const query = new URLSearchParams({ profile: "touch_portrait", ticket, projectIdentity, candidateId, batchId });
    const mount = await h.fetch(portal + "/play/mount/" + releaseId + "?" + query, {
      headers: { cookie: "__Host-pm_play=" + sessionId },
    });
    expect(mount.status).toBe(200);
    const origin = "https://g-" + releaseId + ".bigsmart.cc";
    expect(mount.headers.get("content-security-policy")!.split("; ")).toContain("frame-src " + origin);
    expect((await h.fetch(origin + "/")).status).toBe(200);
    h.clock.advanceSeconds(5);
    const body = JSON.stringify({
      sessionId,
      batchId,
      observations: [
        {
          ticket,
          projectIdentity,
          candidateId,
          releaseId,
          seen: true,
          seq: 1,
          activeMs: 4100,
          completed: false,
          replayCount: 0,
        },
      ],
    });
    for (let i = 0; i < 2; i++)
      expect(
        (
          await h.fetch(portal + "/api/v1/play/observations", {
            body,
            method: "POST",
            headers: { origin: portal, "content-type": "application/json" },
          })
        ).status,
      ).toBe(200);
    expect(sql.prepare("SELECT view_count FROM releases").get()!.view_count).toBe(1);
    expect(revision()).toBe(before);
    sql.exec("UPDATE releases SET status='taken_down'");
    expect((await h.fetch(origin + "/")).status).toBe(451);
  } finally {
    h.close();
  }
}, 30000);

it("forks the editable catalog source, authors, builds, compares, restores and republishes through HTTP", async () => {
  const { h, runtime, transport, releaseId } = await setup();
  try {
    const t = transport(viewer);
    const info = await t.fetchRemixProvenance(releaseId, signal);
    const fork = await t.fork(
      { releaseId, commandId: "fork", expectedManifestDigest: info!.expectedManifestDigest },
      signal,
    );
    const { projectId } = fork;
    const base = await t.revision(projectId, 1, signal);
    await runNext(runtime, signal);
    const first = await t.fetchProgressSnapshot(base.jobId, signal);
    const initial = await t.preview(first.data.buildId!, signal);
    await t.edit({ projectId, commandId: "keep", baseRevision: 1, change: { kind: "keep", revision: 1 } }, signal);
    await openAccount(context(h, viewer), "tokens", 1000);
    const j = await t.edit(
      {
        projectId,
        commandId: "update",
        baseRevision: 1,
        change: { kind: "prompt", prompt: "Increase march speed", modelChoice: pin },
      },
      signal,
    );
    await runNext(runtime, signal);
    const events = [];
    for await (const msg of t.progress(j.jobId, 0, signal)) events.push(msg);
    expect(events.at(-1)).toMatchObject({ type: "event", data: { revision: 2, status: "succeeded" } });
    h.db.sqlite.prepare("DELETE FROM studio_events WHERE job_id=?").run(j.jobId);
    const snapshots = [];
    for await (const msg of t.progress(j.jobId, 0, signal)) snapshots.push(msg);
    expect(snapshots[0]).toMatchObject({ type: "snapshot", data: { revision: 2, status: "succeeded" } });
    const candidate = await t.preview(snapshots[0]!.data.buildId!, signal);
    expect(candidate.build.artifactDigest).not.toEqual(initial.build.artifactDigest);
    expect((await h.fetch(candidate.url)).status).toBe(200);
    const common = {
      seed: "seed1",
      actionId: "jump",
      viewport: { width: 390, height: 844 },
      frames: [],
      receipt: null,
    };
    const result = evaluatePairedComparison(
      buildComparisonSideFromBuild({ ...common, build: initial.build, label: "baseline" }),
      buildComparisonSideFromBuild({ ...common, build: candidate.build, label: "candidate" }),
    );
    expect(result.recommendedAction).toBe("keep_best");
    await t.revoke(candidate.mount.identity.mountId, candidate.mount.identity.generation);
    expect((await h.fetch(candidate.url)).ok).toBe(false);
    await t.edit(
      { projectId, baseRevision: 2, commandId: "restore", change: { kind: "restore", revision: 1 } },
      signal,
    );
    expect((await t.revision(projectId, 3, signal)).sourceManifestDigest).toBe(base.sourceManifestDigest);
    const published = await data(
      api(
        h,
        "/publish",
        {
          projectId,
          revision: 1,
          buildId: initial.build.buildId,
          commandId: "rollBack",
          title: "Gate Rush Remix",
        },
        viewer,
      ),
    );
    expect(await t.fetchRemixProvenance(published.releaseId, signal)).toMatchObject({
      sourceReleaseId: releaseId,
    });
    expect(h.db.sqlite.prepare("SELECT available,reserved FROM studio_accounts").get()).toMatchObject({
      available: 886,
      reserved: 0,
    });
  } finally {
    h.close();
  }
}, 30000);

if (process.env.VOXA_WEB_SMOKE)
  it("hydrates a real browser and mounts the exact built game without a runner", async () => {
    const { chromium } = await import("playwright-core");
    const { readdir } = await import("node:fs/promises");
    const { h, releaseId } = await setup(true);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.VOXA_WEB_SMOKE });
    try {
      const dir = new URL("../../web/dist/studio-assets/", import.meta.url);
      await h.bucket.put("studio/portal/index.html", await readFile(new URL("../index.html", dir)));
      for (const file of await readdir(dir))
        await h.bucket.put("studio/portal/studio-assets/" + file, await readFile(new URL(file, dir)));
      const { execFileSync } = await import("node:child_process");
      const { fileURLToPath } = await import("node:url");
      const staging = await mkdtemp(join(tmpdir(), "studio-portal-"));
      try {
        const exporter = new URL("../../../scripts/web-studio/template-covers.mjs", import.meta.url);
        execFileSync(process.execPath, [fileURLToPath(exporter), staging]);
        const covers = join(staging, "template-covers");
        for (const file of await readdir(covers)) {
          await h.bucket.put("studio/portal/template-covers/" + file, await readFile(join(covers, file)));
        }
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
      if (process.env.VOXA_WAVE_C_SCREENSHOTS)
        await auditWaveC(h, browser, releaseId, process.env.VOXA_WAVE_C_SCREENSHOTS);
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      // Emulate a phone returning with a stale desktop SSR hint.
      await page.context().addCookies([{ name: "__Host-pm_play_profile", value: "desktop_pointer",
        url: portal, secure: true, sameSite: "Strict" }]);
      const feeds: URL[] = [];
      const mounts: URL[] = [];
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(err.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text().slice(0, 250));
      });
      await page.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname.endsWith("/play/feed")) feeds.push(url);
        if (url.pathname.startsWith("/play/mount/")) mounts.push(url);
        const response = await h.fetch(req.url(), {
          method: req.method(),
          headers: await req.allHeaders(),
          body: req.postData(),
        });
        const headers = Object.fromEntries(response.headers);
        await route.fulfill({ status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) });
      });
      const shell = await page.goto(portal + "/play");
      expect(await shell!.text()).toContain('data-profile="desktop_pointer"');
      const play = page.locator('.voxa-play-shell[data-cold="true"] [data-action="play"]');
      await play.waitFor({ timeout: 3000 });
      expect(await page.locator("iframe").count()).toBe(0);
      expect(feeds[0]!.searchParams.get("profile")).toBe("touch_portrait");
      expect(feeds[0]!.searchParams.has("cursor")).toBe(false);
      expect(feeds[0]!.searchParams.has("batchId")).toBe(false);
      expect(await page.locator("#voxa-play-initial-feed").count()).toBe(0);
      await play.click({ timeout: 3000 });
      await page
        .locator('iframe[data-release-id="' + releaseId + '"][data-revealed="true"]')
        .waitFor({ timeout: 12000 });
      await page.locator('.voxa-play-shell[data-mode="play"]').waitFor({ timeout: 3000 });
      expect(mounts.map(url => url.searchParams.get("profile"))).toEqual(["touch_portrait"]);
      const frame = page.frames().find((f) => f.url().startsWith("https://g-" + releaseId + "."))!;
      await frame.locator("#btn-start").click({ timeout: 3000 });
      await frame.waitForFunction(() => window.__PRESSMAKE__.getSnapshot().tick > 0, undefined, { timeout: 4000 });
      await page.locator('[data-action="exit"]').click({ timeout: 3000 });
      await page.getByRole("button", { name: "Resume", exact: true }).click({ timeout: 3000 });
      await page.locator('[data-action="mute"]').click({ timeout: 3000 });
      await page.locator('[data-phase="playing"]').first().waitFor({ timeout: 3000 });
      expect(await page.locator('[data-action="remix"]:visible').count()).toBe(0);
      await page.goto(portal + "/create?remix=" + releaseId);
      await page.locator('[data-testid="remix-fork-btn"]').waitFor({ timeout: 3000 });
      // Remix shows the source work. Open the creation page to check its template covers.
      await page.goto(portal + "/create");
      await page.locator(".vs-grid img").first().waitFor({ timeout: 3000 });
      for (const image of await page.locator(".vs-grid img").all()) {
        await image.scrollIntoViewIfNeeded();
        await image.evaluate((element) => (element as HTMLImageElement).decode());
      }
      expect(errors).toEqual([]);
      expect(h.db.sqlite.prepare("SELECT count(*) AS n FROM studio_projects").get()!.n).toBe(1);
    } finally {
      await browser.close();
      h.close();
    }
  }, 35000);

it.each([
  ["INVALID_ADAPTER", 0, 0],
  ["PROVIDER_REQUEST_REJECTED", 0, 1],
  ["MODEL_TOOL_PROTOCOL_ERROR", 45, 3],
] as const)("settles reservations and releases the writer on %s", async (errorCode, cost, count) => {
  const { h, runtime, transport } = await setup();
  try {
    const create = transport(owner);
    const account = await openAccount(context(h), "tokens", 1000);
    const { project_id: projectId } = h.db.sqlite.prepare("SELECT project_id FROM studio_builds").get()!;
    const job = await create.edit({ projectId: String(projectId), commandId: "badTurn", baseRevision: 1,
      change: { kind: "prompt", prompt: "Tune speed", modelChoice: pin } }, signal);
    const router = new CloudRouter([deployment(async () => cost ?
      new Response('data: {"choices":[{"delta":{"content":"oops"},"finish_reason":"stop"}],"usage":{"total_tokens":15}}\n\n') :
      new Response(null, { status: 401 }))]);
    await expect(runNext({ ...runtime, providers(work) {
      if (!count) throw Error("Private configuration detail");
      return { ...runtime.providers(work), router };
    } }, signal)).rejects.toThrow(errorCode);
    expect((await create.fetchProgressSnapshot(job.jobId, signal)).data).toMatchObject({ status: "failed", errorCode });
    expect(await data(api(h, "/accounts/" + account.accountId))).toMatchObject({ available: 1000 - cost, reserved: 0 });
    expect(h.db.sqlite.prepare("SELECT count(*) AS n FROM studio_operations WHERE status='settled'").get()!.n).toBe(count);
    expect((await create.project(job.projectId, signal)).writerJobId).toBeNull();
  } finally {
    h.close();
  }
}, 30000);

it("restores the full ordered creator instructions of the selected branch across edits and rollback", async () => {
  const { h, runtime, transport, initial, queue } = await setup(Boolean(process.env.VOXA_WEB_SMOKE));
  const { projectId } = initial.build;
  const t = transport(owner);
  const prompts: string[] = [];
  try {
    await openAccount(context(h), "tokens", 2000);
    const worker: Runtime = { ...runtime, providers(work) {
      const { policy } = runtime.providers(work);
      return { policy, router: new CloudRouter([deployment(async (_, init) => {
        prompts.push(JSON.parse(JSON.parse(String(init!.body)).messages[1].content).context);
        return stream("deepseek", queue.shift()!);
      })]) };
    } };
    const edit = async (baseRevision: number, prompt: string, value?: number) => {
      if (value) queue.push({ name: "apply_tuning_patch", key: "forwardSpeed", value,
        path: "src/config.json", parentRevision: baseRevision }, { ...play, parentRevision: baseRevision });
      const job = await t.edit({ projectId, commandId: "edit" + baseRevision, baseRevision,
        change: {kind: "prompt", prompt, modelChoice: pin} }, signal);
      await runNext(worker, signal);
      const { data } = await t.fetchProgressSnapshot(job.jobId, signal);
      expect(data).toMatchObject({status: "succeeded", revision: baseRevision + 1});
      const revision = await t.revision(projectId, baseRevision + 1, signal);
      const { build } = await t.preview(data.buildId!, signal);
      expect(build).toMatchObject({ kind: "formal", projectId, revision: revision.revision,
        status: "verified", sourceManifestDigest: revision.sourceManifestDigest });
      expect(h.db.sqlite.prepare(`SELECT purpose,device_profile FROM studio_checks WHERE build_id=?
        AND artifact_digest=? AND result='passed' ORDER BY purpose,device_profile`).all(build.buildId, build.artifactDigest))
        .toEqual([{purpose: "boot", device_profile: "desktop_pointer"},
          {purpose: "play", device_profile: "desktop_pointer"}, {purpose: "play", device_profile: "touch_portrait"}]);
    };
    const original = "Keep the orchard. " + "风".repeat(6000) + " No AI music. Preserve 7 gates.";
    await edit(1, original);
    await edit(2, "Change the weather to snow.", 280);
    await t.edit({ projectId, baseRevision: 3, commandId: "restore2", change: {kind: "restore", revision: 2} }, signal);
    expect((await t.revision(projectId, 4, signal)).sourceManifestDigest)
      .toBe((await t.revision(projectId, 2, signal)).sourceManifestDigest);
    await edit(4, "Add a pause key.", 290);
    for (const request of prompts.slice(2)) {
      expect(request.includes(original)).toBe(true);
      expect(request.match(/Keep the orchard/g)).toHaveLength(1);
    }
    expect(prompts.at(-1)).toContain("Creator edit 2:\nAdd a pause key.");
    expect(prompts.at(-1)).not.toContain("snow");
  } finally { h.close(); }
}, process.env.VOXA_WEB_SMOKE ? 120000 : 30000);

it("does not download unchanged files twice for a preview and matching formal build", async () => {
  const { h, runtime, transport, initial } = await setup();
  try {
    await openAccount(context(h), "tokens", 1000);
    const job = await transport(owner).edit({ projectId: initial.build.projectId, commandId: "preview",
      baseRevision: 1, change: { kind: "prompt", prompt: "Speed up", modelChoice: pin } }, signal);
    const calls = vi.spyOn(runtime.http, "call");
    const build = vi.fn(runtime.build);
    await runNext({ ...runtime, build, fastPreview: true }, signal);
    const reads = calls.mock.calls.flatMap(([method, data]) => method === "read" ? [(data as {digest: string}).digest] : []);
    expect(build).toHaveBeenCalledTimes(2);
    expect((await transport(owner).fetchProgressSnapshot(job.jobId, signal)).data)
      .toMatchObject({status: "succeeded", revision: 2});
    expect(reads.length).toBeGreaterThan(0);
    expect(reads).toHaveLength(new Set(reads).size);
  } finally { h.close(); }
}, 30000);

it("carries an answered question across a lease restart and the next edit without replaying it", async () => {
  const {h, runtime, transport, initial, queue} = await setup();
  const {projectId} = initial.build;
  const t = transport(owner);
  try {
    await openAccount(context(h), "tokens", 1000);
    queue.unshift({name: "request_decision", question: "Which control opens the map?"});
    const j = await t.edit({ projectId, baseRevision: 1, commandId: "map",
      change: {kind: "prompt", prompt: "Adjust speed and map controls.", modelChoice: pin} }, signal);
    await runNext(runtime, signal);
    await data(api(h, "/jobs/" + j.jobId + "/answer", {commandId: "answer", answer: "Key Q."}));
    const interrupted = await runtime.http.claim(signal);
    expect(interrupted?.resume).toMatchObject({kind: "decision", answer: "Key Q."});
    h.clock.advanceSeconds(61);
    await runNext(runtime, signal);
    await t.edit({ projectId, baseRevision: 2, commandId: "weather",
      change: {kind: "prompt", prompt: "Change the weather.", modelChoice: pin} }, signal);
    const next = await runtime.http.claim(signal);
    expect(next?.priorEdits).toEqual(["Adjust speed and map controls.",
      {question: "Which control opens the map?", answer: "Key Q."}]);
    expect(next?.resume).toBeUndefined();
    expect(h.db.sqlite.prepare("SELECT status FROM studio_operations").all()).toEqual(Array(3).fill({status: "settled"}));
  } finally { h.close(); }
}, 30000);

it("keeps a single job heartbeat in flight while a slow renewal is pending", async () => {
  const {h, runtime, transport, initial, send} = await setup();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let beats = 0;
  try {
    await transport(owner).edit({ projectId: initial.build.projectId, commandId: "slow",
      baseRevision: 1, change: {kind: "build"} }, signal);
    const http = new ControlHttp(portal, token, async (url, init) => {
      if (String(url).endsWith("/heartbeat")) {
        beats++;
        await pending;
      }
      return send(url, init);
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const build: Runtime["build"] = async (...args) => {
      await vi.advanceTimersByTimeAsync(31_000);
      release();
      expect(beats).toBe(1);
      return runtime.build(...args);
    };
    await runNext({...runtime, http, build}, signal);
    expect(beats).toBe(1);
  } finally { release(); vi.useRealTimers(); h.close(); }
}, 30000);

it.each(["usage-first", "reply-first", "queued", "v0.3.4", "v0.3.5", "invalid", "authorization", "legacy-corrupt", "cancelled"])(
  "binds the exact paid turn across recovery (%s)", async scenario => {
    const { h, runtime, initial, transport } = await setup();
    const db = h.db.sqlite;
    const t = transport(owner);
    const ctx = context(h);
    const service = "accounting-service-token".repeat(2);
    Object.assign(h.env, { STUDIO_RECONCILE_TOKEN: service });
    try {
      await openAccount(ctx, "tokens", 1000);
      const job = await t.edit({ projectId: initial.build.projectId, commandId: "one-turn", baseRevision: 1,
        change: {kind: "prompt", prompt: "Speed up", modelChoice: pin} }, signal);
      const tool = { name: "request_decision", question: "Red or green?" } as const;
      const reply = { tool, usage: 57 };
      const state = () => db.prepare("SELECT stage,checkpoint_digest FROM studio_jobs WHERE job_id=?").get(job.jobId)!;
      const balance = () => db.prepare("SELECT available,reserved FROM studio_accounts").get();
      const receipt = (text?: unknown) => {
        const op = db.prepare("SELECT * FROM studio_operations").get()!;
        return { operationId: op.operation_id, requestDigest: op.request_digest,
          outcome: { actual: 57, receiptDigest: digest(text ?? "usage") }, ...(text ? {reply: text} : {}) };
      };
      const deliver = (body: unknown) => api(h, "/supervisor/reconcile", body, service);
      const send = vi.fn(async () => {
        if (scenario === "usage-first") await data(deliver(receipt()));
        if (scenario === "queued" || scenario === "legacy-corrupt" || scenario.startsWith("v0.")) h.clock.advanceSeconds(61);
        if (scenario === "cancelled") await data(api(h, "/jobs/" + job.jobId + "/cancel", { commandId: "halt" }));
        if (scenario === "invalid") {
          expect((await deliver(receipt({ tools: [], usage: 57 }))).status).toBe(400);
          expect(balance()).toEqual({ available: 920, reserved: 80 });
          expect(state().stage).toBe("submitted");
        }
        return stream("deepseek", tool);
      });
      // Captured from the original cloud composer on this exact source and edit.
      // Reclaim with the current default composer after the paid request was lost.
      const legacy = scenario === "v0.3.4" ? "4aa8984cdaaa0c1a2c45a13b6ac520082aa6b24eee9435000305318e7abf6d4d"
        : scenario === "v0.3.5" ? "c3250d6e727bfe795f190f07db21c9fbc84fe677c556bf797952d4f8c689d83f" : undefined;
      const run = () => runNext({ ...runtime, providers: work => ({ ...runtime.providers(work),
        ...(legacy && !work.checkpoint ? {composeContext: (input: Parameters<typeof defaultComposeContext>[0]) => {
          const pinned = defaultComposeContext(input, legacy);
          if (pinned.policyDigest !== legacy) throw Error("Legacy fixture drift");
          return pinned;
        }} : {}),
        router: new CloudRouter([deployment(send)]) }) }, signal);
      if (scenario === "authorization") {
        db.exec(`CREATE TRIGGER fail_begin BEFORE UPDATE OF status ON studio_operations
          WHEN NEW.status='submitted' BEGIN SELECT RAISE(ABORT,'injected authorization failure'); END`);
        await expect(run()).rejects.toThrow();
        db.exec("DROP TRIGGER fail_begin");
        expect(state().checkpoint_digest).toBeNull();
        expect(balance()).toEqual({ available: 1000, reserved: 0 });
        expect(send).not.toHaveBeenCalled();
        h.clock.advanceSeconds(61);
      }
      if (legacy || ["queued", "legacy-corrupt", "cancelled"].includes(scenario)) {
        await expect(run()).rejects.toThrow("STALE_LEASE");
        if (legacy || scenario === "queued") await reclaimExpired(ctx, job.jobId);
        if (legacy) {
          const key = String(state().checkpoint_digest);
          expect(await readJson(ctx, tenant(ctx) + "/cas/" + key, key)).toMatchObject({policyDigest: legacy});
        }
        await Promise.all([data(deliver(receipt(reply))), data(deliver(receipt(reply)))]);
        if (scenario === "legacy-corrupt") {
          const hash = String(state().checkpoint_digest);
          const cp = await readJson(ctx, tenant(ctx) + "/cas/" + hash, hash) as object;
          const corrupt = await storeJson(ctx, { ...cp, phase: { stage: "reply", reply: { tools: [], usage: 57 } } });
          db.prepare("UPDATE studio_jobs SET checkpoint_digest=? WHERE job_id=?").run(corrupt, job.jobId);
          await expect(run()).rejects.toThrow("MODEL_TOOL_PROTOCOL_ERROR");
          expect((await t.project(job.projectId, signal)).writerJobId).toBeNull();
        }
      }
      await run();
      const expected = scenario === "legacy-corrupt" ? "failed" : scenario === "cancelled" ? "cancelled" : "waiting_decision";
      expect(state().stage).toBe(expected);
      const before = state();
      await data(deliver(receipt()));
      await data(deliver(receipt(reply)));
      for (const conflict of [
        { ...receipt(), requestDigest: digest("another turn") },
        { ...receipt(), operationId: digest("another operation") },
        { ...receipt(), outcome: { actual: 58, receiptDigest: digest("usage") } },
        { ...receipt(), outcome: { actual: 57, receiptDigest: digest("different statement") } },
        { ...receipt(), outcome: { refund: true, receiptDigest: digest("refund") } },
        receipt({ ...reply, tool: { ...tool, question: "A different reply?" } }),
      ]) expect((await deliver(conflict)).status).toBe(409);
      expect(state()).toEqual(before);
      expect(send).toHaveBeenCalledOnce();
      expect(balance()).toEqual({ available: 943, reserved: 0 });
      expect(db.prepare("SELECT kind FROM studio_ledger WHERE kind='settle'").all()).toHaveLength(1);
    } finally { h.close(); }
  }, 30000);

it.each([true, false])("rolls back settlement with a failed reply checkpoint (reclaimed first: %s)", async reclaimed => {
  const { h, runtime, transport, initial, queue } = await setup();
  const db = h.db.sqlite;
  const t = transport(owner);
  try {
    await openAccount(context(h), "tokens", 1000);
    const job = await t.edit({ projectId: initial.build.projectId, commandId: "fault", baseRevision: 1,
      change: {kind: "prompt", prompt: "Speed up", modelChoice: pin} }, signal);
    const reply = { tool: queue[0], usage: 57 };
    db.exec(`CREATE TRIGGER fail_reply BEFORE UPDATE OF checkpoint_digest ON studio_jobs
      WHEN NEW.stage='reply' BEGIN SELECT RAISE(ABORT,'injected checkpoint failure'); END`);
    await expect(runNext(runtime, signal)).rejects.toThrow();
    db.exec("DROP TRIGGER fail_reply");
    const op = db.prepare("SELECT * FROM studio_operations").get()!;
    expect(op.status).toBe("submitted");
    expect(db.prepare("SELECT kind FROM studio_ledger").all()).toEqual([{kind: "reserve"}]);
    h.clock.advanceSeconds(61);
    if (reclaimed) await runNext(runtime, signal);
    expect(queue).toEqual([play]);
    const service = "accounting-service-token".repeat(2);
    Object.assign(h.env, { STUDIO_RECONCILE_TOKEN: service });
    const body = { operationId: op.operation_id, requestDigest: op.request_digest, reply,
      outcome: {actual: 57, receiptDigest: digest(reply)} };
    await Promise.all([1, 2].map(() => data(api(h, "/supervisor/reconcile", body, service))));
    await data(api(h, "/supervisor/reconcile", body, service));
    await runNext(runtime, signal);
    expect((await t.fetchProgressSnapshot(job.jobId, signal)).data).toMatchObject({status: "succeeded", revision: 2});
    expect(db.prepare("SELECT available,reserved FROM studio_accounts").get()).toMatchObject({available: 886, reserved: 0});
    expect(db.prepare("SELECT count(*) AS n FROM studio_ledger WHERE kind='settle' AND operation_id=?")
      .get(op.operation_id)!.n).toBe(1);
  } finally { h.close(); }
}, 30000);

it("releases the writer when accounting confirms usage before a provider disconnect", async () => {
  const { h, runtime, transport, initial } = await setup();
  const t = transport(owner);
  const service = "accounting-service-token".repeat(2);
  Object.assign(h.env, { STUDIO_RECONCILE_TOKEN: service });
  try {
    await openAccount(context(h), "tokens", 1000);
    const job = await t.edit({ projectId: initial.build.projectId, commandId: "early", baseRevision: 1,
      change: {kind: "prompt", prompt: "Speed up", modelChoice: pin} }, signal);
    const send = vi.fn(async () => {
      const op = h.db.sqlite.prepare("SELECT * FROM studio_operations").get()!;
      await data(api(h, "/supervisor/reconcile", {
        operationId: op.operation_id, requestDigest: op.request_digest,
        outcome: { actual: 18, receiptDigest: digest("usage") },
      }, service));
      throw Error("Disconnected before reply");
    });
    await runNext({ ...runtime, providers: work => ({ ...runtime.providers(work),
      router: new CloudRouter([deployment(send)]) }) }, signal);
    expect(send).toHaveBeenCalledOnce();
    expect((await t.fetchProgressSnapshot(job.jobId, signal)).data.status).toBe("failed");
    expect((await t.project(job.projectId, signal)).writerJobId).toBeNull();
    expect(h.db.sqlite.prepare("SELECT available,reserved FROM studio_accounts").get()).toMatchObject({available: 982, reserved: 0});
  } finally { h.close(); }
}, 30000);

it("fences expired workers and reconciles a lost provider reply without a second charge", async () => {
  const { h, runtime, transport, releaseId } = await setup();
  try {
    const create = transport(viewer);
    const info = await create.fetchRemixProvenance(releaseId, signal);
    const { projectId } = await create.fork(
      { releaseId, commandId: "copy", expectedManifestDigest: info!.expectedManifestDigest },
      signal,
    );
    const old = await runtime.http.claim(signal);
    expect(old?.job.kind).toBe("build");
    h.clock.advanceSeconds(61);
    await runNext(runtime, signal);
    const stale = await api(h, "/supervisor/complete", { lease: old!.job, errorCode: "CANCELLED" }, token);
    expect(stale.status).toBe(409);
    const account = await openAccount(context(h, viewer), "tokens", 1000);
    await create.edit(
      {
        projectId,
        commandId: "ambiguous",
        baseRevision: 1,
        change: { kind: "prompt", prompt: "Tune speed", modelChoice: pin },
      },
      signal,
    );
    let sends = 0;
    const lost: Runtime = {
      ...runtime,
      providers(work) {
        const { policy } = runtime.providers(work);
        return {
          policy,
          router: new CloudRouter([
            deployment(async () => {
              sends++;
              throw Error("Lost reply");
            }),
          ]),
        };
      },
    };
    await runNext(lost, signal);
    expect(await runNext(lost, signal)).toBe(false);
    const op = h.db.sqlite.prepare("SELECT operation_id,request_digest,status FROM studio_operations").get()!;
    expect(op.status).toBe("reconciling");
    const service = "accounting-service-token".repeat(2);
    Object.assign(h.env, { STUDIO_RECONCILE_TOKEN: service });
    const body = {
      operationId: op.operation_id,
      requestDigest: op.request_digest,
      outcome: { actual: 18, receiptDigest: digest("usage") },
    };
    expect((await api(h, "/supervisor/reconcile", body, token)).status).toBe(401);
    for (let i = 0; i < 2; i++) await data(api(h, "/supervisor/reconcile", body, service));
    expect(sends).toBe(1);
    expect(await data(api(h, "/accounts/" + account.accountId, undefined, viewer))).toMatchObject({
      available: 982,
      reserved: 0,
    });
    expect((await create.project(projectId, signal)).writerJobId).toBeNull();
  } finally {
    h.close();
  }
}, 30000);

// The opt-in Linux test exercises the production launch path with a pinned
// image. The default local test uses the real compiler in the test process.
function testCompiler(fallback: Runtime["build"]) {
  const image = process.env.VOXA_TEST_PODMAN_IMAGE;
  if (!image) return { build: fallback, digest: toolchain };
  const pem = (key: typeof signer.privateKey) => key.export({ format: "pem", type: "pkcs8" }).toString();
  const { build } = linuxWorkers(image, "checker@sha256:" + toolchain, "checker", pem(signer.privateKey), pem(keys.privateKey));
  return { build, image, digest: image.split("@sha256:")[1]! };
}
const repairCases = [
  { templateId: "blank-three-3d", anchor: "export const initialConfig = config;",
    broken: ["({ hp: 1 }).speed;", "5 as string;"], fixed: "export const repairedSpeed = 5;",
    expected: ["TS2339", "TS2352"] },
  ...process.env.VOXA_TEST_PODMAN_IMAGE ? [
    { templateId: "gate-rush", anchor: 'import Phaser from "phaser";', broken: ["const speed = ;"],
      fixed: "export const repairedSpeed = 5;", expected: ["BUNDLE_ERROR"] },
  ] : [],
];

it.each(repairCases)("repairs real $templateId compiler errors and uploads only the winning attempt", async test => {
  const { h, runtime, queue, transport } = await setup();
  try {
    const create = transport(owner);
    const compiler = testCompiler(runtime.build);
    const account = await openAccount(context(h), "tokens", 1000);
    const template = { templateId: test.templateId, templateVersion: templateVersion(test.templateId as keyof typeof catalog) };
    if (test.templateId === "blank-three-3d") {
      const dir = await mkdtemp(join(tmpdir(), "three-"));
      try {
        const manifest = await scaffoldOfficial("blank-three-3d", dir);
        await sealCatalogSource(context(h), template, { manifest, read: path => readFile(join(dir, path)) });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const job = await create.start({ kind: "template", ...template, commandId: "repair", prompt: "Add speed",
      constraints: [], modelChoice: pin }, signal);
    queue.length = 0;
    let find = test.anchor;
    for (const fragment of [...test.broken, test.fixed]) {
      const replace = test.anchor + "\n" + fragment;
      queue.push({ name: "edit_file", path: "src/main.ts", find, replace, parentRevision: 1 }, play);
      find = replace;
    }
    const attempts: string[] = [];
    const codes: string[] = [];
    const checked: string[] = [];
    let artifactDigest: string | undefined;
    await runNext({
      ...runtime, toolchain: compiler.digest,
      providers(work) {
        const deployment = runtime.providers(work);
        deployment.policy.toolchainDigest = compiler.digest;
        return deployment;
      },
      async build(input, dir, signal) {
        expect(input.request.jobId).toBe(job.jobId);
        for (const previous of attempts) await expect(stat(previous)).rejects.toMatchObject({ code: "ENOENT" });
        attempts.push(dir);
        try {
          const out = await compiler.build(input, dir, signal);
          artifactDigest = out.play.artifactDigest;
          return out;
        } catch (error) {
          if (error instanceof BuildDiagnosticsError) {
            codes.push(error.detail.diagnostics[0]!.code);
            if (compiler.image) expect((await stat(join(dir, "out/diagnostics.json"))).mode & 0o777).toBe(0o600);
          }
          throw error;
        }
      },
      async check(input, signal) {
        expect(input.dir).toBe(attempts.at(-1));
        expect(input.build.artifactDigest).toBe(artifactDigest);
        checked.push(input.purpose + "/" + input.profile);
        if (input.purpose === "play") return { purpose: "play", profile: input.profile,
          result: "unverifiable", reason: "UNSUPPORTED_INPUT_PATH" };
        return runtime.check!(input, signal);
      },
    }, signal);
    expect(codes).toEqual(test.expected);
    expect(checked).toEqual(["boot/desktop_pointer", "play/touch_portrait", "play/desktop_pointer"]);
    expect(new Set(attempts).size).toBe(codes.length + 1);
    for (const dir of attempts) await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    const snap = await create.fetchProgressSnapshot(job.jobId, signal);
    expect(snap.data).toMatchObject({ status: "succeeded", revision: 2 });
    expect(h.db.sqlite.prepare("SELECT artifact_digest FROM studio_builds WHERE project_id=?").all(job.projectId))
      .toEqual([{ artifact_digest: artifactDigest }]);
    const charges = 2 * attempts.length;
    expect(h.db.sqlite.prepare("SELECT count(*) AS n FROM studio_operations WHERE job_id=? AND status='settled'")
      .get(job.jobId)!.n).toBe(charges);
    expect(await data(api(h, "/accounts/" + account.accountId))).toMatchObject({ available: 1000 - charges * 57, reserved: 0 });
    if (compiler.image) console.info(JSON.stringify({ jobId: job.jobId, codes, attempts: attempts.length,
      settled: charges, tokens: charges * 57, artifactDigest, buildId: snap.data.buildId }));
  } finally {
    h.close();
  }
}, 30000);

it.each(["design-constraints.json", "src/voxa-play.json"])("repairs imported %s in one Three author job", async path => {
  const { h, runtime, transport } = await setup();
  const dir = await mkdtemp(join(tmpdir(), "imported-three-"));
  try {
    await openAccount(context(h), "tokens", 1000);
    const template = { templateId: "blank-three-3d", templateVersion: "7a2fc94a" } as const;
    const manifest = await scaffoldOfficial(template.templateId, dir);
    const constraints = path === "design-constraints.json";
    const original = await readFile(join(dir, path), "utf8");
    const broken = Buffer.from(constraints ? brokenConstraints(original) : '{"viewportMode":');
    const entry = manifest.files.find(f => f.path === path)!;
    entry.bytes = broken.length;
    entry.digest = sha256Hex(broken);
    await sealCatalogSource(context(h), template, { manifest, read: async file =>
      file === path ? broken : readFile(join(dir, file)) });
    const create = transport(owner);
    const job = await create.start({ kind: "template", ...template, commandId: "constraints",
      prompt: "Call the game Star Rings", constraints: [], modelChoice: pin }, signal);
    const commands: AuthorTool[] = [
      { name: "edit_file", path: "index.html", find: "Untitled 3D Game", replace: "Star Rings", parentRevision: 1 },
      play, { name: "read_file", path },
      { name: "edit_file", path: "index.html", find: "Star Rings", replace: "Unrelated edit", parentRevision: 1 },
      { name: "write_file", path, content: original, parentRevision: 1 }, play,
    ];
    const attempts: string[] = [];
    const requests: string[] = [];
    await runNext({
      ...runtime, fastPreview: true,
      providers(work) {
        return { ...runtime.providers(work), router: new CloudRouter([deployment(async (_, init) => {
          requests.push(JSON.parse(String(init!.body)).messages[1].content);
          return stream("deepseek", commands.shift()!);
        })]) };
      },
      async build(input, attempt, signal) {
        expect(input.request.jobId).toBe(job.jobId);
        attempts.push(input.preview ? "preview" : "formal");
        if (attempts.length === 3) {
          expect(await readFile(join(attempt, "input/source", path), "utf8")).toBe(original);
          expect(await readFile(join(attempt, "input/source/index.html"), "utf8")).toContain("Star Rings");
        }
        return runtime.build(input, attempt, signal);
      },
    }, signal);
    expect(attempts).toEqual(constraints ? ["preview", "formal", "formal"] : ["preview", "formal", "preview", "formal"]);
    expect(requests).toHaveLength(6);
    const failure = JSON.parse(requests[2]!).recent.find((item: {tool: string}) => item.tool === "build_diagnostics").result;
    expect(failure).toMatchObject({ code: "BUILD_DIAGNOSTICS", kind: "schema", attempt: 1 });
    expect(failure.diagnostics).toHaveLength(constraints ? 8 : 1);
    for (const item of failure.diagnostics) expect(item).toMatchObject({ file: path, code: "SCHEMA_INVALID" });
    const fields = constraints ? ["visualDirection", "lockedRules[0]", "artDirection", "experienceProbe.action",
      "regressionProbes[0].action"] : ["Invalid JSON syntax"];
    for (const field of fields)
      expect(JSON.stringify(failure)).toContain(field);
    expect(JSON.stringify(failure)).not.toMatch(/Users|privateFixture|hiddenValue|scenario/);
    const revision = constraints ? 3 : 2;
    expect((await create.fetchProgressSnapshot(job.jobId, signal)).data).toMatchObject({ status: "succeeded", revision });
    expect(h.db.sqlite.prepare("SELECT revision,kind,status FROM studio_builds WHERE project_id=? ORDER BY rowid").all(job.projectId))
      .toEqual([{ revision: 2, kind: "preview", status: "sealed" }, { revision, kind: "formal", status: "verified" }]);
  } finally {
    h.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

function expectRepairCard(h: Awaited<ReturnType<typeof harness>>, jobId: string, code: string) {
  const rows = h.db.sqlite.prepare("SELECT body,meta_json FROM studio_messages WHERE job_id=? AND kind='repair'").all(jobId);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.body).toBe("This version needs a fix.");
  expect(JSON.parse(String(rows[0]!.meta_json))).toEqual({
    v: 1, key: "repair.available", error: { code, repairable: true, diagnosticId: jobId },
  });
}

it("claims a historical publication check through HTTP and returns the runner's structured boot result", async () => {
  const { h, runtime, initial, releaseId, transport } = await setup();
  try {
    const { projectId, buildId, artifactDigest } = initial.build;
    const create = transport(owner);
    await create.edit({ projectId, commandId: "restore", baseRevision: 1,
      change: { kind: "restore", revision: 1 } }, signal);
    // Rotating the checker invalidates the old receipt without changing the sealed build.
    Object.assign(h.env, { STUDIO_CHECKER_ID: "new-checker" });
    const path = "/projects/" + projectId + "/publish";
    const report = { purpose: "boot", profile: "desktop_pointer", result: "failed", reason: "BLANK_FRAME" } as const;
    const publish = (commandId = "checkPast") => api(h, path, { commandId, revision: 1, title: "Gate Rush",
      buildId, artifactDigest, expectedLatestReleaseId: releaseId, ifMetadataVersion: 0 });
    const queued = await publish();
    expect(queued.status, await queued.clone().text()).toBe(202);
    const { data: { jobId } } = await queued.json();
    const build = vi.fn(async () => { throw Error("Unexpected compilation"); });
    const check = vi.fn(async (input: Parameters<NonNullable<Runtime["check"]>>[0]) => {
      expect(input.build).toMatchObject({ projectId, buildId, artifactDigest, revision: 1 });
      expect(input.play).toEqual(initial.play);
      return report;
    });
    await runNext({ ...runtime, build, check }, signal);
    expect(build).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledOnce();
    const failed = await publish();
    expect(failed.status).toBe(422);
    expect(await failed.json()).toMatchObject({ error: {
      code: "BLANK_FRAME", action: "repair", diagnosticId: jobId, check: report,
    } });
    expect(await create.project(projectId, signal)).toMatchObject({ currentRevision: 2, writerJobId: null });
    expect(h.db.sqlite.prepare("SELECT revision FROM studio_messages WHERE job_id=? AND kind='repair'").get(jobId))
      .toEqual({ revision: 1 });

    // A new explicit intent can retry the same sealed bytes. Restore the trusted
    // checker before claim so its proof must pass the normal signature path.
    expect((await publish("retryPast")).status).toBe(202);
    Object.assign(h.env, { STUDIO_CHECKER_ID: "checker" });
    await runNext({ ...runtime, build }, signal);
    expect(build).not.toHaveBeenCalled();
    const released = await data(publish("retryPast"));
    expect(released).toMatchObject({ state: "published", revision: 1 });
    expect(await data(publish("retryPast"))).toEqual(released);
    expect(await create.project(projectId, signal)).toMatchObject({ currentRevision: 2, writerJobId: null });
  } finally {
    h.close();
  }
});

it("completes exhausted repairs once without uploading failed artifacts or moving current or best", async () => {
  const { h, runtime, transport, send } = await setup();
  try {
    const create = transport(owner);
    await openAccount(context(h), "tokens", 1000);
    const projectId = String(h.db.sqlite.prepare("SELECT project_id FROM studio_builds").get()!.project_id);
    await create.edit({ projectId, commandId: "keep1", baseRevision: 1, change: { kind: "keep", revision: 1 } }, signal);
    const job = await create.edit({ projectId, commandId: "fail", baseRevision: 1,
      change: { kind: "prompt", prompt: "Increase speed", modelChoice: pin } }, signal);
    const commands: AuthorTool[] = [];
    for (let i = 0; i < 4; i++) commands.push({
      name: "write_file", path: "src/main.ts", content: "export const x = " + i + ";", parentRevision: 1,
    }, play);
    const calls: string[] = [];
    const complete: unknown[] = [];
    const dirs: string[] = [];
    const http = new ControlHttp(portal, token, async (url, init) => {
      const action = String(url).split("/").at(-1)!;
      calls.push(action);
      if (action === "complete") complete.push(JSON.parse(String(init!.body)));
      return send(url, init);
    });
    await expect(runNext({
      ...runtime, http, providers(work) {
        return { ...runtime.providers(work), router: new CloudRouter([deployment(async () => stream("deepseek", commands.shift()!))]) };
      },
      async build({ request }, dir) {
        dirs.push(dir);
        await writeFile(join(dir, "out/build.json"), "poison");
        throw new BuildDiagnosticsError({ ...request, code: "BUILD_DIAGNOSTICS", detail: { kind: "tsc",
          diagnostics: [{ file: "src/main.ts", line: 1, col: 2, code: "TS2339", message: "Missing /private/foo" }] } });
      },
    }, signal)).rejects.toThrow("REPAIR_EXHAUSTED");
    expectRepairCard(h, job.jobId, "REPAIR_EXHAUSTED");
    expect(new Set(dirs).size).toBe(4);
    for (const dir of dirs) await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(complete).toMatchObject([{ errorCode: "REPAIR_EXHAUSTED", lease: { jobId: job.jobId },
      diagnostic: { kind: "tsc", diagnostics: [{ message: "Missing [redacted]" }] } }]);
    expect(calls.filter(action => ["build", "challenge", "receipt"].includes(action))).toEqual([]);
    expect(await create.project(projectId, signal)).toMatchObject({ currentRevision: 1, bestRevision: 1, writerJobId: null });
    expect((await create.fetchProgressSnapshot(job.jobId, signal)).data).toMatchObject({ status: "failed", errorCode: "REPAIR_EXHAUSTED" });
  } finally {
    h.close();
  }
});

it("checks historical sealed files without building, uploading or changing the writer's current revision", async () => {
  const { h, runtime, initial, transport } = await setup();
  try {
    const create = transport(owner);
    const { build, play } = initial;
    const { projectId, buildId } = build;
    await openAccount(context(h), "tokens", 1000);
    await create.edit({ projectId, commandId: "next", baseRevision: 1,
      change: { kind: "prompt", prompt: "Increase speed", modelChoice: pin } }, signal);
    await runNext(runtime, signal);
    await create.edit({ projectId, commandId: "historical", baseRevision: 2, change: { kind: "check" } }, signal);
    const current = (await runtime.http.claim(signal))!;
    expect(current.sourceManifestDigest).not.toBe(build.sourceManifestDigest);
    const target = { targetRevision: 1, targetBuildId: buildId, build, play };
    const compile = vi.fn(async () => { throw Error("Unexpected compilation"); });
    const { jobId, generation, leaseOwner } = current.job;
    const lease = { jobId, generation, leaseOwner };
    const calls: string[] = [];
    const completions: unknown[] = [];
    let checkId: string | undefined;
    let checkTarget: typeof current.checkTarget = target;
    let corrupt = false;
    const http = new ControlHttp(portal, token, async (url, init) => {
      // This fixture models the new Worker endpoints on the frozen v1 base.
      const action = String(url).split("/").at(-1)!;
      const body = JSON.parse(String(init!.body));
      const reply = (data: unknown) => Response.json({ ok: true, data });
      calls.push(action);
      if (action === "claim") return reply({ ...current, checkTarget });
      expect(body.lease).toEqual(lease);
      switch (action) {
        case "read": {
          expect(body).toEqual({ lease, digest: expect.any(String) });
          const file = play.files.find(file => file.digest === body.digest)!;
          const obj = await h.bucket.get(buildFileKey(owner, buildId, file.path));
          return new Response(corrupt ? "wrong artifact" : await obj!.arrayBuffer());
        }
        case "challenge":
          expect(body.buildId).toBe(buildId);
          return reply(digest([lease, buildId, body.purpose, body.deviceProfile]));
        case "receipt":
          expect(await verifyReceipt(body.signed, h.env, build)).toBe(true);
          expect(body.signed.check.purpose).toBe("boot");
          checkId = body.signed.check.checkId;
          return reply(true);
        case "complete":
          completions.push(body);
          return reply(true);
        default:
          throw Error("Unexpected action " + action);
      }
    });
    const checkRuntime: Runtime = {
      ...runtime, http, build: compile,
      async check(input, signal) {
        expect(input.build).toEqual(build);
        expect(input.play).toEqual(play);
        if (input.purpose === "play") return { purpose: "play", profile: input.profile,
          result: "failed", reason: "PAUSE_DRIFT" };
        return runtime.check!(input, signal);
      },
    };
    for (const bad of [{ ...target, targetBuildId: "wrong" }, { ...target, targetRevision: 2 },
      { ...target, build: { ...build, projectId: "other" } },
      { ...target, play: { ...play, artifactDigest: digest("wrong") } }]) {
      checkTarget = bad;
      await expect(runNext(checkRuntime, signal)).rejects.toThrow("CHECK_REQUIRED");
    }
    expect(calls).not.toContain("read");
    checkTarget = target;
    corrupt = true;
    await expect(runNext(checkRuntime, signal)).rejects.toThrow("INVALID_SOURCE");
    expect(calls).not.toContain("challenge");
    corrupt = false;
    await runNext(checkRuntime, signal);
    expect(checkId).toBeTruthy();
    expect(completions.at(-1)).toEqual({ lease, buildId, checkId, checks: [
      { purpose: "boot", profile: "desktop_pointer", result: "passed", reason: null },
      { purpose: "play", profile: "touch_portrait", result: "failed", reason: "PAUSE_DRIFT" },
      { purpose: "play", profile: "desktop_pointer", result: "failed", reason: "PAUSE_DRIFT" },
    ] });
    expect(calls.filter(action => action === "receipt")).toHaveLength(1);
    expect(compile).not.toHaveBeenCalled();
    expect((await create.project(projectId, signal)).currentRevision).toBe(2);
  } finally {
    h.close();
  }
});

it.each([
  ["failed", "BLANK_FRAME"], ["unverifiable", "BROWSER_SANDBOX_INACTIVE"],
] as const)("passes the %s boot reason to complete and withholds certification", async (result, reason) => {
  const { h, runtime, send, initial } = await setup();
  try {
    const job = await data(api(h, "/commands", { projectId: initial.build.projectId, baseRevision: 1,
      commandId: "noReceipt", change: { kind: "check" } }));
    const report = { purpose: "boot", profile: "desktop_pointer", result, reason } as const;
    const complete: unknown[] = [];
    const http = new ControlHttp(portal, token, async (url, init) => {
      const action = String(url).split("/").at(-1);
      expect(action).not.toBe("receipt");
      if (action === "complete") complete.push(JSON.parse(String(init!.body)));
      return send(url, init);
    });
    await runNext({ ...runtime, http, check: async () => report }, signal);
    expect(complete).toEqual([{ lease: expect.objectContaining({ jobId: job.jobId }), errorCode: "CHECK_REQUIRED",
      checks: [report] }]);
  } finally {
    h.close();
  }
});

it("reports a build-only compiler rejection without starting an author operation", async () => {
  const { h, runtime, initial, send } = await setup();
  try {
    const job = await data(api(h, "/commands", { projectId: initial.build.projectId, baseRevision: 1,
      commandId: "noAuthor", change: { kind: "build" } }));
    const complete: unknown[] = [];
    const http = new ControlHttp(portal, token, async (url, init) => {
      const action = String(url).split("/").at(-1)!;
      expect(["build", "put", "receipt", "challenge", "author"]).not.toContain(action);
      if (action === "complete") complete.push(JSON.parse(String(init!.body)));
      return send(url, init);
    });
    const detail = { kind: "esbuild", diagnostics: [
      { file: "src/main.ts", line: 5, col: 3, code: "BUNDLE_ERROR", message: "Unexpected token" },
    ] } as const;
    await expect(runNext({ ...runtime, http, async build({ request }) {
      throw new BuildDiagnosticsError({ ...request, code: "BUILD_DIAGNOSTICS",
        detail: { ...detail, diagnostics: [...detail.diagnostics] } });
    } }, signal)).rejects.toThrow("BUILD_DIAGNOSTICS");
    expectRepairCard(h, job.jobId, "BUILD_DIAGNOSTICS");
    expect(complete).toEqual([{ lease: expect.objectContaining({ jobId: job.jobId }),
      errorCode: "BUILD_DIAGNOSTICS", diagnostic: detail }]);
    expect(h.db.sqlite.prepare("SELECT count(*) AS n FROM studio_operations").get()!.n).toBe(0);
  } finally {
    h.close();
  }
});

it("rechecks an unchanged revision without replacing its immutable PlayManifest", async () => {
  const { h, runtime } = await setup();
  try {
    const row = h.db.sqlite.prepare("SELECT project_id, build_id FROM studio_builds").get()!;
    const job = await data(
      api(h, "/commands", {
        projectId: row.project_id,
        baseRevision: 1,
        commandId: "recheck",
        change: { kind: "check" },
      }),
    );
    await runNext(runtime, signal);
    expect(await data(api(h, "/jobs/" + job.jobId + "/snapshot"))).toMatchObject({
      data: { status: "succeeded", buildId: row.build_id },
    });
    expect(h.db.sqlite.prepare("SELECT count(*) AS n FROM studio_builds").get()!.n).toBe(1);
  } finally {
    h.close();
  }
}, 30000);

it.each([false, true])("yields review until paired binary evidence and fences edits, preempt=%s", async preempt => {
  const { h, runtime, transport, initial } = await setup(false, !preempt);
  try {
    const t = transport(owner);
    const { projectId } = initial.build;
    await t.edit({ projectId, commandId: "keepBest", baseRevision: 1, change: { kind: "keep", revision: 1 } }, signal);
    await openAccount(context(h), "tokens", 1000);
    const edit = await t.edit({ projectId, commandId: "update", baseRevision: 1,
      change: { kind: "prompt", prompt: "Increase speed", modelChoice: pin } }, signal);
    await runNext({...runtime, fastPreview: true}, signal);
    expect(h.db.sqlite.prepare("SELECT revision,kind,status FROM studio_builds WHERE project_id=? AND revision=2 ORDER BY rowid").all(projectId))
      .toEqual([{revision: 2, kind: "preview", status: "sealed"}, {revision: 2, kind: "formal", status: "verified"}]);
    const child = h.db.sqlite.prepare("SELECT * FROM studio_jobs WHERE stage='review'").get()!;
    expect(child).toMatchObject({status: "waiting", base_revision: 2, lease_owner: null});
    expect(await runNext(runtime, signal)).toBe(false);
    const second = await t.fetchProgressSnapshot(edit.jobId, signal);
    const beforeFrames = h.db.sqlite.prepare("SELECT * FROM studio_checks ORDER BY rowid").all();
    for (const buildId of [initial.build.buildId, second.data.buildId!]) {
      const grant = await t.preview(buildId, signal);
      const revision = grant.build.revision;
      const {jobId} = await t.revision(projectId, revision, signal);
      for (const [i, phase] of ["before", "peak", "after", "no_input"].entries()) {
        const tick = [0, 3, 6, 3][i]!;
        const png = image(phase === "no_input" ? 62 : 20 + tick, tick, 90 + revision);
        const meta = { projectId, revision, jobId, ...grant.mount.identity, authority: "device_diagnostic",
          source: "same_render_frame", actionId: "jump", seed: "seed1", viewport: {width, height},
          phase, frameDigest: sha256Hex(png), tick, atMs: tick * 20, hitTarget: true, audible: false,
          inputTrace: phase === "peak" ? [{tick: 1, control: "jump", edge: "down"}] : [] };
        const upload = (frame: unknown, user = String(owner), bytes = png) => api(h, "/frames", undefined, user, {
          method: "POST", body: new Uint8Array(bytes), headers: {"content-type": "image/png", "x-studio-frame": JSON.stringify(frame)},
        });
        if (!i) {
          expect((await upload({...meta, authority: "trusted_checker"})).status).toBe(400);
          for (const purpose of ["publish_boot", "play"]) {
            expect((await upload({...meta, purpose, result: "passed"})).status).toBe(400);
            expect(await verifyReceipt({check: {...meta, purpose, result: "passed"}}, h.env, grant.build)).toBe(false);
          }
          expect((await upload(meta, viewer)).status).toBe(404);
          expect((await upload({...meta, generation: 9})).status).toBe(404);
          expect((await upload({...meta, viewport: {width: 4000, height: 4000}})).status).toBe(400);
          expect((await upload(meta, owner, Buffer.alloc(2097153))).status).toBe(413);
        }
        expect(await data(upload(meta))).toMatchObject({authority: "device_diagnostic", complete: i === 3});
        expect((await upload({...meta, tick: tick + 1})).status).toBe(409);
      }
    }
    expect(h.db.sqlite.prepare("SELECT * FROM studio_checks ORDER BY rowid").all()).toEqual(beforeFrames);
    const receipts = () => h.db.sqlite.prepare("SELECT count(*) AS n FROM studio_checks").get()!.n;
    const count = receipts();
    if (preempt) {
      const stale = await runtime.http.claim(signal);
      expect(stale?.job.stage).toBe("review");
      await t.edit({projectId, commandId: "priority", baseRevision: 2,
        change: {kind: "prompt", prompt: "Change the sky", modelChoice: pin}}, signal);
      expect((await api(h, "/supervisor/reviewDone", {lease: stale!.job}, token)).status).toBe(409);
      expect(h.db.sqlite.prepare("SELECT status FROM studio_jobs WHERE job_id=?").get(child.job_id)!.status).toBe("cancelled");
    } else {
      const reviewing = await t.loadWorkspace(projectId, signal);
      expect(reviewing.activeJob?.stage).toBe("review");
      await auditWorkspace(h, projectId, "review");
      const critic = vi.fn(async () => ({usage: 90, verdict: criticReply()}));
      await runNext({...runtime, providers(work) {
        return {...runtime.providers(work), router: new CloudRouter([{...deployment(vi.fn()), critic}])};
      }}, signal);
      expect(critic).toHaveBeenCalledOnce();
      expect(h.db.sqlite.prepare("SELECT status,actual FROM studio_operations WHERE job_id=?").get(child.job_id))
        .toMatchObject({status: "settled", actual: 90});
      expect(h.db.sqlite.prepare("SELECT body FROM studio_messages WHERE job_id=?").get(child.job_id)!.body)
        .toBe("Increase contrast on the finish line.");
      expect((await t.project(projectId, signal)).writerJobId).toBeNull();
    }
    expect(receipts()).toBe(count);
    expect((await t.project(projectId, signal)).bestRevision).toBe(1);
    if (!preempt) {
      const page = await t.loadWorkspace(projectId, signal);
      const guard = page.revisions.items.find(item => item.revision === 2)!.keepGuard!;
      const candidate = page.preview!.buildId;
      const playing = page.best!.buildId;
      expect(projectVersionDecision({
        active: candidate, candidate, best: playing, mounted: playing, acknowledged: playing,
        published: String(page.published?.revision), archived: false, inputBusy: true, generation: guard.generation,
      })).toMatchObject({ playing, waitingForSwitch: true, canContinuePlaying: true, canAdopt: false });
      const patch = {op: "keep", commandId: "keepNew", baseRevision: 2, revision: 2, guard};
      const keep = (user: string, fields = guard) =>
        api(h, "/projects/" + projectId, {...patch, guard: fields}, user, {method: "PATCH"});
      expect((await keep(viewer)).status).toBe(404);
      expect((await keep(owner, {...guard, expectedBest: null})).status).toBe(409);
      expect((await keep(owner, {...guard, candidateDigest: digest("wrong")})).status).toBe(409);
      expect((await keep(owner, {...guard, generation: guard.generation - 1})).status).toBe(409);
      if (!await auditWorkspace(h, projectId, "keep"))
        await t.selectRevision(projectId, "keep", 2, 2, "keepNew", signal, guard);
      const kept = await t.loadWorkspace(projectId, signal);
      expect(kept.best?.revision).toBe(2);
      expect(kept.published).toEqual(page.published);
      expect(h.db.sqlite.prepare("SELECT * FROM studio_checks ORDER BY rowid").all()).toEqual(beforeFrames);
    }
  } finally { h.close(); }
}, 30000);

it("yields the queue between Voxa tasks, resumes rig and animation parts, and settles by unit", async () => {
  const {h, runtime, transport, initial, queue} = await setup(false, true);
  try {
    const base = await buildStaticHumanoidGlb({variant: "t-pose", targetTriangles: 1800});
    const baked = await runLocalHumanoidAutoRig(base, {posePreset: "t-pose"});
    const {io} = await createConfiguredNodeIO(false);
    async function part(keep?: string) {
      const doc = await readOptimizationDocument(io, new Uint8Array(baked.bytes!));
      for (const anim of [...doc.getRoot().listAnimations()]) if (anim.getName() !== keep) anim.dispose();
      return io.writeBinary(doc);
    }
    const assets = new Map([["base", base], ["rig", await part()], ["walk", await part("walk")], ["idle", await part("idle")]]);
    const posts: string[] = [], downloads: string[] = [];
    const polls = new Set<string>();
    vi.stubEnv("STUDIO_MEDIA_LICENSE_ID", undefined);
    vi.stubEnv("VOXA3D_API_KEY", secret);
    for (const key of ["VOXA3D_MODEL", "VOXA3D_RIG_MODEL", "VOXA3D_ANIMATION_MODEL"]) vi.stubEnv(key, "textured");
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (String(url).startsWith("https://cdn.voxa3d.ai/")) {
        const name = String(url).split("/").at(-1)!;
        downloads.push(name);
        return new Response(new Uint8Array(assets.get(name)!));
      }
      const rpc = JSON.parse(String(init.body));
      const reply = (result: unknown) => Response.json({jsonrpc: "2.0", id: rpc.id, result});
      if (rpc.method === "tools/list") return reply({tools: ["text_to_3d", "get_task", "rig_model", "animate_model"].map(name => ({name}))});
      const {name, arguments: args} = rpc.params;
      const id = name === "get_task" ? args.task_id : name === "text_to_3d" ? "base" : name === "rig_model" ? "rig" : args.preset;
      if (name !== "get_task") posts.push(id);
      else if (polls.has(id)) return reply({structuredContent: {id, status: "SUCCEEDED", mode: "textured",
        model_id: "model_" + id, model_urls: {glb: "https://cdn.voxa3d.ai/" + id}}});
      else polls.add(id);
      return reply({structuredContent: {id, mode: "textured", status: "PENDING"}});
    });
    for (const unit of ["tokens", "model3d", "rig", "animation"]) await openAccount(context(h), unit, 1000000);
    vi.stubEnv("DEEPSEEK_API_KEY", secret);
    const t = transport(owner);
    const projectId = initial.build.projectId;
    const j = await t.edit({projectId, commandId: "newHero", baseRevision: 1,
      change: {kind: "prompt", prompt: "Add a hero", modelChoice: pin}}, signal);
    const tool = {name: "request_media", parentRevision: 1} as const;
    queue.unshift({...tool, path: "assets/base.glb", media: {kind: "model3d", prompt: "Hero", humanoid: true, triangles: 20000}},
      {...tool, path: "assets/rig.glb", media: {kind: "rig", source: "assets/base.glb", triangles: 20000}},
      {...tool, path: "assets/hero.glb", media: {kind: "animation", source: "assets/rig.glb",
        actions: [{slot: "walk", motion: "walk"}, {slot: "idle", motion: "idle"}]}},
      {name: "request_decision", question: "Confirm the staged model"});
    queue.unshift({name: "apply_tuning_patch", key: "forwardSpeed", value: 280, path: "src/config.json", parentRevision: 1});
    const worker: Runtime = {...runtime, media, fastPreview: true, providers(work) {
      const configured = providers(work, toolchain);
      const text = deployment(async () => stream("deepseek", queue.shift()!));
      const adapters = configured.router.capabilities().filter(a => a.provider === "voxa3d").map(capabilities => ({
        capabilities, estimate: (r: {budget: number}) => r.budget,
        submit: async (op: {route: {operationId: string}}) => ({externalJobId: op.route.operationId}),
      }));
      return {...configured, router: new CloudRouter([text, ...adapters])};
    }};
    const job = () => h.db.sqlite.prepare("SELECT status,stage,checkpoint_digest,claimable_at,lease_owner FROM studio_jobs WHERE job_id=?").get(j.jobId)!;
    await runNext(worker, signal);
    expect(job()).toMatchObject({status: "queued", stage: "waiting_media"});
    expect(h.db.sqlite.prepare("SELECT revision,kind,status FROM studio_builds WHERE project_id=? AND revision=2").get(projectId))
      .toEqual({revision: 2, kind: "preview", status: "sealed"});
    expect(await runNext(worker, signal)).toBe(false);
    await auditWorkspace(h, projectId, "preview");
    const other = await transport(viewer).start({kind: "template", templateId: "gate-rush", templateVersion: templateVersion("gate-rush"),
      commandId: "another", prompt: "", constraints: []}, signal);
    expect((await runtime.http.claim(signal))!.job.jobId).toBe(other.jobId);
    for (let i = 0; i < 16 && job().status === "queued"; i++) {
      const pending = job();
      expect(pending).toMatchObject({stage: "waiting_media", lease_owner: null});
      expect(Date.parse(String(pending.claimable_at)) - +h.clock.now()).toBe(5000);
      const saved = await h.bucket.get("tenant/" + owner + "/cas/" + pending.checkpoint_digest);
      expect(await saved!.json()).toMatchObject({phase: {stage: "waiting_media"}});
      h.clock.advanceSeconds(4);
      expect(await runNext(worker, signal)).toBe(false);
      h.clock.advanceSeconds(1);
      expect(await runNext(worker, signal)).toBe(true);
      expect(await runNext(worker, signal)).toBe(false);
    }
    expect(job()).toMatchObject({status: "waiting", stage: "waiting_decision"});
    expect(posts).toEqual(["base", "rig", "walk", "idle"]);
    expect(downloads.filter(name => name === "walk")).toHaveLength(1);
    const account = h.db.sqlite.prepare(`SELECT unit,actual FROM studio_operations JOIN studio_accounts USING(account_id)
      WHERE job_id=? AND unit<>'tokens' ORDER BY studio_operations.rowid`).all(j.jobId);
    expect(account).toEqual([{unit: "model3d", actual: 1}, {unit: "rig", actual: 1}, {unit: "animation", actual: 2}]);
    const cp = await (await h.bucket.get("tenant/" + owner + "/cas/" + job().checkpoint_digest))!.json<any>();
    expect(cp.history.some((entry: any) => entry.result?.clips?.walk && entry.result.clips.idle && entry.result.rigged)).toBe(true);
    expect(cp.stagedAssets.map((asset: {license: string | null}) => asset.license)).toEqual([null, null, null]);
    await t.answerDecision(j.jobId, "Keep the fallback and build.", "approved", signal);
    expect(await runNext(worker, signal)).toBe(true);
    expect(job().status).toBe("succeeded");
    const page = await t.loadWorkspace(projectId, signal);
    expect(page.preview).toMatchObject({kind: "formal", revision: 3, status: "verified"});
    expect(page.best).toBeNull();
    expect(posts).toEqual(["base", "rig", "walk", "idle"]);
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); h.close(); }
}, 30000);

it.runIf(process.env.VOXA_MOMENT_SCREENSHOTS && process.env.VOXA_WEB_SMOKE).each([false, true])(
  "marks a live non-score action, edits, compares playable builds and restores (touch %s)", async mobile => {
    const {h, runtime, initial, transport, queue} = await setup(false, false, undefined, true);
    const {projectId} = initial.build;
    const client = transport(owner);
    try {
      await openAccount(context(h), "tokens", 1000);
      const requests: string[] = [];
      const worker: Runtime = {...runtime, providers(work) {
        const {policy} = runtime.providers(work);
        return {policy, router: new CloudRouter([deployment(async (_, init) => {
          requests.push(String(init!.body));
          return stream("deepseek", queue.shift()!);
        })])};
      }};
      queue.splice(0, queue.length, {name: "edit_file", parentRevision: 1,
        path: "src/main.ts", find: 'lit ? "● ○ ○"', replace: 'lit ? "● ● ●"'}, play);
      await auditMoment(h, projectId, mobile, async (prompt, cmd) => {
        expect(cmd.change.moment.identity.buildId).toBe(initial.build.buildId);
        await runNext(worker, signal);
        expect(requests).toHaveLength(2);
        // The same job changes kind from author to build at handoff.
        const edits = h.db.sqlite.prepare("SELECT job_id FROM studio_jobs WHERE project_id=? AND command_id=?")
          .all(projectId, cmd.commandId);
        expect(edits).toHaveLength(1);
        const settlements = h.db.sqlite.prepare(`SELECT o.operation_id, o.actual, count(*) AS n
          FROM studio_operations o JOIN studio_ledger l ON l.operation_id=o.operation_id
          WHERE o.job_id=? AND l.kind='settle' GROUP BY o.operation_id`).all(edits[0]!.job_id!);
        expect(settlements).toHaveLength(requests.length);
        for (const entry of settlements) expect(entry).toMatchObject({actual: 57, n: 1});
        for (const body of requests) {
          const wire = JSON.parse(body);
          expect(wire.reasoning_effort).toBe("high");
          const [system, user] = wire.messages;
          expect([system.role, user.role]).toEqual(["system", "user"]);
          expect(system.content).not.toContain(prompt);
          expect(system.content).not.toContain('"declared":[');
          const input = JSON.parse(user.content);
          expect(input.context).toContain(prompt);
          expect(input.previewAction).toEqual(cmd.change.moment.observation);
          expect(input.baseProject.metricSlots).toEqual(["lit"]);
          expect(input.parentRevision).toBe(1);
          expect(body).not.toContain(cmd.change.moment.identity.mountId);
          expect(system.content).toContain("playDirection");
          expect(input.baseProject.alternativeToTry).toMatchObject({compare: "quick", metric: "lit",
            expected: true, observed: true, alternativeInputs: [{type: "tap", holdMs: 30}]});
          expect(input.baseProject.map.locations).toContainEqual(expect.objectContaining({path: "src/main.ts", name: "lit"}));
        }
        expect((await client.loadWorkspace(projectId, signal)).project.currentRevision).toBe(2);
        const legacy = await data(api(h, "/projects/" + projectId, undefined, owner,
          {headers: {accept: "application/vnd.voxa.studio.v2+json", "x-studio-rule-checks": "1"}}));
        expect(JSON.stringify(legacy.messages)).not.toContain('"observation"');
      }, async () => {
        await runNext(worker, signal);
        expect((await client.revision(projectId, 3, signal)).sourceManifestDigest).toBe(initial.build.sourceManifestDigest);
        expect(requests).toHaveLength(2);
      });
    } finally { h.close(); }
  }, 90000);
