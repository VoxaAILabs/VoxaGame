import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { expect, it } from "vitest";
import { buildDeterministicZip, exportSealedArtifactToZip, extractZipEntries, verifyItchHtml5Zip } from "./zip-export.js";

const smart = { compression: "store-media-v1" } as const;

function legacyCrc32(bytes: Buffer) {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

it("writes the same unsigned CRC for empty, one-byte, binary and multi-chunk data", () => {
  for (const data of [Buffer.alloc(0), Buffer.of(0xff), Buffer.of(0, 255, 128, 1),
    Buffer.from(Uint8Array.from({ length: 131_091 }, (_, i) => i * 37))]) {
    const expected = legacyCrc32(data);
    let checksum = 0;
    for (let i = 0; i < data.length; i += 8192) checksum = crc32(data.subarray(i, i + 8192), checksum);
    expect(checksum).toBe(expected);
    const archive = buildDeterministicZip([{ path: "file.bin", data }]);
    expect(archive.readUInt32LE(14)).toBe(expected);
    expect(extractZipEntries(archive).get("file.bin")!.equals(data)).toBe(true);
  }
});

it("preserves pre-migration ZIP bytes by default", () => {
  const entries = [{ path: "x.webp", data: Buffer.from("123456789") }, { path: "index.html", data: Buffer.from("ok") }];
  const old = "UEsDBBQAAAgAAAAAIVxH3dx5AgAAAAIAAAAKAAAAaW5kZXguaHRtbG9rUEsDBBQAAAgAAAAAIVwmOfTLCQAAAAkAAAAGAAAAeC53ZWJwMTIzNDU2Nzg5" +
    "UEsBAhQDFAAACAAAAAAhXEfd3HkCAAAAAgAAAAoAAAAAAAAAAAAAAKSBAAAAAGluZGV4Lmh0bWxQSwECFAMUAAAIAAAAACFcJjn0ywkAAAAJAAAABgAAAAAAAAAAAAAApIEqAAAAeC53ZWJwUEsFBgAAAAACAAIAbAAAAFcAAAAAAA==";
  expect(buildDeterministicZip(entries).toString("base64")).toBe(old);
});

it("skips only the versioned media extensions and falls back to legacy near the byte limit", () => {
  for (const ext of ["webp", "PNG", "jpg", "jpeg", "avif", "mp3", "ogg", "mp4", "woff2", "glb", "webp.glb", "js", "json", "html"]) {
    const entries = [{ path: "image." + ext, data: Buffer.alloc(8192, 3) }];
    const legacy = buildDeterministicZip(entries);
    const fast = buildDeterministicZip(entries, smart);
    expect(legacy.readUInt16LE(8)).toBe(8);
    expect(fast.readUInt16LE(8)).toBe(["glb", "webp.glb", "js", "json", "html"].includes(ext) ? 8 : 0);
    for (const maxZipBytes of [legacy.length, fast.length + 1]) {
      expect(buildDeterministicZip(entries, { ...smart, maxZipBytes })).toEqual(legacy);
    }
    expect(() => buildDeterministicZip(entries, { ...smart, maxZipBytes: legacy.length - 1 })).toThrow(/maximum size/);
  }
});

it("exports verified mixed assets in deterministic order and detects modified files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-zip-media-"));
  try {
    const outDir = path.join(root, "sealed");
    await mkdir(outDir);
    const entries = [
      { path: "index.html", contentType: "text/html", data: Buffer.from('<img src="view.webp"><script src="game.js"></script>') },
      { path: "game.js", contentType: "text/javascript", data: Buffer.from("console.log(42)") },
      { path: "level.json", contentType: "application/json", data: Buffer.from('{"level":1}') },
      { path: "view.webp", contentType: "image/webp", data: Buffer.alloc(1024, 9) },
      { path: "car.glb", contentType: "model/gltf-binary", data: Buffer.alloc(8192, 4) },
    ];
    for (const entry of entries) await writeFile(path.join(outDir, entry.path), entry.data);
    const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
      schemaVersion: 1, engineId: "three-3d", entry: "index.html", servingProfile: "standard-static",
      totalBytes: entries.reduce((n, e) => n + e.data.length, 0),
      files: entries.map(({ path, contentType, data }) => ({ path, contentType, bytes: data.length, sha256Hex: sha256Hex(data) })),
    });
    const artifact = { manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, outDir, durationMs: 1, warnings: [] };
    const output = path.join(root, "export.zip");
    const result = await exportSealedArtifactToZip(artifact, output, smart);
    const zip = await readFile(output);
    expect(result.zipSha256Hex).toBe(sha256Hex(zip));
    expect(zip).toEqual(buildDeterministicZip([...entries].reverse(), smart));
    expect(zip.length).toBeGreaterThan(buildDeterministicZip(entries).length);
    expect(zip.readUInt16LE(8)).toBe(8); // car.glb sorts first.
    expect(verifyItchHtml5Zip(zip).referencedLocalAssets).toContain("view.webp");
    const restored = extractZipEntries(zip);
    for (const entry of entries) expect(restored.get(entry.path)!.equals(entry.data)).toBe(true);
    await writeFile(path.join(outDir, "view.webp"), Buffer.alloc(1024, 1));
    await expect(exportSealedArtifactToZip(artifact, output, smart)).rejects.toThrow(/SHA-256 mismatch for view.webp/);
    expect(await readFile(output)).toEqual(zip);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("still checks STORE payloads, paths and HTML references", () => {
  const media = { path: "test.webp", data: Buffer.alloc(512) };
  const zip = buildDeterministicZip([media], smart);
  zip[30 + media.path.length] = 1;
  expect(() => extractZipEntries(zip)).toThrow(/CRC-32/);
  expect(() => buildDeterministicZip([{ ...media, path: "../test.webp" }], smart)).toThrow();
  const html = { path: "index.html", data: Buffer.from('<img src="/test.webp">') };
  expect(() => verifyItchHtml5Zip(buildDeterministicZip([html, media], smart))).toThrow(/root-absolute/);
});
