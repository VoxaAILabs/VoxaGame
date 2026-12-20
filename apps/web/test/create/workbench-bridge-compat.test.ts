import { describe, expect, it, vi } from "vitest";
import { failureFixtures, starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import {
  PreviewBridgeClient,
  isAllowedPreviewBridgeOrigin,
} from "../../../workbench/src/bridge-client.js";
import {
  SceneInspectorController,
  buildSceneInspectSnapshot,
  parseSceneInspectorTargetOrigin,
} from "../../../workbench/src/scene-inspector.js";
import type { StageProjectionSnapshot } from "../../../workbench/src/types.js";

const CLOUD_PREVIEW_ORIGIN = `https://${failureFixtures.expiredPreview.grant.host}`;
const PUBLIC_PLAY_ORIGIN = `https://g-${starterManifests[0].releaseId}.bigsmart.cc`;
const SHARED_DOMAIN_PREVIEW = `https://d-${"a".repeat(32)}.bigsmart.cc`;

function makeProjection(): StageProjectionSnapshot {
  return {
    sceneId: "rooftop-run",
    seed: 7,
    phase: "playing",
    tick: 24,
    score: 100,
    ringsPassed: 1,
    totalRings: 5,
    hull: 3,
    maxHull: 3,
    boostCharge: 0.5,
    selectedObjectId: null,
    viewport: { cssWidth: 1280, cssHeight: 720, dpr: 2 },
    objects: [
      {
        objectId: "hero-fox",
        label: "Fox",
        kind: "player",
        screenBounds: { x: 0.4, y: 0.4, w: 0.15, h: 0.15 },
      },
    ],
  };
}

describe("Workbench bridge & scene inspector strict targetOrigin compatibility", () => {
  it("accepts exact desktop local origins and isolated private cloud preview origins while refusing wildcards and public play origins", async () => {
    expect(isAllowedPreviewBridgeOrigin("http://127.0.0.1:45678")).toBe(true);
    expect(isAllowedPreviewBridgeOrigin("http://127.0.0.1")).toBe(true);
    expect(isAllowedPreviewBridgeOrigin("http://localhost:3000")).toBe(true);
    expect(isAllowedPreviewBridgeOrigin(CLOUD_PREVIEW_ORIGIN)).toBe(true);

    expect(isAllowedPreviewBridgeOrigin("*")).toBe(false);
    expect(isAllowedPreviewBridgeOrigin(`${CLOUD_PREVIEW_ORIGIN}/`)).toBe(false);
    expect(isAllowedPreviewBridgeOrigin(PUBLIC_PLAY_ORIGIN)).toBe(false);
    expect(isAllowedPreviewBridgeOrigin(SHARED_DOMAIN_PREVIEW)).toBe(false);
    expect(isAllowedPreviewBridgeOrigin("https://evil.example")).toBe(false);

    // Connect over private cloud preview origin (d-<32 hex>.<preview-domain>)
    const postedOrigins: string[] = [];
    const targetWindow = {
      postMessage(data: Record<string, unknown>, targetOrigin: string, transfer?: MessagePort[]) {
        postedOrigins.push(targetOrigin);
        if (data.type !== "pm:bridge:connect" || !transfer?.[0]) return;
        const port = transfer[0];
        port.start();
        port.postMessage({
          type: "pm:bridge:ready",
          protocolVersion: 1,
          nonce: data.nonce,
          sceneId: "rooftop-run",
          seed: 7,
          phase: "playing",
        });
      },
    } as unknown as Window;

    const bridge = new PreviewBridgeClient();
    const connected = await bridge.connect({
      targetWindow,
      targetOrigin: CLOUD_PREVIEW_ORIGIN,
      nonce: "cloud-preview-nonce",
      timeoutMs: 500,
      maxAttempts: 2,
    });
    expect(connected).toMatchObject({
      mode: "connected",
      targetOrigin: CLOUD_PREVIEW_ORIGIN,
      originKind: "cloud_private_preview",
    });
    expect(bridge.getTargetOrigin()).toBe(CLOUD_PREVIEW_ORIGIN);
    expect(bridge.getOriginKind()).toBe("cloud_private_preview");
    expect(postedOrigins).toEqual([CLOUD_PREVIEW_ORIGIN]);
    bridge.disconnectImmediate();

    // Forbidden targetOrigins MUST fail closed without ever invoking postMessage!
    const postSpy = vi.fn();
    const blockedWindow = { postMessage: postSpy } as unknown as Window;
    for (const badOrigin of [
      "*",
      "http://game.fixture",
      "http://game.studio-ux.fixture",
      PUBLIC_PLAY_ORIGIN,
      SHARED_DOMAIN_PREVIEW,
      `${CLOUD_PREVIEW_ORIGIN}/index.html`,
    ]) {
      const res = await bridge.connect({
        targetWindow: blockedWindow,
        targetOrigin: badOrigin,
        nonce: "blocked-nonce",
        timeoutMs: 200,
        maxAttempts: 1,
      });
      expect(res.mode).toBe("legacy");
      expect(bridge.getTargetOrigin()).toBeNull();
    }
    expect(postSpy).not.toHaveBeenCalled();
  });

  it("validates strict exact targetOrigin in SceneInspectorController and buildSceneInspectSnapshot", () => {
    expect(parseSceneInspectorTargetOrigin(CLOUD_PREVIEW_ORIGIN)).toEqual({
      ok: true,
      origin: CLOUD_PREVIEW_ORIGIN,
      kind: "cloud_private_preview",
    });
    expect(parseSceneInspectorTargetOrigin("http://127.0.0.1:45678")).toEqual({
      ok: true,
      origin: "http://127.0.0.1:45678",
      kind: "desktop_local",
    });
    expect(parseSceneInspectorTargetOrigin(PUBLIC_PLAY_ORIGIN).ok).toBe(false);

    const cloudSnap = buildSceneInspectSnapshot(makeProjection(), {
      engineId: "phaser-2d",
      targetOrigin: CLOUD_PREVIEW_ORIGIN,
      capturedAtMs: 1000,
    });
    expect(cloudSnap.error).toBeUndefined();
    expect(cloudSnap.targetOrigin).toBe(CLOUD_PREVIEW_ORIGIN);
    expect(cloudSnap.originKind).toBe("cloud_private_preview");
    expect(cloudSnap.entityCount).toBe(1);

    const onSelectNode = vi.fn();
    const forbiddenController = new SceneInspectorController({
      getProjection: () => makeProjection(),
      getTargetOrigin: () => PUBLIC_PLAY_ORIGIN,
      onSelectNode,
    });
    expect(forbiddenController.getSnapshot().error).toBe("origin_forbidden");
    expect(forbiddenController.getSnapshot().nodes).toEqual([]);
    expect(forbiddenController.selectNode("hero-fox")).toBeNull();
    expect(onSelectNode).not.toHaveBeenCalled();
    forbiddenController.dispose();
  });
});
