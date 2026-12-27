import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { api, context, data, harness, owner, portal, queued, viewer } from "../../pressmake-cloud/test/studio/harness.js";
import { sha256Hex } from "@pressmake/protocol/node";
import { readJson, tenant } from "../../pressmake-cloud/src/studio/sources.js";
import { openAccount, sealCatalogSource } from "../../pressmake-cloud/src/studio/index.js";
import { ControlHttp } from "../src/control-http.js";
import { drain, runNext, type Runtime } from "../src/daemon.js";
import { CloudRouter, digest, outputWindows, type Checkpoint, type AuthorTool } from "../src/author/index.js";
import { compile } from "../src/build/isolated.js";
import { scaffoldOfficial, templateVersion } from "../src/catalog.js";
import { deployment, pin, play, signal, stream } from "./author/support.js";

afterEach(() => { vi.useRealTimers(); });

async function fixture(send: typeof fetch) {
  const h = await harness();
  h.clock.set(new Date());
  const token = "test-control-plane".repeat(2);
  const toolchain = "b".repeat(64);
  Object.assign(h.env, { STUDIO_RUNNER_TOKEN: token, STUDIO_POLICY_VERSION: "v1" });
  await openAccount(context(h), "tokens", 1000);
  const runtime: Runtime = {
    http: new ControlHttp(portal, token, (url, init) => h.fetch(String(url), init)),
    fastPreview: true, toolchain, checker: {id: "checker", toolchain}, version: "v1",
    providers({ source }) {
      const {engine, engineVersion, runtimeVersion, dependencyLock} = source;
      return {router: new CloudRouter([deployment(send)]), policy: {
        toolchainDigest: toolchain, permittedProviders: ["deepseek"], allowExternalAssets: false, media: {},
        text: {choice: pin, billingUnit: "tokens", budget: 1000},
        source: {maxBytes: 1e8, maxFiles: 4096, maxTextBytes: 512000, tuningFiles: ["src/config.json"],
          locks: [{engine, engineVersion, runtimeVersion, digest: dependencyLock, pinned: []}]},
      }};
    },
    build: (input, dir, stop) => compile(input, join(dir, "input/source"), join(dir, "out/artifact"), stop),
  };
  return {h, runtime};
}

