import {
  buildGameIframeAttributes,
  buildSandboxOrigin,
  isValidReleaseId,
  normalizeCloudOriginConfig,
  type CloudOriginConfigInput,
  type NormalizedCloudOriginConfig,
  type PlayMountConfig,
} from "@pressmake/cloud-contract";
import {
  acceptsPlayMessage,
  PlayReleaseIdSchema,
  VoxaPlayEnvelopeSchema,
  type VoxaPlayEnvelope,
} from "@pressmake/protocol/play";
import {
  isPlayMountAckMessage,
  matchesMountIdentity,
  isPlayMountDestroyMessage,
  isPlayMountInitMessage,
  PLAY_GAME_HANDSHAKE_EVENT,
  PLAY_MOUNT_ACK_EVENT,
  PLAY_MOUNT_DESTROY_EVENT,
  verifyWindowMessageOrigin,
  type PlayGameHandshakeMessage,
  type PlayMountAckMessage,
  type PlayMountDestroyMessage,
  type PlayMountInitMessage,
} from "./protocol-channel.js";
import type {
  PlayMountCreateParams,
  PlayMountFactory,
  PlayMountHandle,
  PlayMountTransportError,
  PlayReleaseMountIdentity,
  PlayTerminationCause,
} from "./types.js";

export interface MountHostRelayPort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close(): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

export interface MountHostGameWindowLike {
  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void;
}

export interface MountHostParentWindowLike {
  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void;
}

export interface MountHostGameFrameHandle {
  readonly contentWindow: MountHostGameWindowLike | null;
  readonly sandboxOrigin: string;
  onLoad(callback: () => void): () => void;
  destroy(): void;
}

export interface MountHostRelayDeps {
  readonly releaseId: string;
  readonly portalOrigin: string;
  readonly parentWindow: MountHostParentWindowLike;
  readonly origins?: CloudOriginConfigInput | NormalizedCloudOriginConfig;
  readonly createMessageChannel: () => { port1: MountHostRelayPort; port2: MountHostRelayPort };
  readonly createGameFrame: (params: {
    readonly releaseId: string;
    readonly title: string;
    readonly entryPath: string;
    readonly sandboxOrigin: string;
  }) => MountHostGameFrameHandle;
}

export interface MountHostRelayController {
  handleWindowMessage(event: Pick<MessageEvent, "origin" | "source" | "data" | "ports">): boolean;
  destroy(reason?: string): void;
  readonly activeIdentity: PlayReleaseMountIdentity | null;
  readonly destroyed: boolean;
}

/**
 * Pure relay controller for the same-origin `/play/mount/{releaseId}` host document.
 * Enforces exact portal parent origin + exact single-release sandbox origin, validates
 * every relayed VoxaPlayEnvelope against the active mount identity and monotonic sequence,
 * and guarantees hard iframe/port disposal on destroy.
 */
