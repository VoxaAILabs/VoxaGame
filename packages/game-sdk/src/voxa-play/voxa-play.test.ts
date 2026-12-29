import { describe, expect, it, vi } from "vitest";
import {
  acceptsPlayMessage as protocolAcceptsPlayMessage,
  PlayDeclarationsSchema,
  VoxaPlayEnvelopeSchema,
  type PlayDeclarations as ProtocolPlayDeclarations,
  type PlayMountIdentity as ProtocolPlayMountIdentity,
  type VoxaPlayEnvelope as ProtocolVoxaPlayEnvelope,
} from "@pressmake/protocol/play";
import {
  acceptsVoxaPlayMessage,
  createManagedLifecycleResources,
  createPausableTimer,
  createSameFrameCaptureHelper,
  createVoxaPlayAudioManager,
  createVoxaPlayRuntime,
  disposePhaserGame,
  disposeThreeResources,
  parseVoxaPlayEnvelope,
  sha256HexBytes,
  validatePlayDeclarations,
  type PlayDeclarations,
  type PlayMountIdentity,
  type VoxaPlayAudioContextLike,
  type VoxaPlayEnvelope,
  type VoxaPlayMessagePortLike,
  type VoxaPlayWindowLike,
} from "./index.js";

// Compile-time bidirectional structural parity with @pressmake/protocol/play.
type AssertEqual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _declarationsParity: AssertEqual<PlayDeclarations, ProtocolPlayDeclarations> = true;
const _identityParity: AssertEqual<PlayMountIdentity, ProtocolPlayMountIdentity> = true;
const _envelopeParity: AssertEqual<VoxaPlayEnvelope, ProtocolVoxaPlayEnvelope> = true;
void _declarationsParity;
void _identityParity;
void _envelopeParity;

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const CHALLENGE_1 = "challenge_token_1234567890abcdef";
const CHALLENGE_2 = "challenge_token_fedcba0987654321";

const SAMPLE_DECLARATIONS: PlayDeclarations = {
  viewportMode: "responsive",
  minViewport: { width: 360, height: 640 },
  safeArea: true,
  fit: "contain",
  inputCapabilities: [
    { devices: ["touch"], touchPoints: 2, gestures: ["tap", "drag"] },
    { devices: ["keyboard", "pointer"], touchPoints: 0, gestures: [] },
  ],
  graphics: { backend: "webgl2", verifiedFallback: "webgl", memoryRisk: "medium" },
  audio: { required: false, supportsMute: true },
  requiredFeatures: [],
  lifecycle: { version: 1, pause: true, resume: true, teardown: true, timeoutMs: 5000 },
  replay: { mode: "native" },
  experience: {
    start: "Tap Start on the title screen",
    coreAction: "Steer and jump across platforms",
    observableResult: "Hero moves and collects crystals",
    restart: "Press Replay to reset round state",
  },
};

