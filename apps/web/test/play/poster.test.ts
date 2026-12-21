import { expect, it } from "vitest";
import { PlayFeedPageSchema } from "@pressmake/cloud-contract";
import { createMemoryStorageAdapter, PlayFeedController } from "../../src/play/index.js";
import { FakePlayClock, FakePlayFeedClient, FakePlayMountFactory, flushMicrotasks, makeFixtureCard } from "./fake-play-harness.js";

it("never mounts, observes or prewarms a poster on swipe, replay or recovery", async () => {
  const clock = new FakePlayClock();
  const {entry, ...base} = makeFixtureCard(1);
  const poster = {...base, author:"Creator", kind:"ugc_poster_click" as const,
    remix:{allowed:false, editableSnapshot:false}};
  const page = {version:2 as const, batchId:"batch", catalogRevision:1, nextCursor:null,
    cards:[{...makeFixtureCard(0),kind:"signed_autoplay"},poster]};
  expect(PlayFeedPageSchema.safeParse({...page,version:undefined}).success).toBe(false);
  expect(PlayFeedPageSchema.safeParse({...page,cards:[{...poster,entry}]}).success).toBe(false);
  const client = new FakePlayFeedClient({pages:[PlayFeedPageSchema.parse(page)]});
  const mountFactory = new FakePlayMountFactory(clock,{autoHandshake:true,autoReveal:true});
  const controller = new PlayFeedController({clock,client,mountFactory,storage:createMemoryStorageAdapter()});
  expect(await controller.start()).toBe(true);
  await flushMicrotasks();
  expect(client.fetchedManifests).toEqual([]);
  await controller.swipeNext();
  await controller.retryCurrentCard();
  expect(await controller.requestReplay()).toBe(false);
  expect(controller.enterPlay()).toBe(false);
  await controller.recoverFromContentProcessTermination();
  await clock.advanceAndFlush(5000);
  await controller.flushTelemetry();
  expect(controller.getState().activeCard?.kind).toBe("ugc_poster_click");
  expect(mountFactory.createdMounts).toHaveLength(1);
  expect(mountFactory.liveMounts.size).toBe(0);
  expect(client.fetchedManifests).toEqual([]);
  expect(client.postedObservations.flatMap(b=>b.observations).some(o=>o.releaseId===poster.releaseId)).toBe(false);
  controller.destroy();
});

it("requires explicit retry after interruption and stops a session after repeated timeouts", async () => {
  const clock = new FakePlayClock();
  const storage = createMemoryStorageAdapter({"voxa:play:unfinished":"prior"});
  const client = new FakePlayFeedClient({pages:[{batchId:"batch",catalogRevision:1,nextCursor:null,cards:[makeFixtureCard(0)]}]});
  const mountFactory = new FakePlayMountFactory(clock,{autoHandshake:false,autoReveal:false});
  const controller = new PlayFeedController({clock,client,mountFactory,storage});
  await controller.start();
  expect(mountFactory.createdMounts).toHaveLength(0);
  for (let i=0;i<2;i++) {
    await controller.retryCurrentCard();
    await clock.advanceAndFlush(9000);
  }
  await controller.retryCurrentCard();
  expect(mountFactory.createdMounts).toHaveLength(2);
  expect(mountFactory.liveMounts.size).toBe(0);
  expect(controller.getState().activeError?.recoverable).toBe(false);
  controller.destroy();
});
