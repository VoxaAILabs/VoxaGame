/// <reference lib="dom" />

import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { resolveChromiumBinary } from "@pressmake/playtest";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertNoXhrOrNetworkCalls, resolveMolocoNoXhrHtml } from "./export-targets/moloco.js";
import {
  buildSingleFileHtmlFromEntries,
  exportSealedArtifactToSingleHtml,
  MAX_SINGLE_FILE_HTML_BYTES,
} from "./single-file-export.js";

type TestWindow = typeof window & {
  sdkCalls: string[][];
  finishMraidLoading: () => void;
  PRESSMAKE_PLAYABLE_CTA?: { mode: string; open(url?: string): boolean };
};

type PhaserWindow = TestWindow & {
  __PRESSMAKE__: { getSnapshot(): { tick: number } };
  probeModule: string;
  probeData: Promise<unknown>;
};

const formats = ["standard", "mraid", "moloco"] as const;

it.each(formats)("keeps Windows drive roots and excludes foreign URLs from %s assets", async (format) => {
  const entries = new Map([
    ["index.html", Buffer.from("<!doctype html><title>Offline</title>")],
    ["assets/probe.json", Buffer.from('{"local":true}')],
  ]);
  const { html } = format === "moloco"
    ? resolveMolocoNoXhrHtml(entries)
    : buildSingleFileHtmlFromEntries(entries, { playableAdMode: format });
  const shim = /<script data-pm-(?:singlefile|moloco)-shim="1">([\s\S]*?)<\/script>/.exec(html)![1]!;
  for (const href of ["file:///C:/games/demo/index.html", "about:srcdoc", "blob:https://example.test/id"]) {
    const nativeFetch = vi.fn(async (_url: string) => new Response(null, { status: 403 }));
    const context = {
      window: { location: { href }, fetch: nativeFetch },
      URL, Response, atob,
    } as {
      window: { fetch: (url: string) => Promise<Response> };
      __pmAssetFetch?: (url: string) => Promise<Response>;
      __pmSingleFileModuleUrl?: (rel: string) => string;
    };
    runInNewContext(shim, context);
    const readAsset = context.__pmAssetFetch ?? context.window.fetch;
    const bundle = context.__pmSingleFileModuleUrl!("./assets/main.js");
    const drive = href.startsWith("file:");
    expect(bundle).toBe(drive ? "file:///C:/games/demo/assets/main.js" : "pm-singlefile-asset:/assets/main.js");
    const root = drive ? "file:///C:/" : "pm-singlefile-asset:/";
    expect(await (await readAsset(root + "assets/probe.json")).json()).toEqual({ local: true });
    expect(nativeFetch).not.toHaveBeenCalled();
    const foreignUrls = [
      "file:///D:/assets/probe.json",
      "https://outside.test/assets/probe.json",
      "//outside.test/assets/probe.json",
    ];
    for (const url of foreignUrls) {
      // Standard and MRAID delegate misses to the host. Moloco must never use the network.
      expect((await readAsset(url)).status).toBe(format === "moloco" ? 404 : 403);
    }
    expect(nativeFetch).toHaveBeenCalledTimes(format === "moloco" ? 0 : foreignUrls.length);
  }
});

it("rejects absolute external images even when a Moloco asset has the same path", () => {
  const entries = new Map([
    ["index.html", Buffer.from('<img src="https://outside.test/assets/probe.png">')],
    ["assets/probe.png", Buffer.from("local")],
  ]);
  expect(() => resolveMolocoNoXhrHtml(entries)).toThrow(/external network reference/i);
});

