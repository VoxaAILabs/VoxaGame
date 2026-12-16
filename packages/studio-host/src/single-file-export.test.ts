/// <reference lib="dom" />

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { resolveChromiumBinary } from "@pressmake/playtest";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { exportSealedArtifactToSingleHtml, MAX_SINGLE_FILE_HTML_BYTES } from "./single-file-export.js";

type TestWindow = typeof window & {
  sdkCalls: string[][];
  finishMraidLoading: () => void;
  PRESSMAKE_PLAYABLE_CTA?: { open(url?: string): boolean };
};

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
