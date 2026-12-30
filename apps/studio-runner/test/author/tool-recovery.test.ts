import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { studioStarts } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { encodePngRgba } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { AuthorVfs, digest, mediaAdapter, runAuthorLease, type AuthorTool } from "../../src/author/index.js";
import { harness, patch, pin, play, scaffold, signal, stream, write } from "./support.js";

const missing = { path: "src/missing.ts", parentRevision: 1 };
const edit = { name: "edit_file", ...missing, find: "jump", replace: "leap" } as const;
const missingAnchor = { ...edit, path: write.path, find: "absentAnchor" };
const invalidConfig = { ...write, path: patch.path, content: "{}" };
const remove = { name: "delete_file", ...missing } as const;
const read = { name: "read_file", path: write.path } as const;
const pastEnd = { ...read, offset: 50_000 };
const tune = { ...patch, path: write.path };
const image = { name: "request_media", path: "assets/hero.png", parentRevision: 1,
  media: { kind: "image", prompt: "A fox" } } as const;
const reference = { ...image, media: { ...image.media, reference: "assets/missing.png" } };

function batch(...tools: AuthorTool[]) {
  const tool_calls = tools.map(({ name, ...fields }, index) => ({ index, function: {
    name, arguments: JSON.stringify({ payload: JSON.stringify(fields) }),
  } }));
  const frame = { choices: [{ delta: { tool_calls }, finish_reason: "tool_calls" }], usage: { total_tokens: 83 } };
  return new Response("data: " + JSON.stringify(frame) + "\n\n");
}

function blank(engine: "phaser-2d" | "three-3d") {
  const h = harness({ kind: "blank", commandId: "new", engine,
    prompt: "Create a game about a fox jumping over a fence.", constraints: [] });
  const { project, policy, source } = h.lease;
  project.engine = source.engine = policy.source.locks[0]!.engine = engine;
  policy.source.maxBytes = 5_000_000;
  policy.source.maxTextBytes = 512_000;
  const root = fileURLToPath(new URL("../../../../packages/engines/" + engine + "/templates/blank/", import.meta.url));
  source.files = source.files.filter(f => f.usage === "lock");
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = relative(root, file).replaceAll("\\", "/");
    const bytes = readFileSync(file);
    const hash = sha256Hex(bytes);
    source.files.push({ path, digest: hash, bytes: bytes.length, usage: path.endsWith(".json") ? "config" : "code" });
    h.blobs.set(hash, bytes);
  }
  source.files.sort((a, b) => a.path < b.path ? -1 : 1);
  h.lease.sourceManifestDigest = digest(source);
  const content = readFileSync(join(root, write.path), "utf8") + "\ndocument.title = 'Fox Fence';\n";
  return { h, content };
}

function imageRoute(h: ReturnType<typeof harness>) {
  const estimate = vi.fn(() => 1);
  const enqueue = vi.fn(async () => ({ externalJobId: "media1" }));
  h.adapters.push(mediaAdapter({ provider: "gemini", model: "image-1", kinds: ["image"],
    contextTokens: 8192, estimate, billingUnit: "images" }, { enqueue }));
  return { estimate, enqueue };
}

