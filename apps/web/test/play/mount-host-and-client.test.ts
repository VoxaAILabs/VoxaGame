import { describe, expect, it, vi } from "vitest";
import { buildSandboxOrigin, WEB_STUDIO_ROUTES } from "@pressmake/cloud-contract";
import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import {
  computeCardFraming,
  createBrowserIframeMountFactory,
  createHttpPlayFeedClient,
  createMountHostRelay,
  createPlayChallenge,
  createPlayMountConfig,
  detectDeviceProfile,
  openPlay,
  PLAY_GAME_HANDSHAKE_EVENT,
  PLAY_MOUNT_ACK_EVENT,
  PLAY_MOUNT_DESTROY_EVENT,
  PLAY_MOUNT_INIT_EVENT,
  PlayEnvelopeSession,
  type MountHostRelayPort,
} from "../../src/play/index.js";
import { makeFixtureCard, makeFixtureDeclarations } from "./fake-play-harness.js";

function createPairedPorts(): {
  readonly port1: MountHostRelayPort;
  readonly port2: MountHostRelayPort;
  readonly isClosed: () => { port1: boolean; port2: boolean };
} {
  let closed1 = false;
  let closed2 = false;
  const port1: MountHostRelayPort = {
    onmessage: null,
    postMessage(data: unknown) {
      if (closed1 || closed2) return;
      port2.onmessage?.({ data } as MessageEvent);
    },
    close() {
      closed1 = true;
      port1.onmessage = null;
    },
  };
  const port2: MountHostRelayPort = {
    onmessage: null,
    postMessage(data: unknown) {
      if (closed1 || closed2) return;
      port1.onmessage?.({ data } as MessageEvent);
    },
    close() {
      closed2 = true;
      port2.onmessage = null;
    },
  };
  return {
    port1,
    port2,
    isClosed: () => ({ port1: closed1, port2: closed2 }),
  };
}

