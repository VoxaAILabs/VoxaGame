import { access, appendFile, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalCasStore, LocalLedger } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "./host.js";
import { deriveProjectPreviewPort } from "./host/project-helpers.js";
import type { StudioProjectSnapshot } from "./host/types.js";
import { CompilationReceiptCache } from "./session/compilation-receipt-cache.js";

const roots: string[] = [];
const hosts: StudioHost[] = [];
const main = "assets/main.js";
const marker = "external-editor-unpublished-marker";

afterEach(async () => {
  vi.restoreAllMocks();
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function request(snapshot: StudioProjectSnapshot) {
  return {
    projectId: snapshot.project.projectId,
    projectSessionId: snapshot.projectSessionId,
    frameAncestorsOrigin: "pressmake://workbench",
  };
}

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-preview-baseline-"));
  roots.push(root);
  const host = new StudioHost({
    playtest: { suiteVersion: "baseline-test", async run() { throw new Error("Unexpected playtest"); } },
  });
  hosts.push(host);
  const targetDir = path.join(root, "game");
  const snapshot = await host.createProject({
    targetDir, name: "Dash", skeletonId: "pixel-dash", autoBootstrapV1: false,
  });
  expect(snapshot.pointers).toMatchObject({ previewRev: null, casVersion: 0 });
  const source = path.join(targetDir, "src/main.ts");
  return { host, targetDir, snapshot, req: request(snapshot), source };
}

async function readResource(baseUrl: string, file = main) {
  const response = await fetch(new URL("/" + file, baseUrl));
  expect(response.status, file).toBe(200);
  return Buffer.from(await response.arrayBuffer());
}

async function flipByte(file: string) {
  const bytes = await readFile(file);
  bytes[0] = bytes[0]! ^ 1;
  await writeFile(file, bytes);
}

describe("sealed baseline previews", () => {
  it.each(["formal", "draft"] as const)("serves identical v0 files with %s first despite external edits", async (first) => {
    const { host, snapshot, source, req, targetDir } = await fixture();
    await appendFile(source, `\ndocument.title = "${marker}";\n`);
    const external = await readFile(source);
    const compile = vi.spyOn(CompilationReceiptCache.prototype, "validateAndBuildWithReceipt");
    const open = async (kind: "draft" | "formal") => {
      if (kind === "formal") {
        const preview = await host.startPreview(req);
        expect(preview).toMatchObject({ revision: null, isPrebuiltSample: true });
        return preview;
      }
      const draft = await host.startDraftPreview(req);
      if (draft.superseded) throw new Error("Unexpected superseded preview");
      expect(draft).toMatchObject({ baseRevision: null, baseSourceRev: snapshot.syncState.baselineSourceRev });
      expect(Number(new URL(draft.baseUrl).port)).not.toBe(deriveProjectPreviewPort(req.projectId));
      return draft;
    };

    const a = await open(first);
    const { artifact } = await compile.mock.results[0]!.value;
    const files = new Map<string, Buffer>();
    for (const { path: file } of artifact!.manifest.files) files.set(file, await readResource(a.baseUrl, file));
    expect(files.get(main)!.includes(marker)).toBe(false);
    const b = await open(first === "draft" ? "formal" : "draft");
    expect(b.artifactDigestHex).toBe(a.artifactDigestHex);
    expect(b.bridgeNonce).not.toBe(a.bridgeNonce);
    expect(b.origin).not.toBe(a.origin);
    for (const [file, bytes] of files) {
      expect((await readResource(b.baseUrl, file)).equals(bytes), file).toBe(true);
    }
    expect(host.getCompilationCacheStats().combinedCacheHits).toBeGreaterThan(0);
    expect((await host.getProjectState()).syncState).toMatchObject({
      previewRev: null, casVersion: 0, baselineSourceRev: snapshot.syncState.baselineSourceRev,
    });
    expect(await readFile(source)).toEqual(external);

    // Explicit edits are still auditioned, then a plain request reverts to v0.
    const edited = await host.startDraftPreview({ ...req, edits: [{ path: "src/main.ts", content: external.toString() }] });
    if (edited.superseded) throw new Error("Expected edited draft");
    expect(edited.artifactDigestHex).not.toBe(a.artifactDigestHex);
    expect((await readResource(edited.baseUrl)).includes(marker)).toBe(true);
    const reverted = await host.startPreview(req);
    expect(reverted.artifactDigestHex).toBe(a.artifactDigestHex);
    expect((await readResource(reverted.baseUrl)).equals(files.get(main)!)).toBe(true);
    await host.closeProject();
    const reopened = await host.openProject({ projectDir: targetDir, autoBootstrapV1: false });
    await expect(host.startPreview(req)).rejects.toThrow(/session has changed/i);
    const fresh = await host.startPreview(request(reopened));
    expect(fresh.artifactDigestHex).toBe(a.artifactDigestHex);
    expect((await readResource(fresh.baseUrl)).equals(files.get(main)!)).toBe(true);
    expect(await readFile(source)).toEqual(external);
  });

  it("preserves an explicit prebuilt sample without resolving a project baseline", async () => {
    const { host, req, targetDir } = await fixture();
    const compile = vi.spyOn(CompilationReceiptCache.prototype, "validateAndBuildWithReceipt");
    const sample = await host.startPreview(req);
    const prebuiltSampleArtifact = (await compile.mock.results[0]!.value).artifact!;
    const other = new StudioHost({
      prebuiltSampleArtifact,
      playtest: { suiteVersion: "sample", async run() { throw new Error("Unexpected playtest"); } },
    });
    hosts.push(other);
    const project = await other.createProject({
      targetDir: targetDir + "-other", name: "Different game", skeletonId: "blank", autoBootstrapV1: false,
    });
    const preview = await other.startPreview({ ...request(project), seed: 432, sceneId: "sample-scene" });
    expect(preview).toMatchObject({
      revision: null, isPrebuiltSample: true, seed: 432, sceneId: "sample-scene", artifactDigestHex: sample.artifactDigestHex,
    });
    expect(compile).toHaveBeenCalledTimes(1);
    expect((await readResource(preview.baseUrl)).equals(await readResource(sample.baseUrl))).toBe(true);
  });

  it.each(["casVersion", "baselineSourceRev"] as const)("fences a v0 %s change during materialization", async field => {
    const { host, req } = await fixture();
    const active = await host.startDraftPreview(req);
    if (active.superseded) throw new Error("Expected active draft");
    const compile = CompilationReceiptCache.prototype.validateAndBuildWithReceipt;
    const read = LocalLedger.prototype.getProjectSyncState;
    vi.spyOn(CompilationReceiptCache.prototype, "validateAndBuildWithReceipt")
      .mockImplementationOnce(async function (this: CompilationReceiptCache, ...args) {
        const result = await compile.apply(this, args);
        vi.spyOn(LocalLedger.prototype, "getProjectSyncState").mockImplementationOnce(function (this: LocalLedger, id) {
          const sync = read.call(this, id)!;
          return field === "casVersion" ? { ...sync, casVersion: sync.casVersion + 1 } :
            { ...sync, baselineSourceRev: "0".repeat(64) };
        });
        return result;
      });
    await expect(host.startPreview(req)).rejects.toThrow(/Preview baseline has changed/);
    expect((await readResource(active.baseUrl, "__pm_preview_guard.js")).toString()).toContain(active.artifactDigestHex);
  });

  it("loads a real sealed v1 after v0 and reuses its verified formal server", async () => {
    const { host, source, req } = await fixture();
    const before = await host.startPreview(req);
    const sealed = await host.sealTemplateBaselineV1({ projectId: req.projectId, projectSessionId: req.projectSessionId });
    expect(sealed?.committed).toBe(true);
    expect(sealed?.revision?.revision).toBe(1);
    await appendFile(source, `\ndocument.title = "${marker}";\n`);
    const current = await host.startPreview(req);
    expect(current).toMatchObject({
      revision: 1, isPrebuiltSample: false, artifactDigestHex: sealed!.revision!.artifactDigestHex,
      origin: before.origin,
    });
    expect((await readResource(current.baseUrl)).includes(marker)).toBe(false);
    expect(await host.startPreview({ ...req, revision: 1, seed: 125 })).toMatchObject({
      bridgeNonce: current.bridgeNonce, baseUrl: current.baseUrl, seed: 125,
    });
    await expect(host.startDraftPreview({ ...req, expectedBaseRevision: 0, expectedBaseCasVersion: 0 }))
      .rejects.toThrow(/base revision has changed/);
    expect((await readResource(current.baseUrl)).includes(marker)).toBe(false);
  });

  it("rebuilds a corrupt or missing retained output from sealed bytes and releases it on close", async () => {
    const { host, req, source } = await fixture();
    const compile = vi.spyOn(CompilationReceiptCache.prototype, "validateAndBuildWithReceipt");
    const a = await host.startPreview(req);
    const original = await readResource(a.baseUrl);
    await writeFile(source, "broken external module!");
    const firstDir = compile.mock.calls[0]![2];
    await flipByte(path.join(firstDir, main));
    const repaired = await host.startPreview(req);
    expect(repaired.artifactDigestHex).toBe(a.artifactDigestHex);
    expect((await readResource(repaired.baseUrl)).equals(original)).toBe(true);
    await expect(access(firstDir)).rejects.toMatchObject({ code: "ENOENT" });
    await rm(compile.mock.calls[1]![2], { recursive: true });
    const recovered = await host.startPreview(req);
    expect(recovered.artifactDigestHex).toBe(a.artifactDigestHex);
    expect((await readResource(recovered.baseUrl)).equals(original)).toBe(true);
    const lastDir = compile.mock.calls[2]![2];
    await host.closeProject();
    await expect(access(lastDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(source, "utf8")).toBe("broken external module!");
  });

  it.each([
    ["one-byte flip", /SHA-256 mismatch/],
    ["extra file", /file count mismatch/],
    ["missing file", /file count mismatch/],
    ["symlink root", /isolated staging directory/],
    ["substituted output", /isolated staging directory/],
    ["mismatched digest", /mismatched preview compilation receipt/],
    ["expired receipt", /Expired or mismatched preview compilation receipt/],
  ] as const)("rejects a post-verification %s while the original draft stays live", async (fault, expected) => {
    const { host, req } = await fixture();
    const good = await host.startDraftPreview(req);
    if (good.superseded) throw new Error("Expected initial draft");
    const bytes = await readResource(good.baseUrl);
    const compile = CompilationReceiptCache.prototype.validateAndBuildWithReceipt;
    const spy = vi.spyOn(CompilationReceiptCache.prototype, "validateAndBuildWithReceipt")
      .mockImplementationOnce(async function (this: CompilationReceiptCache, ...args) {
        const result = await compile.apply(this, args);
        expect(result.cacheHit).toBe(true);
        const dir = args[2];
        switch (fault) {
          case "one-byte flip": await flipByte(path.join(dir, main)); break;
          case "extra file": await writeFile(path.join(dir, "extra.js"), ""); break;
          case "missing file": await rm(path.join(dir, main)); break;
          case "symlink root":
            await rename(dir, dir + "-real");
            await symlink(dir + "-real", dir, process.platform === "win32" ? "junction" : "dir");
            break;
          case "substituted output":
            await rename(dir, dir + "-other");
            result.artifact!.outDir = dir + "-other";
            break;
          case "mismatched digest": result.receipt.artifactDigestHex = "0".repeat(64); break;
          case "expired receipt": await this.dispose(); break;
        }
        return result;
      });
    await expect(host.startDraftPreview(req)).rejects.toThrow(expected);
    await expect(access(path.dirname(spy.mock.calls[0]![2]))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readResource(good.baseUrl)).equals(bytes)).toBe(true);
    expect((await readResource(good.baseUrl, "__pm_preview_guard.js")).toString()).toContain(good.artifactDigestHex);
    expect(await host.stopDraftPreview({ projectId: req.projectId, projectSessionId: req.projectSessionId })).toBe(true);
  });

  it("fences a paused draft across a project switch even when both sessions share the same source", async () => {
    const { host, req, targetDir } = await fixture();
    const stage = LocalCasStore.prototype.createIsolatedStagingFromSourceRev;
    let ready!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { ready = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(LocalCasStore.prototype, "createIsolatedStagingFromSourceRev")
      .mockImplementationOnce(async function (this: LocalCasStore, ...args) {
        const staging = await stage.apply(this, args);
        ready();
        await resume;
        return staging;
      });
    const old = host.startDraftPreview(req);
    try {
      await Promise.race([entered, old.then(() => { throw new Error("Did not pause during staging"); })]);
      const snapshot = await host.openProject({ projectDir: targetDir, autoBootstrapV1: false });
      expect(snapshot.projectSessionId).not.toBe(req.projectSessionId);
      const current = await host.startPreview(request(snapshot));
      const before = sha256Hex(await readResource(current.baseUrl));
      release();
      await expect(old).resolves.toMatchObject({ superseded: true });
      expect(sha256Hex(await readResource(current.baseUrl))).toBe(before);
    } finally {
      release();
    }
  });
});