for (const mode of ["create", "edit"]) {
  it.each([
    [play, "Customize gameplay or tuning before requesting a playtest."],
    [{ ...write, content: "export const jump = 1;" }, { error: "EDIT_CONFLICT", hint: expect.any(String) }],
    [missingAnchor, { error: "EDIT_CONFLICT", hint: expect.any(String) }],
    [{ ...patch, value: 270 }, { error: "INVALID_TUNING", hint: expect.any(String) }],
    [invalidConfig, { error: "SCHEMA_INVALID", path: patch.path, hint: expect.stringContaining("read_file"), issues: [
      { path: "schemaVersion", code: "invalid_literal", message: "Expected 1" },
      { path: "specs", code: "invalid_type", message: "Required array" },
      { path: "values", code: "invalid_type", message: "Required object" },
    ] }],
  ] satisfies [AuthorTool, unknown][])("caps paid " + mode + " turns after three rejections of %j", async (tool, result) => {
    const h = harness();
    if (mode === "edit") h.lease.edit = { commandId: h.lease.job.commandId, prompt: "Make the fox jump higher." };
    h.commands.push(tool, tool, tool, write, play);
    await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("MODEL_NO_PROGRESS");
    const ids = h.commits.flatMap(c => c.reserve ? [c.reserve.route.operationId] : []);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(h.commits.flatMap(c => c.settle ? [c.settle.usage] : [])).toEqual([57, 57, 57]);
    expect(h.commits.filter(c => c.checkpoint.phase.stage === "editing").map(c => c.checkpoint.toolErrors))
      .toEqual([1, 2, 3]);
    expect(h.lease.checkpoint).toMatchObject({ manifest: h.lease.source, history: Array(3).fill({ tool: tool.name, result }) });
    expect(h.commands).toEqual([write, play]);
    expect(h.commits.some(c => c.change || c.seal)).toBe(false);
    expect(h.state.launches).toBe(0);
  });
}

for (const engine of ["phaser-2d", "three-3d"] as const) {
  it("counts mixed rejections once per batch across reclaims on " + engine, async () => {
    const { h } = blank(engine);
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(batch(play, write))
      .mockResolvedValueOnce(batch(missingAnchor, write)).mockResolvedValueOnce(batch(invalidConfig, write, play));
    const runtime = h.runtime(send);
    for (const count of [1, 2, 3]) {
      h.state.crashAfter = "editing";
      await expect(runAuthorLease(h.launcher, runtime, count === 1 ? h.snapshot() : h.reclaim()))
        .rejects.toThrow("SIMULATED_CRASH");
      expect(h.lease.checkpoint?.toolErrors).toBe(count);
    }
    await expect(runAuthorLease(h.launcher, runtime, h.reclaim())).rejects.toThrow("MODEL_NO_PROGRESS");
    expect(send).toHaveBeenCalledTimes(3);
    expect(h.commits.filter(c => c.reserve)).toHaveLength(3);
    expect(h.commits.flatMap(c => c.settle ? [c.settle.usage] : [])).toEqual([83, 83, 83]);
    expect(h.commits.some(c => c.change || c.seal)).toBe(false);
    expect(h.lease.checkpoint?.history).toMatchObject([
      { tool: play.name, result: expect.stringContaining("Customize gameplay") },
      { tool: write.name, result: { skipped: true, after: play.name } },
      { tool: missingAnchor.name, result: { error: "EDIT_CONFLICT" } },
      { tool: write.name, result: { skipped: true, after: missingAnchor.name } },
      { tool: invalidConfig.name, result: { error: "SCHEMA_INVALID" } },
      { tool: write.name, result: { skipped: true, after: invalidConfig.name } },
      { tool: play.name, result: { skipped: true, after: invalidConfig.name } },
    ]);
  });

  it.each([1, 2])("resets the counter on a corrective " + engine + " write after %i rejections", async count => {
    const { h, content } = blank(engine);
    h.commands.push(...[play, missingAnchor].slice(0, count), { ...write, content }, play);
    expect((await runAuthorLease(h.launcher, h.runtime(), h.snapshot())).stage).toBe("waiting_playtest");
    expect(h.commits.filter(c => c.settle)[count]!.checkpoint.toolErrors).toBe(count);
    const changes = h.commits.filter(c => c.change);
    expect(changes).toMatchObject([{ change: { path: write.path, file: { digest: sha256Hex(content) } } }]);
    expect(changes[0]!.checkpoint.toolErrors).toBeUndefined();
    expect(h.requests).toHaveLength(count + 2);
    expect(h.state.launches).toBe(1);
  });

  it.each([
    [edit, "FILE_NOT_FOUND"], [remove, "FILE_NOT_FOUND"], [pastEnd, "OFFSET_OUT_OF_RANGE"],
    [tune, "INVALID_TUNING_TARGET"], [reference, "REFERENCE_NOT_FOUND"],
  ] satisfies [AuthorTool, string][])("recovers on " + engine + " after %j", async (tool, error) => {
    const { h, content } = blank(engine);
    const { estimate, enqueue } = imageRoute(h);
    h.commands.push({ ...write, content }, tool, play);
    const stagePreview = vi.fn(async () => {
      expect(h.requests).toHaveLength(3);
      return 2;
    });
    const result = await runAuthorLease(h.launcher, { ...h.runtime(), stagePreview }, h.snapshot());
    expect(result.stage).toBe("waiting_playtest");
    const prompt = JSON.parse(JSON.parse(h.requests[2]!.body).messages[1].content);
    expect(prompt.recent).toMatchObject([
      { tool: "write_file" }, { tool: tool.name, result: { error, hint: expect.any(String) } },
    ]);
    if (tool.name === "apply_tuning_patch") expect(prompt.recent[1].result.hint).toContain(patch.path);
    if (tool.name === "read_file") expect(prompt.recent[1].result).toMatchObject({ length: content.length, safeOffset: 0 });
    expect(h.commits.filter(c => c.change)).toMatchObject([{ change: { path: write.path, file: { digest: sha256Hex(content) } } }]);
    const reservations = h.commits.flatMap(c => c.reserve ? [c.reserve] : []);
    expect(reservations.map(op => [op.request.billingUnit, op.route.provider])).toEqual(Array(3).fill(["tokens", pin.provider]));
    expect(h.commits.flatMap(c => c.settle ? [c.settle.operation] : [])).toEqual(reservations);
    expect(estimate).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(h.previews).toEqual([]);
    expect(stagePreview).toHaveBeenCalledExactlyOnceWith(digest(h.lease.checkpoint!.manifest));
    expect(h.state.launches).toBe(1);
  });
}

