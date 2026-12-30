import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStageDirectEditBridge,
  type StageDirectEditBridgeOptions,
  type StageDirectEditObject,
} from "../../../packages/game-sdk/dist/stage-bridge.js";
import { hasCompleteStageObjectList, parseProjectedStageObject, parseStageProjectionSnapshot, PreviewBridgeClient } from "./bridge-client.js";
import { MAX_INSPECT_OBJECTS } from "./scene-inspector.js";
import type { RecordingAudioBinding } from "./stage-recording-audio.js";

const actor: StageDirectEditObject = {
  objectId: "hero",
  sceneId: "main",
  label: "Hero",
  kind: "player",
  screenBounds: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 },
  visible: true,
  zIndex: 10,
  depth: 2.5,
  pickable: true,
  editableProps: [{ key: "color", label: "Color", type: "color", group: "material", applyPolicy: "live" }],
  props: { color: "#38bdf8" },
};

function rawProjection(objects: readonly unknown[]) {
  return {
    type: "pm:bridge:projection",
    protocolVersion: 1,
    sceneId: "main",
    seed: 42,
    phase: "playing",
    tick: 8,
    score: 0,
    ringsPassed: 0,
    totalRings: 0,
    hull: 1,
    maxHull: 1,
    boostCharge: 0,
    viewport: { cssWidth: 800, cssHeight: 450, dpr: 1 },
    objects,
  };
}

