import { describe, expect, it, vi } from "vitest";
import {
  createHttpPlayFeedClient,
  createMemoryStorageAdapter,
  loadRemixReturnAnchor,
  PlayFeedController,
} from "../../src/play/index.js";
import { FakePlayClock, FakePlayMountFactory, flushMicrotasks, makeFixtureCard } from "./fake-play-harness.js";

const cardA = makeFixtureCard(0);
const cardB = makeFixtureCard(1);
const remixA = `/create?remix=${cardA.releaseId}`;
const remixB = `/create?remix=${cardB.releaseId}`;

async function startFeed() {
  const clock = new FakePlayClock();
  const storage = createMemoryStorageAdapter();
  const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  const navigations: string[] = [];
  const controller = new PlayFeedController({
    clock,
    storage,
    mountFactory,
    client: createHttpPlayFeedClient({ fetchImpl }),
    initialPage: { batchId: "batch_remix", catalogRevision: 1, nextCursor: null, cards: [cardA, cardB] },
    initialNetworkHealth: { saveData: true }, // Disable speculative fetches so only observation POSTs remain.
    onNavigateRemix: ({ targetUrl }) => navigations.push(targetUrl),
  });
  expect(await controller.start()).toBe(true);
  await clock.advanceAndFlush(1_000); // Let A accrue a real, unflushed impression.
  expect(fetchImpl).not.toHaveBeenCalled();

  function holdFirstPost() {
    let finish!: () => void;
    fetchImpl.mockReturnValueOnce(new Promise<Response>((resolve) => {
      finish = () => resolve(new Response(null, { status: 204 }));
    }));
    const result = controller.triggerRemix();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    return { result, finish };
  }

  return { controller, clock, storage, mountFactory, fetchImpl, navigations, holdFirstPost };
}

