import {
  FEEL_BOOKMARK_OPTIONS,
  isOnTuningStepGrid,
  resolveFeelParameter,
  type FeelBookmarkOption,
  type FeelCapabilityPack,
  type TuningParamSpec,
} from "@pressmake/protocol";
import {
  DRIVING_PHYSICS_PARAMETERS,
  FOLLOW_CAMERA_3C_PARAMETERS,
  DRIFT_FEEDBACK_PARAMETERS,
} from "@pressmake/three-runtime/capabilities/action-driving";
import {
  ORBIT_SHOWCASE_CAMERA_PARAMETERS,
  SURFACE_SCULPT_PAINT_PARAMETERS,
  TACTILE_MATERIAL_CRAFT_PARAMETERS,
} from "@pressmake/three-runtime/capabilities/tactile-object-studio";
import {
  MECHANISM_GRAPH_PARAMETERS,
  TURN_TICK_PUZZLE_PARAMETERS,
} from "@pressmake/three-runtime/capabilities/rule-puzzle-mechanics";
import type { RuntimeDeclaredParameterSpec } from "@pressmake/three-runtime/runtime-session";
import type { CreatorSessionClient } from "../session/creator-session-client.js";
import type { FeelABReplayResponse, PressMakeDesktopBridge, StudioProjectSnapshot } from "../types.js";
import { getActiveWorkbenchLocale, isEnLocale, tr } from "../i18n/runtime-locale.js";
import { localizeTuningSpecLabel } from "../tuning.js";
import { namedControl } from "./tuning-choices.js";

export { FEEL_BOOKMARK_OPTIONS, type FeelBookmarkOption };

type NumericSpec = Extract<TuningParamSpec, { type: "number" }>;
const declarations = (...modules: (readonly RuntimeDeclaredParameterSpec[])[]) =>
  new Map(modules.flat().map(spec => [spec.key, spec]));
const fixtures: Record<FeelCapabilityPack, ReadonlyMap<string, RuntimeDeclaredParameterSpec>> = {
  "action-driving": declarations(DRIVING_PHYSICS_PARAMETERS, FOLLOW_CAMERA_3C_PARAMETERS, DRIFT_FEEDBACK_PARAMETERS),
  "tactile-object-studio": declarations(ORBIT_SHOWCASE_CAMERA_PARAMETERS, TACTILE_MATERIAL_CRAFT_PARAMETERS, SURFACE_SCULPT_PAINT_PARAMETERS),
  "rule-puzzle-mechanics": declarations(MECHANISM_GRAPH_PARAMETERS, TURN_TICK_PUZZLE_PARAMETERS),
};

export function feelBenchmarksFor(spec: NumericSpec): readonly FeelBookmarkOption[] {
  return FEEL_BOOKMARK_OPTIONS.filter(({ pack }) => {
    const target = resolveFeelParameter(pack, fixtures[pack], spec.key, "number");
    // Only explicit aliases are range-normalized by the host. An exact key
    // with a different scale would silently clamp the player's values.
    return target && (target.key !== spec.key || (
      (target.min === undefined || spec.min >= target.min) &&
      (target.max === undefined || spec.max <= target.max) &&
      (!target.unit || !spec.unit || target.unit === spec.unit) &&
      (!target.step || spec.step >= target.step)
    ));
  });
}

export interface FeelABPanelOptions {
  readonly container: HTMLElement | null;
  readonly desktop: Pick<PressMakeDesktopBridge, "runFeelABReplay">;
  readonly creatorSession: CreatorSessionClient;
  readonly getProjectSnapshot: () => StudioProjectSnapshot | null;
  readonly getEffectiveParamValue?: (key: string, fallback: number | boolean) => number | boolean;
  readonly getMountGeneration?: () => number;
  readonly onAdopted?: (key: string, value: number) => void;
  readonly onPlay?: () => void;
  readonly showToast?: (msg: string, durationMs?: number) => void;
}

function suggestVariantB(spec: NumericSpec, value: number): number {
  const delta = Math.max(1, Math.round((spec.max - spec.min) * 0.18 / spec.step));
  const index = Math.round((value - spec.min) / spec.step);
  const up = spec.min + (index + delta) * spec.step;
  const next = up <= spec.max || value === spec.min ? Math.min(up, spec.max)
    : spec.min + Math.max(0, index - delta) * spec.step;
  return Number(next.toPrecision(13));
}

