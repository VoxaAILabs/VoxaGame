import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { Three3DEngineAdapter } from "./adapter.js";

it("builds and runs the staged contact reference through the three-3d adapter", async () => {
  const engine = new Three3DEngineAdapter();
  const doc = await readFile(path.join(engine.skillsDir(), "three-3d-creator/references/live-growth-workflow.md"), "utf8");
  const sample = doc.match(/```ts\n([\s\S]*?)```/)?.[1];
  expect(sample).toBeTruthy();
  const dir = await mkdtemp(path.join(tmpdir(), "live-contact-"));
  try {
    const project = path.join(dir, "project"), out = path.join(dir, "out");
    await engine.scaffold(project, "blank", "Example");
    await writeFile(path.join(project, "src/main.ts"), sample + `
const ac = new AbortController();
const branch = flex(new T.Matrix4(), world => .37 - world.z, woven(32, [1, .8], 6, .001), ac.signal);
if (!branch.angles) throw Error("expected a clear starting pose");
branch.chain.apply(branch.angles);
const gap = branch.clearance();
const skinReady = await branch.ready;
const hasSkinNormal = !!branch.rig.mesh.material.normalMap;
const shell = section(.01, woven(32, [1, .8], 6, .001), ac.signal);
const a = new T.Group(), b = new T.Group(), tip = new T.Group(), payload = new T.Group();
a.add(b); b.add(tip); b.position.x = tip.position.x = 1;
const contact = bind(payload, a, b, tip);
const target = new T.Group(); target.position.set(1, 1, 0);
const lock = contact.support(target, new T.Vector3(), new T.Vector3(0, 1, 0), [0, 2]);
payload.position.copy(target.position);
const hold = contact.transfer(tip, { maxGapWorld: .001, maxAngle: .01 });
const padCheck = contact.inspectPad(branch.rig.mesh, new T.Box3(new T.Vector3(-2, -2, -2), new T.Vector3(2, 2, 2)), branch.range);
target.position.set(12, 1, 0);
const miss = contact.transfer(target, { maxGapWorld: .001, maxAngle: .01 });
export const proof = [await shell.ready, !!shell.mesh.material.normalMap, skinReady, hasSkinNormal,
  lock.reachable, hold.accepted, miss.accepted, contact.follow(), gap >= 0 && gap < .001, (padCheck?.overlaps ?? 0) > 0];
branch.chain.reset(); branch.dispose(); contact.reset(); shell.dispose();
`);
    const check = await engine.validate(project, { timeoutMs: 30_000 });
    expect(check.ok, JSON.stringify(check.issues)).toBe(true);
    await engine.build(project, out, { timeoutMs: 30_000 });
    const modulePath = path.join(dir, "example.mjs");
    await writeFile(modulePath, await readFile(path.join(out, "assets/main.js")));
    const { proof } = await import(pathToFileURL(modulePath).href);
    expect(proof).toEqual([true, true, true, true, true, true, false, true, true, true]);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
