import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as T from "three";
import { afterEach, expect, it, vi } from "vitest";
import { createCloth, fallbackPaddock, loadPaddock } from "../templates/citrus-circuit/src/paddock.js";
import { Three3DEngineAdapter } from "./adapter.js";

const template = fileURLToPath(new URL("../templates/citrus-circuit/", import.meta.url));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps every baked visual out of the first interactive transfer in a sealed build", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "citrus-manifest-"));
  try {
    const compiled = await new Three3DEngineAdapter().buildWithPlayManifest(template, out,
      { timeoutMs: 90_000 }, { releaseId: "citrus000101" });
    expect(compiled.validation.issues).toEqual([]);
    const pkg = compiled.playManifestPackage!;
    expect(pkg.budget).toMatchObject({ tier: "fast", highDetailTransferBytes: 12_958_118 });
    const files = pkg.manifest.files.filter(f => f.stage === "high_detail");
    expect(files.map(f => f.path).sort()).toEqual(
      ["karst.webp", "nap.webp", "occlusion.webp", "paddock.glb", "pinea.webp", "roan.webp"]
        .map(name => "assets/high-detail/" + name),
    );
    expect(files.reduce((total, file) => total + file.bytes, 0)).toBe(12_958_118);
    expect(await readFile(path.join(out, "index.html"), "utf8")).not.toMatch(/preload|high-detail/);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 100_000);

it("shares fallback geometry across four separately painted karts and releases each handle once", () => {
  const grid = fallbackPaddock();
  const owned = new Map<T.Material | T.BufferGeometry, number>();
  for (const driver of grid.drivers) {
    driver.group.traverse(node => {
      if (node instanceof T.Mesh) {
        owned.set(node.geometry, 0);
        owned.set(node.material, 0);
      }
    });
  }
  expect(new Set(grid.drivers.map(d => d.paint.color.getHex())).size).toBe(4);
  expect([...owned.keys()].filter(handle => handle instanceof T.BufferGeometry)).toHaveLength(3);
  for (const handle of owned.keys()) handle.addEventListener("dispose", () => owned.set(handle, owned.get(handle)! + 1));
  grid.dispose();
  expect(new Set(owned.values())).toEqual(new Set([1]));
});

it("aborts a stalled sibling on the first 404 and releases images decoded after rejection", async () => {
  const cloth = createCloth();
  const close = vi.fn();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const decode = vi.fn(async () => { await pending; return { close }; });
  vi.stubGlobal("createImageBitmap", decode);
  const aborted = vi.fn();
  vi.stubGlobal("fetch", async (url: string, { signal }: RequestInit) => {
    if (url.endsWith(".glb")) return new Promise((_, reject) => {
      signal!.addEventListener("abort", () => { aborted(); reject(signal!.reason); });
    });
    if (url.endsWith("nap.webp")) {
      await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(2));
      return new Response(null, { status: 404 });
    }
    return new Response("webp");
  });
  await expect(loadPaddock(new AbortController().signal, cloth)).rejects.toThrow("404");
  expect(aborted).toHaveBeenCalledOnce();
  release();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(2));
  cloth.dispose();
});

it("rolls back partial preparation if the last driver is missing from an otherwise valid Meshopt GLB", async () => {
  const cloth = createCloth();
  const bytes = await readFile(path.join(template, "assets/high-detail/paddock.glb"));
  const offset = bytes.indexOf("Pelt3");
  expect(offset).toBeGreaterThan(0);
  bytes.write("Lost3", offset);
  const close = vi.fn();
  vi.stubGlobal("createImageBitmap", async () => ({ close }));
  vi.stubGlobal("fetch", async (url: string) => new Response(url.endsWith(".glb") ? bytes : "webp"));
  const geometry = vi.spyOn(T.BufferGeometry.prototype, "dispose");
  const paint = vi.spyOn(T.MeshPhysicalMaterial.prototype, "dispose");
  await expect(loadPaddock(new AbortController().signal, cloth)).rejects.toThrow("Missing paddock mesh Pelt3");
  expect(geometry.mock.calls.length).toBeGreaterThan(40);
  expect(new Set(geometry.mock.contexts).size).toBe(geometry.mock.calls.length);
  expect(paint.mock.contexts.filter(m => m instanceof T.MeshPhysicalMaterial)).toHaveLength(4);
  expect(close).toHaveBeenCalledTimes(3);
  cloth.dispose();
});