describe("Remix navigation", () => {
  it("navigates within 300 ms while an observation POST stalls for 30 seconds", async () => {
    const { controller, clock, navigations, holdFirstPost } = await startFeed();
    const { result, finish } = holdFirstPost();
    await clock.advanceAndFlush(150);
    expect(navigations).toEqual([remixA]);
    expect(controller.getDiagnostics().telemetry.flushedBatchCount).toBe(0);
    await clock.advanceAndFlush(29_850);
    expect(navigations).toEqual([remixA]);
    finish();
    await flushMicrotasks();
    expect((await result)?.targetUrl).toBe(remixA);
    expect(controller.getDiagnostics().telemetry.flushedBatchCount).toBe(1);
    expect(navigations).toEqual([remixA]);
    controller.destroy();
  });

  it("drops A on swipe and lets B remix independently of A's late response", async () => {
    const { controller, clock, storage, navigations, holdFirstPost } = await startFeed();
    const { result, finish } = holdFirstPost();
    await clock.advanceAndFlush(20);
    expect(controller.beginDrag()).toBe(true);
    expect(await controller.endDrag(-400, -800, 800)).toBe(true);
    await clock.advanceAndFlush(200);
    expect(controller.getState().activeCard?.releaseId).toBe(cardB.releaseId);
    expect(loadRemixReturnAnchor(storage)).toBeNull();
    expect(navigations).toEqual([]);

    await clock.advanceAndFlush(1_000);
    expect((await controller.triggerRemix())?.targetUrl).toBe(remixB);
    finish();
    await flushMicrotasks();
    expect(navigations).toEqual([remixB]);
    expect(await result).toBeNull();
    expect(controller.getState().lastRemixIntent?.releaseId).toBe(cardB.releaseId);
    expect(loadRemixReturnAnchor(storage)?.releaseId).toBe(cardB.releaseId);
    controller.destroy();
  });

  it("cancels at drag start even when the gesture outlasts the grace period", async () => {
    const { controller, clock, navigations, holdFirstPost } = await startFeed();
    const { result, finish } = holdFirstPost();
    const settled = vi.fn();
    void result.then(settled);
    expect(controller.beginDrag()).toBe(true);
    await flushMicrotasks();
    expect(settled).toHaveBeenCalledWith(null);
    await clock.advanceAndFlush(300);
    expect(await controller.endDrag(-400, -800, 800)).toBe(true);
    finish();
    await flushMicrotasks();
    expect(navigations).toEqual([]);
    expect((await controller.triggerRemix())?.targetUrl).toBe(remixB);
    expect(navigations).toEqual([remixB]);
    controller.destroy();
  });

  it("invalidates the original intent even after swiping back to the same card", async () => {
    const { controller, clock, navigations, holdFirstPost } = await startFeed();
    const { result, finish } = holdFirstPost();
    await controller.swipeNext("external_rail");
    await controller.swipePrev("external_rail");
    expect(controller.getState().activeCard?.releaseId).toBe(cardA.releaseId);
    finish();
    await clock.advanceAndFlush(300);
    expect(await result).toBeNull();
    expect(navigations).toEqual([]);
    controller.destroy();
  });

  it("respects a new play session on the same card while Remix is pending", async () => {
    const { controller, navigations, holdFirstPost } = await startFeed();
    const { result, finish } = holdFirstPost();
    expect(controller.enterPlay()).toBe(true);
    finish();
    expect(await result).toBeNull();
    expect(navigations).toEqual([]);
    expect(controller.getState().navigationLocked).toBe(true);
    controller.destroy();
  });

  it("delivers a healthy keepalive POST and navigates once to the exact target", async () => {
    const { controller, storage, fetchImpl, navigations } = await startFeed();
    const intent = await controller.triggerRemix();
    expect(navigations).toEqual([remixA]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, request] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toMatch(/\/observations$/);
    expect(request).toMatchObject({ method: "POST", keepalive: true });
    expect(JSON.parse(String(request?.body))).toMatchObject({
      batchId: "batch_remix",
      observations: [{ releaseId: cardA.releaseId, seen: true, seq: 1 }],
    });
    expect(controller.getDiagnostics().telemetry).toMatchObject({ flushedBatchCount: 1, pendingRetryCount: 0 });
    expect(intent?.targetUrl).toBe(remixA);
    expect(loadRemixReturnAnchor(storage)).toEqual(intent?.returnAnchor);
    controller.destroy();
  });

  it("suppresses rapid taps during and after the POST without locking out a later retry", async () => {
    const { controller, clock, navigations, holdFirstPost } = await startFeed();
    const { result, finish } = holdFirstPost();
    const second = controller.triggerRemix();
    finish();
    await Promise.all([result, second]);
    await clock.advanceAndFlush(100);
    await controller.triggerRemix();
    expect(navigations).toEqual([remixA]);
    await clock.advanceAndFlush(1_000);
    await controller.triggerRemix();
    expect(navigations).toEqual([remixA, remixA]);
    controller.destroy();
  });

  it("retains an offline batch for retry without blocking Remix", async () => {
    const { controller, fetchImpl, navigations } = await startFeed();
    fetchImpl.mockRejectedValueOnce(new TypeError("offline"));
    await controller.triggerRemix();
    expect(navigations).toEqual([remixA]);
    expect(controller.getDiagnostics().telemetry.pendingRetryCount).toBe(1);
    expect(await controller.flushTelemetry()).toBe(true);
    expect(fetchImpl.mock.calls[1]![1]?.body).toBe(fetchImpl.mock.calls[0]![1]?.body);
    expect(navigations).toEqual([remixA]);
    controller.destroy();
  });

  it.each(["destroy", "pagehide", "disposed"] as const)("cancels on %s before navigation", async (event) => {
    const { controller, clock, mountFactory, navigations, holdFirstPost } = await startFeed();
    const { result, finish } = holdFirstPost();
    if (event === "destroy") controller.destroy();
    if (event === "pagehide") controller.handlePageHide();
    if (event === "disposed") mountFactory.latestMount!.emitToHost("DISPOSED", {});
    await clock.advanceAndFlush(300);
    finish();
    await flushMicrotasks();
    expect(await result).toBeNull();
    expect(navigations).toEqual([]);
    controller.destroy();
  });
});
