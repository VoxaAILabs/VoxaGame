import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkbenchI18n } from "../i18n.js";
import type { StudioProjectSnapshot } from "../types.js";
import {
  computeVersionPopoverPosition,
  createVersionHistoryController,
  deriveVersionPillState,
  resolveQuickRollbackTarget,
} from "./index.js";
import { filterRevisions } from "./revision-filter.js";

class FakeClassList {
  private readonly tokens = new Set<string>();
  add(...names: string[]) {
    for (const n of names) if (n) this.tokens.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.tokens.delete(n);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.tokens.has(name);
    if (next) this.tokens.add(name);
    else this.tokens.delete(name);
    return next;
  }
  contains(name: string): boolean {
    return this.tokens.has(name);
  }
  setFromString(raw: string) {
    this.tokens.clear();
    for (const part of raw.split(/\s+/)) if (part) this.tokens.add(part);
  }
  toString() {
    return [...this.tokens].join(" ");
  }
}

class SafeElement {
  readonly tagName: string;
  id = "";
  type = "";
  disabled = false;
  hidden = false;
  value = "";
  placeholder = "";
  title = "";
  offsetWidth = 352;
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly children: SafeElement[] = [];
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<(ev: { stopPropagation(): void; preventDefault(): void }) => void>>();
  private _text = "";
  rect = { left: 140, top: 8, right: 210, bottom: 35, width: 70, height: 27 };
  focused = false;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return this.classList.toString();
  }

  get childElementCount(): number {
    return this.children.length;
  }
  set className(val: string) {
    this.classList.setFromString(val);
  }

  get innerHTML(): string {
    throw new Error("innerHTML read forbidden in version-history tests");
  }
  set innerHTML(_val: string) {
    throw new Error("innerHTML write forbidden in version-history tests");
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(val: string) {
    this.children.length = 0;
    this._text = val;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "id") this.id = value;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  append(...nodes: SafeElement[]): void {
    for (const n of nodes) this.children.push(n);
  }
  prepend(...nodes: SafeElement[]): void {
    this.children.unshift(...nodes);
  }
  appendChild(node: SafeElement): SafeElement {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes: SafeElement[]): void {
    this.children.length = 0;
    for (const n of nodes) this.children.push(n);
  }
  addEventListener(type: string, fn: (ev: { stopPropagation(): void; preventDefault(): void }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: unknown): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(listener => listener !== fn));
  }
  contains(node: unknown): boolean {
    return node === this || this.children.some((child) => child.contains(node));
  }
  click(): void {
    if (this.disabled) return;
    this.emit("click");
  }
  emit(type: string, props: { key?: string; isComposing?: boolean } = {}) {
    const event = { ...props, stopPropagation() {}, preventDefault: vi.fn() };
    for (const fn of this.listeners.get(type) ?? []) fn(event);
    return event;
  }
  focus(): void {
    this.focused = true;
    Object.assign(document, { activeElement: this });
  }
  getBoundingClientRect() {
    return this.rect;
  }

  querySelector<T extends SafeElement = SafeElement>(selector: string): T | null {
    if (selector.startsWith("#")) {
      const targetId = selector.slice(1);
      return this.find((el) => el.id === targetId) as T | null;
    }
    if (selector.startsWith("[data-ver-action=")) {
      const match = /^\[data-ver-action="([^"]+)"\]$/.exec(selector);
      if (match) return this.find((el) => el.dataset.verAction === match[1]) as T | null;
    }
    return null;
  }

  querySelectorAll(selector: string): SafeElement[] {
    if (selector !== "button[data-ver-action]:not(:disabled)") throw new Error(selector);
    return this.findAll(el => el.tagName === "BUTTON" && !!el.dataset.verAction && !el.disabled);
  }

  find(pred: (el: SafeElement) => boolean): SafeElement | null {
    for (const child of this.children) {
      if (pred(child)) return child;
      const nested = child.find(pred);
      if (nested) return nested;
    }
    return null;
  }

  findAll(pred: (el: SafeElement) => boolean, out: SafeElement[] = []): SafeElement[] {
    for (const child of this.children) {
      if (pred(child)) out.push(child);
      child.findAll(pred, out);
    }
    return out;
  }
}

function makeSnapshot(opts: {
  revisions?: Array<{ revision: number; parentRevision: number | null; summary: string }>;
  previewRev?: number | null;
  skeletonId?: string;
  needsRepair?: boolean;
}): StudioProjectSnapshot {
  const revisions = (opts.revisions ?? []).map((r) => ({
    revision: r.revision,
    parentRevision: r.parentRevision,
    summary: r.summary,
    sourceRev: "a".repeat(64),
    artifactDigestHex: "b".repeat(64),
    artifactDigestLabel: `digest-v${r.revision}`,
    evidenceId: `ev-${r.revision}`,
    piActiveLeafId: null,
    createdAt: "2026-12-07T00:00:00.000Z",
  }));
  return {
    projectSessionId: "sess-1",
    project: {
      projectId: "proj-1",
      name: "Test Game",
      engineId: "phaser-2d",
      skeletonId: opts.skeletonId ?? "sunlit-cove",
    },
    workspaceDir: "/tmp/proj-1",
    pointers: {
      previewRev: opts.previewRev !== undefined ? opts.previewRev : (revisions.at(-1)?.revision ?? null),
      casVersion: 2,
      updatedAt: "2026-12-07T00:00:00.000Z",
    },
    syncState: { projectId: "proj-1", syncedCasVersion: 2, activeAttemptId: null, updatedAt: "2026-12-07T00:00:00.000Z" },
    bootstrapState: revisions.length > 0 ? "ready" : "uninitialized",
    busyByOtherProcess: false,
    needsRepair: Boolean(opts.needsRepair),
    activeTurn: null,
    revisions,
    config: null,
    assetsManifest: null,
    preview: null,
  } as unknown as StudioProjectSnapshot;
}

