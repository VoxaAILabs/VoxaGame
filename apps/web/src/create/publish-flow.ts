import { PublishSchema, WEB_STUDIO_ROUTES, type Publish, type Published } from "@pressmake/cloud-contract";
import {
  publicationTarget,
  StudioTransportError,
  type StudioRuntimeController,
} from "@pressmake/studio-ui/runtime";
import type { CreateMessageKey, CreateTranslator } from "./i18n.js";
import { button, closeDialog, node, showDialog, visible } from "./workspace-view.js";

// Chrome can wrap a freshly re-encoded opaque sRGB canvas in VP8X + ICCP.
// Send just its one static frame. The Worker independently validates every byte.
export async function staticCanvasCover(blob: Blob | null) {
  if (!blob || !blob.size || blob.size > 2 * 1024 * 1024) return null;
  if (blob.type !== "image/webp") return blob;
  const data = new Uint8Array(await blob.arrayBuffer());
  const tag = (offset: number) => String.fromCharCode(...data.subarray(offset, offset + 4));
  if (tag(12) === "VP8 " || tag(12) === "VP8L") return blob;
  const view = new DataView(data.buffer);
  if (data.length < 46 || tag(12) !== "VP8X" || view.getUint32(16, true) !== 10 ||
      data[20] !== 0x20 || tag(30) !== "ICCP") return null;
  const size = view.getUint32(34, true);
  const frame = 38 + size + (size & 1);
  if (frame + 8 > data.length || !["VP8 ", "VP8L"].includes(tag(frame))) return null;
  const length = view.getUint32(frame + 4, true);
  if (frame + 8 + length + (length & 1) !== data.length) return null;
  view.setUint32(4, 4 + data.length - frame, true);
  return new Blob([data.subarray(0, 12), data.subarray(frame)], { type: blob.type });
}

async function normalizeCover(doc: Document, source: Blob) {
  if (!["image/webp", "image/png", "image/jpeg"].includes(source.type) || source.size > 16 * 1024 * 1024)
    return null;
  const bitmap = await createImageBitmap(source);
  try {
    const canvas = node(doc, "canvas");
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return null;
    const scale = (bitmap.width < bitmap.height ? Math.min : Math.max)(1280 / bitmap.width, 720 / bitmap.height);
    const width = bitmap.width * scale,
      height = bitmap.height * scale;
    if (bitmap.width < bitmap.height) {
      const crop = bitmap.width * 9 / 16;
      ctx.filter = "blur(28px) brightness(.65)";
      ctx.drawImage(bitmap, 0, (bitmap.height - crop) / 2, bitmap.width, crop, -84, -84, 1448, 888);
      ctx.filter = "none";
    }
    ctx.drawImage(bitmap, (1280 - width) / 2, (720 - height) / 2, width, height);
    const { data } = ctx.getImageData(0, 0, 1280, 720);
    let min = 765,
      max = 0;
    for (let i = 0; i < data.length; i += 404) {
      const l = data[i]! + data[i + 1]! + data[i + 2]!;
      min = Math.min(l, min);
      max = Math.max(l, max);
    }
    if (max - min < 16 || max < 60) return null;
    return staticCanvasCover(await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/webp", 0.9),
    ));
  } finally {
    bitmap.close();
  }
}

