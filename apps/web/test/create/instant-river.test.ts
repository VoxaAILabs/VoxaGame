import { gunzipSync } from "node:zlib";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { expect, it } from "vitest";
import { packRiverModel } from "../../instant-river-model.js";

it("loads the instant river crew and grip pivots without a browser WASM decoder", async () => {
  const bytes = gunzipSync(Buffer.from(await packRiverModel(), "base64"));
  const { scene } = await new GLTFLoader().parseAsync(Uint8Array.from(bytes).buffer, "");
  for (const name of ["Pelt", "Coat", "EarL", "EarR", "Badge", "Crown", "Dispatch", "Mitt"]) {
    expect(scene.getObjectByName(name), name).toBeDefined();
  }
  expect(scene.getObjectByName("Mitt")!.position.toArray()).toEqual([0, 0, 0]);
});
