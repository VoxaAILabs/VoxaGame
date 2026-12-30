import { PLAY_ZH } from "../../src/play/play-view.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildPortalCoverUrl } from "@pressmake/cloud-contract";
import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import {
  browserFilters,
  createMemoryStorageAdapter,
  recoveryStorage,
  saveRecoveryCheckpoint,
  teardownPreviousSession,
  mountPlayFeedView,
  openPlay,
  PlayFeedController,
  type PlayRemixIntent,
} from "../../src/play/index.js";
import {
  FakePlayClock,
  FakePlayFeedClient,
  FakePlayMountFactory,
  flushMicrotasks,
  makeFixtureCard,
  makeFixtureDeclarations,
  makeSignedCursor,
} from "./fake-play-harness.js";

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(type: string, event: Record<string, unknown> = {}): void {
    const set = this.listeners.get(type);
    if (!set) return;
    const payload = {
      type,
      preventDefault() {},
      ...event,
    };
    for (const listener of [...set]) {
      listener(payload);
    }
  }
}

class FakeElement extends FakeEventTarget {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  readonly children: FakeElement[] = [];
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  parentNode: FakeElement | null = null;
  className = "";
  hidden = false;
  disabled = false;
  type = "";
  src = "";
  alt = "";
  decoding = "";
  readonly decode = vi.fn(async () => {});
  tabIndex = 0;
  clientHeight = 800;
  private _textContent = "";

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join("");
  }

  set textContent(value: string) {
    this._textContent = value;
    for (const child of this.children) {
      child.parentNode = null;
    }
    this.children.length = 0;
  }

  appendChild(child: FakeElement): FakeElement {
    child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      this.appendChild(node);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) {
      child.parentNode = null;
    }
    this.children.length = 0;
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) {
      this.parentNode.children.splice(idx, 1);
    }
    this.parentNode = null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  closest(selector: string): FakeElement | null {
    const tags = selector.split(",").map((s) => s.trim().toUpperCase());
    let cur: FakeElement | null = this;
    while (cur) {
      if (tags.includes(cur.tagName)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent("click", { target: this });
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      if (predicate(node)) out.push(node);
      for (const child of node.children) visit(child);
    };
    visit(this);
    return out;
  }

  findOne(predicate: (el: FakeElement) => boolean): FakeElement | undefined {
    return this.findAll(predicate)[0];
  }

  contains(other: FakeElement): boolean {
    let cur: FakeElement | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeDocument extends FakeEventTarget {
  visibilityState: "visible" | "hidden" = "visible";
  readonly defaultView: FakeWindow;

  constructor(win: FakeWindow) {
    super();
    this.defaultView = win;
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(namespace: string, tag: string): FakeElement {
    expect(namespace).toBe("http://www.w3.org/2000/svg");
    return this.createElement(tag);
  }

  getElementById(): FakeElement | null {
    return null;
  }
}

class FakeWindow extends FakeEventTarget {
  innerWidth = 390;
  innerHeight = 844;
  screen = { width: 390, height: 844 };
  location = {
    origin: "https://play.bigsmart.cc",
    href: "https://play.bigsmart.cc/play",
    assigned: [] as string[],
    assign(url: string) {
      this.assigned.push(url);
    },
  };
  navigator = {
    maxTouchPoints: 5,
    connection: { saveData: false, effectiveType: "4g", downlink: 10 },
  };
  parent = {
    postMessage() {},
  };

  matchMedia(query: string): { readonly matches: boolean } {
    return { matches: query.includes("coarse") };
  }
}

function createFakeDom() {
  const win = new FakeWindow();
  const doc = new FakeDocument(win);
  const root = doc.createElement("main");
  return {
    win: win as unknown as Window & FakeWindow,
    doc: doc as unknown as Document & FakeDocument,
    root: root as unknown as HTMLElement & FakeElement,
  };
}

describe("Browse swipe ownership", () => {
  const interruptions = ["blur", "hidden", "pagehide"] as const;

  async function startSwipe() {
    vi.useFakeTimers();
    const { root, doc, win } = createFakeDom();
    const hasFocus = vi.fn(() => true);
    Object.assign(doc, { hasFocus });
    const clock = new FakePlayClock();
    const cards = [makeFixtureCard(0), makeFixtureCard(1)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "swipe", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock);
    const onNavigateRemix = vi.fn();
    const controller = new PlayFeedController({ client, mountFactory, clock, onNavigateRemix });
    const view = mountPlayFeedView({ root, win, doc, controller });
    onTestFinished(() => {
      view.destroy();
      controller.destroy();
      vi.useRealTimers();
    });
    await controller.start();
    const mount = mountFactory.latestMount!;
    mount.completeBoot();
    controller.setAudioPreferredUnmuted(true);
    const viewport = root.findOne(el => el.className === "voxa-play-viewport")!;
    const track = root.findOne(el => el.className === "voxa-play-track")!;
    const releasePointerCapture = vi.fn();
    Object.assign(track, { hasPointerCapture: (id: number) => id === 7, releasePointerCapture });
    viewport.dispatchEvent("pointerdown", { target: track, pointerId: 7, clientY: 600, timeStamp: 100 });
    win.dispatchEvent("pointermove", { pointerId: 7, clientY: 510 });
    expect(track.style.transform).toContain("-90px");
    expect(track.dataset.dragging).toBe("true");

    function interrupt(event: typeof interruptions[number]) {
      if (event === "blur") {
        hasFocus.mockReturnValue(false);
        win.dispatchEvent("blur");
        vi.advanceTimersByTime(0);
        hasFocus.mockReturnValue(true);
        win.dispatchEvent("focus");
      } else if (event === "hidden") {
        Object.assign(doc, { visibilityState: "hidden" });
        doc.dispatchEvent("visibilitychange");
        Object.assign(doc, { visibilityState: "visible" });
        doc.dispatchEvent("visibilitychange");
      } else {
        win.dispatchEvent("pagehide", { persisted: true });
        win.dispatchEvent("pageshow", { persisted: true });
      }
      expect(mount.receivedFromHost.some(m => m.type === "START" ||
        (m.type === "SET_MUTED" && !m.payload.muted))).toBe(false);
    }

    return {
      root, win, clock, controller, mountFactory, mount, viewport, track, releasePointerCapture,
      onNavigateRemix, interrupt,
    };
  }

  it.each(interruptions)("starts only on a fresh Play after %s", async event => {
    const { root, win, controller, clock, mount, mountFactory, interrupt } = await startSwipe();
    interrupt(event);
    const play = root.findOne(el => el.dataset.action === "play")!;
    expect(play.disabled).toBe(false);
    play.click();
    vi.advanceTimersByTime(5000);
    await clock.advanceAndFlush(5000);
    expect(mount.receivedFromHost.filter(m => m.type === "START")).toHaveLength(1);
    expect(controller.getState()).toMatchObject({
      currentIndex: 0, activeMount: mount.identity, mode: "play", phase: "playing", opening: false,
      isDragging: false, dragOffsetPx: 0, audioState: "audible",
    });
    const before = mount.receivedFromHost.length;
    win.dispatchEvent("pointercancel", { pointerId: 7 });
    win.dispatchEvent("pointercancel", { pointerId: 9 });
    // Moving focus into the game also blurs the parent window.
    win.dispatchEvent("blur");
    vi.advanceTimersByTime(0);
    expect(mount.receivedFromHost).toHaveLength(before);
    expect(mount.revealHistory.at(-1)?.interactive).toBe(true);
    expect(mountFactory.liveMounts.size).toBe(1);
  });

  it.each(interruptions)("ignores late releases and allows Remix after %s", async event => {
    const {
      root, win, controller, mount, mountFactory, track, releasePointerCapture, interrupt, onNavigateRemix,
    } = await startSwipe();
    interrupt(event);
    expect(releasePointerCapture).toHaveBeenCalledWith(7);
    expect(track.dataset.dragging).toBe("false");
    expect(track.style.transform).toBe("");
    win.dispatchEvent("pointermove", { pointerId: 7, clientY: 300 });
    expect(track.style.transform).toBe("");
    win.dispatchEvent("pointerup", { pointerId: 7, clientY: 250, timeStamp: 300 });
    win.dispatchEvent("pointercancel", { pointerId: 7 });
    const remix = root.findOne(el => el.dataset.action === "remix")!;
    expect(remix.hidden).toBe(false);
    remix.click();
    await flushMicrotasks();
    expect(onNavigateRemix).toHaveBeenCalledTimes(1);
    expect(onNavigateRemix).toHaveBeenCalledWith(expect.objectContaining({
      targetUrl: `/create?remix=${mount.identity.releaseId}`,
    }));
    expect(controller.getState()).toMatchObject({
      currentIndex: 0, activeMount: mount.identity, mode: "browse", iframeRevealed: true,
      isDragging: false, dragOffsetPx: 0, opening: false, audioState: "muted",
    });
    expect(mountFactory.createdMounts).toHaveLength(1);
    expect(mountFactory.liveMounts.size).toBe(1);
  });

  it("honors a queued Play on ordinary pointer cancellation while the document still has focus", async () => {
    const { root, win, controller, mount, releasePointerCapture } = await startSwipe();
    root.findOne(el => el.dataset.action === "play")!.click();
    win.dispatchEvent("blur");
    vi.advanceTimersByTime(0);
    expect(releasePointerCapture).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({ isDragging: true, dragOffsetPx: -90, opening: true });
    win.dispatchEvent("pointercancel", { pointerId: 7 });
    expect(mount.receivedFromHost.filter(m => m.type === "START")).toHaveLength(1);
    expect(controller.getState()).toMatchObject({ isDragging: false, opening: false, phase: "playing" });
  });

  it("keeps a fresh swipe with its owner through stale and competing pointer events", async () => {
    const { viewport, win, track, controller, clock, mountFactory, interrupt } = await startSwipe();
    interrupt("blur");
    viewport.dispatchEvent("pointerdown", { pointerId: 8, clientY: 600, timeStamp: 400 });
    win.dispatchEvent("pointermove", { pointerId: 8, clientY: 530 });
    viewport.dispatchEvent("pointerdown", { pointerId: 9, clientY: 580, timeStamp: 450 });
    for (const pointerId of [7, 9]) {
      win.dispatchEvent("pointermove", { pointerId, clientY: 260 });
      win.dispatchEvent("pointercancel", { pointerId });
      win.dispatchEvent("pointerup", { pointerId, clientY: 250, timeStamp: 500 });
      expect(track.style.transform).toContain("-70px");
    }
    win.dispatchEvent("pointerup", { pointerId: 8, clientY: 250, timeStamp: 550 });
    await clock.advanceAndFlush(175);
    expect(controller.getState()).toMatchObject({ currentIndex: 1, isDragging: false, dragOffsetPx: 0 });
    expect(mountFactory.liveMounts.size).toBe(1);
    expect(mountFactory.maxConcurrentLiveMounts).toBe(1);
  });
});

describe("DOM virtualization, external control rail separation, and openPlay routing", () => {
  it.each([
    ["absent", "absent", "Unable to share", 0],
    ["absent", "denied", "Unable to share", 1],
    ["absent", "allowed", "Link copied", 1],
    ["resolved", "allowed", "", 0],
    ["cancelled", "allowed", "", 0],
    ["rejected", "allowed", "Link copied", 1],
    ["rejected", "denied", "Unable to share", 1],
  ] as const)("reports native share %s and clipboard %s in the external rail", async (native, copy, feedback, writes) => {
    const { root, win } = createFakeDom();
    const share = vi.fn(async () => {
      if (native === "cancelled") throw new DOMException("Cancelled", "AbortError");
      if (native === "rejected") throw new Error("Share failed");
    });
    const writeText = vi.fn(async () => {
      if (copy === "denied") throw new DOMException("Denied", "NotAllowedError");
    });
    Object.assign(win.navigator, {
      share: native === "absent" ? undefined : share,
      clipboard: copy === "absent" ? undefined : { writeText },
    });
    const card = makeFixtureCard(0);
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "share", catalogRevision: 1, nextCursor: null, cards: [card] }],
    });
    try {
      await openPlay(root, new URL(win.location.href), {
        client, mountFactory: new FakePlayMountFactory(new FakePlayClock()), storage: createMemoryStorageAdapter(),
      });
      const rail = root.findOne(el => el.className === "voxa-play-rail")!;
      const status = rail.findOne(el => el.className === "voxa-share-toast")!;
      expect(status.getAttribute("role")).toBe("status");
      rail.findOne(el => el.dataset.action === "share")!.click();
      await flushMicrotasks();
      const url = win.location.origin + "/g/" + card.releaseId;
      if (native !== "absent") expect(share).toHaveBeenCalledWith({ title: card.title, url });
      expect(writeText).toHaveBeenCalledTimes(writes);
      if (writes) expect(writeText).toHaveBeenCalledWith(url);
      expect(status.textContent).toBe(feedback);
      win.dispatchEvent("vg-locale", { detail: "zh-CN" });
      expect(status.textContent).toBe(feedback ? PLAY_ZH[feedback] : "");
    } finally {
      teardownPreviousSession(root);
    }
  });

  it("keeps the server image through ticket refresh and cold activation without claiming readiness", async () => {
    const { root, doc } = createFakeDom();
    root.dataset.anonymous = "1";
    const card = makeFixtureCard(0);
    const article = doc.createElement("article");
    const image = doc.createElement("img");
    image.src = buildPortalCoverUrl(card.releaseId, card.poster);
    article.append(image);
    root.append(article);
    Object.assign(image, { parentElement: article });
    Object.assign(root, { querySelector: () => image });
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch", catalogRevision: 1, nextCursor: null, cards: [card, makeFixtureCard(1)] }],
    });
    const mounts = new FakePlayMountFactory(new FakePlayClock());
    const session = openPlay(root, new URL("https://play.bigsmart.cc/play"), {
      client, mountFactory: mounts, storage: createMemoryStorageAdapter(),
    });
    expect(root.contains(article)).toBe(true);
    expect(await session).toBe(200);
    expect(root.contains(article)).toBe(false);
    expect(root.findOne(el => el.className === "voxa-play-poster-img")).toBe(image);
    expect(mounts.createdMounts).toHaveLength(0);
    const status = root.findOne(el => el.className === "voxa-play-status")!;
    expect(status.textContent).toBe("");
    root.findOne(el => el.dataset.action === "play")!.click();
    expect(root.contains(image)).toBe(true);
    await flushMicrotasks(20);
    expect(root.contains(image)).toBe(true);
    expect(status.textContent).toBe("");
    const first = mounts.latestMount!;
    expect(first.receivedFromHost).toHaveLength(0);
    first.completeBoot();
    expect(first.receivedFromHost.filter(m => m.type === "START")).toHaveLength(1);
    teardownPreviousSession(root);
  });

  it("decodes the next poster now, warms silently at 375 ms and yields bandwidth to Play", async () => {
    vi.useFakeTimers();
    const { root } = createFakeDom();
    root.dataset.anonymous = "1";
    const cards = [0, 1, 2].map(i => makeFixtureCard(i));
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "warm", catalogRevision: 1, nextCursor: null, cards }],
      holdPrewarmUntilAbort: true,
    });
    const mountFactory = new FakePlayMountFactory(new FakePlayClock());
    try {
      await openPlay(root, new URL("https://play.bigsmart.cc/play"), {
        client, mountFactory, storage: createMemoryStorageAdapter(),
      });
      const nextImage = root.findOne(e => e.src.includes(cards[1]!.releaseId))!;
      expect(nextImage.decode).toHaveBeenCalledTimes(1);
      const band = root.findOne(e => e.className === "voxa-play-band")!;
      const play = root.findOne(e => e.dataset.action === "play")!;
      expect(band.hidden).toBe(true);
      await vi.advanceTimersByTimeAsync(374);
      expect(mountFactory.createdMounts).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      const warm = mountFactory.latestMount!;
      expect(warm.config).toMatchObject({ muted: true, inputOwner: false });
      expect(warm.receivedFromHost).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(249);
      expect(band.hidden).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect([band.hidden, band.dataset.active, play.disabled]).toEqual([false, "false", false]);
      expect(client.fetchedManifests.at(-1)!.aborted()).toBe(false);
      play.click();
      expect([band.hidden, band.dataset.active, play.textContent]).toEqual([false, "true", "Opening"]);
      expect(client.fetchedManifests.at(-1)!.aborted()).toBe(true);
      warm.completeBoot();
      expect(warm.receivedFromHost.filter(m => m.type === "START")).toHaveLength(1);
      expect(band.hidden).toBe(true);
      root.findOne(e => e.dataset.action === "next")!.click();
      expect(root.findOne(e => e.dataset.active === "true" && e.className === "voxa-play-card")!.contains(nextImage)).toBe(true);
    } finally {
      teardownPreviousSession(root);
      vi.useRealTimers();
    }
  });

  it("keeps a warm game in browse even if it claims to start and tears it down on hide", async () => {
    vi.useFakeTimers();
    const { root, doc } = createFakeDom();
    root.dataset.anonymous = "1";
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "silent", catalogRevision: 1, nextCursor: null, cards: [makeFixtureCard(0)] }],
    });
    const mountFactory = new FakePlayMountFactory(new FakePlayClock(), {autoHandshake:true, autoReveal:true});
    try {
      await openPlay(root, new URL("https://play.bigsmart.cc/play"), {
        client, mountFactory, storage: createMemoryStorageAdapter(),
      });
      await vi.advanceTimersByTimeAsync(400);
      const warm = mountFactory.latestMount!;
      warm.emitToHost("STARTED", {roundId:"early"});
      warm.emitToHost("RESUMED", {});
      warm.emitToHost("REPLAYED", {roundId:"early"});
      await vi.advanceTimersByTimeAsync(5000);
      expect(warm.receivedFromHost.some(m => m.type === "START" ||
        (m.type === "SET_MUTED" && !m.payload.muted))).toBe(false);
      expect(warm.revealHistory).toEqual([{ visible: true, interactive: false }]);
      expect(root.findOne(e => e.className === "voxa-play-shell")!.dataset.mode).toBe("browse");
      Object.assign(doc, {visibilityState:"hidden"});
      doc.dispatchEvent("visibilitychange");
      expect(warm.closed).toBe(true);
      await flushMicrotasks();
      expect(client.postedObservations.flatMap(b => b.observations).every(o => o.activeMs === 0)).toBe(true);
    } finally {
      teardownPreviousSession(root);
      vi.useRealTimers();
    }
  });

  it.each(["saveData", "2g", "slow-2g", "hidden", "trial", "interrupted", "failures", "swipe", "next"])(
    "gates anonymous background boot on %s", async gate => {
      vi.useFakeTimers();
      const { root, win, doc } = createFakeDom();
      root.dataset.anonymous = "1";
      const connection = win.navigator.connection;
      if (gate === "saveData") connection.saveData = true;
      if (gate.endsWith("2g")) connection.effectiveType = gate;
      if (gate === "hidden") Object.assign(doc, { visibilityState:"hidden" });
      const {entry, ...first} = makeFixtureCard(0);
      const trial = { ...first, kind:"ugc_poster_click" as const, author:"Creator",
        remix:{allowed:false, editableSnapshot:false} };
      const second = { ...makeFixtureCard(1), kind:"signed_autoplay" as const };
      const client = new FakePlayFeedClient({pages:[{
        version:2, batchId:"gates", catalogRevision:1, nextCursor:null,
        cards:[gate === "trial" ? trial : {...makeFixtureCard(0),kind:"signed_autoplay"}, second],
      }]});
      const mountFactory = new FakePlayMountFactory(new FakePlayClock());
      const storage = createMemoryStorageAdapter();
      if (gate === "interrupted") storage.setItem("voxa:play:unfinished", first.releaseId);
      if (gate === "failures") storage.setItem("voxa:play:failures", "3");
      try {
        await openPlay(root, new URL("https://play.bigsmart.cc/play"), {client, mountFactory, storage});
        const next = root.findOne(e => e.dataset.action === "next")!;
        expect(next.disabled).toBe(false);
        if (gate === "swipe") {
          root.findOne(e => e.className === "voxa-play-viewport")!.dispatchEvent("pointerdown",
            {pointerId:1, clientY:640, timeStamp:100});
          win.dispatchEvent("pointerup", {pointerId:1, clientY:80, timeStamp:215});
        } else if (gate === "next") next.click();
        await vi.advanceTimersByTimeAsync(1000);
        expect(mountFactory.createdMounts.map(m => m.identity.releaseId))
          .toEqual(["swipe", "next"].includes(gate) ? [second.releaseId] : []);
        if (gate === "trial") {
          const rail = root.findOne(e => e.className === "voxa-play-rail")!;
          expect(rail.hidden).toBe(false);
          expect(rail.findAll(e => e.tagName === "BUTTON" && !e.hidden)).toEqual([next]);
          const byline = root.findOne(e => e.className === "voxa-poster-byline")!;
          const status = byline.findOne(e => e.getAttribute("role") === "status")!;
          expect(byline.children[0]!.textContent).toBe(trial.author);
          expect(status.textContent).toBe("Experimental");
          expect(root.findOne(e => e.className === "voxa-play-title")!.getAttribute("title")).toBe(trial.title);
          win.dispatchEvent("vg-locale", { detail: "zh-CN" });
          expect(status.textContent).toBe(PLAY_ZH.Experimental);
          next.click();
          expect(status.textContent).toBe("");
          expect(root.findOne(e => e.className === "voxa-play-title")!.textContent).toBe(second.title);
        }
      } finally {
        teardownPreviousSession(root);
        vi.useRealTimers();
      }
    },
  );

  it.each(["initial", "tail", "recycle"])("bounds hanging %s requests and exposes recovery", async kind => {
    const { root, win, doc } = createFakeDom();
    const clock = new FakePlayClock();
    const cursor = kind === "tail" ? await makeSignedCursor("hang") : null;
    const cards = [makeFixtureCard(0), makeFixtureCard(1)];
    const page = {batchId:"hang", catalogRevision:1, nextCursor:cursor, cards};
    const requests: AbortSignal[] = [];
    const client = new FakePlayFeedClient({pages:[], onFetchFeed:({signal}) => {
      requests.push(signal);
      return new Promise(() => {});
    }});
    const controller = new PlayFeedController({client, clock, mountFactory:new FakePlayMountFactory(clock)});
    const view = mountPlayFeedView({root, win, doc, controller});
    try {
      const initial = controller.start({anonymous:true, ...(kind === "initial" ? {} : {page})});
      const recovery = root.findOne(e => e.className === "voxa-play-paging")!;
      if (kind !== "initial") {
        await initial;
        await controller.swipeNext();
        void controller.swipeNext();
        expect(recovery.hidden).toBe(false);
        expect(recovery.textContent).toContain("Finding the next game");
        await controller.swipePrev();
        expect(requests[0]!.aborted).toBe(true);
        expect(recovery.hidden).toBe(true);
        await controller.swipeNext();
        void controller.swipeNext();
      }
      await clock.advanceAndFlush(6999);
      expect(requests.at(-1)!.aborted).toBe(false);
      await clock.advanceAndFlush(1);
      await flushMicrotasks(20);
      expect(requests.at(-1)!.aborted).toBe(true);
      if (kind === "initial") {
        expect(await initial).toBe(false);
        expect(root.findOne(e => e.className === "voxa-play-sheet")!.textContent).toContain("Feed unavailable");
      } else {
        expect(recovery.textContent).toContain("Could not load the next game");
        expect(controller.getState().currentIndex).toBe(1);
        recovery.findOne(e => e.textContent === "Retry")!.click();
        expect(requests.at(-1)!.aborted).toBe(false);
        recovery.findOne(e => e.textContent === "Keep current")!.click();
        expect(requests.at(-1)!.aborted).toBe(true);
        expect(recovery.hidden).toBe(true);
      }
    } finally {
      view.destroy();
      controller.destroy();
    }
  });

  it("keeps early taps swipeable, cancels a pending launch mid-drag and retries only the chosen generation", async () => {
    vi.useFakeTimers();
    const { root, doc, win } = createFakeDom();
    const clock = new FakePlayClock();
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch", catalogRevision: 1, nextCursor: null, cards: [0,1,2].map(i => makeFixtureCard(i)) }],
    });
    const mounts = new FakePlayMountFactory(clock);
    const controller = new PlayFeedController({ client, mountFactory: mounts, clock });
    const view = mountPlayFeedView({ root, win, doc, controller });
    try {
      await controller.start();
      const play = root.findOne(el => el.dataset.action === "play")!;
      const status = root.findOne(el => el.className === "voxa-play-status")!;
      const next = root.findOne(el => el.dataset.action === "next")!;
      const first = mounts.latestMount!;
      vi.advanceTimersByTime(16000);
      expect([play.textContent, status.textContent]).toEqual(["Play", ""]);
      play.click();
      play.click();
      expect(play.disabled).toBe(true);
      expect(controller.getState().navigationLocked).toBe(false);
      expect(first.receivedFromHost).toHaveLength(0);
      vi.advanceTimersByTime(999);
      expect(play.textContent).toBe("Opening");
      vi.advanceTimersByTime(1);
      expect([play.textContent, status.textContent]).toEqual(["Opening", ""]);
      vi.advanceTimersByTime(3000);
      expect(status.textContent).toBe("Swipe for another");
      controller.beginDrag();
      first.completeBoot();
      expect(controller.getState().navigationLocked).toBe(false);
      await controller.endDrag(-350, -700, 740);
      await clock.advanceAndFlush(175);
      expect(first.receivedFromHost.some(m => m.type === "START")).toBe(false);
      expect([play.textContent, status.textContent]).toEqual(["Play", ""]);
      vi.advanceTimersByTime(16000);
      expect(next.hidden).toBe(false);
      const second = mounts.latestMount!;
      play.click();
      vi.advanceTimersByTime(10000);
      const keepWaiting = root.findOne(el => el.textContent === "Keep waiting")!;
      expect(keepWaiting.hidden).toBe(false);
      keepWaiting.click();
      expect(play.textContent).toBe("Opening");
      expect(mounts.latestMount).toBe(second);
      vi.advanceTimersByTime(10000);
      expect([play.textContent, status.textContent, next.hidden]).toEqual(["Retry", "", false]);
      expect(controller.getState().activeError).toBeNull();
      expect(second.closed).toBe(false);
      play.click();
      await flushMicrotasks(20);
      expect(second.closed).toBe(true);
      const retry = mounts.latestMount!;
      expect(retry.identity.generation).toBeGreaterThan(second.identity.generation);
      expect(play.disabled).toBe(true);
      retry.emitToHost("HELLO", { challenge: retry.config.challenge, declarations: makeFixtureDeclarations() });
      retry.emitToHost("FIRST_FRAME", { width: 390, height: 844 });
      expect(retry.receivedFromHost.some(m => m.type === "START")).toBe(false);
      retry.emitToHost("INPUT_READY", {});
      retry.emitToHost("INPUT_READY", {});
      expect(retry.receivedFromHost.filter(m => m.type === "START")).toHaveLength(1);
      expect(controller.getState().navigationLocked).toBe(true);
      vi.advanceTimersByTime(16000);
      expect(next.hidden).toBe(false);
    } finally {
      view.destroy();
      controller.destroy();
      vi.useRealTimers();
    }
  });

  it("never offers a missing neighbor and lets real failures preempt a slow launch", async () => {
    vi.useFakeTimers();
    const { root, doc, win } = createFakeDom();
    const clock = new FakePlayClock();
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch", catalogRevision: 1, nextCursor: null, cards: [makeFixtureCard(0)] }],
    });
    const mounts = new FakePlayMountFactory(clock, { createMountDelayMs: 200 });
    const controller = new PlayFeedController({ client, mountFactory: mounts, clock });
    const view = mountPlayFeedView({ root, win, doc, controller });
    try {
      const started = controller.start({ includeSeen: true });
      await flushMicrotasks(20);
      const play = root.findOne(el => el.dataset.action === "play")!;
      play.click();
      expect(controller.getState().phase).toBe("booting");
      await clock.advanceAndFlush(200);
      await started;
      vi.advanceTimersByTime(4000);
      expect(play.textContent).toBe("Opening");
      expect(root.findOne(el => el.className === "voxa-play-status")!.textContent).toBe("");
      vi.advanceTimersByTime(11000);
      expect(play.textContent).toBe("Retry");
      expect(root.findOne(el => el.dataset.action === "next")!.disabled).toBe(true);
      mounts.latestMount!.emitToHost("CONTEXT_LOST", { recoverable: true });
      expect(controller.getState().opening).toBe(false);
      expect(root.findOne(el => el.className === "voxa-play-sheet")!.hidden).toBe(false);
      expect(play.textContent).toBe("Play");
    } finally {
      view.destroy();
      controller.destroy();
      vi.useRealTimers();
    }
  });

  it("restores keyboard navigation after retrying a failed game and closes the old mount", async () => {
    const { win, doc, root } = createFakeDom();
    const clock = new FakePlayClock();
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch", catalogRevision: 1, nextCursor: null, cards: [makeFixtureCard(0), makeFixtureCard(1)] }],
    });
    const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const controller = new PlayFeedController({ client, mountFactory, clock });
    // Mirror the document's [role=dialog]:not([hidden]) keyboard guard.
    Object.assign(doc, { querySelector: () => root.findOne(el => el.getAttribute("role") === "dialog" && !el.hidden) });
    const view = mountPlayFeedView({ root, win, doc, controller });
    await controller.start();
    await flushMicrotasks();
    const first = mountFactory.createdMounts[0]!;
    first.emitTransportError({ code: "RESOURCE_ERROR", cause: "resource_error", recoverable: true });
    await flushMicrotasks(20);
    win.dispatchEvent("keydown", { key: "ArrowDown" });
    expect(controller.getState().currentIndex).toBe(0);
    root.findOne(el => el.tagName === "BUTTON" && el.textContent === "Retry")!.click();
    await flushMicrotasks(30);
    expect(first.closed).toBe(true);
    expect(controller.getState().iframeRevealed).toBe(true);
    win.dispatchEvent("keydown", { key: "ArrowDown" });
    await clock.advanceAndFlush(175);
    await flushMicrotasks(30);
    expect(controller.getState().currentIndex).toBe(1);
    expect(controller.getState().iframeRevealed).toBe(true);
    expect(mountFactory.liveMounts.size).toBe(1);
    view.destroy();
    controller.destroy();
  });

  it("offers a fresh feed when a blocked single-card feed has no next game", async () => {
    const { win, doc, root } = createFakeDom();
    const clock = new FakePlayClock();
    const storage = createMemoryStorageAdapter({ "voxa:play:failures": "3", "voxa:play:blocked": "1" });
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "single", catalogRevision: 1, nextCursor: null, cards: [makeFixtureCard(0)] }],
    });
    const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const controller = new PlayFeedController({ client, mountFactory, clock, storage });
    const view = mountPlayFeedView({ root, win, doc, controller });
    await controller.start({ includeSeen: true });
    const actions = root.findOne((el) => el.className === "voxa-play-sheet-actions")!;
    expect(mountFactory.createdMounts).toHaveLength(0);
    expect(actions.children.map((el) => el.textContent)).toEqual(["Refresh Feed"]);
    actions.children[0]!.click();
    await flushMicrotasks(30);
    expect(client.fetchFeedCalls).toHaveLength(2);
    expect(mountFactory.createdMounts).toHaveLength(1);
    expect(controller.getState().iframeRevealed).toBe(true);
    expect(storage.getItem("voxa:play:blocked")).toBeNull();
    view.destroy();
    controller.destroy();
  });

  it("caps virtualized poster DOM nodes to <= 4 across 12 swipes and keeps control rail strictly outside game viewport", async () => {
    const { win, doc, root } = createFakeDom();
    const clock = new FakePlayClock();
    const cards = Array.from({ length: 14 }, (_, i) => makeFixtureCard(i));
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_dom", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, {
      autoHandshake: true,
      autoReveal: true,
    });
    mountFactory.setReleaseBehavior(cards[1]!.releaseId, {
      autoHandshake: true,
      autoReveal: true,
      audioBlockedOnUnmute: true,
    });

    const remixIntents: PlayRemixIntent[] = [];
    const controller = new PlayFeedController({
      client,
      mountFactory,
      clock,
      storage: createMemoryStorageAdapter(),
      onNavigateRemix: (intent) => remixIntents.push(intent),
    });

    const view = mountPlayFeedView({ root, win, doc, controller });
    await controller.start();
    await flushMicrotasks();

    const shell = root.findOne((el) => el.className === "voxa-play-shell")!;
    const viewport = root.findOne((el) => el.className === "voxa-play-viewport")!;
    const rail = root.findOne((el) => el.className === "voxa-play-rail")!;
    const track = root.findOne((el) => el.className === "voxa-play-track")!;
    const browseOverlay = root.findOne((el) => el.className === "voxa-play-browse-overlay")!;
    const audioPill = root.findOne((el) => el.className === "voxa-audio-pill")!;
    const playBtn = root.findOne((el) => el.dataset.action === "play")!;
    const nextBtn = root.findOne((el) => el.dataset.action === "next")!;
    const muteBtn = rail.findOne(el => el.dataset.action === "mute")!;
    const icon = muteBtn.findOne(el => el.className === "voxa-rail-icon")!;
    const svg = icon.findOne(el => el.tagName === "SVG")!;
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(icon.textContent).toBe("");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    expect(svg.getAttribute("fill")).toBe("none");
    const sound = svg.children[1]!;
    const mutedPath = sound.getAttribute("d");
    expect(mutedPath).toBeTruthy();
    const exitBtn = root.findOne((el) => el.dataset.action === "exit")!;
    const railRemixBtn = root.findOne(
      (el) => el.className.includes("voxa-rail-btn") && el.dataset.action === "remix",
    )!;

    // External control rail MUST sit strictly outside game viewport bounds!
    expect(viewport.contains(rail)).toBe(false);
    expect(shell.contains(rail)).toBe(true);
    expect(shell.contains(viewport)).toBe(true);

    // Before play: browse overlay and Remix are visible, Exit is hidden
    expect(browseOverlay.hidden).toBe(false);
    expect(root.findAll(el => el.dataset.action === "remix")).toEqual([railRemixBtn]);
    expect(railRemixBtn.hidden).toBe(false);
    expect(exitBtn.hidden).toBe(true);

    const before = view.stageElement;
    win.dispatchEvent("vg-locale", { detail: "zh-CN" });
    expect(playBtn.textContent).toBe(PLAY_ZH.Play);
    expect(view.stageElement).toBe(before);
    for (const target of [{ tagName: "INPUT" }, { isContentEditable: true }, { closest: () => ({}) }]) {
      win.dispatchEvent("keydown", { key: "ArrowDown", target });
    }
    await flushMicrotasks();
    expect(controller.getState().currentIndex).toBe(0);
    win.dispatchEvent("vg-locale", { detail: "en-US" });
    // Click Play -> locks navigation, hides browse overlay AND hides Remix control during play, shows Exit!
    playBtn.click();
    expect(shell.dataset.navigationLocked).toBe("true");
    expect(browseOverlay.hidden).toBe(true);
    expect(railRemixBtn.hidden).toBe(true);
    expect(exitBtn.hidden).toBe(false);

    // Keyboard ArrowDown MUST NOT switch cards while playing
    win.dispatchEvent("keydown", { key: "ArrowDown" });
    await flushMicrotasks();
    expect(controller.getState().currentIndex).toBe(0);

    // Enable audio preference then use external rail Next button to advance to blocked-audio Card 1
    muteBtn.click();
    await flushMicrotasks();
    expect(sound.getAttribute("d")).not.toBe(mutedPath);
    expect(muteBtn.getAttribute("aria-pressed")).toBe("true");
    nextBtn.click();
    await clock.advanceAndFlush(175);
    await flushMicrotasks(12);
    expect(controller.getState().currentIndex).toBe(1);
    expect(shell.dataset.navigationLocked).toBe("false");

    // Enter Play on Card 1 -> audio blocked -> "Tap for sound" pill appears
    playBtn.click();
    expect(audioPill.hidden).toBe(false);
    expect(sound.getAttribute("d")).toBe(mutedPath);
    expect(icon.textContent).toBe("");

    // Escape exits Play mode cleanly and restores Remix control on Pause sheet
    win.dispatchEvent("keydown", { key: "Escape" });
    expect(shell.dataset.navigationLocked).toBe("false");
    expect(railRemixBtn.hidden).toBe(false);

    // Trigger 1-tap Remix from external rail
    railRemixBtn.click();
    await flushMicrotasks();
    expect(remixIntents).toHaveLength(1);
    expect(remixIntents[0]!.targetUrl).toBe(`/create?remix=${cards[1]!.releaseId}`);

    // Swipe across 12 cards and assert virtualized DOM never exceeds 4 poster nodes!
    for (let i = 0; i < 10; i += 1) {
      await controller.swipeNext("external_rail");
      await clock.advanceAndFlush(175);
      await flushMicrotasks();
      expect(track.children.length).toBeLessThanOrEqual(4);
      expect(mountFactory.liveMounts.size).toBe(1);
    }

    view.destroy();
    controller.destroy();
  });

  it.each(["profile", "session", "filters", "cards"])("discards mismatched SSR %s and old recovery before mounting", async mismatch => {
    const {root, doc, win} = createFakeDom();
    const url = new URL("https://play.bigsmart.cc/play?featured=1");
    const filters = browserFilters(win, url, ["canvas2d"]);
    const storage = createMemoryStorageAdapter();
    const session = "session123";
    const cursor = await makeSignedCursor("stale", 1);
    const stale = makeFixtureCard(1, {deviceProfile: mismatch === "cards" ? "desktop_pointer" : "touch_portrait"});
    const current = makeFixtureCard(0);
    const script = doc.createElement("script");
    Object.assign(root.dataset, {sessionId:session, profile:"touch_portrait", filters});
    Object.assign(script.dataset, root.dataset);
    if (mismatch === "profile") script.dataset.profile = root.dataset.profile = "desktop_pointer";
    if (mismatch === "session") script.dataset.sessionId = "expired";
    if (mismatch === "filters") script.dataset.filters = root.dataset.filters = "featured=0";
    script.textContent = JSON.stringify({batchId:"unsafe",catalogRevision:1,nextCursor:cursor,cards:[stale]});
    vi.spyOn(doc, "getElementById").mockReturnValue(script);
    saveRecoveryCheckpoint(recoveryStorage(storage,session,"touch_portrait",filters), {
      version:1,releaseId:stale.releaseId,cursor,batchId:"unsafe",catalogRevision:1,index:0,generation:40,
      audioPreferredUnmuted:false,seenProjectIds:["bad"],updatedAtMs:1,
    });
    const client = new FakePlayFeedClient({pages:[{batchId:"safe",catalogRevision:2,nextCursor:null,cards:[current]}]});
    const mountFactory = new FakePlayMountFactory(new FakePlayClock(), {autoHandshake:true,autoReveal:true});
    expect(await openPlay(root,url,{client,mountFactory,storage})).toBe(200);
    expect(client.fetchFeedCalls).toEqual([{profile:"touch_portrait",cursor:null}]);
    expect(mountFactory.latestMount!.identity.releaseId).toBe(current.releaseId);
    expect(mountFactory.latestMount!.mountUrl).toContain("batchId=safe");
    expect(mountFactory.latestMount!.mountUrl).toContain("profile=touch_portrait");
    expect(doc.cookie).toContain("__Host-pm_play_profile=touch_portrait; Path=/; Secure;");
    expect(client.postedObservations).toEqual([]);
    teardownPreviousSession(root);
  });

  it("debounces rotations and respects an explicit profile on a touch screen", async () => {
    vi.useFakeTimers();
    try {
      for (const pinned of [true,false]) {
        const {root,win} = createFakeDom();
        const profile = pinned ? "desktop_pointer" : "touch_portrait";
        const client = new FakePlayFeedClient({pages:[
          {batchId:"portrait",catalogRevision:1,nextCursor:null,cards:[makeFixtureCard(0,{deviceProfile:profile})]},
          {batchId:"landscape",catalogRevision:1,nextCursor:null,cards:[makeFixtureCard(0,{deviceProfile:"touch_landscape"})]},
        ]});
        const mountFactory = new FakePlayMountFactory(new FakePlayClock(), {autoHandshake:true,autoReveal:true});
        const url = new URL("https://play.bigsmart.cc/play" + (pinned ? "?profile=desktop_pointer" : ""));
        expect(await openPlay(root,url,{client,mountFactory})).toBe(200);
        const first = mountFactory.latestMount!;
        Object.assign(win,{innerWidth:844,innerHeight:390});
        win.dispatchEvent("resize");
        win.dispatchEvent("orientationchange");
        await vi.advanceTimersByTimeAsync(100);
        expect(client.fetchFeedCalls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(150);
        expect(first.closed).toBe(!pinned);
        expect(client.fetchFeedCalls.map(x => x.profile)).toEqual(pinned ? [profile] : [profile,"touch_landscape"]);
        teardownPreviousSession(root);
      }
    } finally { vi.useRealTimers(); }
  });

  it("retries an anonymous feed failure without starting a game or reviving stale controls", async () => {
    const { root } = createFakeDom();
    root.dataset.anonymous = "1";
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_retry", catalogRevision: 1, nextCursor: null, cards: [makeFixtureCard(0), makeFixtureCard(1)] }],
    });
    const fetch = vi.spyOn(client, "fetchFeed").mockRejectedValueOnce(new Error("offline"));
    const mountFactory = new FakePlayMountFactory(new FakePlayClock(), { autoHandshake: true, autoReveal: true });
    const options = { client, mountFactory, storage: createMemoryStorageAdapter() };
    const url = new URL("https://play.bigsmart.cc/play");
    expect(await openPlay(root, url, options)).toBe(503);
    const retry = root.findOne(el => el.tagName === "BUTTON" && el.textContent === "Retry")!;
    retry.click();
    await flushMicrotasks(30);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(mountFactory.createdMounts).toHaveLength(0);
    root.findOne(el => el.dataset.action === "play")!.click();
    await flushMicrotasks(30);
    expect(mountFactory.liveMounts.size).toBe(1);
    retry.click();
    await flushMicrotasks(10);
    expect(fetch).toHaveBeenCalledTimes(2);
    teardownPreviousSession(root);
  });

  it("opens an anonymous first page immediately when Play beats the dwell timer", async () => {
    const { root } = createFakeDom();
    root.dataset.anonymous = "1";
    const clock = new FakePlayClock();
    const cards = [makeFixtureCard(0)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_cold", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const status = await openPlay(root, new URL("https://play.bigsmart.cc/play"), {
      client,
      mountFactory,
      storage: createMemoryStorageAdapter(),
    });
    expect(status).toBe(200);
    expect(mountFactory.liveMounts.size).toBe(0);
    root.findOne((el) => el.dataset.action === "play")!.click();
    await flushMicrotasks(20);
    expect(mountFactory.liveMounts.size).toBe(1);
    await openPlay(root, new URL("https://play.bigsmart.cc/play/mount/bad!"));
  });

  it("wires openPlay cleanly for /play (200), /play/mount/{releaseId} (200), and invalid mount routes (404)", async () => {
    const { root } = createFakeDom();
    const clock = new FakePlayClock();
    const cards = [makeFixtureCard(0)];
    const client = new FakePlayFeedClient({
      pages: [{ batchId: "batch_open", catalogRevision: 1, nextCursor: null, cards }],
    });
    const mountFactory = new FakePlayMountFactory(clock, {
      autoHandshake: true,
      autoReveal: true,
    });

    const playStatus = await openPlay(root, new URL("https://play.bigsmart.cc/play"), {
      client,
      mountFactory,
      storage: createMemoryStorageAdapter(),
    });
    expect(playStatus).toBe(200);
    expect(root.findOne((el) => el.className === "voxa-play-shell")).toBeDefined();

    const mountStatus = await openPlay(
      root,
      new URL(`https://play.bigsmart.cc/play/mount/${starterManifests[0].releaseId}`),
    );
    expect(mountStatus).toBe(200);
    expect(root.className).toBe("voxa-mount-host");

    const invalidStatus = await openPlay(root, new URL("https://play.bigsmart.cc/play/mount/bad!"));
    expect(invalidStatus).toBe(404);
  });

  it("auto-recycles when unseen feed is exhausted, supports continuous Next swiping, and makes Refresh Feed always recover", async () => {
    const { win, doc, root } = createFakeDom();
    const clock = new FakePlayClock();
    const storage = createMemoryStorageAdapter();
    let passCounter = 0;
    let unseenExhausted = true;
    const allCards = [makeFixtureCard(0), makeFixtureCard(1), makeFixtureCard(2)];

    const client = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: (params) => {
        passCounter += 1;
        if (!params.includeSeen && unseenExhausted) {
          return {
            batchId: `batch_empty_${passCounter}`,
            catalogRevision: 1,
            nextCursor: null,
            cards: [],
          };
        }
        const ordered =
          params.afterProject
            ? [
                ...allCards.filter((c) => c.projectIdentity !== params.afterProject),
                ...allCards.filter((c) => c.projectIdentity === params.afterProject),
              ]
            : allCards;
        return {
          batchId: `batch_recycled_${passCounter}`,
          catalogRevision: 1,
          nextCursor: null,
          cards: ordered.map((c, idx) => ({
            ...c,
            candidateId: `cand_p${passCounter}_${idx}`,
          })),
        };
      },
    });
    const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const controller = new PlayFeedController({
      client,
      mountFactory,
      clock,
      storage,
      seenDwellMs: 100,
    });
    const view = mountPlayFeedView({ root, win, doc, controller });

    // 1. Initial load when unseen pool is empty automatically falls back ONCE to includeSeen=true instead of trapping on empty.
    expect(await controller.start()).toBe(true);
    await flushMicrotasks(12);
    expect(controller.getState().status).toBe("ready");
    expect(controller.getState().activeCard?.projectIdentity).toBe("proj_0");
    expect(client.fetchFeedCalls).toEqual([
      { profile: "touch_portrait", cursor: null },
      { profile: "touch_portrait", cursor: null, includeSeen: true },
    ]);

    // 2. Swipe through all 3 cards -> Next button stays enabled on the last card (index 2).
    const nextBtn = root.findOne((el) => el.dataset.action === "next")!;
    await controller.swipeNext("external_rail");
    await flushMicrotasks(8);
    expect(controller.getState().activeCard?.projectIdentity).toBe("proj_1");
    await controller.swipeNext("external_rail");
    await clock.advanceAndFlush(175);
    await flushMicrotasks(8);
    expect(controller.getState().activeCard?.projectIdentity).toBe("proj_2");
    expect(nextBtn.disabled).toBe(false);

    // Dwell on proj_2 so telemetry has dirty data, then click Next at end of pool -> seamlessly recycles to a DIFFERENT game!
    await clock.advanceAndFlush(150);
    nextBtn.click();
    await flushMicrotasks(20);
    await clock.advanceAndFlush(175);
    expect(controller.getState().status).toBe("ready");
    expect(controller.getState().currentIndex).toBe(0);
    expect(controller.getState().activeCard?.projectIdentity).toBe("proj_0");
    expect(controller.getState().activeCard?.projectIdentity).not.toBe("proj_2");
    expect(mountFactory.liveMounts.size).toBe(1);
    expect(client.fetchFeedCalls.at(-1)).toEqual({
      profile: "touch_portrait",
      cursor: null,
      includeSeen: true,
      afterProject: "proj_2",
    });

    // 3. Refresh Feed clears stored checkpoint, resets telemetry dedupe, and visibly rotates to a different game!
    await clock.advanceAndFlush(150);
    const activeBeforeRefresh = controller.getState().activeCard!.projectIdentity;
    expect(activeBeforeRefresh).toBe("proj_0");
    expect(await controller.refreshFeed()).toBe(true);
    await flushMicrotasks(20);
    expect(controller.getState().status).toBe("ready");
    expect(controller.getState().activeCard?.projectIdentity).not.toBe(activeBeforeRefresh);
    expect(controller.getState().activeCard?.projectIdentity).toBe("proj_1");
    expect(mountFactory.liveMounts.size).toBe(1);

    // 4. Anonymous /play poster also auto-recycles when unseen pool is exhausted instead of falling into empty state.
    const anonDom = createFakeDom();
    anonDom.root.dataset.anonymous = "1";
    const anonClient = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: (params) => ({
        batchId: params.includeSeen ? "batch_anon_recycled" : "batch_anon_empty",
        catalogRevision: 1,
        nextCursor: null,
        cards: params.includeSeen ? allCards : [],
      }),
    });
    const anonMounts = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const anonStatus = await openPlay(anonDom.root, new URL("https://play.bigsmart.cc/play"), {
      client: anonClient,
      mountFactory: anonMounts,
      storage: createMemoryStorageAdapter(),
    });
    expect(anonStatus).toBe(200);
    expect(anonMounts.liveMounts.size).toBe(0);
    expect(anonDom.root.findOne((el) => el.dataset.action === "next")!.disabled).toBe(false);
    expect(anonClient.fetchFeedCalls).toEqual([
      { profile: "touch_portrait", cursor: null },
      { profile: "touch_portrait", cursor: null, includeSeen: true },
    ]);
    teardownPreviousSession(anonDom.root);

    unseenExhausted = false;
    view.destroy();
    controller.destroy();
  });

  it("cleanly renders empty state for a 0-game catalog and caps recycling for a 1-game catalog without infinite loops", async () => {
    const { win, doc, root } = createFakeDom();
    const clock = new FakePlayClock();

    // Case A: 0 eligible games in total -> strictly 2 requests (unseen + 1 includeSeen fallback), then empty sheet.
    const emptyClient = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: () => ({ batchId: "batch_zero", catalogRevision: 1, nextCursor: null, cards: [] }),
    });
    const emptyMounts = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const emptyController = new PlayFeedController({
      client: emptyClient,
      mountFactory: emptyMounts,
      clock,
      storage: createMemoryStorageAdapter(),
    });
    const emptyView = mountPlayFeedView({ root, win, doc, controller: emptyController });

    expect(await emptyController.start()).toBe(true);
    await flushMicrotasks(12);
    expect(emptyController.getState().status).toBe("empty");
    expect(emptyController.getState().canRecycle).toBe(false);
    expect(emptyClient.fetchFeedCalls).toHaveLength(2);
    expect(root.findOne((el) => el.className === "voxa-play-sheet")!.hidden).toBe(false);
    expect(root.findOne((el) => el.dataset.action === "next")!.disabled).toBe(true);
    expect(await emptyController.swipeNext("external_rail")).toBe(false);
    expect(emptyClient.fetchFeedCalls).toHaveLength(2);

    emptyView.destroy();
    emptyController.destroy();

    // Case B: 1 eligible game in total -> swiping Next tries recycle ONCE, detects only the same card exists, then stops cleanly.
    const singleCard = makeFixtureCard(0);
    const singleClient = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: (params) => ({
        batchId: params.includeSeen ? "batch_single_recycle" : "batch_single",
        catalogRevision: 1,
        nextCursor: null,
        cards: [singleCard],
      }),
    });
    const singleMounts = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const singleController = new PlayFeedController({
      client: singleClient,
      mountFactory: singleMounts,
      clock,
      storage: createMemoryStorageAdapter(),
    });
    const singleDom = createFakeDom();
    const singleView = mountPlayFeedView({
      root: singleDom.root,
      win: singleDom.win,
      doc: singleDom.doc,
      controller: singleController,
    });

    expect(await singleController.start()).toBe(true);
    await flushMicrotasks(12);
    expect(singleClient.fetchFeedCalls).toHaveLength(1);
    expect(await singleController.swipeNext("external_rail")).toBe(false);
    expect(singleClient.fetchFeedCalls).toHaveLength(2);
    expect(singleController.getState().canRecycle).toBe(false);
    expect(singleDom.root.findOne((el) => el.dataset.action === "next")!.disabled).toBe(true);
    // Subsequent swipe attempts make 0 extra network requests.
    expect(await singleController.swipeNext("external_rail")).toBe(false);
    expect(singleClient.fetchFeedCalls).toHaveLength(2);

    singleView.destroy();
    singleController.destroy();
  });

  it("advances past empty cursor windows in unseen and recycled passes (65-item skip) and recovers from expired 400 cursors", async () => {
    const clock = new FakePlayClock();
    const cUnseen = await makeSignedCursor("skip_unseen", 64);
    const cRecycled = await makeSignedCursor("skip_recycled", 64);
    const card65 = makeFixtureCard(64);

    // 1. 65-item skip: first 64 incompatible, #65 compatible & already seen -> finds #65 via recycled page 2!
    const skipClient = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: (params) => {
        if (!params.includeSeen) {
          return params.cursor === null
            ? { batchId: "batch_skip", catalogRevision: 1, nextCursor: cUnseen, cards: [] }
            : { batchId: "batch_skip", catalogRevision: 1, nextCursor: null, cards: [] };
        }
        return params.cursor === null
          ? { batchId: "batch_skip", catalogRevision: 1, nextCursor: cRecycled, cards: [] }
          : { batchId: "batch_skip", catalogRevision: 1, nextCursor: null, cards: [card65] };
      },
    });
    const skipMounts = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const skipController = new PlayFeedController({
      client: skipClient,
      mountFactory: skipMounts,
      clock,
      storage: createMemoryStorageAdapter(),
    });
    expect(await skipController.start()).toBe(true);
    await flushMicrotasks(12);
    expect(skipController.getState().status).toBe("ready");
    expect(skipController.getState().activeCard?.releaseId).toBe(card65.releaseId);
    expect(skipClient.fetchFeedCalls).toHaveLength(4);
    skipController.destroy();

    // 2. Expired 400 cursor on 9-item feed recovers cleanly to card #9; transient 500 stays retryable!
    const cards9 = Array.from({ length: 9 }, (_, i) => makeFixtureCard(i));
    const expiredCursor = await makeSignedCursor("exp8", 8);
    const freshCursor = await makeSignedCursor("fresh8", 8);
    let fail500Once = true;
    const expClient = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: (params) => {
        if (params.cursor === expiredCursor) {
          if (fail500Once) {
            fail500Once = false;
            throw Object.assign(new Error("Play feed unavailable (500)"), { status: 500 });
          }
          throw Object.assign(new Error("Play feed unavailable (400)"), { status: 400 });
        }
        if (params.cursor === freshCursor) {
          return { batchId: "batch_fresh", catalogRevision: 1, nextCursor: null, cards: [cards9[8]!] };
        }
        // First initial call returns batch_old [0..7] + expiredCursor; fresh recovery returns batch_fresh [0..7] + freshCursor.
        const isFirstCall = expClient.fetchFeedCalls.length === 1;
        return {
          batchId: isFirstCall ? "batch_old" : "batch_fresh",
          catalogRevision: 1,
          nextCursor: isFirstCall ? expiredCursor : freshCursor,
          cards: cards9.slice(0, 8),
        };
      },
    });
    const expMounts = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const expController = new PlayFeedController({
      client: expClient,
      mountFactory: expMounts,
      clock,
      initialNetworkHealth: { hidden: true },
      storage: createMemoryStorageAdapter(),
    });
    expect(await expController.start()).toBe(true);
    await flushMicrotasks(8);
    // Swipe through cards 0..7 with speculative prefetch paused so we can deterministically assert 500 vs 400 recovery.
    for (let i = 0; i < 7; i += 1) {
      await expController.swipeNext("external_rail");
    }
    expController.updateNetworkHealth({ hidden: false });
    expect(expController.getState().currentIndex).toBe(7);

    // Transient 500 fails once without discarding the cursor.
    expect(await expController.fetchNextPage()).toBe(false);
    expect(expController.getState().hasMore).toBe(true);
    expect(expController.getState().nextCursor).toBe(expiredCursor);

    // Next attempt hits 400 expired cursor -> clears stale cursor, recovers via fresh start, and advances to card #9!
    expect(await expController.swipeNext("external_rail")).toBe(true);
    await clock.advanceAndFlush(175);
    await flushMicrotasks(12);
    expect(expController.getState().currentIndex).toBe(8);
    expect(expController.getState().activeCard?.releaseId).toBe(cards9[8]!.releaseId);
    expect(expMounts.latestMount!.mountUrl).toContain("batchId=batch_fresh");
    expController.destroy();
  });

  it("rotates past current project on unseen refreshFeed, preserves monotonic seq across passes/reloads, and keeps anonymous multi-page resolution mount-free", async () => {
    const clock = new FakePlayClock();
    const storage = createMemoryStorageAdapter();
    const cards2 = [makeFixtureCard(0), makeFixtureCard(1)];
    let passNum = 0;

    // 1. Two unseen games: refreshFeed() rotates A -> B instead of returning A -> A, and seq increments monotonically!
    const client = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: () => {
        passNum += 1;
        return {
          batchId: `batch_mono_${passNum}`,
          catalogRevision: 1,
          nextCursor: null,
          cards: cards2.map((c, idx) => ({ ...c, candidateId: `cand_m${passNum}_${idx}` })),
        };
      },
    });
    const mountFactory = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const controller = new PlayFeedController({
      client,
      mountFactory,
      clock,
      storage,
      sessionId: "sess_mono",
      seenDwellMs: 100,
    });
    await controller.start();
    await flushMicrotasks(10);
    expect(controller.getState().activeCard?.projectIdentity).toBe("proj_0");

    // Pass 1: impression only (seq=1, activeMs=0).
    await clock.advanceAndFlush(150);
    await controller.flushTelemetry();

    // Refresh while both games are still unseen -> visibly advances A -> B!
    expect(await controller.refreshFeed()).toBe(true);
    await flushMicrotasks(10);
    expect(controller.getState().activeCard?.projectIdentity).toBe("proj_1");

    // Swipe to proj_0 on pass 2 and actively play for 5s -> MUST emit seq=2, activeMs=5000 (not reset to seq=1)!
    await controller.swipeNext("external_rail");
    await clock.advanceAndFlush(175);
    await flushMicrotasks(10);
    expect(controller.getState().activeCard?.projectIdentity).toBe("proj_0");
    controller.enterPlay();
    await clock.advanceAndFlush(5_000);
    await controller.flushTelemetry();

    const proj0Obs = client.postedObservations
      .flatMap((b) => b.observations)
      .filter((o) => o.projectIdentity === "proj_0");
    expect(proj0Obs.map((o) => ({ seq: o.seq, activeMs: o.activeMs }))).toEqual([
      { seq: 1, activeMs: 0 },
      { seq: 2, activeMs: 5_000 },
    ]);
    controller.destroy();

    // Simulated reload sharing storage + same (sessionId, deviceProfile) continues at seq=3!
    const reloadedController = new PlayFeedController({
      client,
      mountFactory,
      clock,
      storage,
      sessionId: "sess_mono",
      seenDwellMs: 100,
    });
    await reloadedController.start({ resumeFromStorage: false });
    await flushMicrotasks(10);
    reloadedController.enterPlay();
    await clock.advanceAndFlush(6_000);
    await reloadedController.flushTelemetry();
    const afterReloadObs = client.postedObservations
      .flatMap((b) => b.observations)
      .filter((o) => o.projectIdentity === "proj_0");
    expect(afterReloadObs.at(-1)).toMatchObject({ seq: 3, activeMs: 6_000 });
    reloadedController.destroy();

    // 2. Anonymous multi-page empty-cursor fetch keeps 0 mounts until Play is explicitly clicked!
    const anonDom = createFakeDom();
    anonDom.root.dataset.anonymous = "1";
    const cNext = await makeSignedCursor("anon_page2", 64);
    const anonClient = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: (params) =>
        params.cursor === null
          ? { batchId: "batch_anon_mp", catalogRevision: 1, nextCursor: cNext, cards: [] }
          : { batchId: "batch_anon_mp", catalogRevision: 1, nextCursor: null, cards: [cards2[0]!] },
    });
    const anonMounts = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    expect(
      await openPlay(anonDom.root, new URL("https://play.bigsmart.cc/play"), {
        client: anonClient,
        mountFactory: anonMounts,
        storage: createMemoryStorageAdapter(),
      }),
    ).toBe(200);
    expect(anonMounts.createdMounts).toHaveLength(0);
    expect(anonMounts.liveMounts.size).toBe(0);
    expect(anonDom.root.findOne((el) => el.className === "voxa-play-title")!.textContent).toBe("Game 1");
    teardownPreviousSession(anonDom.root);
  });

  it("discards stale async recycle responses when user enters Play and never blocks Next on hanging observation posts", async () => {
    const clock = new FakePlayClock();
    const cards = [makeFixtureCard(0), makeFixtureCard(1)];
    let resolvePendingRecycle: ((page: { batchId: string; catalogRevision: number; nextCursor: null; cards: typeof cards }) => void) | null = null;
    let recycleAttempts = 0;

    // 1. Async recycle race: swipeNext on last card B starts recycle; user clicks Play before response arrives -> response discarded!
    const raceClient = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: (params) => {
        if (!params.includeSeen) {
          return { batchId: "batch_race_1", catalogRevision: 1, nextCursor: null, cards };
        }
        recycleAttempts += 1;
        return new Promise((resolve) => {
          resolvePendingRecycle = resolve;
        });
      },
    });
    const raceMounts = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const raceController = new PlayFeedController({
      client: raceClient,
      mountFactory: raceMounts,
      clock,
      storage: createMemoryStorageAdapter(),
    });
    await raceController.start();
    await flushMicrotasks(8);
    await raceController.swipeNext("external_rail");
    await clock.advanceAndFlush(175);
    await flushMicrotasks(8);
    expect(raceController.getState().activeCard?.projectIdentity).toBe("proj_1");

    // Start async recycle at end of pool, then immediately enter Play on card B before response arrives.
    const recyclePromise = raceController.swipeNext("gesture");
    await flushMicrotasks(4);
    expect(recycleAttempts).toBe(1);
    expect(raceController.enterPlay()).toBe(true);
    expect(raceController.getState().mode).toBe("play");
    expect(raceController.getState().phase).toBe("playing");

    resolvePendingRecycle!({
      batchId: "batch_race_2",
      catalogRevision: 1,
      nextCursor: null,
      cards: cards.map((c, idx) => ({ ...c, candidateId: `cand_race2_${idx}` })),
    });
    expect(await recyclePromise).toBe(false);
    await flushMicrotasks(8);
    expect(raceController.getState().activeCard?.projectIdentity).toBe("proj_1");
    expect(raceController.getState().mode).toBe("play");
    expect(raceController.getState().phase).toBe("playing");
    expect(raceController.getState().loadingNextPage).toBe(false);
    raceController.destroy();

    // 2. Hanging /observations POST MUST NOT block Next recycling or subsequent Next clicks!
    let passCount = 0;
    const hangingClient = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: (params) => {
        passCount += 1;
        const ordered = params.afterProject
          ? [
              ...cards.filter((c) => c.projectIdentity !== params.afterProject),
              ...cards.filter((c) => c.projectIdentity === params.afterProject),
            ]
          : cards;
        return {
          batchId: `batch_hang_${passCount}`,
          catalogRevision: 1,
          nextCursor: null,
          cards: ordered.map((c, idx) => ({ ...c, candidateId: `cand_h${passCount}_${idx}` })),
        };
      },
      onPostObservations: () => new Promise<void>(() => {
        // Intentionally never resolves (simulating a 60s stalled network POST).
      }),
    });
    const hangMounts = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const hangController = new PlayFeedController({
      client: hangingClient,
      mountFactory: hangMounts,
      clock,
      storage: createMemoryStorageAdapter(),
      seenDwellMs: 50,
    });
    await hangController.start();
    await flushMicrotasks(8);
    await hangController.swipeNext("external_rail");
    await flushMicrotasks(8);
    expect(hangController.getState().activeCard?.projectIdentity).toBe("proj_1");
    await clock.advanceAndFlush(100);

    // First Next triggers recycle with dirty telemetry + hanging POST -> resolves immediately to proj_0!
    expect(await hangController.swipeNext("external_rail")).toBe(true);
    await flushMicrotasks(8);
    expect(hangController.getState().activeCard?.projectIdentity).toBe("proj_0");

    // Second Next immediately advances to proj_1 without stalling!
    expect(await hangController.swipeNext("external_rail")).toBe(true);
    await flushMicrotasks(8);
    expect(hangController.getState().activeCard?.projectIdentity).toBe("proj_1");
    hangController.destroy();
  });

  it("aborts swipeNext when user enters Play during a delayed ordinary empty tail fetch, and honors server seqFloor in a fresh tab with empty storage", async () => {
    const clock = new FakePlayClock();

    // 1. Delayed ordinary empty tail page + click Play during wait (for BOTH gesture and external_rail!).
    const tailCursor = await makeSignedCursor("tail8", 8);
    const cards8 = Array.from({ length: 8 }, (_, i) => makeFixtureCard(i));
    for (const source of ["gesture", "external_rail"] as const) {
      let resolveTail: ((page: { batchId: string; catalogRevision: number; nextCursor: null; cards: never[] }) => void) | null = null;
      const tailClient = new FakePlayFeedClient({
        pages: [],
        onFetchFeed: (params) => {
          if (params.includeSeen) {
            return {
              batchId: "batch_tail_recycle",
              catalogRevision: 1,
              nextCursor: null,
              cards: cards8.map((c, idx) => ({ ...c, candidateId: `cand_tr_${idx}` })),
            };
          }
          if (params.cursor === tailCursor) {
            return new Promise((resolve) => {
              resolveTail = resolve;
            });
          }
          return {
            batchId: "batch_tail8",
            catalogRevision: 1,
            nextCursor: tailCursor,
            cards: cards8,
          };
        },
      });
      const tailMounts = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
      const tailController = new PlayFeedController({
        client: tailClient,
        mountFactory: tailMounts,
        clock,
        initialNetworkHealth: { hidden: true },
        storage: createMemoryStorageAdapter(),
      });
      await tailController.start();
      await flushMicrotasks(8);
      for (let i = 0; i < 7; i += 1) {
        await tailController.swipeNext("external_rail");
      }
      await clock.advanceAndFlush(175);
      tailController.updateNetworkHealth({ hidden: false });
      expect(tailController.getState().activeCard?.projectIdentity).toBe("proj_7");

      // Trigger swipeNext on card #8 -> awaits delayed ordinary empty tail page; user clicks Play during wait!
      const pendingAdvance = tailController.swipeNext(source);
      await flushMicrotasks(4);
      expect(resolveTail).not.toBeNull();
      expect(tailController.enterPlay()).toBe(true);
      expect(tailController.getState().mode).toBe("play");
      expect(tailController.getState().phase).toBe("playing");

      resolveTail!({ batchId: "batch_tail8", catalogRevision: 1, nextCursor: null, cards: [] });
      expect(await pendingAdvance).toBe(false);
      await flushMicrotasks(8);
      expect(tailController.getState().activeCard?.projectIdentity).toBe("proj_7");
      expect(tailController.getState().mode).toBe("play");
      expect(tailController.getState().phase).toBe("playing");
      expect(tailClient.fetchFeedCalls.some((c) => c.includeSeen)).toBe(false);
      tailController.destroy();
    }

    // 2. Fresh tab with empty storage + same cookie: server seqFloor advances emitted seq above prior impression!
    const freshTabClient = new FakePlayFeedClient({
      pages: [],
      onFetchFeed: (params) => {
        if (!params.includeSeen) {
          return { batchId: "batch_fresh_empty", catalogRevision: 1, nextCursor: null, cards: [] };
        }
        return {
          batchId: "batch_fresh_recycled",
          catalogRevision: 1,
          nextCursor: null,
          cards: [makeFixtureCard(0, { seqFloor: 1 }), makeFixtureCard(1, { seqFloor: 1 })],
        };
      },
    });
    const freshTabMounts = new FakePlayMountFactory(clock, { autoHandshake: true, autoReveal: true });
    const freshTabController = new PlayFeedController({
      client: freshTabClient,
      mountFactory: freshTabMounts,
      clock,
      storage: createMemoryStorageAdapter(),
      sessionId: "same_cookie_session",
    });
    await freshTabController.start();
    await flushMicrotasks(8);
    freshTabController.enterPlay();
    await clock.advanceAndFlush(5_000);
    await freshTabController.flushTelemetry();

    const freshObs = freshTabClient.postedObservations.flatMap((b) => b.observations);
    expect(freshObs).toHaveLength(1);
    expect(freshObs[0]).toMatchObject({ projectIdentity: "proj_0", seq: 2, activeMs: 5_000, seen: true });
    freshTabController.destroy();
  });
});
