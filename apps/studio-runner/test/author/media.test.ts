import { expect, it, vi } from "vitest";
import { generateProceduralGlbBuffer } from "@pressmake/core";
import type { ModelRouteRequest } from "@pressmake/cloud-contract";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  CloudRouter, digest, mediaAdapter, performMedia, runAuthorLease, type MediaDeployment, type MediaInput,
} from "../../src/author/index.js";
import { harness, play, secret, signal, write } from "./support.js";

const deployment: MediaDeployment = { provider: "voxa3d", model: "textured", kinds: ["model3d", "rig", "animation"],
  billingUnit: "models", contextTokens: 8192, estimate: () => 1 };
const payload: MediaInput = { tool: { name: "request_media", path: "assets/hero.glb", parentRevision: 1,
  media: { kind: "model3d", prompt: "A fox courier.", humanoid: true, triangles: 5000 } } };
const request: ModelRouteRequest = { jobId: "job1", projectId: "draft1", requestDigest: digest(payload),
  operationId: "logical_1", required: ["metering", "model3d"], billingUnit: "models", budget: 1, contextTokens: 80,
  permittedProviders: ["voxa3d"], allowExternalAssets: true,
  choice: { provider: "voxa3d", model: "textured", effort: "default", mode: "explicit" } };

it("submits the requested Voxa3D mode once and resumes polling by handle without another charge", async () => {
  const router = new CloudRouter([mediaAdapter(deployment, { enqueue: vi.fn() })]);
  const op = { request, route: await router.resolve(request, signal) };
  const id = "TI2cbb508474e91fb0bdbc55abdeae9733";
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const fetchImpl: typeof fetch = async (_, init) => {
    const rpc = JSON.parse(String(init?.body));
    calls.push(rpc.params);
    const result = rpc.params.name === "get_task" ?
      { id, mode: "textured", status: "SUCCEEDED", model_urls: { glb: "https://cdn.voxa3d.ai/fixture.glb" } } :
      { id, status: "PENDING" };
    return Response.json({ id: rpc.id, jsonrpc: "2.0", result: { structuredContent: result } });
  };
  const worker = { deployment, credential: async () => secret, fetchImpl };
  const glb = generateProceduralGlbBuffer({ preset: "crate" });
  const scope = { claimEffect: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
    checkpoint: vi.fn(), download: vi.fn(async () => glb.glbBuffer) };
  expect(await performMedia(op, payload, scope, worker, signal)).toEqual({ status: "pending", taskId: id });
  expect(calls[0]!.arguments).toMatchObject({ mode: "textured", idempotency_key: request.operationId });
  expect(calls[0]!.arguments.prompt).toMatch(/T-pose/i);
  await expect(performMedia(op, payload, scope, worker, signal)).rejects.toThrow("RECONCILIATION_REQUIRED");
  const completed = await performMedia(op, payload, { ...scope, taskId: id }, worker, signal);
  expect(calls.map(c => c.name)).toEqual(["text_to_3d", "get_task"]);
  expect(completed).toEqual({ status: "completed", bytes: glb.glbBuffer, mediaType: "model/gltf-binary" });
  expect(JSON.stringify([calls, completed])).not.toContain(secret);
  expect(scope.download).toHaveBeenCalledOnce();
});

async function waiting() {
  const h = harness();
  const enqueue = vi.fn(async () => ({ externalJobId: "remote1" }));
  h.adapters.push(mediaAdapter(deployment, { enqueue }));
  h.lease.policy.source.maxBytes = 500_000;
  h.lease.policy.permittedProviders.push("voxa3d");
  h.lease.policy.media.model3d = { choice: request.choice, budget: 1, billingUnit: "models" };
  h.commands.push(payload.tool, write, play);
  const phase = await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  if (phase.stage !== "waiting_media") throw Error();
  return { h, phase, enqueue };
}

it("does not re-enqueue an unknown media outcome", async () => {
  const { h, phase, enqueue } = await waiting();
  const operationId = phase.operation.route.operationId;
  expect((await runAuthorLease(h.launcher, h.runtime(), h.reclaim({ kind: "unknown", operationId,
    externalJobId: "remote1" }))).stage).toBe("pending_reconciliation");
  expect((await runAuthorLease(h.launcher, h.runtime(), h.reclaim())).stage).toBe("pending_reconciliation");
  expect(enqueue).toHaveBeenCalledOnce();
});

it("checks the actual GLB geometry before attaching a claimed model to a revision", async () => {
  const { h, phase } = await waiting();
  const { glbBuffer, report } = generateProceduralGlbBuffer({ preset: "crate" });
  const asset = { kind: "media" as const, externalJobId: "remote1", operationId: phase.operation.route.operationId,
    bytes: glbBuffer.length, digest: sha256Hex(glbBuffer), triangles: report.triangleCount, usage: 1 };
  h.blobs.set(asset.digest, glbBuffer);
  await expect(runAuthorLease(h.launcher, h.runtime(), h.reclaim({ ...asset, triangles: asset.triangles + 1 })))
    .rejects.toThrow();
  expect(h.commits.some(c => c.seal)).toBe(false);
  expect((await runAuthorLease(h.launcher, h.runtime(), h.reclaim(asset))).stage).toBe("waiting_playtest");
  expect(h.lease.checkpoint!.manifest.files.find(f => f.usage === "model")?.digest).toBe(asset.digest);
});
