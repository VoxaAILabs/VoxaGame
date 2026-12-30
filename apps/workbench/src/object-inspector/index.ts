import type { WorkbenchAppContext } from "../app-context.js";
import { StageObjectInspectorPanel, type StageObjectInspectorOptions } from "../session/object-inspector.js";
import type { ProjectedStageObject } from "../types.js";
import { button, element } from "./elements.js";
import { placeInspector } from "./placement.js";
import { createView } from "./view.js";
import styles from "./object-inspector.css" with { type: "bytes" };

// Keep the stylesheet in the existing renderer bundle, including in packaged builds.
export class ObjectInspector extends StageObjectInspectorPanel {
  private readonly trigger = button("", "inspect");
  private readonly caption = element("span", "stage-hud-btn-label");
  private active: AbortController | null = null;
  private view: ReturnType<typeof createView> | null = null;
  private selected: ProjectedStageObject | null = null;
  private valid: (() => boolean) | null = null;
  private locale = "";

  isOpen() { return this.view !== null; }

  constructor(private readonly ctx: WorkbenchAppContext, options: StageObjectInspectorOptions) {
    super(options);
  }

  bind() {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(new TextDecoder().decode(styles));
    document.adoptedStyleSheets.push(sheet);
    this.trigger.id = "btn-object-inspect";
    this.trigger.className = "stage-hud-btn";
    this.trigger.setAttribute("aria-pressed", "false");
    this.trigger.append(this.caption);
    this.ctx.dom.stagePane.querySelector(".stage-hud-actions")!.before(this.trigger);
    this.trigger.onclick = () => {
      if (this.active) return this.dismiss();
      if (this.ctx.preview.isPickModeActive()) return this.ctx.preview.clearSelectionUi();
      this.ctx.preview.setPickMode(true);
      this.begin(true);
    };
    this.refresh();
  }

  refresh() {
    const { state, stage, settings } = this.ctx;
    this.trigger.hidden = state.shell.activeTab !== "game" || !stage.getCurrentPreview();
    this.trigger.disabled = this.trigger.hidden || stage.getBridgeMode() !== "connected" ||
      state.project.projectSwitching || state.shell.surface !== "workspace";
    if (this.locale !== settings.getLocale()) {
      this.locale = settings.getLocale();
      this.caption.textContent = settings.t("inspect.inspect");
      this.trigger.title = settings.t("inspect.hint");
      this.dismiss();
    }
    if (this.trigger.disabled || (this.valid && !this.valid())) this.dismiss();
    this.view?.refresh();
  }

