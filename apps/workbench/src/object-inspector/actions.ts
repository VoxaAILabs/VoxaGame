import type { AssetSlotEntry, EditCommandTarget, TuningParamSpec } from "@pressmake/protocol";
import type { I18nKey } from "../i18n.js";
import type { WorkbenchAppContext } from "../app-context.js";
import type { ProjectedStageObject, StudioProjectSnapshot } from "../types.js";
import { localizeTuningSpecLabel } from "../tuning.js";

export function boundSlot(object: ProjectedStageObject, slots: readonly AssetSlotEntry[]) {
  return slots.find(slot => slot.slotId === object.assetSlotId && slot.kind !== "audio");
}

export function tuningSpecs(object: ProjectedStageObject, specs: readonly TuningParamSpec[]) {
  const numeric = specs.filter(spec => spec.type === "number");
  if (object.tuningKeys?.length) {
    const keys = new Set(object.tuningKeys);
    return numeric.filter(spec => keys.has(spec.key));
  }
  // Undeclared controls are game-wide. Never infer ownership from the first parameter.
  return numeric.filter(spec => spec.category === "feel");
}

export function canEdit(ctx: WorkbenchAppContext, snap: StudioProjectSnapshot) {
  const preview = ctx.stage.getCurrentPreview();
  return Boolean(preview && preview.projectSessionId === snap.projectSessionId &&
    !preview.isDraft && !preview.candidateId && preview.revision === snap.pointers.previewRev &&
    !ctx.stage.getAbState()?.active && !ctx.shell.isAnyWriteRunning() &&
    !ctx.state.project.projectSwitching && !ctx.state.stage.aiPreviewPending &&
    !snap.activeTurn && !snap.needsRepair && !snap.busyByOtherProcess &&
    !ctx.shell.isSyncPendingSnapshot(snap) && ctx.shell.isCurrentWorkspaceRevision(snap));
}

export interface Control {
  target: EditCommandTarget;
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  initial: number;
  current: number;
  shared?: boolean;
}

const commonLabels = new Map<string, I18nKey>([
  ["drivespeed", "inspect.param.driveSpeed"],
  ["topspeed", "inspect.param.driveSpeed"],
  ["turnrate", "inspect.param.turnRate"],
  ["steering", "inspect.param.turnRate"],
  ["boostthrust", "inspect.param.boostThrust"],
  ["driftgrip", "inspect.param.driftGrip"],
  ["mass", "inspect.param.mass"],
  ["knockback", "inspect.param.knockback"],
  ["hull", "inspect.param.hull"],
  ["maxhull", "inspect.param.hull"],
  ["camerafov", "inspect.param.cameraFov"],
  ["fov", "inspect.param.cameraFov"],
  ["mixlevel", "inspect.param.mixLevel"],
  ["volume", "inspect.param.mixLevel"],
  ["speed", "inspect.param.speed"],
  ["runspeed", "inspect.param.runSpeed"],
  ["movespeed", "inspect.param.moveSpeed"],
  ["jumpheight", "inspect.param.jumpHeight"],
  ["acceleration", "inspect.param.acceleration"],
  ["gravity", "inspect.param.gravity"],
  ["grip", "inspect.param.grip"],
  ["brakeforce", "inspect.param.brakeForce"],
  ["friction", "inspect.param.friction"],
  ["health", "inspect.param.health"],
  ["damage", "inspect.param.damage"],
  ["roughness", "inspect.param.roughness"],
  ["metalness", "inspect.param.metalness"],
]);

export function controlLabel(
  ctx: WorkbenchAppContext, object: ProjectedStageObject,
  spec: { key: string; label?: string | undefined; labelZh?: string | undefined; labelEn?: string | undefined },
) {
  const locale = ctx.settings.getLocale();
  const zh = locale === "zh-CN";
  const custom = object.props?.[(zh ? "pm:zh:" : "pm:en:") + spec.key] ?? (zh ? spec.labelZh : spec.labelEn);
  if (typeof custom === "string" && custom.trim()) return custom.trim();
  const label = spec.label?.trim() || spec.key;
  if (zh && /\p{Script=Han}/u.test(label)) return label;
  const match = (value: string) => commonLabels.get(value.toLowerCase().replace(/[ _-]/g, ""));
  const key = match(label) ?? (zh || label === spec.key || /\p{Script=Han}/u.test(label) ? match(spec.key) : undefined);
  return key ? ctx.settings.t(key) : localizeTuningSpecLabel({ key: spec.key, label }, locale);
}