it("preserves both sides of a bad read, including the exact EOF boundary", async () => {
  const h = harness();
  const content = "export const token = '\u{1f98a}';";
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(batch({ ...write, content }, read, pastEnd, { ...read, offset: content.length }))
    .mockResolvedValueOnce(stream("deepseek", play));
  expect((await runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).stage).toBe("waiting_playtest");
  const prompt = JSON.parse(JSON.parse(String(send.mock.calls[1]![1]!.body)).messages[1].content);
  expect(prompt.recent.slice(1)).toMatchObject([
    { range: { offset: 0, length: content.length }, result: { content } },
    { offset: pastEnd.offset, result: { error: "OFFSET_OUT_OF_RANGE", length: content.length, safeOffset: 0 } },
    { range: { offset: content.length }, result: { content: "", next: null } },
  ]);
});

it.each([{ ...edit, name: "patch_file" as const }, remove, tune, reference, missingAnchor, invalidConfig])(
  "reclaims the settled reply, committed prefix and rejected %j without replay", async tool => {
    const h = harness();
    const { enqueue } = imageRoute(h);
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(batch(write, tool, image, play))
      .mockResolvedValueOnce(stream("deepseek", play));
    const runtime = h.runtime(send);
    h.state.crashAfter = "reply";
    await expect(runAuthorLease(h.launcher, runtime, h.snapshot())).rejects.toThrow("SIMULATED_CRASH");
    expect(h.commits.at(-1)?.settle?.usage).toBe(83);
    h.state.crashAfter = "reply";
    await expect(runAuthorLease(h.launcher, runtime, h.reclaim())).rejects.toThrow("SIMULATED_CRASH");
    expect(h.lease.checkpoint!.phase).toMatchObject({ stage: "reply", reply: { tools: [tool, image, play] } });
    h.state.crashAfter = "editing";
    await expect(runAuthorLease(h.launcher, runtime, h.reclaim())).rejects.toThrow("SIMULATED_CRASH");
    expect(h.lease.checkpoint).toMatchObject({ toolErrors: 1, history: [
      { tool: write.name }, { tool: tool.name, result: { error: expect.any(String) } },
      { tool: image.name, result: { skipped: true, after: tool.name } },
      { tool: play.name, result: { skipped: true, after: tool.name } },
    ] });
    expect(send).toHaveBeenCalledOnce();
    expect((await runAuthorLease(h.launcher, runtime, h.reclaim())).stage).toBe("waiting_playtest");
    expect(send).toHaveBeenCalledTimes(2);
    expect(h.commits.filter(c => c.change)).toHaveLength(1);
    expect(h.commits.flatMap(c => c.settle ? [c.settle.usage] : [])).toEqual([83, 57]);
    const ids = h.commits.flatMap(c => c.reserve ? [c.reserve.route.operationId] : []);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(enqueue).not.toHaveBeenCalled();
    expect(h.state.launches).toBe(1);
  });

