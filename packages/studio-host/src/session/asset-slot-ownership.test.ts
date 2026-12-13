import { cp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { copyTrackedWorkspace, createRestrictedWorkspaceOps, encodePngRgba, listChangedSourceEntries } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { exportSealedArtifactToZip, extractZipEntries } from "../zip-export.js";
import { openSlotFixture } from "./asset-slot-test-project.js";
import { computeWorkspaceCompilationIdentity } from "./compilation-receipt-cache.js";

const projects: Awaited<ReturnType<typeof openSlotFixture>>[] = [];
afterEach(async () => {
  for (const p of projects.splice(0)) { p.media.close(); await rm(p.root, { recursive: true, force: true }); }
});

it.each(["pre-existing", "ambiguous v1 receipt", "replaced inode"] as const)("retains %s art through adoption, reuse and ZIP export", async history => {
  const p = await openSlotFixture("phaser-2d", "pixel-dash");
  projects.push(p);
  const bytes = Buffer.from(encodePngRgba({ width: 192, height: 128, rgba: Uint8Array.from(
    { length: 192 * 128 * 4 }, (_, i) => i % 4 === 3 ? 255 : (i + 47) % 251) }));
  const hash = sha256Hex(bytes), slotId = "hero-fox", rel = `assets/${slotId}-${hash.slice(0, 10)}.png`;
  const dest = path.join(p.project, rel);
  if (history === "replaced inode") {
    await p.adopt(slotId, bytes);
    const engine = new Phaser2DEngineAdapter();
    const before = await computeWorkspaceCompilationIdentity(p.project, engine);
    const baseline = await p.store.snapshotSource(p.project);
    await writeFile(dest + ".new", bytes);
    await rename(dest + ".new", dest);
    const after = await computeWorkspaceCompilationIdentity(p.project, engine);
    expect(after.receiptId).not.toBe(before.receiptId);
    expect(after.sourceRev).not.toBe(before.sourceRev);
    const edited = await p.store.snapshotSource(p.project);
    expect(listChangedSourceEntries((await p.store.openSourceSnapshot(baseline.sourceRev)).files,
      (await p.store.openSourceSnapshot(edited.sourceRev)).files)).toEqual([rel]);
  } else await writeFile(dest, bytes);
  if (history === "ambiguous v1 receipt") {
    await writeFile(path.join(p.project, "asset-slot-versions.json"), JSON.stringify({
      schemaVersion: 1, versions: [{ slotId, path: rel, hash }],
    }));
  }
  const first = await p.store.snapshotSource(p.project);
  for (let i = 0; i < 2; i++) expect((await p.adopt(slotId, bytes)).adoptedPath).toBe(rel);
  const current = await p.adopt(slotId, await readFile(path.join(p.project, "assets/hero-fox.png")));
  const artifact = await new Phaser2DEngineAdapter().build(p.project, path.join(p.root, "out"), { timeoutMs: 30_000 });
  const zipFile = path.join(p.root, "game.zip");
  await exportSealedArtifactToZip(artifact, zipFile);
  const zip = extractZipEntries(await readFile(zipFile));
  expect(sha256Hex(zip.get(current.adoptedPath)!)).toBe(current.contentHash);
  expect(zip.get(rel)).toEqual(bytes);
  await p.store.restoreSource(first.sourceRev, p.project);
  expect(await readFile(dest)).toEqual(bytes);
});

it("only one concurrent create-if-absent writer obtains a creation receipt", async () => {
  const p = await openSlotFixture("phaser-2d", "pixel-dash");
  projects.push(p);
  const ops = createRestrictedWorkspaceOps(p.project);
  const data = Buffer.from("unique payload"), file = "assets/collision.bin";
  const child = `import {createRestrictedWorkspaceOps} from ${JSON.stringify(new URL("../../../core/dist/index.js", import.meta.url).href)};
    const ops = createRestrictedWorkspaceOps(process.argv[1]);
    console.log(JSON.stringify(await ops.writeBytes(process.argv[2], Buffer.from(process.argv[3]),
      {maxFileBytes:1024, expectedBaseHash:null, claimCreation:true})));`;
  const write = async () => JSON.parse((await promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", child, p.project, file, data.toString()])).stdout) as { created?: boolean };
  const receipts = await Promise.all([write(), write(), write()]);
  expect(receipts.filter(r => r.created === true)).toHaveLength(1);
  expect(receipts.filter(r => r.created === false)).toHaveLength(2);
  await expect(ops.writeBytes(file, Buffer.from("different"), { maxFileBytes: 1024, expectedBaseHash: null })).rejects.toThrow(/changed/);
  expect(await readFile(path.join(p.project, file))).toEqual(data);
});

it("transports proven ownership through three restored revisions and retains all textures in an unauthenticated copy", async () => {
  const p = await openSlotFixture("phaser-2d", "pixel-dash");
  projects.push(p);
  const versions: string[] = [];
  let lastRev = "";
  for (let seed = 1; seed <= 3; seed++) {
    const bytes = Buffer.from(encodePngRgba({ width: 192, height: 128, rgba: new Uint8Array(192 * 128 * 4).fill(seed) }));
    versions.push((await p.adopt("hero-fox", bytes)).adoptedPath);
    lastRev = (await p.store.snapshotSource(p.project)).sourceRev;
    await p.store.restoreSource(lastRev, p.project);
  }
  const copy = path.join(p.root, "author-copy");
  await cp(p.project, copy, { recursive: true });
  const copiedRev = (await p.store.snapshotSource(copy)).sourceRev;
  expect(copiedRev).not.toBe(lastRev);
  const preview = path.join(p.root, "preview-copy");
  await copyTrackedWorkspace(p.project, preview);
  for (const [dir, name, expected] of [[p.project, "restored", [false, false, true]], [preview, "preview", [false, false, true]], [copy, "copied", [true, true, true]]] as const) {
    const artifact = await new Phaser2DEngineAdapter().build(dir, path.join(p.root, name), { timeoutMs: 30_000 });
    expect(artifact.builtFromSourceRev).toBe(name === "copied" ? copiedRev : lastRev);
    const out = path.join(p.root, name + ".zip");
    await exportSealedArtifactToZip(artifact, out);
    const entries = extractZipEntries(await readFile(out));
    expect(versions.map(v => entries.has(v))).toEqual(expected);
  }
});
