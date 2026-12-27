import { PlayMountConfigSchema, WEB_STUDIO_ROUTES, type StudioPreviewOriginPolicy } from "@pressmake/cloud-contract";
import { PlayIdSchema } from "@pressmake/protocol/play";
import {
  MAX_RUNTIME_FAULTS, PreviewHelloSchema, PrivatePreviewIdentitySchema, PrivatePreviewMessageSchema,
  RuntimeFaultSchema, STUDIO_PREVIEW_CHANNEL, runtimeFaultKey, samePreviewIdentity, type RuntimeFault, type PreviewGesture,
} from "@pressmake/protocol/studio";
import { DeviceDiagnosticController, extractOriginFromPreviewUrl, type ActivePreviewState } from "@pressmake/studio-ui/runtime";

export interface PreviewChannelGrant extends ActivePreviewState {
  readonly jobId: string;
  /** From the trusted portal shell, never inferred from the preview URL. */
  readonly previewPolicy?: StudioPreviewOriginPolicy;
  readonly sandboxHostPattern?: string;
}

function validate(grant: PreviewChannelGrant) {
  const {build, origin, expiresAt, revision, jobId} = grant;
  const parentOrigin = window.location.origin;
  const root = window.document?.getElementById("app");
  const previewDomain = root?.getAttribute("data-preview-domain");
  const policy = grant.previewPolicy ?? (previewDomain ? {
    previewDomain, hostPrefix: root?.getAttribute("data-preview-host-prefix") ?? "d",
    allowSameSite: root?.getAttribute("data-preview-same-site") === "1",
  } : null);
  const sandboxHostPattern = grant.sandboxHostPattern ?? root?.getAttribute("data-sandbox");
  const mount = PlayMountConfigSchema.safeParse(grant.mount);
  const identity = PrivatePreviewIdentitySchema.safeParse(grant.mount?.identity);
  if (!policy?.previewDomain || !parentOrigin.startsWith("https://") ||
      grant.originKind !== "cloud_private_preview" || !mount.success || !identity.success ||
      !PlayIdSchema.safeParse(jobId).success || !PlayIdSchema.safeParse(build.projectId).success ||
      !Number.isSafeInteger(revision) || revision <= 0 || revision !== build.revision ||
      !["verified", "sealed"].includes(build.status) || build.buildId !== identity.data.buildId ||
      build.artifactDigest !== identity.data.artifactDigest || !(Date.parse(expiresAt) > Date.now())) return null;
  const checked = extractOriginFromPreviewUrl(grant.url, {
    ...policy, allowDesktopLocal: false, mountIdentity: identity.data,
    originConfig: {portalOrigin: parentOrigin, ...(sandboxHostPattern ? {sandboxHostPattern} : {})},
  });
  if (!checked.ok || checked.origin !== origin || !grant.url.startsWith(origin + "/mount_")) return null;
  return {
    session: {channel: STUDIO_PREVIEW_CHANNEL, challenge: mount.data.challenge, identity: identity.data, expiresAt},
    target: policy.allowSameSite ? parentOrigin : origin, jobId, projectId: build.projectId, revision,
    fragment: "#voxaPlay=" + encodeURIComponent(JSON.stringify({...mount.data, parentOrigin})),
  };
}

/** Only the A3 stage owner sets src. For a wrapper this URL belongs to the inner frame. */
export function privatePreviewUrl(grant: PreviewChannelGrant): string {
  const binding = validate(grant);
  if (!binding) throw new Error("Invalid private preview grant");
  return grant.url + binding.fragment;
}

export interface PreviewChannelOptions {
  iframe: HTMLIFrameElement;
  grant: PreviewChannelGrant;
  onFault: (fault: RuntimeFault) => void;
  onReady?: () => void;
  signal: AbortSignal;
}

export interface PreviewChannel {
  readMoment(): Promise<PreviewGesture | null>;
  captureCover(): Promise<Blob | null>;
  dispose(): void;
}

