import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { WEB_FLAGSHIP_TEMPLATES } from "@pressmake/protocol";
import { expect, it } from "vitest";
import { localizedTemplate, OFFICIAL_STUDIO_TEMPLATES, templateCovers } from "../../src/create/templates.js";

it("binds the seven versioned cards and the 16:9 Operation Breakwater cover to reviewed files", async () => {
  expect(OFFICIAL_STUDIO_TEMPLATES.map(t => t.templateId)).toEqual(WEB_FLAGSHIP_TEMPLATES);
  for (const {templateId, templateVersion} of OFFICIAL_STUDIO_TEMPLATES) {
    expect(templateVersion).toBe(
      templateId === "toy-warehouse-night-race" || templateId === "breakwater-ops" ? "wave-c2-v2" : "wave-c2-v1",
    );
  }
  expect(Object.keys(templateCovers).sort()).toEqual([...WEB_FLAGSHIP_TEMPLATES].sort());
  const card = OFFICIAL_STUDIO_TEMPLATES.find(t => t.templateId === "breakwater-ops")!;
  expect(localizedTemplate(card, "zh-CN")).toMatchObject({ title: "断潮行动", engine: "three-3d" });
  const file = new URL("../../../workbench/src/rail-templates-craft/covers/tpl-breakwater-ops.webp", import.meta.url);
  const bytes = await readFile(file);
  expect(bytes.toString("ascii", 8, 16)).toBe("WEBPVP8 ");
  expect([bytes.readUInt16LE(26), bytes.readUInt16LE(28)]).toEqual([1280, 720]);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(templateCovers[card.templateId]);
});