describe("Phaser blank single-file exports", () => {
  const httpsUrl = "https://example.test/games/demo/index.html";
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=";
  let root: string;
  let browser: Browser;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pm-single-file-"));
    const project = path.join(root, "project");
    const adapter = new Phaser2DEngineAdapter();
    await adapter.scaffold(project, "blank", "Single-file embed");
    await mkdir(path.join(project, "assets"), { recursive: true });
    await writeFile(path.join(project, "assets/probe.json"), '{"local":true}');
    await writeFile(path.join(project, "assets/probe.png"), Buffer.from(png, "base64"));
    await appendFile(path.join(project, "src/style.css"), '\n#game-shell { background-image: url("./probe.png"); }');
    await appendFile(path.join(project, "src/main.ts"), `
      Object.assign(window, {
        probeModule: import.meta.url,
        probeData: fetch(new URL("./probe.json", import.meta.url)).then(r => r.json()),
      });
    `);
    const { validation, artifact } = await adapter.validateAndBuild(project, path.join(root, "out"), { timeoutMs: 30_000 });
    expect(validation.ok, JSON.stringify(validation.issues)).toBe(true);
    if (!artifact) throw new Error("Missing Phaser artifact");
    await exportSealedArtifactToSingleHtml(artifact, path.join(root, "standard.html"));
    await exportSealedArtifactToSingleHtml(artifact, path.join(root, "mraid.html"), { playableAdMode: "mraid" });
    const entries = new Map<string, Buffer>();
    for (const file of artifact.manifest.files) {
      entries.set(file.path, await readFile(path.join(artifact.outDir, file.path)));
    }
    const { html } = resolveMolocoNoXhrHtml(entries);
    assertNoXhrOrNetworkCalls(html);
    await writeFile(path.join(root, "moloco.html"), html);
    const { executablePath } = await resolveChromiumBinary();
    browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  describe.each(formats)("%s", (format) => {
    it.each(["file", "https", "srcdoc", "blob"])("boots with module-relative and CSS assets in %s", async (container) => {
      const file = path.join(root, format + ".html");
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors: string[] = [];
      const requests: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("request", (request) => {
        if (/^https?:/.test(request.url())) requests.push(request.url());
      });
      try {
        await page.route(/^https?:/, (route) => {
          const request = route.request();
          return container === "https" && request.url() === httpsUrl && request.isNavigationRequest()
            ? route.fulfill({ path: file, contentType: "text/html" })
            : route.abort();
        });
        let frame = page.mainFrame();
        let base = "pm-singlefile-asset:/index.html";
        if (container === "file" || container === "https") {
          base = container === "file" ? pathToFileURL(file).href : httpsUrl;
          await page.goto(base);
        } else {
          await page.evaluate(({ html, container }) => new Promise<void>((resolve) => {
            const iframe = document.createElement("iframe");
            iframe.width = "390";
            iframe.height = "844";
            iframe.onload = () => resolve();
            if (container === "srcdoc") iframe.srcdoc = html;
            else iframe.src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
            document.body.appendChild(iframe);
          }), { html: await readFile(file, "utf8"), container });
          frame = page.frames()[1]!;
          expect(frame.url()).toMatch(container === "srcdoc" ? /^about:srcdoc$/ : /^blob:/);
        }
        expect(errors).toEqual([]);
        await frame.locator("#phaser-root canvas").waitFor({ state: "visible" });
        await frame.locator("#btn-start").click();
        await frame.waitForFunction(() => (window as PhaserWindow).__PRESSMAKE__.getSnapshot().tick > 0);
        expect(await frame.locator("#pressmake-playable-cta").isVisible()).toBe(format !== "standard");
        const result = await frame.evaluate(async () => {
          const probe = window as PhaserWindow;
          const css = getComputedStyle(document.querySelector("#game-shell")!).backgroundImage;
          const src = /^url\("(.+)"\)$/.exec(css)?.[1];
          if (!src) throw new Error("Missing CSS background image");
          const image = new Image();
          image.src = src;
          await image.decode();
          return {
            moduleUrl: probe.probeModule,
            data: await probe.probeData,
            ctaMode: probe.PRESSMAKE_PLAYABLE_CTA?.mode,
            src,
            width: image.naturalWidth,
          };
        });
        expect(result).toEqual({
          moduleUrl: new URL("./assets/main.js", base).href,
          data: { local: true },
          ctaMode: format === "standard" ? undefined : format,
          src: `data:image/png;base64,${png}`,
          width: 1,
        });
        expect(errors).toEqual([]);
        expect(requests).toEqual(container === "https" ? [httpsUrl] : []);
      } finally {
        await page.close();
      }
    });
  });
});

