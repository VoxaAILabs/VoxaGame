import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodePngRgba, LocalCasStore } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { writeProjectCloudCover } from "../cloud-cover-files.js";
import { resolveCloudCoverOp, synchronizeCloudCover } from "./cloud-cover.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function png(color: number) {
  const rgba = Buffer.alloc(320 * 180 * 4, color);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  return encodePngRgba({ width: 320, height: 180, rgba });
}

const fallback = "assets/title-backdrop.png";
const custom = "assets/shinmachi-drift.png";
const signal = new AbortController().signal;

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "cloud-cover-"));
  roots.push(root);
  const meta = path.join(root, ".pressmake");
  const store = new LocalCasStore(path.join(meta, "cas"));
  await store.init();
  const ctx = { canonicalWorkspaceDir: root, store } as OpenProjectSession;
  await mkdir(path.join(root, "src"));
  const manifest = path.join(root, "src/assets.manifest.json");
  async function seal(revision: number, files: Record<string, Buffer>, slots: unknown = []) {
    await writeFile(manifest, JSON.stringify({ slots }));
    const { sourceRev } = await store.snapshotSource(root);
    const rawOutDir = path.join(meta, `raw-${revision}`);
    await mkdir(path.join(rawOutDir, "assets"), { recursive: true });
    await writeFile(path.join(rawOutDir, "index.html"), String(revision));
    for (const [name, bytes] of Object.entries(files)) await writeFile(path.join(rawOutDir, name), bytes);
    const { artifactDigestHex, outDir } = await store.sealBuiltOutput({
      rawOutDir, engineId: "three-3d", entry: "index.html", servingProfile: "standard-static", durationMs: 0,
    });
    return { revision, sourceRev, artifactDigestHex, outDir };
  }
  return { root, meta, ctx, seal, manifest };
}

