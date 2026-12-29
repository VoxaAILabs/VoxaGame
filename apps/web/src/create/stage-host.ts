import { WEB_STUDIO_ROUTES } from "@pressmake/cloud-contract";
import { acceptsPlayMessage, VoxaPlayEnvelopeSchema } from "@pressmake/protocol/play";
import { momentLayer } from "./play-moment.js";
import type { RuntimeFault, PreviewMoment } from "@pressmake/protocol/studio";
import type { StudioRuntimeController, StudioRuntimeSnapshot } from "@pressmake/studio-ui/runtime";
import {
  attachPreviewChannel,
  privatePreviewUrl,
  type PreviewChannel,
  type PreviewChannelGrant,
} from "./preview-channel.js";
import type { CreateTranslator } from "./i18n.js";
import { node, button, visible } from "./workspace-view.js";

// Gameplay commands use VoxaPlay. Diagnostics and capture use the independent private preview port.
function gameControls(
  host: Window,
  frame: HTMLIFrameElement,
  grant: PreviewChannelGrant,
  signal: AbortSignal,
  onConnect: () => void,
  onPause: (paused: boolean) => void,
) {
  const { identity, challenge, contractVersion } = grant.mount;
  let port: MessagePort | undefined,
    seq = 0,
    last = 0;
  const envelope = (type: string, payload: unknown, requestId: string = crypto.randomUUID()) =>
    VoxaPlayEnvelopeSchema.parse({ ...identity, seq: ++seq, version: contractVersion, type, payload, requestId });
  function send(type: string, payload: unknown = {}) {
    if (!port || signal.aborted) return false;
    port.postMessage(envelope(type, payload));
    return true;
  }
  host.addEventListener(
    "message",
    (ev) => {
      const child = frame.contentWindow;
      if (
        port ||
        !child ||
        ev.source !== child ||
        ev.origin !== grant.origin ||
        ev.ports.length ||
        !acceptsPlayMessage(ev.data, identity, last)
      )
        return;
      const hello = VoxaPlayEnvelopeSchema.parse(ev.data);
      if (hello.type !== "HELLO" || hello.payload.challenge !== challenge) return;
      last = hello.seq;
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = (e) => {
        if (signal.aborted || !acceptsPlayMessage(e.data, identity, last)) return;
        const msg = VoxaPlayEnvelopeSchema.parse(e.data);
        last = msg.seq;
        if (msg.type === "INPUT_READY") send("START", { mode: "title" });
        if (msg.type === "PAUSED" || msg.type === "RESUMED" || msg.type === "REPLAYED")
          onPause(msg.type === "PAUSED");
      };
      const response = envelope("READY", { challenge }, hello.requestId);
      const wrapper = host as Window & { vgConnectGame?: (ready: typeof response, port: MessagePort) => void };
      if (host === window) child.postMessage(response, grant.origin, [channel.port2]);
      else if (wrapper.vgConnectGame) wrapper.vgConnectGame(response, channel.port2);
      else {
        port.close();
        channel.port2.close();
        return;
      }
      onConnect();
    },
    { signal },
  );
  signal.addEventListener("abort", () => port?.close(), { once: true });
  return send;
}

