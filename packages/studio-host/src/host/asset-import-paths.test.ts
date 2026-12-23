import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMinimalValidGlb,
  encodePngRgba,
  synthesizeProceduralWavBuffer,
  WorkspaceEditConflictError,
  type PlaytestExecutor,
} from "@pressmake/core";
import { validateSafeRelativeArtifactPath } from "@pressmake/cloud-contract";
import { canonicalJson, PlaytestEvidenceSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "../host.js";
import { extractZipEntries } from "../zip-export.js";
import {
  AssetImportPathError,
  LOCAL_ASSET_IMPORT_LIMITS,
  applyWorkspaceAssetImportTransaction,
  computeDeterministicImportedAssetPath,
  isAlreadySafeAsciiAssetPath,
  planAssetImport,
  validateRawAssetImportPath,
  verifyImportedMediaBytes,
} from "./asset-import-paths.js";
import {
  decodeReferenceUrlOnceStrict,
  prepareWorkspaceAssetImport,
  rewriteConsumerFileReferences,
} from "./asset-import-references.js";
import { planUserAssetImportTarget } from "./asset-ops.js";

function makeValidPng(width = 32, height = 32, rgb: readonly [number, number, number] = [40, 140, 230]): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = rgb[0];
    rgba[i * 4 + 1] = rgb[1];
    rgba[i * 4 + 2] = rgb[2];
    rgba[i * 4 + 3] = 255;
  }
  return encodePngRgba({ width, height, rgba });
}

function makeValidMp3(frameCount = 4): Buffer {
  // Valid ID3v2.3 header (0 payload bytes) + MPEG1 Layer III 128 kbps 44.1 kHz frames (417 bytes each)
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frameHeader = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const frameBody = Buffer.alloc(417 - 4, 0x55);
  const parts: Buffer[] = [id3];
  for (let i = 0; i < frameCount; i++) {
    parts.push(frameHeader, frameBody);
  }
  return Buffer.concat(parts);
}

function makeValidWav(): Buffer {
  return synthesizeProceduralWavBuffer({ preset: "jump", durationSec: 0.15, seed: 42 }).wavBuffer;
}

function makeValidHdr(): Buffer {
  return Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n\x80\x80\x80\x80", "latin1");
}

