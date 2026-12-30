import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema } from "@pressmake/protocol";
import { StudioHost } from "@pressmake/studio-host";
import { createMcpStudioSession, dispatchMcpStudioTool, servePressMakeMcpStdio, type McpStudioSession } from "./mcp-server.js";

function makePassingPlaytest(): PlaytestExecutor {
  const png1x1 = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([0, 120, 255, 255]) });
  return {
    suiteVersion: "1.0.0",
    async run(params) {
      const frameDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(frameDir, { recursive: true });
      const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
      await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png1x1)));
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-mcp-${Math.random().toString(36).slice(2)}`,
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
        durationMs: 15,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("@pressmake/cli local stdio MCP server", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it("verifies offline kit and Draco writes and keeps rejected assets out of the workspace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-mcp-assets-"));
    dirs.push(root);
    const projectDir = path.join(root, "game");
    const host = new StudioHost({ playtest: makePassingPlaytest(), blenderExecutor: null });
    await host.createProject({ targetDir: projectDir, name: "Offline", engineId: "three-3d",
      skeletonId: "blank", autoBootstrapV1: false });
    await host.closeProject();
    const session = await createMcpStudioSession(projectDir, { host });
    const call = async (tool: string, args = {}) => {
      const result = await dispatchMcpStudioTool(session, tool, args);
      return { error: result.isError, data: JSON.parse(result.content[0]!.text) };
    };
    try {
      expect((await call("pressmake_context", { action: "blender_capabilities" })).data.available).toBe(false);
      const capabilities = (await call("pressmake_list_skills")).data;
      expect(capabilities.availableTools).not.toContain("run_blender_asset_job");
      expect(capabilities.availableTools).toContain("optimize_glb_asset");
      const kit = await call("materialize_art_kit", { assetIds: ["hdri/alpine-day", "pbr/asphalt/diff"] });
      expect(kit.error, JSON.stringify(kit.data.error)).toBe(false);
      expect(kit.data.assetResult.copied).toHaveLength(2);
      for (const file of kit.data.assetResult.copied) {
        expect(file.destinationRelPath).toMatch(/^assets\/art-kit\//);
        expect((await readFile(path.join(projectDir, file.destinationRelPath))).length).toBe(file.bytes);
      }
      const inputPath = "assets/models/test.glb", outputPath = "assets/models/compressed.glb";
      expect((await call("pressmake_generate_3d_prop", { preset: "crystal", outputPath: inputPath })).error).toBe(false);
      const original = await readFile(path.join(projectDir, inputPath));
      const optimized = await call("optimize_glb_asset", { inputPath, outputPath });
      expect(optimized.error, JSON.stringify(optimized.data.error)).toBe(false);
      expect(optimized.data.verificationTrack).toBe("full_gate");
      expect(optimized.data.assetResult).toMatchObject({
        outputPath, draco: { fullCoverage: true }, originalBytes: original.length,
        triangleCount: expect.any(Number), bounds: { size: expect.any(Array) },
      });
      const rev = (await session.getSnapshot()).pointers.previewRev;
      for (const target of [inputPath, "src/misplaced.glb", "assets/../escape.glb", "assets/test.py"]) {
        expect((await call("optimize_glb_asset", { inputPath, outputPath: target })).error).toBe(true);
      }
      expect((await call("materialize_art_kit", { assetIds: ["../escape"] })).error).toBe(true);
      expect((await call("run_blender_asset_job", { scriptSource: "pass", outputPath: "assets/bad.glb" })).error).toBe(true);
      expect((await session.getSnapshot()).pointers.previewRev).toBe(rev);
      expect(await readFile(path.join(projectDir, inputPath))).toEqual(original);
      await expect(readFile(path.join(projectDir, "assets/bad.glb"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await session.close();
    }
  }, 60_000);

  it("handles MCP JSON-RPC 2.0 lifecycle, verified edit/diff/rollback/asset/SFX/export tools, and workspace export containment", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-mcp-server-"));
    dirs.push(root);
    const projectDir = path.join(root, "game");

    // Bootstrap v1 project
    const setupHost = new StudioHost({ playtest: makePassingPlaytest() });
    const created = await setupHost.createProject({
      targetDir: projectDir,
      name: "MCP Test Game",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    const v1 = await setupHost.ensureV1Bootstrapped({ projectId: created.project.projectId });
    expect(v1?.committed).toBe(true);
    await setupHost.closeProject();

    const simulateGame = vi.fn(async () => ({
      ok: true, seedsRun: 2, bootPassRate: 1, startPassRate: 1, inputDivergenceRate: 1,
      meanScore: 10, minScore: 5, maxScore: 15, meanTicks: 24, perSeed: [], summary: "passed", durationMs: 500,
    }));
    const session = await createMcpStudioSession(projectDir, {
      host: new StudioHost({ playtest: makePassingPlaytest(), simulateGame }),
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const responses = new Map<number | string | null, Record<string, unknown>>();
    const waiters = new Map<number | string | null, (msg: Record<string, unknown>) => void>();
    let outBuf = "";
    output.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      let nl: number;
      while ((nl = outBuf.indexOf("\n")) >= 0) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const key = (msg.id ?? null) as number | string | null;
        const w = waiters.get(key);
        if (w) {
          waiters.delete(key);
          w(msg);
        } else {
          responses.set(key, msg);
        }
      }
    });

    const rpc = (id: number, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const existing = responses.get(id);
      if (existing) {
        responses.delete(id);
        return Promise.resolve(existing);
      }
      const p = new Promise<Record<string, unknown>>((resolve) => waiters.set(id, resolve));
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
      return p;
    };

    const server = servePressMakeMcpStdio({ session, input, output });
    try {
      const init = await rpc(1, "initialize", { protocolVersion: "2025-06-18" });
      expect((init.result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");

      // Notification must NOT emit any response
      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      const ping = await rpc(2, "ping");
      expect(ping.result).toEqual({});

      const toolsList = await rpc(3, "tools/list");
      const tools = (toolsList.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
        "blender_capabilities", "materialize_art_kit", "optimize_glb_asset",
      ]));
      expect(tools.map(t => t.name)).toContain("pressmake_simulate_game");
      const sim = await rpc(33, "tools/call", { name: "pressmake_simulate_game", arguments: { seeds: [1, 7] } });
      expect(sim.result).toMatchObject({ isError: false });
      expect(simulateGame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        seeds: [1, 7], sceneId: "rooftop-run", gameplayMode: "action",
      }));
      expect(tools.map((t) => t.name)).toContain("pressmake_write_and_verify");
      expect(tools.map((t) => t.name)).toContain("pressmake_export_html");
      expect(tools.map((t) => t.name)).toContain("pressmake_list_skills");
      expect(tools.map((t) => t.name)).toContain("pressmake_generate_3d_prop");
      expect(tools.filter((tool) => tool.name.startsWith("pressmake_export_"))).toEqual([
        expect.objectContaining({ description: expect.stringContaining(".pressmake/exports/") }),
        expect.objectContaining({ description: expect.stringContaining(".pressmake/exports/") }),
      ]);

      // 1. Read project info + files
      const infoCall = await rpc(4, "tools/call", { name: "pressmake_project_info", arguments: {} });
      const infoPayload = JSON.parse(
        (infoCall.result as { content: Array<{ text: string }> }).content[0]!.text,
      );
      expect(infoPayload.project.name).toBe("MCP Test Game");
      expect(infoPayload.pointers.previewRev).toBe(1);

      const mainRead = await rpc(5, "tools/call", { name: "pressmake_read_file", arguments: { path: "src/main.ts" } });
      const mainContent = JSON.parse(
        (mainRead.result as { content: Array<{ text: string }> }).content[0]!.text,
      ).content as string;

      // 2. Verified write -> v2
      const writeCall = await rpc(6, "tools/call", {
        name: "pressmake_write_and_verify",
        arguments: {
          edits: [{ path: "src/main.ts", content: `${mainContent}\n// MCP verified comment\n` }],
          summary: "Add MCP comment",
        },
      });
      expect((writeCall.result as { isError: boolean }).isError).toBe(false);
      const writePayload = JSON.parse((writeCall.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(writePayload.revision.revision).toBe(2);

      // 3. Revision diff v1 -> v2
      const diffCall = await rpc(7, "tools/call", {
        name: "pressmake_revision_diff",
        arguments: { revision: 2, compareToRevision: 1 },
      });
      const diffPayload = JSON.parse((diffCall.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(diffPayload.fileDiff.filesChanged).toBeGreaterThanOrEqual(1);

      // 4. Generate SFX -> v3
      const sfxCall = await rpc(8, "tools/call", {
        name: "pressmake_generate_sfx",
        arguments: { preset: "laser", outputPath: "assets/audio/mcp_laser.wav", seed: 5 },
      });
      expect((sfxCall.result as { isError: boolean }).isError).toBe(false);

      // 4b. M11: List skills & generate procedural 3D .glb prop -> v4
      const skillsCall = await rpc(81, "tools/call", {
        name: "pressmake_list_skills",
        arguments: {},
      });
      expect((skillsCall.result as { isError: boolean }).isError).toBe(false);
      const skillsPayload = JSON.parse((skillsCall.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(skillsPayload.count).toBeGreaterThanOrEqual(4);
      expect(skillsPayload.skills.map((s: { slug: string }) => s.slug)).toContain("visual-juice-vfx");

      const prop3dCall = await rpc(82, "tools/call", {
        name: "pressmake_generate_3d_prop",
        arguments: {
          preset: "crystal",
          outputPath: "assets/models/mcp_crystal.glb",
          primaryHex: "#38BDF8",
          accentHex: "#A855F7",
          scale: 1.2,
          seed: 7,
        },
      });
      expect((prop3dCall.result as { isError: boolean }).isError).toBe(false);
      const prop3dPayload = JSON.parse((prop3dCall.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(prop3dPayload.committed).toBe(true);
      expect(prop3dPayload.glbDataUrl).toBeUndefined();
      expect(prop3dPayload.report.valid).toBe(true);
      expect(prop3dPayload.report.triangleCount).toBeGreaterThanOrEqual(12);

      // Both exporters are contained in the same CAS-excluded directory.
      const exportDir = path.join(projectDir, ".pressmake", "exports");
      const outsideDir = path.join(root, "outside-mcp");
      await mkdir(exportDir, { recursive: true });
      await mkdir(outsideDir);
      await symlink(outsideDir, path.join(exportDir, "linked"), process.platform === "win32" ? "junction" : "dir");
      const trackedIndex = await readFile(path.join(projectDir, "index.html"));
      const trackedZipPath = path.join(projectDir, "assets", "release.zip");
      await writeFile(trackedZipPath, "tracked archive fixture");
      for (const [tool, ext, trackedPath] of [
        ["pressmake_export_html", "html", "index.html"],
        ["pressmake_export_zip", "zip", "assets/release.zip"],
      ] as const) {
        for (const [i, outPath] of [
          "../outside", ".pressmake/metadata", ".pressmake/exports/../metadata",
          ".pressmake/exports/linked/escape",
        ].map((base) => `${base}.${ext}`).concat(trackedPath).entries()) {
          const denied = await rpc(100 + i, "tools/call", { name: tool, arguments: { outPath } });
          expect(denied.result).toMatchObject({ isError: true });
        }
        const exported = await rpc(106, "tools/call", {
          name: tool,
          arguments: { outPath: `.pressmake/exports/mcp-game.${ext}` },
        });
        expect(exported.result).toMatchObject({ isError: false });
      }
      expect(await readFile(path.join(projectDir, "index.html"))).toEqual(trackedIndex);
      expect(await readFile(trackedZipPath, "utf8")).toBe("tracked archive fixture");
      const htmlDisk = await readFile(path.join(exportDir, "mcp-game.html"), "utf8");
      const zipDisk = await readFile(path.join(exportDir, "mcp-game.zip"));
      expect(htmlDisk).toContain("<!doctype html>");
      expect(zipDisk.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));

      // M11: MRAID playable ad export over MCP
      const mraidExport = await rpc(1061, "tools/call", {
        name: "pressmake_export_html",
        arguments: {
          outPath: ".pressmake/exports/mcp-mraid.html",
          playableAdMode: "mraid",
          ctaUrl: "https://example.com/install",
        },
      });
      expect(mraidExport.result).toMatchObject({ isError: false });
      const mraidPayload = JSON.parse((mraidExport.result as { content: Array<{ text: string }> }).content[0]!.text);
      expect(mraidPayload.playableAdMode).toBe("mraid");
      expect(mraidPayload.gzipBytes).toBeGreaterThan(0);
      expect(await readFile(path.join(exportDir, "mcp-mraid.html"), "utf8")).toContain("PRESSMAKE_PLAYABLE_CTA");

      const listed = await rpc(107, "tools/call", { name: "pressmake_list_files" });
      expect(JSON.stringify(listed)).not.toContain("mcp-game.");
      expect(JSON.stringify(listed)).toContain("assets/release.zip");
      await rm(trackedZipPath);
      const nextEdit = await rpc(108, "tools/call", {
        name: "pressmake_write_and_verify",
        arguments: { edits: [{ path: "src/main.ts", content: `${mainContent}\n// after exports\n` }] },
      });
      expect(nextEdit.result).toMatchObject({ isError: false });

      const rbCall = await rpc(12, "tools/call", {
        name: "pressmake_rollback",
        arguments: { targetRevision: 1 },
      });
      expect(rbCall.result).toMatchObject({ isError: false });
      expect(await readFile(path.join(exportDir, "mcp-game.html"), "utf8")).toBe(htmlDisk);
      expect(await readFile(path.join(exportDir, "mcp-game.zip"))).toEqual(zipDisk);

      // 8. Unknown method returns JSON-RPC -32601
      const unknownMethod = await rpc(13, "not/a/method");
      expect((unknownMethod.error as { code: number }).code).toBe(-32601);

      // 9. Malformed JSON returns -32700 without breaking subsequent requests
      const parseErrP = new Promise<Record<string, unknown>>((resolve) => waiters.set(null, resolve));
      input.write("{bad json\n");
      const parseErr = await parseErrP;
      expect((parseErr.error as { code: number }).code).toBe(-32700);
      const pingAfterErr = await rpc(14, "ping");
      expect(pingAfterErr.result).toEqual({});
    } finally {
      input.end();
      await server.done;
    }
  }, 90_000);
});

function fakeStdio() {
  const input = new PassThrough({ highWaterMark: 64 });
  const lines: Array<Record<string, unknown>> = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, cb) {
      lines.push(JSON.parse(chunk.toString("utf8")));
      cb();
    },
  });
  const readWorkspaceFile = vi.fn(async ({ relPath }: { relPath: string }) => relPath);
  const getSnapshot = vi.fn(async () => ({
    project: { projectId: "fixture" }, projectSessionId: "session",
  }));
  const close = vi.fn(async () => {});
  const session = { getSnapshot, close, host: { readWorkspaceFile } } as unknown as McpStudioSession;
  const server = servePressMakeMcpStdio({ input, output, session });
  return { input, lines, getSnapshot, readWorkspaceFile, close, server };
}