function makeMockWindow(opts: {
  parentOrigin?: string;
  referrer?: string;
  search?: string;
  hash?: string;
} = {}) {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const postedToParent: Array<{ message: unknown; targetOrigin: string }> = [];
  const parentWin: VoxaPlayWindowLike = {
    postMessage(message: unknown, targetOrigin: string) {
      postedToParent.push({ message, targetOrigin });
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const syncSpy = vi.fn();
  const win: VoxaPlayWindowLike & {
    dispatchMessage(ev: unknown): void;
    dispatchCustom(type: string, ev: unknown): void;
  } = {
    parent: parentWin,
    location: { search: opts.search ?? "", hash: opts.hash ?? "" },
    __PRESSMAKE_SYNC_ORIENTATION_GUARD__: syncSpy,
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchMessage(ev: unknown) {
      for (const fn of [...(listeners.get("message") ?? [])]) fn(ev);
    },
    dispatchCustom(type: string, ev: unknown) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
    },
  };
  const attrs = new Map<string, string>();
  const doc = {
    referrer: opts.referrer ?? (opts.parentOrigin ? `${opts.parentOrigin}/play` : ""),
    hidden: false,
    documentElement: {
      setAttribute(name: string, value: string) {
        attrs.set(name, value);
      },
      getAttribute(name: string) {
        return attrs.get(name) ?? null;
      },
    },
  };
  return { win, parentWin, doc, attrs, syncSpy, postedToParent, listeners };
}

function makeMockPortPair() {
  const hostReceived: unknown[] = [];
  let closedA = false;
  let closedB = false;

  const gamePort: VoxaPlayMessagePortLike & { readonly isClosed: boolean } = {
    onmessage: null,
    postMessage(msg: unknown) {
      if (closedA || closedB) return;
      hostReceived.push(msg);
    },
    start() {},
    close() {
      closedA = true;
    },
    get isClosed() {
      return closedA;
    },
  };

  const hostPort = {
    sendToGame(msg: unknown) {
      if (closedA || closedB) return;
      gamePort.onmessage?.({ data: msg });
    },
    close() {
      closedB = true;
    },
  };

  return { gamePort, hostPort, hostReceived };
}

function makeMockAudioContext(options: {
  initialState?: "suspended" | "running" | "closed";
  rejectResume?: boolean;
  keepSuspendedOnResume?: boolean;
} = {}) {
  let state: "suspended" | "running" | "closed" = options.initialState ?? "suspended";
  const listeners = new Set<() => void>();
  const resumeSpy = vi.fn(async () => {
    if (options.rejectResume) throw new Error("NotAllowedError");
    if (!options.keepSuspendedOnResume && state !== "closed") {
      state = "running";
      for (const fn of listeners) fn();
    }
  });
  const suspendSpy = vi.fn(async () => {
    if (state === "running") {
      state = "suspended";
      for (const fn of listeners) fn();
    }
  });
  const closeSpy = vi.fn(async () => {
    state = "closed";
    for (const fn of listeners) fn();
  });

  const ctx: VoxaPlayAudioContextLike = {
    get state() {
      return state;
    },
    resume: resumeSpy,
    suspend: suspendSpy,
    close: closeSpy,
    addEventListener(_type, fn) {
      listeners.add(fn);
    },
    removeEventListener(_type, fn) {
      listeners.delete(fn);
    },
  };

  return { ctx, resumeSpy, suspendSpy, closeSpy };
}

describe("VoxaPlay protocol parity", () => {
  it("matches @pressmake/protocol/play Zod validation for valid and invalid envelopes", () => {
    expect(validatePlayDeclarations(SAMPLE_DECLARATIONS)).toBe(true);
    expect(PlayDeclarationsSchema.safeParse(SAMPLE_DECLARATIONS).success).toBe(true);

    const identity: PlayMountIdentity = {
      releaseId: "pixel0000001",
      artifactDigest: DIGEST_A,
      mountId: "mount_1",
      generation: 2,
    };
    const valid = {
      ...identity,
      version: 1 as const,
      seq: 2,
      requestId: "cmd_1",
      type: "SET_MUTED" as const,
      payload: { muted: true },
    };
    expect(parseVoxaPlayEnvelope(valid)).toEqual(valid);
    expect(VoxaPlayEnvelopeSchema.safeParse(valid).success).toBe(true);
    expect(acceptsVoxaPlayMessage(valid, identity, 1)).not.toBeNull();
    expect(protocolAcceptsPlayMessage(valid, identity, 1)).toBe(true);

    const invalidPatches: Record<string, unknown>[] = [
      { buildId: "both_ids" },
      { releaseId: undefined },
      { releaseId: "other0000002" },
      { version: 2 },
      { payload: { muted: "yes" } },
      { payload: { muted: true, extra: 1 } },
      { extraField: true },
      { type: "GENERIC_RPC" },
      { generation: 1 },
      { seq: 1 },
      { seq: 1.5 },
      { mountId: "old_mount" },
      { artifactDigest: DIGEST_B },
      { requestId: "x".repeat(200) },
    ];
    for (const patch of invalidPatches) {
      const candidate = { ...valid, ...patch };
      expect(acceptsVoxaPlayMessage(candidate, identity, 1)).toBeNull();
      expect(protocolAcceptsPlayMessage(candidate, identity, 1)).toBe(false);
    }
  });
});

describe("VoxaPlay handshake, stale-generation rejection, and idempotent commands", () => {
  it("binds the mounted fragment, HELLO request and single transferred port", () => {
    const identity = {releaseId: "pixel0000001", artifactDigest: DIGEST_A, mountId: "mounted", generation: 3};
    const origin = "https://play.example.com";
    const config = {identity, contractVersion: 1, challenge: CHALLENGE_1, muted:true, inputOwner:false, parentOrigin:origin};
    const env = makeMockWindow({hash:"#voxaPlay="+encodeURIComponent(JSON.stringify(config))});
    const runtime = createVoxaPlayRuntime({declarations:SAMPLE_DECLARATIONS,windowObject:env.win,documentObject:env.doc});
    const hello = VoxaPlayEnvelopeSchema.parse(env.postedToParent[0]!.message);
    const {gamePort} = makeMockPortPair();
    const ready = {...identity, version:1, seq:1, type:"READY", requestId:hello.requestId,payload:{challenge:CHALLENGE_1}};
    const event = {origin, source:env.parentWin, ports:[gamePort],data:ready};
    env.win.dispatchMessage({...event,data:{...ready, requestId:"wrong"}});
    env.win.dispatchMessage({...event,data:{...ready, generation:2}});
    env.win.dispatchMessage({...event,ports:[gamePort,gamePort]});
    expect(runtime.connected).toBe(false);
    env.win.dispatchMessage(event);
    expect(runtime.connected).toBe(true);
    runtime.dispose();
  });

  it("completes exact origin + source window + one-time challenge handshake and rejects replay", () => {
    const identity: PlayMountIdentity = {
      releaseId: "pixel0000001",
      artifactDigest: DIGEST_A,
      mountId: "mount1",
      generation: 1,
    };
    const env = makeMockWindow({ parentOrigin: "https://play.bigsmart.cc" });
    const runtime = createVoxaPlayRuntime({
      declarations: SAMPLE_DECLARATIONS,
      identity,
      challenge: CHALLENGE_1,
      parentOrigin: "https://play.bigsmart.cc",
      windowObject: env.win,
      documentObject: env.doc,
      parentWindow: env.parentWin,
    });

    // Immediately syncs responsive viewport mode to mobile-play-guard.
    expect(env.attrs.get("data-pressmake-viewport-mode")).toBe("responsive");
    expect(env.syncSpy).toHaveBeenCalledTimes(1);

    // Child initiated HELLO with exact parentOrigin (never "*").
    expect(env.postedToParent).toHaveLength(1);
    expect(env.postedToParent[0]!.targetOrigin).toBe("https://play.bigsmart.cc");
    const hello = VoxaPlayEnvelopeSchema.parse(env.postedToParent[0]!.message);
    expect(hello.type).toBe("HELLO");
    if (hello.type === "HELLO") {
      expect(hello.payload.challenge).toBe(CHALLENGE_1);
    }

    const { gamePort, hostReceived } = makeMockPortPair();
    const readyMsg = {
      ...identity,
      version: 1 as const,
      seq: 1,
      requestId: "hs_1",
      type: "READY" as const,
      payload: { challenge: CHALLENGE_1 },
    };

    // Wrong origin rejected.
    env.win.dispatchMessage({
      origin: "https://evil.example",
      source: env.parentWin,
      data: readyMsg,
      ports: [gamePort],
    });
    expect(runtime.connected).toBe(false);

    // Opaque "null" origin rejected.
    env.win.dispatchMessage({
      origin: "null",
      source: env.parentWin,
      data: readyMsg,
      ports: [gamePort],
    });
    expect(runtime.connected).toBe(false);

    // Wrong source window rejected.
    env.win.dispatchMessage({
      origin: "https://play.bigsmart.cc",
      source: {},
      data: readyMsg,
      ports: [gamePort],
    });
    expect(runtime.connected).toBe(false);

    // Wrong challenge rejected.
    env.win.dispatchMessage({
      origin: "https://play.bigsmart.cc",
      source: env.parentWin,
      data: { ...readyMsg, payload: { challenge: CHALLENGE_2 } },
      ports: [gamePort],
    });
    expect(runtime.connected).toBe(false);

    // Missing MessagePort rejected.
    env.win.dispatchMessage({
      origin: "https://play.bigsmart.cc",
      source: env.parentWin,
      data: readyMsg,
      ports: [],
    });
    expect(runtime.connected).toBe(false);

    // Pre-handshake FIRST_FRAME / INPUT_READY should queue and flush upon binding!
    runtime.notifyFirstFrame(390, 844);
    runtime.notifyInputReady();
    expect(hostReceived).toHaveLength(0);

    // Valid exact origin + source + challenge + port completes handshake.
    env.win.dispatchMessage({
      origin: "https://play.bigsmart.cc",
      source: env.parentWin,
      data: readyMsg,
      ports: [gamePort],
    });
    expect(runtime.connected).toBe(true);

    // Queued FIRST_FRAME and INPUT_READY flushed over bound MessagePort with valid schemas.
    expect(hostReceived).toHaveLength(2);
    expect(VoxaPlayEnvelopeSchema.parse(hostReceived[0]).type).toBe("FIRST_FRAME");
    expect(VoxaPlayEnvelopeSchema.parse(hostReceived[1]).type).toBe("INPUT_READY");

    // Replaying READY with a second port MUST be rejected (one-time challenge burned).
    const secondPair = makeMockPortPair();
    env.win.dispatchMessage({
      origin: "https://play.bigsmart.cc",
      source: env.parentWin,
      data: { ...readyMsg, seq: 2 },
      ports: [secondPair.gamePort],
    });
    runtime.notifyStarted("round1");
    expect(secondPair.hostReceived).toHaveLength(0);
    expect(hostReceived).toHaveLength(3);
    expect(VoxaPlayEnvelopeSchema.parse(hostReceived[2]).type).toBe("STARTED");

    runtime.dispose();
  });

  it("supports host-initiated READY + port handshake and rejects stale generation / A->B->A late callbacks", async () => {
    const env = makeMockWindow({ parentOrigin: "https://play.bigsmart.cc" });
    const onPause = vi.fn();
    const onReplay = vi.fn();
    const runtime = createVoxaPlayRuntime({
      declarations: SAMPLE_DECLARATIONS,
      windowObject: env.win,
      documentObject: env.doc,
      parentWindow: env.parentWin,
      hooks: { onPause, onReplay },
    });

    const currentIdentity: PlayMountIdentity = {
      releaseId: "pixel0000001",
      artifactDigest: DIGEST_A,
      mountId: "mount3",
      generation: 3,
    };
    const { gamePort, hostPort, hostReceived } = makeMockPortPair();
    env.win.dispatchMessage({
      origin: "https://play.bigsmart.cc",
      source: env.parentWin,
      data: {
        ...currentIdentity,
        version: 1,
        seq: 1,
        requestId: "boot",
        type: "READY",
        payload: { challenge: CHALLENGE_1 },
      },
      ports: [gamePort],
    });

    expect(runtime.connected).toBe(true);
    expect(hostReceived).toHaveLength(1);
    const hello = VoxaPlayEnvelopeSchema.parse(hostReceived[0]);
    expect(hello.type).toBe("HELLO");

    // Stale A->B->A late message (generation 1, mount1) MUST be ignored.
    hostPort.sendToGame({
      releaseId: "pixel0000001",
      artifactDigest: DIGEST_A,
      mountId: "mount1",
      generation: 1,
      version: 1,
      seq: 2,
      requestId: "stale_pause",
      type: "PAUSE",
      payload: {},
    });

    // Wrong digest rejected.
    hostPort.sendToGame({
      ...currentIdentity,
      artifactDigest: DIGEST_B,
      version: 1,
      seq: 2,
      requestId: "bad_digest",
      type: "PAUSE",
      payload: {},
    });

    // Out-of-order / duplicate seq rejected.
    hostPort.sendToGame({
      ...currentIdentity,
      version: 1,
      seq: 1,
      requestId: "dup_seq",
      type: "PAUSE",
      payload: {},
    });

    await Promise.resolve();
    expect(onPause).not.toHaveBeenCalled();

    // Valid PAUSE (seq 2) runs once.
    hostPort.sendToGame({
      ...currentIdentity,
      version: 1,
      seq: 2,
      requestId: "pause_req",
      type: "PAUSE",
      payload: {},
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(hostReceived.map((m) => VoxaPlayEnvelopeSchema.parse(m).type)).toEqual(["HELLO", "PAUSED"]);

    // Retried idempotent PAUSE (same requestId, seq 3) replays PAUSED without invoking onPause again.
    hostPort.sendToGame({
      ...currentIdentity,
      version: 1,
      seq: 3,
      requestId: "pause_req",
      type: "PAUSE",
      payload: {},
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(hostReceived).toHaveLength(3);
    expect(VoxaPlayEnvelopeSchema.parse(hostReceived[2]).type).toBe("PAUSED");

    // Valid REQUEST_REPLAY invokes onReplay and acks REPLAYED.
    hostPort.sendToGame({
      ...currentIdentity,
      version: 1,
      seq: 4,
      requestId: "replay_1",
      type: "REQUEST_REPLAY",
      payload: { roundId: "round_2" },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(onReplay).toHaveBeenCalledWith("round_2");
    const replayed = VoxaPlayEnvelopeSchema.parse(hostReceived[3]);
    expect(replayed.type).toBe("REPLAYED");
    if (replayed.type === "REPLAYED") {
      expect(replayed.payload.roundId).toBe("round_2");
    }

    runtime.dispose();
  });
});

describe("VoxaPlay pause dt reset and audio manager", () => {
  it("resets dt cleanly across PAUSE -> RESUME so background time never fast-forwards", async () => {
    const identity: PlayMountIdentity = {
      buildId: "build_1",
      artifactDigest: DIGEST_A,
      mountId: "mount_dt",
      generation: 1,
    };
    const emitted: VoxaPlayEnvelope[] = [];
    const onClearInputs = vi.fn();
    const onPause = vi.fn();
    const onResume = vi.fn();
    const runtime = createVoxaPlayRuntime({
      declarations: SAMPLE_DECLARATIONS,
      identity,
      windowObject: null,
      documentObject: null,
      hooks: { onClearInputs, onPause, onResume },
      onEmit: (ev) => emitted.push(ev),
    });

    // Normal frames advance smoothly.
    expect(runtime.stepClock(1000)).toBe(0);
    expect(runtime.stepClock(1016)).toBeCloseTo(0.016, 6);

    // Pause clears inputs and freezes clock.
    runtime.receive({ ...identity, version: 1, seq: 1, requestId: "p1", type: "PAUSE", payload: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(runtime.paused).toBe(true);
    expect(onClearInputs).toHaveBeenCalledTimes(1);
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(runtime.stepClock(5000)).toBe(0);

    // Resume after 600,000 ms (10 minutes) in background -> first resumed frame MUST return dt = 0!
    runtime.receive({ ...identity, version: 1, seq: 2, requestId: "r1", type: "RESUME", payload: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(runtime.paused).toBe(false);
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(runtime.stepClock(605_000)).toBe(0);
    // Next frame resumes normal 16ms stepping.
    expect(runtime.stepClock(605_016)).toBeCloseTo(0.016, 6);

    expect(emitted.map((e) => e.type)).toEqual(["PAUSED", "RESUMED"]);
    runtime.dispose();
  });

  it("starts muted by default, unlocks only on real trusted gestures, verifies context state, suspends on PAUSE, and closes on TEARDOWN", async () => {
    const mock = makeMockAudioContext({ initialState: "suspended" });
    const muteCalls: boolean[] = [];
    const onSuspend = vi.fn();
    const onClose = vi.fn();

    const audio = createVoxaPlayAudioManager({
      getAudioContext: () => mock.ctx,
      onMuteChange: (m) => muteCalls.push(m),
      onSuspend,
      onClose,
      isUserActivationActive: () => false,
    });

    // Muted by default.
    expect(audio.muted).toBe(true);
    expect(audio.status).toBe("muted");
    expect(audio.wireState).toBe("muted");
    expect(muteCalls).toEqual([true]);

    // Host requests unmute outside trusted user gesture -> NEVER lies, reports "blocked".
    const afterUnmute = await audio.setMuted(false);
    expect(afterUnmute).toBe("blocked");
    expect(audio.status).toBe("blocked");
    expect(mock.resumeSpy).not.toHaveBeenCalled();

    // Synthetic/untrusted event (isTrusted: false) MUST NOT unlock audio.
    const afterFakeGesture = await audio.notifyUserGesture({ isTrusted: false });
    expect(afterFakeGesture).toBe("blocked");
    expect(mock.resumeSpy).not.toHaveBeenCalled();

    // Real trusted user gesture unlocks & verifies running state.
    const afterRealGesture = await audio.notifyUserGesture({ isTrusted: true });
    expect(mock.resumeSpy).toHaveBeenCalledTimes(1);
    expect(afterRealGesture).toBe("audible");
    expect(audio.status).toBe("audible");

    // PAUSE cuts output immediately & suspends AudioContext.
    const afterPause = await audio.pause();
    expect(afterPause).toBe("muted");
    expect(onSuspend).toHaveBeenCalledTimes(1);
    expect(mock.suspendSpy).toHaveBeenCalledTimes(1);
    expect(mock.ctx.state).toBe("suspended");

    // RESUME outside trusted gesture re-checks real context state -> "blocked" until re-confirmed.
    const afterResume = await audio.resume();
    expect(afterResume).toBe("blocked");

    // TEARDOWN closes AudioContext permanently.
    await audio.teardown();
    expect(mock.closeSpy).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mock.ctx.state).toBe("closed");
  });

  it("reports blocked when AudioContext.resume rejects and none/unavailable when audio is disabled", async () => {
    const blockedMock = makeMockAudioContext({ initialState: "suspended", rejectResume: true });
    const blockedAudio = createVoxaPlayAudioManager({
      getAudioContext: () => blockedMock.ctx,
      isUserActivationActive: () => false,
    });
    await blockedAudio.setMuted(false);
    expect(await blockedAudio.notifyUserGesture({ isTrusted: true })).toBe("blocked");
    expect(blockedAudio.status).toBe("blocked");

    const silentAudio = createVoxaPlayAudioManager({ hasAudio: false });
    expect(silentAudio.status).toBe("unavailable");
    expect(silentAudio.wireState).toBe("none");
    expect(await silentAudio.setMuted(false, { isTrusted: true })).toBe("none");
  });
});

describe("VoxaPlay teardown disposal and same-frame capture", () => {
  it("disposes Three.js resources, only invokes WEBGL_lose_context on permanent teardown, and closes port once", async () => {
    const geoDispose = vi.fn();
    const texDispose = vi.fn();
    const uniformTexDispose = vi.fn();
    const matDispose = vi.fn();
    const skelDispose = vi.fn();
    const rtDispose = vi.fn();
    const rendererDispose = vi.fn();
    const loseContext = vi.fn();

    const scene = {
      traverse(cb: (obj: Record<string, unknown>) => void) {
        cb({
          geometry: { dispose: geoDispose },
          material: {
            map: { isTexture: true, dispose: texDispose },
            uniforms: { uEnv: { value: { isTexture: true, dispose: uniformTexDispose } } },
            dispose: matDispose,
          },
          isSkinnedMesh: true,
          skeleton: { dispose: skelDispose },
        });
      },
    };
    const renderer = {
      dispose: rendererDispose,
      getContext: () => ({
        getExtension: (name: string) => (name === "WEBGL_lose_context" ? { loseContext } : null),
      }),
    };

    // Brief pause NEVER loses WebGL context!
    const withoutLose = disposeThreeResources({
      scene,
      renderer,
      renderTargets: [{ dispose: rtDispose }],
      forceLoseContext: false,
    });
    expect(withoutLose.contextLostRequested).toBe(false);
    expect(loseContext).not.toHaveBeenCalled();
    expect(geoDispose).toHaveBeenCalledTimes(1);
    expect(texDispose).toHaveBeenCalledTimes(1);
    expect(uniformTexDispose).toHaveBeenCalledTimes(1);
    expect(matDispose).toHaveBeenCalledTimes(1);
    expect(skelDispose).toHaveBeenCalledTimes(1);
    expect(rtDispose).toHaveBeenCalledTimes(1);
    expect(rendererDispose).toHaveBeenCalledTimes(1);

    // Permanent TEARDOWN invokes WEBGL_lose_context when opted in.
    const identity: PlayMountIdentity = {
      releaseId: "brass0000001",
      artifactDigest: DIGEST_A,
      mountId: "mount_td",
      generation: 1,
    };
    const env = makeMockWindow({ parentOrigin: "https://play.bigsmart.cc" });
    const { gamePort, hostPort, hostReceived } = makeMockPortPair();
    const phaserDestroy = vi.fn();
    const phaserStopAll = vi.fn();

    const runtime = createVoxaPlayRuntime({
      declarations: SAMPLE_DECLARATIONS,
      identity,
      challenge: CHALLENGE_1,
      parentOrigin: "https://play.bigsmart.cc",
      windowObject: env.win,
      documentObject: env.doc,
      parentWindow: env.parentWin,
      hooks: {
        onTeardown() {
          disposeThreeResources({ renderer, forceLoseContext: true });
          disposePhaserGame({
            sound: { stopAll: phaserStopAll },
            destroy: phaserDestroy,
          });
        },
      },
    });
    env.win.dispatchMessage({
      origin: "https://play.bigsmart.cc",
      source: env.parentWin,
      data: { ...identity, version: 1, seq: 1, requestId: "hs", type: "READY", payload: { challenge: CHALLENGE_1 } },
      ports: [gamePort],
    });

    hostPort.sendToGame({ ...identity, version: 1, seq: 2, requestId: "exit", type: "TEARDOWN", payload: {} });
    await new Promise((r) => setTimeout(r, 0));

    expect(loseContext).toHaveBeenCalledTimes(1);
    expect(phaserStopAll).toHaveBeenCalledTimes(1);
    expect(phaserDestroy).toHaveBeenCalledWith(true, false);
    expect(runtime.disposed).toBe(true);
    expect(gamePort.isClosed).toBe(true);
    expect(hostReceived).toHaveLength(1);
    const disposedEnv = VoxaPlayEnvelopeSchema.parse(hostReceived[0]);
    expect(disposedEnv.type).toBe("DISPOSED");
    expect(disposedEnv.requestId).toBe("exit");

    // Repeated dispose() must NOT emit a second DISPOSED.
    runtime.dispose();
    await new Promise((r) => setTimeout(r, 0));
    expect(hostReceived).toHaveLength(1);
  });

  it("finishes cleanup and closes the port once even when audio and teardown hooks fail", async () => {
    const env = makeMockWindow({ parentOrigin: "https://play.bigsmart.cc" });
    const identity = { buildId: "build_1", artifactDigest: DIGEST_A, mountId: "exit", generation: 1 };
    const { gamePort, hostPort, hostReceived } = makeMockPortPair();
    const close = vi.spyOn(gamePort, "close");
    const audio = createVoxaPlayAudioManager();
    const teardown = vi.spyOn(audio, "teardown").mockRejectedValue(Error("audio"));
    const onTeardown = vi.fn(() => { throw Error("game"); });
    const cleanup = vi.fn();
    const runtime = createVoxaPlayRuntime({
      declarations: SAMPLE_DECLARATIONS, identity, challenge: CHALLENGE_1, audio,
      windowObject: env.win, documentObject: env.doc, hooks: { onTeardown },
    });
    runtime.resources.addCleanup(cleanup);
    env.win.dispatchMessage({
      origin: "https://play.bigsmart.cc", source: env.parentWin, ports: [gamePort],
      data: { ...identity, version: 1, seq: 1, requestId: "hs", type: "READY", payload: { challenge: CHALLENGE_1 } },
    });
    hostPort.sendToGame({ ...identity, version: 1, seq: 2, requestId: "end", type: "TEARDOWN", payload: {} });
    runtime.dispose();
    await new Promise(resolve => setImmediate(resolve));
    for (const fn of [teardown, onTeardown, cleanup, close]) expect(fn).toHaveBeenCalledTimes(1);
    expect(gamePort.onmessage).toBeNull();
    expect(hostReceived).toMatchObject([
      { type: "ERROR", requestId: "end", payload: { code: "TEARDOWN_FAILED", recoverable: false } },
      { type: "DISPOSED", requestId: "end" },
    ]);
  });

  it("cancels managed timers and listeners on disposeAll()", () => {
    const resources = createManagedLifecycleResources();
    const fired = vi.fn();
    resources.setTimeout(fired, 25);
    const target = new EventTarget();
    const onPing = vi.fn();
    resources.addListener(target, "ping", onPing);
    resources.disposeAll();
    target.dispatchEvent(new Event("ping"));
    expect(onPing).not.toHaveBeenCalled();
  });

  it("captures live WebGL pixels synchronously inside afterRenderFrame only when authorized", async () => {
    const fakePixels = new Uint8Array(4 * 4 * 4).fill(200);
    const fakeCanvas = {
      width: 4,
      height: 4,
      getContext: (kind: string) =>
        kind === "webgl2"
          ? {
              RGBA: 0x1908,
              UNSIGNED_BYTE: 0x1401,
              readPixels(_x: number, _y: number, _w: number, _h: number, _f: number, _t: number, out: Uint8Array) {
                out.set(fakePixels);
              },
            }
          : null,
    } as unknown as HTMLCanvasElement;

    const helper = createSameFrameCaptureHelper({
      authorized: false,
      isForeground: () => true,
      now: () => 42,
      encodeCanvas: async () => new Uint8Array([1, 2, 3, 4]),
    });

    // Unauthorized capture is rejected cleanly.
    expect(await helper.requestCapture({ actionId: "jump", phase: "peak", tick: 3 })).toBeNull();

    // Authorized capture synchronously reads live buffer on captureAfterRender().
    helper.setAuthorized(true);
    const promise = helper.requestCapture({ actionId: "jump", phase: "peak", tick: 3 });
    expect(helper.captureAfterRender(fakeCanvas)).toBe(true);
    const result = await promise;
    expect(result).not.toBeNull();
    expect(result!.source).toBe("same_render_frame");
    expect(result!.nonBlackRatio).toBe(1);
    expect(result!.meanLuma).toBeGreaterThan(0.7);
    expect(result!.frameDigest).toBe(await sha256HexBytes(new Uint8Array([1, 2, 3, 4])));
    expect(result!.frameDigest).toMatch(/^[0-9a-f]{64}$/);

    // Pausing cancels queued captures.
    const cancelled = helper.requestCapture({ actionId: "dash", phase: "after", tick: 4 });
    helper.pause();
    expect(await cancelled).toBeNull();
    helper.dispose();
  });
});

describe("private preview covers", () => {
  const identity = {buildId: "build_1", mountId: "mount_X", generation: 1, artifactDigest: DIGEST_A};
  function setup(isPublic = false, pathGeneration = 1) {
    const seed = {identity: isPublic ? {releaseId: "public000001", mountId: "mount_X", generation: 1,
      artifactDigest: DIGEST_A} : identity, challenge: CHALLENGE_1, contractVersion: 1, muted: true,
      inputOwner: false, parentOrigin: "https://play.bigsmart.cc"};
    const env = makeMockWindow({hash: "#voxaPlay=" + encodeURIComponent(JSON.stringify(seed))});
    const events: string[] = [];
    const frame = vi.fn(), fault = vi.fn(), close = vi.fn();
    const register = vi.fn((_id, _challenge, _origin, _hooks) => ({frame, fault, close}));
    Object.assign(env.win.location!, {
      origin: "https://d-" + "a".repeat(32) + ".preview.example",
      pathname: "/mount_X/" + pathGeneration + "/" + "c".repeat(43) + "/index.html",
    });
    env.win.__VOXA_PRIVATE_PREVIEW__ = register;
    env.win.dispatchEvent = e => {
      if (e.type.startsWith("pressmake:capture-clean-cover")) {
        const detail = (e as CustomEvent).detail;
        expect(detail.active).toBe(detail.hidden);
        events.push(e.type + ":" + detail.hidden);
      }
      return true;
    };
    const runtime = createVoxaPlayRuntime({windowObject: env.win, documentObject: env.doc,
      declarations: SAMPLE_DECLARATIONS});
    return {runtime, register, events, frame, hooks: register.mock.calls[0]?.[3]};
  }

  it("never registers a release or a mismatched capability path", () => {
    for (const s of [setup(true), setup(false, 2)]) {
      expect(s.register).not.toHaveBeenCalled();
      s.runtime.dispose();
    }
  });

  it("copies portrait pixels in the render callback and restores the HUD before encoding finishes", async () => {
    const s = setup();
    const drawImage = vi.fn();
    let encode!: (b: Blob) => void;
    const target = {getContext: () => ({drawImage,
      getImageData: () => ({data: new Uint8ClampedArray([120, 120, 120, 255, 80, 120, 120, 255])})}),
      toBlob: (cb: typeof encode) => { encode = cb; }};
    vi.stubGlobal("document", {createElement: () => target});
    try {
      const canvas = {width: 360, height: 640} as HTMLCanvasElement;
      const result = s.hooks.capture("shot");
      expect(drawImage).not.toHaveBeenCalled();
      expect(s.runtime.afterRenderFrame(canvas)).toBe(true);
      expect(drawImage).toHaveBeenCalledTimes(2);
      expect(drawImage).toHaveBeenLastCalledWith(canvas, 437, 0, 405, 720);
      await Promise.resolve();
      expect(s.events).toEqual(["pressmake:capture-clean-cover:true", "pressmake:capture-clean-cover:ready:true",
        "pressmake:capture-clean-cover:false", "pressmake:capture-clean-cover:restore:false"]);
      // Chromium wraps opaque sRGB frames with an ICC profile. Keep the
      // original VP8 bytes and recompute the RIFF length after removing it.
      const extended = new Uint8Array(52);
      const view = new DataView(extended.buffer);
      const write = (pos: number, value: string) => extended.set(new TextEncoder().encode(value), pos);
      write(0, "RIFF");
      view.setUint32(4, 44, true);
      write(8, "WEBPVP8X");
      view.setUint32(16, 10, true);
      extended[20] = 0x20;
      write(30, "ICCP");
      view.setUint32(34, 2, true);
      write(38, "xxVP8 ");
      view.setUint32(44, 4, true);
      write(48, "data");
      encode(new Blob([extended], {type: "image/webp"}));
      const stripped = new Uint8Array(await (await result).arrayBuffer());
      expect(new DataView(stripped.buffer).getUint32(4, true)).toBe(16);
      expect(stripped.slice(12)).toEqual(extended.slice(40));
      expect(await s.hooks.capture("second")).toBeNull();
      expect(s.runtime.capture.authorized).toBe(false);
    } finally {
      s.runtime.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("fills a widescreen cover from a 4:3 stage without black side bars", async () => {
    const s = setup();
    const drawImage = vi.fn();
    const getImageData = vi.fn(() => ({data: new Uint8ClampedArray([120, 120, 120, 255, 80, 120, 120, 255])}));
    vi.stubGlobal("document", {createElement: () => ({
      getContext: () => ({drawImage, getImageData}),
      toBlob: (cb: (b: Blob) => void) => cb(new Blob(["image"], {type: "image/png"})),
    })});
    try {
      const canvas = {width: 960, height: 720} as HTMLCanvasElement;
      const result = s.hooks.capture("landscape");
      expect(s.runtime.afterRenderFrame(canvas)).toBe(true);
      expect(drawImage).toHaveBeenCalledWith(canvas, 0, -120, 1280, 960);
      expect(getImageData).toHaveBeenCalledWith(0, 0, 1280, 720);
      expect(await result).toBeInstanceOf(Blob);
    } finally {
      s.runtime.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("retries a bad frame once and cleans up a pending request on teardown", async () => {
    const s = setup();
    const result = s.hooks.capture("bad");
    s.runtime.afterRenderFrame(null);
    expect(s.events).toHaveLength(1);
    s.runtime.afterRenderFrame(null);
    expect(await result).toBeNull();
    expect(s.events.at(-1)).toBe("pressmake:capture-clean-cover:restore:false");
    s.runtime.dispose();
    const pending = setup();
    const cancelled = pending.hooks.capture("cancel");
    pending.runtime.dispose();
    expect(await cancelled).toBeNull();
    expect(pending.events.at(-1)).toBe("pressmake:capture-clean-cover:restore:false");
  });
});

it("does not acknowledge a throwing or rejected pause hook", async () => {
  const identity = { buildId: "build_1", artifactDigest: DIGEST_A, mountId: "bad_pause", generation: 1 };
  for (const onPause of [() => { throw Error("failed"); }, async () => { throw Error("failed"); }]) {
    const emitted: VoxaPlayEnvelope[] = [];
    const runtime = createVoxaPlayRuntime({
      declarations: SAMPLE_DECLARATIONS, identity, hooks: { onPause },
      windowObject: null, documentObject: null, onEmit: e => emitted.push(e),
    });
    runtime.receive({ ...identity, version: 1, seq: 1, requestId: "p1", type: "PAUSE", payload: {} });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(emitted.map(e => e.type)).toEqual(["ERROR"]);
    expect(emitted[0]?.payload).toMatchObject({ code: "PAUSE_FAILED" });
    runtime.dispose();
  }
});

it("keeps early INPUT_READY behind the first rendered frame", () => {
  const emitted: string[] = [];
  const runtime = createVoxaPlayRuntime({
    declarations: SAMPLE_DECLARATIONS,
    identity: { buildId: "build_1", artifactDigest: DIGEST_A, mountId: "assets", generation: 1 },
    windowObject: null, documentObject: null, onEmit: e => emitted.push(e.type),
  });
  runtime.notifyInputReady();
  expect(emitted).toEqual([]);
  runtime.notifyFirstFrame(390, 844);
  runtime.notifyInputReady();
  expect(emitted).toEqual(["FIRST_FRAME", "INPUT_READY"]);
  runtime.dispose();
});

it("preserves the remaining HUD timeout across pause, replacement and teardown", () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  try {
    const timer = createPausableTimer();
    const expired = vi.fn();
    timer.schedule(expired, 1400);
    vi.advanceTimersByTime(500);
    timer.pause();
    vi.advanceTimersByTime(1024);
    expect(expired).not.toHaveBeenCalled();
    timer.resume();
    vi.advanceTimersByTime(899);
    expect(expired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expired).toHaveBeenCalledTimes(1);
    timer.schedule(expired, 10);
    timer.schedule(expired, 20);
    timer.cancel();
    vi.advanceTimersByTime(100);
    expect(expired).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
