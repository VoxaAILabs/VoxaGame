import { playMetricSlots, PlayMomentSchema, type PlayMoment } from "@pressmake/protocol";
import type { WorkbenchAppContext } from "./app-context.js";
import { hasCompleteStageObjectList } from "./bridge-client.js";
import { matchesStageDocument } from "./session/creator-session-client.js";
import { tr } from "./i18n/runtime-locale.js";
import type { StageProjectionSnapshot } from "./types.js";

type Context = Pick<WorkbenchAppContext, "stage" | "shell" | "state" | "dom"> &
  Partial<Pick<WorkbenchAppContext, "creatorSession">>;
type Gesture = Pick<PlayMoment, "action" | "from" | "to">;
type Frame = PlayMoment["frames"][number];
type Clip = { gesture: Gesture; at: number; frames: Frame[] };
const id = /^[a-zA-Z0-9_.:-]{1,64}$/;
const round = (v: number) => Math.round(1000 * Math.min(1, v)) / 1000;

// Drop prose, arbitrary metrics, pixels and off-screen world data at intake.
export function samplePlayFrame(frame: StageProjectionSnapshot, ms: number, gesture?: Gesture): Frame {
  const objects = frame.objects.flatMap(o => {
    const b = o.screenBounds;
    if (!b || !id.test(o.objectId) || o.visible === false || o.sceneId && o.sceneId !== frame.sceneId) return [];
    const x = round(b.x + b.w / 2), y = round(b.y + b.h / 2);
    const near = gesture?.from ? Math.hypot(gesture.from.x - x, gesture.from.y - y) : 1;
    const rank = (o.objectId === frame.selectedObjectId ? -2 : o.tuningKeys?.length ? -1 : 0) + near;
    return [{ rank, objectId: o.objectId, x, y }];
  }).sort((a, b) => a.rank - b.rank).slice(0, 3).map(({ objectId, x, y }) => ({ objectId, x, y }));
  return { ms, tick: frame.tick, phase: frame.phase, score: frame.score, hull: frame.hull, objects };
}

export function describePlayAction(clip: Clip) {
  const first = clip.frames[0]!, last = clip.frames.at(-1)!;
  const { action: kind, from, to } = clip.gesture;
  let action = tr("画面变化", "Stage change");
  if (kind === "tap" && from) {
    const cell = Math.min(Math.floor(from.y * 3), 2) * 3 + Math.min(Math.floor(from.x * 3), 2);
    action = tr("点了" + ["左上方", "上方", "右上方", "左边", "中间", "右边", "左下方", "下方", "右下方"][cell],
      "Tap " + ["top left", "top", "top right", "left", "center", "right", "bottom left", "bottom", "bottom right"][cell]);
  } else if (kind !== "change") {
    const dx = (to?.x ?? 0) - (from?.x ?? 0), dy = (to?.y ?? 0) - (from?.y ?? 0);
    const direction = kind === "drag" ? Math.abs(dx) > Math.abs(dy) ? dx > 0 ? "right" : "left" :
      dy > 0 ? "down" : "up" : kind;
    const zh = { up: "上", down: "下", left: "左", right: "右", tap: "" }[direction];
    action = kind === "drag" ? tr("向" + zh + "拖动", "Drag " + direction) : tr("按了向" + zh + "键", "Arrow " + direction);
  }
  if (first.score !== last.score) return action + tr(" · 得分 ", " · Score ") + first.score + " → " + last.score;
  const firstRead = first.readings;
  const changed = clip.frames.find(f => f.readings?.some((v, i) => v != null && firstRead?.[i] != null && firstRead[i] !== v));
  if (changed) {
    const i = changed.readings!.findIndex((v, i) => v != null && firstRead?.[i] != null && firstRead[i] !== v);
    const value = (v: unknown) => typeof v === "boolean" ? v ? tr("开", "on") : tr("关", "off") : String(v);
    return action + " · " + value(firstRead![i]) + " → " + value(changed.readings![i]);
  }
  if (kind === "change") {
    for (const point of last.objects) {
      const start = first.objects.find(o => o.objectId === point.objectId);
      if (!start) continue;
      const dx = point.x - start.x, dy = point.y - start.y;
      if (Math.hypot(dx, dy) < 0.03) continue;
      if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? tr("向右移动", "Moved right") : tr("向左移动", "Moved left");
      return dy > 0 ? tr("向下移动", "Moved down") : tr("向上移动", "Moved up");
    }
  }
  return action;
}