it("hides unsupported tools and previews while preserving offline skill discovery", async () => {
  const session = {
    hasPlaytestRunner: false, hasSimulateRunner: false,
    getSnapshot: async () => ({ project: { projectId: "demo" }, projectSessionId: "session" }),
    host: { listProjectSkills: async () => ({ skills: [
      { slug: "example", bodyPreview: "Call pressmake_asset" },
      { slug: "offline", bodyPreview: "Call pressmake_read_file" },
    ] }) },
  } as unknown as McpStudioSession;
  const result = await dispatchMcpStudioTool(session, "pressmake_list_skills", {});
  const data = JSON.parse(result.content[0]!.text);
  expect(data.availableTools).toContain("blender_capabilities");
  for (const name of ["run_blender_asset_job", "optimize_glb_asset", "materialize_art_kit", "pressmake_playtest"]) {
    expect(data.availableTools).not.toContain(name);
  }
  expect(data.skills).toEqual([{ slug: "example" }, { slug: "offline", bodyPreview: "Call pressmake_read_file" }]);
});

it("reports Desktop-only services without opening project state or credentials", async () => {
  const { input, server, lines, getSnapshot } = fakeStdio();
  const names = ["generate_3d_model", "pressmake_asset", "pressmake_elevenlabs", "pressmake_audio"];
  for (const [id, name] of names.entries()) {
    const args = { action: id < 2 ? "generate_3d_model" : "sfx", prompt: "private prompt" };
    input.write(JSON.stringify({ id, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } }) + "\n");
    const direct = await dispatchMcpStudioTool({ getSnapshot } as unknown as McpStudioSession, name, args);
    expect(direct.isError).toBe(true);
    expect(JSON.parse(direct.content[0]!.text)).toMatchObject({
      service: id < 2 ? "Voxa3D" : "ElevenLabs", available: false, requiresDesktopHost: true,
    });
  }
  input.end();
  await server.done;
  expect(lines).toHaveLength(names.length);
  for (const line of lines) {
    expect(line.result).toMatchObject({ isError: true });
    expect(JSON.stringify(line.result)).toContain("requiresDesktopHost");
    expect(JSON.stringify(line.result)).not.toContain("private prompt");
  }
  expect(getSnapshot).not.toHaveBeenCalled();
});

