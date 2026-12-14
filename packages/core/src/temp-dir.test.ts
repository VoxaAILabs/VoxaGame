import { statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildBlenderChildEnv,
  discoverBlenderCli,
  probeBlenderGltfExporter,
} from "./blender-tools.js";
import { resolveVerifiedTempDir, sanitizeProcessTempEnv } from "./temp-dir.js";

function withBrokenTempEnv<T>(run: (brokenDir: string) => Promise<T> | T): Promise<T> {
  const prevTmpDir = process.env.TMPDIR;
  const prevTemp = process.env.TEMP;
  const prevTmp = process.env.TMP;
  const brokenDir = path.join(
    process.platform === "win32" ? "C:\\NonexistentVoxaTmp" : "/tmp",
    `nonexistent-voxa-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  process.env.TMPDIR = brokenDir;
  process.env.TEMP = brokenDir;
  process.env.TMP = brokenDir;
  return Promise.resolve()
    .then(() => run(brokenDir))
    .finally(() => {
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
      if (prevTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = prevTemp;
      if (prevTmp === undefined) delete process.env.TMP;
      else process.env.TMP = prevTmp;
    });
}

describe("temp-dir resilience — self-healing broken TMPDIR for Blender & core tools", () => {
  it("resolves a real writable temp dir and heals synthetic env when TMPDIR/TEMP/TMP point to a nonexistent directory", async () => {
    await withBrokenTempEnv((brokenDir) => {
      expect(os.tmpdir()).toContain(path.basename(brokenDir));

      const verified = resolveVerifiedTempDir();
      expect(verified).not.toBe(brokenDir);
      expect(statSync(verified).isDirectory()).toBe(true);

      const syntheticEnv: NodeJS.ProcessEnv = {
        TMPDIR: brokenDir,
        TEMP: brokenDir,
        TMP: brokenDir,
      };
      const healed = sanitizeProcessTempEnv(syntheticEnv);
      expect(healed).not.toBe(brokenDir);
      expect(statSync(healed).isDirectory()).toBe(true);
      expect(syntheticEnv.TMPDIR).toBe(healed);
      expect(syntheticEnv.TEMP).toBe(healed);
      expect(syntheticEnv.TMP).toBe(healed);
    });
  });

  it("self-heals buildBlenderChildEnv, discoverBlenderCli, and probeBlenderGltfExporter under broken TMPDIR with zero ENOENT", async () => {
    const scriptRoot = await mkdtemp(path.join(resolveVerifiedTempDir(), "pm-broken-tmp-blender-"));
    const fakeBlenderScript = path.join(scriptRoot, "fake-blender.mjs");
    await writeFile(
      fakeBlenderScript,
      `
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("Blender 4.3.2");
  process.exit(0);
}
if (args.includes("--python-expr")) {
  console.log('PM_GLTF_PROBE_JSON:' + JSON.stringify({ available: true, exporterVersion: "4.3.0" }));
  process.exit(0);
}
process.exit(1);
`,
      "utf8",
    );

    const prevApiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-test-must-stay-scrubbed";
    try {
      await withBrokenTempEnv(async (brokenDir) => {
        const childEnv = buildBlenderChildEnv();
        expect(childEnv.OPENAI_API_KEY).toBeUndefined();
        const childTmp = process.platform === "win32" ? childEnv.TEMP : childEnv.TMPDIR;
        expect(childTmp).toBeTruthy();
        expect(childTmp).not.toBe(brokenDir);
        expect(statSync(childTmp!).isDirectory()).toBe(true);

        const discovered = await discoverBlenderCli({
          spawnSpec: { command: process.execPath, args: [fakeBlenderScript] },
        });
        expect(discovered.found).toBe(true);
        expect(discovered.compatible).toBe(true);
        expect(discovered.version).toBe("4.3.2");
        expect(discovered.diagnostic).toBeNull();

        const probe = await probeBlenderGltfExporter({
          executablePath: process.execPath,
          spawnSpec: { command: process.execPath, args: [fakeBlenderScript] },
        });
        expect(probe.available).toBe(true);
        expect(probe.exporterVersion).toBe("4.3.0");
      });
    } finally {
      if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevApiKey;
      await rm(scriptRoot, { recursive: true, force: true }).catch(() => {});
    }
  });
});
