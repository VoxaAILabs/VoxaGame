import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { Phaser2DEngineAdapter, reviewedModuleDigest, type ReviewedModule } from "./adapter.js";

it.each(["phaser", "phaser/dist/phaser.esm.js"])("syncs the actual %s scale manager on rotation and parent-only resizes", async (entry) => {
  const dir = await mkdtemp(path.join(tmpdir(), "voxa-scale-"));
  try {
    const adapter = new Phaser2DEngineAdapter();
    const root = path.join(dir, "project");
    const out = path.join(dir, "out");
    await adapter.scaffold(root, "blank", "Resize");
    await writeFile(path.join(root, "src/main.ts"),
      `import { Scale, Events } from "${entry}"; globalThis.phaser = { Scale, Events };`);
    await adapter.build(root, out, { timeoutMs: 30_000 });

    // Use Phaser's own listeners, dimension calculations and input transforms. Only
    // the browser surface is simulated, with device feature detection suppressed.
    const orientation = new EventTarget();
    const win = new EventTarget();
    const rect = { width: 390, height: 844 };
    const parent = { getBoundingClientRect: () => rect };
    let notify: (() => void) | undefined;
    let observing = 0;
    class ResizeObserver {
      constructor(callback: () => void) { notify = callback; }
      observe(target: unknown) { expect(target).toBe(parent); observing++; }
      disconnect() { observing--; }
    }
    const context = { window: win, screen: { orientation }, navigator: { userAgent: "" }, importScripts() {}, ResizeObserver };
    const { Scale, Events } = runInNewContext(await readFile(path.join(out, "assets/main.js"), "utf8") + "\n;phaser", context);
    Object.assign(context, { document: { documentElement: {}, removeEventListener() {} } });
    function boot(mode: number, host: typeof parent | null = parent) {
      const canvas = {
        width: 1280, height: 720, style: { width: "", height: "" },
        getBoundingClientRect() {
          return { x: 0, y: 0, left: 0, top: 0,
            width: parseFloat(this.style.width) || this.width, height: parseFloat(this.style.height) || this.height };
        },
      };
      const events = new Events.EventEmitter();
      const scale = new Scale.ScaleManager({ canvas, events, device: { os: {}, fullscreen: {} } });
      scale.parent = host;
      scale.scaleMode = mode;
      scale.gameSize.setSize(canvas.width, canvas.height);
      scale.baseSize.setSize(canvas.width, canvas.height);
      scale.displaySize.setSize(canvas.width, canvas.height);
      scale.boot();
      return { scale, canvas, events };
    }
    const { scale, canvas, events } = boot(Scale.RESIZE);
    expect([canvas.width, canvas.height]).toEqual([390, 844]);
    Object.assign(rect, { width: 844, height: 390 });
    orientation.dispatchEvent(new Event("change"));
    win.dispatchEvent(new Event("resize"));
    scale.step(0, 16);
    expect([canvas.width, canvas.height]).toEqual([844, 390]);
    expect(scale.transformX(612)).toBe(612);
    Object.assign(rect, { width: 480, height: 320 });
    notify?.();
    scale.step(16, 16);
    expect([canvas.width, canvas.height]).toEqual([480, 320]);
    // A scene can explicitly refresh before the browser delivers its observer callback.
    Object.assign(rect, { width: 320, height: 480 });
    expect(scale.refresh()).toBe(scale);
    notify?.();
    scale.step(32, 16);
    expect([canvas.width, canvas.height]).toEqual([320, 480]);
    expect(observing).toBe(1);
    events.emit("destroy");
    expect(observing).toBe(0);

    const fixed = boot(Scale.NONE);
    const manual = boot(Scale.RESIZE, null);
    manual.scale.setParentSize(512, 256);
    expect(observing).toBe(0);
    Reflect.deleteProperty(context, "ResizeObserver");
    const fit = boot(Scale.FIT);
    Object.assign(rect, { width: 390, height: 844 });
    orientation.dispatchEvent(new Event("change"));
    expect(fit.canvas.style.width).toBe("390px");
    expect(fit.scale.transformX(195)).toBeCloseTo(640);
    expect([manual.canvas.width, manual.canvas.height]).toEqual([512, 256]);
    expect([fixed.canvas.width, fixed.canvas.height]).toEqual([1280, 720]);
    expect([fit.canvas.width, fit.canvas.height]).toEqual([1280, 720]);
    fit.events.emit("destroy");
    fixed.events.emit("destroy");
    manual.events.emit("destroy");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it("builds custom module and worker entries from a locked graph and rejects escapes", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "voxa-entry-"));
  const root = path.join(base, "project");
  const out = path.join(base, "out");
  const limits = { timeoutMs: 30_000 };
  const math: ReviewedModule = {
    name: "math-kit", version: "1.0.0", license: "MIT", origin: "internal", platform: "browser",
    capability: "math", imports: {}, source: "export const scale = (n:number) => n * 2;",
  };
  const solver: ReviewedModule = {
    ...math, name: "solver-kit", capability: "solver", imports: { "math-kit": reviewedModuleDigest(math) },
    source: 'import { scale } from "math-kit"; export const solve = (n:number) => scale(n);',
  };
  const adapter = new Phaser2DEngineAdapter({ approvedDependencies: [solver, math] });
  const config = { version: 1, entry: "app/start.ts", workers: { layout: "workers/layout.ts" },
    dependencies: { ...solver.imports, "solver-kit": reviewedModuleDigest(solver) } };
  const write = (file: string, value: string) => writeFile(path.join(root, file), value);
  try {
    for (const folder of ["app", "workers", "tools", "shaders"]) await mkdir(path.join(root, folder), { recursive: true });
    await write("index.html", '<script type="module" src="./assets/main.js"></script>');
    await write("tools/geometry.ts", "export const size = 3;");
    await write("workers/layout.ts", 'import { solve } from "solver-kit"; postMessage(solve(2));');
    await write("shaders/sample.wgsl", "shader-source");
    await write("app/start.ts", 'import text from "../shaders/sample.wgsl"; import { size } from "../tools/geometry.js"; console.log(text, size);');
    const describe = (value: unknown) => write("voxa.project.json", JSON.stringify(value));
    await describe(config);
    const result = await adapter.validateAndBuild(root, out, limits);
    expect(result.validation.issues).toEqual([]);
    expect(await readFile(path.join(out, "assets/main.js"), "utf8")).toContain("shader-source");
    expect(await readFile(path.join(out, "assets/worker-layout.js"), "utf8")).toContain("postMessage");
    const again = await adapter.build(root, out + "2", limits);
    expect(again.artifactDigestHex).toBe(result.artifact?.artifactDigestHex);
    expect(again.builtFromSourceRev).toBe(result.artifact?.builtFromSourceRev);
    await describe({ ...config, dependencies: { "solver-kit": reviewedModuleDigest(solver) } });
    expect((await adapter.validate(root, limits)).ok).toBe(false);
    await describe({ ...config, dependencies: { ...config.dependencies, "solver-kit": "a".repeat(64) } });
    expect((await adapter.validate(root, limits)).ok).toBe(false);
    await describe({ ...config, entry: "../escape.ts" });
    expect((await adapter.validate(root, limits)).ok).toBe(false);
    await describe(config);
    await write("workers/layout.ts", 'import "https://invalid.example/tool";');
    expect((await adapter.validate(root, limits)).ok).toBe(false);
    await write("workers/layout.ts", 'postMessage(1);');
    await symlink(path.join(root, "app/start.ts"), path.join(root, "entry.ts"));
    await describe({ ...config, entry: "entry.ts" });
    expect((await adapter.validate(root, limits)).ok).toBe(false);
  } finally { await rm(base, { recursive: true, force: true }); }
}, 60_000);

it("propagates cancellation through validation, including during structure checks", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "voxa-abort-"));
  try {
    const engine = new Phaser2DEngineAdapter();
    await engine.scaffold(root, "blank", "Cancel");
    const controller = new AbortController();
    const limits = { timeoutMs: 30_000, signal: controller.signal };
    const pending = engine.validate(root, limits);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    await writeFile(path.join(root, "voxa.project.json"), "{");
    await expect(engine.validate(root, limits)).rejects.toBe(controller.signal.reason);
    await expect(engine.validateAndBuild(root, path.join(root, "unused"), limits)).rejects.toBe(controller.signal.reason);
    await expect(engine.build(root, path.join(root, "unused"), limits)).rejects.toBe(controller.signal.reason);
    await expect(readFile(path.join(root, "unused"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