describe("version-history pure helpers", () => {
  it("reserves version numbers for exact matches and preserves the order of duplicate titles", () => {
    const rows = [
      { revision: 120, displayTitle: "Jump v12" },
      { revision: 12, displayTitle: "Lift" },
      { revision: 3, displayTitle: "Jump v12" },
    ];
    expect(filterRevisions(rows, "  ")).toBe(rows);
    for (const number of ["v12", " 12 ", "V12"]) expect(filterRevisions(rows, number)).toEqual([rows[1]]);
    expect(filterRevisions(rows, "v1")).toEqual([]);
    expect(filterRevisions(rows, "uMP")).toEqual([rows[0], rows[2]]);
  });

  it("anchors #verPopover directly below #verBtn with 8px viewport clamping", () => {
    const normal = computeVersionPopoverPosition(
      { left: 168, top: 8, right: 238, bottom: 35, width: 70, height: 27 },
      352,
      1440,
      900,
    );
    expect(normal).toEqual({ left: 168, top: 41, maxHeight: 460 });

    // Clamps to right margin when anchor is near right edge
    const nearRight = computeVersionPopoverPosition(
      { left: 720, top: 8, right: 790, bottom: 35, width: 70, height: 27 },
      352,
      800,
      600,
    );
    expect(nearRight.left).toBe(800 - 352 - 8);
    expect(nearRight.top).toBe(41);

    // Clamps to left margin if anchor is offscreen left
    const offLeft = computeVersionPopoverPosition(
      { left: -20, top: 8, right: 40, bottom: 35, width: 60, height: 27 },
      352,
      1024,
      768,
    );
    expect(offLeft.left).toBe(8);

    const short = computeVersionPopoverPosition(
      { left: 215, top: 78, right: 240, bottom: 106, width: 25, height: 28 }, 352, 245, 135,
    );
    expect(short.left).toBe(8);
    expect(short.top + short.maxHeight).toBeLessThan(78);
    expect(short.top).toBeGreaterThanOrEqual(8);
  });

  it("derives honest bilingual pill labels and keeps template draft clickable", () => {
    const zh = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const en = createWorkbenchI18n({ initialLocale: "en-US", storage: null });

    // Clean saved v3 (latest)
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: 3,
        editingRev: 3,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 3,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "v3", disabled: false, tone: "clean", indicator: "" });

    // Compact preview labels identify the mounted version without relying on color.
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: 1,
        editingRev: 3,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 3,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({
      label: "v1",
      disabled: false,
      tone: "history",
      indicator: "预览",
      title: "预览 v1，正在编辑 v3，点击切换或恢复版本",
    });

    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: 1,
        editingRev: 3,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 3,
        syncPending: false,
        needsRepair: false,
        locale: "en-US",
        t: en.t,
      }),
    ).toMatchObject({
      label: "v1",
      disabled: false,
      tone: "history",
      indicator: "Preview",
      title: "Preview v1 · Editing v3 · Switch or restore versions",
    });

    // Unsaved live edits on v3
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: 3,
        hasDirty: true,
        isBlankPreV1: false,
        revisionCount: 3,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "v3 · 未保存", disabled: false, tone: "unsaved", indicator: "" });

    // Freshly sealed official template v1 -> calm neutral pill, no dot
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: 1,
        editingRev: 1,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 1,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "v1", disabled: false, tone: "clean", indicator: "" });

    // Dirty edits on v1 carry an explicit Unsaved label.
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: 1,
        editingRev: 1,
        hasDirty: true,
        isBlankPreV1: false,
        revisionCount: 1,
        syncPending: false,
        needsRepair: false,
        locale: "en-US",
        t: en.t,
      }),
    ).toMatchObject({ label: "v1 · Unsaved", disabled: false, tone: "unsaved", indicator: "" });

    // Untouched pre-v1 template (legacy/Godot) -> calm neutral pill, NO amber dot, stays clickable
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "模板原版", disabled: false, tone: "clean", indicator: "" });

    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "en-US",
        t: en.t,
      }),
    ).toMatchObject({ label: "Template", disabled: false, tone: "clean", indicator: "" });

    // Dirty edits on a pre-v1 template
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: true,
        isBlankPreV1: false,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "模板 · 未保存", disabled: false, tone: "unsaved", indicator: "" });

    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: true,
        isBlankPreV1: false,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "en-US",
        t: en.t,
      }),
    ).toMatchObject({ label: "Template · Unsaved", disabled: false, tone: "unsaved", indicator: "" });

    // Draft preview over an existing saved revision
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 1,
        syncPending: false,
        needsRepair: false,
        locale: "en-US",
        t: en.t,
      }),
    ).toMatchObject({ label: "Draft · Unsaved", disabled: false, tone: "unsaved", indicator: "" });

    // Blank project
    expect(
      deriveVersionPillState({
        hasProject: true,
        mountedRev: null,
        hasDirty: false,
        isBlankPreV1: true,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "zh-CN",
        t: zh.t,
      }),
    ).toMatchObject({ label: "空白", disabled: false, tone: "clean" });

    // No project -> disabled
    expect(
      deriveVersionPillState({
        hasProject: false,
        mountedRev: null,
        hasDirty: false,
        isBlankPreV1: false,
        revisionCount: 0,
        syncPending: false,
        needsRepair: false,
        locale: "en-US",
        t: en.t,
      }),
    ).toMatchObject({ label: "History", disabled: true, tone: "empty" });
  });

  it("marks a newer preview after rollback and keeps recovery notices explicit", () => {
    const { t } = createWorkbenchI18n({ initialLocale: "en-US", storage: null });
    const input = {
      hasProject: true, mountedRev: 3, editingRev: 2, hasDirty: false, isBlankPreV1: false,
      revisionCount: 3, syncPending: false, needsRepair: false, locale: "en-US" as const, t,
    };
    expect(deriveVersionPillState(input)).toMatchObject({
      label: "v3", indicator: "Preview", title: "Preview v3 · Editing v2 · Switch or restore versions",
    });
    expect(deriveVersionPillState({ ...input, mountedRev: 2 })).toMatchObject({
      label: "v2", indicator: "", tone: "clean",
    });
    expect(deriveVersionPillState({ ...input, needsRepair: true })).toMatchObject({
      indicator: "!", tone: "repair", title: "Needs repair · Version history",
    });
    expect(deriveVersionPillState({ ...input, syncPending: true })).toMatchObject({
      indicator: "!", tone: "repair", title: "Sync pending · Version history",
    });
  });

  it("resolves quick rollback via the saved parent revision", () => {
    const snap = makeSnapshot({
      revisions: [
        { revision: 1, parentRevision: null, summary: "init" },
        { revision: 2, parentRevision: 1, summary: "jump feel" },
        { revision: 3, parentRevision: 2, summary: "boss wave" },
      ],
      previewRev: 3,
    });
    expect(resolveQuickRollbackTarget(snap, 3)).toBe(2);

    const single = makeSnapshot({
      revisions: [{ revision: 1, parentRevision: null, summary: "init" }],
      previewRev: 1,
    });
    expect(resolveQuickRollbackTarget(single, 1)).toBeNull();
  });
});

