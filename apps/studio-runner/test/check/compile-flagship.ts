import { join } from "node:path";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";

// Keep digest refresh and independent pin verification on identical build inputs.
export async function compileFlagship(dir: string, id: string, engine: "phaser-2d" | "three-3d") {
  const adapter = engine === "phaser-2d" ? new Phaser2DEngineAdapter() : new Three3DEngineAdapter();
  const src = join(dir, "src");
  await adapter.scaffold(src, id, id.replaceAll("-", " "));
  return adapter.buildWithPlayManifest(
    src,
    join(dir, "out"),
    { timeoutMs: 60000 },
    {
      projectId: id,
      releaseId: "release00001",
      designConstraintsPath: join(src, "design-constraints.json"),
    },
  );
}