const METRIC_NAMES: Readonly<Record<string, string>> = {
  meanTurnRadiusMeters: "Turn radius", brakingDistanceMeters: "Braking distance",
  peakSpeedKmh: "Peak speed", peakAbsSlipRad: "Peak slip", cameraLagMeters: "Camera lag",
  inputResponseLatencyTicks: "Input delay", orbitSettleResidualRad: "Residual rotation",
  orbitPeakAngularVel: "Peak spin", orbitDistanceMeters: "View distance", alignedRatio: "Alignment",
  lastRecoveryDurationTicks: "Recovery time", movesRemaining: "Moves left",
};

interface Basis {
  sessionId: string;
  epoch: number;
  revision: number;
  mount: number | undefined;
  key: string;
  a: number;
  b: number;
}

export class FeelABPanel {
  private selectedBookmarkId = "";
  private selectedParamKey: string | null = null;
  private variantBValue: number | null = null;
  private lastResult: FeelABReplayResponse | null = null;
  private busy = false;
  private generation = 0;
  private comparisonBasis: Basis | null = null;
  private trial: (Basis & { operationId: string; confirmed: boolean }) | null = null;
  private errorText = "";

  constructor(private readonly opts: FeelABPanelOptions) {}

  private getNumericSpecs(): NumericSpec[] {
    const session = this.opts.creatorSession.getSnapshot();
    const project = this.opts.getProjectSnapshot();
    if (!project || !session || session.projectSessionId !== project.projectSessionId ||
        session.projectId !== project.project.projectId) return [];
    return session.documentView.specs.filter((s): s is NumericSpec => s.type === "number" && s.min < s.max);
  }

  private getCurrentValue(spec: NumericSpec): number {
    const value = this.opts.getEffectiveParamValue?.(spec.key, spec.defaultValue)
      ?? this.opts.creatorSession.getEffectiveParamValue(spec.key, spec.defaultValue);
    return typeof value === "number" ? value : spec.defaultValue;
  }

  private matches(basis: Basis, value: number): boolean {
    const session = this.opts.creatorSession.getSnapshot();
    const spec = this.getNumericSpecs().find(item => item.key === basis.key);
    return Boolean(spec && this.opts.creatorSession.canEditLive() &&
      session?.projectSessionId === basis.sessionId && session.projectSessionEpoch === basis.epoch &&
      session.documentRevision === basis.revision && this.opts.getMountGeneration?.() === basis.mount &&
      this.getCurrentValue(spec) === value);
  }

  private clearResult(): void {
    this.errorText = "";
    this.lastResult = null;
    this.comparisonBasis = null;
  }

  getLastResult(): FeelABReplayResponse | null {
    return this.currentComparison() ? this.lastResult : null;
  }

  reset(): void {
    this.generation += 1;
    this.busy = false;
    this.selectedBookmarkId = "";
    this.selectedParamKey = null;
    this.variantBValue = null;
    this.trial = null;
    this.clearResult();
    this.render();
  }

  private readBasis(): Basis | null {
    const session = this.opts.creatorSession.getSnapshot();
    const spec = this.getNumericSpecs().find(s => s.key === this.selectedParamKey);
    if (this.busy || !session?.projectSessionId || !spec || !this.opts.creatorSession.canEditLive()) return null;
    const a = this.getCurrentValue(spec);
    const b = this.variantBValue;
    if (b === null || b === a || !isOnTuningStepGrid(b, spec.min, spec.max, spec.step)) {
      this.errorText = tr(
        `请输入不同的值，范围 ${spec.min}–${spec.max}，步长 ${spec.step}。`,
        `Choose a different value from ${spec.min} to ${spec.max} in steps of ${spec.step}.`,
      );
      this.render();
      return null;
    }
    return {
      sessionId: session.projectSessionId, epoch: session.projectSessionEpoch, revision: session.documentRevision,
      mount: this.opts.getMountGeneration?.(), key: spec.key, a, b,
    };
  }

  private benchmarks(spec: NumericSpec): readonly FeelBookmarkOption[] {
    return typeof this.opts.desktop.runFeelABReplay === "function" ? feelBenchmarksFor(spec) : [];
  }

