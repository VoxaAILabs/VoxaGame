/**
 * Generic Stage Direct-Edit Bridge for 2D & 3D games.
 *
 * Provides:
 * - Z-index / depth-sorted hit-testing (`pickAt`, `pickAllAt`) over normalized `[0..1]` bounds
 * - Explicit per-object declarations (`tuningKeys`, `assetSlotId`, `editableProps`)
 * - Validated live patch callbacks for both global tuning keys and per-object properties
 * - Workbench `MessagePort` / `pm:bridge:*` protocol adapter that degrades cleanly without DOM globals
 */

import { bindStageRecordingAudio, type StageRecordingAudioSource } from "./stage-recording-audio.js";

export type {
  StageRecordingAudioBinding, StageRecordingAudioChunk, StageRecordingAudioControl,
  StageRecordingAudioSource, StageRecordingAudioStatus,
} from "./stage-recording-audio.js";

/** Type-only protocol access via the SDK's existing StageDirectEditBridge export. */
export declare namespace StageDirectEditBridge {
  type RecordingAudioSource = StageRecordingAudioSource;
  type RecordingAudioBinding = import("./stage-recording-audio.js").StageRecordingAudioBinding;
  type RecordingAudioControl = import("./stage-recording-audio.js").StageRecordingAudioControl;
  type RecordingAudioStatus = import("./stage-recording-audio.js").StageRecordingAudioStatus;
  type RecordingAudioChunk = import("./stage-recording-audio.js").StageRecordingAudioChunk;
}

export interface StageNormalizedRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type StageEditablePropType = "number" | "boolean" | "string" | "color";

export type StageEditablePropGroup = "prop" | "camera" | "material" | "transform";

export type StageEditApplyPolicy = "live" | "next_restart";

export type StageEditablePropValue = string | number | boolean | null;

interface StageLocalizedLabel {
  readonly labelZh?: string;
  readonly labelEn?: string;
}

export interface StageEditablePropSpec extends StageLocalizedLabel {
  readonly key: string;
  readonly label?: string;
  readonly group?: StageEditablePropGroup;
  readonly type: StageEditablePropType;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly unit?: string;
  readonly options?: readonly string[];
  readonly defaultValue?: StageEditablePropValue;
  readonly applyPolicy?: StageEditApplyPolicy;
  readonly aliases?: readonly string[];
}

export interface StagePatchAck {
  readonly ok: boolean;
  readonly operationId?: string;
  readonly appliedRevision: number;
  readonly entityId: string;
  readonly appliedProps: Record<string, StageEditablePropValue>;
  readonly applyPolicy: StageEditApplyPolicy;
  readonly error?: string;
}

export interface StageTuningParamSpec extends StageLocalizedLabel {
  readonly key: string;
  readonly type: "number" | "boolean";
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
}

export interface StageDirectEditObject extends StageLocalizedLabel {
  readonly objectId: string;
  readonly sceneId?: string;
  readonly label: string;
  readonly kind: string;
  readonly screenBounds?: StageNormalizedRect;
  /** Live declarations, independent of files or manifest slots. */
  readonly inspector?: {
    readonly proceduralAudio?: "declared" | "active" | "muted";
    readonly material?: "procedural" | "procedural-pbr";
    readonly tuningLabels?: Readonly<Record<string, StageLocalizedLabel>>;
  };
  /** Render stacking order: higher `zIndex` sits visually in front. */
  readonly zIndex?: number;
  /** Secondary depth order (higher wins in `"higher-first"`, smaller wins in `"lower-first"`). */
  readonly depth?: number;
  readonly visible?: boolean;
  readonly pickable?: boolean;
  readonly parentId?: string;
  readonly worldPos?: { readonly x: number; readonly y: number; readonly z?: number };
  /** Explicit `src/config.json` tuning parameter keys exposed when this object is selected. */
  readonly tuningKeys?: readonly string[];
  /** Explicit `src/assets.manifest.json` asset slot ID bound to this object. */
  readonly assetSlotId?: string;
  /** Explicit live-editable object property schema. */
  readonly editableProps?: readonly StageEditablePropSpec[];
  /** Current property values shown in the inspector. */
  readonly props?: Readonly<Record<string, StageEditablePropValue>>;
  /** Optional natural-language aliases for this entity. */
  readonly aliases?: readonly string[];
}

export interface StageLivePatchEvent {
  readonly target: "tuning" | "object";
  readonly objectId?: string;
  readonly operationId?: string;
  readonly appliedRevision?: number;
  readonly applyPolicy?: StageEditApplyPolicy;
  readonly appliedKeys: readonly string[];
  readonly patch: Readonly<Record<string, StageEditablePropValue>>;
  readonly tuning?: Readonly<Record<string, number | boolean>>;
  readonly props?: Readonly<Record<string, StageEditablePropValue>>;
}

