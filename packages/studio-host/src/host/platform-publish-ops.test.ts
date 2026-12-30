import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePngRgba, LocalLedger } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { PlatformExportResultSchema, type PlatformExportRequest } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StudioHost } from "../host.js";
import { buildDeterministicZip } from "../zip-export.js";
import { makePassingPlaytest } from "../session/handoff-playtest.fixture.js";
import { tapTapH5Adapter } from "../platform-publish/taptap-h5.js";
import type { PlatformExportAdapter } from "../platform-publish/adapter.js";

let host: StudioHost;
let root: string;
let grant: string;
let seal: string;
let inspect: Extract<PlatformExportRequest, { action: "inspect" }>;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "platform-ops-"));
  grant = join(root, "output");
  await mkdir(grant);
  const targetDir = join(root, "game");
  host = new StudioHost({ playtest: makePassingPlaytest("1.0.0") });
  const opened = await host.createProject({
    targetDir, name: "Example Game", engineId: "phaser-2d", skeletonId: "pixel-dash", autoBootstrapV1: false,
  });
  const projectId = opened.project.projectId;
  expect((await host.ensureV1Bootstrapped({ projectId }))?.committed).toBe(true);
  const { projectSessionId, pointers, revisions } = await host.getProjectState();
  const artifactDigestHex = revisions[0]!.artifactDigestHex;
  seal = join(targetDir, ".pressmake", "cas", "artifacts", artifactDigestHex);
  inspect = {
    kind: "platform-v1", target: "taptap-h5", action: "inspect", projectId, projectSessionId,
    revision: 1, artifactDigestHex, casVersion: pointers.casVersion, config: {},
  };
}, 30_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await host.closeProject();
  await rm(root, { recursive: true, force: true });
});

async function planExport() {
  const checked = await host.platformExport(inspect);
  if (!checked.ok) throw new Error(checked.code);
  expect(checked.plan).toMatchObject({ readiness: "exportable", deviceVerified: false, canUpload: false, canHandoff: false });
  return { ...inspect, action: "export" as const, planId: checked.plan.planId, authorizedExportRoot: grant };
}