/** Install before navigation. No load event, DOM inspection or public Play handshake is needed. */
export function attachPreviewChannel({iframe, grant, onFault, onReady, signal}: PreviewChannelOptions): PreviewChannel {
  const binding = validate(grant);
  if (!binding || signal.aborted || typeof MessageChannel === "undefined") {
    return {async readMoment() { return null; }, async captureCover() { return null; }, dispose() {}};
  }
  const {session, projectId, jobId, revision, target} = binding;
  const expires = Date.parse(session.expiresAt);
  const seen = new Set<string>();
  let port: MessagePort | null = null;
  let source: Window | null = null;
  let closed = false, ready = false, used = false;
  let lastSeq = 1, sendSeq = 1;
  let capture: {requestId: string; resolve(value: Blob | null): void; timer: ReturnType<typeof setTimeout>} | null = null;
  let moment: {requestId: string; finish(value: PreviewGesture | null): void} | undefined;
  const expiry = setTimeout(dispose, Math.min(expires - Date.now(), 300_000));
  const active = () => !closed && !signal.aborted && Date.now() < expires &&
    (!source || source === iframe.contentWindow);

  const foreground = () => !window.document?.hidden && (window.document?.hasFocus?.() ?? true);

  const queue = DeviceDiagnosticController.frameQueue({...session.identity, projectId, jobId, revision}, {
    active: () => active() && foreground() && ready &&
      (iframe.checkVisibility?.({visibilityProperty: true}) ?? true),
    async encode({width, height}, pixels, signal) {
      signal.throwIfAborted();
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) throw Error("CAPTURE_UNAVAILABLE");
      context.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
      signal.throwIfAborted();
      if (!blob) throw Error("CAPTURE_UNAVAILABLE");
      return new Uint8Array(await blob.arrayBuffer());
    },
    async upload(frame, png, signal) {
      const response = await fetch(WEB_STUDIO_ROUTES.studioApi + "/frames", {
        method: "POST", redirect: "error", credentials: "same-origin", signal, body: new Uint8Array(png),
        headers: {"content-type": "image/png", "x-studio-frame": JSON.stringify(frame)
          .replace(/[^\x20-\x7e]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))},
      });
      if (!response.ok) throw Error("CAPTURE_UNAVAILABLE");
    },
  });
  const interrupts = ["pointerdown", "touchstart", "keydown", "wheel", "blur"] as const;
  function visibility() { if (!foreground()) queue.cancel(); }

  function finish(blob: Blob | null) {
    if (!capture) return;
    clearTimeout(capture.timer);
    capture.resolve(blob);
    capture = null;
  }

  function dispose() {
    if (closed) return;
    closed = true;
    queue.cancel();
    for (const name of interrupts) window.removeEventListener(name, queue.cancel, true);
    window.document?.removeEventListener?.("visibilitychange", visibility);
    clearTimeout(expiry);
    signal.removeEventListener("abort", dispose);
    window.removeEventListener("message", hello);
    window.removeEventListener("pagehide", dispose);
    moment?.finish(null);
    finish(null);
    if (port) {
      port.onmessage = port.onmessageerror = null;
      try { port.postMessage({...session, type: "dispose", seq: ++sendSeq}); } catch { /* Already detached. */ }
      port.close();
    }
    port = source = null;
    seen.clear();
  }

  function receive(event: MessageEvent) {
    if (!active()) return dispose();
    if (!port || event.ports.length) return;
    const raw = event.data;
    if (raw?.type === "device_pixels" || raw?.type === "device_yield") {
      const identity = PrivatePreviewIdentitySchema.safeParse(raw.identity);
      if (!identity.success || !samePreviewIdentity(identity.data, session.identity) || raw.channel !== session.channel ||
          raw.challenge !== session.challenge || raw.expiresAt !== session.expiresAt ||
          !Number.isSafeInteger(raw.seq) || raw.seq <= lastSeq) return;
      if (raw.type === "device_yield") queue.cancel();
      else if (!ready || !foreground() || !(raw.pixels instanceof ArrayBuffer) ||
          !queue.copy(raw.sample, () => new Uint8ClampedArray(raw.pixels))) return;
      lastSeq = raw.seq;
      return;
    }
    const parsed = PrivatePreviewMessageSchema.safeParse(event.data);
    if (!parsed.success) return;
    const msg = parsed.data;
    if (msg.challenge !== session.challenge || msg.expiresAt !== session.expiresAt ||
        !samePreviewIdentity(msg.identity, session.identity) || msg.seq <= lastSeq) return;
    if (msg.type === "ready" && !ready) {
      lastSeq = msg.seq;
      ready = true;
      onReady?.();
    } else if (msg.type === "fault" && seen.size < MAX_RUNTIME_FAULTS) {
      const {phase, kind, message, frames, seq} = msg;
      const fault = RuntimeFaultSchema.safeParse({v: 1, type: "runtime_fault", projectId, jobId, revision,
        ...session.identity, seq, phase, kind, message, frames});
      if (!fault.success) return;
      lastSeq = seq;
      const key = runtimeFaultKey(fault.data);
      if (seen.has(key)) return;
      seen.add(key);
      onFault(fault.data);
    } else if (msg.type === "moment" && moment && msg.requestId === moment.requestId) {
      lastSeq = msg.seq;
      moment.finish(foreground() ? msg.gesture : null);
    } else if ((msg.type === "cover" || msg.type === "capture_failed") && msg.requestId === capture?.requestId) {
      lastSeq = msg.seq;
      finish(msg.type === "cover" && foreground() ? new Blob([msg.bytes], {type: msg.mimeType}) : null);
    }
  }

  function hello(event: MessageEvent) {
    const child = iframe.contentWindow;
    if (!active() || port || !child || event.source !== child || event.origin !== target || event.ports.length) return;
    const parsed = PreviewHelloSchema.safeParse(event.data);
    if (!parsed.success || parsed.data.challenge !== session.challenge || parsed.data.expiresAt !== session.expiresAt ||
        !samePreviewIdentity(parsed.data.identity, session.identity)) return;
    window.removeEventListener("message", hello);
    const channel = new MessageChannel();
    source = child;
    port = channel.port1;
    port.onmessage = receive;
    port.onmessageerror = dispose;
    try {
      child.postMessage({...session, type: "connect", seq: sendSeq}, target, [channel.port2]);
    } catch {
      channel.port2.close();
      dispose();
    }
  }

  for (const name of interrupts) window.addEventListener(name, queue.cancel, true);
  window.document?.addEventListener?.("visibilitychange", visibility);
  window.addEventListener("message", hello);
  window.addEventListener("pagehide", dispose);
  signal.addEventListener("abort", dispose, {once: true});
  return {
    dispose,
    readMoment() {
      if (!active() || !foreground() || !ready || !port || moment) return Promise.resolve(null);
      const requestId = crypto.randomUUID();
      return new Promise(resolve => {
        const timer = setTimeout(() => moment?.finish(null), 650);
        moment = {requestId, finish(value) {
          clearTimeout(timer);
          moment = undefined;
          resolve(value);
        }};
        try { port!.postMessage({...session, seq: ++sendSeq, type: "read_moment", requestId}); }
        catch { dispose(); }
      });
    },
    captureCover() {
      if (!active() || !foreground() || !ready || used || !port) return Promise.resolve(null);
      used = true;
      const requestId = crypto.randomUUID();
      return new Promise(resolve => {
        capture = {requestId, resolve, timer: setTimeout(() => finish(null), 3000)};
        try { port!.postMessage({...session, seq: ++sendSeq, type: "capture_cover", requestId}); }
        catch { dispose(); }
      });
    },
  };
}