it("routes taps on exported MRAID HTML to ready SDKs and skips mraid.open without an HTTP(S) URL", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-mraid-cta-"));
  try {
    const outDir = path.join(root, "sealed");
    await mkdir(outDir);
    const html = Buffer.from('<!doctype html><html><head><title>Playable fixture</title></head><body><canvas></canvas></body></html>');
    await writeFile(path.join(outDir, "index.html"), html);
    const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
      schemaVersion: 1,
      engineId: "phaser-2d",
      entry: "index.html",
      servingProfile: "standard-static",
      totalBytes: html.length,
      files: [{ path: "index.html", bytes: html.length, sha256Hex: sha256Hex(html), contentType: "text/html" }],
    });
    const artifact = { manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, outDir, durationMs: 1, warnings: [] };
    const target = "https://example.com/install";
    const standard = await exportSealedArtifactToSingleHtml(artifact, path.join(root, "standard.html"));
    const withUrl = await exportSealedArtifactToSingleHtml(artifact, path.join(root, "ad.html"), {
      playableAdMode: "mraid", ctaUrl: target,
    });
    const withoutUrl = await exportSealedArtifactToSingleHtml(artifact, path.join(root, "ad-no-url.html"), {
      playableAdMode: "mraid",
    });
    await expect(exportSealedArtifactToSingleHtml(artifact, path.join(root, "bad-url.html"), {
      playableAdMode: "mraid", ctaUrl: "https:///example.com/install",
    })).rejects.toThrow(/valid http/);

    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
    try {
      for (const scenario of [
        { file: standard, sdk: "standard", expected: [] },
        { file: withUrl, sdk: "mraid", expected: [["mraid", target]] },
        { file: withUrl, sdk: "host", expected: [["mraid", target]] },
        { file: withoutUrl, sdk: "meta", expected: [["meta"]] },
        { file: withoutUrl, sdk: "exit", expected: [["exit"]] },
        { file: withoutUrl, sdk: "missing-url", expected: [] },
      ]) {
        const page = await browser.newPage({
          offline: scenario.sdk !== "host", hasTouch: true, viewport: { width: 390, height: 844 },
        });
        try {
          const errors: string[] = [];
          page.on("pageerror", (err) => errors.push(err.message));
          await page.addInitScript((sdk) => {
            const calls: string[][] = [];
            let state = sdk === "mraid" || sdk === "host" ? "loading" : "default";
            const ready = new Set<() => void>();
            const mraid = {
              getState: () => state,
              addEventListener: (name: string, cb: () => void) => { if (name === "ready") ready.add(cb); },
              removeEventListener: (_name: string, cb: () => void) => ready.delete(cb),
              open: (...args: string[]) => calls.push(["mraid", ...args]),
            };
            Object.assign(window, {
              sdkCalls: calls,
              finishMraidLoading: () => {
                state = "default";
                for (const done of ready) done();
              },
              ...(sdk === "host"
                ? { MRAID_ENV: { version: "3.0" }, installMraid: () => Object.assign(window, { mraid }) }
                : { mraid }),
              ...(sdk === "meta" ? { FbPlayableAd: { onCTAClick: (...args: string[]) => calls.push(["meta", ...args]) } } : {}),
              ...(sdk === "exit" ? { ExitApi: { exit: (...args: string[]) => calls.push(["exit", ...args]) } } : {}),
              open: (...args: string[]) => calls.push(["browser", ...args]),
            });
          }, scenario.sdk);
          let url = pathToFileURL(scenario.file.outHtmlPath).href;
          let sdkRequests = 0;
          if (scenario.sdk === "host") {
            url = "https://creative.fixture/ad.html";
            await page.route("**/*", async (route) => {
              if (route.request().url() === url) {
                return route.fulfill({ body: await readFile(scenario.file.outHtmlPath), contentType: "text/html" });
              }
              if (route.request().url() === "https://creative.fixture/mraid.js") {
                sdkRequests++;
                return route.fulfill({ body: "window.installMraid();", contentType: "application/javascript" });
              }
              return route.abort();
            });
          }
          await page.goto(url);
          const cta = page.locator("#pressmake-playable-cta");
          if (scenario.sdk === "standard") {
            expect(await cta.count()).toBe(0);
            expect(await page.evaluate(() => (window as TestWindow).PRESSMAKE_PLAYABLE_CTA)).toBeUndefined();
          } else {
            expect(await cta.isVisible()).toBe(true);
            if (scenario.sdk === "mraid" || scenario.sdk === "host") {
              expect(await cta.isDisabled()).toBe(true);
              expect(await page.evaluate(() => (window as TestWindow).PRESSMAKE_PLAYABLE_CTA!.open())).toBe(false);
              await page.evaluate(() => (window as TestWindow).finishMraidLoading());
            }
            expect(await cta.isEnabled()).toBe(true);
            await cta.tap();
            if (scenario.sdk === "missing-url") {
              expect(await cta.textContent()).toBe("Link unavailable");
            }
            if (scenario.sdk === "mraid" || scenario.sdk === "missing-url") {
              const outcomes = await page.evaluate(() =>
                ["javascript:alert(1)", "/relative", "https:example.com", "https:///example.com"]
                  .map((url) => (window as TestWindow).PRESSMAKE_PLAYABLE_CTA!.open(url)),
              );
              expect(outcomes).toEqual([false, false, false, false]);
            }
          }
          expect(sdkRequests).toBe(scenario.sdk === "host" ? 1 : 0);
          expect(await page.evaluate(() => (window as TestWindow).sdkCalls)).toEqual(scenario.expected);
          expect(errors).toEqual([]);
        } finally {
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("exports a three + three/webgpu + three/tsl + SSRNode build into a self-contained offline single HTML <= 48 MiB", async () => {
  expect(MAX_SINGLE_FILE_HTML_BYTES).toBe(48 * 1024 * 1024);
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-webgpu-single-html-"));
  try {
    const projectDir = path.join(root, "proj");
    const outDir = path.join(root, "out");
    const adapter = new Three3DEngineAdapter();
    await adapter.scaffold(projectDir, "blank", "WebGPU TSL Export");
    await writeFile(
      path.join(projectDir, "src", "main.ts"),
      [
        'import * as THREE from "three";',
        'import { WebGPURenderer, MeshStandardNodeMaterial, MeshPhysicalNodeMaterial, PostProcessing, Scene as WebGPUScene, Vector3 as WebGPUVector3 } from "three/webgpu";',
        'import { Fn, uniform, texture, uv, mix, smoothstep, pass, mrt, reflector, output, normalView, metalness, roughness, vec3, float } from "three/tsl";',
        'import { ssr } from "three/addons/tsl/display/SSRNode.js";',
        'import { bloom } from "three/addons/tsl/display/BloomNode.js";',
        "const wetness = uniform(0.65);",
        "const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);",
        "const wetFn = Fn(() => mix(texture(tex, uv()).rgb, vec3(0.08, 0.12, 0.18), smoothstep(float(0.1), float(0.9), wetness)));",
        "const stdMat = new MeshStandardNodeMaterial();",
        "stdMat.colorNode = wetFn();",
        "const refl = reflector({ resolutionScale: 0.5 });",
        "const physMat = new MeshPhysicalNodeMaterial();",
        "physMat.colorNode = mix(vec3(0.04, 0.05, 0.08), refl.rgb, wetness);",
        "const scene = new THREE.Scene();",
        "const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);",
        "const scenePass = pass(scene, camera);",
        'scenePass.setMRT(mrt({ output, normal: normalView, metalrough: vec3(metalness, roughness, float(0)) }));',
        'const ssrPass = ssr(scenePass.getTextureNode("output"), scenePass.getTextureNode("depth"), scenePass.getTextureNode("normal"), scenePass.getTextureNode("metalrough").r, scenePass.getTextureNode("metalrough").g, camera);',
        'const bloomPass = bloom(scenePass.getTextureNode("output").add(ssrPass), 0.25, 0.4, 0.85);',
        "(window as unknown as Record<string, unknown>).__pmWebGpuSingleHtmlCheck = {",
        "  singleThreeCore: THREE.Vector3 === WebGPUVector3 && THREE.Scene === WebGPUScene,",
        "  hasWebGPURenderer: typeof WebGPURenderer === 'function',",
        "  hasPostProcessing: typeof PostProcessing === 'function',",
        "  hasNodeMaterials: Boolean(stdMat && physMat),",
        "  hasTslSsrBloom: Boolean(ssrPass && bloomPass),",
        "};",
      ].join("\n"),
      "utf8",
    );

    const compiled = await adapter.validateAndBuild(projectDir, outDir, { timeoutMs: 30_000 });
    expect(compiled.validation.ok, JSON.stringify(compiled.validation.issues)).toBe(true);
    expect(compiled.artifact).toBeDefined();

    const singleHtmlPath = path.join(root, "webgpu-tsl.html");
    const exported = await exportSealedArtifactToSingleHtml(compiled.artifact!, singleHtmlPath);
    expect(exported.htmlBytes).toBeLessThanOrEqual(MAX_SINGLE_FILE_HTML_BYTES);
    expect(exported.htmlBytes).toBeGreaterThan(200_000);
    expect(exported.gzipBytes).toBeLessThan(2 * 1024 * 1024);

    const htmlText = await readFile(singleHtmlPath, "utf8");
    expect(htmlText).not.toMatch(/<script[^>]+src="(?!data:)/i);

    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      ...(executablePath ? { executablePath } : {}),
    });
    try {
      const page = await browser.newPage({ offline: true });
      try {
        const errors: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));
        await page.goto(pathToFileURL(singleHtmlPath).href, { waitUntil: "load" });
        const result = await page.evaluate(
          () => (window as unknown as Record<string, unknown>).__pmWebGpuSingleHtmlCheck,
        );
        expect(result).toEqual({
          singleThreeCore: true,
          hasWebGPURenderer: true,
          hasPostProcessing: true,
          hasNodeMaterials: true,
          hasTslSsrBloom: true,
        });
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    } finally {
      await browser.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