async function snapshot() {
  return Promise.all((await readdir(root, { recursive: true })).sort().map(async name => {
    const stat = await lstat(join(root, name), { bigint: true });
    return [name, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
  }));
}

it("inspects without filesystem writes, maintenance or engine builds, even on a missing seal", async () => {
  const build = vi.spyOn(Phaser2DEngineAdapter.prototype, "build");
  const lease = vi.spyOn(LocalLedger.prototype, "acquireMaintenanceLease");
  const before = await snapshot();
  const req = await planExport();
  expect(await snapshot()).toEqual(before);
  await rename(seal, seal + "-collected");
  const cold = await snapshot();
  expect(await host.platformExport(inspect)).toMatchObject({ ok: false, code: "SEAL_REQUIRED" });
  expect(await snapshot()).toEqual(cold);
  expect(build).not.toHaveBeenCalled();
  expect(lease).not.toHaveBeenCalled();
  expect(await host.platformExport(req)).toMatchObject({ ok: false, code: "SEAL_REQUIRED" });
  expect(build).not.toHaveBeenCalled();
});

it("exports under a lease, rechecks distribution, and leaves the publication pointer untouched", async () => {
  const request = await planExport();
  const lease = vi.spyOn(LocalLedger.prototype, "assertActiveLease");
  const proof = vi.spyOn(LocalLedger.prototype, "assertRevisionPublishable");
  const result = PlatformExportResultSchema.parse(await host.platformExport(request));
  if (!result.ok || result.action !== "export") throw new Error(JSON.stringify(result));
  expect(lease).toHaveBeenCalled();
  expect(proof.mock.calls.filter(call => call[2]?.purpose === "creator_distribution").length).toBeGreaterThan(1);
  expect(result.folderName).toBe("example-game-v1-taptap");
  expect(JSON.stringify(result)).not.toContain(root);
  expect(result.zipSha256Hex).toBe(sha256Hex(await readFile(join(grant, result.folderName, "game.zip"))));
  expect((await host.getProjectState()).pointers.publishedRev).toBeNull();
  expect(await host.platformExport(request)).toMatchObject({ code: "DESTINATION_EXISTS" });
}, 30_000);

it("does not write when creator distribution is no longer eligible", async () => {
  const request = await planExport();
  vi.spyOn(LocalLedger.prototype, "assertRevisionPublishable").mockImplementation(() => { throw new Error(root); });
  expect(await host.platformExport(inspect)).toMatchObject({ plan: { readiness: "needs_changes" } });
  expect(await host.platformExport(request)).toEqual({ kind: "platform-v1", ok: false, code: "DISTRIBUTION_BLOCKED", issues: [] });
  expect(await readdir(grant)).toEqual([]);
});

it("rescans an injected adapter's archive and rolls back if the final creator check fails", async () => {
  inspect.target = "douyin-minigame";
  const adapter: PlatformExportAdapter = {
    ...tapTapH5Adapter, id: inspect.target, plan: () => ({ issues: [], budgets: [] }),
    materialize() {
      const zip = buildDeterministicZip([{ path: "game.js", data: Buffer.from('clientSecret="blocked"') }]);
      return { files: new Map([["game.zip", zip]]), issues: [] };
    },
    verify: () => [],
  };
  const initial = await host.platformExport(inspect, [adapter]);
  if (!initial.ok) throw new Error(initial.code);
  const request = { ...inspect, action: "export" as const, planId: initial.plan.planId, authorizedExportRoot: grant };
  expect(await host.platformExport(request, [adapter])).toMatchObject({ code: "SECURITY_ERROR" });
  const lateFailure: PlatformExportAdapter = {
    ...adapter,
    materialize() {
      vi.spyOn(LocalLedger.prototype, "assertRevisionPublishable").mockImplementation(() => { throw new Error("revoked"); });
      const zip = buildDeterministicZip([{ path: "game.js", data: Buffer.from("start()") }]);
      return { files: new Map([["game.zip", zip]]), issues: [] };
    },
  };
  expect(await host.platformExport(request, [lateFailure])).toMatchObject({ code: "DISTRIBUTION_BLOCKED" });
  expect(await readdir(grant)).toEqual([]);
});

it("binds CAS, session, revision, digest, plan and the selected cover bytes", async () => {
  const cover = (value: number) => {
    const png = encodePngRgba({ width: 2, height: 1, rgba: Buffer.alloc(8, value) });
    return { pngBase64: png.toString("base64"), sha256Hex: sha256Hex(png), rightsConfirmed: true, revision: 1 };
  };
  inspect.config.cover = cover(1);
  const request = await planExport();
  for (const change of [
    { casVersion: request.casVersion + 1 }, { revision: 2 }, { projectSessionId: "old" },
    { artifactDigestHex: "0".repeat(64) }, { planId: "a".repeat(64) }, { config: { cover: cover(2) } },
    { config: { cover: { ...cover(1), pngBase64: cover(2).pngBase64 } } },
  ]) expect(await host.platformExport({ ...request, ...change })).toMatchObject({ ok: false, code: "STALE_TARGET" });
  expect(await readdir(grant)).toEqual([]);
});

it("rejects altered sealed files and symlinks without repairing them", async () => {
  const request = await planExport();
  const entry = join(seal, "files", "index.html");
  const source = await readFile(entry);
  await rename(entry, join(root, "original"));
  await writeFile(entry, Buffer.alloc(source.length));
  expect(await host.platformExport(request)).toMatchObject({ code: "SECURITY_ERROR" });
  await rm(entry);
  await symlink(join(root, "original"), entry);
  expect(await host.platformExport(inspect)).toMatchObject({ code: "SECURITY_ERROR" });
  expect(await readdir(grant)).toEqual([]);
});

it("admits only explicit unique adapter IDs and isolates their input bytes", async () => {
  const req = { ...inspect, target: "wechat-minigame" as const };
  const adapter: PlatformExportAdapter = {
    ...tapTapH5Adapter, id: req.target,
    plan(input) {
      const bytes = input.entries.get("index.html")!;
      bytes.fill(0);
      expect(input.entries.get("index.html")!.equals(bytes)).toBe(false);
      expect(Object.isFrozen(input.config)).toBe(true);
      return { issues: [], budgets: [] };
    },
  };
  expect(await host.platformExport(req)).toMatchObject({ plan: { readiness: "unsupported" } });
  expect(await host.platformExport(req, [adapter])).toMatchObject({ plan: { readiness: "exportable" } });
  for (const extra of [[tapTapH5Adapter], [adapter, adapter], [{ ...adapter, id: "other" } as unknown as PlatformExportAdapter]]) {
    expect(await host.platformExport(req, extra)).toMatchObject({ ok: false, code: "INVALID_ADAPTER" });
  }
});