interface StageViewport {
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly dpr: number;
  /** Game pixels, in iframe client CSS coordinates. */
  readonly contentRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

export interface StageStateSummary {
  readonly sceneId: string;
  readonly seed: number;
  readonly phase: string;
  readonly tick: number;
  readonly score?: number;
  readonly ringsPassed?: number;
  readonly totalRings?: number;
  readonly hull?: number;
  readonly maxHull?: number;
  readonly boostCharge?: number;
  readonly viewport?: StageViewport;
}

export interface StageObjectInspection {
  readonly object: StageDirectEditObject;
  readonly tuningKeys: readonly string[];
  readonly assetSlotId: string | null;
  readonly editableProps: readonly StageEditablePropSpec[];
  readonly tuningValues: Record<string, number | boolean>;
  readonly propValues: Record<string, StageEditablePropValue>;
}

export interface StagePickOptions {
  /** Overrides bridge-level `hitPadding` for this query (`0` disables padded hits). */
  hitPadding?: number;
  /** Overrides bridge-level `depthOrder` (`"higher-first"` by default). */
  depthOrder?: "higher-first" | "lower-first";
  /** Optional filter predicate (e.g. pick only objects with an `assetSlotId`). */
  predicate?: (obj: StageDirectEditObject) => boolean;
}

export interface ApplyTuningPatchOptions {
  /** When true and `objectId` (or selected object) declares `tuningKeys`, restrict accepted keys to that set. */
  scopeToObject?: boolean;
  objectId?: string;
  documentRevision?: number;
  operationId?: string;
  applyPolicy?: StageEditApplyPolicy;
}

export interface ApplyObjectPatchOptions {
  documentRevision?: number;
  operationId?: string;
  applyPolicy?: StageEditApplyPolicy;
}

export interface TuningPatchResult {
  readonly ok: boolean;
  readonly appliedKeys: string[];
  readonly rejectedKeys: string[];
  readonly tuning: Record<string, number | boolean>;
  readonly appliedRevision: number;
  readonly operationId?: string;
  readonly ack: StagePatchAck;
}

export interface ObjectPatchResult {
  readonly ok: boolean;
  readonly objectId: string;
  readonly appliedKeys: string[];
  readonly rejectedKeys: string[];
  readonly props: Record<string, StageEditablePropValue>;
  readonly appliedRevision: number;
  readonly applyPolicy: StageEditApplyPolicy;
  readonly operationId?: string;
  readonly ack: StagePatchAck;
  readonly error?: string;
}

export interface LiveObjectPatchCallbackResult {
  readonly ok?: boolean;
  readonly props?: Record<string, StageEditablePropValue>;
  readonly appliedRevision?: number;
  readonly applyPolicy?: StageEditApplyPolicy;
  readonly error?: string;
}

export interface StagePortMessageEvent {
  readonly data: unknown;
}

export interface StagePortLike<TEvent extends StagePortMessageEvent = StagePortMessageEvent> {
  onmessage: ((this: any, ev: TEvent) => unknown) | null;
  postMessage(message: unknown): void;
  start?(): void;
  close?(): void;
}

export interface InitialEditableDocumentLike {
  readonly schemaVersion?: number;
  readonly cameraEntityId?: string;
  readonly entities?: readonly {
    readonly entityId?: string;
    readonly props?: Readonly<Record<string, unknown>>;
  }[];
  readonly entityPatchOverlay?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface StageDirectEditBridgeOptions {
  /** Optional createAssetStudy for author inspection. Reset on restart with other diagnostics. */
  assetStudy?: Pick<ReturnType<typeof import("./asset-study.js").createAssetStudy>, "sample">;
  getObjects: () => readonly StageDirectEditObject[];
  /** Return the full model root, active camera and a reusable THREE.Box3 scratch box.
   * Scene references stay in the game. Omit for 2D or pre-projected objects. */
  getObject3D?: (objectId: string) => StageProjection3D | null | undefined;
  tuningSpecs?: readonly StageTuningParamSpec[];
  getTuning?: () => Record<string, number | boolean>;
  /** Optional pre-loaded `src/editable-document.json` payload; defaults to `#pm-editable-document` in DOM when present. */
  initialEditableDocument?: InitialEditableDocumentLike | null;
  /** Disable automatic boot hydration from `#pm-editable-document` / `initialEditableDocument` when false. */
  applyInitialEditableDocument?: boolean;
  onLiveTuningPatch?: (
    patch: Record<string, number | boolean>,
    meta: {
      readonly appliedKeys: readonly string[];
      readonly objectId: string | null;
      readonly documentRevision?: number;
      readonly operationId?: string;
      readonly applyPolicy?: StageEditApplyPolicy;
    },
  ) => void | Record<string, number | boolean>;
  onLiveObjectPatch?: (
    objectId: string,
    patch: Record<string, StageEditablePropValue>,
    meta: {
      readonly appliedKeys: readonly string[];
      readonly object: StageDirectEditObject;
      readonly documentRevision?: number;
      readonly operationId?: string;
      readonly applyPolicy: StageEditApplyPolicy;
    },
  ) => void | Record<string, StageEditablePropValue> | LiveObjectPatchCallbackResult;
  onLivePatch?: (event: StageLivePatchEvent) => void;
  onSelectObject?: (objectId: string | null, object: StageDirectEditObject | null) => void;
  onRestart?: (seed?: number, autoPlay?: boolean) => void;
  getStateSummary?: () => StageStateSummary;
  isReady?: () => boolean;
  clearInputs?: () => void;
  suspendAudio?: () => void;
  /** Opt in to authenticated preview recordings with an AudioDirector or the game's final post-mute mix. */
  recordingAudio?: StageRecordingAudioSource;
  /** Normalized slop around `screenBounds` for touch/small targets. Default `0.016`. */
  hitPadding?: number;
  /** `"higher-first"` (2D zIndex/Phaser depth, default) or `"lower-first"` (camera distance). */
  depthOrder?: "higher-first" | "lower-first";
  /** Explicit HTTP(S) loopback harness origins only, including the exact port. */
  testParentOrigin?: string;
  /** Older host configuration, subject to the same loopback restriction. */
  trustedOrigins?: readonly string[];
}

function readGameCanvasRect(viewport: StageViewport): StageViewport["contentRect"] {
  if (viewport.contentRect || typeof document === "undefined") return viewport.contentRect;
  const canvases = Array.from(document.querySelectorAll("canvas")).filter((canvas) => {
    const style = window.getComputedStyle(canvas);
    const rect = canvas.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1 && style.visibility === "visible" && Number(style.opacity) > 0;
  });
  if (canvases.length !== 1) return undefined;
  const canvas = canvases[0]!;
  const style = window.getComputedStyle(canvas);
  const { left, top, width, height } = canvas.getBoundingClientRect();
  if (style.objectFit !== "fill" || canvas.clientLeft || canvas.clientTop ||
      Math.abs(canvas.clientWidth - width) > 1 || Math.abs(canvas.clientHeight - height) > 1) return undefined;
  return { x: left, y: top, width, height };
}

export interface StageProjectionPayload {
  readonly type: "pm:bridge:projection";
  readonly protocolVersion: 1;
  readonly sceneId: string;
  readonly seed: number;
  readonly phase: string;
  readonly tick: number;
  readonly score: number;
  readonly ringsPassed: number;
  readonly totalRings: number;
  readonly hull: number;
  readonly maxHull: number;
  readonly boostCharge: number;
  readonly selectedObjectId: string | null;
  readonly appliedRevision: number;
  readonly viewport: StageViewport;
  readonly objects: StageDirectEditObject[];
}

export interface StageDirectEditBridge {
  getObjects(): StageDirectEditObject[];
  getSelectedObjectId(): string | null;
  getAppliedRevision(): number;
  selectObject(objectId: string | null): StageDirectEditObject | null;
  pickAt(normX: number, normY: number, options?: StagePickOptions): StageDirectEditObject | null;
  pickAllAt(normX: number, normY: number, options?: StagePickOptions): StageDirectEditObject[];
  inspectObject(objectId: string): StageObjectInspection | null;
  applyTuningPatch(
    rawPatch: Readonly<Record<string, unknown>>,
    options?: ApplyTuningPatchOptions,
  ): TuningPatchResult;
  applyObjectPatch(
    objectId: string,
    rawPatch: Readonly<Record<string, unknown>>,
    options?: ApplyObjectPatchOptions,
  ): ObjectPatchResult;
  /** Applies any unhydrated initial `src/editable-document.json` entity patches to matching live objects. */
  hydrateInitialDocument(): number;
  buildProjection(): StageProjectionPayload;
  /** Shared tuning transport for templates that handle their own selection and picking. */
  handleTuningMessage(msg: Record<string, unknown>, port: Pick<StagePortLike, "postMessage">,
    readProjection?: () => unknown): boolean;
  /** Attach a Workbench `MessagePort` directly (usable in headless tests or custom transport). */
  attachPort<TEvent extends StagePortMessageEvent = StagePortMessageEvent>(port: StagePortLike<TEvent>, onDetach?: () => void): () => void;
  /** Mount onto a browser `window` matching the `?pm_bridge=1` iframe handshake; returns a disposer. */
  mountPreviewBridge(): () => void;
  dispose(): void;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TRUSTED_WORKBENCH_ORIGIN = "pressmake://workbench";
const DEFAULT_HIT_PADDING = 0.016;
const PROJECTION_INTERVAL_MS = 80;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

// Only the already connected private preview can request this feed. Observe
// gestures on a game canvas, never document/window keys or editable elements.
function observeCanvasActions(port: Pick<StagePortLike, "postMessage">, project: () => unknown, slots: unknown) {
  if (typeof window === "undefined" || window.parent === window ||
      !isLocalPreviewHost(window.location.hostname) ||
      new URLSearchParams(window.location.search).get("pm_bridge") !== "1") return;
  const controller = new AbortController();
  const options = { passive: true, capture: true, signal: controller.signal };
  const point = (e: PointerEvent) => ({
    x: Math.round(1000 * e.clientX / window.innerWidth) / 1000,
    y: Math.round(1000 * e.clientY / window.innerHeight) / 1000,
  });
  const names = Array.isArray(slots) ? slots.slice(0, 4) : [];
  const sample = () => {
    // Retain only positional fields, even while a pointer is held. A full
    // inspector frame may include labels, editable strings or large overlays.
    const raw = project() as StageProjectionPayload;
    const { sceneId, seed, tick, phase, score, hull, appliedRevision, viewport } = raw;
    const objects = raw.objects.slice(0, 128).flatMap(o => {
      const b = o.screenBounds;
      if (!b || o.visible === false || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(o.objectId) ||
          (o.sceneId && o.sceneId !== sceneId)) return [];
      return [{ objectId: o.objectId, label: "", kind: "", screenBounds: { x: b.x, y: b.y, w: b.w, h: b.h } }];
    });
    const frame = { protocolVersion: 1, sceneId, seed, tick, phase, score, hull, appliedRevision, objects,
      ringsPassed: 0, totalRings: 0, maxHull: 0, boostCharge: 0, selectedObjectId: null,
      viewport: { cssWidth: viewport.cssWidth, cssHeight: viewport.cssHeight, dpr: viewport.dpr } };
    if (!names.length) return { frame };
    try {
      const hook = (window as Window & { __PRESSMAKE__?: { getSnapshot?(): {
        sceneId: string; seed: number; tick: number; metrics?: Record<string, unknown>;
      } } }).__PRESSMAKE__;
      const snap = hook?.getSnapshot?.();
      if (snap && snap.sceneId === frame.sceneId && snap.seed === frame.seed && snap.tick === frame.tick) {
        const readings = names.map(name => {
          if (!snap.metrics || typeof name !== "string" || !isSafeKey(name) || name.length > 64 ||
              !Object.hasOwn(snap.metrics, name)) return null;
          const value = snap.metrics[name];
          return typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) ? value : null;
        });
        return { frame, readings };
      }
    } catch { /* Runtime telemetry is optional. */ }
    return { frame };
  };
  let pending = 0;
  const send = (gesture: unknown, before: unknown, duration: number) => {
    if (pending >= 4) return;
    const start = performance.now();
    pending++;
    setTimeout(() => {
      pending--;
      if (controller.signal.aborted) return;
      try {
        const after = sample();
        const elapsed = Math.round(performance.now() - start);
        port.postMessage({ type: "pm:bridge:play_action", gesture, before, after, duration, elapsed });
      } catch { controller.abort(); }
    }, names.length ? 240 : 60);
  };
  let down: { id: number; at: number; frame: unknown; from: ReturnType<typeof point> } | undefined;
  // The renderer can replace the canvas during a scene transition.
  const bound = new WeakSet<HTMLCanvasElement>();
  const bind = () => {
    for (const canvas of Array.from(document.querySelectorAll("canvas"))) {
      if (bound.has(canvas)) continue;
      bound.add(canvas);
      canvas.addEventListener("pointerdown", e => {
        if (!e.isTrusted || !e.isPrimary || e.button !== 0 || canvas.isContentEditable) return;
        try { down = { id: e.pointerId, at: performance.now(), frame: sample(), from: point(e) }; }
        catch { down = undefined; }
      }, options);
      canvas.addEventListener("pointercancel", () => { down = undefined; }, options);
      canvas.addEventListener("pointerup", e => {
        if (!e.isTrusted || !down || e.pointerId !== down.id || !e.isPrimary) return;
        const { at, frame, from } = down;
        down = undefined;
        const duration = Math.round(performance.now() - at);
        if (duration > 1500) return;
        const to = point(e);
        send({ action: Math.hypot(from.x - to.x, from.y - to.y) > 0.015 ? "drag" : "tap", from, to }, frame, duration);
      }, options);
      canvas.addEventListener("keydown", e => {
        if (!e.isTrusted || e.target !== canvas || canvas.isContentEditable || e.repeat || e.isComposing ||
            e.metaKey || e.altKey || e.ctrlKey || e.shiftKey) return;
        switch (e.key) {
          case "ArrowLeft": case "ArrowRight": case "ArrowUp": case "ArrowDown":
            try { send({ action: e.key.slice(5).toLowerCase() }, sample(), 0); }
            catch { /* Optional observation must not interrupt play. */ }
        }
      }, options);
    }
  };
  bind();
  const observer = new MutationObserver(bind);
  observer.observe(document, { childList: true, subtree: true });
  controller.signal.addEventListener("abort", () => observer.disconnect());
  return { port, stop: () => controller.abort() };
}

function isSafeKey(key: string): boolean {
  return key.trim().length > 0 && !FORBIDDEN_KEYS.has(key);
}

function snapToStepGrid(
  value: number,
  min: number | undefined,
  max: number | undefined,
  step: number | undefined,
): number {
  let clamped = value;
  if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
  if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  if (typeof step === "number" && Number.isFinite(step) && step > 0) {
    const origin = typeof min === "number" && Number.isFinite(min) ? min : 0;
    clamped = Number((origin + Math.round((clamped - origin) / step) * step).toFixed(6));
    if (typeof min === "number" && Number.isFinite(min)) clamped = Math.max(min, clamped);
    if (typeof max === "number" && Number.isFinite(max)) clamped = Math.min(max, clamped);
  }
  return clamped;
}

function isValidBounds(b: StageNormalizedRect | undefined): b is StageNormalizedRect {
  return Boolean(
    b &&
      Number.isFinite(b.x) &&
      Number.isFinite(b.y) &&
      Number.isFinite(b.w) &&
      Number.isFinite(b.h) &&
      b.w > 0 &&
      b.h > 0,
  );
}

function sanitizeEditablePropValue(
  spec: StageEditablePropSpec,
  raw: unknown,
): { ok: true; value: StageEditablePropValue } | { ok: false } {
  if (spec.type === "boolean") {
    return typeof raw === "boolean" ? { ok: true, value: raw } : { ok: false };
  }
  if (spec.type === "number") {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return { ok: false };
    return { ok: true, value: snapToStepGrid(raw, spec.min, spec.max, spec.step) };
  }
  if (spec.type === "color") {
    if (typeof raw !== "string") return { ok: false };
    const trimmed = raw.trim();
    if (!HEX_COLOR_RE.test(trimmed)) return { ok: false };
    return { ok: true, value: trimmed };
  }
  if (spec.type === "string") {
    if (typeof raw !== "string") return { ok: false };
    if (spec.options && spec.options.length > 0 && !spec.options.includes(raw)) {
      return { ok: false };
    }
    return { ok: true, value: raw };
  }
  return { ok: false };
}

// Structural Three.js types keep the 2D SDK free of renderer dependencies.
interface StageVector {
  x: number;
  y: number;
  z: number;
  clone(): StageVector;
  set(x: number, y: number, z: number): StageVector;
  applyMatrix4(matrix: { elements: ArrayLike<number> }): StageVector;
  lerp(other: StageVector, alpha: number): StageVector;
}

interface StageBox {
  min: StageVector;
  max: StageVector;
  isEmpty(): boolean;
}

interface StageProjectionNode {
  parent: StageProjectionNode | null;
  children: readonly StageProjectionNode[];
  visible: boolean;
  userData?: { ignoreBounds?: boolean };
  matrixWorld: { elements: ArrayLike<number> };
  geometry?: { boundingBox: StageBox | null; computeBoundingBox(): void };
  material?: { visible: boolean } | { visible: boolean }[];
  // Instanced and skinned meshes can supply local bounds beyond their base geometry.
  boundingBox?: StageBox | null;
  computeBoundingBox?(): void;
  updateWorldMatrix(parents: boolean, children: boolean): void;
}

interface StageProjection3D {
  object3d: StageProjectionNode;
  camera: {
    near: number;
    far: number;
    matrixWorldInverse: { elements: ArrayLike<number> };
    projectionMatrix: { elements: ArrayLike<number> };
    updateWorldMatrix(parents: boolean, children: boolean): void;
  };
  box: StageBox;
}

function projectModel({ object3d, camera, box }: StageProjection3D, viewport: StageViewport) {
  const ignored = (node: StageProjectionNode) => !node.visible || node.userData?.ignoreBounds === true;
  for (let ancestor = object3d.parent; ancestor; ancestor = ancestor.parent) {
    if (ignored(ancestor)) return;
  }
  object3d.updateWorldMatrix(true, true);
  camera.updateWorldMatrix(true, false);

  // Reuse the same eight view-space points for every mesh. Combining world-axis
  // boxes first adds empty corners that project far outside an oblique silhouette.
  const corners = Array.from({ length: 8 }, () => box.min.clone());
  const scratch = box.max.clone();
  const planes = [-camera.near, -camera.far];
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  const include = (point: StageVector) => {
    const ndc = point.applyMatrix4(camera.projectionMatrix);
    const x = (1 + ndc.x) / 2, y = (1 - ndc.y) / 2;
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  };

  const projectBox = ({ min, max }: StageBox, matrix: StageProjectionNode["matrixWorld"]) => {
    let clipped = false;
    for (let i = 0; i < 8; i++) {
      const a = corners[i]!.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z)
        .applyMatrix4(matrix).applyMatrix4(camera.matrixWorldInverse);
      if (-a.z >= camera.near && -a.z <= camera.far) include(scratch.set(a.x, a.y, a.z));
      else clipped = true;
    }
    // Clip the twelve edges before perspective division for close-up models.
    if (!clipped) return;
    for (let i = 0; i < 8; i++) {
      const a = corners[i]!;
      for (let bit = 1; bit < 8; bit <<= 1) {
        if (i & bit) continue;
        const b = corners[i | bit]!;
        for (const z of planes) {
          if ((a.z < z && b.z > z) || (a.z > z && b.z < z)) {
            include(scratch.set(a.x, a.y, a.z).lerp(b, (z - a.z) / (b.z - a.z)));
          }
        }
      }
    }
  };

