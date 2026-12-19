import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRestrictedWorkspaceOps, decodePngRgba, encodePngRgba } from "@pressmake/core";
import { ClaudeHostMcpBridge } from "./claude-code/host-mcp-bridge.js";
import {
  READ_ONLY_TOOLS,
  buildCodexDynamicToolSpecs,
  createUnifiedPiHostTools,
  executeUnifiedHostTool,
  listRegisteredHostToolNames,
  type UnifiedHostPlaySessionArgs,
  type UnifiedHostPlaySessionOutput,
} from "./host-tools.js";

function makeWidePngDataUrl(width = 1280, height = 720): string {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      rgba[idx] = (x * 2) & 255;
      rgba[idx + 1] = (y * 2) & 255;
      rgba[idx + 2] = 180;
      rgba[idx + 3] = 255;
    }
  }
  const png = encodePngRgba({ width, height, rgba });
  return `data:image/png;base64,${png.toString("base64")}`;
}

describe("pressmake_play_session unified host tool registration & execution", () => {
  let workspaceDir: string;

  beforeEach(async () => {
    workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pm-host-ps-"));
  });

  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
  });

  it.each(["pressmake_verify", "pressmake_play_session"])("keeps %s text-only replies image-free without changing preview capture", async tool => {
    const shot = makeWidePngDataUrl(24, 16);
    const metadata = { sourceWidth: 24, sourceHeight: 16, cssWidth: 24, cssHeight: 16, dpr: 1, timestampMs: 42 };
    const playSession = vi.fn(async (args: UnifiedHostPlaySessionArgs) => ({
      ok: true, action: args.action, sessionId: "refreshed", candidateSourceDigest: "source",
      artifactDigestHex: "artifact", snapshot: { tick: 42, nested: [shot] }, screenshotDataUrls: [shot],
      frameMetadata: [metadata], firstError: { kind: "error", message: "fault " + shot },
      actionResults: [{ index: 1, type: "click", ok: false, error: "missed" }],
    }));
    const ctx = { workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute" as const, callbacks: { playSession } };
    const call = (action: string, args: Record<string, unknown>) => executeUnifiedHostTool(ctx, tool, {
      ...(tool === "pressmake_verify" ? { action: "play_session", sessionAction: action } : { action }),
      ...(action === "act" ? { actions: [{ type: "click", label: "Start" }] } : {}),
      sessionId: "old", ...args,
    });
    const crop = { x: 2, y: 3, width: 9, height: 7 };
    for (const [action, extra] of [["inspect", { crop }], ["act", { screenshotMode: "original" }],
      ["open", { screenshotMode: "compact" }], ["capture", {}]] as const) {
      expect(await call(action, { ...extra, includeScreenshot: false })).toMatchObject({ ok: false,
        text: expect.stringContaining("includeScreenshot") });
    }
    expect(playSession).not.toHaveBeenCalled();
    for (const action of ["open", "act", "inspect", "close"]) {
      const result = await call(action, action === "close" ? {} : { includeScreenshot: false });
      expect(result.images).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain("data:");
      expect(JSON.stringify(result)).not.toContain(shot.split(",")[1]!);
      expect(result.details).not.toHaveProperty("frameMetadata");
      expect(JSON.parse(result.text)).toEqual(result.details);
      expect(result.details).toMatchObject({
        ok: false, attachedScreenshots: 0, capturedFrameMetadata: [metadata], sessionId: "refreshed",
        snapshot: { tick: 42 }, candidateSourceDigest: "source", artifactDigestHex: "artifact",
        failedStep: { error: "missed" }, firstError: { kind: "error" }, actionResults: [{ index: 1 }],
      });
    }
    expect(playSession).toHaveBeenCalledTimes(4);
    expect(playSession.mock.calls[0]![0]).not.toHaveProperty("includeScreenshot");
    for (const args of [{}, { includeScreenshot: true }, { screenshotMode: "original" }]) {
      expect((await call("inspect", args)).images?.[0]?.dataUrl).toBe(shot);
    }
    const cropped = (await call("inspect", { crop })).images?.[0]?.dataUrl;
    const otherSurface = tool === "pressmake_verify"
      ? await executeUnifiedHostTool(ctx, "pressmake_play_session", { action: "inspect", sessionId: "old", crop })
      : await executeUnifiedHostTool(ctx, "pressmake_verify", { action: "play_session", sessionAction: "inspect", sessionId: "old", crop });
    expect(cropped).toBeTruthy();
    expect(cropped).toEqual(otherSurface.images?.[0]?.dataUrl);
  });

  it("validates timed inputs before dispatch and preserves four sample images plus the final PNG", async () => {
    const shots = [1, 2, 3, 4, 5].map(i => makeWidePngDataUrl(16 + i, 12));
    const playSession = vi.fn(async ({ action }: UnifiedHostPlaySessionArgs) => ({ ok: true, action, screenshotDataUrls: shots }));
    const ctx = { workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute" as const,
      toolSurface: "unified" as const, callbacks: { playSession } };
    const chord = { type: "chord", codes: ["KeyW", "Space"], downMs: [0, 40], upMs: [180, 120],
      holdMs: 180, samples: [{ phase: "held" }, { phase: "held", offsetMs: 60 }, { phase: "release" }, { phase: "after", offsetMs: 55 }] };
    const call = (step: unknown, extra = {}) => executeUnifiedHostTool(ctx, "pressmake_verify", {
      action: "play_session", sessionAction: "act", sessionId: "s", actions: [step], ...extra,
    });
    for (const invalid of [{ codes: ["KeyW", "KeyW"] }, { codes: ["KeyW", "Bogus"] }, { downMs: [0] },
      { downMs: [0, 150] }, { samples: [{ phase: "held", offsetMs: 180 }] }, { samples: [{ phase: "release", offsetMs: 2 }] },
      { samples: Array(5).fill({ phase: "held" }) }, { samples: [{ phase: "held", extra: 1 }] }]) {
      expect((await call({ ...chord, ...invalid })).ok).toBe(false);
    }
    expect(playSession).not.toHaveBeenCalled();
    const original = await call(chord);
    expect(original.images?.map(i => i.dataUrl)).toEqual(shots);
    expect(playSession.mock.calls[0]?.[0].actions).toEqual([chord]);
    const noImages = await call(chord, { includeScreenshot: false });
    expect(noImages.images).toBeUndefined();
    expect(playSession.mock.calls[1]?.[0].actions).toMatchObject([{ samples: chord.samples.map(() => ({ screenshot: false })) }]);
    const mouse = { ...chord, codes: ["MouseRight", "MouseLeft"], at: { x: 0.5, y: 0.4 } };
    expect((await call(mouse)).ok).toBe(true);
    expect(playSession.mock.calls[2]?.[0].actions).toEqual([mouse]);
    expect((await call({ ...mouse, at: undefined })).ok).toBe(false);
    expect((await call({ ...mouse, codes: ["MouseLeft", "KeyZ"] })).ok).toBe(true);
    const tap = { type: "tap", x: .4, y: .6, holdMs: 180, actionId: "fold",
      samples: [{ phase: "before" }, { phase: "held", offsetMs: 40 }, { phase: "after", offsetMs: 550 }] };
    expect((await call(tap)).ok).toBe(true);
    expect(playSession.mock.calls.at(-1)?.[0].actions).toEqual([tap]);
    expect((await call({ ...tap, samples: [{ phase: "before", offsetMs: 1 }] })).ok).toBe(false);
    const cropped = await call(chord, { crop: { x: 1, y: 2, width: 3, height: 4 } });
    expect(cropped.images).toHaveLength(5);
    for (const image of cropped.images!) {
      const decoded = decodePngRgba(Buffer.from(image.dataUrl.split(",")[1]!, "base64"));
      expect([decoded.width, decoded.height, ...decoded.rgba.slice(0, 4)]).toEqual([3, 4, 2, 4, 180, 255]);
    }
  });

  it("registers pressmake_play_session only in execute mode when playSession callback is present, and includes it in registry", () => {
    expect(listRegisteredHostToolNames()).toContain("pressmake_play_session");
    expect(READ_ONLY_TOOLS.has("pressmake_play_session")).toBe(false);

    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const playSession = vi.fn(async (args: UnifiedHostPlaySessionArgs): Promise<UnifiedHostPlaySessionOutput> => ({
      ok: true,
      action: args.action,
      sessionId: "ps-1",
    }));

    const withoutCb = buildCodexDynamicToolSpecs({ workspaceDir, ops, mode: "execute", callbacks: {} });
    expect(withoutCb.map((s) => s.name)).not.toContain("pressmake_play_session");

    const planSpecs = buildCodexDynamicToolSpecs({ workspaceDir, ops, mode: "plan", callbacks: { playSession } });
    expect(planSpecs.map((s) => s.name)).not.toContain("pressmake_play_session");

    const execSpecs = buildCodexDynamicToolSpecs({ workspaceDir, ops, mode: "execute", callbacks: { playSession } });
    expect(execSpecs.map((s) => s.name)).toContain("pressmake_play_session");

    const piTools = createUnifiedPiHostTools({ workspaceDir, ops, mode: "execute", callbacks: { playSession } });
    expect(piTools.map((t) => t.name)).toContain("pressmake_play_session");
  });

  it("executes open/act/inspect/capture/close, preserves original captures by default with compact downscaling, and enforces plan-mode block", async () => {
    const ops = createRestrictedWorkspaceOps(workspaceDir);
    const largeShot = makeWidePngDataUrl(1280, 720);
    const calls: UnifiedHostPlaySessionArgs[] = [];
    const playSession = vi.fn(async (args: UnifiedHostPlaySessionArgs): Promise<UnifiedHostPlaySessionOutput> => {
      calls.push(args);
      if (args.action === "capture") {
        return {
          ok: true,
          action: "capture",
          sessionId: args.sessionId ?? "ps-demo",
          viewport: "desktop",
          motionDeltas: [0.12],
          screenshotDataUrls: [largeShot, largeShot],
          consoleErrors: [],
          pageErrors: [],
        };
      }
      return {
        ok: true,
        action: args.action,
        sessionId: args.sessionId ?? "ps-demo",
        viewport: args.viewport ?? "desktop",
        snapshot: { schemaVersion: 1, phase: "playing", sceneId: "main", tick: 10, seed: 5, metrics: {}, recentEvents: [], objects: [] },
        consoleErrors: [],
        pageErrors: [],
      };
    });

    const planCtx = { workspaceDir, ops, mode: "plan" as const, callbacks: { playSession } };
    const planBlocked = await executeUnifiedHostTool(planCtx, "pressmake_play_session", { action: "open" });
    expect(planBlocked.ok).toBe(false);
    expect(planBlocked.text).toMatch(/blocked in Plan Mode/i);
    expect(playSession).not.toHaveBeenCalled();

    const execCtx = { workspaceDir, ops, mode: "execute" as const, callbacks: { playSession } };
    await expect(executeUnifiedHostTool(execCtx, "pressmake_play_session", {
      action: "open", candidateWorkspaceDir: "/tmp/evil-escape",
    })).resolves.toMatchObject({ ok: false });
    expect(playSession).not.toHaveBeenCalled();
    const openRes = await executeUnifiedHostTool(execCtx, "pressmake_play_session", {
      action: "open",
      viewport: "mobile",
      seed: 5,
      sceneId: "boss-room",
    });
    expect(openRes.ok).toBe(true);
    expect(calls[0]).toMatchObject({
      action: "open",
      candidateWorkspaceDir: workspaceDir,
      viewport: "mobile",
      seed: 5,
      sceneId: "boss-room",
    });

    const actRes = await executeUnifiedHostTool(execCtx, "pressmake_play_session", {
      action: "act",
      sessionId: "ps-demo",
      actions: [
        { type: "click", label: "Start" },
        { type: "key", code: "ArrowRight", holdMs: 250 },
        { type: "debug", command: "warp", level: 2, phase: "boss" },
      ],
    });
    expect(actRes.ok).toBe(true);

    // Default screenshotMode preserves original full-resolution capture (1280x720)
    const defaultCapRes = await executeUnifiedHostTool(execCtx, "pressmake_play_session", {
      action: "capture",
      sessionId: "ps-demo",
      burstCount: 2,
      intervalMs: 150,
    });
    expect(defaultCapRes.ok).toBe(true);
    expect(defaultCapRes.images).toHaveLength(2);
    expect(defaultCapRes.images![0]!.dataUrl).toEqual(largeShot);
    const defaultDecoded = decodePngRgba(Buffer.from(defaultCapRes.images![0]!.dataUrl.split(",")[1]!, "base64"));
    expect([defaultDecoded.width, defaultDecoded.height]).toEqual([1280, 720]);
    expect(defaultCapRes.text).not.toContain(largeShot);
    expect(defaultCapRes.details).toMatchObject({ attachedScreenshots: 2, motionDeltas: [0.12] });

    // Explicit compact mode downscales wide captures to <= 640px for AI context
    const capRes = await executeUnifiedHostTool(execCtx, "pressmake_play_session", {
      action: "capture",
      sessionId: "ps-demo",
      burstCount: 2,
      intervalMs: 150,
      screenshotMode: "compact",
    });
    expect(capRes.ok).toBe(true);
    expect(capRes.images).toHaveLength(2);
    const firstImgB64 = capRes.images![0]!.dataUrl.split(",")[1]!;
    const decoded = decodePngRgba(Buffer.from(firstImgB64, "base64"));
    expect(Math.max(decoded.width, decoded.height)).toBeLessThanOrEqual(640);
    expect(capRes.text).not.toContain(largeShot);
    expect(capRes.details).toMatchObject({ attachedScreenshots: 2, motionDeltas: [0.12] });

    const original = await executeUnifiedHostTool(execCtx, "pressmake_verify", {
      action: "play_session", sessionAction: "capture", sessionId: "ps-demo", screenshotMode: "original",
    });
    expect(original.images?.[0]?.dataUrl).toEqual(largeShot);
    const cropped = await executeUnifiedHostTool(execCtx, "pressmake_verify", {
      action: "play_session", sessionAction: "capture", sessionId: "ps-demo", crop: { x: 801, y: 351, width: 413, height: 80 },
    });
    const detail = decodePngRgba(Buffer.from(cropped.images![0]!.dataUrl.split(",")[1]!, "base64"));
    expect([detail.width, detail.height, ...detail.rgba.slice(0, 4)]).toEqual([413, 80, 66, 190, 180, 255]);
    await expect(executeUnifiedHostTool(execCtx, "pressmake_verify", {
      action: "play_session", sessionAction: "capture", sessionId: "ps-demo", crop: { x: 1280, y: 0, width: 2, height: 2 },
    })).resolves.toMatchObject({ ok: false });
    // Validation guards
    await expect(
      executeUnifiedHostTool(execCtx, "pressmake_play_session", { action: "act", sessionId: "ps-demo", actions: [{ type: "wait", ms: 9000 }] }),
    ).resolves.toMatchObject({ ok: false, text: expect.stringMatching(/5000/) });
    await expect(
      executeUnifiedHostTool(execCtx, "pressmake_play_session", { action: "capture", sessionId: "ps-demo", burstCount: 9 }),
    ).resolves.toMatchObject({ ok: false, text: expect.stringMatching(/burstCount/) });

    // Pi tool wrapper & Claude MCP bridge tool list both expose and execute pressmake_play_session
    const piTool = createUnifiedPiHostTools(execCtx).find((t) => t.name === "pressmake_play_session")!;
    const piOut = await piTool.execute("call-1", { action: "capture", sessionId: "ps-demo", burstCount: 1 }, undefined, undefined, {} as never);
    expect(piOut.content.some((c: { type: string }) => c.type === "image")).toBe(true);

    const bridge = await ClaudeHostMcpBridge.start({
      workspaceDir,
      ops,
      mode: "execute",
      callbacks: { playSession },
    });
    try {
      const rpc = async (payload: unknown) => {
        const res = await fetch(bridge.url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bridge.authToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        });
        expect(res.ok).toBe(true);
        return res.json();
      };
      const listed = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listed.result.tools.map((t) => t.name)).toContain("pressmake_play_session");
      const mcpCall = (await rpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "pressmake_play_session", arguments: { action: "inspect", sessionId: "ps-demo" } },
      })) as { result: { isError: boolean } };
      expect(mcpCall.result.isError).toBe(false);
    } finally {
      await bridge.close();
    }
  });
});
