import { cp, mkdtemp, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalCasStore } from "@pressmake/core";
import { createStudioEngineAdapter } from "../project-lifecycle.js";
import { AssetsManifestSchema } from "@pressmake/protocol";
import { createHostProjectMediaContext, preparePromotedAssetSlotSync } from "./host-asset-adoption.js";
import { prepareVerifiedRasterSlotTarget } from "./session-asset-adoption-router.js";

export const enginesRoot = fileURLToPath(new URL("../../../engines/", import.meta.url));

/** Each adoption reads a sealed baseline, stages verified bytes, then applies to a private project. */
export async function openSlotFixture(engine: string, template: string) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "voxa-slot-")));
  const project = path.join(root, "work");
  await cp(path.join(enginesRoot, engine, "templates", template), project, { recursive: true });
  const store = new LocalCasStore(path.join(root, "cas"));
  await store.init();
  const media = createHostProjectMediaContext({
    canonicalWorkspaceDir: project, metaDir: path.join(root, "meta"),
    project: { projectId: "slot-fixture" },
  });
  const manifest = async () => AssetsManifestSchema.parse(JSON.parse(await readFile(path.join(project, "src/assets.manifest.json"), "utf8")));
  const ctx = { store, canonicalWorkspaceDir: project, engine: createStudioEngineAdapter(engine) };
  const adopt = async (slotId: string, bytes: Buffer) => {
    const declaredSlot = (await manifest()).slots.find(slot => slot.slotId === slotId)!;
    const { sourceRev } = await store.snapshotSource(project);
    const target = await prepareVerifiedRasterSlotTarget({
      ctx,
      baselineSourceRev: sourceRev, slotId, declaredSlot, bytes,
    });
    await media.stageVerifiedAssetBytes(target.adoptedPath, bytes, { source: "user-upload" });
    const { applyVerifiedAssets } = await preparePromotedAssetSlotSync({
      ctx, baselineSourceRev: sourceRev, mediaContext: media,
      slots: [{ ...declaredSlot, adoptedHash: target.contentHash, adoptedPath: target.adoptedPath }],
    });
    await applyVerifiedAssets?.(project);
    return target;
  };
  return { root, project, store, media, manifest, adopt };
}
