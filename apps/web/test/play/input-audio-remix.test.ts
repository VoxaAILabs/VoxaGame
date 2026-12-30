import { describe, expect, it } from "vitest";
import { failureFixtures, starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import {
  createMemoryStorageAdapter,
  loadAudioPreference,
  loadRecoveryCheckpoint,
  loadRemixReturnAnchor,
  mountPlayFeedView,
  PLAY_CHECKPOINT_STORAGE_KEY,
  PlayFeedController,
  saveRecoveryCheckpoint,
  recoveryStorage,
  type PlayRemixIntent,
} from "../../src/play/index.js";
import { MockDocument, MockElement } from "../create/dom-harness.js";
import {
  type FakeGameMountBehavior,
  type FakeGameMountHandle,
  FakePlayClock,
  FakePlayFeedClient,
  FakePlayMountFactory,
  flushMicrotasks,
  makeFixtureCard,
  makeSignedCursor,
} from "./fake-play-harness.js";

async function audioFixture(behavior: FakeGameMountBehavior = {}) {
  const clock = new FakePlayClock();
  const storage = createMemoryStorageAdapter();
  const client = new FakePlayFeedClient({
    pages: [{ batchId: "audio", catalogRevision: 1, nextCursor: null, cards: [makeFixtureCard(0), makeFixtureCard(1)] }],
  });
  const mountFactory = new FakePlayMountFactory(clock, behavior);
  const controller = new PlayFeedController({ client, mountFactory, clock, storage });
  await controller.start();
  const mount = mountFactory.latestMount!;
  const errors: string[] = [];
  controller.subscribe(state => {
    if (state.activeError) errors.push(state.activeError.code);
  });
  return { controller, clock, mountFactory, mount, storage, errors };
}

function unmutes(mount: FakeGameMountHandle) {
  return mount.receivedFromHost.filter(m => m.type === "SET_MUTED" && !m.payload.muted);
}

describe("Sound preference and permission to play audio", () => {
  async function pausedView() {
    const fixture = await audioFixture({ manualReplies: ["RESUME"] });
    const { controller, mount } = fixture;
    mount.completeBoot();
    class Control extends MockElement {
      dataset: Record<string, string> = {};
      hidden = false;
      append(...nodes: MockElement[]) { nodes.forEach(node => this.appendChild(node)); }
      replaceChildren(...nodes: MockElement[]) { this.textContent = ""; this.append(...nodes); }
      remove() { this.parentNode?.removeChild(this); }
    }
    const doc = new MockDocument();
    const root = new Control("main", doc);
    const win = new EventTarget();
    const dialogs = () => (root.querySelectorAll('[role="dialog"]') as Control[]).filter(el => !el.hidden);
    Object.assign(doc, {
      createElement: (tag: string) => new Control(tag, doc),
      createElementNS: (_ns: string, tag: string) => new Control(tag, doc),
      querySelector: () => dialogs()[0] ?? null,
      querySelectorAll: dialogs,
    });
    const view = mountPlayFeedView({
      controller, root: root as unknown as HTMLElement, win: win as Window, doc: doc as unknown as Document,
    });
    const button = (action: string) => (root.querySelectorAll("button") as Control[])
      .find(button => button.dataset.action === action)!;
    const press = (key: string, target?: object) => {
      const event = Object.assign(new Event("keydown"), { key });
      if (target) Object.defineProperty(event, "target", { value: target });
      win.dispatchEvent(event);
    };
    button("play").click();
    button("exit").click();
    return { ...fixture, root, press, view, mute: button("mute"), sheet: dialogs()[0]! };
  }

  it("shares the paused M preference with the rail and waits for RESUMED to unmute", async () => {
    const { controller, mount, storage, errors, view, mute, sheet, press } = await pausedView();
    const expectPreference = (enabled: boolean) => {
      expect(loadAudioPreference(storage)).toBe(enabled);
      expect(controller.getState().audioPreferredUnmuted).toBe(enabled);
      expect(mute.getAttribute("aria-pressed")).toBe(String(enabled));
      expect(mute.textContent).toBe(enabled ? "Sound" : "Muted");
    };
    try {
      expect(sheet.textContent).toContain("Game paused");
      mute.click();
      expectPreference(true);
      press("M", mute);
      expectPreference(false);
      press("m");
      expectPreference(true);
      expect(sheet.hidden).toBe(false);
      expect(controller.getState()).toMatchObject({
        phase: "paused", audioState: "muted", activeMount: mount.identity, activeMountCount: 1,
      });
      expect(unmutes(mount)).toHaveLength(0);
      sheet.querySelector("button")!.click();
      const resume = mount.receivedFromHost.at(-1)!;
      expect(resume.type).toBe("RESUME");
      expect(unmutes(mount)).toHaveLength(0);
      mount.emitToHost("RESUMED", {}, resume.requestId);
      expect(unmutes(mount)).toHaveLength(1);
      expect(controller.getState()).toMatchObject({ phase: "playing", audioState: "audible", activeMount: mount.identity });
      expectPreference(true);
      press("M");
      expectPreference(false);
      expect(controller.getState().audioState).toBe("muted");
      expect(errors).toEqual([]);
      expect(controller.getDiagnostics().rogueAudioTeardowns).toBe(0);
    } finally {
      view.destroy();
      controller.destroy();
    }
  });

  it("keeps M out of editors and other dialogs, and navigation out of the pause sheet", async () => {
    const { controller, clock, mount, storage, root, view, press, sheet } = await pausedView();
    try {
      expect(sheet.hidden).toBe(false);
      for (const target of [{ tagName: "INPUT" }, { tagName: "TEXTAREA" }, { isContentEditable: true }]) {
        press("m", target);
        expect(loadAudioPreference(storage)).toBe(false);
      }
      press("ArrowDown");
      await clock.advanceAndFlush(175);
      expect(controller.getState().currentIndex).toBe(0);
      const modal = root.ownerDocument.createElement("div");
      modal.setAttribute("role", "dialog");
      root.appendChild(modal);
      press("M", modal);
      expect(loadAudioPreference(storage)).toBe(false);
      expect(unmutes(mount)).toHaveLength(0);
      root.removeChild(modal);
      press("M", sheet.querySelector("button")!);
      expect(loadAudioPreference(storage)).toBe(true);
    } finally {
      view.destroy();
      controller.destroy();
    }
  });

  it("blocks M when the same sheet shows the end of a round", async () => {
    const { controller, mount, storage, view, press, sheet } = await pausedView();
    try {
      controller.resumePlay();
      mount.emitToHost("RESUMED", {}, mount.receivedFromHost.at(-1)!.requestId);
      mount.emitToHost("GAME_OVER", { roundId: "round_1" });
      expect(sheet.hidden).toBe(false);
      expect(sheet.textContent).toContain("Round complete");
      press("M");
      expect(loadAudioPreference(storage)).toBe(false);
      expect(unmutes(mount)).toHaveLength(0);
    } finally {
      view.destroy();
      controller.destroy();
    }
  });

  it.each([false, true])("saves the shared sound toggle after Exit without unmuting until Resume (blocked=%s)", async blocked => {
    const { controller, mountFactory, mount, storage, errors } = await audioFixture({ audioBlockedOnUnmute: blocked });
    mount.completeBoot();
    controller.enterPlay();
    controller.exitPlay();
    // Both the rail and the M shortcut use this action when the view forwards them.
    controller.toggleMute();

    expect(loadAudioPreference(storage)).toBe(true);
    expect(unmutes(mount)).toHaveLength(0);
    expect(controller.getState()).toMatchObject({
      activeMount: mount.identity, activeMountCount: 1, iframeRevealed: true, phase: "paused",
      audioPreferredUnmuted: true, audioState: "muted", showAudioUnlockPill: false, activeError: null,
    });
    expect([...mountFactory.liveMounts]).toEqual([mount]);
    expect(controller.resumePlay()).toBe(true);
    expect(unmutes(mount)).toHaveLength(1);
    expect(controller.getState()).toMatchObject({
      activeMount: mount.identity, activeMountCount: 1, phase: "playing",
      audioState: blocked ? "blocked" : "audible", showAudioUnlockPill: blocked,
    });
    if (blocked) {
      controller.requestAudioUnlock();
      expect(unmutes(mount)).toHaveLength(2);
      expect(controller.getState().showAudioUnlockPill).toBe(true);
      controller.exitPlay();
      controller.requestAudioUnlock();
      expect(unmutes(mount)).toHaveLength(2);
      expect(controller.getState().showAudioUnlockPill).toBe(false);
    }
    expect(errors).toEqual([]);
    expect(controller.getDiagnostics().rogueAudioTeardowns).toBe(0);
    controller.destroy();
  });

  it.each(["RESUME", "REQUEST_REPLAY"] as const)("waits for matching %s and audio replies even if PAUSED arrives late", async action => {
    const { controller, mount, errors } = await audioFixture({
      manualReplies: ["SET_MUTED", "PAUSE", "RESUME", "REQUEST_REPLAY"],
    });
    mount.completeBoot();
    controller.enterPlay();
    controller.exitPlay();
    const pause = mount.receivedFromHost.at(-1)!;
    const mute = mount.receivedFromHost.at(-2)!;
    expect(pause.type).toBe("PAUSE");
    expect(mute).toMatchObject({ type: "SET_MUTED", payload: { muted: true } });
    controller.toggleMute();
    if (action === "RESUME") controller.resumePlay();
    else await controller.requestReplay();
    const request = mount.receivedFromHost.at(-1)!;
    expect(request.type).toBe(action);
    mount.emitToHost("RESUMED", {}, "wrong_request");
    if (request.type === "REQUEST_REPLAY") {
      mount.emitToHost("REPLAYED", { roundId: "wrong_round" }, request.requestId);
    }
    expect(controller.getState().phase).toBe("paused");
    expect(unmutes(mount)).toHaveLength(0);

    if (request.type === "REQUEST_REPLAY") mount.emitToHost("REPLAYED", request.payload, request.requestId);
    else mount.emitToHost("RESUMED", {}, request.requestId);
    expect(unmutes(mount)).toHaveLength(1);
    expect(controller.getState().audioState).toBe("muted");
    mount.emitToHost("PAUSED", {}, pause.requestId);
    mount.emitToHost("AUDIO_STATE", { state: "blocked" }, unmutes(mount)[0]!.requestId);
    mount.emitToHost("AUDIO_STATE", { state: "muted" }, mute.requestId);
    expect(controller.getState()).toMatchObject({ phase: "playing", audioState: "blocked", showAudioUnlockPill: true });
    controller.requestAudioUnlock();
    expect(unmutes(mount)).toHaveLength(2);
    mount.emitToHost("AUDIO_STATE", { state: "audible" }, unmutes(mount)[1]!.requestId);
    expect(controller.getState()).toMatchObject({
      phase: "playing", activeMount: mount.identity, audioState: "audible", showAudioUnlockPill: false,
    });
    expect(errors).toEqual([]);
    expect(controller.getDiagnostics().rogueAudioTeardowns).toBe(0);
    controller.destroy();
  });

  it("reasserts silence for one in-flight unmute reply crossing Exit and rejects a repeat", async () => {
    const { controller, mount } = await audioFixture({ manualReplies: ["SET_MUTED"] });
    mount.completeBoot();
    controller.enterPlay();
    controller.toggleMute();
    const unmute = unmutes(mount)[0]!;
    controller.exitPlay();
    mount.emitToHost("AUDIO_STATE", { state: "audible" }, unmute.requestId);
    expect(controller.getState()).toMatchObject({ phase: "paused", audioState: "muted", activeError: null });
    expect(controller.getDiagnostics().rogueAudioTeardowns).toBe(0);
    expect(mount.receivedFromHost.at(-1)).toMatchObject({ type: "SET_MUTED", payload: { muted: true } });
    mount.emitToHost("AUDIO_STATE", { state: "audible" }, unmute.requestId);
    expect(mount.destroyReason).toBe("rogue_audio");
    expect(controller.getDiagnostics().rogueAudioTeardowns).toBe(1);
    controller.destroy();
  });

  it("keeps a revealed preview and an offscreen game silent until a visible tap", async () => {
    const { controller, mount } = await audioFixture();
    mount.completeBoot();
    controller.toggleMute();
    expect(unmutes(mount)).toHaveLength(0);
    controller.updateCardVisibility(0);
    controller.enterPlay();
    controller.requestAudioUnlock();
    expect(unmutes(mount)).toHaveLength(0);
    controller.updateCardVisibility(1);
    controller.requestAudioUnlock();
    expect(unmutes(mount)).toHaveLength(1);
    expect(controller.getState().audioState).toBe("audible");
    controller.destroy();
  });

  it("uses the last preference during resume and applies it once on synchronous replay", async () => {
    const { controller, mount, storage } = await audioFixture({ manualReplies: ["RESUME"] });
    mount.completeBoot();
    controller.enterPlay();
    controller.exitPlay();
    controller.toggleMute();
    controller.resumePlay();
    const resume = mount.receivedFromHost.at(-1)!;
    controller.toggleMute();
    mount.emitToHost("RESUMED", {}, resume.requestId);
    expect(loadAudioPreference(storage)).toBe(false);
    expect(controller.getState()).toMatchObject({ phase: "playing", audioState: "muted" });
    expect(unmutes(mount)).toHaveLength(0);
    controller.exitPlay();
    controller.toggleMute();
    await controller.requestReplay();
    expect(controller.getState()).toMatchObject({ phase: "playing", activeMount: mount.identity, audioState: "audible" });
    expect(unmutes(mount)).toHaveLength(1);
    controller.destroy();
  });

  it.each(["blur", "pagehide"])("revokes an in-flight resume across %s and focus restoration", async event => {
    const { controller, mount } = await audioFixture({ manualReplies: ["RESUME"] });
    mount.completeBoot();
    controller.enterPlay();
    controller.exitPlay();
    controller.toggleMute();
    controller.resumePlay();
    const stale = mount.receivedFromHost.at(-1)!;
    if (event === "blur") controller.handleWindowBlur();
    else controller.handlePageHide();
    controller.requestAudioUnlock();
    expect(controller.resumePlay()).toBe(false);
    if (event === "blur") controller.handleWindowFocus();
    else controller.handleVisibilityChange(false);
    mount.emitToHost("RESUMED", {}, stale.requestId);
    expect(controller.getState()).toMatchObject({ phase: "paused", audioState: "muted", activeError: null });
    expect(unmutes(mount)).toHaveLength(0);
    expect(controller.resumePlay()).toBe(true);
    mount.emitToHost("RESUMED", {}, mount.receivedFromHost.at(-1)!.requestId);
    expect(unmutes(mount)).toHaveLength(1);
    expect(controller.getState().audioState).toBe("audible");
    controller.destroy();
  });

  it("keeps an opening game silent through a swipe and rejects the outgoing mount's late replies", async () => {
    const { controller, clock, mountFactory, mount, errors } = await audioFixture({ autoStartAck: false });
    controller.enterPlay();
    expect(controller.getState().opening).toBe(true);
    controller.toggleMute();
    expect(unmutes(mount)).toHaveLength(0);
    await controller.swipeNext("external_rail");
    await clock.advanceAndFlush(175);
    const next = mountFactory.latestMount!;
    expect(mount.closed).toBe(true);
    next.completeBoot();
    const stale = mount.emitToHost("AUDIO_STATE", { state: "audible" });
    next.emitRawToHost(stale);
    expect(controller.getDiagnostics().rejectedStaleCallbacks).toBeGreaterThan(0);
    expect(controller.getState()).toMatchObject({
      activeMount: next.identity, activeMountCount: 1, phase: "revealed", opening: false, audioState: "muted",
    });
    controller.enterPlay();
    const start = next.receivedFromHost.at(-1)!;
    expect(start.type).toBe("START");
    expect(unmutes(next)).toHaveLength(0);
    next.emitToHost("STARTED", { roundId: "next" }, start.requestId);
    expect(unmutes(next)).toHaveLength(1);
    expect(controller.getState().audioState).toBe("audible");
    expect(errors).toEqual([]);
    controller.destroy();
  });

  it.each(["muted", "hidden", "paused"])("still tears down unsolicited audio from a %s mount", async state => {
    const { controller, mount } = await audioFixture();
    mount.completeBoot();
    controller.enterPlay();
    if (state === "hidden") controller.handleVisibilityChange(true);
    if (state === "paused") {
      controller.exitPlay();
      controller.toggleMute();
    }
    expect(mount.closed).toBe(false);
    mount.emitToHost("AUDIO_STATE", { state: "audible" });
    expect(mount.destroyReason).toBe("rogue_audio");
    expect(controller.getState()).toMatchObject({
      phase: "error", activeMountCount: 0, activeError: { code: "ROGUE_AUDIO", recoverable: false },
    });
    expect(controller.getDiagnostics().rogueAudioTeardowns).toBe(1);
    controller.destroy();
  });
});

describe("Browse-vs-Play ownership, audio unlock, 1-tap Remix, and content-process recovery", () => {
  it("waits for the clipboard, clears prior success on cancellation and drops stale responses", async () => {
    const clock = new FakePlayClock();
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "share", catalogRevision: 1, nextCursor: null, cards: [makeFixtureCard(0), makeFixtureCard(1)] }],
    });
    let cancel = false;
    let finishCopy!: () => void;
    let writes = 0;
    const controller = new PlayFeedController({
      client, clock, mountFactory: new FakePlayMountFactory(clock),
      onShare: async () => { throw new DOMException("Share", cancel ? "AbortError" : "NotAllowedError"); },
      onCopyLink: () => new Promise<void>(resolve => { writes++; finishCopy = resolve; }),
    });
    await controller.start();
    const pending = controller.shareCurrent();
    await flushMicrotasks();
    expect(controller.getState().shareFeedback).toBeNull();
    finishCopy();
    expect(await pending).toContain("/g/");
    expect(controller.getState().shareFeedback).toBe("Link copied");
    cancel = true;
    expect(await controller.shareCurrent()).toBeNull();
    expect(controller.getState().shareFeedback).toBeNull();
    expect(writes).toBe(1);
    cancel = false;
    const previous = controller.shareCurrent();
    await flushMicrotasks();
    await controller.swipeNext("external_rail");
    finishCopy();
    await previous;
    expect(controller.getState().shareFeedback).toBeNull();
    controller.destroy();
  });

  it("reports missing share handlers and expires the notice", async () => {
    const clock = new FakePlayClock();
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "no_share", catalogRevision: 1, nextCursor: null, cards: [makeFixtureCard(0)] }],
    });
    const controller = new PlayFeedController({ client, clock, mountFactory: new FakePlayMountFactory(clock) });
    await controller.start();
    expect(await controller.shareCurrent()).toBeNull();
    expect(controller.getState().shareFeedback).toBe("Unable to share");
    clock.advance(2200);
    expect(controller.getState().shareFeedback).toBeNull();
    controller.destroy();
  });

  it("locks feed scroll during Play mode while keeping external rail Next Game and Exit reachable", async () => {
    const clock = new FakePlayClock();
    const cards = [makeFixtureCard(0), makeFixtureCard(1), makeFixtureCard(2)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_input", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, {
      autoHandshake: true,
      autoReveal: true,
    });
    const controller = new PlayFeedController({ client, mountFactory, clock });

    await controller.start();
    await flushMicrotasks();

    // Browse mode: navigation is unlocked and vertical swipe/keyboard works
    expect(controller.getState().mode).toBe("browse");
    expect(controller.getState().navigationLocked).toBe(false);
    expect(await controller.swipeNext("keyboard")).toBe(true);
    await clock.advanceAndFlush(175);
    await flushMicrotasks();
    expect(controller.getState().currentIndex).toBe(1);

    // Enter Play mode: immediately locks feed scroll so joysticks/drags belong 100% to game
    expect(controller.enterPlay()).toBe(true);
    expect(controller.getState().mode).toBe("play");
    expect(controller.getState().navigationLocked).toBe(true);
    expect(controller.getState().phase).toBe("playing");

    // Gesture drag, wheel, and keyboard swipe MUST be blocked during active play
    expect(controller.beginDrag(0)).toBe(false);
    expect(await controller.swipeNext("gesture")).toBe(false);
    expect(await controller.swipeNext("wheel")).toBe(false);
    expect(await controller.swipePrev("keyboard")).toBe(false);
    expect(controller.getState().currentIndex).toBe(1);

    // External rail Exit pauses game, mutes audio, and unlocks Browse navigation
    controller.exitPlay();
    expect(controller.getState().mode).toBe("browse");
    expect(controller.getState().navigationLocked).toBe(false);
    expect(controller.getState().phase).toBe("paused");
    const mount1 = mountFactory.latestMount!;
    expect(mount1.receivedFromHost.some((m) => m.type === "PAUSE")).toBe(true);
    expect(mount1.receivedFromHost.some((m) => m.type === "SET_MUTED" && m.payload.muted)).toBe(
      true,
    );

    // Resume play, then use external rail Next Game -> cleanly tears down and advances to card 2
    expect(controller.resumePlay()).toBe(true);
    expect(controller.getState().navigationLocked).toBe(true);
    expect(await controller.swipeNext("external_rail")).toBe(true);
    await flushMicrotasks();

    expect(controller.getState().currentIndex).toBe(2);
    expect(controller.getState().mode).toBe("browse");
    expect(controller.getState().navigationLocked).toBe(false);
    expect(mount1.closed).toBe(true);

    controller.destroy();
  });

  it("defaults muted on new cards, persists preference, verifies per-document AUDIO_STATE, and mutes on visibility/pagehide/pointercancel", async () => {
    const clock = new FakePlayClock();
    const storage = createMemoryStorageAdapter();
    const cards = [makeFixtureCard(0), makeFixtureCard(1)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_audio", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, {
      autoHandshake: true,
      autoReveal: true,
    });
    // Card 1 simulates browser autoplay block on unmute
    mountFactory.setReleaseBehavior(cards[1]!.releaseId, {
      autoHandshake: true,
      autoReveal: true,
      audioBlockedOnUnmute: true,
    });

    const controller = new PlayFeedController({ client, mountFactory, clock, storage });
    await controller.start();
    await flushMicrotasks();

    // New card always starts strictly muted in config and runtime state
    const mount0 = mountFactory.latestMount!;
    expect(mount0.config.muted).toBe(true);
    expect(controller.getState().audioState).toBe("muted");
    expect(controller.getState().showAudioUnlockPill).toBe(false);

    // User enables audio -> preference persists and current doc confirms audible
    controller.enterPlay();
    controller.toggleMute();
    expect(controller.getState().audioPreferredUnmuted).toBe(true);
    expect(controller.getState().audioState).toBe("audible");
    expect(controller.getState().showAudioUnlockPill).toBe(false);

    // Visibility hidden immediately cuts audio and pauses
    controller.handleVisibilityChange(true);
    expect(controller.getState().phase).toBe("paused");
    expect(controller.getState().audioState).toBe("muted");
    expect(mount0.receivedFromHost.at(-1)?.type).toBe("PAUSE");
    expect(mount0.receivedFromHost.at(-2)?.type).toBe("SET_MUTED");

    // Return to foreground, resume, then pointercancel pauses & cuts audio cleanly
    controller.handleVisibilityChange(false);
    controller.resumePlay();
    expect(controller.getState().phase).toBe("playing");
    controller.handlePointerCancel();
    expect(controller.getState().phase).toBe("paused");
    expect(controller.getState().audioState).toBe("muted");

    // Swipe to Card 1: preference is still unmuted, BUT new document starts muted and
    // when entering Play and requesting unmute, browser reports AUDIO_STATE("blocked") ->
    // shows subtle "Tap for sound" pill!
    await controller.swipeNext("external_rail");
    await clock.advanceAndFlush(175);
    await flushMicrotasks();
    const mount1 = mountFactory.latestMount!;
    expect(mount1.config.muted).toBe(true);
    expect(controller.getState().audioPreferredUnmuted).toBe(true);
    expect(controller.getState().audioState).toBe("muted");

    controller.enterPlay();
    expect(controller.getState().audioState).toBe("blocked");
    expect(controller.getState().showAudioUnlockPill).toBe(true);

    // Pagehide cuts audio and flushes cleanly
    controller.handlePageHide();
    expect(controller.getState().phase).toBe("paused");
    expect(controller.getState().audioState).toBe("muted");

    controller.destroy();
  });

  it("hides Remix during active gameplay, pauses cleanly on 1-tap Remix, and navigates to /create?remix=<releaseId> with return anchor", async () => {
    const clock = new FakePlayClock();
    const storage = createMemoryStorageAdapter();
    const cursor = await makeSignedCursor("remix", 2);
    const cards = [
      makeFixtureCard(0, {
        releaseId: starterManifests[0].releaseId,
        remix: { allowed: true, editableSnapshot: true },
      }),
      makeFixtureCard(1, {
        releaseId: starterManifests[1].releaseId,
        remix: { allowed: false, editableSnapshot: false },
      }),
    ];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_remix", catalogRevision: 3, nextCursor: cursor, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, {
      autoHandshake: true,
      autoReveal: true,
    });
    const navigatedIntents: PlayRemixIntent[] = [];

    const controller = new PlayFeedController({
      client,
      mountFactory,
      clock,
      storage,
      portalPath: "/play",
      onNavigateRemix: (intent) => navigatedIntents.push(intent),
    });

    await controller.start();
    await flushMicrotasks();

    // Before start: Remix button is visible
    expect(controller.getState().showRemixControl).toBe(true);

    // During active play: Remix button MUST NOT overlap active touch controls
    controller.enterPlay();
    expect(controller.getState().phase).toBe("playing");
    expect(controller.getState().showRemixControl).toBe(false);
    clock.advance(1_500);

    // Pause -> Remix becomes available again
    controller.pausePlay();
    expect(controller.getState().phase).toBe("paused");
    expect(controller.getState().showRemixControl).toBe(true);

    // Game Over -> Remix is also available
    controller.resumePlay();
    expect(controller.getState().showRemixControl).toBe(false);
    mountFactory.latestMount!.emitToHost("GAME_OVER", { roundId: "round_1" });
    expect(controller.getState().phase).toBe("game_over");
    expect(controller.getState().showRemixControl).toBe(true);

    // Trigger 1-tap Remix -> pauses run, flushes telemetry, persists return anchor, navigates to /create?remix=<releaseId>
    const intent = await controller.triggerRemix();
    expect(intent).not.toBeNull();
    expect(intent!.releaseId).toBe(starterManifests[0].releaseId);
    expect(intent!.targetUrl).toBe(`/create?remix=${starterManifests[0].releaseId}`);
    expect(intent!.editableSnapshot).toBe(true);
    expect(intent!.returnAnchor.releaseId).toBe(starterManifests[0].releaseId);
    expect(intent!.returnAnchor.cursor).toBe(cursor);
    expect(intent!.returnAnchor.returnUrl).toBe("/play");
    expect(navigatedIntents).toHaveLength(1);
    expect(loadRemixReturnAnchor(storage)).toEqual(intent!.returnAnchor);
    expect(client.postedObservations.length).toBeGreaterThanOrEqual(1);

    // Card with remix.allowed = false never shows Remix and returns null
    await controller.swipeNext("external_rail");
    await flushMicrotasks();
    expect(controller.getState().showRemixControl).toBe(false);
    expect(await controller.triggerRemix()).toBeNull();

    controller.destroy();
  });

  it("recovers from content-process termination using stored cursor and releaseId with bumped generation, muted audio, and disabled prefetch", async () => {
    const clock = new FakePlayClock();
    const storage = createMemoryStorageAdapter();
    const cursorPage1 = await makeSignedCursor("p1", 2);
    const cursorPage2 = await makeSignedCursor("p2", 4);

    const card0 = makeFixtureCard(0, { releaseId: failureFixtures.webViewTermination.releaseId });
    const card1 = makeFixtureCard(1, { releaseId: starterManifests[1].releaseId });
    const card2 = makeFixtureCard(2, { releaseId: starterManifests[2].releaseId });

    // Seed stored checkpoint simulating state saved outside a terminated WKWebView / Android WebView process
    saveRecoveryCheckpoint(recoveryStorage(storage, "recovery", "touch_portrait", ""), {
      version: 1,
      releaseId: failureFixtures.webViewTermination.releaseId,
      projectIdentity: card0.projectIdentity,
      cursor: cursorPage1,
      batchId: "batch_p2",
      catalogRevision: 4,
      index: 0,
      generation: failureFixtures.webViewTermination.previousGeneration,
      checkpoint: failureFixtures.webViewTermination.checkpoint,
      audioPreferredUnmuted: true,
      seenProjectIds: ["proj_prior_seen"],
      updatedAtMs: 500,
    });

    const client = new FakePlayFeedClient({
      pages: [
        {
          batchId: "batch_p1",
          catalogRevision: 4,
          nextCursor: cursorPage1,
          cards: [card1],
        },
        {
          batchId: "batch_p2",
          catalogRevision: 4,
          nextCursor: cursorPage2,
          cards: [card0, card2],
        },
      ],
    });
    const mountFactory = new FakePlayMountFactory(clock, {
      autoHandshake: true,
      autoReveal: true,
    });
    const controller = new PlayFeedController({ client, mountFactory, clock, storage, sessionId: "recovery" });

    const plan = await controller.recoverFromContentProcessTermination(
      failureFixtures.webViewTermination.cause,
    );
    await flushMicrotasks();

    expect(plan).not.toBeNull();
    expect(plan!.cause).toBe("content_process_terminated");
    expect(plan!.releaseId).toBe(failureFixtures.webViewTermination.releaseId);
    expect(plan!.cursor).toBe(cursorPage1);
    expect(plan!.restoredGeneration).toBe(failureFixtures.webViewTermination.restoredGeneration);
    expect(plan!.muted).toBe(failureFixtures.webViewTermination.muted);
    expect(plan!.prefetchEnabled).toBe(failureFixtures.webViewTermination.prefetch);

    // Feed fetch passed stored cursor + releaseId
    expect(client.fetchFeedCalls[0]?.cursor).toBe(cursorPage1);
    expect(client.fetchFeedCalls[0]?.resumeReleaseId).toBe(
      failureFixtures.webViewTermination.releaseId,
    );

    // Restored mount runs on bumped generation, strictly muted, with prefetch paused!
    const state = controller.getState();
    expect(state.activeCard?.releaseId).toBe(failureFixtures.webViewTermination.releaseId);
    expect(state.activeMount?.generation).toBe(
      failureFixtures.webViewTermination.restoredGeneration,
    );
    expect(state.audioState).toBe("muted");
    expect(state.prefetchDisabledReason).toBe("recent_recovery");
    expect(client.prewarmedPosters).toHaveLength(0);
    expect(controller.getDiagnostics().telemetry.seenProjectIds).toContain("proj_prior_seen");

    // Corrupted storage entries fail closed cleanly without throwing
    storage.setItem(PLAY_CHECKPOINT_STORAGE_KEY, "{not-valid-json");
    expect(loadRecoveryCheckpoint(storage)).toBeNull();

    controller.destroy();
  });
});