  const visit = (node: StageProjectionNode) => {
    if (ignored(node)) return;
    const { geometry, material } = node;
    const draws = Array.isArray(material) ? material.some(m => m.visible) : material?.visible !== false;
    if (geometry && draws) {
      const source = node.boundingBox !== undefined ? node : geometry;
      if (!source.boundingBox) source.computeBoundingBox?.();
      if (source.boundingBox && !source.boundingBox.isEmpty()) projectBox(source.boundingBox, node.matrixWorld);
    }
    for (const child of node.children) visit(child);
  };
  visit(object3d);
  if (!(right > 0 && bottom > 0 && left < 1 && top < 1)) return;
  const dx = 10 / viewport.cssWidth, dy = 10 / viewport.cssHeight;
  const x = Math.max(0, left - dx), y = Math.max(0, top - dy);
  return { x, y, w: Math.min(1, right + dx) - x, h: Math.min(1, bottom + dy) - y };
}

function cloneObject(obj: StageDirectEditObject): StageDirectEditObject {
  return {
    objectId: obj.objectId,
    ...(obj.sceneId !== undefined ? { sceneId: obj.sceneId } : {}),
    label: obj.label,
    kind: obj.kind,
    ...(obj.screenBounds ? { screenBounds: { ...obj.screenBounds } } : {}),
    ...(obj.zIndex !== undefined ? { zIndex: obj.zIndex } : {}),
    ...(obj.depth !== undefined ? { depth: obj.depth } : {}),
    ...(obj.visible !== undefined ? { visible: obj.visible } : {}),
    ...(obj.pickable !== undefined ? { pickable: obj.pickable } : {}),
    ...(obj.parentId !== undefined ? { parentId: obj.parentId } : {}),
    ...(obj.worldPos ? { worldPos: { ...obj.worldPos } } : {}),
    ...(obj.tuningKeys ? { tuningKeys: [...obj.tuningKeys] } : {}),
    ...(obj.assetSlotId !== undefined ? { assetSlotId: obj.assetSlotId } : {}),
    ...(obj.editableProps
      ? {
          editableProps: obj.editableProps.map((p) => ({
            ...p,
            ...(p.options ? { options: [...p.options] } : {}),
            ...(p.aliases ? { aliases: [...p.aliases] } : {}),
          })),
        }
      : {}),
    ...(obj.props ? { props: { ...obj.props } } : {}),
    ...(obj.aliases ? { aliases: [...obj.aliases] } : {}),
  };
}

function isLiveObjectPatchCallbackResult(value: unknown): value is LiveObjectPatchCallbackResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.ok === "boolean" ||
    typeof v.appliedRevision === "number" ||
    v.applyPolicy === "live" ||
    v.applyPolicy === "next_restart" ||
    typeof v.error === "string" ||
    (v.props !== undefined && typeof v.props === "object" && v.props !== null && !Array.isArray(v.props))
  );
}

