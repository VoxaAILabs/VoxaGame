import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { canonicalJson, OFFICIAL_WEB_TEMPLATES, type WebFlagshipId } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { SourceManifestSchema, type SourceManifest } from "@pressmake/cloud-contract";

const flagships = Object.fromEntries(OFFICIAL_WEB_TEMPLATES.map(t => [t.templateId, t.engine])) as
  Record<WebFlagshipId, typeof OFFICIAL_WEB_TEMPLATES[number]["engine"]>;

export const catalog = {
  ...flagships,
  "blank-phaser-2d": "phaser-2d",
  "blank-three-3d": "three-3d",
} as const;

export function templateVersion(id: keyof typeof catalog) {
  if (id === "blank-phaser-2d") return "round-input-v1";
  if (id === "blank-three-3d") return "7a2fc94a";
  return OFFICIAL_WEB_TEMPLATES.find(t => t.templateId === id)!.templateVersion;
}

function usage(path: string): SourceManifest["files"][number]["usage"] {
  if (path === "studio.lock") return "lock";
  if (/\.(ts|js|html|css)$/.test(path)) return "code";
  if (path.endsWith(".json")) return "config";
  if (/\.(png|jpg|jpeg|webp)$/.test(path)) return "image";
  if (/\.(wav|mp3|ogg)$/.test(path)) return "audio";
  return path.endsWith(".glb") ? "model" : "data";
}

export async function scaffoldOfficial(id: keyof typeof catalog, dir: string) {
  const engine = catalog[id];
  const adapter = engine === "phaser-2d" ? new Phaser2DEngineAdapter() : new Three3DEngineAdapter();
  await adapter.scaffold(dir, id.startsWith("blank-") ? "blank" : id, id.replaceAll("-", " "));
  const runtimeVersion = adapter.runtimePackVersion;
  const lock = canonicalJson({ engine, runtimeVersion, compiler: adapter.compilerVersion });
  await writeFile(join(dir, "studio.lock"), lock, { flag: "wx" });
  const files = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name)
      .slice(dir.length + 1)
      .replaceAll("\\", "/");
    const bytes = await readFile(join(dir, path));
    files.push({ path, usage: usage(path), digest: sha256Hex(bytes), bytes: bytes.length });
  }
  files.sort((x, y) => (x.path < y.path ? -1 : 1));
  return SourceManifestSchema.parse({
    schemaVersion: 1,
    engine,
    engineVersion: adapter.compilerVersion,
    runtimeVersion,
    dependencyLock: sha256Hex(lock),
    files,
  });
}

// Export a deployable, immutable R2 tree. Only the release operator uploads it.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw Error("Specify an empty catalog output directory");
  for (const id of Object.keys(catalog) as (keyof typeof catalog)[]) {
    const root = join(process.argv[2], "studio/templates", id, templateVersion(id));
    const tmp = await mkdtemp(join(tmpdir(), "studio-catalog-"));
    try {
      if (!await mkdir(root, { recursive: true })) throw Error("Catalog version already exists: " + root);
      const m = await scaffoldOfficial(id, tmp);
      await mkdir(join(root, "cas"), { recursive: true });
      await mkdir(join(root, "manifest"), { recursive: true });
      for (const f of m.files) await writeFile(join(root, "cas", f.digest), await readFile(join(tmp, f.path)));
      const json = canonicalJson(m);
      const hash = sha256Hex(json);
      await writeFile(join(root, "manifest", hash), json);
      await writeFile(join(root, "root"), hash, { flag: "wx" });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}
