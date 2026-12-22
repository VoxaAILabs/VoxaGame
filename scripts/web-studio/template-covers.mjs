// node scripts/web-studio/template-covers.mjs [local studio/portal staging directory]
// Local export only. No tenant bucket credentials or network access required.
import { mkdir, writeFile } from "node:fs/promises";
import { syncCovers } from "./sync-official-templates.mjs";
import { resolve } from "node:path";

const target = resolve(process.argv[2] ?? "apps/web/dist", "template-covers");
const entries = syncCovers(true);
const manifest = [];
await mkdir(target, { recursive: true });
for (const { templateId, templateVersion, engine, bytes, coverSha256 } of entries) {
  await writeFile(resolve(target, coverSha256 + ".webp"), bytes);
  manifest.push({
    templateId,
    templateVersion,
    engine,
    titleKey: templateId + ".title",
    descriptionKey: templateId + ".description",
    coverSha256,
    coverUrl: "/studio-assets/covers/" + coverSha256 + ".webp",
    available: true,
  });
}
await writeFile(resolve(target, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log("Verified and staged", manifest.length, "official covers in", target);
