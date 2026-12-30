import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { MessageChannel } from "node:worker_threads";
import {
  createStageDirectEditBridge,
  pickStageObjectsAt,
  type StageDirectEditObject,
  type StageEditablePropValue,
  type StageLivePatchEvent,
  type StagePortLike,
} from "./stage-bridge.js";

function makeObjects(): StageDirectEditObject[] {
  return [
    {
      objectId: "bg-sky",
      sceneId: "main",
      label: "Sky Backdrop",
      kind: "prop",
      zIndex: 0,
      screenBounds: { x: 0, y: 0, w: 1, h: 1 },
      assetSlotId: "sky-bg",
    },
    {
      objectId: "hero",
      sceneId: "main",
      label: "Hero Fox",
      kind: "player",
      zIndex: 10,
      depth: 10,
      screenBounds: { x: 0.4, y: 0.4, w: 0.1, h: 0.1 },
      tuningKeys: ["moveSpeed", "gravity"],
      assetSlotId: "hero-fox",
      editableProps: [
        { key: "tint", label: "Tint", type: "color" },
        { key: "scale", label: "Scale", type: "number", min: 0.5, max: 3, step: 0.25 },
        { key: "invincible", type: "boolean" },
        { key: "pose", type: "string", options: ["idle", "run", "jump"] },
      ],
      props: { tint: "#ffffff", scale: 1, invincible: false, pose: "idle" },
    },
    {
      objectId: "foreground-gate",
      sceneId: "main",
      label: "Foreground Gate",
      kind: "prop",
      zIndex: 25,
      screenBounds: { x: 0.35, y: 0.35, w: 0.3, h: 0.3 },
      tuningKeys: ["gateWidth"],
      assetSlotId: "gate-arch",
    },
    {
      objectId: "hidden-boss",
      sceneId: "main",
      label: "Hidden Boss",
      kind: "hazard",
      zIndex: 50,
      visible: false,
      screenBounds: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 },
    },
    {
      objectId: "unpickable-hud",
      sceneId: "main",
      label: "HUD Frame",
      kind: "prop",
      zIndex: 100,
      pickable: false,
      screenBounds: { x: 0, y: 0, w: 1, h: 1 },
    },
  ];
}

function createPortPair() {
  const clientMessages: unknown[] = [];
  let hostPort!: StagePortLike;
  const hostPortObj: StagePortLike = {
    onmessage: null,
    postMessage(msg) {
      clientMessages.push(msg);
    },
  };
  hostPort = hostPortObj;
  return {
    hostPort,
    clientMessages,
    sendToHost(msg: unknown) {
      hostPort.onmessage?.({ data: msg });
    },
  };
}

