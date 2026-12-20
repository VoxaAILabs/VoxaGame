import { describe, expect, it } from "vitest";
import { PlayObservationBatchSchema, type PlayManifest } from "@pressmake/cloud-contract";
import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { PlayFeedController } from "../../src/play/index.js";
import {
  FakePlayClock,
  FakePlayFeedClient,
  FakePlayMountFactory,
  flushMicrotasks,
  makeFixtureCard,
  makeSignedCursor,
} from "./fake-play-harness.js";

function withSharedRuntime(manifest: PlayManifest, digestHex: string): PlayManifest {
  return {
    ...manifest,
    sharedRuntime: {
      version: "1.0.0",
      digest: digestHex,
      dependencyLock: "d".repeat(64),
      singleton: true,
      fallback: manifest.entry,
    },
  };
}

describe("Two-tier prefetch window, paging threshold, session dedupe, and active-play telemetry", () => {
  it("runs two-tier prefetch (N+1 poster+manifest+runtime <= 384 KiB, N+2 poster only), reverses on backward swipe, and pauses on playing/saveData/CONTEXT_LOST", async () => {
    const clock = new FakePlayClock();
    const cards = Array.from({ length: 6 }, (_, i) => makeFixtureCard(i));
    const runtimeDigest = "e".repeat(64);
    const manifests: Record<string, PlayManifest> = {
      [cards[1]!.releaseId]: withSharedRuntime(
        { ...starterManifests[1], releaseId: cards[1]!.releaseId },
        runtimeDigest,
      ),
      [cards[2]!.releaseId]: withSharedRuntime(
        { ...starterManifests[2], releaseId: cards[2]!.releaseId },
        "f".repeat(64),
      ),
    };

    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_pref", catalogRevision: 1, nextCursor: null, cards }],
      manifests,
      runtimeBytes: 128 * 1024,
    });
    const mountFactory = new FakePlayMountFactory(clock, {
      autoHandshake: true,
      autoReveal: true,
    });

    const controller = new PlayFeedController({
      client,
      mountFactory,
      clock,
      maxPrewarmBytes: 384 * 1024,
    });

    await controller.start();
    await flushMicrotasks(12);

    // At N=0: N+1 gets poster + manifest + approved /_runtime/ prewarm; N+2 gets poster ONLY (no manifest/runtime!)
    expect(client.prewarmedPosters.some((p) => p.url.includes(cards[1]!.releaseId))).toBe(true);
    expect(client.prewarmedPosters.some((p) => p.url.includes(cards[2]!.releaseId))).toBe(true);
    expect(client.prewarmedPosters.some((p) => p.url.includes(cards[3]!.releaseId))).toBe(false);
    expect(client.fetchedManifests.map((m) => m.releaseId)).toEqual([cards[1]!.releaseId]);
    expect(client.prewarmedRuntimes).toHaveLength(1);
    expect(client.prewarmedRuntimes[0]!.url).toContain(`/_runtime/${runtimeDigest}/runtime.js`);
    expect(client.prewarmedRuntimes[0]!.maxBytes).toBeLessThanOrEqual(384 * 1024);

    // Strictly ONE live mount — prefetch NEVER boots offscreen games!
    expect(mountFactory.createdMounts).toHaveLength(1);
    expect(mountFactory.liveMounts.size).toBe(1);

    // Entering playing immediately aborts all competing in-flight prefetch!
    client.setHoldPrewarmUntilAbort(true);
    await controller.swipeNext("gesture");
    await flushMicrotasks();
    const inFlightBeforePlay = client.fetchedManifests.at(-1)!;
    expect(inFlightBeforePlay.aborted()).toBe(false);

    controller.enterPlay();
    expect(inFlightBeforePlay.aborted()).toBe(true);
    expect(controller.getState().prefetchDisabledReason).toBe("playing");

    // Exit play, enable saveData -> prefetch stays disabled!
    client.setHoldPrewarmUntilAbort(false);
    controller.exitPlay();
    controller.updateNetworkHealth({ saveData: true });
    expect(controller.getState().prefetchDisabledReason).toBe("save_data");
    const posterCountAtSaveData = client.prewarmedPosters.length;
    await controller.swipeNext("gesture");
    await flushMicrotasks();
    expect(client.prewarmedPosters.length).toBe(posterCountAtSaveData);

    // Turn off saveData, swipe backward from index 2 -> 1: prefetch reverses direction to N-1 (card 0)!
    controller.updateNetworkHealth({ saveData: false });
    await controller.swipeNext("gesture"); // now at index 3
    await flushMicrotasks();
    const postersBeforeBackward = client.prewarmedPosters.length;
    await controller.swipePrev("gesture"); // now at index 2, direction = -1 -> tier1=card1, tier2=card0
    await flushMicrotasks();
    expect(controller.getState().swipeDirection).toBe(-1);
    expect(
      client.prewarmedPosters
        .slice(postersBeforeBackward)
        .some((p) => p.url.includes(cards[0]!.releaseId)),
    ).toBe(true);

    // CONTEXT_LOST immediately disables prefetch and performs bounded recovery
    const activeBeforeLoss = mountFactory.latestMount!;
    activeBeforeLoss.emitToHost("CONTEXT_LOST", { recoverable: true });
    await flushMicrotasks(12);
    expect(controller.getState().prefetchDisabledReason).toBe("context_lost");
    expect(controller.getState().networkHealth.contextLostCount).toBe(1);
    expect(activeBeforeLoss.closed).toBe(true);
    // Automatic single recovery created a fresh mount at next generation
    expect(mountFactory.latestMount).not.toBe(activeBeforeLoss);

    // Second CONTEXT_LOST on same release falls back to context_lost poster/error without infinite loop
    mountFactory.latestMount!.emitToHost("CONTEXT_LOST", { recoverable: true });
    await flushMicrotasks(12);
    expect(controller.getState().phase).toBe("context_lost");
    expect(controller.getState().activeError?.code).toBe("CONTEXT_LOST");
    expect(mountFactory.liveMounts.size).toBe(0);

    controller.destroy();
  });

  it("triggers fetchNextPage when <= 2 unconsumed candidates remain (prefetchThreshold=2) and deduplicates by projectIdentity", async () => {
    const clock = new FakePlayClock();
    const cursor1 = await makeSignedCursor("page1", 4);
    const page1Cards = [
      makeFixtureCard(0),
      makeFixtureCard(1),
      makeFixtureCard(2),
      makeFixtureCard(3),
    ];
    // Page 2 repeats proj_1 (must be deduped!) and adds proj_4, proj_5
    const page2Cards = [
      makeFixtureCard(10, { projectIdentity: "proj_1" }),
      makeFixtureCard(4),
      makeFixtureCard(5),
    ];

    const client = new FakePlayFeedClient({
      pages: [
        { batchId: "batch_pg", catalogRevision: 1, nextCursor: cursor1, cards: page1Cards },
        { batchId: "batch_pg", catalogRevision: 1, nextCursor: null, cards: page2Cards },
      ],
    });
    const mountFactory = new FakePlayMountFactory(clock, {
      autoHandshake: true,
      autoReveal: true,
    });
    const controller = new PlayFeedController({
      client,
      mountFactory,
      clock,
      prefetchThreshold: 2,
    });

    await controller.start();
    await flushMicrotasks();

    // At index 0 of 4 cards: 3 unconsumed ahead (> 2) -> must NOT fetch page 2 yet
    expect(client.fetchFeedCalls).toHaveLength(1);
    expect(controller.getState().cards).toHaveLength(4);

    // Swipe to index 1: 2 unconsumed ahead (<= 2) -> triggers fetchNextPage with cursor1!
    await controller.swipeNext("gesture");
    await flushMicrotasks(12);

    expect(client.fetchFeedCalls).toHaveLength(2);
    expect(client.fetchFeedCalls[1]!.cursor).toBe(cursor1);

    // Duplicate proj_1 from page 2 was stripped; total unique cards = 6
    const projectIds = controller.getState().cards.map((c) => c.projectIdentity);
    expect(projectIds).toEqual(["proj_0", "proj_1", "proj_2", "proj_3", "proj_4", "proj_5"]);
    expect(new Set(projectIds).size).toBe(projectIds.length);

    controller.destroy();
  });

  it("accumulates monotonic active-play time excluding loading/browse/paused/hidden/blurred time and flushes validated batches with bounded retries", async () => {
    const clock = new FakePlayClock();
    const cards = [makeFixtureCard(0), makeFixtureCard(1), makeFixtureCard(2)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_tel", catalogRevision: 1, nextCursor: null, cards }],
      failNextObservationCount: 1,
    });
    const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: false });
    const controller = new PlayFeedController({
      client,
      mountFactory,
      clock,
      seenDwellMs: 600,
      periodicFlushMs: 10_000,
    });

    await controller.start();
    const mount0 = mountFactory.latestMount!;

    // 1. Queued/prefetched cards (1 and 2) MUST NOT count as seen!
    expect(controller.getDiagnostics().telemetry.queuedProjectIds).toEqual([
      "proj_0",
      "proj_1",
      "proj_2",
    ]);
    expect(controller.getDiagnostics().telemetry.seenProjectIds).toEqual([]);

    // 2. Visibility < 50% never triggers seen even after dwell time passes
    controller.updateCardVisibility(0.35);
    await clock.advanceAndFlush(1_000);
    expect(controller.getDiagnostics().telemetry.seenProjectIds).toEqual([]);
    expect(controller.getActivePlayMs(cards[0]!.candidateId)).toBe(0);

    // 3. Loading time before FIRST_FRAME + INPUT_READY does NOT count as active play
    controller.updateCardVisibility(0.8);
    await clock.advanceAndFlush(650);
    expect(controller.getDiagnostics().telemetry.seenProjectIds).toEqual(["proj_0"]);
    expect(controller.getActivePlayMs(cards[0]!.candidateId)).toBe(0);

    // 4. Revealed browse time before START does NOT count as active play
    mount0.completeBoot();
    await clock.advanceAndFlush(2_000);
    expect(controller.getActivePlayMs(cards[0]!.candidateId)).toBe(0);

    // 5. Enter play -> counts strictly foreground playing ms (+1200ms)
    controller.enterPlay();
    await clock.advanceAndFlush(1_200);
    expect(controller.getActivePlayMs(cards[0]!.candidateId)).toBe(1_200);

    // 6. Pause -> +3000ms excluded!
    controller.pausePlay();
    await clock.advanceAndFlush(3_000);
    expect(controller.getActivePlayMs(cards[0]!.candidateId)).toBe(1_200);

    // 7. Resume (+800ms) then hidden tab (+5000ms excluded!)
    controller.resumePlay();
    await clock.advanceAndFlush(800);
    expect(controller.getActivePlayMs(cards[0]!.candidateId)).toBe(2_000);

    controller.handleVisibilityChange(true);
    await clock.advanceAndFlush(5_000);
    expect(controller.getActivePlayMs(cards[0]!.candidateId)).toBe(2_000);

    // 8. Return to foreground, resume, blur (+4000ms excluded!), focus, resume, replay (+500ms)
    controller.handleVisibilityChange(false);
    controller.resumePlay();
    controller.handleWindowBlur();
    await clock.advanceAndFlush(4_000);
    expect(controller.getActivePlayMs(cards[0]!.candidateId)).toBe(2_000);

    controller.handleWindowFocus();
    await controller.requestReplay();
    expect(controller.getReplayCount(cards[0]!.candidateId)).toBe(1);
    await clock.advanceAndFlush(500);
    expect(controller.getActivePlayMs(cards[0]!.candidateId)).toBe(2_500);

    // 9. GAME_OVER stops timer and triggers flush (note: first flush failed and queued for retry,
    //    subsequent flush drains retry queue + sends latest monotonic observation!)
    mount0.emitToHost("GAME_OVER", { roundId: "round_2" });
    await clock.advanceAndFlush(2_000);
    expect(controller.getActivePlayMs(cards[0]!.candidateId)).toBe(2_500);

    // Swipe to next card triggers flush and retries any queued failed batch
    await controller.swipeNext("external_rail");
    await flushMicrotasks(12);

    expect(client.postedObservations.length).toBeGreaterThanOrEqual(1);
    for (const batch of client.postedObservations) {
      expect(PlayObservationBatchSchema.safeParse(batch).success).toBe(true);
      // Prefetched card 2 must NEVER be emitted in observations!
      expect(batch.observations.some((o) => o.candidateId === cards[2]!.candidateId)).toBe(false);
    }

    const card0Obs = client.postedObservations
      .flatMap((b) => b.observations)
      .filter((o) => o.candidateId === cards[0]!.candidateId);
    expect(card0Obs.length).toBeGreaterThanOrEqual(1);

    // Verify strictly monotonic seq and cumulative activeMs on latest observation
    for (let i = 1; i < card0Obs.length; i += 1) {
      expect(card0Obs[i]!.seq).toBeGreaterThan(card0Obs[i - 1]!.seq);
      expect(card0Obs[i]!.activeMs).toBeGreaterThanOrEqual(card0Obs[i - 1]!.activeMs);
    }
    const latestObs = card0Obs.at(-1)!;
    expect(latestObs.seen).toBe(true);
    expect(latestObs.activeMs).toBe(2_500);
    expect(latestObs.replayCount).toBe(1);
    expect(latestObs.completed).toBe(true);
    expect(latestObs.gameSignal).toBe("game_over");

    controller.destroy();
  });
});