describe("createVersionHistoryController DOM behavior (zero innerHTML)", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  beforeEach(() => {
    const resizeListeners = new Set<() => void>();
    (globalThis as unknown as { document: unknown }).document = {
      createElement: (tag: string) => new SafeElement(tag),
      createElementNS: (_ns: string, tag: string) => new SafeElement(tag),
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
    };
    (globalThis as unknown as { window: unknown }).window = {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener: (_type: string, fn: () => void) => resizeListeners.add(fn),
      removeEventListener: (_type: string, fn: () => void) => resizeListeners.delete(fn),
    };
  });

  afterEach(() => {
    (globalThis as unknown as { document: unknown }).document = prevDoc;
    (globalThis as unknown as { window: unknown }).window = prevWin;
  });

  function createHarness() {
    const verBtn = new SafeElement("button");
    const verBtnDot = new SafeElement("span");
    const verBtnLabel = new SafeElement("span");
    const verPopover = new SafeElement("div");
    const statusTitle = new SafeElement("span");
    statusTitle.id = "ver-pop-status-title";
    const statusSub = new SafeElement("p");
    statusSub.id = "ver-pop-status-sub";
    const rollbackLatencyBadge = new SafeElement("span");
    rollbackLatencyBadge.id = "rollback-latency-badge";
    const quickActions = new SafeElement("div");
    quickActions.id = "ver-pop-quick-actions";
    const divider = new SafeElement("div");
    divider.id = "ver-pop-divider";
    const listLabel = new SafeElement("div");
    listLabel.id = "ver-pop-list-label";
    const searchBar = new SafeElement("label");
    searchBar.id = "ver-search";
    searchBar.hidden = true;
    const search = new SafeElement("input");
    search.id = "ver-search-input";
    searchBar.append(search);
    const verList = new SafeElement("div");
    verList.id = "ver-list";
    verPopover.append(statusTitle, statusSub, rollbackLatencyBadge, quickActions, divider, searchBar, listLabel, verList);
    return { verBtn, verBtnDot, verBtnLabel, verPopover, verList, rollbackLatencyBadge, statusTitle, statusSub, quickActions,
      searchBar, search, listLabel };
  }

  const jump = "\u8df3\u8dc3";

  function searchHarness(count = 30, initialLocale: "en-US" | "zh-CN" = "en-US") {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale, storage: null });
    const revisions = Array.from({ length: count }, (_, i) => ({
      revision: i + 1, parentRevision: i || null, summary: "Edit " + (i + 1),
    }));
    let snap = makeSnapshot({ revisions, previewRev: Math.min(count, 24) });
    for (const rev of snap.revisions) {
      rev.projectId = snap.project.projectId;
      if ([12, 27].includes(rev.revision)) rev.summary = "Long Jump " + jump + " boost";
      if (rev.revision === 6) rev.summary = "Open /Users/private-folder/game/main.ts";
      if (rev.revision === 7) Object.assign(rev, { commandId: "studio-tune-7", summary: "Hidden tuning request" });
    }
    const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() };
    const ipc = vi.fn();
    Object.assign(window, { localStorage: storage, pressmakeDesktop: new Proxy({}, { get: () => ipc }) });
    const actions = {
      refreshVersions: vi.fn(), onDiscardUnsavedDraft: vi.fn(), onRollbackToRevision: vi.fn(),
      onMountRevision: vi.fn(), onStartAbCompare: vi.fn(), onSaveTemplateAsV1: vi.fn(),
    };
    const changes = { blockedReason: () => null, restore: vi.fn(), getRevisionSummary: vi.fn() };
    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement, verBtnDot: h.verBtnDot as unknown as HTMLElement,
      verBtnLabel: h.verBtnLabel as unknown as HTMLElement, verPopover: h.verPopover as unknown as HTMLElement,
      verList: h.verList as unknown as HTMLElement, rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => snap, getMountedRevision: () => Math.min(count, 12),
      hasUnsavedDraft: () => false, isBlankPreV1: () => false, isSyncPending: () => false, isWriteRunning: () => false,
      isProjectSwitching: () => false, isInAbCompare: () => false, canSaveTemplateV1: () => false,
      getLastRollbackBadge: () => "", getLocale: i18n.getLocale, t: i18n.t, showToast: vi.fn(), changes, ...actions,
    });
    h.verBtn.focus();
    controller.openPopover();
    storage.getItem.mockClear();
    const type = (value: string, isComposing = false) => {
      h.search.value = value;
      h.search.emit("input", { isComposing });
    };
    const visible = () => h.verList.children.filter(row => row.dataset.revision).map(row => Number(row.dataset.revision));
    const action = (name: string) => h.verPopover.querySelector('[data-ver-action="' + name + '"]');
    return {
      ...h, controller, snap, i18n, type, visible, action, actions,
      calls: [...Object.values(storage), ...Object.values(actions), changes.restore, changes.getRevisionSummary, ipc],
      switchProject: () => { snap = { ...snap, projectSessionId: "another" }; controller.syncPill(); },
    };
  }

  it.each([3, 7, 8, 30])("shows a search field only from eight saved versions (%i)", count => {
    const h = searchHarness(count);
    expect(h.searchBar.hidden).toBe(count < 8);
    expect(h.listLabel.classList.contains("hidden")).toBe(count >= 8);
    expect(h.visible()).toEqual(Array.from({ length: count }, (_, i) => count - i));
    if (count >= 8) {
      expect(document.activeElement).toBe(h.search);
      expect(h.search.getAttribute("aria-label")).toBe(h.i18n.t("ver.pop.searchPlaceholder"));
    }
    h.controller.dispose();
  });

  it("matches only displayed titles and numbers, clears an empty result, and never calls the host or storage", () => {
    const h = searchHarness();
    h.type("jUmP");
    expect(h.visible()).toEqual([27, 12]);
    h.type(" 12 ");
    expect(h.visible()).toEqual([12]);
    h.type("GAMEPLAY TUNING");
    expect(h.visible()).toEqual([7]);
    for (const term of ["Hidden tuning request", "private-folder", "studio-tune-7", "digest-v", "v99"]) {
      h.type(term);
      expect(h.visible()).toEqual([]);
      expect(document.activeElement).toBe(h.search);
    }
    expect(h.verList.textContent).toContain(h.i18n.t("ver.pop.searchEmpty"));
    const clear = h.action("clear-search")!;
    expect(clear.textContent).toBe(h.i18n.t("ver.pop.searchClear"));
    h.verPopover.emit("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(clear);
    clear.click();
    expect(h.search.value).toBe("");
    expect(document.activeElement).toBe(h.search);
    expect(h.visible()).toHaveLength(30);
    h.verPopover.emit("keydown", { key: "Enter" });
    for (const call of h.calls) expect(call).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it("preserves the input and arrow keys during Chinese composition, including a live refresh", () => {
    const h = searchHarness(30, "zh-CN");
    h.search.emit("compositionstart");
    h.type("tiaoyue", true);
    expect(h.visible()).toHaveLength(30);
    expect(h.verPopover.emit("keydown", { key: "ArrowDown" }).preventDefault).not.toHaveBeenCalled();
    h.controller.renderPopover();
    expect(h.search.value).toBe("tiaoyue");
    expect(document.activeElement).toBe(h.search);
    h.type(jump, true);
    expect(h.visible()).toHaveLength(30);
    h.search.emit("compositionend");
    expect(h.visible()).toEqual([27, 12]);
    expect(document.activeElement).toBe(h.search);
    h.type("Gameplay tuning");
    expect(h.visible()).toEqual([]);
    h.i18n.setLocale("en-US", null);
    h.controller.renderPopover();
    expect(h.visible()).toEqual([7]);
    h.controller.dispose();
  });

  it("cycles through visible actions only and compares the real playing revision against the editing pointer", () => {
    const h = searchHarness();
    const stale = h.action("rollback-row")!;
    h.type("jump");
    stale.click();
    expect(h.actions.onRollbackToRevision).not.toHaveBeenCalled();
    for (const rev of [27, 27, 27, 12, 12, 12, 27]) {
      h.verPopover.emit("keydown", { key: "ArrowDown" });
      expect((document.activeElement as HTMLElement).dataset.targetRev).toBe(String(rev));
    }
    h.verPopover.emit("keydown", { key: "ArrowUp" });
    expect(document.activeElement).toBe(h.verList.children[1]!.querySelector('[data-ver-action="rollback-row"]'));
    h.search.focus();
    h.type("v24");
    expect(h.verList.textContent).not.toContain("Playing");
    expect(h.action("ab-compare")).toBeNull();
    h.type("v12");
    expect(h.visible()).toEqual([12]);
    expect(h.verList.textContent).toContain("Playing");
    expect(h.action("quick-rollback")!.dataset.targetRev).toBe("23");
    h.action("ab-compare")!.click();
    expect(h.actions.onStartAbCompare).toHaveBeenCalledExactlyOnceWith(12, 24);
    expect(h.search.value).toBe("");
    h.controller.dispose();
  });

  it("hides search during a change review and restores the filtered list on return", () => {
    const h = searchHarness();
    h.type("v12");
    h.action("changes")!.click();
    expect(h.searchBar.hidden).toBe(true);
    expect(h.visible()).toEqual([]);
    h.action("history")!.click();
    expect(h.searchBar.hidden).toBe(false);
    expect(h.search.value).toBe("v12");
    expect(h.visible()).toEqual([12]);
    h.controller.dispose();
  });

  it("keeps rollback recovery read-only even across new queries and a clear", () => {
    const h = searchHarness();
    h.type("v12");
    const rollback = h.action("rollback-row")!;
    expect(h.controller.rollbackConflictHandler(h.snap)()).toBe(true);
    expect(h.visible()).toEqual([12]);
    h.search.focus();
    h.type("v99");
    h.action("clear-search")!.click();
    expect(h.visible()).toHaveLength(30);
    expect(h.action("refresh-versions")).not.toBeNull();
    expect(h.action("quick-rollback")).toBeNull();
    expect(h.verList.find(el => !!el.dataset.verAction)).toBeNull();
    rollback.click();
    expect(h.actions.onRollbackToRevision).not.toHaveBeenCalled();
    expect(h.actions.refreshVersions).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it("resets search on dismissal, session change or a drop below the threshold", () => {
    const h = searchHarness();
    h.type("v12");
    h.controller.closePopover();
    h.controller.openPopover();
    expect(h.search.value).toBe("");
    expect(h.visible()).toHaveLength(30);
    h.type("jump");
    h.switchProject();
    expect(h.controller.isOpen()).toBe(false);
    h.controller.openPopover();
    expect(h.search.value).toBe("");
    expect(h.visible()).toHaveLength(30);
    h.type("v12");
    h.snap.revisions.splice(7);
    h.controller.syncPill();
    expect(h.search.value).toBe("");
    expect(h.searchBar.hidden).toBe(true);
    expect(h.visible()).toHaveLength(7);
    h.controller.dispose();
  });

  it("distinguishes checks from the mounted and editing pointers, including after rollback", () => {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale: "en-US", storage: null });
    const snap = makeSnapshot({ revisions: [
      { revision: 1, parentRevision: null, summary: "Initial template baseline (Demo)" },
      { revision: 2, parentRevision: 1, summary: "Apply tuning: runSpeed=300" },
      { revision: 3, parentRevision: 2, summary: "Apply tuning: my actual request" },
    ], previewRev: 2 });
    for (const rev of snap.revisions) rev.projectId = snap.project.projectId;
    Object.assign(snap.revisions[0]!, { commandId: "studio-template-v1-f123abcd", evidenceId: "tpl-baseline-1", needsFullShipCheck: true });
    Object.assign(snap.revisions[1]!, { commandId: "studio-doc-promote-1234abcd", verificationTrack: "full_gate", needsFullShipCheck: false });
    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement, verBtnDot: h.verBtnDot as unknown as HTMLElement,
      verBtnLabel: h.verBtnLabel as unknown as HTMLElement, verPopover: h.verPopover as unknown as HTMLElement,
      verList: h.verList as unknown as HTMLElement, rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => snap, getMountedRevision: () => snap.pointers.previewRev,
      hasUnsavedDraft: () => false, isBlankPreV1: () => false, isSyncPending: () => false, isWriteRunning: () => false,
      isProjectSwitching: () => false, isInAbCompare: () => false, canSaveTemplateV1: () => false,
      getLastRollbackBadge: () => "", getLocale: i18n.getLocale, t: i18n.t, showToast: vi.fn(),
      refreshVersions: vi.fn(),
      onDiscardUnsavedDraft: vi.fn(), onRollbackToRevision: vi.fn(), onMountRevision: vi.fn(),
      onStartAbCompare: vi.fn(), onSaveTemplateAsV1: vi.fn(),
    });
    controller.openPopover();
    const row = (n: number) => h.verList.children.find(el => el.dataset.revision === String(n))!.textContent;
    expect(row(1)).toContain("Not verified");
    expect(row(2)).toContain("Playtest passed");
    expect(row(3)).toContain("Check status unknown");
    expect(row(3)).toContain("Apply tuning: my actual request");
    expect(h.verList.textContent).not.toMatch(/Initial template baseline|runSpeed=300|digest-v/);
    snap.pointers.previewRev = 1;
    controller.renderPopover();
    expect(row(1)).toContain("Not verified");
    expect(row(2)).toContain("Playtest passed");
    controller.dispose();
  });

  it("separates mounted and editing versions, shows binary changes and blocks stale or busy turn actions", async () => {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale: "en-US", storage: null });
    const snap = makeSnapshot({
      revisions: [
        { revision: 1, parentRevision: null, summary: "Base" },
        { revision: 2, parentRevision: 1, summary: "Add a boat" },
      ],
    });
    snap.pointers.projectId = snap.project.projectId;
    for (const rev of snap.revisions) {
      rev.projectId = snap.project.projectId;
      rev.commandId = "cmd-" + rev.revision;
    }
    let current = snap;
    let dirty = false;
    const restore = vi.fn(async () => {});
    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement,
      verBtnDot: h.verBtnDot as unknown as HTMLElement,
      verBtnLabel: h.verBtnLabel as unknown as HTMLElement,
      verPopover: h.verPopover as unknown as HTMLElement,
      verList: h.verList as unknown as HTMLElement,
      rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => current, getMountedRevision: () => 1, hasUnsavedDraft: () => dirty,
      isBlankPreV1: () => false, isSyncPending: () => false, isWriteRunning: () => false,
      isProjectSwitching: () => false, isInAbCompare: () => false, canSaveTemplateV1: () => false,
      getLastRollbackBadge: () => "", getLocale: i18n.getLocale, t: i18n.t, showToast: vi.fn(),
      refreshVersions: vi.fn(),
      onDiscardUnsavedDraft: vi.fn(), onRollbackToRevision: vi.fn(), onMountRevision: vi.fn(),
      onStartAbCompare: vi.fn(), onSaveTemplateAsV1: vi.fn(),
      changes: {
        blockedReason: () => null, restore,
        getRevisionSummary: async () => ({
          revision: snap.revisions[1]!, previousRevision: snap.revisions[0]!,
          origin: { kind: "edit", attemptId: "at-2", baseCasVersion: 1, turnStartRevision: 2 },
          configValues: { speed: 2 }, previousConfigValues: { speed: 1 },
          assetSlots: [{ slotId: "hero", label: "Boat", source: "local", adoptedPath: "assets/hero.glb", adoptedHash: "a" }],
          previousAssetSlots: [],
          fileDiff: { filesChanged: 3, totalAdded: 0, totalRemoved: 0, truncatedFiles: false,
            files: ["boat.png", "sail.wav", "hero.glb"].map(path => ({
              path, status: "added" as const, isBinary: true, addedLines: 0, removedLines: 0, truncated: false,
              oldBytes: 0, newBytes: 42, lines: [],
            })) },
        }),
      },
    });
    const undo = () => h.verPopover.querySelector('[data-ver-action="undo-turn"]');
    controller.openChanges(2, snap);
    await vi.waitFor(() => expect(undo()).not.toBeNull());
    expect(h.statusTitle.textContent).toContain("Editing v2 · Playing v1");
    expect(h.statusSub.textContent).toContain("existing charges stay unchanged");
    for (const name of ["hero.glb", "boat.png", "sail.wav", "speed · 1 → 2"]) expect(h.verList.textContent).toContain(name);
    expect(undo()?.dataset.targetRev).toBe("1");
    current = { ...snap, syncState: { ...snap.syncState, activeAttemptId: "busy" } };
    undo()!.click();
    expect(restore).not.toHaveBeenCalled();
    expect(undo()?.disabled).toBe(true);
    current = snap;
    dirty = true;
    controller.syncPill();
    expect(undo()?.disabled).toBe(true);
    dirty = false;
    controller.syncPill();
    // The desktop forwards the batch method directly from preload. An
    // in-place evidence replacement while it is pending must retire the review.
    const getTurnChangesSummary = vi.fn(async () => structuredClone({
      summary: {
        revision: snap.revisions[1], previousRevision: snap.revisions[0],
        origin: { kind: "edit", attemptId: "at-2", baseCasVersion: 1, turnStartRevision: 2 },
        configValues: {}, previousConfigValues: {}, assetSlots: [], previousAssetSlots: [],
      },
      ancestors: [],
    }));
    Object.assign(window, { pressmakeDesktop: { getTurnChangesSummary } });
    controller.openChanges(2, snap);
    snap.revisions[0]!.evidenceId = "new-proof";
    await vi.waitFor(() => expect(h.statusSub.textContent).toContain("version changed"));
    expect(undo()).toBeNull();
    controller.openChanges(2, snap);
    await vi.waitFor(() => expect(undo()).not.toBeNull());
    expect(getTurnChangesSummary).toHaveBeenCalledTimes(2);
    const stale = undo()!;
    current = { ...snap, pointers: { ...snap.pointers, casVersion: 4 } };
    stale.click();
    expect(restore).not.toHaveBeenCalled();
    expect(h.statusSub.textContent).toContain("version changed");
    current = { ...snap, projectSessionId: "another-project" };
    controller.syncPill();
    expect(controller.isOpen()).toBe(false);
    stale.click();
    expect(restore).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("previews the entire inverse, requires a click, and never turns a conflict into a version rollback", async () => {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const snap = makeSnapshot({ revisions: [1, 2, 3].map(revision => ({
      revision, parentRevision: revision === 1 ? null : revision - 1, summary: "Update",
    })) });
    snap.pointers.casVersion = snap.syncState.syncedCasVersion = 3;
    snap.pointers.projectId = snap.project.projectId;
    for (const rev of snap.revisions) {
      rev.projectId = snap.project.projectId;
      rev.commandId = "command-" + rev.revision;
    }
    let conflict = false;
    const apply = vi.fn(async () => {});
    const rollback = vi.fn();
    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement,
      verBtnDot: h.verBtnDot as unknown as HTMLElement,
      verBtnLabel: h.verBtnLabel as unknown as HTMLElement,
      verPopover: h.verPopover as unknown as HTMLElement,
      verList: h.verList as unknown as HTMLElement,
      rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => snap, getMountedRevision: () => 3, hasUnsavedDraft: () => false,
      isBlankPreV1: () => false, isSyncPending: () => false, isWriteRunning: () => false,
      isProjectSwitching: () => false, isInAbCompare: () => false, canSaveTemplateV1: () => false,
      getLastRollbackBadge: () => "", getLocale: i18n.getLocale, t: i18n.t, showToast: vi.fn(),
      refreshVersions: vi.fn(),
      onDiscardUnsavedDraft: vi.fn(), onRollbackToRevision: rollback, onMountRevision: vi.fn(),
      onStartAbCompare: vi.fn(), onSaveTemplateAsV1: vi.fn(),
      changes: {
        blockedReason: () => null, restore: rollback,
        getRevisionSummary: async () => ({
          revision: snap.revisions[1]!, previousRevision: snap.revisions[0]!,
          origin: { kind: "edit", attemptId: "at-2", baseCasVersion: 1, turnStartRevision: 2 },
          configValues: { scale: 2 }, previousConfigValues: { scale: 1 }, assetSlots: [], previousAssetSlots: [],
        }),
        inverse: {
          apply,
          preview: async () => conflict ? { status: "blocked", reason: "overlap", paths: ["music.wav"] } : {
            status: "ready", direction: "undo", turnRevision: 2, baseRevision: 1, reviewDigest: "e".repeat(64),
            files: [{ path: "music.wav", action: "add" }, { path: "new.ts", action: "remove" }],
          },
        },
      },
    });
    const undo = () => h.verPopover.querySelector('[data-ver-action="undo-earlier-turn"]');
    controller.openChanges(2, snap);
    await vi.waitFor(() => expect(undo()).not.toBeNull());
    expect(h.verList.textContent).toContain("新增 · music.wav");
    expect(h.verList.textContent).toContain("移除 · new.ts");
    expect(h.verList.textContent).toContain("scale · 2 → 1");
    expect(apply).not.toHaveBeenCalled();
    const btn = undo()!;
    btn.click();
    btn.click();
    await vi.waitFor(() => expect(controller.hasActionInFlight()).toBe(false));
    expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      request: expect.objectContaining({ revision: 2, expectedRevision: 3, expectedCasVersion: 3 }),
      plan: expect.objectContaining({ reviewDigest: "e".repeat(64) }),
    }));
    conflict = true;
    controller.openChanges(2, snap);
    await vi.waitFor(() => expect(h.verList.textContent).toContain("后续版本改动过相同文件"));
    expect(h.verList.textContent).toContain("music.wav");
    expect(undo()).toBeNull();
    expect(rollback).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("opens anchored below #verBtn, renders 1-click rollback to v(N-1) with re-entry lock, and shows current badge", async () => {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    let resolveRollback!: () => void;
    const onRollbackToRevision = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRollback = resolve;
        }),
    );
    const snap = makeSnapshot({
      revisions: [
        { revision: 1, parentRevision: null, summary: "初版" },
        { revision: 2, parentRevision: 1, summary: "加入连击" },
        { revision: 3, parentRevision: 2, summary: "调整镜头" },
      ],
      previewRev: 3,
    });

    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement,
      verBtnDot: h.verBtnDot as unknown as HTMLElement,
      verBtnLabel: h.verBtnLabel as unknown as HTMLElement,
      verPopover: h.verPopover as unknown as HTMLElement,
      verList: h.verList as unknown as HTMLElement,
      rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedRevision: () => 3,
      hasUnsavedDraft: () => false,
      isBlankPreV1: () => false,
      isSyncPending: () => false,
      isWriteRunning: () => false,
      isProjectSwitching: () => false,
      isInAbCompare: () => false,
      canSaveTemplateV1: () => false,
      getLastRollbackBadge: () => "",
      getLocale: () => i18n.getLocale(),
      t: i18n.t,
      showToast: vi.fn(),
      refreshVersions: vi.fn(),
      onDiscardUnsavedDraft: vi.fn(async () => {}),
      onRollbackToRevision,
      onMountRevision: vi.fn(async () => {}),
      onStartAbCompare: vi.fn(async () => {}),
      onSaveTemplateAsV1: vi.fn(async () => {}),
    });

    controller.syncPill();
    expect(h.verBtn.disabled).toBe(false);
    expect(h.verBtnLabel.textContent).toBe("v3");
    expect(h.verBtnDot.classList.contains("hidden")).toBe(true);
    expect(h.verBtn.getAttribute("aria-label")).toBe("v3 · 版本历史与一键撤销");

    controller.openPopover();
    expect(h.verPopover.classList.contains("open")).toBe(true);
    expect(h.verPopover.style.left).toBe("clamp(8px, 140px, calc(100vw - var(--pm-version-popover-width) - 8px))");
    expect(h.verPopover.style.top).toBe("clamp(8px, 41px, calc(100vh - 8px))");
    expect(h.verPopover.style.right).toBe("auto");

    const quickRb = h.verPopover.querySelector('[data-ver-action="quick-rollback"]');
    expect(quickRb).not.toBeNull();
    expect(quickRb!.textContent).toContain("一键回退到 v2");

    // Current badge appears on v3 row
    expect(h.verList.textContent).toContain("当前");
    expect(h.verList.textContent).toContain("回退到此版");
    expect(h.verList.textContent).toContain("A/B 对比");

    // Re-entry guard: rapid double click triggers rollback only once while in flight
    quickRb!.click();
    quickRb!.click();
    await Promise.resolve();
    expect(onRollbackToRevision).toHaveBeenCalledTimes(1);
    expect(onRollbackToRevision).toHaveBeenCalledWith(2, snap);

    resolveRollback();
    await Promise.resolve();
    expect(controller.isOpen()).toBe(false);
    controller.dispose();
  });

  function conflictHarness() {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale: "en-US", storage: null });
    const revisions = [1, 2, 3, 4].map(revision => ({
      revision, parentRevision: revision === 1 ? null : revision - 1, summary: "Edit " + revision,
    }));
    let snap = makeSnapshot({ revisions: revisions.slice(0, 3) });
    const showToast = vi.fn();
    const refreshVersions = vi.fn(async (_sessionId: string): Promise<StudioProjectSnapshot | null> => {
      const next = makeSnapshot({ revisions });
      snap = { ...next, pointers: { ...next.pointers, casVersion: 3 }, syncState: { ...next.syncState, syncedCasVersion: 3 } };
      return snap;
    });
    const onRollbackToRevision = vi.fn(async (_target: number, before: StudioProjectSnapshot): Promise<void> => {
      const recover = controller.rollbackConflictHandler(before);
      await Promise.resolve();
      recover();
    });
    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement,
      verBtnDot: h.verBtnDot as unknown as HTMLElement, verBtnLabel: h.verBtnLabel as unknown as HTMLElement,
      verPopover: h.verPopover as unknown as HTMLElement, verList: h.verList as unknown as HTMLElement,
      rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => snap, getMountedRevision: () => 3, hasUnsavedDraft: () => false,
      isBlankPreV1: () => false, isSyncPending: () => false, isWriteRunning: () => false,
      isProjectSwitching: () => false, isInAbCompare: () => false, canSaveTemplateV1: () => false,
      getLastRollbackBadge: () => "", getLocale: i18n.getLocale, t: i18n.t, showToast,
      refreshVersions, onRollbackToRevision, onDiscardUnsavedDraft: vi.fn(), onMountRevision: vi.fn(),
      onStartAbCompare: vi.fn(), onSaveTemplateAsV1: vi.fn(),
    });
    const action = (name: string, revision?: number) => h.verPopover.find(el =>
      el.dataset.verAction === name && (!revision || el.dataset.targetRev === String(revision)));
    controller.syncPill();
    return {
      ...h, controller, action, onRollbackToRevision, refreshVersions, snap, showToast,
      switchProject: () => { snap = { ...snap, projectSessionId: "other" }; controller.syncPill(); },
    };
  }

  it("suppresses the dialog outline after refresh while keeping the refresh button keyboard ring", async () => {
    const css = await readFile(new URL("./version-history-ux.css", import.meta.url), "utf8");
    expect(css).toMatch(/#verPopover\.popover:focus\s*\{[^}]*outline: none;/);
    expect(css).toMatch(/\[data-ver-action="refresh-versions"\]:focus-visible\s*\{[^}]*box-shadow: var\(--pm-focus-ring\)/);
  });

  it.each([["rollback-row", 1], ["quick-rollback", 2]] as const)(
    "keeps %s conflicts in place and requires a fresh choice after a read-only refresh", async (name, target) => {
      const h = conflictHarness();
      h.controller.openPopover();
      const stale = h.action(name, target)!;
      stale.click();
      expect(h.controller.isOpen()).toBe(true);
      await vi.waitFor(() => expect(h.controller.hasActionInFlight()).toBe(false));
      expect(h.onRollbackToRevision).toHaveBeenCalledWith(target, h.snap);
      expect(h.quickActions.textContent).toContain("workspace changed");
      expect(h.showToast).not.toHaveBeenCalled();
      expect(h.action("rollback-row")).toBeNull();
      expect(h.refreshVersions).not.toHaveBeenCalled();
      const refresh = h.action("refresh-versions")!;
      expect(refresh.focused).toBe(true);
      refresh.click();
      refresh.click();
      await vi.waitFor(() => expect(h.controller.hasActionInFlight()).toBe(false));
      expect(h.refreshVersions).toHaveBeenCalledExactlyOnceWith("sess-1");
      expect(h.action("refresh-versions")).toBeNull();
      expect(h.controller.isOpen()).toBe(true);
      expect(h.statusTitle.textContent).toBe("Editing v4 · Playing v3");
      expect(h.verList.textContent).toContain("v4");
      expect(h.verPopover.focused).toBe(true);
      stale.click();
      expect(h.onRollbackToRevision).toHaveBeenCalledTimes(1);
      h.action("rollback-row", 2)!.click();
      expect(h.onRollbackToRevision).toHaveBeenLastCalledWith(2, expect.objectContaining({
        pointers: expect.objectContaining({ previewRev: 4, casVersion: 3 }),
      }));
      h.controller.dispose();
    },
  );

  it("recovers keyboard undo outside History and keeps a failed refresh retryable without writing", async () => {
    const h = conflictHarness();
    expect(h.controller.rollbackConflictHandler(h.snap)()).toBe(true);
    expect(h.controller.isOpen()).toBe(true);
    h.refreshVersions.mockResolvedValueOnce(null);
    h.action("refresh-versions")!.click();
    await vi.waitFor(() => expect(h.quickActions.textContent).toContain("Try again"));
    expect(h.action("quick-rollback")).toBeNull();
    h.action("refresh-versions")!.click();
    await vi.waitFor(() => expect(h.action("refresh-versions")).toBeNull());
    expect(h.refreshVersions).toHaveBeenCalledTimes(2);
    expect(h.onRollbackToRevision).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it("keeps a dismissed conflict out of a reopened panel and ignores it after a project switch", async () => {
    const h = conflictHarness();
    h.controller.openPopover();
    h.action("rollback-row", 1)!.click();
    h.controller.closePopover();
    h.controller.openPopover();
    await vi.waitFor(() => expect(h.controller.hasActionInFlight()).toBe(false));
    expect(h.action("refresh-versions")).toBeNull();
    expect(h.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("workspace changed"));
    const recover = h.controller.rollbackConflictHandler(h.snap);
    h.switchProject();
    expect(recover()).toBe(false);
    expect(h.showToast).toHaveBeenCalledOnce();
    expect(h.controller.isOpen()).toBe(false);
    h.controller.dispose();
  });

  it("allows opening template draft popover and offers Save as v1 action", async () => {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const onSaveTemplateAsV1 = vi.fn(async () => {}).mockRejectedValueOnce(new Error("disk unavailable"));
    const showToast = vi.fn();
    const snap = makeSnapshot({ revisions: [], previewRev: null, skeletonId: "sunlit-cove" });

    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement,
      verBtnDot: h.verBtnDot as unknown as HTMLElement,
      verBtnLabel: h.verBtnLabel as unknown as HTMLElement,
      verPopover: h.verPopover as unknown as HTMLElement,
      verList: h.verList as unknown as HTMLElement,
      rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedRevision: () => null,
      hasUnsavedDraft: () => true,
      isBlankPreV1: () => false,
      isSyncPending: () => false,
      isWriteRunning: () => false,
      isProjectSwitching: () => false,
      isInAbCompare: () => false,
      canSaveTemplateV1: () => true,
      getLastRollbackBadge: () => "",
      getLocale: () => i18n.getLocale(),
      t: i18n.t,
      showToast,
      refreshVersions: vi.fn(),
      onDiscardUnsavedDraft: vi.fn(async () => {}),
      onRollbackToRevision: vi.fn(async () => {}),
      onMountRevision: vi.fn(async () => {}),
      onStartAbCompare: vi.fn(async () => {}),
      onSaveTemplateAsV1,
    });

    controller.syncPill();
    expect(h.verBtn.disabled).toBe(false);
    expect(h.verBtnLabel.textContent).toBe("模板 · 未保存");

    controller.openPopover();
    expect(h.statusSub.textContent).toContain("保存即可生成首个版本 v1");
    const saveV1Btn = h.verPopover.querySelector('[data-ver-action="save-template-v1"]');
    expect(saveV1Btn).not.toBeNull();
    expect(saveV1Btn!.textContent).toContain("立即保存为 v1");
    expect(h.verPopover.querySelector('[data-ver-action="discard-unsaved"]')).not.toBeNull();
    saveV1Btn!.click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.stringContaining("disk unavailable")));
    expect(controller.hasActionInFlight()).toBe(false);
    controller.openPopover();
    h.verPopover.querySelector('[data-ver-action="save-template-v1"]')!.click();
    expect(onSaveTemplateAsV1).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("closes for a different session and rejects a stale row even when the target revision exists there", () => {
    const h = createHarness();
    const i18n = createWorkbenchI18n({ initialLocale: "en-US", storage: null });
    let snap = makeSnapshot({ revisions: [
      { revision: 1, parentRevision: null, summary: "<v1>" },
      { revision: 2, parentRevision: 1, summary: "Second version" },
    ] });
    const onRollbackToRevision = vi.fn(async () => {});
    const controller = createVersionHistoryController({
      verBtn: h.verBtn as unknown as HTMLButtonElement,
      verBtnDot: h.verBtnDot as unknown as HTMLElement,
      verBtnLabel: h.verBtnLabel as unknown as HTMLElement,
      verPopover: h.verPopover as unknown as HTMLElement,
      verList: h.verList as unknown as HTMLElement,
      rollbackLatencyBadge: h.rollbackLatencyBadge as unknown as HTMLElement,
      getSnapshot: () => snap,
      getMountedRevision: () => snap.pointers.previewRev,
      hasUnsavedDraft: () => false,
      isBlankPreV1: () => false,
      isSyncPending: () => false,
      isWriteRunning: () => false,
      isProjectSwitching: () => false,
      isInAbCompare: () => false,
      canSaveTemplateV1: () => false,
      getLastRollbackBadge: () => "",
      getLocale: () => i18n.getLocale(),
      t: i18n.t,
      showToast: vi.fn(),
      refreshVersions: vi.fn(),
      onDiscardUnsavedDraft: vi.fn(async () => {}),
      onRollbackToRevision,
      onMountRevision: vi.fn(async () => {}),
      onStartAbCompare: vi.fn(async () => {}),
      onSaveTemplateAsV1: vi.fn(async () => {}),
    });
    controller.openPopover();
    const stale = h.verPopover.querySelector('[data-ver-action="quick-rollback"]')!;
    expect(h.verList.textContent).toContain("<v1>");
    snap = { ...snap, projectSessionId: "sess-2" };
    stale.click();
    expect(onRollbackToRevision).not.toHaveBeenCalled();
    controller.syncPill();
    expect(controller.isOpen()).toBe(false);
    expect(h.verBtn.getAttribute("aria-expanded")).toBe("false");
    controller.openPopover();
    stale.click();
    expect(onRollbackToRevision).not.toHaveBeenCalled();
    controller.dispose();
  });
});
