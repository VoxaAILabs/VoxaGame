import { describe, expect, it } from "vitest";
import {
  MAX_REFERENCE_IMAGE_ATTACHMENTS,
  MAX_REFERENCE_IMAGE_DATA_URL_CHARS,
  MAX_REFERENCE_IMAGE_RAW_BYTES,
} from "@pressmake/protocol";
import {
  ImportLocalAssetRequestSchema,
  SubmitAgentTurnRequestSchema,
  SubmitPlanTurnRequestSchema,
} from "../rpc.js";
import {
  MAX_AUDIO_PREVIEW_BYTES,
  MAX_IMAGE_PREVIEW_BYTES,
  MAX_LOCAL_IMPORT_BYTES,
  MAX_TTS_AUDIO_BYTES,
} from "./types.js";
import {
  classifyWorkspaceFileKind,
  resolveSafeInflate3DOutputPath,
  resolveSafeProcedural3DPropOutputPath,
  resolveSafeProceduralAudioOutputPath,
  resolveSafeTtsOutputPath,
} from "./asset-ops.js";
import { stripMatchingAuthorizedExportRoot } from "./export-ops.js";
import { buildUpdatedGodotEnginesOptions } from "./godot-ops.js";
import { deriveProjectPreviewPort, lanIpv4Priority } from "./project-helpers.js";
import {
  buildBriefFidelityChecklist,
  compactMockSessionSnapshot,
  stripOuterMarkdownFence,
} from "./turn-helpers.js";

