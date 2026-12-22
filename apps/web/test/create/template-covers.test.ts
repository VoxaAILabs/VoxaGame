import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { updatePins } from "../../../../scripts/web-studio/sync-official-templates.mjs";
import { WEB_FLAGSHIP_TEMPLATES } from "@pressmake/protocol";
import { expect, it } from "vitest";
import { localizedTemplate, OFFICIAL_STUDIO_TEMPLATES, templateCovers } from "../../src/create/templates.js";

it("binds the eight versioned cards and reviewed 16:9 covers including Breakwater, Aegis of Glory, and Open-World Racing", async () => {
  expect(OFFICIAL_STUDIO_TEMPLATES.map(t => t.templateId)).toEqual(WEB_FLAGSHIP_TEMPLATES);
  for (const { templateVersion } of OFFICIAL_STUDIO_TEMPLATES) {
    expect(templateVersion).toMatch(/^[a-z0-9][a-z0-9-]+$/);
  }
  expect(Object.keys(templateCovers).sort()).toEqual([...WEB_FLAGSHIP_TEMPLATES].sort());
  for (const [id, expectedZh] of [
    ["breakwater-ops", "断潮行动"],
    ["runespire-vale", "圣符峡谷"],
    ["open-world-racing", "开放世界赛车"],
  ] as const) {
    const card = OFFICIAL_STUDIO_TEMPLATES.find(t => t.templateId === id)!;
    expect(localizedTemplate(card, "zh-CN")).toMatchObject({ title: expectedZh, engine: "three-3d" });
    const file = new URL(`../../../workbench/src/rail-templates-craft/covers/tpl-${id}.webp`, import.meta.url);
    const bytes = await readFile(file);
    const format = bytes.toString("ascii", 12, 16);
    expect(bytes.toString("ascii", 8, 12)).toBe("WEBP");
    expect(["VP8 ", "VP8X"]).toContain(format);
    const width = format === "VP8X" ? bytes.readUIntLE(24, 3) + 1 : bytes.readUInt16LE(26) & 0x3fff;
    const height = format === "VP8X" ? bytes.readUIntLE(27, 3) + 1 : bytes.readUInt16LE(28) & 0x3fff;
    expect([width, height]).toEqual([1280, 720]);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(templateCovers[card.templateId]);
  }
});

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const sync = "scripts/web-studio/sync-official-templates.mjs";

it("checks all real covers and rejects drift without writing, then repairs it idempotently", async () => {
  execFileSync(process.execPath, [join(root, sync), "--check"]);
  const dir = await mkdtemp(join(tmpdir(), "voxa-sync-"));
  try {
    const registry = "packages/protocol/src/official-templates.ts";
    const manifest = "packages/cloud-contract/src/official-cover-hashes.ts";
    const cover = "apps/workbench/src/rail-templates-craft/covers/tpl-breakwater-ops.webp";
    for (const path of [sync, registry, manifest, cover]) await mkdir(dirname(join(dir, path)), { recursive: true });
    for (const path of [sync, cover]) await copyFile(join(root, path), join(dir, path));
    await writeFile(join(dir, registry), `
      export const FEATURED_WEB_TEMPLATES = [{ templateId: "breakwater-ops" }];
      export const templateCoverFile = id => "tpl-" + id + ".webp";
    `);
    const file = join(dir, manifest);
    await writeFile(file, "stale");
    const run = (...args: string[]) => spawnSync(process.execPath, [sync, ...args], { cwd: dir, encoding: "utf8" });
    const failed = run("--check");
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("Stale");
    expect(await readFile(file, "utf8")).toBe("stale");
    expect(run().status).toBe(0);
    const output = await readFile(file, "utf8");
    expect(output).toContain(templateCovers["breakwater-ops"]);
    expect(run("--check").status).toBe(0);
    expect(run().status).toBe(0);
    expect(await readFile(file, "utf8")).toBe(output);
    await writeFile(join(dir, cover), "invalid".repeat(20));
    expect(run().status).toBe(1);
    expect(await readFile(file, "utf8")).toBe(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("retains superseded and retired plans and refuses conflicting digest assignments", () => {
  const a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64);
  const previous = { current: { game: a, retired: b }, historical: {} };
  const next = updatePins(previous, { game: c });
  expect(next).toEqual({ current: { game: c }, historical: { [a]: "game", [b]: "retired" } });
  expect(updatePins(next, next.current)).toEqual(next);
  expect(() => updatePins(next, { game: b })).toThrow("conflicting seal");
  expect(() => updatePins(next, { game: c, other: c })).toThrow("conflicting seal");
});