  async runComparison(): Promise<FeelABReplayResponse | null> {
    const basis = this.readBasis();
    const spec = this.getNumericSpecs().find(s => s.key === basis?.key);
    const bookmark = spec && this.benchmarks(spec).find(item => item.id === this.selectedBookmarkId);
    const project = this.opts.getProjectSnapshot();
    if (!basis || !project || !bookmark || !this.opts.desktop.runFeelABReplay) return null;
    const generation = ++this.generation;
    this.busy = true;
    this.clearResult();
    this.render();
    try {
      const res = await this.opts.desktop.runFeelABReplay({
        projectId: project.project.projectId,
        projectSessionId: basis.sessionId,
        bookmarkId: bookmark.id,
        variantA: { [basis.key]: basis.a },
        variantB: { [basis.key]: basis.b },
      });
      if (generation !== this.generation || !this.matches(basis, basis.a) ||
          this.variantBValue !== basis.b || res.projectId !== project.project.projectId ||
          res.bookmarkId !== bookmark.id || res.capabilityPack !== bookmark.pack ||
          res.variantA[basis.key] !== basis.a || res.variantB[basis.key] !== basis.b) return null;
      this.comparisonBasis = basis;
      this.lastResult = res;
      return res;
    } catch {
      if (generation === this.generation && this.matches(basis, basis.a)) {
        this.errorText = tr("示例对比暂不可用，仍可在游戏里试改。", "Example unavailable. You can still try the change in your game.");
      }
      return null;
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.render();
      }
    }
  }

  private currentComparison(): Basis | null {
    const basis = this.comparisonBasis;
    return basis && this.lastResult?.bookmarkId === this.selectedBookmarkId && basis.key === this.selectedParamKey &&
      this.variantBValue === basis.b && this.matches(basis, basis.a) ? basis : null;
  }

  async adoptVariantB(): Promise<boolean> {
    const basis = this.currentComparison();
    return basis ? this.apply(basis) : false;
  }

  private async apply(basis: Basis, restoreId?: string): Promise<boolean> {
    if (this.busy || !this.matches(basis, restoreId ? basis.b : basis.a)) return false;
    const generation = ++this.generation;
    this.busy = true;
    this.clearResult();
    this.render();
    const current = () => generation === this.generation &&
      this.opts.getProjectSnapshot()?.projectSessionId === basis.sessionId &&
      this.opts.creatorSession.getSnapshot()?.projectSessionEpoch === basis.epoch &&
      this.opts.getMountGeneration?.() === basis.mount;
    try {
      const outcome = restoreId ? await this.opts.creatorSession.undo(restoreId)
        : await this.opts.creatorSession.dispatchEdit({
          target: { kind: "param", key: basis.key },
          patch: { [basis.key]: basis.b },
          source: "slider",
          applyPolicy: "live",
          projectSessionEpoch: basis.epoch,
          expectedDocumentRevision: basis.revision,
          verifyRuntimeValue: true,
          beforeDispatch: () => current() && this.matches(basis, basis.a)
            ? { ok: true } : { ok: false, reason: "STALE_TRIAL" },
          label: tr("试改手感", "Try a change"),
        });
      if (!current()) return false;
      if (!outcome.ok || !outcome.result) {
        this.errorText = tr("草稿已变化或暂时无法修改，请检查当前值。", "The draft changed or is unavailable. Check the current value.");
        return false;
      }
      const { documentRevision, operationId } = outcome.result;
      if (this.opts.creatorSession.getSnapshot()?.documentRevision !== documentRevision) return false;
      const confirmed = Boolean(outcome.stageAckConfirmed && outcome.stageAck?.ok && outcome.stageAck.applyPolicy === "live");
      this.trial = restoreId ? null : { ...basis, revision: documentRevision, operationId, confirmed };
      this.variantBValue = basis.b;
      if (!restoreId) {
        const spec = this.getNumericSpecs().find(s => s.key === basis.key);
        if (spec) this.variantBValue = suggestVariantB(spec, basis.b);
      }
      this.opts.onAdopted?.(basis.key, restoreId ? basis.a : basis.b);
      this.opts.showToast?.(!confirmed ? tr("草稿已更新，舞台尚未确认。", "Draft updated. Stage confirmation pending.")
        : restoreId ? tr("已还原这次试改", "Change restored") : tr("已暂存，可以继续玩。", "Draft saved. Keep playing."), 2400);
      return true;
    } catch {
      if (current()) this.errorText = tr("调整未确认，请检查草稿或重新载入舞台。", "Change unconfirmed. Check the draft or reload the stage.");
      return false;
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.render();
      }
    }
  }

  render(): void {
    const root = this.opts.container;
    if (!root) return;
    const specs = this.getNumericSpecs();
    root.replaceChildren();
    const spec = specs.find(item => item.key === this.selectedParamKey) ?? specs[0];
    if (!spec) {
      root.classList.add("hidden");
      return;
    }
    root.classList.remove("hidden");
    const current = this.getCurrentValue(spec);
    if (this.lastResult && !this.currentComparison()) this.clearResult();
    const rendered = this.opts.creatorSession.getSnapshot()!;
    const mount = this.opts.getMountGeneration?.();
    const isCurrent = (el: HTMLElement) => {
      const session = this.opts.creatorSession.getSnapshot();
      return !this.busy && root.contains(el) && session &&
        this.opts.getProjectSnapshot()?.projectSessionId === rendered.projectSessionId &&
        session.projectSessionId === rendered.projectSessionId &&
        session.projectSessionEpoch === rendered.projectSessionEpoch && session.documentRevision === rendered.documentRevision &&
        this.opts.getMountGeneration?.() === mount && this.getCurrentValue(spec) === current;
    };
    if (this.selectedParamKey !== spec.key) {
      this.selectedParamKey = spec.key;
      this.variantBValue = suggestVariantB(spec, current);
    }
    const options = this.benchmarks(spec);
    if (!options.some(o => o.id === this.selectedBookmarkId)) this.selectedBookmarkId = options[0]?.id ?? "";
    const trial = this.trial && this.trial.key === spec.key && this.matches(this.trial, this.trial.b) ? this.trial : null;
    const head = document.createElement("div");
    head.className = "pm-ux-card-head";
    const title = document.createElement("h4");
    title.textContent = tr("试改手感", "Try a change");
    root.setAttribute("aria-label", title.textContent);
    head.append(title);
    const sub = document.createElement("p");
    sub.className = "pm-studio-muted";
    sub.textContent = trial ? (trial.confirmed
      ? tr("已暂存。继续玩，满意后再保存为新版。", "Draft saved. Keep playing and save a version when ready.")
      : tr("仅草稿已更新，舞台尚未确认。", "Draft updated. Stage confirmation pending."))
      : tr("直接在当前游戏里试，可还原这一步。", "Try it in this game. You can undo this step.");

    const controls = document.createElement("div");
    controls.className = "pm-feel-ab-controls";
    const select = (key: string, caption: string, items: readonly { id: string; name: string }[], selected: string,
      choose: (value: string) => void) => {
      const label = document.createElement("label");
      label.className = "pm-ux-field";
      label.textContent = caption;
      const input = document.createElement("select");
      input.className = "text-field pm-ux-select";
      input.dataset.feelControl = key;
      input.disabled = this.busy;
      for (const item of items) {
        const option = document.createElement("option");
        option.value = item.id;
        option.textContent = item.name;
        option.selected = item.id === selected;
        input.appendChild(option);
      }
      input.addEventListener("change", () => {
        if (!isCurrent(input)) return;
        choose(input.value);
        this.clearResult();
        this.render();
      });
      label.append(input);
      controls.append(label);
    };
    const locale = getActiveWorkbenchLocale();
    const describe = (s: NumericSpec) => namedControl(s, localizeTuningSpecLabel(s, locale), locale === "en-US");
    const names = describe(spec);
    const nameOf = (n: number) => names?.options.find(c => c.value === n)?.label ?? String(n);
    select("param", tr("调整项", "Parameter"), specs.map(s => ({
      id: s.key, name: describe(s)?.title ?? localizeTuningSpecLabel(s, locale),
    })), spec.key, key => {
      const next = specs.find(s => s.key === key);
      if (next) {
        this.selectedParamKey = key;
        this.variantBValue = suggestVariantB(next, this.getCurrentValue(next));
      }
    });
    if (options.length) {
      select("bookmark", tr("固定示例", "Fixed example"),
        options.map(b => ({ id: b.id, name: tr(b.label, b.labelEn) })),
        this.selectedBookmarkId, id => { this.selectedBookmarkId = id; });
    }

    const row = document.createElement("div");
    row.className = "pm-feel-ab-variants";
    const boxA = document.createElement("div");
    boxA.className = "pm-feel-variant-box";
    boxA.textContent = tr("当前值", "Current");
    const valueA = document.createElement("strong");
    valueA.dataset.feelVariantA = spec.key;
    valueA.textContent = names ? nameOf(current) : `${current}${spec.unit ? " " + spec.unit : ""}`;
    boxA.append(valueA);
    const boxB = document.createElement("label");
    boxB.className = "pm-feel-variant-box";
    boxB.textContent = tr("试改为", "Try");
    let input: HTMLInputElement | HTMLSelectElement;
    if (names) {
      input = document.createElement("select");
      for (const option of names.options) {
        const item = document.createElement("option");
        item.textContent = option.label;
        item.value = String(option.value);
        input.append(item);
      }
    } else {
      input = document.createElement("input");
      input.type = "number";
      input.min = String(spec.min);
      input.max = String(spec.max);
      input.step = String(spec.step);
    }
    input.className = "text-field pm-feel-b-input";
    input.dataset.feelControl = "variant-b";
    input.value = this.variantBValue === null ? "" : String(this.variantBValue);
    input.disabled = this.busy;
    input.addEventListener("input", () => {
      if (!isCurrent(input)) return;
      const value = input.value === "" ? NaN : Number(input.value);
      this.variantBValue = Number.isFinite(value) ? value : null;
      this.clearResult();
      root.querySelector?.(".pm-feel-ab-result")?.remove();
      root.querySelector?.(".pm-ux-alert")?.remove();
    });
    boxB.append(input);
    row.append(boxA, boxB);
    const actions = document.createElement("div");
    actions.className = "pm-feel-ab-actions";
    const button = (action: string, text: string, fn: () => void, primary = false) => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = primary ? "primary-btn" : "outline-btn";
      el.dataset.feelAction = action;
      el.textContent = text;
      el.disabled = this.busy || !this.opts.creatorSession.canEditLive();
      el.addEventListener("click", () => {
        if (!el.disabled && isCurrent(el)) fn();
      });
      actions.append(el);
    };
    button("adopt", tr("试改", "Try"), () => {
      if (this.lastResult) {
        void this.adoptVariantB();
        return;
      }
      const basis = this.readBasis();
      if (basis) void this.apply(basis);
    }, !trial);
    if (trial) {
      button("restore", tr(`还原到 ${nameOf(trial.a)}`, `Restore ${nameOf(trial.a)}`), () => void this.apply(trial, trial.operationId));
    }
    if (this.opts.onPlay) button("play", tr("继续玩", "Keep playing"), this.opts.onPlay, Boolean(trial));
    if (options.length) button("run", tr("对比示例", "Compare example"), () => void this.runComparison());
    root.append(head, sub, controls, row, actions);
    if (options.length) {
      const hint = document.createElement("p");
      hint.className = "pm-studio-muted";
      hint.textContent = tr("示例使用固定输入，不会重放你的操作。", "This is a fixed example. It does not replay your session.");
      root.append(hint);
    }
    if (this.errorText) {
      const error = document.createElement("div");
      error.className = "pm-ux-alert is-fail";
      error.textContent = this.errorText;
      root.append(error);
    }
    if (this.lastResult && this.currentComparison()) {
      const resBox = document.createElement("div");
      resBox.className = "pm-feel-ab-result";
      resBox.dataset.bookmarkId = this.lastResult.bookmarkId;

      const summaryLine = document.createElement("div");
      summaryLine.className = "pm-feel-ab-summary";
      summaryLine.textContent = this.lastResult.metrics.length === 0
        ? tr("这个示例没有可比较的指标。", "No metrics available for this example.")
        : this.lastResult.metrics.every(metric => metric.delta === 0)
          ? tr("这段示例的指标没有变化。", "No metric changed in this example.")
          : tr("固定示例的对比结果", "Fixed example results");
      resBox.appendChild(summaryLine);

      const table = document.createElement("table");
      table.className = "pm-feel-metrics-table";
      const thead = document.createElement("thead");
      const hRow = document.createElement("tr");
      for (const h of [tr("指标", "Metric"), tr("当前", "Now"), tr("试改", "Trial"), "Δ"]) {
        const th = document.createElement("th");
        th.textContent = h;
        hRow.appendChild(th);
      }
      thead.appendChild(hRow);
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      for (const m of this.lastResult.metrics) {
        const tr = document.createElement("tr");
        tr.dataset.metricKey = m.key;
        const unit = m.unit === "步" && isEnLocale() ? "moves" : m.unit;
        const unitSuffix = unit ? ` ${unit}` : "";

        const tdName = document.createElement("td");
        tdName.textContent = isEnLocale() ? (METRIC_NAMES[m.key] ?? "Metric") : m.labelZh;

        const tdA = document.createElement("td");
        tdA.textContent = `${m.valueA}${unitSuffix}`;

        const tdB = document.createElement("td");
        tdB.textContent = `${m.valueB}${unitSuffix}`;

        const tdDelta = document.createElement("td");
        const sign = m.delta > 0 ? "+" : "";
        tdDelta.textContent = `${sign}${m.delta}${unitSuffix}`;
        if (Math.abs(m.delta) > 1e-4) {
          tdDelta.className = "pm-delta-neutral";
        }

        tr.append(tdName, tdA, tdB, tdDelta);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      if (this.lastResult.metrics.length) resBox.appendChild(table);
      root.appendChild(resBox);
    }
  }
}

export function createFeelABPanel(options: FeelABPanelOptions): FeelABPanel {
  return new FeelABPanel(options);
}