it("persists the third error on an unchanged manifest before stopping, even across reclaims", async () => {
  const h = harness();
  h.commands.push(edit, pastEnd, reference, write);
  for (const count of [1, 2, 3]) {
    h.state.crashAfter = "editing";
    await expect(runAuthorLease(h.launcher, h.runtime(), count === 1 ? h.snapshot() : h.reclaim()))
      .rejects.toThrow("SIMULATED_CRASH");
    expect(h.lease.checkpoint?.toolErrors).toBe(count);
  }
  await expect(runAuthorLease(h.launcher, h.runtime(), h.reclaim())).rejects.toThrow("MODEL_NO_PROGRESS");
  expect(h.requests).toHaveLength(3);
  expect(h.commits.filter(c => c.settle)).toHaveLength(3);
  expect(h.commits.some(c => c.change)).toBe(false);
  expect(h.commands).toEqual([write]);
});

it("bounds bad offsets within a single paid batch before any later mutation", async () => {
  const h = harness();
  const send = vi.fn(async () => batch(read, pastEnd, pastEnd, pastEnd, write));
  await expect(runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).rejects.toThrow("MODEL_NO_PROGRESS");
  expect(h.lease.checkpoint?.toolErrors).toBe(3);
  expect(h.lease.checkpoint?.history.at(-1)?.result).toEqual({ skipped: true, after: read.name });
  expect(h.commits.some(c => c.change)).toBe(false);
  expect(send).toHaveBeenCalledOnce();
});

it("rejects an invalid persisted error count before requesting another turn", async () => {
  const h = harness();
  h.commands.push(edit);
  h.state.crashAfter = "editing";
  await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("SIMULATED_CRASH");
  h.lease.checkpoint!.toolErrors = -1;
  h.lease.job.checkpointDigest = digest(h.lease.checkpoint);
  await expect(runAuthorLease(h.launcher, h.runtime(), h.reclaim())).rejects.toThrow("OPERATION_CONFLICT");
  expect(h.requests).toHaveLength(1);
});

it("resets the bound on a committed file or asset, including within the same paid batch", async () => {
  const h = harness();
  imageRoute(h);
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(batch(edit)).mockResolvedValueOnce(batch(remove))
    .mockResolvedValueOnce(batch(write, tune)).mockResolvedValueOnce(batch(pastEnd)).mockResolvedValueOnce(batch(image));
  const waiting = await runAuthorLease(h.launcher, h.runtime(send), h.snapshot());
  if (waiting.stage !== "waiting_media") throw Error("Missing media submission");
  expect(h.lease.checkpoint?.toolErrors).toBe(2);
  const bytes = encodePngRgba({ width: 8, height: 8, rgba: new Uint8Array(256).fill(175) });
  h.blobs.set(sha256Hex(bytes), bytes);
  h.commands.push({ ...reference, path: "assets/other.png" }, remove, play);
  const result = await runAuthorLease(h.launcher, h.runtime(), h.reclaim({ kind: "media",
    operationId: waiting.operation.route.operationId, externalJobId: waiting.externalJobId,
    digest: sha256Hex(bytes), bytes: bytes.length, usage: 1 }));
  expect(result.stage).toBe("waiting_playtest");
  expect(h.commits.filter(c => c.change).map(c => c.checkpoint.toolErrors)).toEqual([undefined, undefined]);
  expect(h.lease.checkpoint?.toolErrors).toBe(2);
});

