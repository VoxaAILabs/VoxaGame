import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { WEB_FLAGSHIP_TEMPLATES } from "@pressmake/protocol";
import { expect, it } from "vitest";
import { localizedTemplate, OFFICIAL_STUDIO_TEMPLATES, templateCovers } from "../../src/create/templates.js";

it("binds the eight versioned cards and reviewed 16:9 covers including Breakwater, Aegis of Glory, and Open-World Racing", async () => {
  expect(OFFICIAL_STUDIO_TEMPLATES.map(t => t.templateId)).toEqual(WEB_FLAGSHIP_TEMPLATES);
  for (const {templateId, templateVersion} of OFFICIAL_STUDIO_TEMPLATES) {
    expect(templateVersion).toBe(
      templateId === "breakwater-ops" ? "wave-c2-v2" : "wave-c2-v1",
    );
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