describe("Preview bridge object identity and layers", () => {
  it("preserves finite stacking, depth and pickability for projections and picked objects", () => {
    const projected = parseStageProjectionSnapshot(rawProjection([actor]));
    expect(projected?.objects[0]).toMatchObject({ zIndex: 10, depth: 2.5, pickable: true });
    expect(hasCompleteStageObjectList(projected!)).toBe(true);
    expect(parseProjectedStageObject({ ...actor, zIndex: -2, depth: 0, pickable: false })).toMatchObject({
      zIndex: -2, depth: 0, pickable: false,
    });
    const invalid = parseProjectedStageObject({ ...actor, zIndex: Number.NaN, depth: "close", pickable: "no" });
    expect(invalid).not.toHaveProperty("zIndex");
    expect(invalid).not.toHaveProperty("depth");
    expect(invalid).not.toHaveProperty("pickable");
  });

  it("marks collapsed IDs, malformed rows and truncated evidence while retaining a bounded inspector snapshot", () => {
    const overflow = Array.from({ length: MAX_INSPECT_OBJECTS }, (_, index) => ({ ...actor, objectId: `node-${index}` }));
    const cases = [
      [actor, { ...actor, zIndex: 0 }],
      [actor, { ...actor, objectId: " hero " }],
      [actor, { ...actor, label: undefined }],
      [...overflow, { ...actor, objectId: overflow[0]!.objectId }],
    ];
    for (const objects of cases) {
      const frame = parseStageProjectionSnapshot(rawProjection(objects));
      expect(frame?.objects).toHaveLength(Math.min(objects.length - 1, MAX_INSPECT_OBJECTS));
      expect(frame?.objectListIncomplete).toBe(true);
      expect(hasCompleteStageObjectList(frame!)).toBe(false);
    }
  });

  it("blocks the real SDK's ID-based setter when an exact frame reveals an indistinguishable second layer", async () => {
    const background = { ...actor, zIndex: 0 };
    let objects = [actor];
    const onLiveObjectPatch = vi.fn<NonNullable<StageDirectEditBridgeOptions["onLiveObjectPatch"]>>((id, patch, { object }) => {
      objects = objects.map((candidate) => candidate.zIndex === object.zIndex
        ? { ...candidate, props: { ...candidate.props, ...patch } }
        : candidate);
      return { ok: true, props: objects.find((candidate) => candidate.objectId === id)?.props ?? {} };
    });
    const runtime = createStageDirectEditBridge({ getObjects: () => objects, onLiveObjectPatch });
    const bridge = new PreviewBridgeClient();
    let stagePort: MessagePort | undefined;
    const targetWindow = {
      postMessage({ nonce }: { nonce: string }, _origin: string, [port]: [MessagePort]) {
        stagePort = port;
        runtime.attachPort(port);
        port.postMessage({ type: "pm:bridge:ready", protocolVersion: 1, nonce, pointEditFrame: true });
        port.postMessage(runtime.buildProjection());
      },
    } as unknown as Window;

    try {
      expect(await bridge.connect({ targetWindow, targetOrigin: "http://127.0.0.1", nonce: "review-proof" }))
        .toMatchObject({ mode: "connected" });
      await vi.waitFor(() => expect(bridge.getLastProjection()?.objects[0]?.zIndex).toBe(10));

      objects = [background, actor];
      expect(runtime.pickAt(0.5, 0.5)?.zIndex).toBe(10);
      const frame = await bridge.readPointEditFrame();
      expect(frame?.objects[0]?.zIndex).toBe(0);
      expect(frame?.objectListIncomplete).toBe(true);
      // The last broadcast still describes the earlier, unambiguous frame.
      expect(bridge.getLastProjection()?.objectListIncomplete).toBeUndefined();
      const patch = { color: "#ef4444" };
      const meta = { documentRevision: 1, operationId: "color-edit", applyPolicy: "live" as const };
      await expect(bridge.pick(0.5, 0.5, frame!)).resolves.toBeNull();
      await expect(bridge.patchObject("hero", patch, meta)).resolves.toBeNull();
      expect(onLiveObjectPatch).not.toHaveBeenCalled();
      expect(objects.map(({ props }) => props?.color)).toEqual(["#38bdf8", "#38bdf8"]);

      await bridge.requestProjection();
      await vi.waitFor(() => expect(bridge.getLastProjection()?.objectListIncomplete).toBe(true));
      await expect(bridge.patchObject("hero", patch, meta)).resolves.toBeNull();
      expect(onLiveObjectPatch).not.toHaveBeenCalled();

      objects = [actor];
      const recoveredFrame = await bridge.readPointEditFrame();
      expect(recoveredFrame?.objectListIncomplete).toBeUndefined();
      await expect(bridge.pick(0.5, 0.5, recoveredFrame!)).resolves.toMatchObject({ zIndex: 10, depth: 2.5 });
      await expect(bridge.patchObject("hero", patch, meta)).resolves.toMatchObject({ ok: true, ack: { ok: true } });
      expect(onLiveObjectPatch).toHaveBeenCalledOnce();
      expect(objects[0]?.props?.color).toBe("#ef4444");

      await vi.waitFor(() => expect(bridge.getLastProjection()?.objectListIncomplete).toBeUndefined());
      stagePort!.postMessage({ ...runtime.buildProjection(), viewport: null });
      await vi.waitFor(() => expect(bridge.hasIncompleteObjectList()).toBe(true));
      await expect(bridge.patchObject("hero", { color: "#16a34a" }, { ...meta, documentRevision: 2 })).resolves.toBeNull();
      expect(onLiveObjectPatch).toHaveBeenCalledOnce();
    } finally {
      bridge.disconnectImmediate();
      runtime.dispose();
    }
  });
});