export function createMountHostRelay(deps: MountHostRelayDeps): MountHostRelayController {
  if (!isValidReleaseId(deps.releaseId) || !PlayReleaseIdSchema.safeParse(deps.releaseId).success) {
    throw new Error(`Invalid mount releaseId: ${deps.releaseId}`);
  }
  const origins = normalizeCloudOriginConfig(deps.origins);
  const expectedSandboxOrigin = buildSandboxOrigin(deps.releaseId, origins);

  let activeIdentity: PlayReleaseMountIdentity | null = null;
  let activeConfig: PlayMountConfig | null = null;
  let parentPort: MountHostRelayPort | null = null;
  let hostGamePort: MountHostRelayPort | null = null;
  let pendingGamePort: MountHostRelayPort | null = null;
  let gameFrame: MountHostGameFrameHandle | null = null;
  let unbindLoad: (() => void) | null = null;
  let handshakeDispatched = false;
  let lastParentSeq = 0;
  let lastGameSeq = 0;
  let destroyed = false;

  const cleanupCurrentGame = () => {
    if (unbindLoad) {
      unbindLoad();
      unbindLoad = null;
    }
    if (hostGamePort) {
      hostGamePort.onmessage = null;
      hostGamePort.close();
      hostGamePort = null;
    }
    if (pendingGamePort) {
      pendingGamePort.close();
      pendingGamePort = null;
    }
    if (parentPort) {
      parentPort.onmessage = null;
      parentPort.close();
      parentPort = null;
    }
    if (gameFrame) {
      gameFrame.destroy();
      gameFrame = null;
    }
    activeIdentity = null;
    activeConfig = null;
    handshakeDispatched = false;
    lastParentSeq = 0;
    lastGameSeq = 0;
  };

  const dispatchGameHandshake = () => {
    if (destroyed || handshakeDispatched || !gameFrame || !activeConfig || !pendingGamePort) {
      return;
    }
    const targetWin = gameFrame.contentWindow;
    if (!targetWin) return;
    const message: PlayGameHandshakeMessage = {
      kind: PLAY_GAME_HANDSHAKE_EVENT,
      config: activeConfig,
    };
    const transferPort = pendingGamePort;
    pendingGamePort = null;
    handshakeDispatched = true;
    try {
      targetWin.postMessage(message, expectedSandboxOrigin, [
        transferPort as unknown as Transferable,
      ]);
    } catch {
      transferPort.close();
    }
  };

  const handleInit = (
    data: PlayMountInitMessage,
    ports: readonly MessagePort[] | readonly MountHostRelayPort[],
  ): boolean => {
    if (destroyed) return false;
    const identity = data.config.identity;
    if (!("releaseId" in identity) || identity.releaseId !== deps.releaseId) {
      return false;
    }
    if (data.sandboxOrigin !== expectedSandboxOrigin) {
      return false;
    }
    const incomingPort = ports[0] as MountHostRelayPort | undefined;
    if (!incomingPort || ports.length !== 1) {
      return false;
    }

    // Disposable single-game invariant: clear any prior game before mounting.
    cleanupCurrentGame();

    activeIdentity = {
      releaseId: identity.releaseId,
      artifactDigest: identity.artifactDigest,
      mountId: identity.mountId,
      generation: identity.generation,
    };
    activeConfig = data.config;
    parentPort = incomingPort;

    const channel = deps.createMessageChannel();
    hostGamePort = channel.port1;
    pendingGamePort = channel.port2;

    const boundIdentity = activeIdentity;
    const boundChallenge = data.config.challenge;

    parentPort.onmessage = (event: MessageEvent) => {
      if (destroyed || activeIdentity !== boundIdentity || !hostGamePort) return;
      if (!acceptsPlayMessage(event.data, boundIdentity, lastParentSeq)) return;
      const parsed = VoxaPlayEnvelopeSchema.safeParse(event.data);
      if (!parsed.success) return;
      lastParentSeq = parsed.data.seq;
      hostGamePort.postMessage(parsed.data);
    };

    hostGamePort.onmessage = (event: MessageEvent) => {
      if (destroyed || activeIdentity !== boundIdentity || !parentPort) return;
      if (!acceptsPlayMessage(event.data, boundIdentity, lastGameSeq)) return;
      const parsed = VoxaPlayEnvelopeSchema.safeParse(event.data);
      if (!parsed.success) return;
      if (
        (parsed.data.type === "HELLO" || parsed.data.type === "READY") &&
        parsed.data.payload.challenge !== boundChallenge
      ) {
        return;
      }
      lastGameSeq = parsed.data.seq;
      parentPort.postMessage(parsed.data);
      if (parsed.data.type === "DISPOSED") {
        cleanupCurrentGame();
      }
    };

    gameFrame = deps.createGameFrame({
      releaseId: deps.releaseId,
      title: data.title,
      entryPath: data.entryPath,
      sandboxOrigin: expectedSandboxOrigin,
    });
    unbindLoad = gameFrame.onLoad(() => {
      dispatchGameHandshake();
    });

    const ack: PlayMountAckMessage = {
      kind: PLAY_MOUNT_ACK_EVENT,
      ...boundIdentity,
      challenge: boundChallenge,
      status: "ready",
    };
    deps.parentWindow.postMessage(ack, deps.portalOrigin);
    return true;
  };

  return {
    get activeIdentity() {
      return activeIdentity;
    },
    get destroyed() {
      return destroyed;
    },
    handleWindowMessage(event) {
      if (destroyed) return false;

      // 1. Messages from the trusted same-origin parent `/play` window.
      if (
        verifyWindowMessageOrigin(
          event,
          deps.portalOrigin,
          deps.parentWindow as unknown as MessageEventSource,
        )
      ) {
        if (isPlayMountInitMessage(event.data)) {
          return handleInit(event.data, event.ports ?? []);
        }
        if (isPlayMountDestroyMessage(event.data)) {
          if (
            activeIdentity &&
            event.data.mountId === activeIdentity.mountId &&
            event.data.generation === activeIdentity.generation
          ) {
            cleanupCurrentGame();
            return true;
          }
          return false;
        }
        return false;
      }

      // 2. Direct bootstrap signal from the exact single-release sandbox game window.
      if (
        gameFrame &&
        activeIdentity &&
        activeConfig &&
        verifyWindowMessageOrigin(
          event,
          expectedSandboxOrigin,
          gameFrame.contentWindow as unknown as MessageEventSource,
        )
      ) {
        if (
          event.data &&
          typeof event.data === "object" &&
          (event.data as Record<string, unknown>).kind === "voxa:play:game-ready"
        ) {
          dispatchGameHandshake();
          return true;
        }
        if (acceptsPlayMessage(event.data, activeIdentity, lastGameSeq)) {
          const parsed = VoxaPlayEnvelopeSchema.safeParse(event.data);
          if (parsed.success && parsed.data.type === "HELLO") {
            if (parsed.data.payload.challenge !== activeConfig.challenge) {
              return false;
            }
            lastGameSeq = parsed.data.seq;
            parentPort?.postMessage(parsed.data);
            dispatchGameHandshake();
            return true;
          }
        }
      }

      return false;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cleanupCurrentGame();
    },
  };
}

