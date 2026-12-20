import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { checkPolicies, type ProbeEvidence } from "@pressmake/playtest/voxa-play";
import { PlayFeedPageSchema } from "@pressmake/cloud-contract";
import {
  createCloudStudioTransport,
  buildComparisonSideFromBuild,
  evaluatePairedComparison,
} from "../../../packages/studio-ui/src/runtime/index.js";
import { api, context, data, harness, owner, portal, viewer } from "../../pressmake-cloud/test/studio/harness.js";
import { openAccount, sealCatalogSource } from "../../pressmake-cloud/src/studio/index.js";
import { verifyReceipt } from "../../pressmake-cloud/src/studio/receipts.js";
import { compile } from "../src/build/isolated.js";
import { ControlHttp } from "../src/control-http.js";
import { runNext, type Runtime } from "../src/daemon.js";
import { scaffoldOfficial } from "../src/catalog.js";
import { CloudRouter, digest, type AuthorTool } from "../src/author/index.js";
import { attestationBytes, runCheck, type AttestedOutput } from "../src/check/index.js";
import { deployment, pin, play, stream } from "./author/support.js";

const keys = generateKeyPairSync("ed25519");
const signer = generateKeyPairSync("ed25519");
const toolchain = "b".repeat(64);
const token = "local-test-credential".repeat(2);
const signal = new AbortController().signal;

// Deterministic isolated process double. The real verifier binds every claim,
// validates evidence and signs it. The Worker verifies with a public key only.
async function check(
  { build, play: manifest, jobId, purpose, challenge }: Parameters<NonNullable<Runtime["check"]>>[0],
  observed?: ProbeEvidence,
) {
  const policy = purpose === "boot" ? "publish_boot" : "feed_portrait";
  const { width, height } = checkPolicies[policy];
  const step = {
    hitTarget: true,
    inputObserved: true,
    before: digest(0),
    controlBefore: digest(0),
    after: digest(1),
    controlAfter: digest(2),
    changedPixels: 100,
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
        action: { x: 0.4, y: 0.55, dragTo: { x: 0.7, y: 0.55 } },
      },
      trust: {
        toolchainDigest: toolchain,
        checkerIdentity: "checker",
        supervisorPublicKey: signer.publicKey,
        receiptPrivateKey: keys.privateKey,
        validityMs: 3600000,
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

async function setup(live = false) {
  const h = await harness();
  h.clock.set(new Date());
  Object.assign(h.env, {
    PLAY_FEED_ENABLED: "1",
    STUDIO_RUNNER_TOKEN: token,
    STUDIO_CHECKER_ID: "checker",
    STUDIO_POLICY_VERSION: "v1",
    STUDIO_CHECK_TOOLCHAIN: toolchain,
    STUDIO_CHECK_PUBLIC_KEY: keys.publicKey.export({ format: "jwk" }).x,
  });
  const dir = await mkdtemp(join(tmpdir(), "official-"));
  const template = { templateId: "gate-rush", templateVersion: "7a2fc94a" };
  try {
    const manifest = await scaffoldOfficial(template.templateId as "gate-rush", dir);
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
  const runtime: Runtime = {
    http: new ControlHttp(portal, token, send),
    toolchain,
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
      let evidence: ProbeEvidence | undefined;
      if (live) {
        const { chromium } = await import("playwright-core");
        const { collectVoxaPlayEvidence } = await import("@pressmake/playtest/voxa-play");
        const { sealedArtifact, probeInput } = await import("../src/check/contract.js");
        const browser = await chromium.launch({
          headless: true,
          chromiumSandbox: true,
          executablePath: process.env.VOXA_WEB_SMOKE,
        });
        try {
          const probe = probeInput({
            jobId: input.jobId,
            build: input.build,
            manifest: input.play,
            policy: input.purpose === "boot" ? "publish_boot" : "feed_portrait",
            policyVersion: "v1",
            checkerIdentity: "checker",
            challenge: input.challenge,
            toolchainDigest: toolchain,
            action: { x: 0.4, y: 0.55, dragTo: { x: 0.7, y: 0.55 } },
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
  const { releaseId } = await data(api(h, "/publish", input));
  expect(await data(api(h, "/publish", input))).toEqual({ releaseId });
  return { h, runtime, releaseId, transport };
}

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
    const mount = await h.fetch(portal + "/play/mount/" + releaseId);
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
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      page.on("pageerror", (err) => console.error(err.message));
      page.on("console", (message) => {
        if (message.type() === "error") console.error(message.text().slice(0, 250));
      });
      await page.route("**/*", async (route) => {
        const req = route.request();
        const response = await h.fetch(req.url(), {
          method: req.method(),
          headers: req.headers(),
          body: req.postData(),
        });
        const headers = Object.fromEntries(response.headers);
        await route.fulfill({ status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) });
      });
      await page.goto(portal + "/play");
      await page
        .locator('iframe[data-release-id="' + releaseId + '"][data-revealed="true"]')
        .waitFor({ timeout: 12000 });
      await page.locator('[data-action="play"]').click({ timeout: 3000 });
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
