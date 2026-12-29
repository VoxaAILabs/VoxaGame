import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DesignConstraintsSchema } from "@pressmake/protocol";
import { computeTrackedSourceDigest, listTrackedSourceFiles } from "@pressmake/protocol/node";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Godot4EngineAdapter, probeGodotEnvironment } from "./adapter.js";
import { exportGodotDesktop } from "./native-export.js";
import { copyWorkspaceNoSymlinks, exportGodotWeb, prepareGodotExportCopy, runGodotProcess } from "./runner.js";

const godot = await probeGodotEnvironment(process.env.PRESSMAKE_GODOT_BIN);
const adapter = new Godot4EngineAdapter(godot.executablePath ? { godotPath: godot.executablePath } : undefined);
const metadata = "design-constraints.json";
const nested = "data/design-constraints.json";
const privateFields = {
  creatorRequest: "PRIVATE_RAW_REQUEST_6c7b",
  coreFantasy: "PRIVATE_CORE_FANTASY_25fa",
  firstPlayablePrompt: "PRIVATE_EXPANDED_PROMPT_4b81",
};
let root: string;
let source: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "pm-godot-pack-")));
  source = path.join(root, "source");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function fixture(withMetadata: boolean) {
  await adapter.scaffold(source, "blank", "Pack test");
  const file = path.join(source, metadata);
  const design = DesignConstraintsSchema.parse({ ...JSON.parse(await readFile(file, "utf8")), ...privateFields });
  const original = Buffer.from(JSON.stringify(design, null, 2) + "\n");
  if (withMetadata) await writeFile(file, original);
  else await rm(file);
  await mkdir(path.join(source, "data"));
  await writeFile(path.join(source, nested), '{"route":"NESTED_RUNTIME_758a"}');
  await writeFile(path.join(source, "src/level.json"), '{"level":"RUNTIME_LEVEL_456c"}');

  const config = path.join(source, "export_presets.cfg");
  const preset = (await readFile(config, "utf8"))
    .replace(/^include_filter=.*$/m, 'include_filter="design-constraints.json, res://design-constraints.json, data/*.json, *.json"')
    .replace(/^exclude_filter=.*$/m, 'exclude_filter="*.psd"');
  await writeFile(config, preset);
  const sourceRev = await computeTrackedSourceDigest(source);
  return {
    original,
    sourceRev,
    async assertIntact() {
      if (withMetadata) expect(await readFile(file)).toEqual(original);
      else await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(config, "utf8")).toBe(preset);
      expect(await computeTrackedSourceDigest(source)).toBe(sourceRev);
    },
  };
}

const runtimeFiles = [nested, "src/level.json", "src/config.json", "src/assets.manifest.json"];

async function assertRuntimePack(pack: Buffer) {
  expect(pack.toString("ascii", 0, 4)).toBe("GDPC");
  for (const value of Object.values(privateFields)) expect(pack.includes(value)).toBe(false);
  // The nested path legitimately contains the same basename in the pack directory.
  expect(pack.toString("latin1").replaceAll(nested, "")).not.toContain(metadata);
  for (const file of runtimeFiles) {
    expect(pack.includes(file), file).toBe(true);
    expect(pack.includes(await readFile(path.join(source, file))), file).toBe(true);
  }
}

it.each([true, false])("prepares only the export copy (root metadata present: %s)", async present => {
  const project = await fixture(present);
  const copy = path.join(root, "copy");
  await copyWorkspaceNoSymlinks(source, copy);
  await writeFile(path.join(copy, "test.gd"), [
    "extends Node",
    '# FileAccess.open("res://design-constraints.json", FileAccess.READ)',
    'const DATA = "res://data/design-constraints.json"',
  ].join("\n"));
  const before = await listTrackedSourceFiles(copy);
  expect(await prepareGodotExportCopy(copy)).toEqual([]);
  expect(await listTrackedSourceFiles(copy)).toEqual(before.filter(file => file !== metadata));
  for (const file of [...runtimeFiles, "export_presets.cfg"]) {
    expect(await readFile(path.join(copy, file))).toEqual(await readFile(path.join(source, file)));
  }
  await project.assertIntact();
});

it("diagnoses explicit GDScript dependencies before starting Godot", async () => {
  await fixture(true);
  await writeFile(path.join(source, "reader.gd"),
    "extends Node\nconst DATA = 'res://design-constraints.json'\n");
  await expect(exportGodotWeb("unused", source, path.join(root, "out")))
    .rejects.toThrow(/reader\.gd: res:\/\/design-constraints\.json.*runtime JSON/);
});

it.skipIf(!godot.available).each([true, false])(
  "keeps runtime JSON in the sealed Web ZIP (root metadata present: %s)", async present => {
    const { buildDeterministicZip, exportSealedArtifactToZip, extractZipEntries } =
      await import("../../../studio-host/src/zip-export.js");
    const project = await fixture(present);
    const artifact = await adapter.build(source, path.join(root, "web"), { timeoutMs: 90_000 });
    expect(artifact.builtFromSourceRev).toBe(project.sourceRev);
    const zip = await exportSealedArtifactToZip(artifact, path.join(root, "web.zip"));
    const entries = extractZipEntries(await readFile(zip.outZipPath));
    expect(entries.has(metadata)).toBe(false);
    const pack = entries.get("index.pck")!;
    expect(pack).toEqual(await readFile(path.join(artifact.outDir, "index.pck")));
    await assertRuntimePack(pack);
    await project.assertIntact();

    const files = await listTrackedSourceFiles(source);
    const sourceZip = buildDeterministicZip(await Promise.all(files.map(async file => ({
      path: file, data: await readFile(path.join(source, file)),
    }))));
    expect(extractZipEntries(sourceZip).get(metadata)).toEqual(present ? project.original : undefined);
  }, 120_000,
);

it.skipIf(!godot.executablePath || godot.problem !== null).each([true, false])(
  "keeps runtime JSON in the Windows Desktop pack (root metadata present: %s)", async present => {
    const project = await fixture(present);
    // Only the release preflight needs this placeholder. Godot --export-pack uses no EXE template.
    const templatesFolder = path.join(root, "templates");
    await mkdir(templatesFolder);
    await writeFile(path.join(templatesFolder, "windows_release_x86_64.exe"), "unused");
    const result = await exportGodotDesktop({
      platform: "Windows Desktop",
      sourceDir: source,
      outDir: path.join(root, "desktop"),
      executable: godot.executablePath!,
      godotVersion: godot.version!,
      expectedSourceRev: project.sourceRev,
      templatesFolder,
      runProcessImpl: async (executable, args, opts) => {
        await expect(readFile(path.join(opts!.cwd!, metadata))).rejects.toMatchObject({ code: "ENOENT" });
        if (args.includes("--import")) return runGodotProcess(executable, args, opts);
        // Keep the real desktop staging, preset and sandbox. Request the resource pack alone.
        expect(args.at(-3)).toBe("--export-release");
        const output = args.at(-1)!;
        const pack = output + ".pck";
        const res = await runGodotProcess(executable, [...args.slice(0, -3), "--export-pack", args.at(-2)!, pack], opts);
        if (res.exitCode === 0 && !res.errors.length) await rename(pack, output);
        return res;
      },
    });
    expect(result.builtFromSourceRev).toBe(project.sourceRev);
    await assertRuntimePack(await readFile(result.artifactPath));
    await project.assertIntact();
  }, 120_000,
);