export interface BrowserMountHostSession {
  readonly releaseId: string;
  destroy(): void;
}

/**
 * Boots the lightweight same-origin `/play/mount/{releaseId}` document inside an iframe.
 * Uses CSS classes only (zero inline styles) to satisfy strict `style-src 'self'` CSP.
 */
export function mountPlayHostDocument(
  root: HTMLElement,
  win: Window,
  releaseId: string,
  originsInput?: CloudOriginConfigInput | NormalizedCloudOriginConfig,
): BrowserMountHostSession {
  const doc = root.ownerDocument;
  const portalOrigin = win.location.origin;
  const origins = normalizeCloudOriginConfig({
    portalOrigin,
    ...(originsInput ? originsInput : {}),
  });

  root.textContent = "";
  root.className = "voxa-mount-host";

  const relay = createMountHostRelay({
    releaseId,
    portalOrigin,
    parentWindow: win.parent,
    origins,
    createMessageChannel: () => {
      const channel = new MessageChannel();
      return { port1: channel.port1, port2: channel.port2 };
    },
    createGameFrame: ({ releaseId: targetId, title, entryPath }) => {
      const attrs = buildGameIframeAttributes({
        releaseId: targetId,
        title,
        entryPath,
        config: origins,
        loading: "eager",
        locale: doc.documentElement?.lang || "en-US",
      });
      const iframe = doc.createElement("iframe");
      iframe.className = "voxa-mount-frame";
      iframe.setAttribute("sandbox", attrs.sandbox);
      iframe.setAttribute("allow", attrs.allow);
      iframe.setAttribute("referrerpolicy", attrs.referrerpolicy);
      iframe.setAttribute("loading", attrs.loading);
      iframe.setAttribute("title", attrs.title);
      iframe.src = attrs.src;
      root.replaceChildren(iframe);

      const loadListeners = new Set<() => void>();
      const handleLoad = () => {
        for (const cb of loadListeners) cb();
      };
      iframe.addEventListener("load", handleLoad);

      return {
        get contentWindow() {
          return iframe.contentWindow;
        },
        sandboxOrigin: buildSandboxOrigin(targetId, origins),
        onLoad(cb) {
          loadListeners.add(cb);
          return () => {
            loadListeners.delete(cb);
          };
        },
        destroy() {
          iframe.removeEventListener("load", handleLoad);
          loadListeners.clear();
          try {
            iframe.src = "about:blank";
          } catch {
            // Ignore navigation teardown errors on detached frames.
          }
          iframe.remove();
        },
      };
    },
  });

  const onMessage = (event: MessageEvent) => {
    relay.handleWindowMessage(event);
  };
  const onPageHide = () => {
    relay.destroy("pagehide");
  };

  win.addEventListener("message", onMessage);
  win.addEventListener("pagehide", onPageHide);

  return {
    releaseId,
    destroy() {
      win.removeEventListener("message", onMessage);
      win.removeEventListener("pagehide", onPageHide);
      relay.destroy("destroy");
      root.textContent = "";
    },
  };
}

