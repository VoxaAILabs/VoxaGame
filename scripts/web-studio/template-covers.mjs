// node scripts/web-studio/template-covers.mjs [local studio/portal staging directory]
// Local export only. No tenant bucket credentials or network access required.
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const target = resolve(process.argv[2] ?? "apps/web/dist", "template-covers");
const read = (path) => readFile(new URL("../../" + path, import.meta.url));
const shell = (await read("apps/pressmake-cloud/src/web/shell.ts")).toString();
const catalog = (await read("apps/web/src/create/templates.ts")).toString();
const entries = [
  "breakwater-ops",
  "open-world-racing",
  "runespire-vale",
  "brasswind-skyport",
  "atelier-chronometer",
  "reedlight-post",
  "gate-rush",
  "pixel-dash",
];
const manifest = [];
for (const templateId of entries) {
  const path = [
    "brasswind-skyport",
    "atelier-chronometer",
    "breakwater-ops",
    "runespire-vale",
    "open-world-racing",
  ].includes(templateId)
    ? "apps/workbench/src/rail-templates-craft/covers/tpl-"
    : "website/assets/covers/";
  const bytes = await read(path + templateId + ".webp");
  const format = bytes.toString("ascii", 12, 16);
  const width = format === "VP8X" ? bytes.readUIntLE(24, 3) + 1 : bytes.readUInt16LE(26) & 0x3fff;
  const height = format === "VP8X" ? bytes.readUIntLE(27, 3) + 1 : bytes.readUInt16LE(28) & 0x3fff;
  const coverSha256 = createHash("sha256").update(bytes).digest("hex");
  if (
    !["VP8 ", "VP8X"].includes(format) || width !== 1280 || height !== 720 ||
    !shell.includes(coverSha256) ||
    !catalog.includes(JSON.stringify(templateId) + ": " + JSON.stringify(coverSha256)) ||
    bytes.toString("ascii", 8, 12) !== "WEBP"
  )
    throw Error("Unverified cover for " + templateId);
  await mkdir(target, { recursive: true });
  await writeFile(resolve(target, coverSha256 + ".webp"), bytes);
  manifest.push({
    templateId,
    templateVersion: templateId === "breakwater-ops" ? "wave-c2-v2" : "wave-c2-v1",
    engine: ["pixel-dash", "gate-rush"].includes(templateId) ? "phaser-2d" : "three-3d",
    titleKey: templateId + ".title",
    descriptionKey: templateId + ".description",
    coverSha256,
    coverUrl: "/studio-assets/covers/" + coverSha256 + ".webp",
    available: true,
  });
}
await writeFile(resolve(target, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log("Verified and staged", manifest.length, "official covers in", target);
