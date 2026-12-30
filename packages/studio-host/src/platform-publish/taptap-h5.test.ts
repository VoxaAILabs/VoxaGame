import { crc32 } from "node:zlib";
import { decodePngRgba, encodePngRgba } from "@pressmake/core";
import type { PlatformConfig, PlatformImage } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { expect, it } from "vitest";
import { extractZipEntries, verifyItchHtml5Zip } from "../zip-export.js";
import type { PlatformAdapterInput } from "./adapter.js";
import { tapTapH5Adapter as adapter } from "./taptap-h5.js";
import { checkedPaths, platformFileHashes, platformFilesHash } from "./verified-entries.js";

function sample(config: PlatformConfig = {}): PlatformAdapterInput {
  return {
    revision: 7, artifactDigestHex: "d".repeat(64), signal: new AbortController().signal,
    engineId: "three-3d", entry: "index.html", config: { title: "A Game", ...config },
    entries: new Map([
      ["index.html", Buffer.from('<script type="module" src="./assets/main.js"></script>')],
      ["assets/main.js", Buffer.from("document.title = 'Hello'")],
    ]),
  };
}
function image(png: Buffer): PlatformImage {
  return { pngBase64: png.toString("base64"), sha256Hex: sha256Hex(png), revision: 7, rightsConfirmed: true };
}
function png(width = 2, height = 2) {
  return encodePngRgba({ width, height, rgba: Buffer.alloc(width * height * 4, 234) });
}

it("makes byte-identical ZIPs and sorted manifests independent of input order", async () => {
  const input = sample();
  const { files, issues } = await adapter.materialize(input);
  const other = await adapter.materialize({ ...input, entries: new Map([...input.entries].reverse()) });
  const zip = files.get("game.zip")!;
  expect(zip.equals(other.files.get("game.zip")!)).toBe(true);
  expect(sha256Hex(zip)).toBe(sha256Hex(other.files.get("game.zip")!));
  expect(platformFilesHash(files)).toBe(platformFilesHash(other.files));
  expect(verifyItchHtml5Zip(zip)).toMatchObject({ entry: "index.html", referencedLocalAssets: ["assets/main.js"] });
  expect(extractZipEntries(zip)).toEqual(input.entries);
  expect([...files.keys()].sort()).toEqual(["game.zip", "report.json", "store/metadata.json", "taptap-manifest.json"]);
  expect(issues.some(i => i.blocks.includes("export"))).toBe(false);
  expect(issues.map(i => i.code)).toContain("COVER_MISSING");
  const manifest = JSON.parse(files.get("taptap-manifest.json")!.toString());
  expect(manifest).toMatchObject({
    schema: "voxa.taptap-h5/1", target: adapter.id, revision: 7, entry: "index.html",
    artifactDigestHex: input.artifactDigestHex, zipSha256: sha256Hex(zip),
  });
  const siblings = new Map(files);
  siblings.delete("taptap-manifest.json");
  expect(manifest.files).toEqual(platformFileHashes(siblings));
  expect(await adapter.verify(input, files)).toEqual([]);
});

it("decodes selected assets, strips EXIF and keeps private selections outside the game", async () => {
  const source = png();
  const chunk = Buffer.from("eXIfprivate location");
  const exif = Buffer.alloc(8 + chunk.length);
  exif.writeUInt32BE(chunk.length - 4);
  chunk.copy(exif, 4);
  exif.writeUInt32BE(crc32(chunk), exif.length - 4);
  const cover = image(Buffer.concat([source.subarray(0, 33), exif, source.subarray(33)]));
  const input = sample({ cover, icon: image(png()), screens: [image(png(3))], appId: "game123", orientation: "portrait" });
  const { files } = await adapter.materialize(input);
  expect(files.get("store/cover.png")!.includes("private location")).toBe(false);
  expect(decodePngRgba(files.get("store/cover.png")!)).toEqual(decodePngRgba(source));
  expect(decodePngRgba(files.get("store/screens/01.png")!).width).toBe(3);
  expect(files.has("store/icon.png")).toBe(true);
  expect(files.get("report.json")!.toString()).not.toMatch(/game123|A Game|base64|file:|\/Users\//);
  expect(extractZipEntries(files.get("game.zip")!)).toEqual(input.entries);
  for (const name of ["store/cover.png", "game.zip", "store/metadata.json", "report.json"]) {
    const changed = new Map(files);
    changed.set(name, name === "store/cover.png" ? png(3) : Buffer.from("changed"));
    await expect(async () => adapter.verify(input, changed)).rejects.toThrow("VERIFICATION_FAILED");
  }
});

it("rejects substituted, stale, malformed, oversized or non-square icon bytes", async () => {
  const oversized = png();
  oversized.writeUInt32BE(4097, 16);
  oversized.writeUInt32BE(crc32(oversized.subarray(12, 29)), 29);
  for (const config of [
    { cover: { ...image(png()), sha256Hex: "b".repeat(64) } }, { cover: { ...image(png()), revision: 5 } },
    { cover: image(Buffer.alloc(30)) }, { icon: image(png(1)) }, { screens: [image(oversized)] },
  ]) await expect(async () => adapter.plan(sample(config))).rejects.toThrow(/STALE_TARGET|SECURITY_ERROR/);
});

it.each([
  ["A.js", "a.js"], ["Assets/a", "assets/b"], ["a", "a"], ["A/file", "A"],
  ["\u00e9.js", "e\u0301.js"], ["../a"], ["a\\b"], ["a/%2e%2e/a"], ["/tmp/x"], ["a/../x"], ["C:/x"],
  ["dir/game.js.map"], ["project.private.config.json"], [".idea/config"], ["debug.key"], ["id_rsa"],
  ["build.js"], ["package.json"], ["deploy.sh"],
])("rejects unsafe file layouts starting with %s", (...names) => {
  expect(() => checkedPaths(names)).toThrow("SECURITY_ERROR");
});

it("rejects secrets and local paths in both game code and store metadata", async () => {
  for (const text of [
    "-----BEGIN PRIVATE KEY-----", "ghp_" + "a".repeat(36), 'clientSecret="example"', "token=" + "A".repeat(20),
    "/Users/example/Documents/project", "file:///tmp/build", "C:\\Users\\example", "//# sourceMappingURL=app.map",
  ]) {
    const input = sample();
    const entries = new Map(input.entries).set("assets/main.js", Buffer.from(text));
    await expect(async () => adapter.materialize({ ...input, entries })).rejects.toThrow("SECURITY_ERROR");
    await expect(async () => adapter.materialize(sample({ description: text }))).rejects.toThrow("SECURITY_ERROR");
  }
});

it("requires root index and self-contained relative references", async () => {
  for (const ref of ["/assets/main.js", "https://example.org/a", "./assets/Main.js", "../asset.js"]) {
    const input = sample();
    const entries = new Map(input.entries).set("index.html", Buffer.from('<script src="' + ref + '"></script>'));
    const plan = await adapter.plan({ ...input, entries });
    expect(plan.issues.some(i => i.blocks.includes("export"))).toBe(true);
  }
  expect((await adapter.plan({ ...sample(), entry: "other.html" })).issues[0]!.code).toBe("INVALID_H5");
  expect(adapter.supports("godot-4")).toBe(false);
  await expect(async () => adapter.plan({ ...sample(), signal: AbortSignal.abort(new Error("stop")) })).rejects.toThrow("stop");
});