it("applies the stdio argument schema to direct dispatch before reading project state", async () => {
  const getSnapshot = vi.fn();
  const session = { getSnapshot } as unknown as McpStudioSession;
  for (const rev of ["1", true, 1.25, -1, 0, Number.MAX_SAFE_INTEGER + 1]) {
    for (const [name, args] of [
      ["pressmake_rollback", { targetRevision: rev }],
      ["pressmake_revision_diff", { revision: 2, compareToRevision: rev }],
      ["pressmake_export_zip", { revision: rev, outPath: "a.zip" }],
      ["pressmake_export_html", { revision: rev, outPath: "a.html" }],
    ] as const) {
      expect((await dispatchMcpStudioTool(session, name, args)).isError).toBe(true);
    }
  }
  expect(getSnapshot).not.toHaveBeenCalled();
});

it("keeps the submitted edits stable while direct dispatch awaits the project snapshot", async () => {
  const submitManualFileEdit = vi.fn().mockResolvedValue({ committed: true });
  const session = {
    getSnapshot: async () => ({ project: { projectId: "demo" }, projectSessionId: "session",
      pointers: { previewRev: 1, casVersion: 1 } }),
    host: { submitManualFileEdit },
  } as unknown as McpStudioSession;
  const edits = [{ path: "src/main.ts", content: "first" }];
  const request = dispatchMcpStudioTool(session, "pressmake_write_and_verify", { edits });
  edits[0]!.content = "next draft";
  edits.push({ path: "src/next.ts", content: "second" });
  expect((await request).isError).toBe(false);
  expect(submitManualFileEdit).toHaveBeenCalledWith(expect.objectContaining({
    edits: [{ path: "src/main.ts", content: "first" }],
  }));
});