it.each(["missing", "digest mismatch", "unauthorized"])("fails closed on a listed blob that is %s", async fault => {
  for (const tool of [pastEnd, { ...edit, path: write.path }, tune]) {
    const h = harness();
    const file = h.lease.source.files.find(f => f.path === write.path)!;
    if (fault === "missing") h.blobs.delete(file.digest);
    if (fault === "digest mismatch") h.blobs.set(file.digest, Buffer.alloc(file.bytes, 120));
    if (fault === "unauthorized") h.control.access = () => ({ read: async () => { throw Error("PROJECT_FORBIDDEN"); } });
    h.commands.push(tool, write);
    await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot()))
      .rejects.toThrow(fault === "unauthorized" ? "PROJECT_FORBIDDEN" : "INVALID_SOURCE");
    expect(h.requests).toHaveLength(1);
    expect(h.lease.checkpoint?.history).toEqual([]);
    expect(h.commits.some(c => c.change)).toBe(false);
  }
});

it.each([
  [{ ...write, path: "package.json", content: "{}" }, "LOCK_MISMATCH"],
  [{ ...edit, path: "src/package.json" }, "LOCK_MISMATCH"],
  [{ ...remove, path: "studio.lock" }, "LOCK_MISMATCH"],
  [{ ...reference, path: "vite.config.png" }, "LOCK_MISMATCH"],
  ...[edit, remove, tune, reference].map(tool =>
    [{ ...tool, parentRevision: 2 }, "REVISION_CONFLICT"] as [AuthorTool, string]),
  [{ ...reference, media: { ...reference.media, reference: write.path } }, "INVALID_SOURCE"],
  [{ ...reference, path: "assets/hero.ts" }, "INVALID_SOURCE"],
  [{ ...tune, path: missing.path }, "INVALID_SOURCE"],
] satisfies [AuthorTool, string][])("keeps the original hard failure for %j", async (tool, error) => {
  const h = harness();
  h.commands.push(write, tool, play);
  const stagePreview = vi.fn(async () => 2);
  await expect(runAuthorLease(h.launcher, { ...h.runtime(), stagePreview }, h.snapshot())).rejects.toThrow(error);
  expect(h.requests).toHaveLength(2);
  expect(h.commits.filter(c => c.change)).toHaveLength(1);
  expect(h.lease.checkpoint?.toolErrors).toBeUndefined();
  expect(stagePreview).not.toHaveBeenCalled();
});

it("checks traversal, split surrogate offsets and catalog locks before offering any correction", async () => {
  const { manifest, policy, read: load } = scaffold();
  const vfs = new AuthorVfs(manifest, 1, policy, { read: load });
  for (const tool of [edit, remove, tune, pastEnd]) {
    await expect(vfs.execute({ ...tool, path: "../missing.ts" }, null, signal)).rejects.toThrow("INVALID_TOOL");
  }
  expect(() => new AuthorVfs({ ...manifest, dependencyLock: digest("other") }, 1, policy, { read: load }))
    .toThrow("LOCK_MISMATCH");
  const h = harness();
  h.commands.push({ ...write, content: "//\u{1f98a}" }, { ...read, offset: 3 });
  await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("INVALID_SOURCE");
});

it("never discloses a reference miss on a revoked fork or a disabled media route", async () => {
  const h = harness(studioStarts[2]);
  if (h.lease.origin.kind !== "remix") throw Error("Expected remix");
  h.lease.origin.authorized = false;
  h.commands.push(reference);
  await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("REMIX_REVOKED");
  expect(h.requests).toEqual([]);
  h.lease.origin.authorized = true;
  h.lease.policy.allowExternalAssets = false;
  await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("ROUTE_UNAVAILABLE");
  expect(h.lease.checkpoint?.history).toEqual([]);
});

