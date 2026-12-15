import { expect, it } from "vitest";
import { assertSafeRelativePosixPath } from "./codec.js";
import { assertInflate3DModelsOutputPath } from "./glb-inflate.js";

it("accepts canonical runtime assets and normalizes a single tool-relative prefix", () => {
  for (const path of ["assets/models/hat.glb", "assets/props/ui.glb", "assets/ui.glb"]) {
    expect(assertInflate3DModelsOutputPath(path)).toBe(path);
    expect(assertInflate3DModelsOutputPath("./" + path)).toBe(path);
    expect(() => assertSafeRelativePosixPath("./" + path)).toThrow();
  }
});

it.each(["assets/model.gltf", "src/a.glb", "/assets/a.glb", "C:/assets/a.glb", "assets\\a.glb",
  "././assets/a.glb", "assets/./a.glb", "assets//a.glb", "./assets/../a.glb", "assets/%2e%2e/a.glb",
  "assets/.git/a.glb", "assets/.pressmake/a.glb", "art-source/a.glb", "assets/Art-Source/a.glb",
  "assets/con.glb", "assets/a.glb?x"])("rejects unsafe runtime destinations: %s", path => {
  expect(() => assertInflate3DModelsOutputPath(path)).toThrow();
});
