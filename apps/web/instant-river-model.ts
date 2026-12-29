import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { NodeIO } from "@gltf-transform/core";
import { EXTMeshoptCompression, KHRMeshQuantization } from "@gltf-transform/extensions";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { normalizePath, type Plugin } from "vite";

const model = fileURLToPath(new URL(
  "../../packages/engines/three-3d/templates/reedlight-post/assets/models/capybara.glb", import.meta.url,
));

// The Create portal permits same-origin scripts but no WebAssembly compilation.
// Decode the same sealed model at build time and keep it in the lazy river chunk.
export async function packRiverModel() {
  await MeshoptDecoder.ready;
  const io = new NodeIO()
    .registerExtensions([EXTMeshoptCompression, KHRMeshQuantization])
    .registerDependencies({ "meshopt.decoder": MeshoptDecoder });
  const doc = await io.read(model);
  doc.createExtension(EXTMeshoptCompression).dispose();
  return gzipSync(await io.writeBinary(doc), { level: 9 }).toString("base64");
}

export function instantRiverModel(): Plugin {
  return {
    name: "instant-river-model",
    enforce: "pre",
    async load(id) {
      if (id !== normalizePath(model) + "?inline") return;
      this.addWatchFile(model);
      return `export default "data:application/gzip;base64,${await packRiverModel()}"`;
    },
  };
}