describe("sealed release cover", () => {
  it("uses adoptedPath from the selected source, reuses unchanged bytes, then refreshes on a revision bump", async () => {
    const { root, meta, ctx, seal, manifest } = await fixture();
    const first = png(17);
    const v1 = await seal(1, { [custom]: first, [fallback]: png(250) },
      [{ slotId: "title-backdrop", kind: "poster", adoptedPath: custom }]);
    const v2 = await seal(2, { [custom]: png(220) }, [{ role: "poster", path: "./" + custom }]);
    await writeFile(manifest, JSON.stringify({ poster: fallback }));
    await mkdir(path.join(root, "assets"));
    await writeFile(path.join(root, custom), "workspace replacement");
    const verify = vi.spyOn(ctx.store, "readSealedArtifactManifest");
    const { cover } = await synchronizeCloudCover(ctx, v1, signal);
    expect(cover?.meta).toMatchObject({
      source: "poster", revision: 1, artifactDigestHex: v1.artifactDigestHex,
      posterSha256Hex: sha256Hex(first), posterPath: custom,
    });
    const before = await stat(cover!.path, { bigint: true });
    const sidecar = await stat(path.join(meta, "cloud-cover.meta.json"));
    if (process.platform !== "win32") {
      expect(before.mode & 0o777n).toBe(0o600n);
      expect(sidecar.mode & 0o777).toBe(0o600);
    }
    const again = await synchronizeCloudCover(ctx, v1, signal);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(again.cover?.sha).toBe(cover?.sha);
    expect((await stat(cover!.path, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
    const updated = await synchronizeCloudCover(ctx, v2, signal);
    expect(updated.cover?.sha).not.toBe(cover?.sha);
    expect(updated.cover?.meta).toMatchObject({ revision: 2, posterPath: custom, posterSha256Hex: sha256Hex(png(220)) });
  });

  it("scopes manual frames to one digest, preserves uploads and explicitly restores a canonical poster", async () => {
    const { root, ctx, seal } = await fixture();
    const v1 = await seal(1, { [fallback]: png(10) });
    const v2 = await seal(2, { [fallback]: png(20) });
    const manual = await writeProjectCloudCover(root, png(40), "png", {
      revision: 1, artifactDigestHex: v1.artifactDigestHex, source: "stage_manual",
    });
    expect((await synchronizeCloudCover(ctx, v1, signal)).cover?.sha).toBe(manual);
    const poster = (await synchronizeCloudCover(ctx, v2, signal)).cover;
    expect(poster?.meta.source).toBe("poster");
    const upload = await writeProjectCloudCover(root, png(180), "png", {
      revision: null, artifactDigestHex: null, source: "upload",
    });
    for (const rev of [v1, v2]) {
      const result = await synchronizeCloudCover(ctx, rev, signal);
      expect(result.hasPoster).toBe(true);
      expect(result.cover?.sha).toBe(upload);
    }
    expect((await synchronizeCloudCover(ctx, v2, signal, { useGamePoster: true })).cover?.sha).toBe(poster?.sha);
  });

  it("never falls back to old, unbound, corrupt or traversal-selected images", async () => {
    const { ctx, meta, seal, root } = await fixture();
    const empty = await seal(1, { [custom]: png(25) }, [
      { slot: "poster", path: "assets/../" + custom }, { id: "poster", path: "/" + custom },
      { kind: "poster", path: "../outside.png" }, { kind: "poster", path: "assets/missing.png" },
    ]);
    const broken = await seal(2, { [custom]: Buffer.from("<svg/>") }, { poster: { path: custom } });
    await writeFile(path.join(meta, "cloud-cover.webp"), png(2));
    expect(await synchronizeCloudCover(ctx, empty, signal)).toEqual({ cover: null, hasPoster: false });
    await writeProjectCloudCover(root, png(40), "png", {
      revision: 1, artifactDigestHex: empty.artifactDigestHex, source: "stage_auto",
    });
    expect((await synchronizeCloudCover(ctx, empty, signal)).cover?.meta.source).toBe("stage_auto");
    expect((await synchronizeCloudCover(ctx, broken, signal)).cover).toBeNull();
    await expect(synchronizeCloudCover(ctx, broken, signal, { useGamePoster: true })).rejects.toThrow(/COVER_INVALID/);
    const next = await seal(3, {});
    expect((await synchronizeCloudCover(ctx, next, signal)).cover).toBeNull();
  });

  it.each(["cloud-cover.webp", "cloud-cover.meta.json", "poster"])("rejects a symlink replacing %s even on cache hits", async name => {
    const { ctx, root, meta, seal } = await fixture();
    const rev = await seal(1, { [custom]: png(16) }, [{ slot: "poster", path: custom }]);
    const preview = await synchronizeCloudCover(ctx, rev, signal);
    expect(preview.cover?.meta.posterPath).toBe(custom);
    const file = name === "poster" ? path.join(rev.outDir, custom) : path.join(meta, name);
    const outside = path.join(root, "outside");
    await writeFile(outside, "unchanged");
    await rm(file);
    await symlink(outside, file);
    await expect(synchronizeCloudCover(ctx, rev, signal)).rejects.toThrow(/symlink/i);
    expect(await readFile(outside, "utf8")).toBe("unchanged");
  });

  it("rejects altered seal bytes, oversized metadata and interrupted replacements without promoting old images", async () => {
    const { root, ctx, seal, meta } = await fixture();
    const rev = await seal(1, { [custom]: png(30) }, { poster: custom });
    const cover = (await synchronizeCloudCover(ctx, rev, signal)).cover!;
    const sidecar = path.join(meta, "cloud-cover.meta.json");
    const original = await readFile(sidecar);
    await expect(writeProjectCloudCover(root, png(120), "png", {
      revision: null, artifactDigestHex: null, source: "upload",
    }, () => { throw new Error("Session closed"); })).rejects.toThrow(/Session closed/);
    expect(await readFile(sidecar)).toEqual(original);
    expect(await readFile(cover.path)).toEqual(cover.bytes);
    await writeFile(sidecar, " ".repeat(8192));
    await rm(path.join(rev.outDir, custom));
    await writeFile(path.join(rev.outDir, custom), png(32));
    await expect(synchronizeCloudCover(ctx, rev, signal)).rejects.toThrow(/poster changed/);
    expect(await readFile(cover.path)).toEqual(cover.bytes);
  });

  it("rejects an unexpected digest before touching the seal and returns only the exact preview bytes", async () => {
    const { ctx, seal } = await fixture();
    const rev = await seal(1, { [fallback]: png(200) });
    Object.assign(ctx, { ledger: { getRevision: () => rev } });
    const host = {
      requireProject: () => ctx, assertMatchingProjectId: vi.fn(), assertNotClosing: vi.fn(),
      trackMaintenanceOp: vi.fn((_ctx, run) => run(new AbortController())),
    } as unknown as StudioHostOpsContext;
    const target = { projectId: "proj", projectSessionId: "session", revision: 1, artifactDigestHex: rev.artifactDigestHex };
    const verify = vi.spyOn(ctx.store, "readSealedArtifactManifest");
    await expect(resolveCloudCoverOp(host, { ...target, artifactDigestHex: "0".repeat(64) })).rejects.toThrow(/target changed/);
    expect(verify).not.toHaveBeenCalled();
    const preview = await resolveCloudCoverOp(host, target);
    const { cover } = await synchronizeCloudCover(ctx, rev, signal);
    expect(preview).toEqual({
      source: "poster", hasPoster: true, coverSha256Hex: cover!.sha,
      coverDataUrl: "data:image/webp;base64," + cover!.bytes.toString("base64"),
    });
  });
});