function makePassingPlaytest(): PlaytestExecutor {
  const png1x1 = makeValidPng(1, 1, [0, 120, 255]);
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-item339-${Math.random().toString(36).slice(2)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: "1.0.0",
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        smokePromotionAuthorized: false,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          params.profile.mandatoryAssertions.map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frameFor(vp.id),
          })),
        ),
        contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 12,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("item339 asset import ASCII normalization & reference rewriting", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("item339: plans deterministic SHA256(canonicalJson([nfcRelPath, byteSha256])) targets, preserves assets/env/, and keeps safe ASCII unchanged", async () => {
    const png = makeValidPng(64, 64);
    const mp3 = makeValidMp3();
    const glb = buildMinimalValidGlb({ name: "RaceCar", triangles: 2 });
    const hdr = makeValidHdr();

    const plan = await planAssetImport([
      { rawRelPath: "assets/赛车模型 1.glb", bytes: glb },
      { rawRelPath: "assets/背景音乐 1.mp3", bytes: mp3 },
      { rawRelPath: "assets/env/天空 1.hdr", bytes: hdr },
      { rawRelPath: "assets/赛车贴图.png", bytes: png },
    ]);

    // Sorted deterministically by canonical NFC relative path
    expect(plan.entries.map((e) => e.nfcRelPath)).toEqual([
      "assets/env/天空 1.hdr",
      "assets/背景音乐 1.mp3",
      "assets/赛车模型 1.glb",
      "assets/赛车贴图.png",
    ]);

    const expectedPngTarget = `assets/imported/u-${sha256Hex(canonicalJson(["assets/赛车贴图.png", sha256Hex(png)]))}.png`;
    const expectedMp3Target = `assets/imported/u-${sha256Hex(canonicalJson(["assets/背景音乐 1.mp3", sha256Hex(mp3)]))}.mp3`;
    const expectedGlbTarget = `assets/imported/u-${sha256Hex(canonicalJson(["assets/赛车模型 1.glb", sha256Hex(glb)]))}.glb`;
    const expectedHdrTarget = `assets/imported/u-${sha256Hex(canonicalJson(["assets/env/天空 1.hdr", sha256Hex(hdr)]))}.hdr`;

    expect(plan.byNfcRelPath.get("assets/赛车贴图.png")).toMatchObject({
      targetRelPath: expectedPngTarget,
      displayName: "赛车贴图.png",
      verifiedExt: "png",
      mediaType: "image/png",
    });
    expect(plan.byNfcRelPath.get("assets/背景音乐 1.mp3")).toMatchObject({
      targetRelPath: expectedMp3Target,
      displayName: "背景音乐 1.mp3",
      verifiedExt: "mp3",
      mediaType: "audio/mpeg",
    });
    expect(plan.byNfcRelPath.get("assets/赛车模型 1.glb")).toMatchObject({
      targetRelPath: expectedGlbTarget,
      displayName: "赛车模型 1.glb",
      verifiedExt: "glb",
      mediaType: "model/gltf-binary",
    });
    expect(plan.byNfcRelPath.get("assets/env/天空 1.hdr")?.targetRelPath).toBe(expectedHdrTarget);

    for (const entry of plan.entries) {
      expect(validateSafeRelativeArtifactPath(entry.targetRelPath).ok).toBe(true);
    }

    expect((await planAssetImport([{ rawRelPath: "assets/hero-car.png", bytes: png }])).entries).toEqual([]);
    await expect(planUserAssetImportTarget({ requestedRelPath: "public/hero.png", bytes: png }))
      .rejects.toMatchObject({ code: "PATH_UNSAFE" });
    // Existing safe ASCII target stays byte-for-byte unchanged
    expect(isAlreadySafeAsciiAssetPath("assets/hero-car.png")).toBe(true);
    expect(isAlreadySafeAsciiAssetPath("assets/env/skybox.hdr")).toBe(true);
    expect(isAlreadySafeAsciiAssetPath("assets/赛车贴图.png")).toBe(false);
    expect(isAlreadySafeAsciiAssetPath("assets/背景音乐 1.mp3")).toBe(false);

    const safeResult = await planUserAssetImportTarget({
      requestedRelPath: "assets/hero-car.png",
      bytes: png,
    });
    expect(safeResult).toMatchObject({
      targetRelPath: "assets/hero-car.png",
      displayName: "hero-car.png",
      normalized: false,
    });

    const nonAsciiResult = await planUserAssetImportTarget({
      requestedRelPath: "assets/赛车贴图.png",
      bytes: png,
    });
    expect(nonAsciiResult).toMatchObject({
      targetRelPath: expectedPngTarget,
      displayName: "赛车贴图.png",
      normalized: true,
    });
  });

  it("item339: rewrites manifest, editable document, HTML, CSS, JS, TS/TSX, JSON, and glTF references accurately with ?query#hash preservation", async () => {
    const png = makeValidPng(32, 32);
    const mp3 = makeValidMp3();
    const bin = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const gltfObj = {
      asset: { version: "2.0" },
      buffers: [{ uri: "网格 1.bin", byteLength: bin.byteLength }],
      images: [
        { uri: "../赛车贴图.png" },
        { uri: "safe-tex.png" },
        { uri: "data:image/png;base64,iVBORw0KGgo=" },
      ],
    };
    const gltfBuf = Buffer.from(JSON.stringify(gltfObj, null, 2), "utf8");

    const plan = await planAssetImport(
      [
        { rawRelPath: "assets/赛车贴图.png", bytes: png },
        { rawRelPath: "assets/背景音乐 1.mp3", bytes: mp3 },
        { rawRelPath: "assets/models/车 1.gltf", bytes: gltfBuf },
        { rawRelPath: "assets/models/网格 1.bin", bytes: bin },
        { rawRelPath: "public/海报 贴图.png", bytes: png, sourceScope: "public" },
      ],
      {
        existingWorkspacePaths: [
          "index.html",
          "src/main.ts",
          "src/style.css",
          "src/assets.manifest.json",
          "src/editable-document.json",
          "assets/models/safe-tex.png",
        ],
        allowedGltfBinByteLengths: new Map([["assets/models/网格 1.bin", bin.byteLength]]),
      },
    );

    const pngTarget = plan.byNfcRelPath.get("assets/赛车贴图.png")!.targetRelPath;
    const mp3Target = plan.byNfcRelPath.get("assets/背景音乐 1.mp3")!.targetRelPath;
    const gltfTarget = plan.byNfcRelPath.get("assets/models/车 1.gltf")!.targetRelPath;
    const binTarget = plan.byNfcRelPath.get("assets/models/网格 1.bin")!.targetRelPath;
    const publicPngTarget = plan.byNfcRelPath.get("public/海报 贴图.png")!.targetRelPath;
    const allFiles = [
      "index.html",
      "src/main.ts",
      "src/ui.tsx",
      "src/helper.js",
      "src/style.css",
      "src/assets.manifest.json",
      "src/editable-document.json",
      "assets/models/safe-tex.png",
      "assets/赛车贴图.png",
      "assets/背景音乐 1.mp3",
      "assets/models/车 1.gltf",
      "assets/models/网格 1.bin",
      "public/海报 贴图.png",
    ];
    const publicFiles = ["public/海报 贴图.png"];

    // 1. HTML (parse5): attributes, percent-encoded URLs, srcset, inline style, <style>, <script>
    const htmlIn = [
      "<!doctype html>",
      "<html><head><style>.hero{background:url('./assets/赛车贴图.png?v=1#top');}</style></head>",
      "<body>",
      '<img src="./assets/赛车贴图.png?v=2#hero" srcset="assets/%E8%B5%9B%E8%BD%A6%E8%B4%B4%E5%9B%BE.png 1x, /public/%E6%B5%B7%E6%8A%A5%20%E8%B4%B4%E5%9B%BE.png 2x">',
      '<audio src="assets/%E8%83%8C%E6%99%AF%E9%9F%B3%E4%B9%90%201.mp3?loop=1"></audio>',
      '<div style="background-image: url(\'public/海报 贴图.png\')"></div>',
      '<script type="module">const u = "assets/背景音乐 1.mp3#bgm"; console.log(u);</script>',
      "</body></html>",
    ].join("\n");
    const htmlOut = await rewriteConsumerFileReferences({
      relPath: "index.html",
      content: htmlIn,
      plan,
      allWorkspaceFiles: allFiles,
      publicFiles,
    });
    expect(htmlOut).toContain(`url('./${pngTarget}?v=1#top')`);
    expect(htmlOut).toContain(`src="./${pngTarget}?v=2#hero"`);
    expect(htmlOut).toContain(`srcset="${pngTarget} 1x, /${publicPngTarget} 2x"`);
    expect(htmlOut).toContain(`src="${mp3Target}?loop=1"`);
    expect(htmlOut).toContain(`url('${publicPngTarget}')`);
    expect(htmlOut).toContain(`"${mp3Target}#bgm"`);

    // 2. CSS (`src/style.css` final URL is `assets/style.css`)
    const cssIn = [
      "/* url('./赛车贴图.png') inside comment must stay untouched */",
      `.a { background: url("./赛车贴图.png?v=3"); }`,
      `.b { background: url("../assets/背景音乐 1.mp3"); }`,
      `.c { background: url("/assets/赛车贴图.png#bg"); }`,
      `.d { background: url("../public/海报 贴图.png"); }`,
    ].join("\n");
    const cssOut = await rewriteConsumerFileReferences({
      relPath: "src/style.css",
      content: cssIn,
      plan,
      allWorkspaceFiles: allFiles,
      publicFiles,
    });
    expect(cssOut).toContain("/* url('./赛车贴图.png') inside comment must stay untouched */");
    expect(cssOut).toContain(`url("./${path.posix.relative("assets", pngTarget)}?v=3")`);
    expect(cssOut).toContain(`url("${path.posix.relative("assets", mp3Target)}")`);
    expect(cssOut).toContain(`url("/${pngTarget}#bg")`);
    expect(cssOut).toContain(`url("${path.posix.relative("assets", publicPngTarget)}")`);

    // 3. JS (`acorn`)
    const jsIn = [
      `export const tex = './assets/赛车贴图.png?s=1';`,
      `export const bgm = \`assets/背景音乐 1.mp3#intro\`;`,
      `export const rel = new URL('./赛车贴图.png', import.meta.url).href;`,
      `export const safe = "100% ready";`,
    ].join("\n");
    const jsOut = await rewriteConsumerFileReferences({
      relPath: "src/helper.js",
      content: jsIn,
      plan,
      allWorkspaceFiles: allFiles,
      publicFiles,
    });
    expect(jsOut).toContain(`'./${pngTarget}?s=1'`);
    expect(jsOut).toContain(`\`${mp3Target}#intro\``);
    expect(jsOut).toContain(`'./${path.posix.relative("assets", pngTarget)}'`);
    expect(jsOut).toContain('"100% ready"');

    // 4. TS & TSX (via Three adapter's `locateTypeScriptAssetLiterals` using `resolveTypecheckToolchain`)
    const tsIn = [
      `import { something } from "./helper.js";`,
      `export const carTex: string = "assets/赛车贴图.png?ver=4#body";`,
      `export const bgmUrl: string = "./assets/%E8%83%8C%E6%99%AF%E9%9F%B3%E4%B9%90%201.mp3";`,
      `export const modelUrl = new URL("./models/车 1.gltf", import.meta.url).href;`,
      `export const posterUrl: string = "/海报 贴图.png";`,
      `void something;`,
    ].join("\n");
    const tsOut = await rewriteConsumerFileReferences({
      relPath: "src/main.ts",
      content: tsIn,
      plan,
      allWorkspaceFiles: allFiles,
      publicFiles,
    });
    expect(tsOut).toContain(`"${pngTarget}?ver=4#body"`);
    expect(tsOut).toContain(`"./${mp3Target}"`);
    expect(tsOut).toContain(`"./${path.posix.relative("assets", gltfTarget)}"`);
    expect(tsOut).toContain(`"/${publicPngTarget}"`);

    const tsxIn = `export const Card = () => <img src="./assets/赛车贴图.png" alt="赛车" />;`;
    const tsxOut = await rewriteConsumerFileReferences({
      relPath: "src/ui.tsx",
      content: tsxIn,
      plan,
      allWorkspaceFiles: allFiles,
      publicFiles,
    });
    expect(tsxOut).toContain(`src="./${pngTarget}"`);
    expect(tsxOut).toContain('alt="赛车"');

    // 5. Manifest & editable document
    const manifestIn = JSON.stringify({
      schemaVersion: 1,
      slots: [
        { slotId: "car", kind: "sprite", adoptedPath: "assets/赛车贴图.png" },
        { slotId: "safe", kind: "sprite", adoptedPath: "assets/models/safe-tex.png" },
      ],
    });
    const manifestOut = JSON.parse(
      await rewriteConsumerFileReferences({
        relPath: "src/assets.manifest.json",
        content: manifestIn,
        plan,
        allWorkspaceFiles: allFiles,
        publicFiles,
      }),
    );
    expect(manifestOut.slots[0].adoptedPath).toBe(pngTarget);
    expect(manifestOut.slots[1].adoptedPath).toBe("assets/models/safe-tex.png");

    const editableIn = JSON.stringify({
      schemaVersion: 1,
      assetSlots: [{ slotId: "bgm", adoptedPath: "assets/背景音乐 1.mp3" }],
    });
    const editableOut = JSON.parse(
      await rewriteConsumerFileReferences({
        relPath: "src/editable-document.json",
        content: editableIn,
        plan,
        allWorkspaceFiles: allFiles,
        publicFiles,
      }),
    );
    expect(editableOut.assetSlots[0].adoptedPath).toBe(mp3Target);

    // 6. glTF dependencies resolved relative to original dir and rewritten relative to final `assets/imported/` dir!
    const gltfOut = JSON.parse(
      await rewriteConsumerFileReferences({
        relPath: "assets/models/车 1.gltf",
        finalRelPath: gltfTarget,
        content: gltfBuf.toString("utf8"),
        plan,
        allWorkspaceFiles: allFiles,
        publicFiles,
      }),
    );
    expect(gltfOut.buffers[0].uri).toBe(path.posix.relative("assets/imported", binTarget));
    expect(gltfOut.images[0].uri).toBe(path.posix.relative("assets/imported", pngTarget));
    expect(gltfOut.images[1].uri).toBe("../models/safe-tex.png");
    expect(gltfOut.images[2].uri).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  it("item339: rejects NFC/NFD collisions, case/NFKC collisions, duplicate names, overwrites, and file/dir collisions", async () => {
    const png1 = makeValidPng(16, 16, [10, 20, 30]);
    const png2 = makeValidPng(16, 16, [40, 50, 60]);

    // NFC vs NFD collision
    await expect(
      planAssetImport([
        { rawRelPath: "assets/caf\u00e9.png", bytes: png1 },
        { rawRelPath: "assets/cafe\u0301.png", bytes: png2 },
      ]),
    ).rejects.toMatchObject({ code: "PATH_COLLISION" });

    // Case collision
    await expect(
      planAssetImport([
        { rawRelPath: "assets/赛车 1.png", bytes: png1 },
        { rawRelPath: "assets/赛车 1.PNG", bytes: png2 },
      ]),
    ).rejects.toMatchObject({ code: "PATH_COLLISION" });

    // NFKC collision (fullwidth A vs ASCII a)
    await expect(
      planAssetImport(
        [{ rawRelPath: "assets/\uff21.png", bytes: png1 }],
        { existingWorkspacePaths: ["assets/a.png"] },
      ),
    ).rejects.toMatchObject({ code: "PATH_COLLISION" });

    for (const [first, second] of [
      ["assets/Straße.png", "assets/STRASSE.png"],
      ["assets/ΟΣ.png", "assets/οσ.png"],
      ["assets/图集/A.png", "assets/图集/a.PNG"],
      ["assets/Textures/甲.png", "assets/textures/乙.png"],
      ["assets/图.png", "assets/图.PNG/乙.png"],
    ] as const) {
      await expect(planAssetImport([{ rawRelPath: first, bytes: png1 }, { rawRelPath: second, bytes: png2 }]))
        .rejects.toMatchObject({ code: "PATH_COLLISION" });
    }
    await expect(planAssetImport([{ rawRelPath: "assets/新图.png", bytes: png1 }], {
      existingWorkspacePaths: ["assets/Imported/old.png"],
    })).rejects.toMatchObject({ code: "PATH_COLLISION" });

    // Duplicate name
    await expect(
      planAssetImport([
        { rawRelPath: "assets/赛车贴图.png", bytes: png1 },
        { rawRelPath: "assets/赛车贴图.png", bytes: png2 },
      ]),
    ).rejects.toMatchObject({ code: "PATH_COLLISION" });

    // Overwrite collision against existing target
    const expectedTarget = computeDeterministicImportedAssetPath("assets/赛车贴图.png", sha256Hex(png1), "png");
    await expect(
      planAssetImport(
        [{ rawRelPath: "assets/赛车贴图.png", bytes: png1 }],
        { existingWorkspacePaths: [expectedTarget] },
      ),
    ).rejects.toMatchObject({ code: "OVERWRITE_FORBIDDEN" });

    // File/dir prefix collision (`assets/imported` exists as a regular file)
    await expect(
      planAssetImport(
        [{ rawRelPath: "assets/赛车贴图.png", bytes: png1 }],
        { existingWorkspacePaths: ["assets/imported"] },
      ),
    ).rejects.toMatchObject({ code: "PATH_COLLISION" });
  });

  it("item339: rejects traversal, absolute/UNC/drive, hidden/secret files, Windows devices, bidi/control, variant separators, and reserved paths", async () => {
    const badPaths: Array<[string, string]> = [
      ["../escape.png", "PATH_UNSAFE"],
      ["assets/../escape.png", "PATH_UNSAFE"],
      ["assets/./a.png", "PATH_UNSAFE"],
      ["/assets/赛车贴图.png", "PATH_UNSAFE"],
      ["assets/赛车贴图.png/", "PATH_UNSAFE"],
      ["C:/assets/赛车贴图.png", "PATH_UNSAFE"],
      ["//server/share/赛车贴图.png", "PATH_UNSAFE"],
      ["assets//赛车贴图.png", "PATH_UNSAFE"],
      ["assets\\赛车贴图.png", "PATH_UNSAFE"],
      ["assets/dir\uFF0F赛车贴图.png", "PATH_UNSAFE"],
      ["assets/赛车\u202E贴图.png", "PATH_UNSAFE"],
      ["assets/赛车\u0007贴图.png", "PATH_UNSAFE"],
      ["assets/ 赛车贴图.png", "PATH_UNSAFE"],
      ["assets/赛车贴图.png ", "PATH_UNSAFE"],
      ["assets/赛车贴图.png.", "PATH_UNSAFE"],
      ["assets/bad /赛车贴图.png", "PATH_UNSAFE"],
      ["assets/CON.png", "PATH_UNSAFE"],
      ["assets/PRN/赛车贴图.png", "PATH_UNSAFE"],
      ["assets/AUX.png", "PATH_UNSAFE"],
      ["assets/NUL.png", "PATH_UNSAFE"],
      ["assets/COM1.png", "PATH_UNSAFE"],
      ["assets/LPT9.png", "PATH_UNSAFE"],
      ["assets/\uFF23\uFF2F\uFF2E.png", "PATH_UNSAFE"], // NFKC -> CON.png
      ["assets/%E8%B5%9B.png", "PATH_UNSAFE"],
      ["assets/赛车贴图.png?v=1", "PATH_UNSAFE"],
      ["assets/赛车贴图.png#hash", "PATH_UNSAFE"],
      ["api/v1/赛车贴图.png", "PATH_UNSAFE"],
      ["assets/main.js", "PATH_COLLISION"],
      ["assets/style.css", "PATH_COLLISION"],
      ["assets/.env", "SECRET_FILE_BLOCKED"],
      ["assets/env/.env", "SECRET_FILE_BLOCKED"],
      ["assets/ENV/天空 1.hdr", "SECRET_FILE_BLOCKED"],
      ["assets/ｅｎｖ/天空 1.hdr", "SECRET_FILE_BLOCKED"],
      ["assets/foo/env/天空 1.hdr", "SECRET_FILE_BLOCKED"],
      ["public/env/天空 1.hdr", "SECRET_FILE_BLOCKED"],
      ["assets/车.ｇｌｔｆ", "EXTENSION_NOT_ALLOWED"],
      ["src/车.png", "PATH_UNSAFE"],
      ["assets/.hidden/赛车贴图.png", "SECRET_FILE_BLOCKED"],
      ["assets/密钥 1.pem", "SECRET_FILE_BLOCKED"],
      ["assets/数据 1.sqlite", "SECRET_FILE_BLOCKED"],
      ["assets/bundle 1.js.map", "SECRET_FILE_BLOCKED"],
      ["assets/credentials.json", "SECRET_FILE_BLOCKED"],
      ["assets/\uFF43redentials.json", "SECRET_FILE_BLOCKED"], // NFKC -> credentials.json
    ];

    for (const [candidate, expectedCode] of badPaths) {
      let caught: unknown;
      try {
        validateRawAssetImportPath(candidate);
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected "${candidate}" to throw ${expectedCode}`).toBeInstanceOf(AssetImportPathError);
      expect((caught as AssetImportPathError).code, `path "${candidate}"`).toBe(expectedCode);
    }
  });

  it("item339: rejects disguised media extensions (.mp3 renamed .wav, fake images, unknown binaries, external-URI GLB)", async () => {
    const mp3 = makeValidMp3();
    const wav = makeValidWav();
    const png = makeValidPng(16, 16);
    const externalGlb = buildMinimalValidGlb({ name: "BadExternal", externalUri: "赛车贴图.png" });

    // .mp3 renamed .wav MUST be rejected
    await expect(
      verifyImportedMediaBytes({ rawRelPath: "assets/背景音乐 1.wav", declaredExt: ".wav", bytes: mp3 }),
    ).rejects.toMatchObject({ code: "MEDIA_FORMAT_MISMATCH" });

    // .wav renamed .mp3 MUST be rejected
    await expect(
      verifyImportedMediaBytes({ rawRelPath: "assets/背景音乐 1.mp3", declaredExt: ".mp3", bytes: wav }),
    ).rejects.toMatchObject({ code: "MEDIA_FORMAT_MISMATCH" });

    // .png renamed .jpg MUST be rejected
    await expect(
      verifyImportedMediaBytes({ rawRelPath: "assets/赛车贴图.jpg", declaredExt: ".jpg", bytes: png }),
    ).rejects.toMatchObject({ code: "MEDIA_FORMAT_MISMATCH" });

    // Random unknown binary MUST NOT be washed into a hashed ASCII name
    await expect(
      verifyImportedMediaBytes({
        rawRelPath: "assets/未知文件 1.bin",
        declaredExt: ".bin",
        bytes: Buffer.from("not-a-media-file"),
      }),
    ).rejects.toMatchObject({ code: "EXTENSION_NOT_ALLOWED" });

    // Random garbage renamed .png MUST be rejected
    await expect(
      verifyImportedMediaBytes({
        rawRelPath: "assets/伪装图片.png",
        declaredExt: ".png",
        bytes: Buffer.from("definitely-not-a-png"),
      }),
    ).rejects.toMatchObject({ code: "MEDIA_FORMAT_MISMATCH" });

    // A magic prefix alone does not make a truncated header a media container.
    for (const [ext, magic] of [
      [".ktx2", "ab4b5458203230bb0d0a1a0a"],
      [".woff2", "774f4632"],
      [".webm", "1a45dfa37765626d"],
      [".avif", "000000106674797061766966"],
      [".exr", "762f3101"],
    ] as const) {
      await expect(planAssetImport([{
        rawRelPath: "assets/伪装" + ext, bytes: Buffer.concat([Buffer.from(magic, "hex"), Buffer.alloc(128)]),
      }])).rejects.toMatchObject({ code: "MEDIA_FORMAT_MISMATCH" });
    }

    // GLB with external URI dependency MUST be rejected with EXTERNAL_GLB_DEPENDENCY
    await expect(
      verifyImportedMediaBytes({ rawRelPath: "assets/外置模型 1.glb", declaredExt: ".glb", bytes: externalGlb }),
    ).rejects.toMatchObject({ code: "EXTERNAL_GLB_DEPENDENCY" });
  });

  it("item339: admits only bound glTF buffers and rejects non-runtime dependencies and disguised content", async () => {
    const ws = await makeTempDir("pm-item339-buffer-");
    const assets = path.join(ws, "assets");
    await mkdir(assets);
    const prepare = () => prepareWorkspaceAssetImport({ workspaceDir: ws, engineId: "three-3d" });
    const buffer = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]);
    const setModel = (bytes: Buffer, hasView: boolean) => writeFile(path.join(assets, "car.gltf"), JSON.stringify({
      asset: { version: "2.0" }, buffers: [{ uri: "网格.bin", byteLength: bytes.length }],
      bufferViews: hasView ? [{ buffer: 0, byteLength: bytes.length }] : [],
    }));
    await writeFile(path.join(assets, "网格.bin"), buffer);
    await setModel(buffer, false);
    await expect(prepare()).rejects.toMatchObject({ code: "EXTENSION_NOT_ALLOWED" });
    for (const bad of [makeValidMp3(), Buffer.from("SQLite format 3\0data")]) {
      await setModel(bad, true);
      await writeFile(path.join(assets, "网格.bin"), bad);
      await expect(prepare()).rejects.toMatchObject({ code: "MEDIA_FORMAT_MISMATCH" });
      expect(await readFile(path.join(assets, "网格.bin"))).toEqual(bad);
    }
    await setModel(buffer, true);
    await writeFile(path.join(assets, "网格.bin"), buffer);
    const prepared = (await prepare())!;
    expect(prepared.plan.entries[0]?.verifiedExt).toBe("bin");
    expect(JSON.parse(prepared.rewrites[0]!.updatedContent).buffers[0].uri)
      .toBe(path.posix.relative("assets", prepared.plan.entries[0]!.targetRelPath));
    await writeFile(path.join(assets, "existing.glb"), buildMinimalValidGlb({ externalUri: "网格.bin" }));
    await expect(prepare()).rejects.toMatchObject({ code: "EXTERNAL_GLB_DEPENDENCY" });
    await expect(planAssetImport([{ rawRelPath: "assets/图.svg", bytes: Buffer.from("unrelated data <svg/>") }]))
      .rejects.toMatchObject({ code: "MEDIA_FORMAT_MISMATCH" });
    await expect(rewriteConsumerFileReferences({
      relPath: "assets/other.gltf", plan: prepared.plan,
      content: '{"asset":{"version":"2.0"},"images":[{"uri":"art-source/foo.png"}]}',
      allWorkspaceFiles: ["assets/art-source/foo.png"],
    })).rejects.toMatchObject({ code: "UNPROVABLE_REFERENCE" });
  });

  it("item339: keeps JSON trivia, precision, property names and inline HTML boundaries intact", async () => {
    const rawRelPath = "assets/图.png";
    const plan = await planAssetImport([{ rawRelPath, bytes: makeValidPng() }]);
    const target = plan.entries[0]!.targetRelPath;
    const rewrite = (relPath: string, content: string) =>
      rewriteConsumerFileReferences({ relPath, content, allWorkspaceFiles: [rawRelPath, relPath], plan });
    const json = '\ufeff{ "assets/图.png" : 9007199254740993, "__proto__": { "url": "assets/图.png" } }\r\n';
    expect(await rewrite("src/data.json", json)).toBe(json.replace('"url": "assets/图.png"', '"url": "' + target + '"'));
    for (const script of ["src/main.js", "src/main.ts"]) {
      const code = 'const lookup = { "assets/图.png": "assets/图.png" };';
      expect(await rewrite(script, code)).toBe('const lookup = { "assets/图.png": "' + target + '" };');
      await expect(rewrite(script, 'const img = "assets/" + name + ".png?v=2";'))
        .rejects.toMatchObject({ code: "UNPROVABLE_REFERENCE" });
    }
    const html = '<template><img src="assets/图.png"></template><script type="module">' +
      'const img = new URL("./assets/图.png?x=\\u003c/script>", import.meta.url)</script>';
    const output = await rewrite("index.html", html);
    expect(output).toContain('<img src="' + target + '">');
    expect(output).toContain('"./' + target + '?x=\\u003c/script>"');
    expect(output.match(/<\/script>/g)).toHaveLength(1);
  });

  it("item339: discovers public URLs using the same final base as rewriting and leaves ASCII projects alone", async () => {
    const ws = await makeTempDir("pm-item339-public-");
    const prepare = () => prepareWorkspaceAssetImport({ workspaceDir: ws, engineId: "phaser-2d" });
    for (const dir of ["assets", "public", "src"]) await mkdir(path.join(ws, dir));
    const png = makeValidPng();
    await writeFile(path.join(ws, "public", "old.png"), png);
    await writeFile(path.join(ws, "index.html"), '<img src="/old.png">');
    expect(await prepare()).toBeNull();
    await writeFile(path.join(ws, "index.html"), "<main></main>");
    await writeFile(path.join(ws, "public", "海报 图.png"), png);
    await writeFile(path.join(ws, "src", "main.ts"), 'const img = new URL("../public/海报%20图.png", import.meta.url);');
    const planned = (await prepare())!;
    expect(planned.plan.entries.map(e => e.rawRelPath)).toEqual(["public/海报 图.png"]);
    expect(planned.rewrites[0]!.updatedContent).toContain(path.posix.relative("assets", planned.plan.entries[0]!.targetRelPath));
    await writeFile(path.join(ws, "src", "main.ts"), 'const img = "public/" + name + ".png";');
    await expect(prepare()).rejects.toMatchObject({ code: "UNPROVABLE_REFERENCE" });
    expect(await readFile(path.join(ws, "public", "海报 图.png"))).toEqual(png);
  });

  it("item339: rejects double-encoding, encoded separators/dots, and unprovable dynamic references while keeping source intact", async () => {
    const png = makeValidPng(16, 16);
    const plan = await planAssetImport([{ rawRelPath: "assets/赛车贴图.png", bytes: png }]);

    // Single strict decode succeeds
    const single = decodeReferenceUrlOnceStrict("assets/%E8%B5%9B%E8%BD%A6%E8%B4%B4%E5%9B%BE.png?v=1#ok", {
      strictOnInvalidEncoding: true,
      filePath: "src/main.ts",
    });
    expect(single).toMatchObject({
      decodedPath: "assets/赛车贴图.png",
      suffix: "?v=1#ok",
      usedPercentDecoding: true,
    });

    // Double-encoding, encoded separators, encoded dot segments MUST fail
    for (const badRef of [
      "assets/%25E8%25B5%259B%25E8%25BD%25A6%25E8%25B4%25B4%25E5%259B%25BE.png",
      "assets/dir%2f赛车贴图.png",
      "assets/dir%5c赛车贴图.png",
      "assets/%2e%2e/赛车贴图.png",
      "assets/%2e/赛车贴图.png",
    ]) {
      expect(() =>
        decodeReferenceUrlOnceStrict(badRef, { strictOnInvalidEncoding: true, filePath: "index.html" }),
      ).toThrowError(AssetImportPathError);
    }

    // Unprovable dynamic JS & TS concatenations MUST reject without modifying source
    const dynamicCases = [
      'export function load(name: string) { return `assets/${name}.png`; }',
      'export function load(file: string) { return "assets/" + file; }',
      'const root = "assets/"; export function load(file: string) { return root + file; }',
      'export function load(file: string) { return `${file}.png?v=3`; }',
      'import poster from "../assets/赛车贴图.png";',
      'export function load(name: string) { return ["assets", name].join("/"); }',
      'export function load(dir: string) { return `${dir}/赛车贴图.png`; }',
    ];
    for (const code of dynamicCases) {
      await expect(
        rewriteConsumerFileReferences({
          relPath: "src/main.ts",
          content: code,
          plan,
          allWorkspaceFiles: ["src/main.ts", "assets/赛车贴图.png"],
        }),
      ).rejects.toMatchObject({ code: "UNPROVABLE_REFERENCE" });
    }
  });

  it("item339: enforces symlink rejection, size/depth/count limits, and skips Godot & offline art-source", async () => {
    const dir = await makeTempDir("pm-item339-limits-");
    const png = makeValidPng(16, 16);

    // 1. Symlink rejection
    if (process.platform !== "win32") {
      const outside = path.join(dir, "outside.png");
      await writeFile(outside, png);
      const ws = path.join(dir, "ws-symlink");
      await mkdir(path.join(ws, "assets"), { recursive: true });
      await symlink(outside, path.join(ws, "assets", "链接贴图.png"));
      await expect(
        prepareWorkspaceAssetImport({ workspaceDir: ws, engineId: "phaser-2d" }),
      ).rejects.toMatchObject({ code: "SYMLINK_FORBIDDEN" });
    }

    // 2. Depth limit (> 8 segments)
    await expect(
      planAssetImport([{ rawRelPath: "assets/a/b/c/d/e/f/g/赛车贴图.png", bytes: png }]),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });

    // 3. Size limit
    await expect(
      planAssetImport(
        [{ rawRelPath: "assets/赛车贴图.png", bytes: png }],
        { limits: { maxSingleFileBytes: 16 } },
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });

    // 4. File count limit
    await expect(
      planAssetImport(
        [{ rawRelPath: "assets/赛车贴图.png", bytes: png }],
        { existingWorkspacePaths: ["a.txt", "b.txt"], limits: { maxFiles: 2 } },
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });

    // 5. Godot engine & offline art-source stay untouched
    const godotWs = path.join(dir, "ws-godot");
    await mkdir(path.join(godotWs, "assets"), { recursive: true });
    await writeFile(path.join(godotWs, "assets", "赛车贴图.png"), png);
    expect(await prepareWorkspaceAssetImport({ workspaceDir: godotWs, engineId: "godot-4" })).toBeNull();

    const artWs = path.join(dir, "ws-art-source");
    await mkdir(path.join(artWs, "assets", "art-source"), { recursive: true });
    await writeFile(path.join(artWs, "assets", "art-source", "参考 原图.png"), png);
    expect(await prepareWorkspaceAssetImport({ workspaceDir: artWs, engineId: "three-3d" })).toBeNull();
  });

  it("item339: preserves concurrent external edits and rolls back owned changes cleanly on conflict", async () => {
    const ws = await makeTempDir("pm-item339-conflict-");
    const png = makeValidPng(24, 24);
    await mkdir(path.join(ws, "assets"), { recursive: true });
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(path.join(ws, "assets", "赛车贴图.png"), png);
    const originalMain = 'export const tex = "assets/赛车贴图.png";\n';
    await writeFile(path.join(ws, "src", "main.ts"), originalMain);

    const prepared = await prepareWorkspaceAssetImport({ workspaceDir: ws, engineId: "phaser-2d" });
    expect(prepared).not.toBeNull();
    const targetRel = prepared!.plan.entries[0]!.targetRelPath;

    // Case A: Concurrent external edit to `src/main.ts` right before consumer write ->
    // MUST throw WorkspaceEditConflictError, preserve concurrent edit, and remove newly installed target!
    const concurrentMain = 'export const tex = "assets/赛车贴图.png";\n// concurrent user edit\n';
    await expect(
      applyWorkspaceAssetImportTransaction({
        canonicalWorkspaceDir: ws,
        plan: prepared!.plan,
        rewrites: prepared!.rewrites,
        onStep: async (step) => {
          if (step.phase === "before_write_consumer" && step.relPath === "src/main.ts") {
            await writeFile(path.join(ws, "src", "main.ts"), concurrentMain);
          }
        },
      }),
    ).rejects.toBeInstanceOf(WorkspaceEditConflictError);

    expect(await readFile(path.join(ws, "src", "main.ts"), "utf8")).toBe(concurrentMain);
    expect(await readFile(path.join(ws, "assets", "赛车贴图.png"))).toEqual(png);
    await expect(lstat(path.join(ws, ...targetRel.split("/")))).rejects.toMatchObject({ code: "ENOENT" });

    // Case B: Concurrent external edit to `assets/赛车贴图.png` right before unlink ->
    // MUST preserve modified source file and roll back `src/main.ts` and target!
    await writeFile(path.join(ws, "src", "main.ts"), originalMain);
    const prepared2 = await prepareWorkspaceAssetImport({ workspaceDir: ws, engineId: "phaser-2d" });
    const concurrentPng = makeValidPng(24, 24, [250, 20, 20]);
    await expect(
      applyWorkspaceAssetImportTransaction({
        canonicalWorkspaceDir: ws,
        plan: prepared2!.plan,
        rewrites: prepared2!.rewrites,
        onStep: async (step) => {
          if (step.phase === "before_unlink_source" && step.relPath === "assets/赛车贴图.png") {
            await writeFile(path.join(ws, "assets", "赛车贴图.png"), concurrentPng);
          }
        },
      }),
    ).rejects.toBeInstanceOf(WorkspaceEditConflictError);

    expect(await readFile(path.join(ws, "assets", "赛车贴图.png"))).toEqual(concurrentPng);
    expect(await readFile(path.join(ws, "src", "main.ts"), "utf8")).toBe(originalMain);
    await expect(lstat(path.join(ws, ...prepared2!.plan.entries[0]!.targetRelPath.split("/")))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("item339: detects changed targets after install, keeps same-byte replacement inodes and restores independent files", async () => {
    for (const sameBytes of [true, false]) {
      const ws = await makeTempDir("pm-item339-late-conflict-");
      const raw = "assets/原图.png";
      const main = 'const image = "assets/原图.png";';
      const png = makeValidPng();
      await mkdir(path.join(ws, "assets"));
      await mkdir(path.join(ws, "src"));
      await writeFile(path.join(ws, raw), png);
      await writeFile(path.join(ws, "src/main.js"), main);
      const prepared = (await prepareWorkspaceAssetImport({ workspaceDir: ws, engineId: "phaser-2d" }))!;
      const target = path.join(ws, prepared.plan.entries[0]!.targetRelPath);
      const other = sameBytes ? png : makeValidPng(16, 16);
      let replacementIno: bigint | undefined;
      await expect(applyWorkspaceAssetImportTransaction({
        canonicalWorkspaceDir: ws, ...prepared,
        onStep: async step => {
          if (step.phase !== "after_install_complete") return;
          const edit = path.join(ws, "editor-save");
          await writeFile(edit, other);
          replacementIno = (await lstat(edit, { bigint: true })).ino;
          await rename(edit, target);
        },
      })).rejects.toBeInstanceOf(WorkspaceEditConflictError);
      expect((await lstat(target, { bigint: true })).ino).toBe(replacementIno);
      expect(await readFile(target)).toEqual(other);
      expect(await readFile(path.join(ws, raw))).toEqual(png);
      expect(await readFile(path.join(ws, "src/main.js"), "utf8")).toBe(main);
      const saved = (await readdir(path.join(ws, ".pressmake"))).find(name => name.startsWith("asset-import-"));
      expect(await readFile(path.join(ws, ".pressmake", saved!, "backup", raw))).toEqual(png);
    }
  });

  it("item339: retains late edits through open source handles instead of deleting them during cleanup", async () => {
    if (process.platform === "win32") return;
    const ws = await makeTempDir("pm-item339-late-save-");
    const raw = "assets/原图.png";
    await mkdir(path.join(ws, "assets"));
    const png = makeValidPng();
    await writeFile(path.join(ws, raw), png);
    const editor = await open(path.join(ws, raw), "r+");
    try {
      const prepared = (await prepareWorkspaceAssetImport({ workspaceDir: ws, engineId: "three-3d" }))!;
      const tx = await applyWorkspaceAssetImportTransaction({ canonicalWorkspaceDir: ws, ...prepared });
      const edited = makeValidPng(17, 17);
      await editor.truncate(0);
      await editor.writeFile(edited);
      await expect(tx.cleanupBackup()).rejects.toBeInstanceOf(WorkspaceEditConflictError);
      expect(await readFile(path.join(tx.backupDir, raw))).toEqual(png);
      expect((await editor.stat()).nlink).toBeGreaterThan(0);
      expect(await readFile(path.join(ws, prepared.plan.entries[0]!.targetRelPath))).toEqual(png);
    } finally {
      await editor.close();
    }
  });

  it("item339: runs full StudioHost Workshop & external adoption -> Phaser & Three build -> seal -> ZIP/single HTML, preserves safe digest, and rejects raw unsafe RPC paths", async () => {
    const root = await makeTempDir("pm-item339-host-");
    const extAssetsDir = path.join(root, "external-assets");
    await mkdir(extAssetsDir, { recursive: true });

    const carPng = makeValidPng(192, 128, [220, 40, 40]);
    const posterPng = makeValidPng(64, 64, [30, 180, 90]);
    const bgmMp3 = makeValidMp3(5);
    const jumpWav = makeValidWav();
    const carGlb = buildMinimalValidGlb({ name: "CarBody", triangles: 2 });
    const badExternalGlb = buildMinimalValidGlb({ name: "BrokenCar", externalUri: "赛车贴图.png" });

    const extPngPath = path.join(extAssetsDir, "赛车贴图.png");
    const extMp3Path = path.join(extAssetsDir, "背景音乐 1.mp3");
    const extDisguisedWavPath = path.join(extAssetsDir, "伪装音效 1.wav");
    const extWavPath = path.join(extAssetsDir, "跳跃 音效.wav");
    const extGlbPath = path.join(extAssetsDir, "赛车模型 1.glb");
    const extBadGlbPath = path.join(extAssetsDir, "外置依赖 1.glb");

    await writeFile(extPngPath, carPng);
    await writeFile(extMp3Path, bgmMp3);
    await writeFile(extDisguisedWavPath, bgmMp3); // .mp3 renamed .wav!
    await writeFile(extWavPath, jumpWav);
    await writeFile(extGlbPath, carGlb);
    await writeFile(extBadGlbPath, badExternalGlb);

    const host = new StudioHost({ playtest: makePassingPlaytest() });
    try {
      // =========================================================================
      // 1. Phaser 2D: Safe ASCII baseline + Workshop Chinese/space imports + External Edit Adoption
      // =========================================================================
      const phaserDir = path.join(root, "phaser-proj");
      const createdPhaser = await host.createProject({
        targetDir: phaserDir,
        name: "Item 339 Phaser",
        engineId: "phaser-2d",
        skeletonId: "pixel-dash",
        autoBootstrapV1: false,
      });
      const phaserScope = {
        projectId: createdPhaser.project.projectId,
        projectSessionId: createdPhaser.projectSessionId,
      };
      const phaserV1 = await host.ensureV1Bootstrapped(phaserScope);
      expect(phaserV1?.committed).toBe(true);
      const safeDigestBefore = phaserV1!.revision!.artifactDigestHex;

      // Re-opening project MUST NOT silently mutate workspace or change digest
      await host.closeProject();
      const reopenedPhaser = await host.openProject({ projectDir: phaserDir, autoBootstrapV1: false });
      const phaserScope2 = {
        projectId: reopenedPhaser.project.projectId,
        projectSessionId: reopenedPhaser.projectSessionId,
      };
      expect(reopenedPhaser.revisions.find((r) => r.revision === 1)?.artifactDigestHex).toBe(safeDigestBefore);

      // Raw unsafe paths submitted directly to RPCs MUST still be rejected!
      const snapAfterOpen = await host.getProjectState();
      await expect(
        host.submitManualFileEdit({
          ...phaserScope2,
          expectedRevision: 1,
          expectedCasVersion: snapAfterOpen.pointers.casVersion,
          edits: [{ path: "assets/赛车贴图.png", content: "fake" }],
        }),
      ).resolves.toMatchObject({
        committed: false,
        errorCode: "SANDBOX_VIOLATION",
        keptRevision: 1,
      });

      await expect(
        host.adoptVerifiedAssetToSession({
          ...phaserScope2,
          slotId: "hero-fox",
          sourceFilePath: extPngPath,
          adoptedPath: "assets/赛车贴图.png",
        }),
      ).rejects.toThrow(/Unsafe|Invalid|segment/i);

      await expect(
        host.synthesizeProceduralAudio({
          ...phaserScope2,
          preset: "coin",
          adoptIntoProject: true,
          outputPath: "assets/audio/背景音乐 1.wav",
          expectedRevision: 1,
          expectedCasVersion: snapAfterOpen.pointers.casVersion,
        }),
      ).rejects.toThrow(/Unsafe|Invalid|segment/i);

      // Workshop import with Chinese/space external PNG -> ASCII slot path
      const heroSlot = snapAfterOpen.assetsManifest!.slots.find((s) => s.slotId === "hero-fox")!;
      const imgAdopt = await host.importAndAdoptLocalAsset({
        ...phaserScope2,
        slotId: heroSlot.slotId,
        sourceFilePath: extPngPath,
        expectedRevision: 1,
        expectedCasVersion: snapAfterOpen.pointers.casVersion,
      });
      expect(imgAdopt.committed).toBe(true);

      // Workshop audio import: disguised .mp3 renamed .wav MUST fail, valid Chinese/space WAV succeeds!
      const afterImg = await host.getProjectState();
      const jumpSlot = afterImg.assetsManifest!.slots.find((s) => s.audioEvent?.cue === "jump")!;
      await expect(
        host.importAndAdoptLocalAsset({
          ...phaserScope2,
          slotId: jumpSlot.slotId,
          sourceFilePath: extDisguisedWavPath,
          expectedRevision: afterImg.pointers.previewRev!,
          expectedCasVersion: afterImg.pointers.casVersion,
        }),
      ).rejects.toThrow(/PCM|format|disguised/i);

      const wavAdopt = await host.importAndAdoptLocalAsset({
        ...phaserScope2,
        slotId: jumpSlot.slotId,
        sourceFilePath: extWavPath,
        expectedRevision: afterImg.pointers.previewRev!,
        expectedCasVersion: afterImg.pointers.casVersion,
      });
      expect(wavAdopt.committed).toBe(true);

      // Also verify Workshop local `.mp3` adoption with external Chinese/space filename `背景音乐 1.mp3`
      const beforeBgmRegister = await host.getProjectState();
      const bgmManifest = beforeBgmRegister.assetsManifest!;
      const initialBgmPath = "assets/audio/bgm-main.mp3";
      await writeFile(path.join(phaserDir, "assets", "audio", "bgm-main.mp3"), bgmMp3);
      await writeFile(
        path.join(phaserDir, "src", "assets.manifest.json"),
        `${JSON.stringify(
          {
            ...bgmManifest,
            slots: [
              ...bgmManifest.slots,
              {
                slotId: "bgm-main",
                kind: "audio",
                label: "Main BGM",
                adoptedHash: sha256Hex(bgmMp3),
                adoptedPath: initialBgmPath,
                provenance: { source: "user-upload", license: "user-supplied" },
              },
            ],
          },
          null,
          2,
        )}\n`,
      );
      const regBgm = await host.resolveExternalWorkspaceChanges({
        ...phaserScope2,
        expectedCasVersion: beforeBgmRegister.pointers.casVersion,
        mode: "adopt",
        summary: "Register BGM audio slot",
      });
      expect(regBgm.ok, regBgm.turnResult?.errorMessage).toBe(true);
      const afterRegBgm = await host.getProjectState();
      const newMp3Bytes = makeValidMp3(7);
      await writeFile(extMp3Path, newMp3Bytes);
      const mp3WorkshopAdopt = await host.importAndAdoptLocalAsset({
        ...phaserScope2,
        slotId: "bgm-main",
        sourceFilePath: extMp3Path,
        expectedRevision: afterRegBgm.pointers.previewRev!,
        expectedCasVersion: afterRegBgm.pointers.casVersion,
      });
      expect(mp3WorkshopAdopt.committed, mp3WorkshopAdopt.errorMessage).toBe(true);
      const afterMp3Workshop = await host.getProjectState();
      expect(
        afterMp3Workshop.assetsManifest?.slots.find((s) => s.slotId === "bgm-main"),
      ).toMatchObject({
        adoptedPath: initialBgmPath,
        adoptedHash: sha256Hex(newMp3Bytes),
      });

      // External edit adoption with loose `assets/赛车贴图.png`, `assets/背景音乐 1.mp3`,
      // referenced `public/海报 贴图.png`, AND unreferenced `public/unreferenced.png`!
      const beforeExt = await host.getProjectState();
      await writeFile(path.join(phaserDir, "assets", "赛车贴图.png"), carPng);
      await writeFile(path.join(phaserDir, "assets", "背景音乐 1.mp3"), bgmMp3);
      await mkdir(path.join(phaserDir, "public"), { recursive: true });
      await writeFile(path.join(phaserDir, "public", "海报 贴图.png"), posterPng);
      await writeFile(path.join(phaserDir, "public", "unreferenced.png"), posterPng);

      const mainTsPath = path.join(phaserDir, "src", "main.ts");
      const origMainTs = await readFile(mainTsPath, "utf8");
      await writeFile(
        mainTsPath,
        `${origMainTs}\nexport const __item339Refs = ["assets/赛车贴图.png?v=1", "./assets/%E8%83%8C%E6%99%AF%E9%9F%B3%E4%B9%90%201.mp3", "public/海报 贴图.png"];\n`,
      );
      const styleCssPath = path.join(phaserDir, "src", "style.css");
      const origStyleCss = await readFile(styleCssPath, "utf8");
      await writeFile(styleCssPath, `${origStyleCss}\n.item339-bg { background-image: url("./赛车贴图.png"); }\n`);

      const extRes = await host.resolveExternalWorkspaceChanges({
        ...phaserScope2,
        expectedCasVersion: beforeExt.pointers.casVersion,
        mode: "adopt",
        summary: "Adopt Chinese and space assets",
      });
      expect(extRes.ok, extRes.turnResult?.errorMessage).toBe(true);
      const adoptedRev = extRes.revision!;

      // Export ZIP + Single HTML and verify 100% ASCII paths, exact bytes, rewritten refs, and NO blanket public/ copy!
      const phaserZipPath = path.join(root, "phaser-item339.zip");
      const phaserHtmlPath = path.join(root, "phaser-item339.html");
      await host.exportRevisionZip({ ...phaserScope2, revision: adoptedRev, outZipPath: phaserZipPath });
      await host.exportSingleFileHtml({ ...phaserScope2, revision: adoptedRev, outHtmlPath: phaserHtmlPath });

      const zipEntries = extractZipEntries(await readFile(phaserZipPath));
      for (const relPath of zipEntries.keys()) {
        expect(validateSafeRelativeArtifactPath(relPath).ok, `artifact path must be safe ASCII: ${relPath}`).toBe(true);
      }

      const expectedCarTarget = computeDeterministicImportedAssetPath("assets/赛车贴图.png", sha256Hex(carPng), "png");
      const expectedMp3Target = computeDeterministicImportedAssetPath("assets/背景音乐 1.mp3", sha256Hex(bgmMp3), "mp3");
      const expectedPublicTarget = computeDeterministicImportedAssetPath("public/海报 贴图.png", sha256Hex(posterPng), "png");

      expect(zipEntries.get(expectedCarTarget)?.equals(carPng)).toBe(true);
      expect(zipEntries.get(expectedMp3Target)?.equals(bgmMp3)).toBe(true);
      expect(zipEntries.get(expectedPublicTarget)?.equals(posterPng)).toBe(true);
      // Unreferenced public/ file MUST NOT be copied into the artifact!
      expect([...zipEntries.keys()].some((k) => k.includes("unreferenced"))).toBe(false);

      const builtMainJs = zipEntries.get("assets/main.js")!.toString("utf8");
      expect(builtMainJs).toContain(expectedCarTarget);
      expect(builtMainJs).toContain(expectedMp3Target);
      expect(builtMainJs).toContain(expectedPublicTarget);
      expect(builtMainJs).not.toContain("赛车贴图.png");
      expect(builtMainJs).not.toContain("背景音乐 1.mp3");

      const builtStyleCss = zipEntries.get("assets/style.css")!.toString("utf8");
      expect(builtStyleCss).toContain(path.posix.relative("assets", expectedCarTarget));

      const singleHtml = await readFile(phaserHtmlPath, "utf8");
      expect(singleHtml).toContain(expectedCarTarget);
      expect(singleHtml).toContain(expectedMp3Target);
      expect(singleHtml).toContain(expectedPublicTarget);

      await host.closeProject();

      // =========================================================================
      // 2. Three.js 3D: External adoption with Chinese/space PNG + MP3 + GLB & failed-build rollback
      // =========================================================================
      const threeDir = path.join(root, "three-proj");
      const createdThree = await host.createProject({
        targetDir: threeDir,
        name: "Item 339 Three",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      const threeScope = {
        projectId: createdThree.project.projectId,
        projectSessionId: createdThree.projectSessionId,
      };
      const threeV1 = await host.ensureV1Bootstrapped(threeScope);
      expect(threeV1?.committed).toBe(true);
      const threeSnap1 = await host.getProjectState();

      // First verify external-URI GLB is rejected cleanly without mutating workspace
      await mkdir(path.join(threeDir, "assets"), { recursive: true });
      await writeFile(path.join(threeDir, "assets", "外置模型 1.glb"), badExternalGlb);
      await expect(
        host.resolveExternalWorkspaceChanges({
          ...threeScope,
          expectedCasVersion: threeSnap1.pointers.casVersion,
          mode: "adopt",
        }),
      ).rejects.toMatchObject({ code: "EXTERNAL_GLB_DEPENDENCY" });
      expect(await readFile(path.join(threeDir, "assets", "外置模型 1.glb"))).toEqual(badExternalGlb);
      await rm(path.join(threeDir, "assets", "外置模型 1.glb"));

      // Verify failed Three build rolls back owned asset import normalization cleanly!
      const threeMainPath = path.join(threeDir, "src", "main.ts");
      const origThreeMain = await readFile(threeMainPath, "utf8");
      await writeFile(path.join(threeDir, "assets", "赛车贴图.png"), carPng);
      await writeFile(
        threeMainPath,
        `${origThreeMain}\nconst brokenType: number = "assets/赛车贴图.png";\nvoid brokenType;\n`,
      );
      const failedAdopt = await host.resolveExternalWorkspaceChanges({
        ...threeScope,
        expectedCasVersion: threeSnap1.pointers.casVersion,
        mode: "adopt",
      });
      expect(failedAdopt.ok).toBe(false);
      // Original file & source must be restored on failed turn!
      expect(await readFile(path.join(threeDir, "assets", "赛车贴图.png"))).toEqual(carPng);
      expect(await readFile(threeMainPath, "utf8")).toContain('"assets/赛车贴图.png"');

      // Now fix TypeScript code and adopt PNG + MP3 + GLB cleanly!
      await writeFile(path.join(threeDir, "assets", "背景音乐 1.mp3"), bgmMp3);
      await writeFile(path.join(threeDir, "assets", "赛车模型 1.glb"), carGlb);
      await writeFile(
        threeMainPath,
        `${origThreeMain}\nexport const __item339ThreeAssets: readonly string[] = ["assets/赛车贴图.png", "assets/背景音乐 1.mp3", "./assets/赛车模型 1.glb"];\n`,
      );
      const threeAdopted = await host.resolveExternalWorkspaceChanges({
        ...threeScope,
        expectedCasVersion: threeSnap1.pointers.casVersion,
        mode: "adopt",
      });
      expect(threeAdopted.ok, threeAdopted.turnResult?.errorMessage).toBe(true);

      const threeZipPath = path.join(root, "three-item339.zip");
      await host.exportRevisionZip({
        ...threeScope,
        revision: threeAdopted.revision!,
        outZipPath: threeZipPath,
      });
      const threeZip = extractZipEntries(await readFile(threeZipPath));
      for (const relPath of threeZip.keys()) {
        expect(validateSafeRelativeArtifactPath(relPath).ok, `3D artifact path must be safe ASCII: ${relPath}`).toBe(true);
      }
      const expectedThreeGlb = computeDeterministicImportedAssetPath("assets/赛车模型 1.glb", sha256Hex(carGlb), "glb");
      expect(threeZip.get(expectedCarTarget)?.equals(carPng)).toBe(true);
      expect(threeZip.get(expectedMp3Target)?.equals(bgmMp3)).toBe(true);
      expect(threeZip.get(expectedThreeGlb)?.equals(carGlb)).toBe(true);
      expect(threeZip.get("assets/main.js")!.toString("utf8")).toContain(expectedThreeGlb);

      // Also verify Workshop local GLB adoption with Chinese/space filename `赛车模型 1.glb`
      // AND rejection of external-URI GLB `外置依赖 1.glb` in Workshop!
      const afterThreeAdopted = await host.getProjectState();
      const threeManifest = afterThreeAdopted.assetsManifest!;
      const modelSlotPath = "assets/hero-car.glb";
      await writeFile(path.join(threeDir, "assets", "hero-car.glb"), carGlb);
      await writeFile(
        path.join(threeDir, "src", "assets.manifest.json"),
        `${JSON.stringify(
          {
            ...threeManifest,
            slots: [
              ...threeManifest.slots,
              {
                slotId: "hero-car",
                kind: "model3d",
                label: "Hero Car",
                adoptedHash: sha256Hex(carGlb),
                adoptedPath: modelSlotPath,
                provenance: { source: "user-upload", license: "Unspecified; user-supplied model" },
              },
            ],
          },
          null,
          2,
        )}\n`,
      );
      const regModel = await host.resolveExternalWorkspaceChanges({
        ...threeScope,
        expectedCasVersion: afterThreeAdopted.pointers.casVersion,
        mode: "adopt",
        summary: "Register hero-car GLB slot",
      });
      expect(regModel.ok, regModel.turnResult?.errorMessage).toBe(true);

      const afterRegModel = await host.getProjectState();
      await expect(
        host.importAndAdoptLocalAsset({
          ...threeScope,
          slotId: "hero-car",
          sourceFilePath: extBadGlbPath,
          expectedRevision: afterRegModel.pointers.previewRev!,
          expectedCasVersion: afterRegModel.pointers.casVersion,
        }),
      ).rejects.toThrow(/external|自包含|无法读取/i);

      const updatedCarGlb = buildMinimalValidGlb({ name: "CarBodyV2", triangles: 2 });
      await writeFile(extGlbPath, updatedCarGlb);
      const glbWorkshopAdopt = await host.importAndAdoptLocalAsset({
        ...threeScope,
        slotId: "hero-car",
        sourceFilePath: extGlbPath,
        expectedRevision: afterRegModel.pointers.previewRev!,
        expectedCasVersion: afterRegModel.pointers.casVersion,
      });
      expect(glbWorkshopAdopt.committed, glbWorkshopAdopt.errorMessage).toBe(true);
      const afterGlbWorkshop = await host.getProjectState();
      expect(
        afterGlbWorkshop.assetsManifest?.slots.find((s) => s.slotId === "hero-car"),
      ).toMatchObject({
        adoptedPath: modelSlotPath,
        adoptedHash: sha256Hex(updatedCarGlb),
      });
    } finally {
      await host.closeProject();
    }
  }, 120_000);

  it("allows local workspace asset import above cloud 15 MiB single-file and 100 MiB total caps by default", async () => {
    expect(LOCAL_ASSET_IMPORT_LIMITS.maxSingleFileBytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(LOCAL_ASSET_IMPORT_LIMITS.maxTotalBytes).toBe(Number.MAX_SAFE_INTEGER);

    const baseGlb = buildMinimalValidGlb({ name: "FlagshipHero", triangles: 2 });
    const extensionChunk = Buffer.alloc(16 * 1024 * 1024);
    extensionChunk.writeUInt32LE(extensionChunk.length - 8, 0);
    extensionChunk.writeUInt32LE(0x4e4b4e55, 4);
    const largeGlb = Buffer.concat([baseGlb, extensionChunk]);
    largeGlb.writeUInt32LE(largeGlb.length, 8);
    expect(largeGlb.byteLength).toBeGreaterThan(15 * 1024 * 1024);

    const verified = await verifyImportedMediaBytes({
      rawRelPath: "assets/高精度赛车.glb",
      declaredExt: ".glb",
      bytes: largeGlb,
    });
    expect(verified).toMatchObject({ verifiedExt: "glb", mediaType: "model/gltf-binary" });

    const plan = await planAssetImport(
      [{ rawRelPath: "assets/高精度赛车.glb", bytes: largeGlb }],
      { existingWorkspaceBytes: 100 * 1024 * 1024 },
    );
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0]!.bytes).toBe(largeGlb.byteLength);

    await expect(
      planAssetImport(
        [{ rawRelPath: "assets/高精度赛车.glb", bytes: largeGlb }],
        { limits: { maxSingleFileBytes: 15 * 1024 * 1024 } },
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
  });
});
