import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { Phaser2DEngineAdapter } from "./adapter.js";

it("builds and runs the staged contact reference through the phaser-2d adapter", async () => {
  const engine = new Phaser2DEngineAdapter();
  const doc = await readFile(path.join(engine.skillsDir(), "phaser-2d/references/live-growth-workflow.md"), "utf8");
  const sample = doc.match(/```ts\n([\s\S]*?)```/)?.[1];
  expect(sample).toBeTruthy();
  const dir = await mkdtemp(path.join(tmpdir(), "live-contact-"));
  try {
    const project = path.join(dir, "project"), out = path.join(dir, "out");
    await engine.scaffold(project, "blank", "Example");
    await writeFile(path.join(project, "src/main.ts"), sample + `
const root = {x: 20, y: 10, scaleX: -1, rotation: .2}, hand = {x: 8, y: 0, rotation: 0};
const tool = {x: 0, y: 0}, point = {x: 8, y: 4};
const motion = layerMotion(hand, [root], point, tool, [], point, 1);
motion.step(.45);
const held = anchorPoint2D(tool,point), target = anchorPoint2D(hand,point,[root]);
motion.step(.35);
const released = tool.x;
motion.step(.2);
export const proof = [Math.abs(held.x-target.x)<1e-9, Math.abs(held.y-target.y)<1e-9, tool.x===released];
motion.reset(); proof.push(tool.x===0 && hand.rotation===0);
`);
    const check = await engine.validate(project, { timeoutMs: 30_000 });
    expect(check.ok, JSON.stringify(check.issues)).toBe(true);
    await engine.build(project, out, { timeoutMs: 30_000 });
    const modulePath = path.join(dir, "example.mjs");
    await writeFile(modulePath, await readFile(path.join(out, "assets/main.js")));
    const { proof } = await import(pathToFileURL(modulePath).href);
    expect(proof).toEqual([true, true, true, true]);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
