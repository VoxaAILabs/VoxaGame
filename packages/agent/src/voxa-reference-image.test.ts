import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve3dAssetIntent, type Model3dGenerationRequest } from "@pressmake/protocol";
import { encodePngRgba, generateProceduralGlbBuffer, MediaJobJournal } from "@pressmake/core";
import {
  buildVoxa3dReferenceImagePrompt,
  generateModel3dWithJournal,
  inferVoxa3dReferenceAssetCategory,
  resolveVoxa3dFriendlyStatus,
  shouldUseVoxa3dReferenceImageFirst,
  VOXA_3D_PHASE_MESSAGES,
  VOXA_3D_REFERENCE_TO_3D_MESSAGE,
  type Voxa3dReferenceImageGenerator,
  type Voxa3dReferenceImageOptions,
} from "./index.js";

function makeTinyPngBase64(fill = 200): string {
  return encodePngRgba({
    width: 4,
    height: 4,
    rgba: new Uint8Array(4 * 4 * 4).fill(fill),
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

function expectWhiteStudio(prompt: string) {
  expect(prompt).toMatch(/one complete, uncropped subject/i);
  expect(prompt).toMatch(/single camera view/i);
  expect(prompt).not.toMatch(/turnaround|multi-view/i);
  expect(prompt).toContain("solid seamless pure white #FFFFFF background to all edges");
  expect(prompt).toMatch(/no floor, no horizon line, no baked cast ground shadow/i);
  expect(prompt).toMatch(/directional studio key light and soft fill/i);
  expect(prompt).toMatch(/crisp volumetric form/i);
  expect(prompt).toMatch(/material-specific highlights without clipping/i);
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
    expectWhiteStudio(res.prompt);
    expect(res.prompt).toMatch(/no text, no watermark/i);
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
    expectWhiteStudio(prop.prompt);
    expect(prop.prompt).toMatch(/only to the subject's color and surface finish/i);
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
    expectWhiteStudio(statueRef.prompt);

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
  type ReferenceRequest = Pick<
    Model3dGenerationRequest,
    "prompt" | "assetProfile" | "posePreset" | "preserveBaseOrShape" | "wheelPolicy" | "referenceImage"
  >;
  type ReferenceOptions = Pick<Voxa3dReferenceImageOptions, "intent" | "artDirection">;

  async function runImageTo3d(request: ReferenceRequest, options: ReferenceOptions = {}) {
    const journal = new InMemoryMediaJobJournal();
    const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const seenTools: string[] = [];
    const seenProgressWarnings: string[] = [];
    const refPngBase64 = makeTinyPngBase64();
    const generateRef = vi.fn<Voxa3dReferenceImageGenerator>().mockResolvedValue({
      bytesBase64: refPngBase64,
      mediaType: "image/png",
      provider: "openai",
      model: "gpt-image-1.5",
      localPath: "/tmp/ref.png",
    });

    let uploadArgs: unknown;
    let imageArgs: unknown;
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "https://voxa3d.ai/mcp") {
        const body = JSON.parse(String(init?.body)) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
        seenTools.push(body.params.name);
        if (body.params.name === "upload_image") {
          uploadArgs = body.params.arguments;
          return mcpJsonResponse(body.id, mcpToolResult({ id: "img_ref_01" }));
        }
        if (body.params.name === "image_to_3d") {
          imageArgs = body.params.arguments;
          return mcpJsonResponse(body.id, mcpToolResult({ id: "voxa_ref_task_01", status: "PENDING" }));
        }
        if (body.params.name === "get_task") {
          return mcpJsonResponse(
            body.id,
            mcpToolResult({
              id: "voxa_ref_task_01",
              mode: "textured",
              status: "SUCCEEDED",
              progress: 100,
              model_urls: { glb: "https://cdn.voxa3d.ai/ref.glb" },
            }),
          );
        }
        throw new Error(`Unexpected Voxa tool: ${body.params.name}`);
      }
      if (url === "https://cdn.voxa3d.ai/ref.glb") {
        return new Response(new Uint8Array(glb), { status: 200, headers: { "Content-Type": "model/gltf-binary" } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await generateModel3dWithJournal({
      projectId: "proj-voxa-ref",
      config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "vx_secret_ref_test", fetchImpl },
      journal,
      request: {
        idempotencyKey: "op-ref-first",
        providerAccountId: "voxa3d",
        mode: request.referenceImage ? "image-to-3d" : "text-to-3d",
        texture: true,
        pbr: true,
        rig: false,
        ...request,
      },
      voxaReferenceImage: { available: true, generate: generateRef, ...options },
      onProgress: ({ poll }) => {
        if (poll.warning) seenProgressWarnings.push(poll.warning);
      },
      skipLocalOptimization: true,
    });

    expect(seenTools).toEqual(["upload_image", "image_to_3d", "get_task"]);
    expect(uploadArgs).toEqual({
      image_base64: request.referenceImage?.bytesBase64 ?? refPngBase64,
      file_name: "reference.png",
    });
    expect(imageArgs).toEqual({
      image_id: "img_ref_01",
      mode: "textured",
      idempotency_key: result.job.jobId,
    });
    return { generateRef, seenProgressWarnings, outcome: result.outcome };
  }

  async function generateReference(
    request: Omit<ReferenceRequest, "referenceImage">,
    options?: ReferenceOptions,
  ) {
    const { generateRef, seenProgressWarnings, outcome } = await runImageTo3d(request, options);
    expect(generateRef).toHaveBeenCalledTimes(1);
    expect(seenProgressWarnings).toContain(VOXA_3D_PHASE_MESSAGES.generating_reference);
    expect(seenProgressWarnings).toContain(VOXA_3D_REFERENCE_TO_3D_MESSAGE);
    expect(outcome).toMatchObject({
      outcome: "completed",
      generationMode: "image_to_3d_via_reference",
      referenceImageSource: "generated",
      referenceImagePath: "/tmp/ref.png",
      referenceImageProvider: "openai",
      referenceImageModel: "gpt-image-1.5",
    });
    const [input] = generateRef.mock.calls[0]!;
    expect(input.aspectRatio).toBe("1:1");
    expect(input.prompt).toContain(`Subject: ${request.prompt}.`);
    expectWhiteStudio(input.prompt);
    return input;
  }

  it("generates a concept reference image first and calls Voxa3D upload_image + image_to_3d (never text_to_3d)", async () => {
    const ref = await generateReference({
      prompt: "Red toy racing kart with empty open cockpit, no driver",
      assetProfile: "articulated-vehicle",
    });
    expect(ref.category).toBe("vehicle");
    expect(ref.prompt).toMatch(/four distinct well-separated wheels/i);
    expect(ref.prompt).toMatch(/unoccupied and empty/i);
  });

  it("honors resolved intent when the raw subject would suggest a humanoid", async () => {
    const prompt = "Armored knight with folded arms";
    const intent = resolve3dAssetIntent({ prompt, manualOverride: "preserve_shape" });
    const ref = await generateReference({ prompt, assetProfile: "animated-humanoid" }, { intent });
    expect(ref.category).toBe("prop");
    expect(ref.prompt).toMatch(/preserving its described pose/i);
    expect(ref.prompt).not.toMatch(/T-pose|A-pose|no pedestal/i);
  });

  it("preserves a requested base and pose even when the upstream intent suggests wheels", async () => {
    const prompt = "Crimson racing kart";
    const intent = resolve3dAssetIntent({ prompt, slotProfile: "articulated-vehicle" });
    const ref = await generateReference({ prompt, preserveBaseOrShape: true }, { intent });
    expect(ref.category).toBe("prop");
    expect(ref.prompt).toMatch(/preserving its described pose.*base, pedestal, stand, plinth/i);
    expect(ref.prompt).not.toMatch(/no (?:display base|pedestal|stand|plinth)|four distinct well-separated wheels/i);
  });

  it("overrides the upstream four-wheel policy without losing the empty cockpit", async () => {
    const prompt = "Racing kart with open cockpit";
    const intent = resolve3dAssetIntent({ prompt, slotProfile: "articulated-vehicle" });
    expect(intent.wheelPolicy).toBe("four_detached");
    const ref = await generateReference({ prompt, wheelPolicy: "preserve_wheel_count" }, { intent });
    expect(ref.category).toBe("vehicle");
    expect(ref.prompt).toMatch(/preserve the exact described wheel count/i);
    expect(ref.prompt).not.toMatch(/four distinct well-separated wheels/i);
    expect(ref.prompt).toMatch(/unoccupied and empty/i);
  });

  it("excludes display supports by default and respects natural matte finishes", async () => {
    const ref = await generateReference({ prompt: "Handwoven wool satchel with wooden toggles" });
    expect(ref.category).toBe("prop");
    expect(ref.prompt).toMatch(/no display base, no pedestal, no stand, no plinth/i);
    expect(ref.prompt).toMatch(/matte fabrics, wood, skin, and intentionally matte surfaces/i);
  });

  it("limits a dark night art bible to the prop's color and finish", async () => {
    const ref = await generateReference({ prompt: "Carved oak lantern with brass fittings" }, {
      artDirection: {
        presetId: "lowpoly-3d",
        stylePrompt: "dark midnight fantasy",
        paletteHex: ["#121830", "#785634"],
        lighting: "moonlit night with cool blue rim light",
        cameraStyle: "wide landscape shot",
        avoidList: [],
      },
    });
    expect(ref.category).toBe("prop");
    expect(ref.prompt).toContain("dark midnight fantasy");
    expect(ref.prompt).toContain("#121830, #785634");
    expect(ref.prompt).toContain("moonlit night with cool blue rim light");
    expect(ref.prompt).toMatch(/only to the subject's color and surface finish/i);
    expect(ref.prompt).not.toMatch(/wide landscape shot|dark background/i);
  });

  it.each([
    ["t-pose", "horizontally at shoulder height", "down"],
    ["a-pose", "35 degrees below horizontal", "inward"],
  ] as const)("keeps full-body %s hand and foot placement in the studio", async (posePreset, arms, palms) => {
    const ref = await generateReference({ prompt: "Space ranger", assetProfile: "animated-humanoid", posePreset });
    expect(ref.category).toBe("character");
    expect(ref.prompt.toLowerCase()).toContain(`symmetric frontal ${posePreset}`);
    expect(ref.prompt).toContain(arms);
    expect(ref.prompt).toContain(`open empty hands with palms facing ${palms}`);
    expect(ref.prompt).toContain("feet flat");
  });

  it("uploads user reference bytes unchanged without generating a studio reference", async () => {
    const { generateRef, outcome } = await runImageTo3d({
      prompt: "Toy kart",
      referenceImage: { mediaType: "image/png", bytesBase64: makeTinyPngBase64(90), role: "concept-mockup" },
    });
    expect(generateRef).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      outcome: "completed",
      generationMode: "image_to_3d_user_reference",
      referenceImageSource: "user",
    });
  });

  it.each([
    { skip: false, generationMode: "text_to_3d_no_image_provider" },
    { skip: true, generationMode: "text_to_3d_direct" },
  ])("submits text and records $generationMode when bypassing auto references", async ({ skip, generationMode }) => {
    const journal = new InMemoryMediaJobJournal();
    const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
    const seenTools: string[] = [];
    const generateRef = vi.fn<Voxa3dReferenceImageGenerator>();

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
        ...(skip ? { skipReferenceImage: true } : {}),
        texture: true,
        pbr: true,
        rig: false,
      },
      voxaReferenceImage: skip ? { available: true, generate: generateRef } : { available: false },
      skipLocalOptimization: true,
    });

    expect(generateRef).not.toHaveBeenCalled();
    expect(seenTools).toEqual(["text_to_3d", "get_task"]);
    expect(result.outcome).toMatchObject({ outcome: "completed", generationMode });
    expect(JSON.parse(result.job.resultJson!)).toMatchObject({ generationMode });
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
    expect(seenPrompts[0]).not.toContain("#FFFFFF");
    expect(result.outcome).toMatchObject({
      outcome: "completed",
      generationMode: "text_to_3d_reference_fallback",
    });
    if (result.outcome.outcome === "completed") {
      expect(result.outcome.referenceImageWarning).toContain("429 rate limited");
      expect(result.outcome.referenceImageWarning).not.toContain("vx_secret_fallback_key");
      const receipt = JSON.parse(result.job.resultJson!);
      expect(receipt).toMatchObject({
        generationMode: "text_to_3d_reference_fallback",
        referenceImageWarning: result.outcome.referenceImageWarning,
      });
      expect(receipt).not.toHaveProperty("referenceImageSource");
    }
  });
});