it("validates envelopes and every advertised tool shape before opening the host, and preserves split UTF-8", async () => {
  const { input, lines, getSnapshot, readWorkspaceFile, close, server } = fakeStdio();
  const request = (id: unknown, method = "ping", params?: unknown) =>
    JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n";
  const invalidMessages = [
    '{"id":1,"method":"ping"}',
    '{"jsonrpc":"1.0","id":1,"method":"ping"}',
    '{"jsonrpc":"2.0","id":1}',
    '{"jsonrpc":"2.0"}',
    "[]",
    ...[true, {}, []].map((id) => request(id)),
  ];
  for (const line of invalidMessages) input.write(line.trim() + "\n");
  const invalidTools: Array<[unknown, unknown]> = [
    ["unknown", {}], [42, {}], ["pressmake_project_info", null],
    ["pressmake_list_files", { unexpected: 1 }], ["pressmake_read_file", {}],
    ["pressmake_write_and_verify", { edits: [{ path: "src/main.ts", content: "text", extra: 1 }] }],
    ["pressmake_playtest", { seed: "42" }], ["pressmake_revision_history", []],
    ["pressmake_revision_diff", { revision: 1.5 }], ["pressmake_rollback", { targetRevision: 0 }],
    ["pressmake_rollback", { targetRevision: Number.MAX_SAFE_INTEGER + 1 }],
    ["pressmake_export_zip", { revision: Number.MAX_SAFE_INTEGER + 1, outPath: "a.zip" }],
    ["pressmake_export_html", { revision: "1", outPath: "a.html" }],
    ["pressmake_check_pixel_art", { path: 1 }], ["pressmake_image_process", { op: "invalid", inputPath: "sprite.png" }],
    ["pressmake_generate_sfx", { preset: "click", outputPath: "click.wav", durationSec: -1 }],
    ["pressmake_export_zip", { revision: 1 }], ["pressmake_export_html", { outPath: false }],
    ["pressmake_list_skills", { extra: true }],
    ["pressmake_generate_3d_prop", { preset: "dragon", outputPath: "assets/models/d.glb" }],
    ["pressmake_generate_3d_prop", { preset: "crate", outputPath: "assets/models/c.glb", scale: 99 }],
  ];
  invalidTools.forEach(([name, args], id) => {
    input.write(request(id, "tools/call", { name, arguments: args }));
  });
  input.write(request("bad-params", "tools/call", []));
  input.write(request(undefined, "notifications/initialized"));
  input.write(request(null, "ping"));
  const utf8 = Buffer.from(request("snow", "tools/call", {
    name: "pressmake_read_file", arguments: { path: "assets/雪.png" },
  }));
  const split = utf8.indexOf(Buffer.from("雪"));
  input.write(utf8.subarray(0, split + 1));
  await new Promise<void>((resolve) => setImmediate(resolve));
  input.end(utf8.subarray(split + 1, -1)); // EOF flushes a line without its final newline.
  await server.done;
  await server.close();

  expect(lines.slice(0, invalidMessages.length)).toEqual(invalidMessages.map(() => ({
    jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" },
  })));
  expect(lines.slice(invalidMessages.length, -2).map((line) => (line.error as { code: number }).code))
    .toEqual(Array(invalidTools.length + 1).fill(-32602));
  expect(lines.at(-2)).toEqual({ jsonrpc: "2.0", id: null, result: {} });
  expect(lines.at(-1)).toMatchObject({ id: "snow", result: { isError: false } });
  expect(getSnapshot).toHaveBeenCalledOnce();
  expect(readWorkspaceFile).toHaveBeenCalledWith(expect.objectContaining({ relPath: "assets/雪.png" }));
  expect(close).toHaveBeenCalledOnce();
  expect(input.listenerCount("data")).toBe(0);
});