export function createRecentPlay(context: Context, available: () => boolean) {
  const { stage, shell, state, dom } = context;
  const bridge = stage.bridge;
  const row = dom.composerInput?.ownerDocument?.getElementById("recent-play");
  if (!row || !bridge?.observePlay) return;
  const add = row.querySelector("button")!;
  const older = row.querySelector<HTMLButtonElement>("[data-older]")!;
  const remove = row.querySelector<HTMLButtonElement>("[data-remove]")!;
  const clips: Clip[] = [];
  let pinned: Clip | undefined;
  let expired = false;
  let pinnedAt = 0;
  let activity = 0;
  let scope = "";
  let last: { frame: Frame; time: number } | undefined;
  let stop: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function binding(frame = bridge.getLastProjection()) {
    const snap = state.project.snapshot, current = stage.getCurrentPreview(), draft = context.creatorSession?.getSnapshot();
    if (!snap || state.shell.surface !== "workspace" || state.shell.activeTab !== "game" ||
        state.project.projectSwitching || !current || !draft || !frame ||
        snap.needsRepair || snap.busyByOtherProcess || shell.isSyncPendingSnapshot(snap) ||
        !shell.isCurrentWorkspaceRevision(snap) || stage.getAbState()?.active || state.stage.aiPreviewPending ||
        current.isPrebuiltSample || current.candidateId || current.isDraft || stage.isCandidatePreview() ||
        stage.getBridgeMode() !== "connected" || bridge.getOriginKind() !== "desktop_local" ||
        bridge.getTargetOrigin() !== current.origin || bridge.hasIncompleteObjectList() || !hasCompleteStageObjectList(frame) ||
        !current.revision || current.revision !== snap.pointers.previewRev ||
        snap.revisions.find(r => r.revision === current.revision)?.artifactDigestHex !== current.artifactDigestHex ||
        current.projectSessionId !== snap.projectSessionId || draft.projectSessionId !== snap.projectSessionId ||
        draft.projectId !== snap.project.projectId || !matchesStageDocument(snap, draft, frame.appliedRevision) ||
        !id.test(frame.sceneId) || !id.test(frame.phase) || !Number.isSafeInteger(frame.tick) || frame.tick < 0) return;
    const fields = { revision: current.revision, casVersion: snap.pointers.casVersion, artifactDigestHex: current.artifactDigestHex,
      projectSessionEpoch: draft.projectSessionEpoch, documentRevision: draft.documentRevision,
      sceneId: frame.sceneId, seed: frame.seed };
    return { fields, nonce: current.bridgeNonce, key: JSON.stringify([fields, frame.appliedRevision, stage.getMountGeneration(), snap.projectSessionId]) };
  }

  function render() {
    const now = performance.now();
    if (timer) clearTimeout(timer);
    while (clips.length && now - clips[0]!.at >= 12000) clips.shift();
    if (pinned && now - pinnedAt >= 90000) invalidate();
    const ready = clips.filter(c => c.frames.length >= 2);
    const latest = ready.at(-1);
    row!.classList.toggle("hidden", !pinned && !expired && (!latest || !available()));
    if (clips.length || pinned) timer = setTimeout(render, 1000);
    if (row!.classList.contains("hidden")) return;
    const selected = pinned ?? latest;
    const label = expired ? tr("片段已过期", "Moment expired") : pinned
      ? tr("已附 · ", "Attached · ") + describePlayAction(pinned) + (ready.includes(pinned) && ready.length > 1 ? " · " + (ready.indexOf(pinned) + 1) + "/" + ready.length : "")
      : tr("附上刚才 · ", "Attach · ") + describePlayAction(latest!);
    add.textContent = label;
    add.disabled = expired || Boolean(pinned);
    add.title = label + tr(" · 只附动作与画面变化数据，无截图或录屏", " · Action and stage data only, no images or video");
    older.hidden = expired || !ready.some(c => c !== selected);
    older.textContent = tr("换一下", "Cycle");
    remove.hidden = !(pinned || expired);
    remove.textContent = tr("移除", "Remove");
  }

  function pin(clip: Clip | undefined) {
    if (!clip || !available() || !valid() || performance.now() - clip.at >= 12000) return;
    pinned = clip;
    pinnedAt = performance.now();
    render();
    dom.composerInput.focus();
  }
  add.onclick = () => pin(clips.filter(c => c.frames.length >= 2).at(-1));
  older.onclick = () => {
    const ready = clips.filter(c => c.frames.length >= 2);
    const index = pinned ? ready.indexOf(pinned) : ready.length - 1;
    pin(ready[index - 1] ?? ready.at(-1));
  };
  remove.onclick = () => { pinned = undefined; expired = false; render(); };

  function invalidate() {
    if (pinned) expired = true;
    pinned = undefined;
    clips.length = 0;
    scope = "";
    last = undefined;
    stop?.();
    stop = undefined;
  }
  function reset() { invalidate(); render(); }
  function valid() {
    return !expired && binding()?.key === scope && (!pinned || performance.now() - pinnedAt < 90000);
  }
  const unmode = bridge.onModeChange(reset);
  function observe(frame: StageProjectionSnapshot) {
    const bound = binding(frame);
    if (!bound) { if (scope) reset(); return; }
    if (scope !== bound.key || last && frame.tick < last.frame.tick) {
      reset();
      scope = bound.key;
      stop = bridge.observePlay((gesture, before, after, duration, elapsed, start, end) => {
        if (state.shell.activeTab !== "game" || binding(before)?.key !== scope ||
            binding(after)?.key !== scope || after.tick < before.tick || gesture.action === "change") return;
        activity++;
        if (!valid() || shell.isAnyWriteRunning()) return;
        const now = performance.now() - elapsed;
        if (clips.at(-1)?.gesture.action === "change" && clips.at(-1)!.at >= now - duration - 300) clips.pop();
        if (now - (clips.at(-1)?.at ?? -Infinity) < 80) return;
        clips.push({ gesture, at: now, frames: [
          { ...samplePlayFrame(before, -duration, gesture), ...(start ? { readings: start } : {}) },
          { ...samplePlayFrame(after, elapsed, gesture), ...(end ? { readings: end } : {}) },
        ] });
        if (clips.length > 6) clips.shift();
        render();
      }, playMetricSlots(state.project.snapshot?.constraints));
    }
    const now = performance.now();
    // Existing sealed builds may only publish projections. Preserve the actual
    // transition without attributing it to an input the bridge did not observe.
    const prev = last?.frame;
    if (prev && (frame.phase !== prev.phase || frame.score !== prev.score || frame.hull !== prev.hull)) activity++;
    if (prev && now - last!.time <= 1500 && now - (clips.at(-1)?.at ?? -Infinity) > 1500 &&
        (frame.phase !== prev.phase || frame.score !== prev.score || frame.hull !== prev.hull ||
        prev.objects.some(b => frame.objects.some(o => o.objectId === b.objectId && o.screenBounds &&
          Math.hypot(o.screenBounds.x + o.screenBounds.w / 2 - b.x, o.screenBounds.y + o.screenBounds.h / 2 - b.y) > 0.04)))) {
      clips.push({ gesture: { action: "change" }, at: last!.time, frames: [prev] });
      if (clips.length > 6) clips.shift();
    }
    last = { frame: samplePlayFrame(frame, 0), time: now };
    let changed = false;
    for (const clip of clips) {
      if (clip === pinned || clip.frames.length >= 5) continue;
      const ms = Math.round(now - clip.at);
      if (ms < [0, 1, 160, 460, 1050][clip.frames.length]! || ms > 1800 || ms <= clip.frames.at(-1)!.ms || frame.tick < clip.frames.at(-1)!.tick) continue;
      clip.frames.push(samplePlayFrame(frame, ms, clip.gesture));
      changed = true;
    }
    if (changed) render();
  }
  const unproject = bridge.onProjection(observe);
  const unsession = context.creatorSession?.subscribe?.(() => {
    const frame = bridge.getLastProjection();
    if (frame) observe(frame);
  });

  return {
    render, reset,
    activity: () => activity,
    clear() { expired = false; pinned = undefined; reset(); },
    dispose() { invalidate(); if (timer) clearTimeout(timer); unmode(); unproject(); unsession?.(); },
    selected: () => pinned ?? (expired ? null : undefined),
    valid: (item: Clip) => pinned === item && available() && valid(),
    async prepare(item: Clip): Promise<PlayMoment | undefined> {
      const bound = binding();
      if (!bound || !valid() || pinned !== item) return;
      const proof = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bound.nonce));
      const mountProof = Array.from(new Uint8Array(proof), b => b.toString(16).padStart(2, "0")).join("");
      const parsed = PlayMomentSchema.safeParse({ ...bound.fields, mountProof, ...item.gesture, frames: item.frames });
      if (valid() && pinned === item && parsed.success) return parsed.data;
    },
  };
}