function normalizeRevision(rev: unknown): number | undefined {
  return typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 0 ? rev : undefined;
}

function isLocalPreviewHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

function isEditablePropPrimitive(v: unknown): v is StageEditablePropValue {
  return (
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

/**
 * Reads an embedded `<script id="pm-editable-document" type="application/json">` document
 * emitted by the engine builder when a project declares `src/editable-document.json`.
 */
export function readInitialEditableDocument(
  doc?: { getElementById(id: string): { textContent?: string | null } | null } | null,
): InitialEditableDocumentLike | null {
  const targetDoc =
    doc !== undefined
      ? doc
      : typeof globalThis !== "undefined" && "document" in globalThis
        ? ((globalThis as unknown as { document?: { getElementById?(id: string): { textContent?: string | null } | null } }).document ?? null)
        : null;
  if (!targetDoc || typeof targetDoc.getElementById !== "function") return null;
  const el = targetDoc.getElementById("pm-editable-document");
  const rawText = el?.textContent?.trim();
  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { schemaVersion?: unknown }).schemaVersion !== 1) return null;
    return parsed as InitialEditableDocumentLike;
  } catch {
    return null;
  }
}

function extractInitialEntityPatches(
  doc: InitialEditableDocumentLike | null | undefined,
): Map<string, Record<string, StageEditablePropValue>> {
  const out = new Map<string, Record<string, StageEditablePropValue>>();
  if (!doc || typeof doc !== "object" || doc.schemaVersion !== 1) return out;

  const mergeProps = (entityId: string, rawProps: unknown) => {
    if (!isSafeKey(entityId) || !rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return;
    const target = out.get(entityId) ?? {};
    for (const key of Object.getOwnPropertyNames(rawProps)) {
      if (!isSafeKey(key)) continue;
      const val = (rawProps as Record<string, unknown>)[key];
      if (isEditablePropPrimitive(val)) target[key] = val;
    }
    if (Object.keys(target).length > 0) out.set(entityId, target);
  };

  if (Array.isArray(doc.entities)) {
    for (const ent of doc.entities) {
      if (ent && typeof ent.entityId === "string" && ent.props) {
        mergeProps(ent.entityId.trim(), ent.props);
      }
    }
  }
  if (doc.entityPatchOverlay && typeof doc.entityPatchOverlay === "object" && !Array.isArray(doc.entityPatchOverlay)) {
    for (const entityId of Object.getOwnPropertyNames(doc.entityPatchOverlay)) {
      if (!isSafeKey(entityId)) continue;
      mergeProps(entityId.trim(), doc.entityPatchOverlay[entityId]);
    }
  }
  return out;
}

/**
 * Pure depth/zIndex-aware object picking helper.
 * Precedence: exact hit > padded hit -> primary zIndex/depth order -> secondary depth ->
 * smaller bounding area -> later draw order (painter's order) -> closer center.
 */
export function pickStageObjectsAt(
  objects: readonly StageDirectEditObject[],
  normX: number,
  normY: number,
  options: StagePickOptions = {},
): StageDirectEditObject[] {
  if (!Number.isFinite(normX) || !Number.isFinite(normY) || normX < 0 || normX > 1 || normY < 0 || normY > 1) {
    return [];
  }
  const padding = Math.max(0, Number.isFinite(options.hitPadding) ? options.hitPadding! : DEFAULT_HIT_PADDING);
  const depthOrder = options.depthOrder ?? "higher-first";
  const sign = depthOrder === "higher-first" ? -1 : 1;

  interface Candidate {
    obj: StageDirectEditObject;
    exact: boolean;
    primaryLayer: number;
    secondaryDepth: number;
    area: number;
    index: number;
    distSq: number;
  }

  const hits: Candidate[] = [];
  for (let i = 0; i < objects.length; i++) {
    const obj = objects[i]!;
    if (obj.visible === false || obj.pickable === false) continue;
    if (options.predicate && !options.predicate(obj)) continue;
    const b = obj.screenBounds;
    if (!isValidBounds(b)) continue;

    const exact = normX >= b.x && normX <= b.x + b.w && normY >= b.y && normY <= b.y + b.h;
    const padded =
      exact ||
      (padding > 0 &&
        normX >= b.x - padding &&
        normX <= b.x + b.w + padding &&
        normY >= b.y - padding &&
        normY <= b.y + b.h + padding);
    if (!padded) continue;

    const primaryLayer =
      typeof obj.zIndex === "number" && Number.isFinite(obj.zIndex)
        ? obj.zIndex
        : typeof obj.depth === "number" && Number.isFinite(obj.depth)
          ? obj.depth
          : 0;
    const secondaryDepth = typeof obj.depth === "number" && Number.isFinite(obj.depth) ? obj.depth : primaryLayer;

    hits.push({
      obj,
      exact,
      primaryLayer,
      secondaryDepth,
      area: b.w * b.h,
      index: i,
      distSq: (normX - (b.x + b.w / 2)) ** 2 + (normY - (b.y + b.h / 2)) ** 2,
    });
  }

  hits.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.primaryLayer !== b.primaryLayer) return sign * (a.primaryLayer - b.primaryLayer);
    if (a.secondaryDepth !== b.secondaryDepth) return sign * (a.secondaryDepth - b.secondaryDepth);
    if (Math.abs(a.area - b.area) > 1e-6) return a.area - b.area;
    if (a.index !== b.index) return b.index - a.index;
    return a.distSq - b.distSq;
  });

  return hits.map((h) => cloneObject(h.obj));
}

