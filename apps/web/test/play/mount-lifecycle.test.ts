import { describe, expect, it, vi } from "vitest";
import {
  failureFixtures,
  lifecycleTrace,
  starterManifests,
} from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import {
  PlayFeedController,
  createMemoryStorageAdapter,
  loadAudioPreference,
  loadRecoveryCheckpoint,
  recoveryStorage,
} from "../../src/play/index.js";
import {
  FakePlayClock,
  FakePlayFeedClient,
  FakePlayMountFactory,
  flushMicrotasks,
  makeFixtureCard,
  makeFixtureDeclarations,
} from "./fake-play-harness.js";

describe("Single-active mount invariant, generation state machine, and forced teardown", () => {
  it("keeps repeated timeouts fenced but lets a user advance to a healthy release", async () => {
    const clock = new FakePlayClock();
    const storage = createMemoryStorageAdapter();
    const cards = [makeFixtureCard(0), makeFixtureCard(1)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "timeouts", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: false });
    const controller = new PlayFeedController({ client, mountFactory, clock, storage, bootTimeoutMs: 8_000 });
    await controller.start();
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await controller.retryCurrentCard();
      await clock.advanceAndFlush(9_000);
      expect(controller.getState().activeError?.code).toBe("BOOT_TIMEOUT");
    }
    expect(controller.getState().activeError?.recoverable).toBe(false);
    await controller.retryCurrentCard();
    await controller.requestReplay();
    expect(mountFactory.createdMounts).toHaveLength(3);
    expect(mountFactory.liveMounts.size).toBe(0);

    await controller.swipeNext("external_rail");
    await clock.advanceAndFlush(175);
    expect(mountFactory.latestMount?.identity.releaseId).toBe(cards[1]!.releaseId);
    expect(storage.getItem("voxa:play:failures")).toBe("3");
    expect(storage.getItem("voxa:play:unfinished")).toBe(cards[1]!.releaseId);
    mountFactory.latestMount!.completeBoot();
    expect(controller.getState().iframeRevealed).toBe(true);
    expect(controller.getState().mode).toBe("browse");
    expect(mountFactory.latestMount!.receivedFromHost.some((message) => message.type === "START")).toBe(false);
    expect(mountFactory.maxConcurrentLiveMounts).toBe(1);
    for (const key of ["failures", "blocked", "unfinished"]) {
      expect(storage.getItem(`voxa:play:${key}`)).toBeNull();
    }
    controller.destroy();
  });

  it("allows a manual next pass after reload without re-enabling automatic mounts", async () => {
    const clock = new FakePlayClock();
    const storage = createMemoryStorageAdapter({ "voxa:play:failures": "3", "voxa:play:blocked": "1" });
    const cards = [makeFixtureCard(0), makeFixtureCard(1)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "reload", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: false });
    const controller = new PlayFeedController({ client, mountFactory, clock, storage, bootTimeoutMs: 8_000 });
    await controller.start();
    expect(controller.getState().activeError?.code).toBe("BOOT_INTERRUPTED");
    await controller.swipeNext("programmatic");
    await clock.advanceAndFlush(175);
    expect(mountFactory.createdMounts).toHaveLength(0);
    await controller.swipeNext("gesture");
    await clock.advanceAndFlush(175);
    expect(client.fetchFeedCalls.at(-1)?.includeSeen).toBe(true);
    expect(mountFactory.createdMounts).toHaveLength(1);
    expect(mountFactory.latestMount?.identity.releaseId).toBe(cards[0]!.releaseId);
    await clock.advanceAndFlush(9_000);
    expect(controller.getState().activeError?.recoverable).toBe(false);
    await controller.requestReplay();
    expect(mountFactory.createdMounts).toHaveLength(1);
    controller.destroy();
  });

  it("fences old prefetch and telemetry and restores only the new device partition", async () => {
    const clock = new FakePlayClock();
    const storage = createMemoryStorageAdapter();
    const next = makeFixtureCard(0,{deviceProfile:"desktop_pointer"});
    const client = new FakePlayFeedClient({holdPrewarmUntilAbort:true,pages:[
      {batchId:"touch",catalogRevision:1,nextCursor:null,cards:[makeFixtureCard(0), makeFixtureCard(1)]},
      {batchId:"mouse",catalogRevision:2,nextCursor:null,cards:[next]},
    ]});
    const mountFactory = new FakePlayMountFactory(clock,{autoHandshake:true,autoReveal:true});
    const controller = new PlayFeedController({client,mountFactory,clock,storage,sessionId:"test",filterKey:()=>"featured=1"});
    await controller.start();
    await flushMicrotasks();
    const first = mountFactory.latestMount!;
    expect(client.fetchedManifests[0]!.aborted()).toBe(false);
    await controller.updateDeviceProfile("desktop_pointer");
    await flushMicrotasks();
    expect(first.receivedFromHost.map(m => m.type)).toEqual(expect.arrayContaining(["PAUSE","TEARDOWN"]));
    expect(first.closed).toBe(true);
    expect(client.fetchedManifests[0]!.aborted()).toBe(true);
    expect(controller.getState().activeMount!.generation).toBeGreaterThan(first.identity.generation);
    expect(controller.getState().activeCard).toEqual(next);
    expect(client.fetchFeedCalls[1]).toEqual({profile:"desktop_pointer",cursor:null});
    expect(mountFactory.maxConcurrentLiveMounts).toBe(1);
    expect(loadRecoveryCheckpoint(recoveryStorage(storage,"test","desktop_pointer","featured=1"))?.batchId).toBe("mouse");
    expect(loadRecoveryCheckpoint(recoveryStorage(storage,"test","touch_portrait","featured=1"))?.batchId).toBe("touch");
    expect(loadRecoveryCheckpoint(recoveryStorage(storage,"test","touch_portrait","featured=0"))).toBeNull();
    await clock.advanceAndFlush(2000);
    await controller.flushTelemetry();
    expect(client.postedObservations.every(b => b.batchId === "mouse")).toBe(true);
    controller.destroy();
  });

  it("enforces strictly <= 1 active mount across rapid 20-card forward and backward swipes with 0 stale frames and 0 orphan ports", async () => {
    const clock = new FakePlayClock();
    const cards = Array.from({ length: 22 }, (_, i) => makeFixtureCard(i));
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_rapid", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, {
      autoHandshake: true,
      autoReveal: true,
    });

    const controller = new PlayFeedController({
      client,
      mountFactory,
      clock,
      teardownTimeoutMs: 250,
    });

    await controller.start();
    await flushMicrotasks();

    expect(controller.getState().activeCard?.releaseId).toBe(cards[0]!.releaseId);
    expect(controller.getState().iframeRevealed).toBe(true);
    expect(mountFactory.liveMounts.size).toBe(1);

    // Rapid 20-card forward swipes (mix of immediate back-to-back and settled swipes)
    for (let step = 1; step <= 20; step += 1) {
      const p = controller.swipeNext("gesture");
      if (step % 3 === 0) {
        await p;
        await flushMicrotasks();
      }
      expect(mountFactory.liveMounts.size).toBeLessThanOrEqual(1);
    }
    await flushMicrotasks(20);
    await clock.advanceAndFlush(300);

    expect(controller.getState().currentIndex).toBe(20);
    expect(controller.getState().activeCard?.releaseId).toBe(cards[20]!.releaseId);
    expect(mountFactory.liveMounts.size).toBe(1);
    expect(mountFactory.maxConcurrentLiveMounts).toBe(1);

    // Rapid backward swipes back to card 0
    for (let step = 19; step >= 0; step -= 1) {
      await controller.swipePrev("gesture");
      expect(mountFactory.liveMounts.size).toBeLessThanOrEqual(1);
    }
    await flushMicrotasks(20);
    await clock.advanceAndFlush(175);

    const state = controller.getState();
    const diagnostics = controller.getDiagnostics();
    expect(state.currentIndex).toBe(0);
    expect(state.activeCard?.releaseId).toBe(cards[0]!.releaseId);
    expect(state.iframeRevealed).toBe(true);
    expect(state.virtualWindow.length).toBeLessThanOrEqual(4);
    expect(mountFactory.liveMounts.size).toBe(1);
    expect(mountFactory.maxConcurrentLiveMounts).toBe(1);
    expect(diagnostics.maxObservedLiveMounts).toBe(1);

    // Every single previously created mount except the active one must be closed with 0 orphan listeners.
    const activeHandle = [...mountFactory.liveMounts][0]!;
    expect(activeHandle.identity.releaseId).toBe(cards[0]!.releaseId);
    expect(activeHandle.identity.generation).toBe(state.activeMount?.generation);

    for (const mount of mountFactory.createdMounts) {
      if (mount !== activeHandle) {
        expect(mount.closed).toBe(true);
        expect(mount.listenerCount).toBe(0);
      }
    }

    controller.destroy();
    expect(mountFactory.liveMounts.size).toBe(0);
    expect(activeHandle.closed).toBe(true);
    expect(activeHandle.listenerCount).toBe(0);
  });

  it("moves poster only while dragging and resumes current game seamlessly when drag is cancelled", async () => {
    const clock = new FakePlayClock();
    const cards = [makeFixtureCard(0), makeFixtureCard(1), makeFixtureCard(2)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_drag", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, {
      autoHandshake: true,
      autoReveal: true,
    });
    const controller = new PlayFeedController({ client, mountFactory, clock });

    await controller.start();
    await flushMicrotasks();

    const mountCountBefore = mountFactory.createdMounts.length;
    const activeBefore = controller.getState().activeMount;
    expect(activeBefore?.generation).toBe(1);

    // Begin dragging without crossing snap threshold: must NOT boot card 1 or tear down card 0.
    expect(controller.beginDrag(0)).toBe(true);
    expect(controller.updateDrag(-90)).toBe(true);
    expect(controller.getState().isDragging).toBe(true);
    expect(controller.getState().dragOffsetPx).toBe(-90);
    expect(mountFactory.createdMounts.length).toBe(mountCountBefore);
    expect(controller.getState().activeMount).toEqual(activeBefore);

    // Aborting drag snaps back cleanly and preserves the active mount intact.
    await controller.endDrag(-90, -100, 800);
    expect(controller.getState().isDragging).toBe(false);
    expect(controller.getState().dragOffsetPx).toBe(0);
    expect(controller.getState().currentIndex).toBe(0);
    expect(controller.getState().activeMount).toEqual(activeBefore);
    expect(mountFactory.createdMounts.length).toBe(mountCountBefore);
    expect(mountFactory.liveMounts.size).toBe(1);

    // Crossing snap threshold commits swipe and boots card 1 with bumped generation.
    controller.beginDrag(0);
    await controller.endDrag(-300, -700, 800);
    await clock.advanceAndFlush(175);
    await flushMicrotasks();
    expect(controller.getState().currentIndex).toBe(1);
    expect(controller.getState().activeMount?.generation).toBe(2);
    expect(mountFactory.liveMounts.size).toBe(1);

    controller.destroy();
  });

  it.each(["blur", "hidden", "pagehide"])("drops a mid-swipe Play before publishing %s", async event => {
    const clock = new FakePlayClock();
    const cards = [makeFixtureCard(0), makeFixtureCard(1)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "interrupted", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock);
    const controller = new PlayFeedController({ client, mountFactory, clock });
    await controller.start();
    const mount = mountFactory.latestMount!;
    mount.completeBoot();
    controller.setAudioPreferredUnmuted(true);
    expect(controller.beginDrag()).toBe(true);
    controller.updateDrag(-90);
    expect(controller.enterPlay()).toBe(true);
    expect(controller.getState()).toMatchObject({ isDragging: true, dragOffsetPx: -90, opening: true });

    // SET_MUTED and PAUSE can synchronously publish snapshots before the handler returns.
    const published = vi.fn();
    const unsubscribe = controller.subscribe(published);
    published.mockClear();
    const before = mount.receivedFromHost.length;
    if (event === "blur") controller.handleWindowBlur();
    else if (event === "hidden") controller.handleVisibilityChange(true);
    else controller.handlePageHide();
    unsubscribe();
    expect(published).toHaveBeenCalled();
    for (const [state] of published.mock.calls) {
      expect(state).toMatchObject({
        currentIndex: 0, activeMount: mount.identity, activeMountCount: 1, iframeRevealed: true,
        mode: "browse", isDragging: false, dragOffsetPx: 0, opening: false, audioState: "muted",
      });
    }
    if (event === "blur") controller.handleWindowFocus();
    else controller.handleVisibilityChange(false);
    await clock.advanceAndFlush(5000);
    expect(controller.updateDrag(-350)).toBe(false);
    expect(await controller.endDrag(-350, -700, 800)).toBe(false);
    expect(mount.receivedFromHost.slice(before)).toMatchObject([
      { type: "SET_MUTED", payload: { muted: true } }, { type: "PAUSE" },
    ]);
    expect(controller.enterPlay()).toBe(true);
    expect(mount.receivedFromHost.filter(m => m.type === "START")).toHaveLength(1);
    expect(controller.getState()).toMatchObject({
      currentIndex: 0, mode: "play", phase: "playing", opening: false, audioState: "audible",
    });
    expect(mountFactory.liveMounts.size).toBe(1);
    controller.destroy();
  });

  it("rejects all A -> B -> A late callbacks, stale generations, and late mount resolutions", async () => {
    const clock = new FakePlayClock();
    const cards = [
      makeFixtureCard(0, {
        releaseId: starterManifests[0].releaseId,
        artifactDigest: starterManifests[0].artifactDigest,
      }),
      makeFixtureCard(1, {
        releaseId: starterManifests[1].releaseId,
        artifactDigest: starterManifests[1].artifactDigest,
      }),
    ];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_aba", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: false });
    const controller = new PlayFeedController({ client, mountFactory, clock });

    // Visit A (gen 1)
    await controller.start();
    const mountA1 = mountFactory.latestMount!;
    expect(mountA1.identity.releaseId).toBe(failureFixtures.lateCallback.visits[0]);
    expect(mountA1.identity.generation).toBe(1);
    mountA1.completeBoot();
    expect(controller.getState().iframeRevealed).toBe(true);

    // Swipe to B (gen 2)
    await controller.swipeNext("gesture");
    await clock.advanceAndFlush(175);
    const mountB = mountFactory.latestMount!;
    expect(mountB.identity.releaseId).toBe(failureFixtures.lateCallback.visits[1]);
    expect(mountB.identity.generation).toBe(2);
    expect(mountA1.closed).toBe(true);

    // Swipe back to A (gen 3)
    await controller.swipePrev("gesture");
    await clock.advanceAndFlush(175);
    const mountA2 = mountFactory.latestMount!;
    expect(mountA2.identity.releaseId).toBe(failureFixtures.lateCallback.visits[2]);
    expect(mountA2.identity.generation).toBe(3);
    expect(mountA2.identity.mountId).not.toBe(mountA1.identity.mountId);
    expect(controller.getState().iframeRevealed).toBe(false);

    // Inject late stale callbacks from A (gen 1 / mount1) and fixture lateCallback onto A2's port!
    mountA2.emitRawToHost(failureFixtures.lateCallback.message);
    mountA2.emitToHost(
      "FIRST_FRAME",
      { width: 390, height: 844 },
      "stale_ff",
      { mountId: mountA1.identity.mountId, generation: mountA1.identity.generation },
    );
    mountA2.emitToHost(
      "INPUT_READY",
      {},
      "stale_ir",
      { mountId: mountA1.identity.mountId, generation: mountA1.identity.generation },
    );
    mountA2.emitToHost(
      "AUDIO_STATE",
      { state: "audible" },
      "stale_audio",
      { mountId: mountA1.identity.mountId, generation: mountA1.identity.generation },
    );
    mountA2.emitToHost(
      "ERROR",
      { code: "LATE_CRASH", recoverable: false },
      "stale_err",
      { mountId: mountA1.identity.mountId, generation: mountA1.identity.generation },
    );
    for (const staleTraceMsg of lifecycleTrace(starterManifests[0])) {
      mountA2.emitRawToHost(staleTraceMsg);
    }

    // Current mount A (gen 3) must remain completely unaffected: still unrevealed, muted, no error!
    const stateAfterStale = controller.getState();
    expect(stateAfterStale.iframeRevealed).toBe(false);
    expect(stateAfterStale.audioState).toBe("muted");
    expect(stateAfterStale.activeError).toBeNull();
    expect(stateAfterStale.phase).toBe("handshaking");
    expect(controller.getDiagnostics().rejectedStaleCallbacks).toBeGreaterThanOrEqual(5);

    // Now test late async createMount resolution: start swipe to B with deferred createMount,
    // then immediately swipe back to A before B resolves -> B's late mount must be destroyed immediately.
    const delayedB: { resolve: (() => void) | null } = { resolve: null };
    mountFactory.setReleaseBehavior(cards[1]!.releaseId, {
      deferCreateMount: () =>
        new Promise<void>((resolve) => {
          delayedB.resolve = resolve;
        }),
    });

    const pendingSwipeB = controller.swipeNext("gesture");
    await clock.advanceAndFlush(175);
    await flushMicrotasks();
    // Swipe back to A before B's createMount finishes
    mountFactory.setReleaseBehavior(cards[0]!.releaseId, { autoHandshake: true, autoReveal: true });
    await controller.swipePrev("gesture");
    await clock.advanceAndFlush(175);
    await flushMicrotasks();

    // Now resolve the stale B mount creation
    delayedB.resolve?.();
    await pendingSwipeB;
    await flushMicrotasks();

    const lateMountB = mountFactory.createdMounts.find(
      (m) => m.identity.releaseId === cards[1]!.releaseId && m.identity.generation === 4,
    );
    expect(lateMountB).toBeDefined();
    expect(lateMountB!.closed).toBe(true);
    expect(controller.getState().activeMount?.releaseId).toBe(cards[0]!.releaseId);
    expect(mountFactory.liveMounts.size).toBe(1);

    controller.destroy();
  });

  it("forces hard teardown within bounded timeout for unresponsive games and immediately destroys rogue-audio games", async () => {
    const clock = new FakePlayClock();
    const cards = [makeFixtureCard(0), makeFixtureCard(1), makeFixtureCard(2)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_rogue", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock);

    // Card 0: unresponsive to TEARDOWN (never replies DISPOSED)
    mountFactory.setReleaseBehavior(cards[0]!.releaseId, {
      autoHandshake: true,
      autoReveal: true,
      ignoreTeardown: true,
    });
    // Card 1: unruly rogue-audio game that claims audible while muted
    mountFactory.setReleaseBehavior(cards[1]!.releaseId, {
      autoHandshake: true,
      autoReveal: true,
      rogueAudioOnMute: true,
    });
    // Card 2: refuses mute during teardown
    mountFactory.setReleaseBehavior(cards[2]!.releaseId, {
      autoHandshake: true,
      autoReveal: true,
      ignoreTeardown: true,
      rogueAudioOnTeardown: true,
    });

    const controller = new PlayFeedController({
      client,
      mountFactory,
      clock,
      teardownTimeoutMs: 300,
    });

    await controller.start();
    await flushMicrotasks();
    const mount0 = mountFactory.latestMount!;
    expect(mount0.closed).toBe(false);

    // Swipe away from unresponsive Card 0: must send SET_MUTED(true) + PAUSE + TEARDOWN
    // and force hardDestroy strictly when teardownTimeoutMs (300ms) elapses.
    const swipeTo1 = controller.swipeNext("gesture");
    await flushMicrotasks();
    expect(mount0.receivedFromHost.map((m) => m.type).slice(-3)).toEqual([
      "SET_MUTED",
      "PAUSE",
      "TEARDOWN",
    ]);
    expect(mount0.closed).toBe(false);

    await clock.advanceAndFlush(299);
    expect(mount0.closed).toBe(false);

    await clock.advanceAndFlush(1);
    await swipeTo1;
    await flushMicrotasks();

    expect(mount0.closed).toBe(true);
    expect(mount0.destroyReason).toBe("teardown_timeout");

    // Card 1 responds AUDIO_STATE("audible") right when host sends SET_MUTED(true) on boot:
    // host must immediately hard-destroy it with rogue_audio fault!
    const mount1 = mountFactory.createdMounts.find(
      (m) => m.identity.releaseId === cards[1]!.releaseId,
    )!;
    expect(mount1.closed).toBe(true);
    expect(mount1.destroyReason).toBe("rogue_audio");
    expect(controller.getState().phase).toBe("error");
    expect(controller.getState().activeError?.cause).toBe("rogue_audio");
    expect(controller.getDiagnostics().rogueAudioTeardowns).toBeGreaterThanOrEqual(1);

    // Advance to Card 2, then swipe back: Card 2 emits audible on TEARDOWN -> immediate destroy BEFORE 300ms deadline!
    await controller.swipeNext("external_rail");
    await clock.advanceAndFlush(175);
    await flushMicrotasks();
    const mount2 = mountFactory.latestMount!;
    expect(mount2.identity.releaseId).toBe(cards[2]!.releaseId);
    expect(mount2.closed).toBe(false);

    const teardownStart = clock.now();
    await controller.swipePrev("external_rail");
    await flushMicrotasks();
    expect(mount2.closed).toBe(true);
    expect(mount2.destroyReason).toBe("rogue_audio");
    expect(mount2.destroyedAtMs! - teardownStart).toBeLessThan(300);

    controller.destroy();
  });

  it("reveals live iframe only after BOTH FIRST_FRAME and INPUT_READY, and handles boot timeout cleanly", async () => {
    const clock = new FakePlayClock();
    const cards = [makeFixtureCard(0), makeFixtureCard(1)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_reveal", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: false });
    const controller = new PlayFeedController({
      client,
      mountFactory,
      clock,
    });

    await controller.start();
    const mount0 = mountFactory.latestMount!;

    // HELLO alone does NOT reveal iframe
    await clock.advanceAndFlush(12_000);
    mount0.emitToHost("HELLO", {
      challenge: mount0.config.challenge,
      declarations: makeFixtureDeclarations(),
    });
    await clock.advanceAndFlush(14_000);
    expect(mount0.closed).toBe(false);
    expect(controller.getState().iframeRevealed).toBe(false);

    // FIRST_FRAME alone does NOT reveal iframe
    mount0.emitToHost("FIRST_FRAME", { width: 390, height: 844 });
    expect(controller.getState().firstFrameReceived).toBe(true);
    expect(controller.getState().iframeRevealed).toBe(false);

    // INPUT_READY completes both conditions -> live iframe reveals over poster!
    mount0.emitToHost("INPUT_READY", {});
    expect(controller.getState().inputReadyReceived).toBe(true);
    expect(controller.getState().iframeRevealed).toBe(true);
    expect(controller.getState().phase).toBe("revealed");
    expect(mount0.revealHistory.at(-1)).toEqual({ visible: true, interactive: false });

    // Card 1 never sends FIRST_FRAME / INPUT_READY -> hits bootTimeoutMs and offers Retry / Next Game
    await controller.swipeNext("gesture");
    await clock.advanceAndFlush(175);
    const mount1 = mountFactory.latestMount!;
    expect(controller.getState().iframeRevealed).toBe(false);

    await clock.advanceAndFlush(12_000);
    mount1.emitToHost("HELLO", {challenge: mount1.config.challenge, declarations: makeFixtureDeclarations()});
    await clock.advanceAndFlush(48_000);
    expect(mount1.closed).toBe(true);
    expect(mount1.destroyReason).toBe("load_timeout");
    expect(controller.getState().phase).toBe("error");
    expect(controller.getState().activeError?.code).toBe("BOOT_TIMEOUT");
    expect(controller.getState().activeError?.recoverable).toBe(true);

    controller.destroy();
  });

  it("destroys pre-handshake frames immediately and boots only the fifth settled target", async () => {
    const clock = new FakePlayClock();
    const cards = Array.from({length:6}, (_, i) => makeFixtureCard(i));
    const client = new FakePlayFeedClient({pages:[{batchId:"rapid",catalogRevision:1,nextCursor:null,cards}]});
    const mountFactory = new FakePlayMountFactory(clock);
    const controller = new PlayFeedController({clock, client, mountFactory});
    await controller.start();
    const skipped = mountFactory.latestMount!;
    const before = clock.now();
    for (let i = 1; i <= 5; i++) {
      const nav = controller.swipeNext("external_rail");
      expect(controller.getState().activeCard?.releaseId).toBe(cards[i]!.releaseId);
      expect(skipped.destroyedAtMs).toBe(before);
      expect(skipped.receivedFromHost).toEqual([]);
      await nav;
      await clock.advanceAndFlush(140);
      expect(mountFactory.liveMounts.size).toBe(0);
    }
    await clock.advanceAndFlush(35);
    expect(mountFactory.createdMounts.map(m => m.identity.releaseId)).toEqual([cards[0]!.releaseId, cards[5]!.releaseId]);
    expect(mountFactory.maxConcurrentLiveMounts).toBe(1);
    controller.destroy();
  });

  it.each(["play","blur","hidden","cancel","swipe"])("binds a single mid-teardown Play to the target through %s", async action => {
    const clock = new FakePlayClock();
    const cards = [0,1,2].map(i => makeFixtureCard(i));
    const client = new FakePlayFeedClient({pages:[{batchId:"intent",catalogRevision:1,nextCursor:null,cards}]});
    const mountFactory = new FakePlayMountFactory(clock,{ignoreTeardown:true});
    const controller = new PlayFeedController({clock,client,mountFactory});
    await controller.start();
    const previous = mountFactory.latestMount!;
    const before = clock.now();
    previous.completeBoot();
    await controller.swipeNext();
    expect(previous.closed).toBe(false);
    expect(previous.revealHistory.at(-1)).toEqual({visible:false,interactive:false});
    expect(controller.getState().phase).toBe("tearing_down");
    expect(await controller.requestReplay()).toBe(false);
    expect(controller.enterPlay()).toBe(true);
    expect(controller.enterPlay()).toBe(true);
    expect(controller.getState().opening).toBe(true);
    expect(mountFactory.createdMounts).toHaveLength(1);
    if (action === "blur") controller.handleWindowBlur();
    if (action === "hidden") controller.handleVisibilityChange(true);
    if (action === "cancel") controller.cancelOpening();
    if (action === "swipe") await controller.swipeNext();
    previous.emitToHost("DISPOSED", {});
    await flushMicrotasks();
    if (action === "play") {
      expect(clock.now()).toBe(before);
      expect(mountFactory.createdMounts).toHaveLength(2);
    }
    await clock.advanceAndFlush(200);
    expect(previous.closed).toBe(true);
    if (action === "cancel") expect(mountFactory.liveMounts.size).toBe(0);
    else {
      const current = mountFactory.latestMount!;
      expect(current.identity.releaseId).toBe(cards[action==="swipe"?2:1]!.releaseId);
      current.completeBoot();
      expect(current.receivedFromHost.filter(m => m.type === "START")).toHaveLength(action === "play" ? 1 : 0);
    }
    expect(controller.getState().opening).toBe(false);
    expect(mountFactory.maxConcurrentLiveMounts).toBe(1);
    controller.destroy();
  });

  describe.each(["revealed", "paused"] as const)("visible window blur back to %s", phase => {
    async function setup() {
      const clock = new FakePlayClock();
      const storage = createMemoryStorageAdapter();
      const cards = [makeFixtureCard(0), makeFixtureCard(1)];
      const client = new FakePlayFeedClient({
        pages: [{ batchId: "blur", catalogRevision: 1, nextCursor: null, cards }],
      });
      const mountFactory = new FakePlayMountFactory(clock, { manualReplies: ["START", "RESUME", "REQUEST_REPLAY"] });
      const controller = new PlayFeedController({ client, mountFactory, clock, storage });
      await controller.start();
      const mount = mountFactory.latestMount!;
      mount.completeBoot();
      controller.setAudioPreferredUnmuted(true);
      expect(controller.enterPlay()).toBe(true);
      const start = mount.receivedFromHost.at(-1)!;
      expect(start).toMatchObject({ type: "START", payload: { mode: "title" } });
      if (phase === "paused") {
        mount.emitToHost("STARTED", { roundId: "first" }, start.requestId);
        expect(controller.getState()).toMatchObject({ phase: "playing", audioState: "audible" });
      }
      expect(mount.revealHistory.at(-1)?.interactive).toBe(true);

      async function blurAndReturn(expectedPhase: "revealed" | "paused") {
        const before = mount.receivedFromHost.length;
        const reveals = mount.revealHistory.length;
        // Both SET_MUTED and PAUSE can synchronously publish state from inside send().
        const unsubscribe = controller.subscribe(state => {
          if (mount.receivedFromHost.length === before) return;
          expect(state).toMatchObject({
            phase: expectedPhase, mode: "browse", navigationLocked: false, iframeRevealed: true,
            networkHealth: { hidden: false }, audioPreferredUnmuted: true, audioState: "muted",
          });
          expect(mount.revealHistory.at(-1)).toEqual({ visible: true, interactive: false });
        });
        controller.handleWindowBlur();
        expect(controller.enterPlay()).toBe(false);
        expect(controller.resumePlay()).toBe(false);
        expect(await controller.requestReplay()).toBe(false);
        controller.handleWindowFocus();
        controller.requestAudioUnlock();
        unsubscribe();
        expect(loadAudioPreference(storage)).toBe(true);
        expect(mount.revealHistory.slice(reveals)).toEqual([{ visible: true, interactive: false }]);
        expect(mount.receivedFromHost.slice(before)).toMatchObject([
          { type: "SET_MUTED", payload: { muted: true } }, { type: "PAUSE" },
        ]);
      }

      return { clock, controller, mountFactory, mount, start, blurAndReturn };
    }

    it("keeps sandbox input until the OS switches windows without a second parent blur", async () => {
      const win = new EventTarget();
      const hasFocus = vi.fn(() => true);
      const getAttribute = vi.fn(() => "");
      vi.stubGlobal("document", { defaultView: win, hasFocus, activeElement: { getAttribute } });
      try {
        const { clock, controller, mount, start } = await setup();
        getAttribute.mockReturnValue(mount.identity.mountId);
        const before = mount.receivedFromHost.length;
        win.dispatchEvent(new Event("blur"));
        clock.advance(300);
        expect(mount.receivedFromHost).toHaveLength(before);
        expect(mount.revealHistory.at(-1)?.interactive).toBe(true);

        hasFocus.mockReturnValue(false);
        if (phase === "revealed") {
          // The title can reply before the next focus check.
          mount.emitToHost("STARTED", { roundId: "late" }, start.requestId);
          expect(controller.getState().mode).toBe("browse");
        }
        clock.advance(300);
        expect(controller.getState()).toMatchObject({ mode: "browse", phase, audioState: "muted" });
        expect(mount.revealHistory.at(-1)).toEqual({ visible: true, interactive: false });
        expect(mount.receivedFromHost.slice(before)).toMatchObject([
          { type: "SET_MUTED", payload: { muted: true } }, { type: "PAUSE" },
        ]);
        hasFocus.mockReturnValue(true);
        controller.handleWindowFocus();
        expect(controller.resumePlay()).toBe(true);
        win.dispatchEvent(new Event("blur"));
        controller.destroy();
        getAttribute.mockClear();
        clock.advance(300);
        expect(getAttribute).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("allows a swipe without resuming or leaving a second mount alive", async () => {
      const { clock, controller, mountFactory, mount, blurAndReturn } = await setup();
      await blurAndReturn(phase);
      expect(controller.beginDrag()).toBe(true);
      expect(await controller.endDrag(-300, -700, 800)).toBe(true);
      await clock.advanceAndFlush(175);
      expect(mount.closed).toBe(true);
      const next = mountFactory.latestMount!;
      next.completeBoot();
      expect(controller.getState()).toMatchObject({
        currentIndex: 1, activeMount: next.identity, mode: "browse", phase: "revealed", audioState: "muted",
      });
      expect(next.revealHistory.at(-1)).toEqual({ visible: true, interactive: false });
      expect(mountFactory.maxConcurrentLiveMounts).toBe(1);
      controller.destroy();
    });

    it("ignores superseded replies and accepts a fresh user action and replay", async () => {
      const { controller, mountFactory, mount, start, blurAndReturn } = await setup();
      await blurAndReturn(phase);
      let stale = start;
      if (phase === "paused") {
        expect(controller.resumePlay()).toBe(true);
        stale = mount.receivedFromHost.at(-1)!;
        expect(stale.type).toBe("RESUME");
        await blurAndReturn("paused");
      }
      const delayedReply = () => phase === "revealed"
        ? mount.emitToHost("STARTED", { roundId: "stale" }, stale.requestId)
        : mount.emitToHost("RESUMED", {}, stale.requestId);
      const before = mount.receivedFromHost.length;
      delayedReply();
      expect(controller.getState()).toMatchObject({ mode: "browse", phase, audioState: "muted" });
      expect(mount.revealHistory.at(-1)?.interactive).toBe(false);
      expect(mount.receivedFromHost).toHaveLength(before);

      expect(phase === "revealed" ? controller.enterPlay() : controller.resumePlay()).toBe(true);
      const fresh = mount.receivedFromHost.at(-1)!;
      expect(fresh.type).toBe(stale.type);
      expect(fresh.requestId).not.toBe(stale.requestId);
      delayedReply();
      expect(controller.getState()).toMatchObject({ phase, audioState: "muted" });
      expect(mount.receivedFromHost).toHaveLength(before + 1);
      // Only a fresh title Play needs input before the game can acknowledge it.
      expect(mount.revealHistory.at(-1)?.interactive).toBe(phase === "revealed");
      if (phase === "revealed") mount.emitToHost("STARTED", { roundId: "fresh" }, fresh.requestId);
      else mount.emitToHost("RESUMED", {}, fresh.requestId);
      expect(controller.getState()).toMatchObject({ mode: "play", phase: "playing", audioState: "audible" });
      expect(mount.revealHistory.at(-1)?.interactive).toBe(true);

      await blurAndReturn("paused");
      expect(await controller.requestReplay()).toBe(true);
      const replay = mount.receivedFromHost.at(-1)!;
      if (replay.type !== "REQUEST_REPLAY") throw new Error("Expected native replay");
      expect(controller.getState().audioState).toBe("muted");
      expect(mount.revealHistory.at(-1)?.interactive).toBe(false);
      mount.emitToHost("REPLAYED", replay.payload, replay.requestId);
      expect(mount.revealHistory.at(-1)?.interactive).toBe(true);
      expect(controller.getState()).toMatchObject({
        phase: "playing", activeRoundId: replay.payload.roundId, activeMount: mount.identity, audioState: "audible",
      });
      expect(mountFactory.createdMounts).toHaveLength(1);
      controller.destroy();
    });
  });

  it.each(["success","ineligible","rejected","superseded"])("refreshes the same eligible release only once on outer failure (%s)", async result => {
    const clock = new FakePlayClock();
    const first = makeFixtureCard(0);
    const fresh = makeFixtureCard(0,{candidateId:"renewed",ticket:"fresh_"+ "a".repeat(30)});
    const page = {batchId:"initial",catalogRevision:1,nextCursor:null,cards:[first,makeFixtureCard(1)]};
    const client = new FakePlayFeedClient({pages:[],onFetchFeed:params=>{
      expect(params.refreshReleaseId).toBe(first.releaseId);
      expect(params.includeSeen).toBe(true);
      return {...page,batchId:"renewal",cards:result==="ineligible"?[]:[fresh]};
    }});
    const mountFactory = new FakePlayMountFactory(clock);
    const controller = new PlayFeedController({clock,client,mountFactory});
    await controller.start({page});
    controller.enterPlay();
    const unavailable = {code:"MOUNT_UNAVAILABLE",recoverable:false,cause:"resource_error" as const};
    mountFactory.latestMount!.emitTransportError(unavailable);
    if (result === "superseded") await controller.swipeNext();
    await flushMicrotasks(20);
    if (result === "ineligible" || result === "superseded") {
      expect(mountFactory.createdMounts).toHaveLength(1);
      if (result === "ineligible") expect(controller.getState().activeError?.recoverable).toBe(false);
      else expect(controller.getState().activeCard?.releaseId).toBe(page.cards[1]!.releaseId);
    } else {
      const retry = mountFactory.latestMount!;
      expect(retry.mountUrl).toContain("batchId=renewal");
      expect(retry.mountUrl).toContain("ticket="+fresh.ticket);
      if (result === "success") {
        retry.completeBoot();
        expect(retry.receivedFromHost.filter(m=>m.type==="START")).toHaveLength(1);
      } else {
        retry.emitTransportError(unavailable);
        await controller.retryCurrentCard();
        expect(controller.getState().activeError?.recoverable).toBe(false);
        expect(mountFactory.liveMounts.size).toBe(0);
      }
    }
    expect(client.fetchFeedCalls).toHaveLength(1);
    expect(mountFactory.maxConcurrentLiveMounts).toBe(1);
    controller.destroy();
  });
});
