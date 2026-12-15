import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve3dAssetIntent } from "@pressmake/protocol";
import { encodePngRgba, generateProceduralGlbBuffer, MediaJobJournal } from "@pressmake/core";
import {
  buildVoxa3dReferenceImagePrompt,
  generateModel3dWithJournal,
  inferVoxa3dReferenceAssetCategory,
  resolveVoxa3dFriendlyStatus,
  shouldUseVoxa3dReferenceImageFirst,
  VOXA_3D_PHASE_MESSAGES,
  VOXA_3D_REFERENCE_TO_3D_MESSAGE,
} from "./index.js";

function makeTinyPngBase64(): string {
  return encodePngRgba({
    width: 4,
    height: 4,
    rgba: new Uint8Array(4 * 4 * 4).fill(200),
  }).toString("base64");
}

function mcpJsonResponse(id: unknown, result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mcpToolResult(payload: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

const openJournals: MediaJobJournal[] = [];
afterEach(() => {
  for (const j of openJournals.splice(0)) j.close();
});

class InMemoryMediaJobJournal extends MediaJobJournal {
  constructor() {
    super(":memory:");
    openJournals.push(this);
  }
}

describe("Voxa3D reference-image-first prompt builder (pure)", () => {
  it("builds a frontal symmetric T-pose studio reference prompt for humanoid characters and rig=true requests", () => {
    const res = buildVoxa3dReferenceImagePrompt({
      prompt: "Chibi human kart driver wearing red-and-white striped racing helmet, goggles, and blue racing suit",
      assetProfile: "animated-humanoid",
      rig: true,
    });
    expect(res.category).toBe("character");
    expect(res.posePreset).toBe("t-pose");
    expect(res.emptyCockpitEnforced).toBe(false);
    expect(res.appliedArtDirection).toBe(false);
    expect(res.prompt).toMatch(/symmetric frontal T-pose/i);
    expect(res.prompt).toMatch(/horizontally at shoulder height/i);
    expect(res.prompt).toMatch(/open empty hands/i);
    expect(res.prompt).toMatch(/no held weapons/i);
    expect(res.prompt).toMatch(/solid plain light-neutral studio background/i);
    expect(res.prompt).toMatch(/no text, no watermark/i);
    expect(res.prompt).toMatch(/even soft diffused studio lighting/i);
    expect(res.prompt).toMatch(/nothing cropped/i);

    const aPose = buildVoxa3dReferenceImagePrompt({
      prompt: "Stylized space knight",
      assetProfile: "animated-humanoid",
      posePreset: "a-pose",
    });
    expect(aPose.category).toBe("character");
    expect(aPose.posePreset).toBe("a-pose");
    expect(aPose.prompt).toMatch(/symmetric frontal A-pose/i);
  });

  it("disambiguates separate kart vs. kart driver prompts cleanly and enforces empty open cockpit for karts", () => {
    const kart = buildVoxa3dReferenceImagePrompt({
      prompt: "Glossy toy racing kart with yellow spoiler, bright decals, open cockpit, no driver",
      assetProfile: "articulated-vehicle",
    });
    expect(kart.category).toBe("vehicle");
    expect(kart.emptyCockpitEnforced).toBe(true);
    expect(kart.prompt).toMatch(/3\/4 front-side full view/i);
    expect(kart.prompt).toMatch(/four distinct well-separated wheels/i);
    expect(kart.prompt).toMatch(/unoccupied and empty/i);
    expect(kart.prompt).toMatch(/no driver or character inside/i);

    const occupiedKart = buildVoxa3dReferenceImagePrompt({
      prompt: "Toy racing kart with a driver inside",
      assetProfile: "articulated-vehicle",
    });
    expect(occupiedKart.category).toBe("vehicle");
    expect(occupiedKart.emptyCockpitEnforced).toBe(false);

    // Without explicit assetProfile: "kart driver" -> character; "toy kart, no driver" -> vehicle
    expect(inferVoxa3dReferenceAssetCategory({ prompt: "Chibi kart driver in striped helmet" })).toBe("character");
    expect(inferVoxa3dReferenceAssetCategory({ prompt: "Neon racing kart with empty cockpit, no driver" })).toBe("vehicle");
    expect(inferVoxa3dReferenceAssetCategory({ prompt: "卡丁车赛车手，戴红白条纹头盔" })).toBe("character");
    expect(inferVoxa3dReferenceAssetCategory({ prompt: "玩具卡丁车，空座舱无人驾驶" })).toBe("vehicle");
  });

  it("builds a clean 3/4 showcase prompt for props/buildings and injects Project Art Style Bible without losing studio framing", () => {
    const prop = buildVoxa3dReferenceImagePrompt({
      prompt: "Wooden treasure chest with brass straps",
      assetProfile: "static",
      artDirection: {
        presetId: "lowpoly-3d",
        stylePrompt: "vibrant toy-box stylized PBR diorama",
        paletteHex: ["#FF6B6B", "#FFD166", "#1D4E89"],
        lighting: "warm golden rim light with playful matte sheen",
        cameraStyle: "isometric chase camera",
        avoidList: ["gritty grime", "text"],
      },
    });
    expect(prop.category).toBe("prop");
    expect(prop.posePreset).toBeUndefined();
    expect(prop.appliedArtDirection).toBe(true);
    expect(prop.prompt).toMatch(/3\/4 full showcase view/i);
    expect(prop.prompt).toContain("[Project Art Style Bible]");
    expect(prop.prompt).toContain("vibrant toy-box stylized PBR diorama");
    expect(prop.prompt).toContain("#FF6B6B, #FFD166, #1D4E89");
    expect(prop.prompt).toContain("gritty grime, text");
    expect(prop.prompt).toMatch(/preserving the solid plain light-neutral studio background/i);
  });

  it("evaluates shouldUseVoxa3dReferenceImageFirst decision matrix accurately", () => {
    expect(
      shouldUseVoxa3dReferenceImageFirst({
        protocol: "voxa-3d-mcp",
        mode: "text-to-3d",
        hasReferenceImage: false,
        hasImageProvider: true,
      }),
    ).toEqual({ useReferenceFirst: true, reason: "auto_reference_first" });

    expect(
      shouldUseVoxa3dReferenceImageFirst({
        protocol: "voxa-3d-mcp",
        mode: "image-to-3d",
        hasReferenceImage: true,
        hasImageProvider: true,
      }),
    ).toEqual({ useReferenceFirst: false, reason: "user_reference" });

    expect(
      shouldUseVoxa3dReferenceImageFirst({
        protocol: "voxa-3d-mcp",
        mode: "text-to-3d",
        hasReferenceImage: false,
        skipReferenceImage: true,
        hasImageProvider: true,
      }),
    ).toEqual({ useReferenceFirst: false, reason: "skip_requested" });

    expect(
      shouldUseVoxa3dReferenceImageFirst({
        protocol: "voxa-3d-mcp",
        mode: "text-to-3d",
        hasReferenceImage: false,
        hasImageProvider: false,
      }),
    ).toEqual({ useReferenceFirst: false, reason: "no_image_provider" });

    expect(
      shouldUseVoxa3dReferenceImageFirst({
        protocol: "tripo-3d",
        mode: "text-to-3d",
        hasReferenceImage: false,
        hasImageProvider: true,
      }),
    ).toEqual({ useReferenceFirst: false, reason: "non_voxa_provider" });
  });

  it("resolves friendly status phases for generating_reference and reference-to-3D", () => {
    expect(resolveVoxa3dFriendlyStatus({ warning: VOXA_3D_PHASE_MESSAGES.generating_reference })).toMatchObject({
      phase: "generating_reference",
      label: "正在生成 3D 概念参考图",
    });
    expect(resolveVoxa3dFriendlyStatus({ warning: VOXA_3D_REFERENCE_TO_3D_MESSAGE, progressPct: 35 })).toMatchObject({
      phase: "generating",
      label: "正在基于参考图生成 3D 模型",
      hint: "正在基于参考图调用 Voxa3D 生成 3D 模型 (35%)",
    });
  });

  it("consumes upstream Resolved3dAssetIntent / static / preserve_shape without secondary regex re-guessing or no-pedestal injection", () => {
    const statueIntent = resolve3dAssetIntent({ prompt: "机器人雕像，双臂抱胸，带石座" });
    const statueRef = buildVoxa3dReferenceImagePrompt({
      prompt: "机器人雕像，双臂抱胸，带石座",
      intent: statueIntent,
    });
    expect(statueRef.category).toBe("prop");
    expect(statueRef.structure).toBe("static");
    expect(statueRef.preserveBaseOrShape).toBe(true);
    expect(statueRef.wheelPolicy).toBe("none");
    expect(statueRef.posePreset).toBeUndefined();
    expect(statueRef.prompt).not.toMatch(/T-pose|A-pose|four distinct well-separated wheels|no pedestal/i);
    expect(statueRef.prompt).toMatch(/preserving its described pose/i);

    // Explicit static / preserve_shape on character/vehicle keywords MUST NOT re-guess T-pose or 4-wheel car
    const overrideKnight = buildVoxa3dReferenceImagePrompt({
      prompt: "穿着重型铠甲的英雄战士",
      manualOverride: "preserve_shape",
    });
    expect(overrideKnight.category).toBe("prop");
    expect(overrideKnight.structure).toBe("static");
    expect(overrideKnight.preserveBaseOrShape).toBe(true);
    expect(overrideKnight.prompt).not.toMatch(/T-pose|A-pose|no pedestal/i);

    const staticAssetProfileCar = buildVoxa3dReferenceImagePrompt({
      prompt: "racing car keychain",
      assetProfile: "static",
    });
    expect(staticAssetProfileCar.category).toBe("prop");
    expect(staticAssetProfileCar.structure).toBe("static");
    expect(staticAssetProfileCar.preserveBaseOrShape).toBe(true);
    expect(staticAssetProfileCar.prompt).not.toMatch(/four distinct well-separated wheels|no pedestal/i);

    // Mounted composite figure stays static and preserves combined silhouette
    const mountedKnight = buildVoxa3dReferenceImagePrompt({ prompt: "骑马的骑士" });
    expect(mountedKnight.category).toBe("prop");
    expect(mountedKnight.preserveBaseOrShape).toBe(true);
    expect(mountedKnight.prompt).not.toMatch(/T-pose|A-pose|no pedestal/i);

    // Non-wheeled craft (spaceship / speedboat) never get wheels; 6x6 / motorcycle never get 4-wheel template
    const shipRef = buildVoxa3dReferenceImagePrompt({ prompt: "科幻星际飞船" });
    expect(shipRef.category).toBe("prop");
    expect(shipRef.wheelPolicy).toBe("none");
    expect(shipRef.prompt).not.toMatch(/four distinct well-separated wheels/i);

    const sixWheelerRef = buildVoxa3dReferenceImagePrompt({ prompt: "六轮越野车" });
    expect(sixWheelerRef.category).toBe("vehicle");
    expect(sixWheelerRef.structure).toBe("articulated-wheels");
    expect(sixWheelerRef.wheelPolicy).toBe("preserve_wheel_count");
    expect(sixWheelerRef.prompt).not.toMatch(/four distinct well-separated wheels/i);
    expect(sixWheelerRef.prompt).toMatch(/preserve the exact described wheel count/i);

    const motoRef = buildVoxa3dReferenceImagePrompt({ prompt: "赛博朋克摩托车" });
    expect(motoRef.category).toBe("vehicle");
    expect(motoRef.wheelPolicy).toBe("preserve_wheel_count");
    expect(motoRef.prompt).not.toMatch(/four distinct well-separated wheels/i);

    // Redundant short frontend T-pose clause is deduplicated in humanoid reference prompt
    const dedupDriver = buildVoxa3dReferenceImagePrompt({
      prompt: "Chibi kart driver, natural upright T-pose facing forward",
      assetProfile: "animated-humanoid",
    });
    expect(dedupDriver.category).toBe("character");
    expect(dedupDriver.prompt.toLowerCase()).not.toContain("natural upright t-pose");
    expect(dedupDriver.prompt.match(/t-pose/gi)?.length).toBe(1);
  });
});

describe("Voxa3D reference-image-first orchestration in generateModel3dWithJournal", () => {
  it("generates a concept reference image first and calls Voxa3D upload_image + image_to_3d (never text_to_3d)", async () => {
    const journal = new InMemoryMediaJobJournal();
    const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const seenTools: string[] = [];
    const seenProgressWarnings: string[] = [];
    const refPngBase64 = makeTinyPngBase64();

    const generateRef = vi.fn(async (input: { prompt: string; aspectRatio: "1:1"; category: string }) => {
      expect(input.aspectRatio).toBe("1:1");
      expect(input.category).toBe("vehicle");
      expect(input.prompt).toMatch(/four distinct well-separated wheels/i);
      expect(input.prompt).toMatch(/unoccupied and empty/i);
      return {
        bytesBase64: refPngBase64,
        mediaType: "image/png" as const,
        provider: "openai",
        model: "gpt-image-1.5",
        localPath: "/tmp/ref-kart.png",
      };
    });

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://voxa3d.ai/mcp") {
        const body = JSON.parse(String(init?.body)) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
        seenTools.push(body.params.name);
        if (body.params.name === "upload_image") {
          expect(body.params.arguments.image_base64).toBe(refPngBase64);
          return mcpJsonResponse(body.id, mcpToolResult({ id: "img_auto_kart_01" }));
        }
        if (body.params.name === "image_to_3d") {
          expect(body.params.arguments.image_id).toBe("img_auto_kart_01");
          return mcpJsonResponse(body.id, mcpToolResult({ id: "voxa_kart_task_01", status: "PENDING" }));
        }
        if (body.params.name === "get_task") {
          return mcpJsonResponse(
            body.id,
            mcpToolResult({
              id: "voxa_kart_task_01",
              mode: "textured",
              status: "SUCCEEDED",
              progress: 100,
              model_urls: { glb: "https://cdn.voxa3d.ai/kart.glb" },
            }),
          );
        }
        throw new Error(`Unexpected Voxa tool: ${body.params.name}`);
      }
      if (url === "https://cdn.voxa3d.ai/kart.glb") {
        return new Response(new Uint8Array(glb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await generateModel3dWithJournal({
      projectId: "proj-voxa-ref",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_secret_ref_test", fetchImpl },
      journal,
      request: {
        idempotencyKey: "op-kart-ref-first",
        providerAccountId: "voxa3d",
        prompt: "Red toy racing kart with empty open cockpit, no driver",
        mode: "text-to-3d",
        assetProfile: "articulated-vehicle",
        texture: true,
        pbr: true,
        rig: false,
      },
      voxaReferenceImage: {
        available: true,
        generate: generateRef,
      },
      onProgress: ({ poll }) => {
        if (poll.warning) seenProgressWarnings.push(poll.warning);
      },
      skipLocalOptimization: true,
    });

    expect(generateRef).toHaveBeenCalledTimes(1);
    expect(seenTools).toEqual(["upload_image", "image_to_3d", "get_task"]);
    expect(seenTools).not.toContain("text_to_3d");
    expect(seenProgressWarnings).toContain(VOXA_3D_PHASE_MESSAGES.generating_reference);
    expect(seenProgressWarnings).toContain(VOXA_3D_REFERENCE_TO_3D_MESSAGE);
    expect(result.outcome).toMatchObject({
      outcome: "completed",
      generationMode: "image_to_3d_via_reference",
      referenceImageSource: "generated",
      referenceImagePath: "/tmp/ref-kart.png",
      referenceImageProvider: "openai",
      referenceImageModel: "gpt-image-1.5",
    });
  });

  it("skips auto reference generation when caller already provides referenceImage", async () => {
    const journal = new InMemoryMediaJobJournal();
    const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const seenTools: string[] = [];
    const generateRef = vi.fn();

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://voxa3d.ai/mcp") {
        const body = JSON.parse(String(init?.body)) as { id: number; params: { name: string } };
        seenTools.push(body.params.name);
        if (body.params.name === "upload_image") return mcpJsonResponse(body.id, mcpToolResult({ id: "img_user_01" }));
        if (body.params.name === "image_to_3d") return mcpJsonResponse(body.id, mcpToolResult({ id: "voxa_user_01", status: "PENDING" }));
        if (body.params.name === "get_task") {
          return mcpJsonResponse(
            body.id,
            mcpToolResult({ id: "voxa_user_01", mode: "textured", status: "SUCCEEDED", progress: 100, model_urls: { glb: "https://cdn.voxa3d.ai/u.glb" } }),
          );
        }
      }
      if (url === "https://cdn.voxa3d.ai/u.glb") {
        return new Response(new Uint8Array(glb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await generateModel3dWithJournal({
      projectId: "proj-voxa-user-ref",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_secret_user_ref", fetchImpl },
      journal,
      request: {
        idempotencyKey: "op-user-ref",
        providerAccountId: "voxa3d",
        prompt: "Toy kart",
        mode: "image-to-3d",
        referenceImage: { mediaType: "image/png", bytesBase64: makeTinyPngBase64(), role: "concept-mockup" },
        texture: true,
        pbr: true,
        rig: false,
      },
      voxaReferenceImage: { available: true, generate: generateRef },
      skipLocalOptimization: true,
    });

    expect(generateRef).not.toHaveBeenCalled();
    expect(seenTools).toEqual(["upload_image", "image_to_3d", "get_task"]);
    expect(result.outcome).toMatchObject({
      outcome: "completed",
      generationMode: "image_to_3d_user_reference",
      referenceImageSource: "user",
    });
  });

  it("falls back cleanly to Voxa3D text_to_3d when no image provider is configured", async () => {
    const journal = new InMemoryMediaJobJournal();
    const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const seenTools: string[] = [];

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://voxa3d.ai/mcp") {
        const body = JSON.parse(String(init?.body)) as { id: number; params: { name: string } };
        seenTools.push(body.params.name);
        if (body.params.name === "text_to_3d") return mcpJsonResponse(body.id, mcpToolResult({ id: "voxa_txt_01", status: "PENDING" }));
        if (body.params.name === "get_task") {
          return mcpJsonResponse(
            body.id,
            mcpToolResult({ id: "voxa_txt_01", mode: "textured", status: "SUCCEEDED", progress: 100, model_urls: { glb: "https://cdn.voxa3d.ai/t.glb" } }),
          );
        }
      }
      if (url === "https://cdn.voxa3d.ai/t.glb") {
        return new Response(new Uint8Array(glb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await generateModel3dWithJournal({
      projectId: "proj-voxa-no-img",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_secret_no_img", fetchImpl },
      journal,
      request: {
        idempotencyKey: "op-no-img-prov",
        providerAccountId: "voxa3d",
        prompt: "Stylized lantern",
        mode: "text-to-3d",
        texture: true,
        pbr: true,
        rig: false,
      },
      voxaReferenceImage: { available: false },
      skipLocalOptimization: true,
    });

    expect(seenTools).toEqual(["text_to_3d", "get_task"]);
    expect(result.outcome).toMatchObject({
      outcome: "completed",
      generationMode: "text_to_3d_no_image_provider",
    });
  });

  it("immediately aborts with 0 Voxa3D calls when cancelled during reference image generation", async () => {
    const journal = new InMemoryMediaJobJournal();
    const ac = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>();

    const generateRef = vi.fn(async ({ signal }: { signal?: AbortSignal }) => {
      ac.abort(new DOMException("User cancelled", "AbortError"));
      signal?.throwIfAborted();
      return {
        bytesBase64: makeTinyPngBase64(),
        mediaType: "image/png" as const,
        provider: "openai",
        model: "gpt-image-1.5",
      };
    });

    const result = await generateModel3dWithJournal({
      projectId: "proj-voxa-cancel",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_secret_cancel", fetchImpl },
      journal,
      request: {
        idempotencyKey: "op-cancel-during-ref",
        providerAccountId: "voxa3d",
        prompt: "Toy robot",
        mode: "text-to-3d",
        texture: true,
        pbr: true,
        rig: false,
      },
      voxaReferenceImage: { available: true, generate: generateRef },
      signal: ac.signal,
    });

    expect(generateRef).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.outcome.outcome).toBe("failed");
    expect(result.job.confirmedNotExecuted).toBe(true);
  });

  it("records a redacted diagnostic warning and degrades gracefully to Voxa3D text_to_3d on non-cancel reference image failure", async () => {
    const journal = new InMemoryMediaJobJournal();
    const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const seenTools: string[] = [];
    const seenPrompts: string[] = [];

    const generateRef = vi.fn(async () => {
      throw new Error("Image provider 429 rate limited for vx_secret_fallback_key");
    });

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://voxa3d.ai/mcp") {
        const body = JSON.parse(String(init?.body)) as { id: number; params: { name: string; arguments?: Record<string, unknown> } };
        seenTools.push(body.params.name);
        if (body.params.name === "text_to_3d") {
          seenPrompts.push(String(body.params.arguments?.prompt ?? ""));
          return mcpJsonResponse(body.id, mcpToolResult({ id: "voxa_fb_01", status: "PENDING" }));
        }
        if (body.params.name === "get_task") {
          return mcpJsonResponse(
            body.id,
            mcpToolResult({ id: "voxa_fb_01", mode: "textured", status: "SUCCEEDED", progress: 100, model_urls: { glb: "https://cdn.voxa3d.ai/fb.glb" } }),
          );
        }
      }
      if (url === "https://cdn.voxa3d.ai/fb.glb") {
        return new Response(new Uint8Array(glb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await generateModel3dWithJournal({
      projectId: "proj-voxa-fb",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_secret_fallback_key", fetchImpl },
      journal,
      request: {
        idempotencyKey: "op-ref-fallback",
        providerAccountId: "voxa3d",
        prompt: "Chibi human kart driver in striped helmet",
        mode: "text-to-3d",
        assetProfile: "animated-humanoid",
        texture: true,
        pbr: true,
        rig: false,
      },
      voxaReferenceImage: { available: true, generate: generateRef },
      skipLocalOptimization: true,
    });

    expect(generateRef).toHaveBeenCalledTimes(1);
    expect(seenTools).toEqual(["text_to_3d", "get_task"]);
    // Humanoid fallback still enforces canonical T-pose clause on text_to_3d
    expect(seenPrompts[0]).toMatch(/symmetric T-pose/i);
    expect(result.outcome).toMatchObject({
      outcome: "completed",
      generationMode: "text_to_3d_reference_fallback",
    });
    if (result.outcome.outcome === "completed") {
      expect(result.outcome.referenceImageWarning).toContain("429 rate limited");
      expect(result.outcome.referenceImageWarning).not.toContain("vx_secret_fallback_key");
    }
  });
});