export function createStageDirectEditBridge(options: StageDirectEditBridgeOptions): StageDirectEditBridge {
  const defaultHitPadding = Math.max(0, Number.isFinite(options.hitPadding) ? options.hitPadding! : DEFAULT_HIT_PADDING);
  const defaultDepthOrder = options.depthOrder ?? "higher-first";
  const tuningSpecMap = options.tuningSpecs
    ? new Map(options.tuningSpecs.map((spec) => [spec.key, spec]))
    : undefined;
  const trustedOrigins = new Set([TRUSTED_WORKBENCH_ORIGIN]);
  for (const origin of [options.testParentOrigin, ...(options.trustedOrigins ?? [])]) {
    if (!origin) continue;
    try {
      const url = new URL(origin);
      if (url.origin === origin && (url.protocol === "http:" || url.protocol === "https:") &&
          (url.hostname === "localhost" || url.hostname === "127.0.0.1")) trustedOrigins.add(origin);
    } catch { /* Ignore malformed harness settings. */ }
  }

  const viewportFor = (summary?: StageStateSummary): StageViewport => summary?.viewport ?? {
    cssWidth: globalThis.innerWidth > 0 ? globalThis.innerWidth : 1280,
    cssHeight: globalThis.innerHeight > 0 ? globalThis.innerHeight : 720,
    dpr: globalThis.devicePixelRatio > 0 ? globalThis.devicePixelRatio : 1,
  };

  const project = (obj: StageDirectEditObject, viewport?: StageViewport): StageDirectEditObject => {
    const model = obj.visible === false ? null : options.getObject3D?.(obj.objectId);
    const copy = cloneObject(obj);
    // The v1 Workbench parser accepts bounded primitive props. Keep inspector hints
    // there on the wire only, out of the game's editable values and patch callbacks.
    const hints: Record<string, StageEditablePropValue> = {};
    if (obj.labelZh) hints["pm:labelZh"] = obj.labelZh;
    if (obj.labelEn) hints["pm:labelEn"] = obj.labelEn;
    if (obj.inspector?.proceduralAudio) hints["pm:audio"] = obj.inspector.proceduralAudio;
    if (obj.inspector?.material) hints["pm:material"] = obj.inspector.material;
    const labels = (key: string, spec?: StageLocalizedLabel) => {
      if (spec?.labelZh) hints["pm:zh:" + key] = spec.labelZh;
      if (spec?.labelEn) hints["pm:en:" + key] = spec.labelEn;
    };
    for (const key of obj.tuningKeys ?? []) labels(key, obj.inspector?.tuningLabels?.[key] ?? tuningSpecMap?.get(key));
    for (const prop of obj.editableProps ?? []) labels(prop.key, prop);
    if (model) hints["pm:padded"] = true;
    const result = Object.keys(hints).length ? { ...copy, props: { ...copy.props, ...hints } } : copy;
    if (!model) return result;
    const { screenBounds: _old, ...rest } = result;
    const screenBounds = projectModel(model, viewport ?? viewportFor(options.getStateSummary?.()));
    return screenBounds ? { ...rest, screenBounds } : rest;
  };

  let selectedObjectId: string | null = null;
  let lastAppliedRevision = 0;
  let lastTuningOperation: { id: string; revision: number } | undefined;
  let disposed = false;
  const portDisposers = new Set<() => void>();
  let recording: ReturnType<typeof bindStageRecordingAudio>;
  let actions: ReturnType<typeof observeCanvasActions>;
  let activeCleanup: (() => void) | null = null;

  const commitRevision = (candidate: number | undefined): number => {
    if (candidate !== undefined && candidate > lastAppliedRevision) {
      lastAppliedRevision = candidate;
    }
    return lastAppliedRevision;
  };

  const initialDoc =
    options.applyInitialEditableDocument === false
      ? null
      : options.initialEditableDocument !== undefined
        ? options.initialEditableDocument
        : readInitialEditableDocument();
  const pendingInitialPatches = extractInitialEntityPatches(initialDoc);
  const hydratedInitialEntities = new Set<string>();

  const findObject = (objectId: string | null): StageDirectEditObject | null => {
    if (!objectId) return null;
    for (const obj of options.getObjects()) {
      if (obj.objectId === objectId) return obj;
    }
    return null;
  };

  let hydratingInitial = false;
  const runInitialHydration = (): number => {
    if (disposed || hydratingInitial || pendingInitialPatches.size === 0 || !options.onLiveObjectPatch) return 0;
    hydratingInitial = true;
    let appliedCount = 0;
    try {
      const currentObjects = options.getObjects();
      const byId = new Map(currentObjects.map((o) => [o.objectId, o]));
      for (const [entityId, rawPatch] of [...pendingInitialPatches.entries()]) {
        if (hydratedInitialEntities.has(entityId)) {
          pendingInitialPatches.delete(entityId);
          continue;
        }
        const obj = byId.get(entityId);
        if (!obj) continue;
        const declared = new Set((obj.editableProps ?? []).map((p) => p.key));
        const filtered: Record<string, StageEditablePropValue> = {};
        for (const [k, v] of Object.entries(rawPatch)) {
          if (declared.size === 0 || declared.has(k)) filtered[k] = v;
        }
        hydratedInitialEntities.add(entityId);
        pendingInitialPatches.delete(entityId);
        if (Object.keys(filtered).length === 0) continue;
        const res = api.applyObjectPatch(entityId, filtered, { applyPolicy: "live" });
        if (res.ok) appliedCount += 1;
      }
    } finally {
      hydratingInitial = false;
    }
    return appliedCount;
  };

  const api: StageDirectEditBridge = {
    getObjects() {
      runInitialHydration();
      const viewport = options.getObject3D ? viewportFor(options.getStateSummary?.()) : undefined;
      return options.getObjects().map(obj => project(obj, viewport));
    },

    getSelectedObjectId() {
      return selectedObjectId;
    },

    getAppliedRevision() {
      return lastAppliedRevision;
    },

    selectObject(objectId) {
      if (objectId === null) {
        selectedObjectId = null;
        options.onSelectObject?.(null, null);
        return null;
      }
      const match = findObject(objectId);
      if (!match) {
        selectedObjectId = null;
        options.onSelectObject?.(null, null);
        return null;
      }
      selectedObjectId = match.objectId;
      const cloned = project(match);
      options.onSelectObject?.(selectedObjectId, cloned);
      return cloned;
    },

    pickAllAt(normX, normY, pickOpts = {}) {
      return pickStageObjectsAt(api.getObjects(), normX, normY, {
        hitPadding: pickOpts.hitPadding ?? defaultHitPadding,
        depthOrder: pickOpts.depthOrder ?? defaultDepthOrder,
        ...(pickOpts.predicate ? { predicate: pickOpts.predicate } : {}),
      });
    },

    pickAt(normX, normY, pickOpts = {}) {
      return api.pickAllAt(normX, normY, pickOpts)[0] ?? null;
    },

    inspectObject(objectId) {
      const obj = findObject(objectId);
      if (!obj) return null;
      const tuningKeys = [...(obj.tuningKeys ?? [])];
      const allTuning = options.getTuning?.() ?? {};
      const tuningValues: Record<string, number | boolean> = {};
      for (const key of tuningKeys) {
        if (Object.hasOwn(allTuning, key)) {
          tuningValues[key] = allTuning[key]!;
        }
      }
      const propValues: Record<string, StageEditablePropValue> = {};
      if (obj.props) {
        for (const [k, v] of Object.entries(obj.props)) {
          if (isSafeKey(k)) propValues[k] = v;
        }
      }
      return {
        object: project(obj),
        tuningKeys,
        assetSlotId: obj.assetSlotId ?? null,
        editableProps: obj.editableProps
          ? obj.editableProps.map((p) => ({ ...p, ...(p.options ? { options: [...p.options] } : {}) }))
          : [],
        tuningValues,
        propValues,
      };
    },

    applyTuningPatch(rawPatch, patchOpts = {}) {
      const requestedRev = normalizeRevision(patchOpts.documentRevision);
      const operationId =
        typeof patchOpts.operationId === "string" && patchOpts.operationId.trim()
          ? patchOpts.operationId.trim()
          : undefined;
      const applyPolicy: StageEditApplyPolicy = patchOpts.applyPolicy ?? "live";
      if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
        const tuning = options.getTuning?.() ?? {};
        const ack: StagePatchAck = {
          ok: false,
          ...(operationId ? { operationId } : {}),
          appliedRevision: lastAppliedRevision,
          entityId: patchOpts.objectId ?? selectedObjectId ?? "__tuning__",
          appliedProps: {},
          applyPolicy,
          error: "Tuning patch must be a plain object",
        };
        return {
          ok: false,
          appliedKeys: [],
          rejectedKeys: [],
          tuning,
          appliedRevision: lastAppliedRevision,
          ...(operationId ? { operationId } : {}),
          ack,
        };
      }
      const targetId = patchOpts.objectId ?? selectedObjectId;
      const targetObj = patchOpts.scopeToObject ? findObject(targetId) : null;
      const allowedByObject = patchOpts.scopeToObject ? new Set(targetObj?.tuningKeys ?? []) : null;

      const clean: Record<string, number | boolean> = {};
      const rejectedKeys: string[] = [];

      for (const [key, value] of Object.entries(rawPatch)) {
        if (!isSafeKey(key)) {
          rejectedKeys.push(key);
          continue;
        }
        if (allowedByObject && !allowedByObject.has(key)) {
          rejectedKeys.push(key);
          continue;
        }
        const spec = tuningSpecMap?.get(key);
        if (tuningSpecMap && !spec) {
          rejectedKeys.push(key);
          continue;
        }
        if (spec?.type === "boolean") {
          if (typeof value === "boolean") clean[key] = value;
          else rejectedKeys.push(key);
        } else if (spec?.type === "number") {
          if (typeof value === "number" && Number.isFinite(value)) {
            clean[key] = snapToStepGrid(value, spec.min, spec.max, spec.step);
          } else {
            rejectedKeys.push(key);
          }
        } else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
          clean[key] = value;
        } else {
          rejectedKeys.push(key);
        }
      }

      if (requestedRev !== undefined && (requestedRev < lastAppliedRevision || rejectedKeys.length > 0 || !options.onLiveTuningPatch)) {
        const ack: StagePatchAck = { ok: false, ...(operationId ? { operationId } : {}),
          appliedRevision: lastAppliedRevision, entityId: "__tuning__", appliedProps: {}, applyPolicy,
          error: "Stale, partially invalid, or unsupported revision-bearing tuning command" };
        return { ok: false, appliedKeys: [], rejectedKeys: Object.keys(rawPatch), tuning: options.getTuning?.() ?? {},
          appliedRevision: lastAppliedRevision, ...(operationId ? { operationId } : {}), ack };
      }

      const appliedKeys = Object.keys(clean);
      let nextTuning = options.getTuning?.() ?? {};
      let appliedRevision = lastAppliedRevision;
      if (appliedKeys.length > 0) {
        const returned = options.onLiveTuningPatch?.(clean, {
          appliedKeys,
          objectId: targetId,
          ...(requestedRev !== undefined ? { documentRevision: requestedRev } : {}),
          ...(operationId ? { operationId } : {}),
          applyPolicy,
        });
        nextTuning = options.getTuning?.() ?? returned ?? { ...nextTuning, ...clean };
        if (requestedRev !== undefined && applyPolicy === "live" &&
            (!options.getTuning || !appliedKeys.every(key => Object.is(clean[key], nextTuning[key])))) {
          const ack: StagePatchAck = { ok: false, ...(operationId ? { operationId } : {}),
            appliedRevision: lastAppliedRevision, entityId: "__tuning__", appliedProps: {}, applyPolicy,
            error: "Runtime tuning does not match the requested values" };
          return { ok: false, appliedKeys: [], rejectedKeys: Object.keys(rawPatch), tuning: nextTuning,
            appliedRevision: lastAppliedRevision, ...(operationId ? { operationId } : {}), ack };
        }
        appliedRevision = commitRevision(requestedRev);
        lastTuningOperation = operationId && requestedRev !== undefined ? { id: operationId, revision: requestedRev } : undefined;
        options.onLivePatch?.({
          target: "tuning",
          ...(targetId ? { objectId: targetId } : {}),
          ...(operationId ? { operationId } : {}),
          appliedRevision,
          applyPolicy,
          appliedKeys,
          patch: { ...clean },
          tuning: { ...nextTuning },
        });
      }
      const ok = rejectedKeys.length === 0 || appliedKeys.length > 0;
      const ack: StagePatchAck = {
        ok,
        ...(operationId ? { operationId } : {}),
        appliedRevision,
        entityId: requestedRev !== undefined && !patchOpts.scopeToObject && !patchOpts.objectId
          ? "__tuning__" : targetId ?? "__tuning__",
        appliedProps: { ...clean },
        applyPolicy,
        ...(!ok ? { error: `Rejected tuning keys: ${rejectedKeys.join(", ")}` } : {}),
      };
      return {
        ok,
        appliedKeys,
        rejectedKeys,
        tuning: { ...nextTuning },
        appliedRevision,
        ...(operationId ? { operationId } : {}),
        ack,
      };
    },

    applyObjectPatch(objectId, rawPatch, patchOpts = {}) {
      const requestedRev = normalizeRevision(patchOpts.documentRevision);
      const operationId =
        typeof patchOpts.operationId === "string" && patchOpts.operationId.trim()
          ? patchOpts.operationId.trim()
          : undefined;
      const requestedPolicy: StageEditApplyPolicy = patchOpts.applyPolicy ?? "live";
      if (!hydratingInitial) {
        hydratedInitialEntities.add(objectId);
        pendingInitialPatches.delete(objectId);
      }
      const obj = findObject(objectId);
      if (!obj) {
        const error = `Unknown stage object: ${objectId}`;
        const ack: StagePatchAck = {
          ok: false,
          ...(operationId ? { operationId } : {}),
          appliedRevision: lastAppliedRevision,
          entityId: objectId,
          appliedProps: {},
          applyPolicy: requestedPolicy,
          error,
        };
        return {
          ok: false,
          objectId,
          appliedKeys: [],
          rejectedKeys: Object.keys(rawPatch ?? {}),
          props: {},
          appliedRevision: lastAppliedRevision,
          applyPolicy: requestedPolicy,
          ...(operationId ? { operationId } : {}),
          ack,
          error,
        };
      }
      if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
        const error = "Patch must be a plain object";
        const props = { ...(obj.props ?? {}) };
        const ack: StagePatchAck = {
          ok: false,
          ...(operationId ? { operationId } : {}),
          appliedRevision: lastAppliedRevision,
          entityId: objectId,
          appliedProps: {},
          applyPolicy: requestedPolicy,
          error,
        };
        return {
          ok: false,
          objectId,
          appliedKeys: [],
          rejectedKeys: [],
          props,
          appliedRevision: lastAppliedRevision,
          applyPolicy: requestedPolicy,
          ...(operationId ? { operationId } : {}),
          ack,
          error,
        };
      }
      const specByKey = new Map((obj.editableProps ?? []).map((spec) => [spec.key, spec]));
      const clean: Record<string, StageEditablePropValue> = {};
      const rejectedKeys: string[] = [];
      let effectivePolicy: StageEditApplyPolicy = requestedPolicy;

      for (const [key, value] of Object.entries(rawPatch)) {
        if (!isSafeKey(key)) {
          rejectedKeys.push(key);
          continue;
        }
        const spec = specByKey.get(key);
        if (!spec) {
          rejectedKeys.push(key);
          continue;
        }
        const parsed = sanitizeEditablePropValue(spec, value);
        if (!parsed.ok) {
          rejectedKeys.push(key);
          continue;
        }
        clean[key] = parsed.value;
        if (spec.applyPolicy === "next_restart") {
          effectivePolicy = "next_restart";
        }
      }

      if (requestedRev !== undefined && (requestedRev < lastAppliedRevision || rejectedKeys.length > 0 || !options.onLiveObjectPatch)) {
        const error = "Stale, partially invalid, or unsupported revision-bearing object command";
        const ack: StagePatchAck = { ok: false, ...(operationId ? { operationId } : {}),
          appliedRevision: lastAppliedRevision, entityId: objectId, appliedProps: {}, applyPolicy: effectivePolicy, error };
        return { ok: false, objectId, appliedKeys: [], rejectedKeys: Object.keys(rawPatch), props: { ...(obj.props ?? {}) },
          appliedRevision: lastAppliedRevision, applyPolicy: effectivePolicy, ...(operationId ? { operationId } : {}), ack, error };
      }

      const appliedKeys = Object.keys(clean);
      let nextProps: Record<string, StageEditablePropValue> = { ...(obj.props ?? {}) };
      let callbackOk = true;
      let callbackError: string | undefined;
      let appliedRevision = lastAppliedRevision;

      if (appliedKeys.length > 0) {
        const returned = options.onLiveObjectPatch?.(objectId, clean, {
          appliedKeys,
          object: cloneObject(obj),
          ...(requestedRev !== undefined ? { documentRevision: requestedRev } : {}),
          ...(operationId ? { operationId } : {}),
          applyPolicy: effectivePolicy,
        });
        if (isLiveObjectPatchCallbackResult(returned)) {
          if (returned.ok === false) callbackOk = false;
          if (returned.error) callbackError = returned.error;
          if (returned.applyPolicy) effectivePolicy = returned.applyPolicy;
          if (returned.props) nextProps = { ...returned.props };
          else if (callbackOk) nextProps = { ...nextProps, ...clean };
          if (callbackOk) {
            appliedRevision = commitRevision(normalizeRevision(returned.appliedRevision) ?? requestedRev);
          }
        } else {
          nextProps = returned ?? { ...nextProps, ...clean };
          appliedRevision = commitRevision(requestedRev);
        }
        if (callbackOk) {
          options.onLivePatch?.({
            target: "object",
            objectId,
            ...(operationId ? { operationId } : {}),
            appliedRevision,
            applyPolicy: effectivePolicy,
            appliedKeys,
            patch: { ...clean },
            props: { ...nextProps },
          });
        }
      }

      const ok = callbackOk && appliedKeys.length > 0 && rejectedKeys.length === 0;
      const error =
        callbackError ??
        (!ok && rejectedKeys.length > 0
          ? `Rejected object patch keys on "${objectId}": ${rejectedKeys.join(", ")}`
          : !ok && appliedKeys.length === 0
            ? `No editable properties applied on "${objectId}"`
            : undefined);
      const ack: StagePatchAck = {
        ok,
        ...(operationId ? { operationId } : {}),
        appliedRevision,
        entityId: objectId,
        appliedProps: callbackOk ? { ...clean } : {},
        applyPolicy: effectivePolicy,
        ...(error ? { error } : {}),
      };
      return {
        ok,
        objectId,
        appliedKeys: callbackOk ? appliedKeys : [],
        rejectedKeys,
        props: nextProps,
        appliedRevision,
        applyPolicy: effectivePolicy,
        ...(operationId ? { operationId } : {}),
        ack,
        ...(error ? { error } : {}),
      };
    },

    hydrateInitialDocument() {
      return runInitialHydration();
    },

    buildProjection() {
      const summary = options.getStateSummary?.() ?? {
        sceneId: "main",
        seed: 0,
        phase: "playing",
        tick: 0,
      };
      const viewport = viewportFor(summary);
      runInitialHydration();
      const objects = options.getObjects().map(obj => project(obj, viewport));
      if (summary.phase === "playing") options.assetStudy?.sample(summary.tick, objects);
      return {
        type: "pm:bridge:projection",
        protocolVersion: 1,
        sceneId: summary.sceneId,
        seed: summary.seed,
        phase: summary.phase,
        tick: summary.tick,
        score: summary.score ?? 0,
        ringsPassed: summary.ringsPassed ?? 0,
        totalRings: summary.totalRings ?? 0,
        hull: summary.hull ?? 100,
        maxHull: summary.maxHull ?? 100,
        boostCharge: summary.boostCharge ?? 0,
        selectedObjectId,
        appliedRevision: lastAppliedRevision,
        viewport,
        objects,
      };
    },

    handleTuningMessage(msg, port, readProjection) {
      if (disposed) return false;
      const reqId = typeof msg.reqId === "string" ? msg.reqId : undefined;
      if (msg.type === "pm:bridge:observe_play") {
        if (msg.enabled === true || actions?.port === port) {
          actions?.stop();
          actions = msg.enabled === true ? observeCanvasActions(port, readProjection ?? api.buildProjection, msg.slots) : undefined;
        }
        return true;
      }
      if (msg.type === "pm:bridge:read_tuning") {
        // A separate request on this port, received after the write reply. No
        // requested values or identity come from the reader. Sample the game
        // again on a frame so a deferred rollback cannot pass via the setter.
        const sample = () => {
          if (disposed || !options.getTuning || (options.isReady && !options.isReady())) return;
          const frame = readProjection ? readProjection() : api.buildProjection();
          port.postMessage({ type: "pm:bridge:tuning_state", reqId, frame,
            operationId: lastTuningOperation?.revision === lastAppliedRevision ? lastTuningOperation.id : undefined,
            tuning: { ...options.getTuning() } });
        };
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(sample);
        else queueMicrotask(sample);
        return true;
      }
      if (msg.type !== "pm:bridge:tune") return false;
      const documentRevision = normalizeRevision(msg.documentRevision);
      const operationId = typeof msg.operationId === "string" ? msg.operationId.trim() : "";
      const applyPolicy = msg.applyPolicy ?? "live";
      if ((msg.documentRevision !== undefined && (documentRevision === undefined || !operationId)) ||
          (msg.operationId !== undefined && (!operationId || documentRevision === undefined)) ||
          (applyPolicy !== "live" && applyPolicy !== "next_restart")) {
        port.postMessage({ type: "pm:bridge:tuned", reqId, appliedKeys: [], tuning: options.getTuning?.() ?? {} });
        return true;
      }
      const result = api.applyTuningPatch((msg.patch ?? {}) as Record<string, unknown>, {
        ...(documentRevision !== undefined ? { documentRevision, operationId } : {}), applyPolicy,
      });
      port.postMessage({ type: "pm:bridge:tuned", reqId, appliedKeys: result.appliedKeys,
        tuning: result.tuning, appliedRevision: result.appliedRevision,
        ...(result.operationId ? { operationId: result.operationId } : {}), ack: result.ack });
      return true;
    },

    attachPort(port, onDetach) {
      if (disposed) {
        port.close?.();
        return () => {};
      }
      let detached = false;
      const emitProjection = () => {
        if (detached || disposed) return;
        port.postMessage(api.buildProjection());
      };
      port.onmessage = (ev) => {
        if (detached || disposed) return;
        const msg = ev.data as Record<string, unknown> | null;
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
        const reqId = typeof msg.reqId === "string" ? msg.reqId : undefined;
        const withReq = reqId ? { reqId } : {};

        if (recording?.port === port && recording.handle(msg)) return;
        if (api.handleTuningMessage(msg, port)) return;
        if (msg.type === "pm:bridge:patch_object") {
          const objectId = typeof msg.objectId === "string" ? msg.objectId : "";
          const documentRevision = normalizeRevision(msg.documentRevision);
          const operationId = typeof msg.operationId === "string" && msg.operationId.trim() ? msg.operationId.trim() : undefined;
          const applyPolicy = msg.applyPolicy === "live" || msg.applyPolicy === "next_restart" ? msg.applyPolicy : undefined;
          const res = api.applyObjectPatch(objectId, (msg.patch ?? {}) as Record<string, unknown>, {
            ...(documentRevision !== undefined ? { documentRevision } : {}),
            ...(operationId ? { operationId } : {}),
            ...(applyPolicy ? { applyPolicy } : {}),
          });
          port.postMessage({
            type: "pm:bridge:object_patched",
            ...withReq,
            ok: res.ok,
            objectId: res.objectId,
            appliedKeys: res.appliedKeys,
            rejectedKeys: res.rejectedKeys,
            props: res.props,
            appliedRevision: res.appliedRevision,
            applyPolicy: res.applyPolicy,
            ...(res.operationId ? { operationId: res.operationId } : {}),
            ...(res.error ? { error: res.error } : {}),
            ack: res.ack,
          });
          emitProjection();
          return;
        }
        if (msg.type === "pm:bridge:pick") {
          const normX = typeof msg.normX === "number" ? msg.normX : -1;
          const normY = typeof msg.normY === "number" ? msg.normY : -1;
          const expected = msg.expectedFrame as Partial<StageProjectionPayload> | undefined;
          const projection = expected ? api.buildProjection() : undefined;
          const frame = projection && {
            sceneId: projection.sceneId, seed: projection.seed, tick: projection.tick,
            phase: projection.phase, appliedRevision: projection.appliedRevision,
          };
          const sameFrame = !expected || (frame &&
            frame.sceneId === expected.sceneId && frame.seed === expected.seed && frame.tick === expected.tick &&
            frame.phase === expected.phase && frame.appliedRevision === expected.appliedRevision);
          const hit = sameFrame ? api.pickAt(normX, normY) : null;
          if (!expected) api.selectObject(hit?.objectId ?? null);
          port.postMessage({
            type: "pm:bridge:picked",
            ...withReq,
            normX,
            normY,
            object: hit,
            ...(frame ? { frame } : {}),
          });
          if (!expected) emitProjection();
          return;
        }
        if (msg.type === "pm:bridge:point_edit_frame") {
          const projection = api.buildProjection();
          const contentRect = readGameCanvasRect(projection.viewport);
          port.postMessage({
            ...projection,
            viewport: { ...projection.viewport, ...(contentRect ? { contentRect } : {}) },
            type: "pm:bridge:point_edit_frame",
            ...withReq,
          });
          return;
        }
        if (msg.type === "pm:bridge:select") {
          const nextId = typeof msg.objectId === "string" ? msg.objectId : null;
          const selected = api.selectObject(nextId);
          port.postMessage({
            type: "pm:bridge:selected",
            ...withReq,
            selectedObjectId: selected?.objectId ?? null,
            inspection: selected ? api.inspectObject(selected.objectId) : null,
          });
          emitProjection();
          return;
        }
        if (msg.type === "pm:bridge:inspect") {
          const id = typeof msg.objectId === "string" ? msg.objectId : selectedObjectId;
          port.postMessage({
            type: "pm:bridge:inspected",
            ...withReq,
            inspection: id ? api.inspectObject(id) : null,
          });
          return;
        }
        if (msg.type === "pm:bridge:restart") {
          if (recording?.port === port) recording.stop();
          const nextSeed = typeof msg.seed === "number" && Number.isSafeInteger(msg.seed) ? msg.seed : undefined;
          const autoPlay = typeof msg.autoPlay === "boolean" ? msg.autoPlay : true;
          options.clearInputs?.();
          options.suspendAudio?.();
          api.selectObject(null);
          options.onRestart?.(nextSeed, autoPlay);
          const summary = options.getStateSummary?.() ?? { sceneId: "main", seed: nextSeed ?? 0, phase: "playing", tick: 0 };
          port.postMessage({
            type: "pm:bridge:restarted",
            ...withReq,
            seed: summary.seed,
            sceneId: summary.sceneId,
            phase: summary.phase,
            tick: summary.tick,
          });
          emitProjection();
          return;
        }
        if (msg.type === "pm:bridge:request_projection") {
          emitProjection();
          return;
        }
        if (msg.type === "pm:bridge:teardown") {
          if (recording?.port === port) recording.stop();
          options.clearInputs?.();
          options.suspendAudio?.();
          port.postMessage({ type: "pm:bridge:torn_down", ...withReq });
          detach();
        }
      };
      const detach = () => {
        if (detached) return;
        detached = true;
        if (recording?.port === port) { recording.dispose(); recording = undefined; }
        if (actions?.port === port) { actions.stop(); actions = undefined; }
        portDisposers.delete(detach);
        try {
          port.onmessage = null;
          port.close?.();
        } catch {
          /* ignore */
        } finally {
          onDetach?.();
        }
      };
      portDisposers.add(detach);
      port.start?.();
      return detach;
    },

    mountPreviewBridge() {
      if (disposed) return () => {};
      activeCleanup?.();
      const win = (globalThis as unknown as { window?: Window }).window;
      if (!win || typeof win.addEventListener !== "function") return () => {};
      const isFramed = Boolean(win.parent && win.parent !== win);
      const query = typeof win.location?.search === "string" ? new URLSearchParams(win.location.search) : null;
      if (!isFramed || !isLocalPreviewHost(win.location?.hostname ?? "") || query?.get("pm_bridge") !== "1") {
        return () => {};
      }

      let mounted = true;
      let detachPort: (() => void) | null = null;
      let readyTimer: ReturnType<typeof setTimeout> | undefined;
      let projectionTimer: ReturnType<typeof setInterval> | undefined;
      let lastKey = "";
      let messageListener: ((ev: MessageEvent) => void) | null = null;

      const stopPort = () => {
        if (readyTimer !== undefined) {
          clearTimeout(readyTimer);
          readyTimer = undefined;
        }
        if (projectionTimer !== undefined) {
          clearInterval(projectionTimer);
          projectionTimer = undefined;
        }
        const detach = detachPort;
        detachPort = null;
        detach?.();
      };

      const cleanup = () => {
        if (!mounted) return;
        mounted = false;
        if (messageListener) {
          win.removeEventListener("message", messageListener);
          messageListener = null;
        }
        stopPort();
        api.selectObject(null);
      };
      activeCleanup = cleanup;

      void fetch("./__pm_bridge_nonce", { credentials: "omit", cache: "no-store" })
        .then(async (res) => {
          if (!res.ok || !mounted || disposed) return;
          const meta = (await res.json()) as { protocolVersion?: unknown; nonce?: unknown; parentOrigin?: unknown };
          if (
            meta.protocolVersion !== 1 ||
            typeof meta.nonce !== "string" ||
            meta.nonce.length < 16 ||
            typeof meta.parentOrigin !== "string" ||
            !trustedOrigins.has(meta.parentOrigin)
          ) {
            return;
          }
          if (!mounted || disposed) return;
          messageListener = (ev: MessageEvent) => {
            if (!mounted || disposed) return;
            if (ev.source !== win.parent || ev.origin !== meta.parentOrigin || (ev.ports?.length ?? 0) !== 1) return;
            const payload = ev.data as Record<string, unknown> | null;
            if (!payload || payload.type !== "pm:bridge:connect" || payload.protocolVersion !== 1 || payload.nonce !== meta.nonce) {
              return;
            }
            stopPort();
            const port = ev.ports[0]!;
            detachPort = api.attachPort(port, stopPort);

            const emitIfChanged = (force: boolean) => {
              if (!mounted || disposed) return;
              const proj = api.buildProjection();
              const key = JSON.stringify(proj);
              if (!force && key === lastKey) return;
              lastKey = key;
              port.postMessage(proj);
            };

            const announceReady = () => {
              if (!mounted || disposed) return;
              if (options.isReady && !options.isReady()) {
                readyTimer = setTimeout(announceReady, 30);
                return;
              }
              readyTimer = undefined;
              const summary = options.getStateSummary?.() ?? { sceneId: "main", seed: 0, phase: "playing", tick: 0 };
              recording = bindStageRecordingAudio(port, payload.recordingAudio, options.recordingAudio);
              port.postMessage({
                type: "pm:bridge:ready",
                ...(recording ? { recordingAudio: recording.binding } : {}),
                protocolVersion: 1,
                nonce: meta.nonce,
                sceneId: summary.sceneId,
                seed: summary.seed,
                phase: summary.phase,
                pointEditFrame: Boolean(options.getStateSummary),
                tuningReadback: Boolean(options.getTuning && options.onLiveTuningPatch),
                tuning: options.getTuning?.() ?? {},
              });
              emitIfChanged(true);
              projectionTimer = setInterval(() => emitIfChanged(false), PROJECTION_INTERVAL_MS);
            };
            announceReady();
          };
          win.addEventListener("message", messageListener);
        })
        .catch(() => {
          /* preview nonce unavailable outside Workbench */
        });

      return cleanup;
    },

    dispose() {
      disposed = true;
      actions?.stop();
      actions = undefined;
      activeCleanup?.();
      activeCleanup = null;
      for (const detach of portDisposers) detach();
      selectedObjectId = null;
    },
  };

  runInitialHydration();
  return api;
}