it.each(["stall", "cancel"])("frees the single consumer after %s without replaying a submitted turn", async mode => {
  let sink!: ReadableStreamDefaultController<Uint8Array>;
  const send = vi.fn(async () => new Response(new ReadableStream({start(c) {sink = c;}})));
  const {h, runtime} = await fixture(send);
  const db = h.db.sqlite;
  const start = {kind: "blank", engine: "three-3d", commandId: "first", prompt: "Make a disc", constraints: [], modelChoice: pin};
  const a = await queued(h, start);
  const stop = new AbortController();
  const providers = runtime.providers;
  const calls = vi.spyOn(runtime.http, "call");
  const state = (id: string) => db.prepare("SELECT status,stage FROM studio_jobs WHERE job_id=?").get(id);
  vi.useFakeTimers({toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"]});
  const running = drain({...runtime, providers(work) {
    if (work.job.userId === viewer) stop.abort();
    return providers(work);
  }}, stop.signal);
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const b = await queued(h, {...start, commandId: "second"}, viewer);
    const first = outputWindows(pin.model, pin.effort).first;
    const before = calls.mock.calls.length;
    for (let ms = 15000; ms < first; ms += 15000) {
      sink.enqueue(Buffer.from(": ping\n\n"));
      h.clock.advanceSeconds(15);
      await vi.advanceTimersByTimeAsync(15000);
    }
    expect(calls.mock.calls.slice(before).filter(([op]) => op === "heartbeat")).toHaveLength(first / 15000 - 1);
    expect(state(b.jobId)?.status).toBe("queued");
    if (mode === "cancel") await data(api(h, "/jobs/" + a.jobId + "/cancel", {commandId: "stop"}));
    h.clock.advanceSeconds(15);
    await vi.advanceTimersByTimeAsync(15000);
    await running;
    expect(state(a.jobId)?.stage).toBe(mode === "stall" ? "pending_reconciliation" : "cancelled");
    expect(state(b.jobId)?.status).toBe("running");
    const op = db.prepare("SELECT operation_id,request_digest,status FROM studio_operations").get()!;
    expect(op.status).toBe("reconciling");
    const service = "test-accounting".repeat(3);
    Object.assign(h.env, {STUDIO_RECONCILE_TOKEN: service});
    const reply = {tool: {name: "request_decision", question: "Blue or green?"}, usage: 57};
    const receipt = {operationId: op.operation_id, requestDigest: op.request_digest, reply,
      outcome: {actual: 57, receiptDigest: digest(reply)}};
    for (let i = 0; i < 2; i++) await data(api(h, "/supervisor/reconcile", receipt, service));
    if (mode === "stall") await runNext(runtime, signal);
    expect(state(a.jobId)?.stage).toBe(mode === "stall" ? "waiting_decision" : "cancelled");
    expect(db.prepare("SELECT * FROM studio_ledger WHERE kind='settle'").all()).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    stop.abort();
    await running;
    h.close();
  }
});

it.each([
  ["gate-rush", "normal"], ["brasswind-skyport", "normal"], ["gate-rush", "missing"],
  ["gate-rush", "corrupt"], ["gate-rush", "bad-ack"], ["gate-rush", "reclaim"],
] as const)("uploads confirmed outputs once per lease for %s (%s)", async (templateId, fault) => {
  const commands: AuthorTool[] = [{name: "apply_tuning_patch", key: templateId === "gate-rush" ? "forwardSpeed" : "cruiseSpeed",
    value: templateId === "gate-rush" ? 270 : 18, path: "src/config.json", parentRevision: 1}, play];
  const {h, runtime} = await fixture(async () => stream("deepseek", commands.shift()!));
  const dir = await mkdtemp(join(tmpdir(), "studio-test-"));
  const template = {templateId, templateVersion: templateVersion(templateId)};
  try {
    await sealCatalogSource(context(h), template, {
      manifest: await scaffoldOfficial(templateId, dir), read: path => readFile(join(dir, path)),
    });
    const j = await queued(h, {kind: "template", ...template, commandId: "open", prompt: "", constraints: []});
    await runNext(runtime, signal);
    await data(api(h, "/projects/" + j.projectId + "/commands", {commandId: "follow", baseRevision: 1,
      change: {kind: "prompt", prompt: "Speed up", modelChoice: pin}}));
    const builds: string[] = [];
    const puts: string[][] = [[], [], []];
    const compileProject = runtime.build;
    const call = runtime.http.call.bind(runtime.http);
    const http = vi.spyOn(runtime.http, "call");
    http.mockImplementation(async (action, input, s) => {
      const body = input as {digest: string; reuse?: string[]};
      if (fault === "reclaim" && builds.length === 2 && action === "build") {
        // Crash after the formal compile but before the corresponding seal.
        throw Error("SIMULATED_DISCONNECT");
      }
      if (action === "put" && builds.length) {
        puts[builds.length - 1]!.push(body.digest);
        if (fault === "bad-ack") return "wrong";
      }
      if (action === "build" && body.reuse) {
        expect(new Set(body.reuse)).toEqual(new Set(puts[0]));
        const path = "tenant/" + owner + "/cas/" + body.reuse[0];
        if (fault === "missing") await h.bucket.delete(path);
        if (fault === "corrupt") await h.bucket.put(path, "damaged");
      }
      return call(action, input, s);
    });
    const runner: Runtime = {...runtime, async build(...args) {
      const bundle = await compileProject(...args);
      builds.push(bundle.play.artifactDigest);
      return bundle;
    }};
    const run = runNext(runner, signal);
    if (fault === "reclaim") {
      await expect(run).rejects.toThrow("SIMULATED_DISCONNECT");
      h.clock.advanceSeconds(61);
      await runNext(runner, signal);
      expect(builds).toHaveLength(3);
      expect(puts[2]).toEqual(puts[0]);
      expect(puts[2]!.length).toBeGreaterThan(0);
      return;
    }
    if (fault === "bad-ack" || fault === "corrupt") {
      await expect(run).rejects.toThrow(fault === "bad-ack" ? "INVALID_OUTPUT" : "INVALID_SOURCE");
      expect(h.db.sqlite.prepare("SELECT * FROM studio_builds WHERE revision=2 AND kind='formal'").all()).toHaveLength(0);
      return;
    }
    await run;
    expect(builds).toEqual([expect.any(String), builds[0]]);
    expect(puts[0]!.length).toBeGreaterThan(0);
    expect(puts[1]).toEqual(fault === "missing" ? [puts[0]![0]] : []);
    const seals = h.db.sqlite.prepare("SELECT kind,build_id FROM studio_builds WHERE revision=2 ORDER BY rowid").all();
    expect(seals.map(b => b.kind)).toEqual(["preview", "formal"]);
    expect(seals[0]!.build_id).not.toBe(seals[1]!.build_id);
  } finally {
    h.close();
    await rm(dir, {recursive: true, force: true});
  }
});

it("closes a mismatched deployment checkpoint without replaying the settled operation or retaining the writer", async () => {
  const send = vi.fn(async () => stream("deepseek", {name: "request_decision", question: "Blue?"}));
  const {h, runtime} = await fixture(send);
  try {
    const a = await queued(h, {kind: "blank", engine: "three-3d", commandId: "first",
      prompt: "Make a garden", constraints: [], modelChoice: pin});
    await runNext(runtime, signal);
    await data(api(h, "/jobs/" + a.jobId + "/answer", {commandId: "answer", answer: "Yes"}));
    const prior = runtime.providers;
    const changed: Runtime = {...runtime, providers(work) {
      const {policy, router} = prior(work);
      return {router, policy: {...policy, text: {...policy.text, budget: 999}}};
    }};
    await expect(runNext(changed, signal)).rejects.toThrow("OPERATION_CONFLICT");
    const db = h.db.sqlite;
    expect(db.prepare("SELECT writer_job_id FROM studio_projects WHERE project_id=?").get(a.projectId)?.writer_job_id).toBeNull();
    expect(db.prepare("SELECT stage FROM studio_jobs WHERE job_id=?").get(a.jobId)?.stage).toBe("failed");
    expect(db.prepare("SELECT payload_json FROM studio_events WHERE job_id=? ORDER BY seq DESC").get(a.jobId)?.payload_json)
      .toContain("OPERATION_CONFLICT");
    expect(db.prepare("SELECT actual FROM studio_operations").all()).toEqual([{actual: 57}]);
    expect(await runNext(runtime, signal)).toBe(false);
    expect(send).toHaveBeenCalledOnce();
  } finally { h.close(); }
});

it.each(["phaser-2d", "three-3d"] as const)("authors a minimal %s root in one batch without creating design metadata", async engine => {
  const code = "export function createGame() { return { wind: 0 }; }";
  const calls = [
    { name: "write_file", path: "design-constraints.json", parentRevision: 1,
      content: JSON.stringify({ coreLoop: "Tilt to steer the wind and bend the grass" }) },
    { name: "write_file", path: "src/main.ts", parentRevision: 1, content: code },
    { name: "request_decision", payload: JSON.stringify({ question: "Keep the sky dark?" }) },
  ];
  const tool_calls = calls.map(({ name, ...args }, index) => ({ index, function: { name, arguments: JSON.stringify(args) } }));
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response([
    { choices: [{ delta: { tool_calls }, finish_reason: "tool_calls" }] }, { choices: [], usage: { total_tokens: 50 } },
  ].map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("")));
  const {h, runtime} = await fixture(send);
  try {
    const job = await queued(h, {kind: "blank", engine, commandId: "wind", prompt: "Play with wind", constraints: [], modelChoice: pin});
    const providers = runtime.providers;
    await runNext({...runtime, providers(work) {
      expect(work.source.files.map(f => f.path)).toEqual(["dependencies.lock", "src/main.ts"]);
      return providers(work);
    }}, signal);
    expect(send).toHaveBeenCalledOnce();
    const request = JSON.parse(String(send.mock.calls[0]![1]!.body));
    expect(request.messages[0].content).toContain("Work directly in source");
    expect(request.messages[0].content).not.toMatch(/playDirection|keyFrame|gameplayRule|design-constraints|Inspect index.html/);
    const row = h.db.sqlite.prepare("SELECT stage,checkpoint_digest FROM studio_jobs WHERE job_id=?").get(job.jobId)!;
    expect(row.stage).toBe("waiting_decision");
    const ctx = context(h);
    const hash = String(row.checkpoint_digest);
    const checkpoint = await readJson(ctx, tenant(ctx) + "/cas/" + hash, hash) as Checkpoint;
    expect(checkpoint.history[0]!.result).toMatchObject({ applied: false });
    expect(checkpoint.manifest.files.map(f => f.path)).toEqual(["dependencies.lock", "src/main.ts"]);
    const entry = checkpoint.manifest.files.find(f => f.path === "src/main.ts")!;
    expect(entry.digest).toBe(sha256Hex(code));
  } finally { h.close(); }
});