it("backpressures a slow call without parsing or dispatching the following requests", async () => {
  const { input, lines, getSnapshot, readWorkspaceFile, close, server } = fakeStdio();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  readWorkspaceFile.mockImplementationOnce(async () => { await blocked; return "first"; });
  const message = (id: number) => JSON.stringify({
    jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "pressmake_read_file", arguments: { path: "index.html" } },
  }) + "\n";
  try {
    input.write(Array.from({ length: 40 }, (_, index) => message(index)).join(""));
    expect(input.isPaused()).toBe(true);
    expect(input.write(message(40))).toBe(false);
    await vi.waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledOnce());
    expect(getSnapshot).toHaveBeenCalledOnce();
    expect(lines).toEqual([]);
    release();
    input.end();
    await server.done;
    expect(lines.map(({ id }) => id)).toEqual(Array.from({ length: 41 }, (_, i) => i));
  } finally {
    release();
    await server.close();
  }
  expect(close).toHaveBeenCalledOnce();
});

it("discards an oversized partial line through the next delimiter and continues with a valid request", async () => {
  const { input, lines, server } = fakeStdio();
  const oversize = Buffer.alloc(17 * 1024 * 1024, 0x20);
  input.write(oversize);
  input.write(oversize);
  input.end('\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  await server.done;
  expect(lines).toMatchObject([{ error: { code: -32600 } }, { id: 1, result: {} }]);
});

it.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM"] as const)(
  "exits on %s with stdin still open and closes the session once",
  async (signal) => {
    const moduleUrl = new URL("../dist/mcp-server.js", import.meta.url).href;
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { servePressMakeMcpStdio } from ${JSON.stringify(moduleUrl)};
      const session = { close: async () => { process.stdout.write("closed\\n"); } };
      await servePressMakeMcpStdio({ session }).done;
    `], { stdio: ["pipe", "pipe", "pipe"] });
    const exited = once(child, "exit");
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    try {
      child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      await vi.waitFor(() => expect(stdout).toContain('"result":{}'), { timeout: 5000 });
      expect(child.stdin.writableEnded).toBe(false);
      child.kill(signal);
      await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 5000 });
      expect(await exited).toEqual([0, null]);
      expect(stdout.split("\n").filter((line) => line === "closed")).toEqual(["closed"]);
      expect(stderr).not.toContain("Error");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdin.destroy();
      await exited;
    }
  },
);

it("can close while the client's response stream is backpressured", async () => {
  const input = new PassThrough();
  let release!: () => void;
  const writeEntered = vi.fn();
  const output = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, cb) {
      release = cb;
      writeEntered();
    },
  });
  const close = vi.fn(async () => {});
  const server = servePressMakeMcpStdio({ input, output, session: { close } as unknown as McpStudioSession });
  try {
    input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    await vi.waitFor(() => expect(writeEntered).toHaveBeenCalledOnce());
    expect(output.writableNeedDrain).toBe(true);
    await Promise.all([server.close(), server.close(), server.done]);
    expect(close).toHaveBeenCalledOnce();
    expect(input.listenerCount("data")).toBe(0);
  } finally {
    release?.();
    input.end();
  }
});