export function controlsFor(ctx: WorkbenchAppContext, snap: StudioProjectSnapshot, object: ProjectedStageObject) {
  const controls: Control[] = [];
  const session = ctx.creatorSession;
  if (session?.isSupported()) {
    const entity = session.getSnapshot()?.documentView.entities.find(e => e.entityId === object.objectId);
    for (const prop of object.editableProps ?? entity?.editableProps ?? []) {
      if (prop.type !== "number" || prop.applyPolicy === "next_restart") continue;
      const current = entity?.props[prop.key] ?? object.props?.[prop.key] ?? prop.defaultValue;
      if (typeof current !== "number") continue;
      const kind = prop.group === "transform" || prop.group === "material" || prop.group === "camera"
        ? prop.group : "entity_prop";
      controls.push({
        target: { kind, entityId: object.objectId }, key: prop.key, label: controlLabel(ctx, object, prop),
        min: prop.min ?? Math.min(0, current), max: prop.max ?? Math.max(10, current), step: prop.step ?? 0.1,
        initial: current, current,
      });
    }
  }
  for (const spec of tuningSpecs(object, snap.config?.specs ?? [])) {
    const initial = Number(snap.config?.values[spec.key] ?? spec.defaultValue);
    const draft = ctx.state.tuning.draftValues[spec.key] ?? initial;
    controls.push({
      target: { kind: "param", key: spec.key }, key: spec.key,
      label: controlLabel(ctx, object, spec),
      min: spec.min, max: spec.max, step: spec.step, initial,
      current: Number(session?.getEffectiveParamValue(spec.key, draft) ?? draft),
      shared: !object.tuningKeys?.length,
    });
  }
  return controls;
}

export async function applyControl(
  ctx: WorkbenchAppContext, snap: StudioProjectSnapshot, control: Control,
  value: number, coalesceKey: string, current: () => boolean,
) {
  if (!current() || !canEdit(ctx, snap)) return null;
  const { key, target } = control;
  const patch = { [key]: value };
  if (ctx.creatorSession?.isSupported()) {
    const result = await ctx.creatorSession.dispatchEdit({
      source: "inspector", target, patch, coalesceKey, label: control.label,
      beforeDispatch: () => current() ? { ok: true } : { ok: false, reason: "Selection changed" },
    });
    const normalized = result.result?.normalizedPatch?.[key];
    if (!result.ok || typeof normalized !== "number") return null;
    return { value: normalized, confirmed: result.stageAckConfirmed === true };
  }
  if (target.kind !== "param") return null;
  const result = await ctx.stage.bridge.tune(patch);
  const applied = result?.tuning?.[key];
  if (!result?.appliedKeys.includes(key) || typeof applied !== "number") return null;
  if (current() && ctx.shell.isCurrentWorkspaceRevision(snap)) {
    ctx.tuning.setDraftParam(key, applied);
    ctx.tuning.renderTuningPanel();
    ctx.shell.updateStatusChrome();
  }
  return { value: applied, confirmed: true };
}

export function createPromptSender(
  ctx: WorkbenchAppContext, object: ProjectedStageObject, sceneId: string,
  current: () => boolean, dismiss: () => void,
) {
  let pending = false;
  return async (text: string) => {
    const prompt = text.trim();
    if (pending || !prompt || !current()) return;
    pending = true;
    const { objectId, label, kind } = object;
    const session = ctx.state.project.snapshot?.projectSessionId;
    let started = false;
    try {
      await ctx.creatorSession?.flushPendingEdits();
      if (!current()) return;
      await ctx.turns.runAiAgentTurn(prompt, {
        selectedObject: { sceneId, objectId, label, kind },
        beforeSubmit: current,
        onStarted: () => {
          if (started || session !== ctx.state.project.snapshot?.projectSessionId) return;
          started = true;
          ctx.stream.addNote("user", `[${label}] ${prompt}`);
          if (current()) dismiss();
        },
      });
    } finally {
      pending = false;
    }
  };
}