  private begin(toolbar: boolean) {
    const { dom, stage } = this.ctx;
    this.active = new AbortController();
    const { signal } = this.active;
    this.trigger.setAttribute("aria-pressed", "true");
    if (toolbar) dom.appWindow.classList.add("oi-inspecting");
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.isComposing || document.querySelector(".modal-backdrop.open")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      this.dismiss();
      this.trigger.focus({ preventScroll: true });
    }, { capture: true, signal });
    document.addEventListener("pointerdown", event => {
      const target = event.target;
      if (!(target instanceof Node) || this.trigger.contains(target) || this.view?.root.contains(target) ||
          dom.pickOverlay.contains(target) || dom.selectionChip.contains(target) ||
          document.getElementById("pick-mode-banner")?.contains(target) ||
          document.querySelector(".modal-backdrop.open")) return;
      this.dismiss();
    }, { capture: true, signal });
    // A chip action takes ownership of the selection (e.g. focus a tuning row).
    dom.selectionChip.addEventListener("click", () => this.reset(), { capture: true, signal });
    const observer = new MutationObserver(() => {
      if (!this.view && !this.ctx.preview.isPickModeActive()) this.reset();
    });
    observer.observe(dom.pickOverlay, { attributeFilter: ["class"] });
    signal.addEventListener("abort", () => observer.disconnect());
    let tracked = false;
    const unsubscribe = stage.bridge.onProjection(projection => {
      if (!this.selected) return;
      const match = projection.objects.find(o => o.objectId === this.selected?.objectId);
      // Some older games return hits without listing them in their projections.
      // Once listed, invalidate a vanished or rebound target instead of editing stale data.
      if (!this.valid?.() || (projection.selectedObjectId && projection.selectedObjectId !== this.selected.objectId) ||
          (tracked && !match) || match?.visible === false || (match && "pickable" in match && match.pickable === false) ||
          (match && (match.label !== this.selected.label || match.assetSlotId !== this.selected.assetSlotId))) {
        this.dismiss();
      } else if (match) {
        tracked = true;
        this.selected = match;
        this.position();
      }
    });
    signal.addEventListener("abort", unsubscribe);
    return this.active;
  }

  private reset() {
    this.active?.abort();
    this.active = null;
    this.valid = null;
    this.selected = null;
    this.view?.dispose();
    this.view?.root.remove();
    this.view = null;
    this.trigger.setAttribute("aria-pressed", "false");
    const { dom } = this.ctx;
    dom.appWindow.classList.remove("oi-inspecting", "oi-open", "oi-reserved");
    dom.stageFrameBox.querySelector(".oi-guard")?.remove();
  }

  dismiss() {
    if (!this.active) return;
    this.reset();
    this.ctx.preview.clearSelectionUi();
  }

  override render(object: ProjectedStageObject | null) {
    const { preview, dom, stage, state } = this.ctx;
    if (!object) {
      if (this.view) this.reset();
      super.render(null);
      return;
    }
    if (this.selected && object.objectId === this.selected.objectId) {
      if (!this.valid?.() || object.assetSlotId !== this.selected.assetSlotId) return this.dismiss();
      this.selected = object;
      this.position();
      return;
    }
    if (this.view) this.reset();
    // Bookmark navigation, restored selections and developer properties keep their original panel.
    const snap = state.project.snapshot;
    const mounted = stage.getCurrentPreview();
    if (!snap || !mounted || !preview.isPickModeActive() || state.shell.activeTab !== "game") {
      super.render(object);
      return;
    }
    super.render(null);
    const { signal } = this.active ?? this.begin(false);
    const generation = stage.getMountGeneration();
    const sceneId = object.sceneId ?? stage.getLastProjection()?.sceneId ?? mounted.sceneId;
    const current = () => !signal.aborted && this.ctx.shell.isCurrentWorkspaceRevision(snap) &&
      stage.getBridgeMode() === "connected" && mounted.projectSessionId === snap.projectSessionId &&
      stage.getMountGeneration() === generation && stage.getCurrentPreview() === mounted &&
      (stage.getLastProjection()?.sceneId ?? sceneId) === sceneId &&
      state.stage.selectedObject?.objectId === object.objectId && state.stage.selectedObject.label === object.label;
    this.valid = current;
    this.selected = object;
    this.view = createView(this.ctx, snap, object, sceneId, current, () => this.dismiss(), () => {
      this.reset();
      super.render(object);
    });
    dom.appWindow.classList.add("oi-open");
    const guard = element("div", "oi-guard");
    guard.append(element("div", "oi-marker"));
    dom.stageFrameBox.append(guard);
    dom.appWindow.append(this.view.root);
    const observer = new ResizeObserver(this.position);
    observer.observe(dom.stageFrame);
    observer.observe(this.view.root);
    signal.addEventListener("abort", () => observer.disconnect());
    window.addEventListener("resize", this.position, { signal });
    this.position();
    this.view?.root.focus({ preventScroll: true });
  }

  private readonly position = () => {
    if (!this.view || !this.selected) return;
    const { dom } = this.ctx;
    this.view.update(this.selected);
    const frame = dom.stageFrame.getBoundingClientRect();
    const source = this.selected.screenBounds;
    let bounds = source;
    if (source && !this.selected.props?.["pm:padded"] && frame.width && frame.height) {
      const dx = 10 / frame.width, dy = 10 / frame.height;
      const x = Math.max(0, source.x - dx), y = Math.max(0, source.y - dy);
      bounds = { x, y, w: Math.min(1, source.x + source.w + dx) - x, h: Math.min(1, source.y + source.h + dy) - y };
    }
    const marker = dom.stageFrameBox.querySelector<HTMLElement>(".oi-marker");
    if (marker) {
      marker.hidden = !bounds;
      if (bounds) Object.assign(marker.style, {
        left: `${bounds.x * 100}%`, top: `${bounds.y * 100}%`,
        width: `${bounds.w * 100}%`, height: `${bounds.h * 100}%`,
      });
    }
    const { root } = this.view;
    const measure = () => placeInspector(dom.stageFrame.getBoundingClientRect(), bounds,
      { width: window.innerWidth, height: window.innerHeight },
      { width: 318, height: root.offsetHeight });
    let box = measure();
    if (!box) {
      dom.appWindow.classList.add("oi-reserved");
      box = measure();
    }
    if (!box) return this.dismiss();
    Object.assign(root.style, {
      left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, maxHeight: `${box.maxHeight}px`,
    });
  };
}