export interface BrowserIframeMountFactoryOptions {
  readonly stageElement: HTMLElement;
  readonly win: Window;
  readonly doc: Document;
  readonly portalOrigin: string;
}

/**
 * Parent-side disposable mount factory for `/play`.
 * Creates at most ONE `/play/mount/{releaseId}` iframe inside the fixed stage slot and
 * communicates strictly via a bound MessageChannel after exact-origin handshake.
 */
export function createBrowserIframeMountFactory(
  options: BrowserIframeMountFactoryOptions,
): PlayMountFactory {
  return {
    async createMount(params: PlayMountCreateParams): Promise<PlayMountHandle> {
      const { card, identity, config, mountUrl, sandboxOrigin, signal, framing } = params;
      if (card.kind === "ugc_poster_click") throw new Error("An explicit standalone launch is required");
      if (signal.aborted) {
        throw new Error("Mount aborted before creation");
      }

      const iframe = options.doc.createElement("iframe");
      iframe.className = "voxa-play-mount-iframe";
      iframe.setAttribute("referrerpolicy", "no-referrer");
      iframe.setAttribute("title", card.title);
      iframe.dataset.releaseId = card.releaseId;
      iframe.dataset.mountId = identity.mountId;
      iframe.dataset.generation = String(identity.generation);
      iframe.dataset.revealed = "false";
      iframe.dataset.interactive = "false";
      iframe.dataset.fit = framing.fit;
      iframe.setAttribute("aria-hidden", "true");
      iframe.tabIndex = -1;
      iframe.inert = true;

      const channel = new MessageChannel();
      const parentPort = channel.port1;
      const childPort = channel.port2;

      const messageListeners = new Set<(raw: unknown) => void>();
      const errorListeners = new Set<(err: PlayMountTransportError) => void>();
      let closed = false;
      let initDispatched = false;
      let outerReady = false;
      let outerDeadline: ReturnType<typeof setTimeout>;

      const hardDestroy = (reason: PlayTerminationCause) => {
        if (closed) return;
        iframe.inert = true;
        iframe.tabIndex = -1;
        iframe.dataset.interactive = "false";
        closed = true;
        signal.removeEventListener("abort", onAbort);
        options.win.removeEventListener("message", onAckMessage);
        clearTimeout(outerDeadline);
        iframe.removeEventListener("load", onOuterLoad);
        iframe.removeEventListener("error", onIframeError);

        try {
          if (iframe.contentWindow) {
            const destroyMsg: PlayMountDestroyMessage = {
              kind: PLAY_MOUNT_DESTROY_EVENT,
              mountId: identity.mountId,
              generation: identity.generation,
              reason,
            };
            iframe.contentWindow.postMessage(destroyMsg, options.portalOrigin);
          }
        } catch {
          // Ignore teardown postMessage failures on detached frames.
        }

        parentPort.onmessage = null;
        parentPort.close();
        if (!initDispatched) {
          childPort.close();
        }
        messageListeners.clear();
        errorListeners.clear();
        try {
          iframe.src = "about:blank";
        } catch {
          // Ignore blanking failure.
        }
        iframe.remove();
      };

      const onAbort = () => {
        if (!initDispatched) {
          hardDestroy("swipe_commit");
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });

      parentPort.onmessage = (event: MessageEvent) => {
        if (closed) return;
        for (const listener of [...messageListeners]) {
          listener(event.data);
        }
      };

      let hello: string | undefined;
      const onAckMessage = (event: MessageEvent) => {
        if (closed || hello || event.ports.length ||
            !verifyWindowMessageOrigin(event, options.portalOrigin, iframe.contentWindow)) return;
        if (isPlayMountAckMessage(event.data)) {
          if (outerReady || event.data.challenge !== config.challenge ||
              !matchesMountIdentity(event.data, identity)) return;
          if (event.data.status === "error") return unavailable();
          outerReady = true;
          clearTimeout(outerDeadline);
          return;
        }
        const parsed = VoxaPlayEnvelopeSchema.safeParse(event.data);
        if (!parsed.success || parsed.data.type !== "HELLO" ||
            !acceptsPlayMessage(parsed.data, identity, 0) ||
            parsed.data.payload.challenge !== config.challenge) return;
        clearTimeout(outerDeadline);
        hello = parsed.data.requestId;
        for (const listener of [...messageListeners]) listener(parsed.data);
      };

      const unavailable = () => {
        if (closed || outerReady || hello) return;
        for (const listener of [...errorListeners]) {
          listener({ code: "MOUNT_UNAVAILABLE", recoverable: false, cause: "resource_error" });
        }
      };
      // An upstream error page can lack our relay. A load alone never counts
      // as success. Allow the queued acknowledgement to run first.
      const onOuterLoad = () => {
        if (closed || outerReady || hello) return;
        clearTimeout(outerDeadline);
        outerDeadline = setTimeout(unavailable, 150);
      };
      const onIframeError = () => {
        if (!outerReady && !hello) return unavailable();
        if (closed) return;
        for (const listener of [...errorListeners]) {
          listener({
            code: "MOUNT_LOAD_FAILED",
            recoverable: true,
            cause: "resource_error",
          });
        }
      };

      options.win.addEventListener("message", onAckMessage);
      outerDeadline = setTimeout(unavailable, 7000);
      iframe.addEventListener("load", onOuterLoad);
      iframe.addEventListener("error", onIframeError);

      const target = new URL(mountUrl, options.portalOrigin);
      const activeLang = options.doc.documentElement?.lang?.startsWith("zh") ? "zh-CN" : "en";
      target.search = new URLSearchParams({
        ...Object.fromEntries(target.searchParams),
        lang: activeLang, relay: "2",
        mountId: identity.mountId, generation: String(identity.generation),
        artifactDigest: identity.artifactDigest, challenge: config.challenge,
      }).toString();
      iframe.src = target.href;
      options.stageElement.replaceChildren(iframe);

      return {
        identity,
        config,
        mountUrl,
        sandboxOrigin,
        get closed() {
          return closed;
        },
        send(message: VoxaPlayEnvelope) {
          if (closed) return false;
          try {
            if (message.type === "READY") {
              if (initDispatched || !iframe.contentWindow || message.requestId !== hello ||
                  message.payload.challenge !== config.challenge) return false;
              iframe.contentWindow.postMessage(message, options.portalOrigin, [childPort]);
              initDispatched = true;
            } else {
              if (!initDispatched) return false;
              parentPort.postMessage(message);
            }
            return true;
          } catch {
            return false;
          }
        },
        onMessage(listener) {
          if (closed) return () => {};
          messageListeners.add(listener);
          return () => {
            messageListeners.delete(listener);
          };
        },
        onTransportError(listener) {
          if (closed) return () => {};
          errorListeners.add(listener);
          return () => {
            errorListeners.delete(listener);
          };
        },
        setRevealState(visible: boolean, interactive: boolean) {
          if (closed) return;
          iframe.dataset.revealed = visible ? "true" : "false";
          iframe.dataset.interactive = interactive ? "true" : "false";
          iframe.setAttribute("aria-hidden", visible ? "false" : "true");
          iframe.inert = !interactive;
          if (!interactive && options.doc.activeElement === iframe) iframe.blur();
          iframe.tabIndex = interactive ? 0 : -1;
        },
        hardDestroy,
      };
    },
  };
}