export function stageHost(
  wrap: HTMLElement,
  runtime: StudioRuntimeController,
  wrapped: boolean,
  tr: () => CreateTranslator,
  compare: () => void,
  report: (error: unknown) => void,
  onFault: (fault: RuntimeFault) => void,
  onMoment: (moment: PreviewMoment) => void,
  onCapture: (revision: number, buildId: string, blob: Blob) => void,
  onReply: () => void,
) {
  const doc = wrap.ownerDocument,
    win = doc.defaultView;
  const empty = node(doc, "div", "vs-empty"),
    status = node(doc, "div", "vs-stage-status"),
    pending = node(doc, "div", "vs-pending"),
    dock = node(doc, "div", "vs-dock");
  const hint = node(doc, "div", "vs-hint");
  const emptyStatus = node(doc, "p"),
    prompt = node(doc, "p", "vs-stage-question"),
    reply = button(doc, "", onReply, "vs-primary", "stage-reply");
  emptyStatus.setAttribute("role", "status");
  for (const el of [emptyStatus, prompt, reply]) empty.appendChild(el);
  pending.setAttribute("data-testid", "pending-candidate-bar");
  let iframe: HTMLIFrameElement | undefined,
    channel: PreviewChannel | undefined,
    abort: AbortController | undefined;
  let key = "",
    paused = false,
    disposed = false,
    expiry: ReturnType<typeof setTimeout> | undefined,
    first: ReturnType<typeof setTimeout> | undefined;
  let send: ReturnType<typeof gameControls> | undefined;
  let cover: Promise<Blob | null> | undefined;
  let ready = false;
  let compareBuild: string | undefined;
  function captureCover() {
    const p = runtime.getSnapshot().activePreview;
    if (!channel || !p || !ready) return Promise.resolve(null);
    const current = key;
    // A4 grants one capture per mount. Reuse the same bytes on reopen or comparison.
    return (cover ??= channel.captureCover().then((blob) => {
      if (disposed || key !== current) return null;
      if (blob) onCapture(p.revision, p.build.buildId, blob);
      else cover = undefined;
      return blob;
    }));
  }
  const pause = button(doc, "", () => {
    if (!send?.(paused ? "RESUME" : "PAUSE")) hint.textContent = tr().t("stage.unsupported");
  });
  const restart = button(doc, "", () => {
    if (send?.("REQUEST_REPLAY", { roundId: crypto.randomUUID() })) return;
    const p = runtime.getSnapshot().activePreview;
    if (p)
      void runtime
        .mountOrQueuePreview(p.build.buildId, p.revision, runtime.session?.signal, { forceSwap: true })
        .catch(report);
  });
  const layer = momentLayer(wrap, tr, () => runtime.getSnapshot(), onMoment);
  let reading = false;
  const here = button(doc, "", async () => {
    if (reading || !ready || !channel) return;
    const active = channel;
    reading = true;
    try {
      const gesture = await active.readMoment();
      if (channel !== active || disposed || doc.hidden || here.disabled) return;
      if (gesture && gesture.viewport.width === iframe?.clientWidth && gesture.viewport.height === iframe.clientHeight)
        layer.select(gesture);
      else layer.choose();
    } finally { reading = false; }
  }, "vs-btn vs-here", "mark-moment");
  function updateMoment(s: StudioRuntimeSnapshot) {
    visible(here, ready);
    here.disabled = !ready || s.activePreview?.revision !== s.draftRevision || !!s.workspace?.activeJob;
    here.title = tr().t(here.disabled ? "moment.unavailable" : "moment.hint");
    if (here.disabled) layer.cancelChoice();
  }
  const pair = button(doc, "", () => compare());
  const full = button(doc, "", () => {
    const promise = doc.fullscreenElement ? doc.exitFullscreen() : wrap.requestFullscreen?.();
    if (promise) void promise.catch(report);
    else wrap.classList.toggle("vs-expanded");
  });
  const switchBtn = button(
    doc,
    "",
    () => void runtime.applyPendingPreview(runtime.session?.signal).catch(report),
    "vs-primary",
    "pending-switch-btn",
  );
  pending.appendChild(switchBtn);
  for (const el of [pause, restart, here, pair, full]) dock.appendChild(el);
  for (const el of [empty, dock, pending, hint, status]) wrap.appendChild(el);
  function localize() {
    const { t } = tr();
    here.textContent = "⌖  " + t("moment.here");
    layer.render();
    reply.textContent = t("stage.reply");
    pause.textContent = (paused ? "▷  " : "Ⅱ  ") + t(paused ? "stage.resumePlay" : "stage.pausePlay");
    restart.textContent = "↻  " + t("stage.restart");
    pair.textContent = "◫  " + t("stage.compareNow");
    full.textContent = "⛶  " + t("stage.full");
  }
  function detach(remove: boolean) {
    clearTimeout(expiry);
    clearTimeout(first);
    abort?.abort();
    channel?.dispose();
    channel = undefined;
    send = undefined;
    key = "";
    cover = undefined;
    ready = false;
    visible(here, false);
    layer.clear();
    hint.textContent = "";
    if (iframe) {
      iframe.onload = null;
      if (remove) {
        iframe.removeAttribute("src");
        iframe.parentNode?.removeChild(iframe);
        iframe = undefined;
      }
    }
  }
  function update(s: StudioRuntimeSnapshot, progress: string, question: string) {
    if (disposed) return;
    const p = s.activePreview;
    const review = s.workspace?.activeJob;
    const { t } = tr();
    status.textContent = !p || !s.workspace ? "" :
      p.build.kind === "preview" ? t("stage.draftPreview", { rev: p.revision }) :
      review?.stage === "review" && review.baseRevision === p.revision ? t("progress.review") :
      s.bestRevisionId === p.revision ? t("revision.best", { rev: p.revision }) :
      t("compare.candidate", { rev: p.revision });
    visible(pending, !!s.pendingPreview);
    if (s.pendingPreview) switchBtn.textContent = tr().t("stage.switchNow", { rev: s.pendingPreview.revision });
    visible(dock, !!p);
    updateMoment(s);
    visible(empty, !p);
    visible(reply, !p && !!question);
    prompt.textContent = p ? "" : question;
    if (!p) {
      const state = question ? "waiting_decision" :
        s.activeJob?.streamMode === "reconnecting" ? "reconnecting" :
        progress ? "building" : "idle_no_preview";
      empty.setAttribute("data-state", state);
      emptyStatus.textContent = progress || t("stage.emptySubhead");
      visible(prompt, !!question);
      detach(true);
      return;
    }
    const { mountId, generation } = p.mount.identity;
    const id = [p.build.projectId, p.build.buildId, mountId, generation].join("/");
    if (key === id) return;
    // A fresh browsing context on grant changes keeps revoked URLs out of Back/Forward.
    // Progress, locale, metadata and tab changes return above without touching it.
    detach(!!runtime.session);
    key = id;
    paused = false;
    localize();
    if (!iframe) {
      iframe = node(doc, "iframe", "vs-stage-iframe");
      iframe.setAttribute("data-testid", "stage-iframe");
      iframe.setAttribute("referrerpolicy", "no-referrer");
      iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
      iframe.setAttribute("allow", "fullscreen; gamepad");
      wrap.appendChild(iframe);
    }
    pause.disabled = !!runtime.session;
    const frame = iframe;
    frame.title = s.title;
    frame.setAttribute("data-preview-origin", p.origin);
    frame.setAttribute("data-build-id", p.build.buildId);
    const grant = { ...p, jobId: s.revisions[p.revision]?.jobId ?? s.workspace?.preview?.jobId ?? "preview" };
    abort = new AbortController();
    const { signal } = abort;
    let src = p.url;
    if (win && runtime.session) {
      try {
        channel = attachPreviewChannel({
          iframe: frame,
          grant,
          signal,
          onFault,
          onReady: () => {
            if (signal.aborted) return;
            ready = true;
            updateMoment(runtime.getSnapshot());
            clearTimeout(first);
            hint.textContent = "";
            // Hydrating a completed edit can mount its new build without a manual switch.
            const paired = runtime.getSnapshot().workspace?.messages.items.some(m =>
              m.meta.afterRevision === p.revision && m.meta.beforeRevision !== undefined);
            if (compareBuild === p.build.buildId || (paired && p.build.kind === "formal")) {
              compareBuild = undefined;
              void captureCover().catch(report);
            }
          },
        });
        src = privatePreviewUrl(grant);
      } catch (err) {
        detach(true);
        report(err);
        return;
      }
      first = setTimeout(() => {
        hint.textContent = tr().t("stage.wait");
      }, 15000);
      expiry = setTimeout(
        () => {
          if (!signal.aborted)
            void runtime
              .mountOrQueuePreview(p.build.buildId, p.revision, runtime.session?.signal, { forceSwap: true })
              .catch((e) => {
                detach(true);
                report(e);
              });
        },
        Math.max(1, Date.parse(p.expiresAt) - Date.now()),
      );
    }
    function connect(target: HTMLIFrameElement) {
      const host = target.ownerDocument.defaultView;
      if (host && runtime.session)
        send = gameControls(
          host,
          target,
          grant,
          signal,
          () => {
            pause.disabled = false;
          },
          (isPaused) => {
            paused = isPaused;
            runtime.setStageInteraction(paused ? "paused" : "playing");
            localize();
          },
        );
    }
    if (wrapped) {
      frame.onload = () => {
        if (signal.aborted) return;
        const child = frame.contentDocument?.querySelector<HTMLIFrameElement>("iframe[data-preview-origin]");
        if (child?.getAttribute("data-preview-origin") !== p.origin) return;
        if (
          runtime.session &&
          (child.dataset.mount !== mountId ||
            child.dataset.generation !== String(generation) ||
            child.dataset.build !== p.build.buildId ||
            child.dataset.digest !== p.build.artifactDigest)
        )
          return;
        frame.onload = null;
        connect(child);
        child.src = src;
      };
      frame.setAttribute(
        "src",
        WEB_STUDIO_ROUTES.previewMountPrefix + encodeURIComponent(mountId) + "/" + generation,
      );
    } else {
      connect(frame);
      frame.setAttribute("src", src);
    }
  }
  const input = () => {
    if (iframe) runtime.notifyUserInput();
  };
  const blur = () => {
    queueMicrotask(() => {
      if (!disposed && iframe && doc.activeElement === iframe) input();
    });
  };
  for (const event of ["pointerdown", "touchstart", "keydown"]) wrap.addEventListener(event, input);
  win?.addEventListener("blur", blur);
  localize();
  return {
    update,
    localize,
    captureCover,
    layer,
    captureOnReady(buildId: string) {
      compareBuild = buildId;
    },
    dispose() {
      disposed = true;
      detach(true);
      for (const event of ["pointerdown", "touchstart", "keydown"]) wrap.removeEventListener(event, input);
      win?.removeEventListener("blur", blur);
    },
  };
}