describe("decomposed host domain helpers", () => {
  it("strips outer markdown fences without touching nested code fences", () => {
    expect(stripOuterMarkdownFence("```md\nhello world\n```")).toBe("hello world");
    expect(stripOuterMarkdownFence("```\nline1\n```nested\n```\n```")).toContain("```nested");
  });

  it("builds deduplicated brief fidelity checklists", () => {
    const list = buildBriefFidelityChecklist({
      creatorRequest: "Cozy mountain kart racer",
      worldTheme: "alpine",
      directorVerificationChecklist: ["Check drift trail particles", "check drift trail particles"],
    });
    expect(list.length).toBeGreaterThanOrEqual(4);
    expect(list.filter((line) => /drift trail/i.test(line))).toHaveLength(1);
  });

  it("classifies workspace files and resolves safe asset output paths", () => {
    expect(classifyWorkspaceFileKind("src/main.ts")).toBe("code");
    expect(classifyWorkspaceFileKind("src/config.json")).toBe("json");
    expect(classifyWorkspaceFileKind("assets/hero.glb")).toBe("model3d");
    expect(classifyWorkspaceFileKind("assets/sfx/jump.wav")).toBe("audio");
    expect(classifyWorkspaceFileKind("assets/audio/track.flac")).toBe("audio");
    expect(classifyWorkspaceFileKind("assets/audio/menu.m4a")).toBe("audio");
    expect(resolveSafeTtsOutputPath(undefined, "intro", "Hello", "Leda", "audio/mpeg")).toBe(
      "assets/audio/tts-intro.mp3",
    );
    expect(resolveSafeProceduralAudioOutputPath(undefined, "jump")).toBe("assets/audio/sfx-jump.wav");
    expect(resolveSafeProcedural3DPropOutputPath(undefined, "crate")).toBe("assets/models/prop-crate.glb");
    expect(resolveSafeInflate3DOutputPath(undefined, "assets/props/neon-sign.png", "sign")).toBe(
      "assets/models/neon-sign.glb",
    );
    expect(resolveSafeInflate3DOutputPath("assets/models/custom-plush.glb", "assets/a.png", "plush")).toBe(
      "assets/models/custom-plush.glb",
    );
    expect(resolveSafeInflate3DOutputPath("assets/sign.glb", "assets/a.png", "sign")).toBe("assets/sign.glb");
    expect(resolveSafeInflate3DOutputPath("./assets/props/sign", "assets/a.png", "sign")).toBe("assets/props/sign.glb");
    expect(() => resolveSafeInflate3DOutputPath("src/outside.glb", "assets/a.png", "sign")).toThrow(/inside assets\//);
    expect(() => resolveSafeInflate3DOutputPath("assets/art-source/a.glb", "assets/a.png", "sign")).toThrow(/art-source\//);
    expect(() => resolveSafeInflate3DOutputPath("assets/models/bad.png", "assets/a.png", "sign")).toThrow(/\.glb/);
  });

  it("strips matching authorizedExportRoot and updates Godot engine options cleanly", () => {
    expect(
      stripMatchingAuthorizedExportRoot({ revision: 1, authorizedExportRoot: "/tmp/out" }, "/tmp/out"),
    ).toEqual({ revision: 1 });
    expect(
      stripMatchingAuthorizedExportRoot({ revision: 1, authorizedExportRoot: "/other" }, "/tmp/out"),
    ).toEqual({ revision: 1, authorizedExportRoot: "/other" });

    const updated = buildUpdatedGodotEnginesOptions(
      { godot: { templatesDir: "/tpl" } },
      " /Applications/Godot.app ",
      " /Users/me/templates ",
    );
    expect(updated.godot).toEqual({
      templatesDir: "/tpl",
      godotPath: "/Applications/Godot.app",
      templatesFolder: "/Users/me/templates",
    });
  });

  it("computes deterministic preview ports, LAN priorities, and mock session compaction", () => {
    const port = deriveProjectPreviewPort("proj-123");
    expect(port).toBeGreaterThanOrEqual(41000);
    expect(port).toBeLessThan(59000);
    expect(deriveProjectPreviewPort("proj-123")).toBe(port);
    expect(lanIpv4Priority("192.168.1.5")).toBeLessThan(lanIpv4Priority("10.0.0.2"));
    expect(lanIpv4Priority("10.0.0.2")).toBeLessThan(lanIpv4Priority("172.20.0.1"));

    const compacted = compactMockSessionSnapshot({
      formatVersion: 1,
      adapterKind: "mock",
      provider: "mock",
      modelId: "mock",
      headerJson: "{}",
      activeLeafId: null,
      entriesJson: JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ id: i }))),
      savedAt: "2026-12-04T00:00:00.000Z",
    }, "keep controls");
    expect(compacted.result.beforeEntries).toBe(10);
    expect(compacted.result.afterEntries).toBe(5);
    expect(compacted.result.summary).toContain("keep controls");
  });

  it("L8 & L12: aligns host preview/import caps (32 MiB audio/import, 16 MiB image) and RPC reference-image contracts", () => {
    expect(MAX_AUDIO_PREVIEW_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_LOCAL_IMPORT_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_TTS_AUDIO_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_IMAGE_PREVIEW_BYTES).toBe(MAX_REFERENCE_IMAGE_RAW_BYTES);
    expect(MAX_IMAGE_PREVIEW_BYTES).toBe(16 * 1024 * 1024);

    // 15 MiB raw PNG (~20 MiB DataURL) + 6 attachments pass SubmitAgentTurnRequestSchema, SubmitPlanTurnRequestSchema & ImportLocalAssetRequestSchema
    const raw15MiB = Buffer.alloc(15 * 1024 * 1024, 0x55);
    const bigDataUrl = `data:image/png;base64,${raw15MiB.toString("base64")}`;
    expect(bigDataUrl.length).toBeLessThanOrEqual(MAX_REFERENCE_IMAGE_DATA_URL_CHARS);

    const tinyUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const sixAttachments = [
      { id: "att-1", name: "big.png", mediaType: "image/png" as const, dataUrl: bigDataUrl },
      ...Array.from({ length: MAX_REFERENCE_IMAGE_ATTACHMENTS - 1 }, (_, i) => ({
        id: `att-${i + 2}`,
        mediaType: "image/png" as const,
        dataUrl: tinyUrl,
      })),
    ];

    expect(
      SubmitAgentTurnRequestSchema.parse({
        projectId: "proj-l8",
        prompt: "Build with 6 high-res references",
        expectedRevision: 1,
        expectedCasVersion: 1,
        stageScreenshotDataUrl: bigDataUrl,
        userAttachments: sixAttachments,
      }).userAttachments,
    ).toHaveLength(6);

    expect(
      SubmitPlanTurnRequestSchema.parse({
        projectId: "proj-l8",
        prompt: "Plan with 6 high-res references",
        expectedRevision: 1,
        expectedCasVersion: 1,
        stageScreenshotDataUrl: bigDataUrl,
        userAttachments: sixAttachments,
      }).userAttachments,
    ).toHaveLength(6);

    expect(
      ImportLocalAssetRequestSchema.parse({
        projectId: "proj-l8",
        slotId: "hero",
        expectedRevision: 1,
        expectedCasVersion: 1,
        referenceImageDataUrl: bigDataUrl,
      }),
    ).toBeDefined();
  });
});