export function publishFlow(
  shell: HTMLElement,
  runtime: StudioRuntimeController,
  tr: () => CreateTranslator,
  capture: () => Promise<Blob | null>,
  repair: (id: string, revision: number) => void,
  navigate: (href: string) => void,
) {
  const doc = shell.ownerDocument;
  const session = runtime.session;
  const dialog = node(doc, "dialog", "vs-dialog vs-publish");
  dialog.setAttribute("data-testid", "publish-popover");
  shell.appendChild(dialog);
  const title = node(doc, "h2"),
    versions = node(doc, "p"),
    status = node(doc, "p"),
    image = node(doc, "img");
  status.setAttribute("role", "status");
  const input = node(doc, "input");
  input.type = "file";
  input.accept = "image/png,image/jpeg,image/webp";
  const replace = button(doc, "", () => input.click(), "vs-link-btn"),
    close = button(doc, "", () => closeDialog(dialog), "vs-close");
  const confirm = button(doc, "", () => void submit(), "vs-primary", "publish-confirm-btn");
  const remixRow = node(doc, "label", "vs-publish-remix");
  const remixLabel = node(doc, "span");
  const remixHint = node(doc, "small");
  const remix = node(doc, "input");
  remix.type = "checkbox";
  remix.setAttribute("role", "switch");
  remix.setAttribute("data-testid", "publish-allow-remix");
  remix.setAttribute("aria-describedby", "publish-remix-hint");
  remixHint.id = "publish-remix-hint";
  const remixCopy = node(doc, "span");
  remixCopy.appendChild(remixLabel);
  remixCopy.appendChild(remixHint);
  remixRow.appendChild(remixCopy);
  remixRow.appendChild(remix);
  const optedOut = new Set<string>();
  remix.addEventListener("change", () => {
    if (!target || remix.disabled) return;
    if (remix.checked) optedOut.delete(target.projectId);
    else optedOut.add(target.projectId);
  });
  const build = button(
    doc,
    "",
    async () => {
      const s = runtime.getSnapshot();
      if (!session || !s.projectId || !s.draftRevision || busy || s.activeJob || s.draftRevision !== buildRevision)
        return;
      busy = true;
      phase = "publish.build";
      update();
      try {
        await session.transport.buildRevision(s.projectId, s.draftRevision, crypto.randomUUID(), session.signal);
        await runtime.refreshWorkspace();
        closeDialog(dialog);
      } catch {
        phase = "publish.failed";
      } finally {
        busy = false;
        update();
      }
    },
    "vs-primary",
  );
  const share = node(doc, "a", "vs-share");
  share.setAttribute("data-testid", "published-share-link");
  const shareRow = node(doc, "div", "vs-share-row");
  let copyState: CreateMessageKey = "publish.copy";
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  const copy = button(doc, "", async () => {
    const link = share.href;
    if (!link) return;
    const turn = epoch;
    let copied = false;
    try {
      await win!.navigator.clipboard.writeText(link);
      copied = true;
    } catch {
      // Keep the selectable URL visible if browser clipboard access is denied.
    }
    if (disposed || turn !== epoch || share.href !== link) return;
    copyState = copied ? "publish.copied" : "publish.copyFailed";
    copy.textContent = tr().t(copyState);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copyState = "publish.copy";
      copy.textContent = tr().t(copyState);
    }, 2400);
  }, "vs-btn", "published-copy-link");
  copy.setAttribute("aria-live", "polite");
  shareRow.appendChild(share);
  shareRow.appendChild(copy);
  const feed = node(doc, "a", "vs-link-btn");
  feed.href = "/play";
  feed.setAttribute("data-testid", "publish-enter-feed-link");
  feed.addEventListener("click", (ev) => {
    ev.preventDefault();
    navigate("/play");
  });
  const fix = button(doc, "", () => {
    if (diagnostic && target) {
      closeDialog(dialog);
      repair(diagnostic, target.revision);
    }
  });
  const charge = node(doc, "small");
  for (const el of [
    close,
    title,
    versions,
    image,
    input,
    replace,
    status,
    fix,
    charge,
    shareRow,
    feed,
    remixRow,
    build,
    confirm,
  ])
    dialog.appendChild(el);
  visible(input, false);
  let buildRevision: number | null = null;
  let target: ReturnType<typeof publicationTarget> = null,
    remixEligible: boolean | null = false,
    busy = false,
    disposed = false,
    manual = false,
    upload: Blob | null = null;
  let epoch = 0,
    url = "",
    key = "",
    diagnostic = "",
    lockedVersion = -1,
    lockedRelease: string | null = null;
  let intent: Publish | undefined,
    result: Published | undefined,
    phase: CreateMessageKey = "publish.description";
  const win = doc.defaultView;
  async function checkRemix(current: NonNullable<typeof target>, signal: AbortSignal) {
    remixEligible = null;
    let eligible = false, defaultOn = false;
    try {
      const path = WEB_STUDIO_ROUTES.studioApi + "/projects/" + encodeURIComponent(current.projectId);
      const response = await win?.fetch(path + "/publish?buildId=" + encodeURIComponent(current.buildId), {
        credentials: "same-origin", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      const body = response?.ok && await response.json();
      eligible = body?.ok === true && body.data?.eligible === true;
      defaultOn = eligible && body.data.defaultOn === true;
    } catch {
      // A missing permission check must never grant access or block sharing.
    }
    if (disposed || target !== current || signal.aborted) return;
    remixEligible = eligible;
    remix.checked = defaultOn && !optedOut.has(current.projectId);
    update();
  }
  function clear() {
    clearTimeout(copyTimer);
    copyState = "publish.copy";
    if (url) URL.revokeObjectURL(url);
    url = "";
    upload = null;
    image.removeAttribute("src");
  }
  function store(jobId?: string) {
    try {
      if (!intent) {
        win?.sessionStorage.removeItem(key);
        return;
      }
      const { title: _, ...ref } = intent;
      win?.sessionStorage.setItem(key, JSON.stringify({ ref, jobId, expires: Date.now() + 3600000 }));
    } catch {}
  }
  function matches() {
    const s = runtime.getSnapshot(),
      current = publicationTarget(s);
    return (
      target &&
      current &&
      target.projectId === current.projectId &&
      target.buildId === current.buildId &&
      target.artifactDigest === current.artifactDigest &&
      current.revision === target.revision &&
      s.workspace?.project.metadataVersion === lockedVersion &&
      (s.publishedReleaseId === lockedRelease || !!intent)
    );
  }
  function update() {
    const s = runtime.getSnapshot(),
      { t } = tr();
    const rev = target?.revision ?? (session ? null : s.bestRevisionId);
    build.textContent = t("publish.construct", { rev: buildRevision ?? "–" });
    build.disabled = busy || !!s.activeJob;
    visible(build, !!buildRevision && !target && !result);
    title.textContent = t(result ? "nav.published" : "publish.title");
    dialog.setAttribute("aria-label", title.textContent);
    close.textContent = "×";
    close.setAttribute("aria-label", t("compare.close"));
    versions.textContent = rev
      ? t("publish.target", {
          live: s.activePreview?.revision ?? "–",
          best: s.bestRevisionId ? "v" + s.bestRevisionId : "–",
          rev,
        })
      : "";
    status.textContent = t(phase);
    replace.textContent = t("publish.cover");
    visible(image, !!url);
    visible(replace, !!target && !result && !busy && !intent);
    const link = result?.shareUrl ?? s.publishedShareUrl;
    visible(shareRow, !!link);
    copy.textContent = t(copyState);
    visible(feed, !!link && result?.channel !== "static");
    if (link) {
      share.href = link;
      share.setAttribute("aria-label", t("publish.shareLink") + " " + link);
      share.textContent = link;
    }
    feed.textContent = t("publish.openFeed");
    remixLabel.textContent = t("publish.remix");
    remix.setAttribute("aria-label", remixLabel.textContent);
    remixHint.textContent = t("publish.remixHint");
    remix.disabled = busy || !!intent || !remixEligible;
    visible(remixRow, !!target && !!remixEligible && !result && !diagnostic);
    confirm.textContent = intent ? t("publish.resume") : t("publish.action", { rev: rev ?? "–" });
    confirm.disabled = busy || remixEligible === null || (!!session && (!matches() || (!intent && !upload)));
    visible(confirm, !!rev && !result && !diagnostic && (!session || !!target));
    visible(fix, !!diagnostic);
    visible(charge, !!diagnostic);
    fix.textContent = t("stage.fix");
    charge.textContent = t("stage.cost");
  }
  async function prepare(file?: Blob) {
    const turn = ++epoch;
    clear();
    manual = !!file;
    phase = "publish.capturing";
    update();
    try {
      const source = file ?? (await capture());
      const blob = source ? await normalizeCover(doc, source) : null;
      if (disposed || turn !== epoch) return;
      if (!matches()) {
        phase = "publish.conflict";
        return;
      }
      if (!blob) {
        phase = "publish.manual";
        return;
      }
      upload = blob;
      url = URL.createObjectURL(blob);
      image.src = url;
      phase = "publish.description";
    } catch {
      if (turn === epoch) phase = "publish.manual";
    } finally {
      if (turn === epoch) update();
    }
  }
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    if (file && !busy && !intent) void prepare(file);
    input.value = "";
  });
  function open() {
    if (disposed) return;
    if (busy) {
      showDialog(dialog);
      return;
    }
    const s = runtime.getSnapshot();
    ++epoch;
    clear();
    target = publicationTarget(s);
    remixEligible = false;
    remix.checked = false;
    intent = undefined;
    result = undefined;
    diagnostic = "";
    buildRevision =
      session &&
      !target &&
      (!s.activePreview ||
        (s.activePreview.revision === s.draftRevision && s.activePreview.build.kind === "preview"))
        ? s.draftRevision
        : null;
    lockedVersion = s.workspace?.project.metadataVersion ?? -1;
    lockedRelease = s.publishedReleaseId;
    phase = target || !session ? "publish.description" : "publish.noRevision";
    key = "vg-publish:" + s.projectId;
    if (session && target) {
      try {
        const saved = JSON.parse(win?.sessionStorage.getItem(key) ?? "null");
        const recovered = PublishSchema.safeParse({ ...saved?.ref, title: s.title });
        if (
          saved?.expires > Date.now() &&
          recovered.success &&
          recovered.data.revision === target.revision &&
          recovered.data.buildId === target.buildId &&
          recovered.data.artifactDigest === target.artifactDigest &&
          recovered.data.ifMetadataVersion === lockedVersion
        ) {
          intent = recovered.data;
          remixEligible = remix.checked = intent.allowRemix === true;
          phase = "publish.resume";
        }
      } catch {}
      if (!intent) {
        void checkRemix(target, session.signal);
        void prepare();
      }
    }
    update();
    showDialog(dialog);
  }
  async function submit() {
    if (busy || disposed || remixEligible === null) return;
    const allowRemix = remixEligible && remix.checked;
    busy = true;
    phase = "publish.check";
    update();
    try {
      if (!session) {
        await runtime.publishBest();
        phase = "nav.published";
        return;
      }
      if (!target || !matches()) {
        phase = "publish.conflict";
        return;
      }
      const { projectId, revision, buildId, artifactDigest } = target;
      const { signal, transport } = session;
      if (!intent) {
        if (!upload) {
          phase = "publish.manual";
          return;
        }
        const { mountId, generation } = runtime.getSnapshot().activePreview!.mount.identity;
        const coverId = await transport.uploadCover(
          projectId,
          { revision, buildId, ...(manual ? {} : { mountId, generation }) },
          upload,
          signal,
        );
        if (!matches() || signal.aborted) {
          phase = "publish.conflict";
          return;
        }
        intent = PublishSchema.parse({
          revision,
          buildId,
          artifactDigest,
          coverId,
          title: runtime.getSnapshot().title,
          commandId: crypto.randomUUID(),
          ifMetadataVersion: lockedVersion,
          expectedLatestReleaseId: lockedRelease,
          repairPolicy: "ask",
          allowRemix,
        });
        store();
      }
      const seen = new Set<string>();
      while (!signal.aborted && matches()) {
        const response = await transport.publishProject(projectId, intent, signal);
        if (signal.aborted) return;
        if (response.state === "published") {
          result = response;
          intent = undefined;
          store();
          runtime.recordPublishedRelease(response);
          phase = response.channel === "static" ? "publish.shareOnly" : response.feed.some((x) => x.status === "eligible")
            ? "publish.eligible"
            : response.feed.length && response.feed.every((x) => x.status === "blocked")
              ? "publish.blocked"
              : "publish.pending";
          void runtime.refreshWorkspace();
          return;
        }
        phase = response.state === "building" ? "publish.build" : "publish.check";
        store(response.jobId);
        update();
        if (seen.has(response.jobId) || seen.size >= 3) {
          phase = "publish.resume";
          return;
        }
        seen.add(response.jobId);
        const job = await transport.job(response.jobId, signal);
        if (job.projectId !== projectId || job.jobId !== response.jobId) throw Error("Wrong project");
        await runtime.attachToJob(job);
        if (runtime.getSnapshot().activeJob?.status === "waiting") {
          phase = "publish.resume";
          return;
        }
      }
      phase = "publish.conflict";
    } catch (e) {
      phase = "publish.failed";
      if (e instanceof StudioTransportError) {
        if (e.code === "REMIX_REVOKED") {
          phase = "publish.remixRevoked";
          remixEligible = remix.checked = false;
          intent = undefined;
          store();
        }
        if (e.code === "REVIEW_PENDING") phase = "publish.review";
        if (e.status === 409) phase = "publish.conflict";
        if (e.details?.action === "top_up") phase = "publish.budget";
        if (e.details?.action === "repair") {
          diagnostic = e.details.diagnosticId ?? "";
          phase = "stage.issue";
        }
        if (e.status === 409 || e.status === 422 || e.details?.action === "retry_check") {
          intent = undefined;
          store();
        }
      }
    } finally {
      busy = false;
      if (!disposed) update();
    }
  }
  return {
    open,
    update,
    dispose() {
      disposed = true;
      ++epoch;
      clear();
      closeDialog(dialog);
    },
  };
}
