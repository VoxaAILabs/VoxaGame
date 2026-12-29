import { expect, it, vi } from "vitest";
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
  const share = vi.fn(async () => {});
  const controller = new PlayFeedController({clock,client,mountFactory,storage:createMemoryStorageAdapter(),
    onShare: share, onCopyLink: share});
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
  expect(await controller.shareCurrent()).toBeNull();
  expect(share).not.toHaveBeenCalled();
  expect(controller.getState().shareFeedback).toBeNull();
  expect(controller.getState().showRemixControl).toBe(false);
  expect(await controller.triggerRemix()).toBeNull();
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
  const controller = new PlayFeedController({clock,client,mountFactory,storage,bootTimeoutMs:8_000});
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

it("rechecks spacing after cross-page project deduplication",async()=>{
  const clock = new FakePlayClock();
  const signed = (i:number) => ({...makeFixtureCard(i),kind:"signed_autoplay"});
  function poster(i:number) {
    const {entry,...card} = makeFixtureCard(i);
    return {...card,kind:"ugc_poster_click",author:"Creator",remix:{allowed:false,editableSnapshot:false}};
  }
  const common = {version:2,batchId:"batch",catalogRevision:1};
  const client = new FakePlayFeedClient({pages:[
    PlayFeedPageSchema.parse({...common,nextCursor:"next."+"x".repeat(43),cards:[signed(0),poster(1)]}),
    PlayFeedPageSchema.parse({...common,nextCursor:null,cards:[signed(0),
      ...Array.from({length:8},(_,i)=>signed(i+2)),poster(10)]}),
  ]});
  const mountFactory = new FakePlayMountFactory(clock,{autoHandshake:true,autoReveal:true});
  const controller = new PlayFeedController({clock,client,mountFactory});
  await controller.start();
  await flushMicrotasks();
  await controller.fetchNextPage();
  const cards=controller.getState().cards;
  expect(cards).toHaveLength(10);
  expect(cards.filter(c=>c.kind==="ugc_poster_click")).toHaveLength(1);
  controller.destroy();
});