describe("local recording audio negotiation", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function connect(
    bridge: PreviewBridgeClient,
    echo: (binding: RecordingAudioBinding) => unknown = binding => binding,
    targetOrigin = "http://127.0.0.1:4242",
  ) {
    const port = Object.assign(new EventTarget(), {
      start() {}, close: vi.fn(), postMessage: vi.fn(),
      onmessage: null as ((event: MessageEvent) => void) | null,
    });
    vi.stubGlobal("MessageChannel", class { port1 = port; port2 = {}; });
    vi.stubGlobal("AudioContext", class { close = async () => {}; });
    let request!: RecordingAudioBinding;
    const targetWindow = {
      postMessage(data: { nonce: string; recordingAudio: RecordingAudioBinding }) {
        request = data.recordingAudio;
        const reply = (nonce: string, recordingAudio: unknown) => port.onmessage!(new MessageEvent("message", {
          data: { type: "pm:bridge:ready", protocolVersion: 1, nonce, recordingAudio },
        }));
        reply("stale nonce", request);
        reply(data.nonce, echo(request));
      },
    } as unknown as Window;
    expect(await bridge.connect({ targetWindow, targetOrigin, nonce: "local-preview-nonce" }))
      .toMatchObject({ mode: "connected" });
    return { request, port };
  }

  it("requires exact current echo and never offers recording to a private cloud preview", async () => {
    const bridge = new PreviewBridgeClient();
    bridge.setRecordingAudioEpochSource(() => 19);
    for (const echo of [
      () => undefined,
      (id: RecordingAudioBinding) => ({ ...id, sessionId: "stale" }),
      (id: RecordingAudioBinding) => ({ ...id, epoch: 18 }),
    ]) {
      const { request } = await connect(bridge, echo);
      expect(request.epoch).toBe(19);
      expect(request.sessionId.trim().length).toBeGreaterThan(0);
      expect(request.sessionId.length).toBeLessThanOrEqual(128);
      expect(bridge.startRecordingAudio(() => true)).toBeNull();
    }
    const cloud = await connect(bridge, () => ({ sessionId: "cloud", epoch: 19 }),
      "https://d-0123456789abcdef0123456789abcdef.preview.example.org");
    expect(cloud.request).toBeUndefined();
    expect(bridge.startRecordingAudio(() => true)).toBeNull();
    bridge.disconnectImmediate();
  });

  it("sends one heartbeat per second, strictly increases ids and fences the mount epoch", async () => {
    vi.useFakeTimers();
    const bridge = new PreviewBridgeClient();
    let epoch = 5;
    bridge.setRecordingAudioEpochSource(() => epoch);
    const { port, request } = await connect(bridge);
    expect(bridge.startRecordingAudio(() => false)).toBeNull();
    const audio = bridge.startRecordingAudio(() => true)!;
    vi.advanceTimersByTime(999);
    expect(port.postMessage).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1001);
    audio.stop();
    expect(port.postMessage.mock.calls).toEqual(["start", "heartbeat", "heartbeat", "stop"].map(action =>
      [{ type: "pm:bridge:recording_audio", ...request, recordingId: 1, action }]));
    const second = bridge.startRecordingAudio(() => true)!;
    expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ recordingId: 2, action: "start" }));
    epoch++;
    vi.advanceTimersByTime(1000);
    expect(await second.ready).toBeNull();
    expect(bridge.startRecordingAudio(() => true)).toBeNull();
    expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ recordingId: 2, action: "cancel" }));
    expect(vi.getTimerCount()).toBe(0);
    bridge.disconnectImmediate();
  });

  it("cancels the old tap before port replacement and detaches even on immediate disconnect", async () => {
    const bridge = new PreviewBridgeClient();
    const first = await connect(bridge);
    const audio = bridge.startRecordingAudio(() => true)!;
    const oldListener = getEventListeners(first.port, "message")[0]!;
    const next = await connect(bridge);
    expect(await audio.ready).toBeNull();
    expect(next.request.sessionId).not.toBe(first.request.sessionId);
    expect(first.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ action: "cancel" }));
    expect(first.port.close).toHaveBeenCalledOnce();
    expect(getEventListeners(first.port, "message")).toHaveLength(0);
    const fresh = bridge.startRecordingAudio(() => true)!;
    oldListener(new MessageEvent("message", { data: {
      type: "pm:bridge:recording_audio_status", ...next.request, recordingId: 2, status: "muted",
    } }));
    expect(next.port.postMessage).toHaveBeenCalledOnce();
    bridge.disconnectImmediate();
    expect(await fresh.ready).toBeNull();
    expect(getEventListeners(next.port, "message")).toHaveLength(0);
    expect(next.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ action: "cancel" }));
  });
});
