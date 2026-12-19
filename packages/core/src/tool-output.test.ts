import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { creationMediaPolicy } from "@pressmake/protocol";
import { searchAssetLibrary, useAssetFromLibrary } from "./asset-library.js";
import { buildMinimalValidGlb } from "./glb.js";
import { encodePngRgba, synthesizeProceduralWavBuffer } from "./media-workshop.js";
import { PLUGIN_MANIFEST_FILENAME } from "./plugin-manifest.js";
import { createRestrictedWorkspaceOps } from "./sandbox.js";
import { withApprovedToolOutput, type ToolOutputApproval } from "./tool-output.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const outputs = [
  ["image", "canvas.png", encodePngRgba({ width: 2, height: 2, rgba: Buffer.alloc(16, 255) })],
  ["sfx", "cue.wav", synthesizeProceduralWavBuffer({ preset: "win", durationSec: 0.1 }).wavBuffer],
  ["model3d", "object.glb", buildMinimalValidGlb({ triangles: 24 })],
] as const;

async function fixture([kind, outputPath, bytes]: typeof outputs[number]) {
  const base = await mkdtemp(path.join(tmpdir(), "tool-import-"));
  roots.push(base);
  const pluginDir = path.join(base, "tool");
  const outputDir = path.join(base, "out");
  const project = path.join(base, "candidate");
  for (const dir of [pluginDir, outputDir, project]) await mkdir(dir);
  const manifest = JSON.stringify({
    schemaVersion: 1, id: "local-export", version: "1.0.0", name: "Local export",
    permissions: ["read:assets", "network:media"],
    contributes: { assetGenerators: [{ id: "export-media", kind, name: "Export", entryPath: "settings.json" }] },
  });
  const entry = '{"format":"local"}';
  await writeFile(path.join(pluginDir, PLUGIN_MANIFEST_FILENAME), manifest);
  await writeFile(path.join(pluginDir, "settings.json"), entry);
  await writeFile(path.join(outputDir, outputPath), bytes);
  await writeFile(path.join(outputDir, "ignored.js"), 'throw new Error("must not run")');
  const revoke = new AbortController();
  const approval: ToolOutputApproval = {
    projectId: "art", slotId: "subject", pluginId: "local-export", generatorId: "export-media",
    outputSha256: sha256Hex(bytes), manifestSha256: sha256Hex(manifest), entrySha256: sha256Hex(entry),
    source: "local", attribution: { license: "CC0", author: "Fixture" }, revoked: revoke.signal,
  };
  const input = { projectId: "art", slotId: "subject", pluginDir, outputDir, outputPath, approval, mediaPolicy: creationMediaPolicy("") };
  return { input, revoke, project };
}

it.each(outputs)("stages verified %s in a private library and retains credits on explicit use", async (kind, name, bytes) => {
  const { project, input } = await fixture([kind, name, bytes] as typeof outputs[number]);
  const ops = createRestrictedWorkspaceOps(project);
  const directory = await withApprovedToolOutput(input, async ({ libraryDir, receipt, signal }) => {
    expect(await readdir(project)).toEqual([]);
    expect(JSON.parse(await readFile(path.join(libraryDir, "receipt.json"), "utf8"))).toEqual(receipt);
    expect(receipt).toMatchObject({
      declaredPermissions: ["read:assets", "network:media"], grantedPermissions: [], outputSha256: sha256Hex(bytes),
    });
    const libraryRoots = [libraryDir];
    const entries = await searchAssetLibrary(ops, { libraryRoots });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.attribution).toEqual(input.approval.attribution);
    await useAssetFromLibrary(ops, { libraryRoots, assetId: entries[0]!.id, targetPath: "assets/" + name }, signal);
    return libraryDir;
  });
  await expect(readdir(directory)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await ops.readBytes("assets/" + name)).equals(bytes)).toBe(true);
  expect(await ops.readText("CREDITS.md")).toContain("CC0");
});

it("rejects unknown tools, unapproved scopes, forbidden media, escapes and changed inputs before consumption", async () => {
  const { input, revoke } = await fixture(outputs[0]);
  const consume = vi.fn(async () => {});
  const attempt = (patch: Partial<Parameters<typeof withApprovedToolOutput>[0]>) => withApprovedToolOutput({ ...input, ...patch }, consume);
  await expect(attempt({ projectId: "other" })).rejects.toThrow(/scope/);
  await expect(attempt({ slotId: "other" })).rejects.toThrow(/scope/);
  await expect(attempt({ approval: { ...input.approval, generatorId: "missing" } })).rejects.toThrow(/Unknown tool/);
  await expect(attempt({ approval: { ...input.approval, attribution: { license: "" } } })).rejects.toThrow(/license/);
  await expect(attempt({ mediaPolicy: creationMediaPolicy("No AI assets") })).rejects.toThrow(/media policy/);
  await expect(attempt({ outputPath: "../secret.png" })).rejects.toThrow();
  await symlink(path.join(input.outputDir, input.outputPath), path.join(input.outputDir, "link.png"));
  await expect(attempt({ outputPath: "link.png" })).rejects.toThrow(/symlink/i);
  await expect(attempt({ signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
  await writeFile(path.join(input.outputDir, input.outputPath), "hidden script");
  await expect(attempt({})).rejects.toThrow(/digest mismatch/);
  await expect(attempt({ approval: { ...input.approval, outputSha256: sha256Hex("hidden script") } })).rejects.toThrow(/image/i);
  await writeFile(path.join(input.pluginDir, "settings.json"), "{}");
  await expect(attempt({})).rejects.toThrow(/generator digest mismatch/);
  revoke.abort();
  await expect(attempt({})).rejects.toMatchObject({ name: "AbortError" });
  expect(consume).not.toHaveBeenCalled();
});

it("cleans up staging when permission is withdrawn during review", async () => {
  const { input, revoke } = await fixture(outputs[0]);
  let root = "";
  await expect(withApprovedToolOutput(input, async ({ libraryDir }) => {
    root = libraryDir;
    revoke.abort();
  })).rejects.toMatchObject({ name: "AbortError" });
  expect(root).toBeTruthy();
  await expect(readdir(root)).rejects.toMatchObject({ code: "ENOENT" });
});
