import { describe, expect, it } from "vitest";
import { failureFixtures, starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import {
  createMemoryStorageAdapter,
  loadRecoveryCheckpoint,
  loadRemixReturnAnchor,
  PLAY_CHECKPOINT_STORAGE_KEY,
  PlayFeedController,
  saveRecoveryCheckpoint,
  recoveryStorage,
  type PlayRemixIntent,
} from "../../src/play/index.js";
import {
  FakePlayClock,
  FakePlayFeedClient,
  FakePlayMountFactory,
  flushMicrotasks,
  makeFixtureCard,
  makeSignedCursor,
} from "./fake-play-harness.js";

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