describe("Mount host relay (/play/mount/{releaseId}), HTTP client bounds, device profile, and openPlay guard", () => {
  it("enforces exact portal/sandbox origins, validates relayed envelopes, and cleans up all ports on dispose", () => {
    const portalOrigin = "https://play.bigsmart.cc";
    const releaseId = starterManifests[0].releaseId;
    const sandboxOrigin = buildSandboxOrigin(releaseId);

    const parentPostMessages: Array<{ readonly data: unknown; readonly targetOrigin: string }> = [];
    const gamePostMessages: Array<{
      readonly data: unknown;
      readonly targetOrigin: string;
      readonly ports: unknown[];
    }> = [];
    const parentWindow = {
      postMessage(data: unknown, targetOrigin: string) {
        parentPostMessages.push({ data, targetOrigin });
      },
    };
    const gameWindow = {
      postMessage(data: unknown, targetOrigin: string, transfer?: Transferable[]) {
        gamePostMessages.push({ data, targetOrigin, ports: [...(transfer ?? [])] });
      },
    };

    const loadHolder: { fire: (() => void) | null } = { fire: null };
    let gameFrameDestroyed = false;
    let gameChannelPair: ReturnType<typeof createPairedPorts> | null = null;

    const relay = createMountHostRelay({
      releaseId,
      portalOrigin,
      parentWindow,
      createMessageChannel: () => {
        gameChannelPair = createPairedPorts();
        return { port1: gameChannelPair.port1, port2: gameChannelPair.port2 };
      },
      createGameFrame: () => ({
        contentWindow: gameWindow,
        sandboxOrigin,
        onLoad(cb) {
          loadHolder.fire = cb;
          return () => {
            loadHolder.fire = null;
          };
        },
        destroy() {
          gameFrameDestroyed = true;
        },
      }),
    });

    const identity = {
      releaseId,
      artifactDigest: starterManifests[0].artifactDigest,
      mountId: "mount_1",
      generation: 1,
    };
    const challenge = createPlayChallenge();
    const config = createPlayMountConfig(identity, challenge);
    const parentChannel = createPairedPorts();

    // 1. Reject wrong origin, wrong source window, or mismatched releaseId
    expect(
      relay.handleWindowMessage({
        origin: "https://evil.example",
        source: parentWindow as unknown as MessageEventSource,
        data: {
          kind: PLAY_MOUNT_INIT_EVENT,
          config,
          entryPath: "index.html",
          title: "Dash",
          sandboxOrigin,
        },
        ports: [parentChannel.port2 as unknown as MessagePort],
      }),
    ).toBe(false);

    expect(
      relay.handleWindowMessage({
        origin: portalOrigin,
        source: {} as MessageEventSource,
        data: {
          kind: PLAY_MOUNT_INIT_EVENT,
          config,
          entryPath: "index.html",
          title: "Dash",
          sandboxOrigin,
        },
        ports: [parentChannel.port2 as unknown as MessagePort],
      }),
    ).toBe(false);

    expect(
      relay.handleWindowMessage({
        origin: portalOrigin,
        source: parentWindow as unknown as MessageEventSource,
        data: {
          kind: PLAY_MOUNT_INIT_EVENT,
          config,
          entryPath: "index.html",
          title: "Dash",
          sandboxOrigin: "https://g-other0000001.bigsmart.cc",
        },
        ports: [parentChannel.port2 as unknown as MessagePort],
      }),
    ).toBe(false);

    // 2. Accept exact same-origin mount-init from parentWindow
    expect(
      relay.handleWindowMessage({
        origin: portalOrigin,
        source: parentWindow as unknown as MessageEventSource,
        data: {
          kind: PLAY_MOUNT_INIT_EVENT,
          config,
          entryPath: "index.html",
          title: "Dash",
          sandboxOrigin,
        },
        ports: [parentChannel.port2 as unknown as MessagePort],
      }),
    ).toBe(true);

    expect(parentPostMessages).toHaveLength(1);
    expect(parentPostMessages[0]!.targetOrigin).toBe(portalOrigin);
    expect((parentPostMessages[0]!.data as { kind: string }).kind).toBe(PLAY_MOUNT_ACK_EVENT);

    // 3. Game iframe load triggers exact-origin handshake transfer to g-{releaseId}.bigsmart.cc
    loadHolder.fire?.();
    expect(gamePostMessages).toHaveLength(1);
    expect(gamePostMessages[0]!.targetOrigin).toBe(sandboxOrigin);
    expect((gamePostMessages[0]!.data as { kind: string }).kind).toBe(PLAY_GAME_HANDSHAKE_EVENT);
    expect(gamePostMessages[0]!.ports).toHaveLength(1);

    const parentReceived: unknown[] = [];
    const gameReceived: unknown[] = [];
    parentChannel.port1.onmessage = (e) => parentReceived.push(e.data);
    gameChannelPair!.port2.onmessage = (e) => gameReceived.push(e.data);

    const gameSession = new PlayEnvelopeSession(identity, challenge);
    const parentSession = new PlayEnvelopeSession(identity, challenge);

    // 4. Valid game -> parent HELLO relays cleanly; wrong challenge or stale seq is dropped!
    const validHello = gameSession.createOutbound("HELLO", {
      challenge,
      declarations: makeFixtureDeclarations(),
    });
    gameChannelPair!.port2.postMessage(validHello);
    expect(parentReceived).toHaveLength(1);

    // Duplicate/stale seq is dropped
    gameChannelPair!.port2.postMessage(validHello);
    expect(parentReceived).toHaveLength(1);

    // Valid parent -> game SET_MUTED relays cleanly
    const muteCmd = parentSession.createOutbound("SET_MUTED", { muted: true });
    parentChannel.port1.postMessage(muteCmd);
    expect(gameReceived).toHaveLength(1);

    // 5. Explicit mount-destroy tears down iframe and closes all ports
    expect(
      relay.handleWindowMessage({
        origin: portalOrigin,
        source: parentWindow as unknown as MessageEventSource,
        data: {
          kind: PLAY_MOUNT_DESTROY_EVENT,
          mountId: identity.mountId,
          generation: identity.generation,
          reason: "swipe_commit",
        },
        ports: [],
      }),
    ).toBe(true);

    expect(gameFrameDestroyed).toBe(true);
    expect(gameChannelPair!.isClosed().port1).toBe(true);
    expect(parentChannel.isClosed().port2).toBe(true);
    expect(relay.activeIdentity).toBeNull();

    relay.destroy();
  });

  it("enforces runtime prewarm URL prefix & byte bounds in HttpPlayFeedClient and detects device profiles", async () => {
    expect(
      detectDeviceProfile({ width: 390, height: 844, coarsePointer: true, maxTouchPoints: 5 }),
    ).toBe("touch_portrait");
    expect(
      detectDeviceProfile({ width: 844, height: 390, coarsePointer: true, maxTouchPoints: 5 }),
    ).toBe("touch_landscape");
    expect(
      detectDeviceProfile({ width: 1440, height: 900, coarsePointer: false, maxTouchPoints: 0 }),
    ).toBe("desktop_pointer");

    expect(detectDeviceProfile({width: 1280,height: 720,coarsePointer: false,finePointer: true,
      hover: true,maxTouchPoints: 10})).toBe("desktop_pointer");
    expect(detectDeviceProfile({width: 720,height: 1280,coarsePointer: false,finePointer: false,
      hover: false,maxTouchPoints: 2})).toBe("touch_portrait");
    const framing = computeCardFraming(starterManifests[0]);
    expect(framing.objectPosition).toBe("50% 50%");
    expect(framing.fit).toBe("contain");

    const fetchedUrls: string[] = [];
    const client = createHttpPlayFeedClient({
      origins: { portalOrigin: "https://play.bigsmart.cc" },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes("/api/v1/play/feed")) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                batchId: "batch_http",
                catalogRevision: 1,
                nextCursor: null,
                cards: [makeFixtureCard(0)],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes(`${WEB_STUDIO_ROUTES.runtimePrefix}oversized`)) {
          return new Response(new Uint8Array(600 * 1024), {
            status: 200,
            headers: { "content-length": String(600 * 1024) },
          });
        }
        if (url.includes(WEB_STUDIO_ROUTES.runtimePrefix)) {
          return new Response(new Uint8Array(64 * 1024), {
            status: 200,
            headers: { "content-length": String(64 * 1024) },
          });
        }
        return new Response(JSON.stringify({ ok: true, data: { liked: true, likeCount: 5 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    const controller = new AbortController();
    const page = await client.fetchFeed({
      profile: "touch_portrait",
      cursor: null,
      signal: controller.signal,
    });
    expect(page.cards).toHaveLength(1);
    expect(fetchedUrls[0]).not.toContain("includeSeen=");
    expect(fetchedUrls[0]).not.toContain("afterProject=");

    await client.fetchFeed({
      profile: "touch_portrait",
      cursor: null,
      includeSeen: true,
      afterProject: "proj_0",
      signal: controller.signal,
    });
    expect(fetchedUrls[1]).toContain("includeSeen=1");
    expect(fetchedUrls[1]).toContain("afterProject=proj_0");

    // Rejects arbitrary external URLs or non-/_runtime/ paths for runtime prewarm
    expect(
      await client.prewarmRuntime!(
        "https://evil.example/runtime.js",
        384 * 1024,
        controller.signal,
      ),
    ).toBe(0);
    expect(
      await client.prewarmRuntime!(
        "https://play.bigsmart.cc/not-runtime/a.js",
        384 * 1024,
        controller.signal,
      ),
    ).toBe(0);

    // Rejects oversized runtime exceeding 384 KiB budget
    expect(
      await client.prewarmRuntime!(
        `https://play.bigsmart.cc${WEB_STUDIO_ROUTES.runtimePrefix}oversized/runtime.js`,
        384 * 1024,
        controller.signal,
      ),
    ).toBe(0);

    // Accepts bounded approved runtime within 384 KiB budget
    expect(
      await client.prewarmRuntime!(
        `https://play.bigsmart.cc${WEB_STUDIO_ROUTES.runtimePrefix}${"a".repeat(64)}/runtime.js`,
        384 * 1024,
        controller.signal,
      ),
    ).toBe(64 * 1024);

    const like = await client.toggleLike!(starterManifests[0].releaseId, true, controller.signal);
    expect(like).toEqual({ liked: true, likeCount: 5 });

    // Confirm untrusted URLs were never fetched at all
    expect(fetchedUrls.some((u) => u.includes("evil.example"))).toBe(false);
  });

  it.each(["ready", "error", "no relay"])("accepts only the bound outer acknowledgement (%s)", async status => {
    vi.useFakeTimers();
    const win = new EventTarget();
    const portalOrigin = "https://play.bigsmart.cc";
    const card = makeFixtureCard(0);
    const identity = { releaseId: card.releaseId, artifactDigest: card.artifactDigest, generation: 2, mountId: "current" };
    const config = createPlayMountConfig(identity);
    const frame = Object.assign(new EventTarget(), {
      dataset: {}, setAttribute: vi.fn(), remove: vi.fn(), contentWindow: {postMessage: vi.fn()},
    });
    const factory = createBrowserIframeMountFactory({
      portalOrigin, win: win as unknown as Window, doc: {createElement: () => frame} as unknown as Document,
      stageElement: {replaceChildren: vi.fn()} as unknown as HTMLElement,
    });
    const handle = await factory.createMount({
      card, identity, config, signal: new AbortController().signal, framing: computeCardFraming(null),
      mountUrl: WEB_STUDIO_ROUTES.mountPrefix + card.releaseId, sandboxOrigin: buildSandboxOrigin(card.releaseId),
    });
    const fail = vi.fn();
    handle.onTransportError(fail);
    const ack = (override = {}, source = frame.contentWindow, origin = portalOrigin) => {
      const data = {kind: PLAY_MOUNT_ACK_EVENT, ...identity, status:"error", challenge:config.challenge, ...override};
      win.dispatchEvent(Object.assign(new Event("message"), {source, origin, ports:[], data}));
    };
    try {
      ack({}, {postMessage:vi.fn()});
      ack({}, frame.contentWindow, "https://example.org");
      ack({challenge:"other"});
      ack({generation:1});
      ack({mountId:"other"});
      ack({artifactDigest:"f".repeat(64)});
      ack({releaseId:"other"});
      expect(fail).not.toHaveBeenCalled();
      if (status !== "no relay") ack({status});
      if (status === "error") expect(fail).toHaveBeenCalledWith(expect.objectContaining({code:"MOUNT_UNAVAILABLE"}));
      else {
        frame.dispatchEvent(new Event("load"));
        vi.advanceTimersByTime(8000);
        expect(fail).toHaveBeenCalledTimes(status === "ready" ? 0 : 1);
      }
    } finally {
      handle.hardDestroy("destroy");
      vi.useRealTimers();
    }
  });

  it("fails closed with 503 when openPlay is invoked without a DOM host", async () => {
    const bareRoot = { textContent: "" } as HTMLElement;
    const status = await openPlay(bareRoot, new URL("https://play.bigsmart.cc/play"));
    expect(status).toBe(503);
    expect(bareRoot.textContent).toMatch(/unavailable/i);
  });
});