describe("createStageDirectEditBridge", () => {
  it("projects the local corners of visible horns, bumper and wheels without oblique world-box inflation", () => {
    // Resolve the renderer from its consumer. The SDK stays renderer-independent.
    const THREE = createRequire(new URL("../../three-runtime/package.json", import.meta.url))("three");
    const parent = new THREE.Group();
    const root = new THREE.Group();
    parent.add(root);
    parent.rotation.y = 0.43;
    parent.position.x = 0.18;
    for (const [x, y, z] of [[0, 0, 0], [0.9, 1.7, -0.3], [-1.4, -0.7, 0.3], [0, -0.5, 2.3]]) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.5, 0.4));
      mesh.position.set(x, y, z);
      mesh.rotation.z = 0.29;
      root.add(mesh);
    }
    const camera = new THREE.PerspectiveCamera(55, 1.6, 0.1, 100);
    camera.position.set(3, 2, 10);
    camera.lookAt(0, 0, 0);
    const box = new THREE.Box3();
    const bridge = createStageDirectEditBridge({
      getObjects: () => [{ objectId: "hero", label: "Hero", kind: "player",
        screenBounds: { x: 0.49, y: 0.49, w: 0.02, h: 0.02 } }],
      getObject3D: () => ({ object3d: root, camera, box }),
      getStateSummary: () => ({ sceneId: "main", seed: 1, phase: "playing", tick: 1,
        viewport: { cssWidth: 960, cssHeight: 600, dpr: 2 } }),
    });
    const projection = bridge.buildProjection();
    const bounds = projection.objects[0]!.screenBounds!;
    const xs: number[] = [], ys: number[] = [];
    // Each test mesh is a cuboid. Its actual vertices provide an independent oracle.
    for (const mesh of root.children) {
      const positions = mesh.geometry.getAttribute("position");
      for (let i = 0; i < positions.count; i++) {
        const pt = new THREE.Vector3().fromBufferAttribute(positions, i).applyMatrix4(mesh.matrixWorld).project(camera);
        xs.push((1 + pt.x) * 480);
        ys.push((1 - pt.y) * 300);
      }
    }
    expect(bounds.x * 960).toBeCloseTo(Math.min(...xs) - 10);
    expect(bounds.y * 600).toBeCloseTo(Math.min(...ys) - 10);
    expect((bounds.x + bounds.w) * 960).toBeCloseTo(Math.max(...xs) + 10);
    expect((bounds.y + bounds.h) * 600).toBeCloseTo(Math.max(...ys) + 10);
    expect(bridge.pickAt(bounds.x + 0.02, bounds.y + 0.02)?.screenBounds).toEqual(bounds);
    expect(structuredClone(projection)).toEqual(projection);
    const hidden = new THREE.Group();
    hidden.visible = false;
    hidden.add(new THREE.Mesh(new THREE.BoxGeometry(100, 100, 100)));
    root.add(hidden);
    expect(bridge.getObjects()[0]!.screenBounds).toEqual(bounds);
    hidden.visible = true;
    hidden.children[0].material.visible = false;
    expect(bridge.getObjects()[0]!.screenBounds).toEqual(bounds);
    hidden.children[0].material.visible = true;
    hidden.userData.ignoreBounds = true;
    expect(bridge.getObjects()[0]!.screenBounds).toEqual(bounds);
    parent.visible = false;
    expect(bridge.getObjects()[0]!.screenBounds).toBeUndefined();
    parent.visible = true;
    parent.position.copy(camera.position);
    expect(bridge.getObjects()[0]!.screenBounds).toEqual({ x: 0, y: 0, w: 1, h: 1 });
    parent.position.z += 40;
    expect(bridge.getObjects()[0]!.screenBounds).toBeUndefined();
    expect(bridge.pickAt(0.5, 0.5)).toBeNull();
  });

  it("sends bounded inspector metadata without making it game state", () => {
    const object: StageDirectEditObject = {
      objectId: "orb", label: "Orb", kind: "prop", props: { size: 3 }, tuningKeys: ["launch"],
      inspector: { material: "procedural-pbr", proceduralAudio: "active",
        tuningLabels: { launch: { labelZh: "custom", labelEn: "Launch" } } },
      editableProps: [{ type: "number", key: "size", labelZh: "size-local", labelEn: "Size" }],
    };
    const bridge = createStageDirectEditBridge({ getObjects: () => [object] });
    expect(bridge.buildProjection().objects[0]?.props).toEqual({
      size: 3, "pm:material": "procedural-pbr", "pm:audio": "active",
      "pm:zh:launch": "custom", "pm:en:launch": "Launch", "pm:zh:size": "size-local", "pm:en:size": "Size",
    });
    expect(bridge.inspectObject("orb")?.propValues).toEqual({ size: 3 });
    expect(object.props).toEqual({ size: 3 });
  });

  it.each([
    ["pressmake://workbench", false, true],
    ["http://localhost:4123", false, false],
    ["http://localhost:4123", true, true],
    ["http://127.0.0.1:4123", true, true],
    ["https://localhost.invalid", true, false],
    ["http://127.0.0.1@remote.invalid", true, false],
    ["http://127.0.0.2", true, false],
    ["null", true, false],
  ] as const)("checks parent %s with harness opt-in %s", async (origin, enabled, accepted) => {
    vi.useFakeTimers();
    const parent = {};
    const nonce = "test-harness-nonce-123";
    const win = Object.assign(new EventTarget(), { parent, location: { hostname: "127.0.0.1", search: "?pm_bridge=1" } });
    vi.stubGlobal("window", win);
    vi.stubGlobal("fetch", async () => ({
      ok: true, json: async () => ({ protocolVersion: 1, parentOrigin: origin, nonce }),
    }));
    const bridge = createStageDirectEditBridge({ getObjects: makeObjects, ...(enabled ? { testParentOrigin: origin } : {}), trustedOrigins: ["https://localhost.invalid"] });
    try {
      bridge.mountPreviewBridge();
      await vi.advanceTimersByTimeAsync(0);
      const { hostPort, clientMessages } = createPortPair();
      const connect = (token: string) => win.dispatchEvent(Object.assign(new Event("message"), {
        source: parent, origin, ports: [hostPort], data: { type: "pm:bridge:connect", protocolVersion: 1, nonce: token },
      }));
      connect("wrong-nonce");
      expect(clientMessages).toEqual([]);
      connect(nonce);
      expect(clientMessages.length > 0).toBe(accepted);
    } finally {
      bridge.dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("observes only subscribed game canvas actions and samples declared numeric slots without labels or text", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const canvas = { addEventListener(key: string, fn: (event: Record<string, unknown>) => void, opts: { signal: AbortSignal }) {
      listeners.set(key, fn);
      opts.signal.addEventListener("abort", () => listeners.delete(key));
    } };
    let lit = false;
    const summary = () => ({ sceneId: "main", seed: 9, tick: lit ? 3 : 1, phase: "playing" });
    const win = { parent: {}, location: { hostname: "localhost", search: "?pm_bridge=1" },
      innerWidth: 800, innerHeight: 600, __PRESSMAKE__: {
        getSnapshot: () => ({ ...summary(), metrics: { lit, unrelated: 99, name: "secret text" } }),
      } };
    vi.stubGlobal("window", win);
    vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("document", { querySelectorAll: () => [canvas] });
    const bridge = createStageDirectEditBridge({ getObjects: makeObjects, getStateSummary: summary, applyInitialEditableDocument: false });
    const { hostPort, clientMessages, sendToHost } = createPortPair();
    const detach = bridge.attachPort(hostPort);
    try {
      expect(listeners.size).toBe(0);
      sendToHost({ type: "pm:bridge:observe_play", enabled: true, slots: ["lit", "name"] });
      const key = { target: canvas, isTrusted: true };
      for (const e of [{ key: "x" }, { key: "ArrowUp", isComposing: true }, { key: "ArrowUp", isTrusted: false }]) {
        listeners.get("keydown")!({ ...key, ...e });
      }
      await vi.advanceTimersByTimeAsync(400);
      expect(clientMessages).toEqual([]);
      const pointer = { ...key, pointerId: 1, isPrimary: true, button: 0, clientX: 400, clientY: 300 };
      listeners.get("pointerdown")!(pointer);
      lit = true;
      listeners.get("pointerup")!({ ...pointer, clientX: 200 });
      await vi.advanceTimersByTimeAsync(300);
      expect(clientMessages).toMatchObject([{ type: "pm:bridge:play_action",
        gesture: { action: "drag", from: { x: .5, y: .5 }, to: { x: .25, y: .5 } },
        before: { readings: [false, null] }, after: { readings: [true, null] },
      }]);
      expect(JSON.stringify(clientMessages)).not.toMatch(/secret|unrelated|Hero Fox|editableProps/);
      listeners.get("keydown")!({ ...key, key: "ArrowUp" });
      sendToHost({ type: "pm:bridge:observe_play", enabled: false });
      await vi.advanceTimersByTimeAsync(300);
      expect(listeners.size).toBe(0);
      expect(clientMessages).toHaveLength(1);
    } finally {
      detach();
      bridge.dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("returns real ACKs over MessageChannel and rejects stale or partially invalid revision commands", async () => {
    const objects = makeObjects();
    const applied = vi.fn((id: string, patch: Record<string, StageEditablePropValue>) => {
      const target = objects.find(object => object.objectId === id)!;
      Object.assign(target.props!, patch);
      return target.props!;
    });
    const bridge = createStageDirectEditBridge({ getObjects: () => objects, onLiveObjectPatch: applied });
    const { port1, port2 } = new MessageChannel();
    const detach = bridge.attachPort(port2);
    let req = 0;
    const patch = (value: Record<string, unknown>, revision: number) => new Promise<Record<string, unknown>>(resolve => {
      const reqId = `channel-${++req}`;
      const receive = (message: Record<string, unknown>) => {
        if (message.reqId !== reqId) return;
        port1.off("message", receive);
        resolve(message);
      };
      port1.on("message", receive);
      port1.postMessage({ type: "pm:bridge:patch_object", reqId, objectId: "hero", patch: value,
        operationId: reqId, documentRevision: revision, applyPolicy: "live" });
    });
    try {
      expect(await patch({ scale: 2 }, 2)).toMatchObject({ ok: true, ack: {
        operationId: "channel-1", appliedRevision: 2, appliedProps: { scale: 2 }, ok: true,
      } });
      expect(objects.find(object => object.objectId === "hero")?.props?.scale).toBe(2);
      expect(await patch({ scale: 1 }, 1)).toMatchObject({ ok: false });
      expect(await patch({ scale: 3, undeclared: 1 }, 3)).toMatchObject({ ok: false });
      expect(applied).toHaveBeenCalledTimes(1);
      expect(objects.find(object => object.objectId === "hero")?.props?.scale).toBe(2);
    } finally { detach(); port1.close(); port2.close(); }
  });
  it("picks frontmost overlapping object by zIndex / depth order, skipping hidden and unpickable objects", () => {
    const objects = makeObjects();
    // At (0.45, 0.45), bg-sky (z=0), hero (z=10, smaller area), foreground-gate (z=25, larger area),
    // hidden-boss (visible=false, z=50), unpickable-hud (pickable=false, z=100) all overlap.
    // foreground-gate MUST win because zIndex 25 > 10 > 0, and invisible/unpickable are ignored.
    const hits = pickStageObjectsAt(objects, 0.45, 0.45);
    expect(hits.map((o) => o.objectId)).toEqual(["foreground-gate", "hero", "bg-sky"]);

    // In camera-distance lower-first mode, lower zIndex/depth wins.
    const nearFirst = pickStageObjectsAt(objects, 0.45, 0.45, { depthOrder: "lower-first" });
    expect(nearFirst.map((o) => o.objectId)).toEqual(["bg-sky", "hero", "foreground-gate"]);

    // Tie-breaking at identical zIndex prefers exact hit over padded hit, then smaller area.
    const tied: StageDirectEditObject[] = [
      { objectId: "panel", label: "Panel", kind: "prop", zIndex: 5, screenBounds: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 } },
      { objectId: "badge", label: "Badge", kind: "prop", zIndex: 5, screenBounds: { x: 0.25, y: 0.25, w: 0.1, h: 0.1 } },
    ];
    expect(pickStageObjectsAt(tied, 0.3, 0.3)[0]?.objectId).toBe("badge");
    // Outside badge bounds (0.37 > 0.35, within 0.02 pad), inside panel exact bounds -> panel wins as exact hit!
    expect(pickStageObjectsAt(tied, 0.36, 0.3)[0]?.objectId).toBe("panel");
    // Out-of-bounds query returns [].
    expect(pickStageObjectsAt(tied, 1.2, 0.5)).toEqual([]);
  });

  it("updates moving projection bounds while the menu stays on tick zero", async () => {
    vi.useFakeTimers();
    const parent = {};
    const nonce = "fixture-stage-bridge-nonce";
    const win = Object.assign(new EventTarget(), {
      parent, location: { hostname: "localhost", search: "?pm_bridge=1" },
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("fetch", async () => ({
      ok: true, json: async () => ({ protocolVersion: 1, parentOrigin: "pressmake://workbench", nonce }),
    }));
    let x = 0.25;
    const bridge = createStageDirectEditBridge({
      getObjects: () => [{ objectId: "hero", kind: "hero", label: "Hero", screenBounds: { x, y: 0.25, w: 0.2, h: 0.2 } }],
      getStateSummary: () => ({ sceneId: "main", seed: 0, phase: "menu", tick: 0 }),
    });
    try {
      bridge.mountPreviewBridge();
      await vi.advanceTimersByTimeAsync(0);
      const { hostPort, clientMessages } = createPortPair();
      win.dispatchEvent(Object.assign(new Event("message"), {
        source: parent,
        origin: "pressmake://workbench",
        ports: [hostPort],
        data: { type: "pm:bridge:connect", protocolVersion: 1, nonce },
      }));
      expect(clientMessages.at(-1)).toMatchObject({ type: "pm:bridge:projection",
        phase: "menu", tick: 0, objects: [{ screenBounds: { x: 0.25 } }] });
      x = 0.5;
      await vi.advanceTimersByTimeAsync(80);
      expect(clientMessages.at(-1)).toMatchObject({ type: "pm:bridge:projection",
        phase: "menu", tick: 0, objects: [{ screenBounds: { x: 0.5 } }] });
    } finally {
      bridge.dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("answers a frame-qualified pick without changing gameplay selection", () => {
    let tick = 0;
    const bridge = createStageDirectEditBridge({
      getObjects: makeObjects,
      getStateSummary: () => ({
        sceneId: "main", seed: 0, phase: "menu", tick,
        viewport: {
          cssWidth: 640, cssHeight: 360, dpr: 2,
          contentRect: { x: 40, y: 22, width: 640, height: 360 },
        },
      }),
    });
    const { hostPort, clientMessages, sendToHost: send } = createPortPair();
    const detach = bridge.attachPort(hostPort);
    try {
      send({ type: "pm:bridge:point_edit_frame", reqId: "frame" });
      expect(clientMessages.at(-1)).toMatchObject({
        type: "pm:bridge:point_edit_frame", reqId: "frame",
        viewport: { contentRect: { x: 40, y: 22, width: 640, height: 360 } },
      });
      const expectedFrame = { sceneId: "main", seed: 0, phase: "menu", tick: 0, appliedRevision: 0 };
      const pick = { type: "pm:bridge:pick", normX: 0.45, normY: 0.45, expectedFrame };
      send(pick);
      expect(clientMessages.at(-1)).toMatchObject({
        type: "pm:bridge:picked", frame: expectedFrame, object: { objectId: "foreground-gate" },
      });
      expect(bridge.getSelectedObjectId()).toBeNull();
      tick++;
      send(pick);
      expect(clientMessages.at(-1)).toMatchObject({ type: "pm:bridge:picked", frame: { tick: 1 }, object: null });
    } finally {
      detach();
      bridge.dispose();
    }
  });

  it("exposes explicit tuningKeys, assetSlotId, and editableProps metadata via inspectObject", () => {
    const tuning = { moveSpeed: 240, gravity: 980, gateWidth: 120 };
    const bridge = createStageDirectEditBridge({
      getObjects: makeObjects,
      getTuning: () => tuning,
    });

    const picked = bridge.pickAt(0.45, 0.45, { predicate: (o) => o.kind === "player" });
    expect(picked?.objectId).toBe("hero");

    const info = bridge.inspectObject("hero");
    expect(info).not.toBeNull();
    expect(info!.tuningKeys).toEqual(["moveSpeed", "gravity"]);
    expect(info!.assetSlotId).toBe("hero-fox");
    expect(info!.editableProps.map((p) => p.key)).toEqual(["tint", "scale", "invincible", "pose"]);
    expect(info!.tuningValues).toEqual({ moveSpeed: 240, gravity: 980 });
    expect(info!.propValues).toEqual({ tint: "#ffffff", scale: 1, invincible: false, pose: "idle" });
    expect(bridge.inspectObject("missing")).toBeNull();
  });

  it("validates and applies live tuning patches and per-object editableProps patches with callbacks", () => {
    const objects = makeObjects();
    const tuning: Record<string, number | boolean> = { moveSpeed: 240, gravity: 980, gateWidth: 120 };
    const events: StageLivePatchEvent[] = [];
    const onLiveTuningPatch = vi.fn((patch: Record<string, number | boolean>) => {
      Object.assign(tuning, patch);
      return { ...tuning };
    });
    const onLiveObjectPatch = vi.fn((objectId: string, patch: Record<string, StageEditablePropValue>) => {
      const target = objects.find((o) => o.objectId === objectId)!;
      const next = { ...target.props, ...patch };
      (target as { props?: Record<string, StageEditablePropValue> }).props = next;
      return next;
    });

    const bridge = createStageDirectEditBridge({
      getObjects: () => objects,
      tuningSpecs: [
        { key: "moveSpeed", type: "number", min: 100, max: 400, step: 10 },
        { key: "gravity", type: "number", min: 200, max: 2000, step: 20 },
        { key: "gateWidth", type: "number", min: 40, max: 200, step: 10 },
      ],
      getTuning: () => tuning,
      onLiveTuningPatch,
      onLiveObjectPatch,
      onLivePatch: (e) => events.push(e),
    });

    expect(bridge.applyTuningPatch({ moveSpeed: 370 }, { objectId: "missing", scopeToObject: true }))
      .toMatchObject({ ok: false, appliedKeys: [], rejectedKeys: ["moveSpeed"] });

    bridge.selectObject("hero");

    // Step snapping + bounds clamping + rejection of undeclared/prototype-polluting keys.
    const tuneRes = bridge.applyTuningPatch(
      { moveSpeed: 314, unknownKey: 99, gateWidth: 80, __proto__: { hacked: true } },
      { scopeToObject: true },
    );
    expect(tuneRes.appliedKeys).toEqual(["moveSpeed"]);
    expect(tuneRes.rejectedKeys).toContain("unknownKey");
    expect(tuneRes.rejectedKeys).toContain("gateWidth"); // scoped to hero's tuningKeys!
    expect(tuning.moveSpeed).toBe(310);
    expect(onLiveTuningPatch).toHaveBeenCalledWith(
      { moveSpeed: 310 },
      expect.objectContaining({ appliedKeys: ["moveSpeed"], objectId: "hero" }),
    );

    // Live object editableProps patching (type/enum/color/range validation).
    const badObj = bridge.applyObjectPatch("hero", {
      tint: "not-a-hex",
      pose: "flying",
      undeclaredProp: 123,
    });
    expect(badObj.ok).toBe(false);
    expect(badObj.appliedKeys).toEqual([]);
    expect(badObj.rejectedKeys).toEqual(["tint", "pose", "undeclaredProp"]);

    const okObj = bridge.applyObjectPatch("hero", {
      tint: "#ff8800",
      scale: 2.13, // snaps to step 0.25 -> 2.25
      invincible: true,
      pose: "run",
    });
    expect(okObj.ok).toBe(true);
    expect(okObj.appliedKeys).toEqual(["tint", "scale", "invincible", "pose"]);
    expect(okObj.props).toEqual({ tint: "#ff8800", scale: 2.25, invincible: true, pose: "run" });
    expect(onLiveObjectPatch).toHaveBeenCalledOnce();
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ target: "tuning", objectId: "hero", appliedKeys: ["moveSpeed"] });
    expect(events[1]).toMatchObject({ target: "object", objectId: "hero", appliedKeys: ["tint", "scale", "invincible", "pose"] });
  });

  it("handles Workbench pm:bridge:* port messages cleanly in Node without DOM", () => {
    const objects = makeObjects();
    const tuning: Record<string, number | boolean> = { moveSpeed: 200 };
    const onSelect = vi.fn();
    const onRestart = vi.fn();
    const bridge = createStageDirectEditBridge({
      getObjects: () => objects,
      tuningSpecs: [{ key: "moveSpeed", type: "number", min: 50, max: 500, step: 10 }],
      getTuning: () => tuning,
      onLiveTuningPatch: (p) => Object.assign(tuning, p),
      onLiveObjectPatch: (id, p) => {
        const obj = objects.find((o) => o.objectId === id)!;
        const next = { ...obj.props, ...p };
        (obj as { props?: Record<string, StageEditablePropValue> }).props = next;
        return next;
      },
      onSelectObject: onSelect,
      onRestart,
      getStateSummary: () => ({ sceneId: "level-1", seed: 42, phase: "playing", tick: 120, score: 500 }),
    });

    const { hostPort, clientMessages, sendToHost } = createPortPair();
    const onDetach = vi.fn();
    const detach = bridge.attachPort(hostPort, onDetach);

    sendToHost({ type: "pm:bridge:pick", reqId: "r1", normX: 0.45, normY: 0.45 });
    expect(clientMessages[0]).toMatchObject({
      type: "pm:bridge:picked",
      reqId: "r1",
      object: { objectId: "foreground-gate", assetSlotId: "gate-arch" },
    });
    expect(clientMessages[1]).toMatchObject({
      type: "pm:bridge:projection",
      selectedObjectId: "foreground-gate",
    });

    sendToHost({ type: "pm:bridge:select", reqId: "r2", objectId: "hero" });
    expect(onSelect).toHaveBeenLastCalledWith("hero", expect.objectContaining({ objectId: "hero" }));
    expect(clientMessages[2]).toMatchObject({
      type: "pm:bridge:selected",
      reqId: "r2",
      selectedObjectId: "hero",
      inspection: { assetSlotId: "hero-fox", tuningKeys: ["moveSpeed", "gravity"] },
    });

    sendToHost({ type: "pm:bridge:tune", reqId: "r3", patch: { moveSpeed: 325 } });
    expect(clientMessages[4]).toMatchObject({
      type: "pm:bridge:tuned",
      reqId: "r3",
      appliedKeys: ["moveSpeed"],
      tuning: { moveSpeed: 330 },
    });

    sendToHost({ type: "pm:bridge:patch_object", reqId: "r4", objectId: "hero", patch: { pose: "jump" } });
    expect(clientMessages[5]).toMatchObject({
      type: "pm:bridge:object_patched",
      reqId: "r4",
      ok: true,
      objectId: "hero",
      appliedKeys: ["pose"],
      props: expect.objectContaining({ pose: "jump" }),
    });

    sendToHost({ type: "pm:bridge:restart", reqId: "r5", seed: 7, autoPlay: true });
    expect(onRestart).toHaveBeenCalledWith(7, true);
    expect(clientMessages[7]).toMatchObject({ type: "pm:bridge:restarted", reqId: "r5", sceneId: "level-1" });

    sendToHost({ type: "pm:bridge:teardown", reqId: "r6" });
    expect(clientMessages.at(-1)).toMatchObject({ type: "pm:bridge:torn_down", reqId: "r6" });
    detach();
    expect(onDetach).toHaveBeenCalledOnce();

    // mountPreviewBridge is a safe no-op without browser window.
    const { hostPort: unmountedPort } = createPortPair();
    bridge.attachPort(unmountedPort);
    bridge.dispose();
    expect(unmountedPort.onmessage).toBeNull();
    expect(() => bridge.mountPreviewBridge()()).not.toThrow();
  });

  it("propagates documentRevision and operationId into structured Stage ACK for object and tuning patches", () => {
    const objects = makeObjects();
    const tuning: Record<string, number | boolean> = { moveSpeed: 200 };
    const bridge = createStageDirectEditBridge({
      getObjects: () => objects,
      tuningSpecs: [{ key: "moveSpeed", type: "number", min: 50, max: 500, step: 10 }],
      getTuning: () => tuning,
      onLiveTuningPatch: (p) => Object.assign(tuning, p),
      onLiveObjectPatch: (id, p) => {
        const obj = objects.find((o) => o.objectId === id)!;
        const next = { ...obj.props, ...p };
        (obj as { props?: Record<string, StageEditablePropValue> }).props = next;
        return next;
      },
    });

    const { hostPort, clientMessages, sendToHost } = createPortPair();
    bridge.attachPort(hostPort);

    sendToHost({
      type: "pm:bridge:patch_object",
      reqId: "ack-1",
      objectId: "hero",
      patch: { tint: "#22aaff", scale: 1.5 },
      documentRevision: 7,
      operationId: "op-7",
      applyPolicy: "live",
    });

    expect(clientMessages[0]).toMatchObject({
      type: "pm:bridge:object_patched",
      reqId: "ack-1",
      ok: true,
      objectId: "hero",
      appliedRevision: 7,
      operationId: "op-7",
      applyPolicy: "live",
      ack: {
        ok: true,
        operationId: "op-7",
        appliedRevision: 7,
        entityId: "hero",
        appliedProps: { tint: "#22aaff", scale: 1.5 },
        applyPolicy: "live",
      },
    });
    expect(bridge.getAppliedRevision()).toBe(7);

    sendToHost({
      type: "pm:bridge:tune",
      reqId: "ack-2",
      patch: { moveSpeed: 260 },
      documentRevision: 8,
      operationId: "op-8",
    });

    expect(clientMessages[2]).toMatchObject({
      type: "pm:bridge:tuned",
      reqId: "ack-2",
      appliedRevision: 8,
      operationId: "op-8",
      ack: {
        ok: true,
        operationId: "op-8",
        appliedRevision: 8,
        appliedProps: { moveSpeed: 260 },
        applyPolicy: "live",
      },
    });
    expect(bridge.buildProjection().appliedRevision).toBe(8);
  });

  it("hydrates initial src/editable-document.json overrides eagerly and lazily without advancing appliedRevision", () => {
    const objects = makeObjects();
    const lateHero = objects.splice(
      objects.findIndex((o) => o.objectId === "hero"),
      1,
    )[0]!;
    const appliedCalls: Array<{ id: string; patch: Record<string, StageEditablePropValue> }> = [];
    const bridge = createStageDirectEditBridge({
      getObjects: () => objects,
      initialEditableDocument: {
        schemaVersion: 1,
        entities: [{ entityId: "hero", props: { tint: "#112233", scale: 1.25 } }],
        entityPatchOverlay: { hero: { tint: "#38bdf8", scale: 1.75 } },
      },
      onLiveObjectPatch: (id, patch) => {
        appliedCalls.push({ id, patch });
        const target = objects.find((o) => o.objectId === id)!;
        const next = { ...target.props, ...patch };
        (target as { props?: Record<string, StageEditablePropValue> }).props = next;
        return next;
      },
    });

    // Object hasn't mounted yet -> no hydration yet, appliedRevision stays 0
    expect(appliedCalls).toHaveLength(0);
    expect(bridge.getAppliedRevision()).toBe(0);

    // Object registers later -> projection triggers lazy hydration cleanly with overlay precedence
    objects.push(lateHero);
    const proj = bridge.buildProjection();
    expect(appliedCalls).toEqual([{ id: "hero", patch: { tint: "#38bdf8", scale: 1.75 } }]);
    expect(proj.objects.find((o) => o.objectId === "hero")?.props).toMatchObject({
      tint: "#38bdf8",
      scale: 1.75,
    });
    // Boot hydration must NOT block revision 1 from CreatorSession!
    expect(bridge.getAppliedRevision()).toBe(0);
    const liveEdit = bridge.applyObjectPatch("hero", { scale: 2.0 }, { documentRevision: 1, operationId: "op-1" });
    expect(liveEdit.ok).toBe(true);
    expect(liveEdit.appliedRevision).toBe(1);
  });
});