it("rejects an occupied output path even when the reference is absent", async () => {
  const h = harness();
  const bytes = encodePngRgba({ width: 8, height: 8, rgba: new Uint8Array(256).fill(175) });
  h.blobs.set(sha256Hex(bytes), bytes);
  h.lease.source.files.push({ path: image.path, digest: sha256Hex(bytes), bytes: bytes.length, usage: "image" });
  h.lease.sourceManifestDigest = digest(h.lease.source);
  h.commands.push(reference);
  await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("INVALID_SOURCE");
  expect(h.lease.checkpoint?.history).toEqual([]);
});

it("recovers a missing model reference image but fails on a missing rig source", async () => {
  const h = harness();
  const { policy } = h.lease;
  policy.permittedProviders.push("voxa3d");
  policy.media.model3d = policy.media.rig = { budget: 1, billingUnit: "models",
    choice: { mode: "explicit", provider: "voxa3d", model: "textured", effort: "default" } };
  const target = { ...image, path: "assets/fox.glb" };
  h.commands.push(
    { ...target, media: { ...reference.media, kind: "model3d", humanoid: false, triangles: 5000 } },
    { ...target, media: { kind: "rig", source: "assets/missing.glb", triangles: 5000 } },
  );
  await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("INVALID_SOURCE");
  expect(h.requests).toHaveLength(2);
  expect(h.lease.checkpoint?.history).toMatchObject([{ result: {
    error: "REFERENCE_NOT_FOUND", reference: reference.media.reference,
  } }]);
  expect(h.commits.some(c => c.reserve?.request.billingUnit === "models")).toBe(false);
});

it("does not retry a definite provider authorization failure after a recoverable mistake", async () => {
  const h = harness();
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(stream("deepseek", edit))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(runAuthorLease(h.launcher, h.runtime(send), h.snapshot())).rejects.toThrow("PROVIDER_REQUEST_REJECTED");
  expect(h.commits.flatMap(c => c.settle ? [c.settle.usage] : [])).toEqual([57, 0]);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["text", "source", "asset"])("preserves the %s budget gate", async budget => {
  const h = harness();
  const { policy } = h.lease;
  if (budget === "text") policy.text.budget = 1;
  if (budget === "source") policy.source.maxTextBytes = 1;
  if (budget === "asset") policy.source.maxFiles = h.lease.source.files.length;
  h.commands.push(budget === "asset" ? reference : pastEnd);
  await expect(runAuthorLease(h.launcher, h.runtime(), h.snapshot())).rejects.toThrow("BUDGET_EXCEEDED");
  expect(h.requests).toHaveLength(budget === "text" ? 0 : 1);
  expect(h.commits.some(c => c.reserve?.request.billingUnit === "images")).toBe(false);
});

it("reconciles an ambiguous handoff and unknown media receipt without reserving or submitting again", async () => {
  const h = harness();
  const { enqueue } = imageRoute(h);
  enqueue.mockRejectedValueOnce(Error("Lost acknowledgement"));
  h.commands.push(write, reference, image, play);
  const result = await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  if (result.stage !== "pending_reconciliation") throw Error("Missing reconciliation");
  const { operation, kind } = result.submission;
  expect(kind).toBe("media");
  expect(await runAuthorLease(h.launcher, h.runtime(), h.reclaim())).toEqual(result);
  const { operationId, requestDigest } = operation.route;
  const externalJobId = "media1";
  const next = await runAuthorLease(h.launcher, h.runtime(), h.reclaim({
    kind: "reconciled", operationId, requestDigest, result: { externalJobId },
  }));
  expect(next.stage).toBe("waiting_media");
  expect(await runAuthorLease(h.launcher, h.runtime(), h.reclaim({ kind: "unknown", operationId, externalJobId })))
    .toEqual(result);
  expect(h.commits.flatMap(c => c.reserve?.request.billingUnit === "images" ? [c.reserve] : [])).toEqual([operation]);
  expect(h.commits.some(c => c.settle?.operation.route.operationId === operationId)).toBe(false);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(h.requests).toHaveLength(3);
  expect(h.state.launches).toBe(0);
});
