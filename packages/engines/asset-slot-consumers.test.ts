import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { captureBuildSource } from "../protocol/src/node-hash.js";
import { runtimeConsumerGraphHash } from "../protocol/src/node/asset-slot-capture.js";
import { readTemplateAssetConsumers } from "../protocol/src/node/template-asset-consumer.js";

it("pins the current Phaser texture consumers separately from historical distribution graphs", async () => {
  const templates = fileURLToPath(new URL("./phaser-2d/templates", import.meta.url));
  const rules = await readTemplateAssetConsumers(templates);
  expect(rules.some(r => r.template === "pixel-dash" && r.slotId === "hero-fox" && r.distribution)).toBe(true);
  for (const { template, slotId, distribution } of rules) {
    if (!distribution) continue;
    const { entries } = await captureBuildSource(path.join(templates, template), () => undefined);
    const graph = await runtimeConsumerGraphHash(entries);
    expect(graph, `Review ${template}/${slotId} texture references before updating asset-slot-consumers.json`)
      .toBe(distribution.graph);
    expect(distribution.previousGraphs ?? []).not.toContain(graph);
  }
});
