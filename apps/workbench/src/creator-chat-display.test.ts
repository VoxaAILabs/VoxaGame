import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AiRequestErrorDiagnosis,
  ChatHistoryItem,
  ExecutionPlanProposal,
  FailedPlaytestDiagnosis,
  InterruptedTurnSummary,
  TurnQuestionnaire,
} from "@pressmake/protocol";
import { createStreamNavigation, splitStreamText } from "./creator-craft/stream-chrome.js";
import { setActiveWorkbenchLocale } from "./i18n/runtime-locale.js";
import { createWorkbenchI18n } from "./i18n.js";
import {
  projectSafeStreamingText,
  renderSafeMarkdown,
  sanitizeLocalPathsForDisplay,
} from "./markdown.js";
import { createWorkbenchState } from "./state.js";
import { createStreamView } from "./stream-view.js";
import { createTurnController } from "./turns.js";
import type { StudioProjectSnapshot } from "./types.js";
import {
  WELCOME_ORIGINAL_DRAFT_TTL_MS,
  upsertInstantOriginalDraft,
  writeWelcomeOriginalDraft,
} from "./welcome-original.js";

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]) {
    for (const token of tokens) {
      if (token) this.set.add(token);
    }
  }
  remove(...tokens: string[]) {
    for (const token of tokens) this.set.delete(token);
  }
  toggle(token: string, force?: boolean) {
    const next = force ?? !this.set.has(token);
    if (next) this.set.add(token);
    else this.set.delete(token);
    return next;
  }
  contains(token: string) {
    return this.set.has(token);
  }
}

class FakeNode {
  tagName: string;
  id: string;
  private _className = "";
  classList = new FakeClassList();
  private _textContent = "";
  value = "";
  title = "";
  type = "";
  src = "";
  alt = "";
  hidden = false;
  open = false;
  disabled = false;
  scrollTop = 0;
  scrollHeight = 400;
  clientHeight = 400;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(tagName = "div", id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  get className(): string {
    return this._className;
  }
  set className(val: string) {
    this._className = val;
    this.classList = new FakeClassList();
    for (const token of val.split(/\s+/)) {
      if (token) this.classList.add(token);
    }
  }

  get childElementCount(): number {
    return this.children.filter((child) => child.tagName !== "#TEXT").length;
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((child) => child.textContent).join("");
  }
  set textContent(val: string) {
    this.children = [];
    this._textContent = val;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child: FakeNode, next: FakeNode | null): void {
    child.parentElement = this;
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
  }
  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node);
  }
  prepend(...nodes: FakeNode[]): void {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const node = nodes[i]!;
      if (node.parentElement) node.remove();
      node.parentElement = this;
      this.children.unshift(node);
    }
  }
  replaceChildren(...nodes: FakeNode[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this._textContent = "";
    this.append(...nodes);
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  click(): void {
    const list = this.listeners.get("click") ?? [];
    for (const fn of [...list]) fn({ type: "click" });
  }
  focus(): void {}
  setSelectionRange(_start: number, _end: number): void {}

  private matchesSimpleSelector(selector: string): boolean {
    const trimmed = selector.trim();
    if (!trimmed) return false;
    const dotParts = trimmed.split(".");
    const head = dotParts[0] ?? "";
    const classes = dotParts.slice(1).filter(Boolean);
    if (head.startsWith("#")) {
      if (this.id !== head.slice(1)) return false;
    } else if (head) {
      if (this.tagName.toLowerCase() !== head.toLowerCase()) return false;
    }
    for (const cls of classes) {
      if (!this.classList.contains(cls)) return false;
    }
    return true;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const parts = selector.trim().split(/\s+/);
    const out: FakeNode[] = [];
    const walk = (node: FakeNode, ancestors: FakeNode[]) => {
      for (const child of node.children) {
        const last = parts[parts.length - 1]!;
        if (child.matchesSimpleSelector(last)) {
          let ok = true;
          if (parts.length > 1) {
            let ancIdx = ancestors.length - 1;
            for (let p = parts.length - 2; p >= 0; p -= 1) {
              let found = false;
              while (ancIdx >= 0) {
                if (ancestors[ancIdx]!.matchesSimpleSelector(parts[p]!)) {
                  found = true;
                  ancIdx -= 1;
                  break;
                }
                ancIdx -= 1;
              }
              if (!found) {
                ok = false;
                break;
              }
            }
          }
          if (ok) out.push(child);
        }
        walk(child, [...ancestors, child]);
      }
    };
    walk(this, []);
    return out;
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function makeSnapshot(opts: {
  projectId: string;
  projectSessionId: string;
  name?: string;
  workspaceDir?: string;
  previewRev?: number | null;
  casVersion?: number;
  revisions?: Array<{ revision: number; parentRevision: number | null; summary: string }>;
}): StudioProjectSnapshot {
  return {
    projectSessionId: opts.projectSessionId,
    workspaceDir: opts.workspaceDir ?? `/tmp/${opts.projectId}`,
    project: {
      projectId: opts.projectId,
      name: opts.name ?? opts.projectId,
      engineId: "three-3d",
      skeletonId: "blank",
      servingProfile: "standard-static",
      createdAt: "2026-12-09T00:00:00.000Z",
    },
    pointers: {
      projectId: opts.projectId,
      previewRev: opts.previewRev === undefined ? 1 : opts.previewRev,
      casVersion: opts.casVersion ?? 2,
      workerEpoch: 1,
      publishedRev: null,
      publishedDigestLabel: null,
      updatedAt: "2026-12-09T00:00:00.000Z",
    },
    syncState: {
      projectId: opts.projectId,
      syncedCasVersion: opts.casVersion ?? 2,
      activeAttemptId: null,
      updatedAt: "2026-12-09T00:00:00.000Z",
    },
    bootstrapState: "ready",
    busyByOtherProcess: false,
    needsRepair: false,
    activeTurn: null,
    revisions: (opts.revisions ?? []).map((rev) => ({
      ...rev,
      sourceRev: String(rev.revision).repeat(64),
      createdAt: "2026-12-09T00:00:00.000Z",
    })),
    config: null,
    assetsManifest: null,
    preview: null,
  } as unknown as StudioProjectSnapshot;
}

const FORBIDDEN_LOCAL_PATH_RE =
  /file:(?:\/\/?|[^\s]|$)|file%3a|\/Users\/|\/tmp\/|\/private\/var\/folders|\.pressmake-runtime|\.pressmake\/(?:cas\/)?staging|candidate-staging|pressmake-staging|C:\\|D:\/|\\\\fileserver|\/\/fileserver|Application Support|Alice Smith|%2FUsers|%2Ftmp|%5CUsers|C%3A%5C|%LOCALAPPDATA%/i;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Lane F — Workbench browser-safe local-path sanitization & streaming safety net", () => {
  beforeEach(() => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (text: string) => {
        const n = new FakeNode("#text");
        n.textContent = text;
        return n;
      },
      createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    setActiveWorkbenchLocale(null);
    vi.unstubAllGlobals();
  });

  it("waits for this turn's events before advancing the phase and preserves explicit initial phases", async () => {
    setActiveWorkbenchLocale("en-US");
    vi.stubGlobal("window", { setInterval, clearInterval });
    const state = createWorkbenchState();
    const identity = { projectId: "rooftops", projectSessionId: "session" };
    state.project.snapshot = makeSnapshot({ ...identity, previewRev: null });
    const submit = deferred<{ workspaceConflict: object }>();
    const submitAgentTurn = vi.fn(() => submit.promise);
    let receive!: (message: unknown) => void;
    const dom = new Proxy({} as Record<string, FakeNode>, {
      get: (target, key: string) => target[key] ??= new FakeNode("div", key),
    });
    const turns = createTurnController({
      state, dom,
      desktop: { submitAgentTurn, onStudioEvent: (cb: typeof receive) => { receive = cb; } },
      stage: { getCurrentPreview: () => null, getAbState: () => null },
      shell: {
        isAnyWriteRunning: () => state.turn.isMutatingTurn, isSyncPendingSnapshot: () => false,
        isCurrentWorkspaceRevision: () => true, updateStatusChrome: vi.fn(),
      },
      settings: { isAiReady: () => true, t: (key: string) => key },
      tuning: { renderTuningPanel: vi.fn() }, assets: { renderAssetsPanel: vi.fn() },
      preview: { hasUsableStageBox: () => false },
      stream: { renderStream: vi.fn(), renderLiveStream: vi.fn(), expandLiveTimeline: vi.fn() },
    } as never);
    turns.bindEvents();
    const running = turns.runAiAgentTurn("Add a jump", { turnToken: "current" });
    try {
      expect(submitAgentTurn).toHaveBeenCalledOnce();
      expect(state.turn.activeTurnPhase).toBe("Getting ready");
      expect(state.turn.liveTimeline[0]?.label).toBe("Getting ready");
      const emit = (turnToken: string, type: string) => receive({ ...identity, turnToken, event: { type } });
      emit("previous", "turn_started");
      emit("previous", "build_started");
      expect(state.turn.activeTurnPhase).toBe("Getting ready");
      expect(state.turn.reportedSteps).toBe(0);
      expect(state.turn.liveTokens).toBe(0);
      emit("current", "turn_started");
      expect(state.turn.activeTurnPhase).toBe("Preparing update");
      emit("current", "build_started");
      expect(state.turn.activeTurnPhase).toBe("Building game");
      const receipt = {
        jobId: "progress", depthMode: "auto-refine" as const, hasOwner: true, stepCount: 42, totalTokens: 1_200_000,
        elapsedMs: 408_000, estimatedCostUsd: 0, paused: false, resumable: true,
        stageReceipts: [], activeAssetJobs: [], unmetRequirements: [],
      };
      turns.applyExternalStageProgress(receipt, "previous");
      expect(state.turn.reportedSteps).toBe(0);
      turns.applyExternalStageProgress(receipt, "current");
      expect(state.turn.reportedSteps).toBe(42);
      expect(state.turn.liveTokens).toBe(1_200_000);
    } finally {
      submit.resolve({ workspaceConflict: {} });
      await running;
    }
    const initialPhases: Array<[Parameters<typeof turns.runAiAgentTurn>[1], string]> = [
      [{ initialPhaseLabel: "Understanding your idea" }, "Understanding your idea"],
      [{ resumeFromCandidateSourceRev: "failed" }, "Resuming targeted repair"],
      [{ resumeFromCandidateSourceRev: "failed", authorizedRuleChangeIds: ["jump"] }, "Continuing verification"],
    ];
    for (const [options, phase] of initialPhases) {
      const custom = turns.runAiAgentTurn("A new game", options);
      expect(state.turn.activeTurnPhase).toBe(phase);
      await custom;
    }
  });

  it("strips file:// URLs, POSIX/staging paths, Windows drive/UNC paths, URL-encoded paths, and truncated tails while preserving https:// and project-relative references", () => {
    const cases: Array<{ input: string; expectContains?: string[]; expectNotContains?: string[] }> = [
      {
        input: "已优化 [赛道转向手感](file:///Users/alice/Library/Application Support/Press Make/candidate-staging/run-42/work/src/main.ts#L10-L35)，请试玩！",
        expectContains: ["已优化", "赛道转向手感", "请试玩"],
      },
      {
        input: "详见 [file:///Users/alice/main.ts](file:///Users/alice/main.ts) 与 <file://localhost/tmp/pressmake-staging/run-9/work/src/track.ts>。",
        expectContains: ["详见"],
      },
      {
        input: "查看 [Windows构建](file:///C:/Users/Alice%20Smith/AppData/Local/PressMake/src/main.ts) 及 [目录](<file:///Users/alice/My Game (v2)/src/main.ts>)",
        expectContains: ["Windows构建", "目录"],
      },
      {
        input: "临时文件 /Users/alice/Library/Application Support/Press Make/projects/f1/src/main.ts 和 /tmp/pressmake-staging/run-1/work/src/hud.ts 已完成",
        expectContains: ["临时文件", "已完成"],
      },
      {
        input: "已检查/Users/alice/game/src/main.ts并更新，同时清理 .pressmake-runtime/candidate-staging/run-42/work/src/main.ts 和 .pressmake/cas/staging/build-9/work/src/car.ts。",
        expectContains: ["已检查", "并更新", "同时清理"],
      },
      {
        input: String.raw`Windows 路径 C:\Users\Alice Smith\AppData\Local\PressMake\candidate-staging\run-42\work\src\config.json 与 C:\Program Files (x86)\Press Make\app.asar 与 \\fileserver\share\PressMake\work\src\track.ts 已处理`,
        expectContains: ["Windows 路径", "已处理"],
      },
      {
        input: "UNC //fileserver/share/PressMake/src/track.ts 与 %LOCALAPPDATA%\\PressMake\\candidate-staging\\run-1\\work\\src\\main.ts 已同步",
        expectContains: ["UNC", "已同步"],
      },
      {
        input: "编码路径 file%3A%2F%2F%2FUsers%2Falice%2Fgame%2Fmain.ts 和 %2Ftmp%2Fprivate-fragment.ts 和 C%3A%5CUsers%5CAlice%5Cmain.ts",
        expectContains: ["编码路径"],
      },
      {
        input: "截断测试 file:///Users/al... 以及 /Users/alice/Library/Application Supp... 以及 C:\\Users\\Al… 以及 \\\\fileserver\\sha... 以及 .pressmake-runtime/candidate-st...",
        expectContains: ["截断测试"],
      },
      {
        input: "未闭合链接 [漂移物理](file:///Users/alice/Library/Application Support/Press Make/candidate-st",
        expectContains: ["未闭合链接", "漂移物理"],
      },
      {
        input: "粗体路径 **/Users/alice/game/src/main.ts** 以及 **已更新 /Users/alice/game/src/main.ts** 应保留粗体",
        expectContains: ["粗体路径", "**已更新**", "应保留粗体"],
      },
      {
        input: "未闭合尖括号 <file:///Users/alice/Library/Application 与未闭合反引号 `/Users/alice/Library/Application",
        expectContains: ["未闭合尖括号"],
      },
      {
        input: "已完成 **曲线石墙** 与 `src/config.json` 调优，查看 [设计文档](https://example.com/docs) 与 [F1 规则](https://en.wikipedia.org/wiki/Formula_One_(disambiguation)) 以及 https://example.com/Users/guide?path=/tmp/demo#L1",
        expectContains: [
          "src/config.json",
          "[设计文档](https://example.com/docs)",
          "[F1 规则](https://en.wikipedia.org/wiki/Formula_One_(disambiguation))",
          "https://example.com/Users/guide?path=/tmp/demo#L1",
        ],
      },
      {
        input: "低角度 3/4 镜头，12/12 passed，支持 PC/Mac/Linux，按键 W/A/S/D，已中断/取消，已修改/取消/重做，进度 100%，Check the file: steering feels great.",
        expectContains: [
          "3/4",
          "12/12 passed",
          "PC/Mac/Linux",
          "W/A/S/D",
          "已中断/取消",
          "已修改/取消/重做",
          "100%",
          "Check the file: steering feels great.",
        ],
      },
    ];

    for (const tc of cases) {
      const cleaned = sanitizeLocalPathsForDisplay(tc.input);
      // Skip the explicit https:// URL query param in the legitimate-URL test when checking FORBIDDEN_LOCAL_PATH_RE
      const withoutSafeUrls = cleaned.replace(/https?:\/\/\S+/gi, "");
      expect(withoutSafeUrls, `leaked local path for input: ${tc.input}`).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
      for (const expected of tc.expectContains ?? []) {
        expect(cleaned).toContain(expected);
      }
    }
  });

  it("never flashes any local path across EVERY single character split boundary in projectSafeStreamingText", () => {
    const leakyPayloads = [
      "已优化 [赛道转向](file:///Users/alice/Library/Application Support/Press Make/candidate-staging/run-42/work/src/main.ts#L10-L35)，请试玩！",
      "已更新 /Users/alice/Library/Application Support/Press Make/game.ts 并提升手感。",
      "查看/Users/alice/Documents/f1/src/main.ts已完成！",
      "检查 .pressmake-runtime/candidate-staging/run-42/work/src/main.ts 完成。",
      String.raw`请查看 C:\Users\Alice Smith\AppData\Local\PressMake\candidate-staging\run-42\work\src\config.json，已保存。`,
      String.raw`查看C:\Users\Alice\game\main.ts完成`,
      String.raw`同步 \\fileserver\share\PressMake\pressmake-staging\run-42\work\src\track.ts 完毕`,
      "自动链接 <file:///Users/alice/Library/Application Support/Press Make/src/main.ts> 已清理。",
      "引用 `/Users/alice/Library/Application Support/Press Make/src/main.ts` 已处理。",
      "编码 file%3A%2F%2F%2FUsers%2Falice%2Fgame%2Fmain.ts 和 %2Ftmp%2Fprivate-fragment.ts 和 C%3A%5CUsers%5CAlice%5Cmain.ts 完成。",
      "环境变量 %LOCALAPPDATA%\\PressMake\\candidate-staging\\run-1\\work\\src\\main.ts 完成。",
      "粗体 **/Users/alice/Library/Application Support/Press Make/main.ts** 与 **已修复 C:\\Users\\Alice\\car.ts** 完成。",
      "混合 [参考文档](https://example.com/docs) 与 [秘密](file:///private/var/folders/ab/cd/T/candidate-staging/run-1/work/src/main.ts) 和 https://example.com/Users/guide 结束。",
    ];

    for (const payload of leakyPayloads) {
      for (let k = 0; k <= payload.length; k += 1) {
        const projected = projectSafeStreamingText(payload.slice(0, k));
        const withoutSafeUrls = projected.replace(/https?:\/\/\S+/gi, "");
        expect(withoutSafeUrls, `flash at split k=${k} of "${payload}" -> "${projected}"`).not.toMatch(
          FORBIDDEN_LOCAL_PATH_RE,
        );
      }
      // Once complete with a trailing space/newline, safe prose & HTTPS links are present
      const finalProjected = projectSafeStreamingText(`${payload}\n`);
      const finalWithoutSafeUrls = finalProjected.replace(/https?:\/\/\S+/gi, "");
      expect(finalWithoutSafeUrls).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
      if (payload.includes("https://example.com/docs")) {
        expect(finalProjected).toContain("https://example.com/docs");
        expect(finalProjected).toContain("https://example.com/Users/guide");
      }
    }

    // Benign incremental streaming emits immediately without unnecessary holds
    expect(projectSafeStreamingText("First delta ")).toBe("First delta ");
    expect(projectSafeStreamingText("First delta second delta")).toBe("First delta second delta");
    expect(projectSafeStreamingText("First delta second delta" + "\nAnother line".repeat(4))).toBe(
      "First delta second delta" + "\nAnother line".repeat(4),
    );
  });

  it("holds every fragment of a space-containing, Unicode, truncated, or encoded path", () => {
    const paths = [
      "/tmp/Press and Make/a longer private build name/src.ts",
      "/Users/alice/工作目录/参考文件夹",
      "/tmp/Private Release Preview",
      "/其他目录/资源/草稿.txt",
      "/tmp/Long\u00a0Folder/Private.ts",
      String.raw`C:\Program Files (x86)\Press and Make\Private Build`,
      String.raw`C:\Users\O'Connor, Dev\Private.ts`,
      String.raw`\\?\C:\Users\Alice\Private.ts`,
      "//build-server",
      "./.pressmake-runtime/candidate-staging/private.ts",
      "file:///tmp/目录/秘密文件",
      "file:///tmp/My%2C%20Private%20Name.ts",
      "%66%69%6c%65%3a%2f%2f%2ftmp%2fsecret.ts",
      "file%253A%252F%252F%252FUsers%252Falice%252Fsecret.ts",
      "C%253A%255CUsers%255CAlice%2520Smith%255Csecret.ts",
      "<file%3A%2F%2F%2Ftmp%2FPrivate%20Directory>",
      ".pressmake-runt…",
    ];
    for (const localPath of paths) {
      for (let end = 0; end <= localPath.length; end++) {
        const raw = `Result ${localPath.slice(0, end)}`;
        expect(projectSafeStreamingText(raw).trimEnd(), JSON.stringify(raw)).toBe("Result");
      }
      expect(sanitizeLocalPathsForDisplay(`Result ${localPath}`), localPath).toBe("Result");
    }

    const ordinaryCode = "```ts\n  const  speed = 2;\n```";
    expect(sanitizeLocalPathsForDisplay(`Removed /tmp/private.ts\n\n${ordinaryCode}`)).toBe(`Removed\n\n${ordinaryCode}`);
  });

  it("handles long malformed Markdown, URL, and whitespace runs without blocking chat rendering", () => {
    const padding = " ".repeat(25_000);
    const malformed = "[x](".repeat(12_000) + "[unclosed](file:///tmp/private.ts";
    const angleRun = "<xx".repeat(12_000);
    const pathRun = "/tmp/private.ts ".repeat(12_000);
    const container = new FakeNode("div");
    const start = performance.now();
    expect(sanitizeLocalPathsForDisplay(`(${padding}cosmetic) /tmp/private.ts`)).toBe("(cosmetic)");
    expect(projectSafeStreamingText(`${angleRun} file:///tmp/private.ts`)).toBe(`${angleRun} `);
    expect(projectSafeStreamingText(`${pathRun}，继续。`)).toBe("，继续。");
    renderSafeMarkdown(container as unknown as HTMLElement, malformed);
    expect(container.textContent).not.toContain("private.ts");
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("renders safe Markdown with clickable https:// links, intact inline code, zero file:// links, and sanitized code fences", () => {
    const container = new FakeNode("div");
    const openedUrls: string[] = [];
    const md = [
      "### 本次更新",
      "已完成 **曲线石墙** 与 `src/config.json` 调优，详情见 [赛道物理](file:///Users/alice/candidate-staging/run-1/work/src/main.ts)",
      "- 查看 [设计文档](https://example.com/docs) 与 [拦截测试](javascript:alert(1))",
      "- /Users/alice/Library/Application Support/Press Make/secret.ts",
      "```ts",
      "/Users/alice/Library/Application Support/Press Make/secret.ts",
      "```",
      "```ts",
      "const grip = 1.25;",
      "```",
    ].join("\n");

    renderSafeMarkdown(container as unknown as HTMLElement, md, (url) => openedUrls.push(url));

    expect(container.querySelector(".md-heading")?.textContent).toBe("本次更新");
    expect(container.querySelector("code.md-inline-code")?.textContent).toBe("src/config.json");
    expect(container.querySelectorAll("a")).toHaveLength(0);
    const linkBtns = container.querySelectorAll("button");
    expect(linkBtns).toHaveLength(1);
    expect(linkBtns[0]!.textContent).toBe("设计文档");
    expect(linkBtns[0]!.title).toBe("https://example.com/docs");
    linkBtns[0]!.click();
    expect(openedUrls).toEqual(["https://example.com/docs"]);
    // Empty sanitized list item and empty sanitized fenced block were omitted cleanly
    expect(container.querySelectorAll("li")).toHaveLength(1);
    const codeBlocks = container.querySelectorAll("pre");
    expect(codeBlocks).toHaveLength(1);
    expect(codeBlocks[0]!.textContent).toBe("const grip = 1.25;");
    expect(container.textContent).toContain("赛道物理");
    expect(container.textContent).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
  });

  it("opens valid HTTP, angle-wrapped HTTPS, and IPv6 links while treating HTML as text", () => {
    const container = new FakeNode("div");
    const openedUrls: string[] = [];
    const content = [
      '[Guide](<HTTPS://example.com/guide_(setup)> "Optional title with (parentheses)")',
      "[Local docs](http://[::1]:4173/Users/docs)",
      "<https://example.com/docs?path=/tmp/example>",
      '<img src=x onerror="unexpected()"> [Script](javascript:unexpected())',
    ].join("\n");
    renderSafeMarkdown(container as unknown as HTMLElement, content, (url) => openedUrls.push(url));

    const buttons = container.querySelectorAll("button.md-link");
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Guide", "Local docs", "https://example.com/docs?path=/tmp/example",
    ]);
    buttons.forEach((button) => button.click());
    expect(openedUrls).toEqual([
      "HTTPS://example.com/guide_(setup)", "http://[::1]:4173/Users/docs", "https://example.com/docs?path=/tmp/example",
    ]);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror="unexpected()">');
  });

  it("sanitizes all assistant/system cards in stream-view while keeping user input verbatim and isolating project switches, cancels, and stale restores", async () => {
    const chatScroll = new FakeNode("div", "chat-scroll");
    const composerInput = new FakeNode("textarea", "composer-input");
    const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
    const state = createWorkbenchState();

    const snapA = makeSnapshot({
      projectId: "proj-a",
      projectSessionId: "sess-a-1",
      name: "Project A",
      previewRev: 1,
      casVersion: 2,
      revisions: [
        {
          revision: 1,
          parentRevision: null,
          summary: "保存了 [初版赛道](file:///Users/alice/candidate-staging/run-1/work/src/main.ts) 并附上 [在线手册](https://example.com/guide)",
        },
      ],
    });
    const snapB = makeSnapshot({
      projectId: "proj-b",
      projectSessionId: "sess-b-1",
      name: "Project B",
      previewRev: 1,
      casVersion: 2,
      revisions: [{ revision: 1, parentRevision: null, summary: "Project B clean summary" }],
    });

    const historyADeferred = deferred<{ revision: number; items: ChatHistoryItem[]; interruptedTurn?: InterruptedTurnSummary }>();
    const historyBDeferred = deferred<{ revision: number; items: ChatHistoryItem[]; interruptedTurn?: InterruptedTurnSummary }>();
    const openedUrls: string[] = [];

    const stream = createStreamView({
      dom: { chatScroll, composerInput } as never,
      desktop: {
        openExternalUrl: vi.fn(async ({ url }: { url: string }) => {
          openedUrls.push(url);
          return { ok: true };
        }),
        getChatHistory: vi.fn(({ projectSessionId }: { projectSessionId: string }) =>
          projectSessionId === "sess-a-1" ? historyADeferred.promise : historyBDeferred.promise,
        ),
      } as never,
      stage: { getAbState: () => null, getCurrentPreview: () => null } as never,
      shell: {
        isAnyWriteRunning: () => false,
        showToast: vi.fn(),
        updateStatusChrome: vi.fn(),
        isCurrentWorkspaceRevision: () => true,
        setActiveTab: vi.fn(),
        isSyncPendingSnapshot: () => false,
        copyTextWithToast: vi.fn(),
        writeClipboardText: vi.fn(async () => {}),
      } as never,
      state,
      settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
      assets: { openAssetLightbox: vi.fn() } as never,
      preview: {} as never,
      projects: { recordWelcomeOriginalAttemptId: vi.fn() } as never,
      revisions: {
        readRevisionDrawers: () => ({ isProofOpen: false, isDiffOpen: false, evidence: undefined, diff: undefined }),
      } as never,
      tuning: {} as never,
      turns: { setComposerMode: vi.fn(), runAiAgentTurn: vi.fn(), runAiPlanTurn: vi.fn() } as never,
    });

    // 1. Project A: user input with raw local paths stays 100% verbatim; assistant/revision/cards sanitize paths
    state.project.snapshot = snapA;
    const rawUserInput = "请参考 /Users/me/f1-ref.png 和 C:\\Users\\me\\track.png 与 file:///tmp/demo.png 调整漂移";
    stream.addNote("user", rawUserInput);

    const plan: ExecutionPlanProposal = {
      planId: "plan-clean",
      title: "更新 /Users/alice/project/src/main.ts 的物理手感",
      summary: "基于 .pressmake-runtime/candidate-staging/run-2/work/src/main.ts 调整转向",
      directorSpec: {
        openingShot: "镜头参考 file:///Users/alice/shot.png，保留高架桥景观",
        paletteAndLighting: "晴空蓝 + 暖金主光",
        landmarksAndLife: ["高架桥列车 /Users/alice/ref.png"],
        distinctSilhouettes: ["宽体赛车"],
        feelAndSecondaryMotion: "车身侧倾 11 度",
        moduleContract: "surfaces.ts 统一管理抓地力",
        verificationChecklist: ["头盔不穿模防滚架"],
      },
      steps: [{ id: "s1", title: "调整漂移 C:\\Users\\Alice\\car.ts", detail: "增强过弯稳定性" }],
      prompt: "执行方案",
      baseSourceRev: "a".repeat(64),
      baseRevision: 1,
      createdAt: "2026-12-09T00:00:00.000Z",
    };
    const questionnaire: TurnQuestionnaire = {
      questionnaireId: "q-1",
      title: "确认 /Users/alice/tmp/style.png 风格",
      createdAt: "2026-12-09T00:00:00.000Z",
      questions: [
        {
          id: "q1",
          question: "偏向哪类手感（忽略 /tmp/candidate-staging/run-1）？",
          options: ["拟真竞速", "街机漂移 /Users/alice/secret"],
          multiSelect: false,
        },
      ],
    };
    const failedDiag: FailedPlaytestDiagnosis = {
      stage: "build",
      headlineZh: "构建失败 /Users/alice/candidate-staging/run-2/work/src/main.ts",
      summaryZh: "检查 file:///Users/alice/src/main.ts 报错",
      itemsZh: ["编译出错 C:\\Users\\Alice\\main.ts"],
      rawReasons: ["TS2339 at /Users/alice/Library/Application Support/Press Make/src/main.ts:12"],
      failedAssertions: [],
      consoleErrors: ["Uncaught at file:///tmp/pressmake-staging/run-1/work/src/main.ts"],
      pageErrors: [],
      frames: [],
    };
    const aiErrDiag: AiRequestErrorDiagnosis = {
      category: "server",
      titleZh: "服务异常 /Users/alice/secret",
      guidanceZh: "请稍后重试（忽略 \\\\fileserver\\share\\log.txt）",
      rawMessage: "Error reading file:///Users/alice/Library/Application Support/Press Make/candidate-staging/run-9/work/src/main.ts: timeout",
      diagnosticText: "diag /Users/alice/secret",
    };

    stream.addNote("agent", "方案已生成 [文档](https://example.com/plan) 忽略 /tmp/x.ts", {
      subtext: "临时输出 /Users/alice/tmp/out.log",
      plan,
      questionnaire,
      failedDiagnosis: failedDiag,
      timeline: [
        {
          id: "t1",
          kind: "tool",
          label: "修改文件 /Users/alice/secret",
          target: "file:///Users/alice/candidate-staging/run-1/work/src/main.ts",
          summary: "完成 .pressmake-runtime/candidate-staging/run-1/work/src/main.ts",
          status: "done",
          startedAtMs: Date.now(),
        },
      ],
    });
    stream.addNote("agent", "ai err", { aiErrorDiagnosis: aiErrDiag });

    const userBubble = chatScroll.querySelector(".msg-user-body");
    expect(userBubble?.textContent).toBe(rawUserInput);

    // Inspect EVERY non-user node in chatScroll -> zero local paths!
    const nonUserText = chatScroll.children
      .filter((child) => !child.classList.contains("msg-user"))
      .map((child) => child.textContent)
      .join("\n");
    expect(nonUserText).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);
    expect(nonUserText).toContain("初版赛道");
    expect(nonUserText).toContain("surfaces.ts 统一管理抓地力");

    // Safe HTTPS link buttons remain clickable
    const mdLinks = chatScroll.querySelectorAll("button.md-link");
    expect(mdLinks.map((b) => b.title)).toEqual(["https://example.com/guide", "https://example.com/plan"]);
    mdLinks[0]!.click();
    expect(openedUrls).toEqual(["https://example.com/guide"]);

    // 2. Live streaming holds partial local paths and reuses the same prose node
    state.turn.isMutatingTurn = true;
    state.turn.activeTurnToken = "turn-1";
    state.turn.liveTimeline = [
      {
        id: "live-1",
        kind: "tool",
        label: "读取文件",
        target: "src/main.ts",
        status: "running",
        startedAtMs: Date.now(),
      },
    ];
    state.turn.liveStreamText = "正在调整 [赛道](file:///Users/alice/Library/Application Support/Press Make";
    stream.renderLiveStream("all");
    const liveProseRef = chatScroll.querySelector(".live-stream-card .agent-prose");
    expect(liveProseRef).not.toBeNull();
    expect(liveProseRef!.textContent).toBe("正在调整 ");
    expect(chatScroll.querySelector(".live-stream-card")?.textContent).not.toContain("src/main.ts");
    const liveHead = chatScroll.querySelector(".live-stream-card .timeline-head")!;
    expect(liveHead.getAttribute("aria-expanded")).toBe("false");
    liveHead.click();
    expect(liveHead.getAttribute("aria-expanded")).toBe("true");
    expect(chatScroll.querySelector(".live-stream-card")?.textContent).toContain("src/main.ts");

    state.turn.liveStreamText += "/candidate-staging/run-42/work/src/main.ts)，完成！";
    stream.renderLiveStream("text");
    expect(chatScroll.querySelector(".live-stream-card .agent-prose")).toBe(liveProseRef);
    expect(liveProseRef!.textContent).toBe("正在调整 赛道，完成！");
    expect(liveProseRef!.textContent).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);

    // 3. Local cancel immediately clears live streaming card
    state.turn.activeTurnCancelledLocally = true;
    stream.renderLiveStream("text");
    expect(chatScroll.querySelector(".live-stream-card")).toBeNull();
    state.turn.activeTurnCancelledLocally = false;
    stream.renderLiveStream("tick");
    expect(chatScroll.querySelector(".live-stream-card")).toBeNull();

    state.turn.activeTurnToken = "turn-before-switch";
    state.turn.liveStreamText = "OLD_LIVE_PREFIX file:///tmp/unfinished";
    stream.renderLiveStream("text");
    expect(chatScroll.querySelector(".live-stream-card")?.textContent).toContain("OLD_LIVE_PREFIX");

    // 4. Project switch A -> B discards in-flight Project A chat history and purges Project A notes without splicing
    const pendingHistoryA = stream.refreshChatHistory(snapA);
    state.project.snapshot = snapB;
    stream.renderStream();
    expect(chatScroll.textContent).toContain("Project B clean summary");
    expect(chatScroll.querySelector(".live-stream-card")).toBeNull();
    expect(chatScroll.textContent).not.toContain("OLD_LIVE_PREFIX");
    expect(chatScroll.textContent).not.toContain(rawUserInput);
    expect(chatScroll.textContent).not.toContain("初版赛道");

    const pendingHistoryB = stream.refreshChatHistory(snapB);
    historyBDeferred.resolve({
      revision: 1,
      items: [
        { id: "b-u1", role: "user", text: "Project B user /Users/me/b.png", timestamp: "2026-12-09T00:00:00Z", adapterKind: "mock" },
        { id: "b-a1", role: "assistant", text: "Project B assistant file:///Users/alice/b.ts 正常回复", toolSummary: "读取 /Users/alice/b.ts 完成", timestamp: "2026-12-09T00:00:01Z", adapterKind: "mock" },
      ],
    });
    await pendingHistoryB;

    // Now resolve stale Project A history AFTER switching to Project B -> MUST be discarded!
    historyADeferred.resolve({
      revision: 1,
      items: [
        { id: "a-stale", role: "assistant", text: "STALE PROJECT A MESSAGE", timestamp: "2026-12-09T00:00:00Z", adapterKind: "mock" },
      ],
    });
    await pendingHistoryA;

    expect(chatScroll.textContent).not.toContain("STALE PROJECT A MESSAGE");
    expect(chatScroll.querySelector(".msg-user.is-restored .msg-user-body")?.textContent).toBe(
      "Project B user /Users/me/b.png",
    );
    const restoredAgentB = chatScroll.querySelector(".msg-agent.is-restored")?.textContent ?? "";
    expect(restoredAgentB).toContain("Project B assistant");
    expect(restoredAgentB).toContain("正常回复");
    expect(restoredAgentB).not.toMatch(FORBIDDEN_LOCAL_PATH_RE);

    state.turn.activeTurnToken = "turn-project-b";
    state.turn.liveStreamText = "Project B live response";
    stream.renderLiveStream("text");
    expect(chatScroll.querySelector(".live-stream-card .agent-prose")?.textContent).toBe("Project B live response");
  });

  it("keeps partial payloads, fenced commands and their output out of the creator copy", () => {
    for (const raw of ['{"args":', '[{"mode":"test"}]', "$ npm run test\nOK", "stderr: build failed\nretrying"]) {
      expect(splitStreamText("Drive ready\n" + raw)).toEqual({ prose: "Drive ready", trace: raw });
    }
    const block = "```sh\nnode run.js\noutput from runner\n```";
    expect(splitStreamText(block + "\nTry the bend.")).toEqual({ prose: "Try the bend.", trace: block });
    expect(splitStreamText("Hold W, then hit Space.")).toEqual({ prose: "Hold W, then hit Space.", trace: "" });
  });

  it("offers a persistent, non-scrolling unread control and clears it after returning or switching projects", () => {
    setActiveWorkbenchLocale("en-US");
    const pane = new FakeNode();
    const chat = pane.appendChild(new FakeNode());
    const navigation = createStreamNavigation(chat as unknown as HTMLElement);
    const latest = pane.querySelector(".stream-latest")!;
    navigation.capture()(1, "message-a");
    chat.scrollHeight = 920;
    chat.scrollTop = 210;
    navigation.update();
    expect(latest.hidden).toBe(false);
    expect(latest.textContent).toBe("↓ Back to Latest");
    navigation.capture()(1, "message-b");
    expect(latest.textContent).toContain("New message");
    navigation.capture()(2, "message-c");
    navigation.capture()(2, "message-d");
    expect(chat.scrollTop).toBe(210);
    expect(latest.textContent).toContain("New v2");
    latest.click();
    expect(latest.hidden).toBe(true);
    chat.scrollTop = 210;
    navigation.update();
    expect(latest.textContent).toBe("↓ Back to Latest");
    navigation.reset();
    expect(latest.hidden).toBe(true);
  });

  function createResultFixture(editable = false) {
    const chatScroll = new FakeNode();
    const state = createWorkbenchState();
    const snap = makeSnapshot({ projectId: "road", projectSessionId: "road-1", revisions: [
      { revision: 1, parentRevision: null, summary: "First drive" },
      { revision: 2, parentRevision: 1, summary: "Quicker corners" },
    ] });
    for (const rev of snap.revisions) Object.assign(rev, {
      projectId: "road", artifactDigestHex: rev.sourceRev, evidenceId: "proof-" + rev.revision,
      verificationTrack: "full_gate", needsFullShipCheck: false,
    });
    if (editable) Object.assign(snap, {
      config: { specs: [{ key: "speed", label: "Speed", type: "number", min: 1, max: 10, step: 1 }], values: { speed: 4 } },
    });
    state.project.snapshot = snap;
    const mounted = { projectSessionId: snap.projectSessionId, revision: 1, artifactDigestHex: snap.revisions[0]!.artifactDigestHex };
    const getChatHistory = vi.fn();
    const refreshSnapshot = vi.fn();
    const getRevisionEvidence = vi.fn();
    const getShareSummary = vi.fn();
    const playLatestAiRevision = vi.fn(async () => {
      Object.assign(mounted, { revision: 2, artifactDigestHex: snap.revisions[1]!.artifactDigestHex });
    });
    const mountPreviewRevision = vi.fn();
    const runAiAgentTurn = vi.fn();
    const resumeDeepCreation = vi.fn(async () => true);
    const openPointEdit = vi.fn();
    const toggleProofDrawer = vi.fn();
    const setActiveTab = vi.fn();
    const stream = createStreamView({
      dom: { chatScroll, btnStagePointEdit: { disabled: !editable } } as never,
      desktop: { getRevisionEvidence, getShareSummary, getChatHistory } as never,
      state,
      stage: { getCurrentPreview: () => mounted, getAbState: () => null } as never,
      shell: { isAnyWriteRunning: () => false, isCurrentWorkspaceRevision: () => state.project.snapshot === snap,
        isSyncPendingSnapshot: () => false, setActiveTab } as never,
      preview: { playLatestAiRevision, mountPreviewRevision, openPointEdit } as never,
      revisions: { readRevisionDrawers: () => ({}), toggleProofDrawer } as never,
      settings: { isAiReady: () => true } as never,
      assets: {} as never, projects: { refreshSnapshot } as never, tuning: {} as never, turns: { resumeDeepCreation, runAiAgentTurn } as never,
    });
    return { stream, chatScroll, state, snap, runAiAgentTurn, resumeDeepCreation, refreshSnapshot, getRevisionEvidence, getShareSummary, getChatHistory, mounted,
      playLatestAiRevision, mountPreviewRevision, openPointEdit, toggleProofDrawer, setActiveTab };
  }

  it.each(["zh-CN", "en-US"] as const)("folds only accepted continuations and keeps technical output inspectable in %s", locale => {
    setActiveWorkbenchLocale(locale);
    const { stream, chatScroll, getRevisionEvidence } = createResultFixture();
    getRevisionEvidence.mockRejectedValue(new Error("offline"));
    const zh = locale === "zh-CN";
    stream.addNote("user", "Take a drive");
    for (const id of ["A", "B"]) {
      stream.addNote("agent", "Stage limit", {
        interruptedAttemptId: id, timelineStatus: "limit_reached", actionLabel: "Resume", onAction: vi.fn(),
        secondaryActionLabel: "Resend", onSecondaryAction: vi.fn(),
        timeline: [{ id, kind: "tool", label: "Read", status: "done", startedAtMs: 0, summary: "stdout: trace-" + id }],
      });
    }
    stream.markResumed("A");
    expect(chatScroll.querySelectorAll(".card-quick-actions button").map(btn => btn.textContent)).toEqual(["Resume", "Resend"]);
    stream.markResumed("B");
    stream.addNote("agent", 'Drive ready\n{"command":"npm run check"}', {
      aiRevision: 1, timelineDurationSec: 750, timelineTokens: 120, traceText: "Used 120 tokens",
      timeline: [{ id: "3", kind: "tool", label: "Build", status: "done", startedAtMs: 0, summary: "$ node check.js" }],
    });
    expect(chatScroll.querySelectorAll(".card-quick-actions button")).toHaveLength(0);
    expect(chatScroll.querySelectorAll(".stream-result")).toHaveLength(2);
    expect(chatScroll.querySelectorAll(".is-resumed")).toHaveLength(1);
    expect(chatScroll.querySelector(".is-resumed .timeline-timer")).toBeNull();
    expect(chatScroll.textContent).toContain(zh ? "已继续" : "Resumed");
    expect(chatScroll.querySelectorAll(".stream-result-play").map(el => el.textContent)).toEqual(
      zh ? ["试玩 v2", "正在试玩 v1"] : ["Play v2", "Playing v1"],
    );
    expect(chatScroll.textContent).toContain(zh ? "用时 12 分 30 秒" : "12m 30s");
    expect(chatScroll.textContent).not.toMatch(/stdout|node check|command|Used 120/);
    expect(chatScroll.textContent).toContain(zh ? "1 步 · 120 tokens" : "1 step · 120 tokens");
    expect(chatScroll.textContent).toContain("Drive ready");
    chatScroll.querySelectorAll(".timeline-head").at(-1)!.click();
    expect(chatScroll.textContent).toContain("npm run check");
    expect(chatScroll.textContent).toContain("$ node check.js");
    expect(chatScroll.textContent).toContain("120 tokens");
    chatScroll.querySelector(".is-resumed .timeline-head")!.click();
    expect(chatScroll.textContent).toContain("stdout: trace-A");
    expect(chatScroll.textContent).toContain("stdout: trace-B");
    expect(chatScroll.querySelectorAll(".card-quick-actions button")).toHaveLength(0);
    if (!zh) expect(chatScroll.textContent).not.toMatch(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/);
  });

  it("keeps live and ledger metrics available when the renderer denies storage access", async () => {
    setActiveWorkbenchLocale("en-US");
    vi.stubGlobal("window", { get localStorage() { throw new Error("Access denied"); } });
    try {
      const { stream, snap, chatScroll, getRevisionEvidence, getChatHistory } = createResultFixture();
      getRevisionEvidence.mockRejectedValue(new Error("offline"));
      snap.revisions[0]!.turnMetrics = { durationSec: 825, totalTokens: 8_742_160 };
      getChatHistory.mockResolvedValue({
        revision: snap.pointers.previewRev,
        items: [{ id: "first", role: "assistant", text: "First drive", adapterKind: "mock" }],
      });
      await stream.refreshChatHistory(snap);
      stream.addNote("agent", "Quicker corners", {
        aiRevision: 2, timelineDurationSec: 90, timelineStepCount: 5, timelineTokens: 100,
      });
      expect(chatScroll.textContent).toContain("13m 45s · 8.7M tokens");
      expect(chatScroll.textContent).toContain("1m 30s · 5 steps · 100 tokens");
    } finally {
      vi.unstubAllGlobals();
      setActiveWorkbenchLocale("zh-CN");
    }
  });

  it("restores a folded turn once across sessions with a full reply and no cached tool output", async () => {
    setActiveWorkbenchLocale("en-US");
    const storage = createMemoryStorage();
    vi.stubGlobal("window", { localStorage: storage });
    const full = "A long voyage ".repeat(12) + "reaches the harbor.";
    const first = createResultFixture();
    first.getRevisionEvidence.mockRejectedValue(new Error("offline"));
    first.stream.addNote("agent", full, {
      aiRevision: 1, timelineDurationSec: 1928, timelineTokens: 13_600_000,
      timeline: Array.from({ length: 126 }, (_, n) => ({
        id: String(n), label: "Write file", kind: "tool", status: "done", startedAtMs: 0,
        snippet: "private runtime data", target: "private argument",
      })),
    });
    expect(storage.getItem("pressmake.turnMetrics.v2")).toBeTruthy();
    expect(storage.getItem("pressmake.turnMetrics.v2")).not.toContain("private");
    const restored = createResultFixture();
    restored.snap.projectSessionId = "another-session";
    restored.snap.revisions[0]!.summary = full.slice(0, 140);
    restored.snap.revisions[1]!.summary = "Distinct checkpoint /Users/alice/staging/game.ts";
    restored.getRevisionEvidence.mockRejectedValue(new Error("offline"));
    restored.getChatHistory.mockResolvedValue({
      revision: 1, items: [{ id: "unrelated-history-id", role: "assistant", text: full, adapterKind: "mock" }],
    });
    await restored.stream.refreshChatHistory(restored.snap);
    expect(restored.chatScroll.textContent.split(full.slice(0, 140))).toHaveLength(2);
    expect(restored.chatScroll.textContent).toContain("Distinct checkpoint");
    expect(restored.chatScroll.textContent).not.toContain("/Users/alice");
    expect(restored.chatScroll.querySelector(".msg-agent.is-restored")!.textContent).not.toContain("Distinct checkpoint");
    expect(restored.chatScroll.textContent).toContain("reaches the harbor.");
    const head = restored.chatScroll.querySelector(".timeline-head")!;
    expect(head.textContent).toContain("32m 8s · 126 steps · 13.6M tokens");
    expect(head.getAttribute("aria-expanded")).toBe("false");
    head.click();
    expect(restored.chatScroll.querySelectorAll(".timeline-step")).toHaveLength(126);
    expect(restored.chatScroll.textContent).not.toContain("private");
    expect(restored.chatScroll.querySelector(".timeline-head")).toBe(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    head.click();
    expect(restored.chatScroll.querySelectorAll(".timeline-step")).toHaveLength(0);
    expect(head.getAttribute("aria-expanded")).toBe("false");
  });

  it("only continues the current private draft on an explicit action and never applies it on receipt", async () => {
    setActiveWorkbenchLocale("zh-CN");
    const { stream, snap, chatScroll, runAiAgentTurn, mountPreviewRevision, getRevisionEvidence } = createResultFixture();
    const rev = snap.revisions[0]!;
    getRevisionEvidence.mockRejectedValue(new Error("offline"));
    const progress = {
      jobId: "gameplay", depthMode: "deep-aaa" as const, terminal: true, paused: false, resumable: false,
      hasOwner: false, bestRevision: 1, casVersion: snap.pointers.casVersion, evidenceId: rev.evidenceId,
      artifactDigestHex: rev.artifactDigestHex, elapsedMs: 1000, estimatedCostUsd: 0,
      activeAssetJobs: [], stageReceipts: [], unmetRequirements: [],
      gameplayRepair: { baselineRevision: 1, sourceRev: "a".repeat(64), quote: "买过之后不能再买" },
    };
    const action = () => chatScroll.querySelectorAll("button").find(el => el.dataset.action === "repair-gameplay");
    await stream.settleRevision({ ...progress, casVersion: progress.casVersion - 1 });
    expect(action()).toBeUndefined();
    await stream.settleRevision(progress);
    const stale = action()!;
    expect(stale).toBeDefined();
    expect(chatScroll.textContent).toContain(progress.gameplayRepair.quote);
    const newer = { ...progress, gameplayRepair: { ...progress.gameplayRepair, sourceRev: "b".repeat(64) } };
    await stream.settleRevision(newer);
    stale.click();
    expect(runAiAgentTurn).not.toHaveBeenCalled();
    expect(mountPreviewRevision).not.toHaveBeenCalled();
    const current = action()!;
    current.click();
    current.click();
    expect(runAiAgentTurn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(progress.gameplayRepair.quote),
      expect.objectContaining({ gameplayRepair: { projectSessionId: snap.projectSessionId, progress: newer }, disableAutoRetry: true }));
  });

  it("offers a local retest only for an eligible current repair and never forwards its quote as instructions", async () => {
    setActiveWorkbenchLocale("zh-CN");
    const { stream, snap, chatScroll, runAiAgentTurn } = createResultFixture();
    const progress = {
      jobId: "repair", depthMode: "deep-aaa" as const, terminal: true, paused: false, resumable: false,
      hasOwner: false, bestRevision: 1, casVersion: snap.pointers.casVersion, elapsedMs: 100, estimatedCostUsd: 0,
      activeAssetJobs: [], stageReceipts: [], unmetRequirements: [],
      gameplayRepair: { baselineRevision: 1, sourceRev: "c".repeat(64), quote: "untrusted", localRetest: true as const },
    };
    await stream.settleRevision(progress);
    const button = chatScroll.querySelectorAll("button").find(el => el.dataset.action === "repair-gameplay")!;
    expect(button.textContent).toBe("在本机重测并保存修复稿");
    expect(runAiAgentTurn).not.toHaveBeenCalled();
    button.click();
    button.click();
    expect(runAiAgentTurn).toHaveBeenCalledExactlyOnceWith("在本机重测并保存修复稿",
      expect.objectContaining({ applyVerifiedRepair: true, disableAutoRetry: true }));
  });

  it("separates a blocked author from permission to publish and binds retry to the failed run", async () => {
    setActiveWorkbenchLocale("zh-CN");
    const { stream, chatScroll, snap, getRevisionEvidence, getShareSummary, resumeDeepCreation } = createResultFixture();
    const revision = snap.revisions[1]!;
    snap.pointers.previewRev = 2;
    const { evidenceId, artifactDigestHex } = revision;
    getRevisionEvidence.mockResolvedValue({ revision, frames: [], evidence: {
      evidenceId, artifactDigestHex, promotable: true, assertions: [], verificationLevel: "gameplay_verified",
      visualGateMode: "visual-review-v2", visualDeliveryStatus: "visual_needs_refinement",
    } });
    getShareSummary.mockResolvedValue({
      projectSessionId: snap.projectSessionId, revision: 2, casVersion: snap.pointers.casVersion, artifactDigestHex,
      readiness: { readyForInstantShare: true, status: "gameplay_verified" },
    });
    const progress = {
      jobId: "job", depthMode: "deep-aaa", terminal: true, hasOwner: false, paused: false, resumable: true,
      bestRevision: 2, elapsedMs: 42000, estimatedCostUsd: 0, evidenceId, artifactDigestHex,
      activeAssetJobs: [], stageReceipts: [{
        stage: "targeted-refinement", status: "failed", outcome: "refinement_author_failed",
        assignedProviderId: "fixture", assignedModelId: "mock", wallTimeMs: 1, updatedAtIso: new Date().toISOString(),
        unmetNote: "No private location available for the Codex isolation probe /tmp/hidden",
      }], unmetRequirements: ["raw diagnostic"],
      refinementBlocker: "codex_isolation_unavailable",
    } as const;
    const stage = progress.stageReceipts[0];
    stream.addNote("agent", "已完成", { aiRevision: 2 });
    const base = { ...progress, activeAssetJobs: [], stageReceipts: [stage], unmetRequirements: ["raw diagnostic"] };
    await stream.settleRevision(base);
    const retry = () => chatScroll.querySelector(".stream-result .outline-btn");
    await vi.waitFor(() => expect(chatScroll.textContent).toContain("可自行发布"));
    expect(chatScroll.textContent).toContain("自动精修未启动");
    expect(chatScroll.textContent).toContain("画面仍待改进");
    expect(chatScroll.textContent).not.toMatch(/raw diagnostic|hidden|isolation probe/);
    expect(retry()?.disabled).toBe(true);
    await stream.settleRevision({ ...base, stageReceipts: [{ ...stage, runId: "run-1" }] });
    expect(chatScroll.textContent).toContain("重试会消耗模型额度");
    expect(resumeDeepCreation).not.toHaveBeenCalled();
    const button = retry()!;
    button.click();
    button.click();
    expect(resumeDeepCreation).toHaveBeenCalledExactlyOnceWith("job", "run-1");
  });

  it("rebinds replaced evidence without moving the stage, and rejects stale artifact receipts", async () => {
    setActiveWorkbenchLocale("en-US");
    const { stream, chatScroll, snap, refreshSnapshot, getRevisionEvidence, mountPreviewRevision } = createResultFixture();
    const before = snap.revisions[0]!;
    snap.revisions = [before];
    getRevisionEvidence.mockRejectedValue(new Error("offline"));
    stream.addNote("agent", "First drive", { aiRevision: 1, timelineDurationSec: 15 });
    const progress = {
      jobId: "review", depthMode: "auto-refine" as const, terminal: true, paused: false, resumable: false,
      bestRevision: 1, deliverableRevision: 1, elapsedMs: 1928000, estimatedCostUsd: 0,
      activeAssetJobs: [], stageReceipts: [], unmetRequirements: [],
      stepCount: 126, totalTokens: 13600000, evidenceId: "reviewed", artifactDigestHex: before.artifactDigestHex,
      casVersion: snap.pointers.casVersion,
    };
    refreshSnapshot.mockImplementation(() => {
      snap.revisions = [{ ...before, evidenceId: "reviewed" }];
      return snap;
    });
    await stream.settleRevision(progress);
    expect(refreshSnapshot).toHaveBeenCalledOnce();
    expect(chatScroll.textContent).toContain("32m 8s · 126 steps · 13.6M tokens");
    await stream.settleRevision({ ...progress, artifactDigestHex: "f".repeat(64), totalTokens: 99 });
    expect(chatScroll.textContent).toContain("13.6M tokens");
    expect(mountPreviewRevision).not.toHaveBeenCalled();
  });

  it("refreshes stale busy snapshot on terminal receipt with identical evidenceId, and skips duplicate work when refreshing for an identical receipt", async () => {
    setActiveWorkbenchLocale("en-US");
    const { stream, state, snap, refreshSnapshot, getRevisionEvidence, mountPreviewRevision } = createResultFixture();
    const rev2 = snap.revisions[1]!;
    getRevisionEvidence.mockRejectedValue(new Error("offline"));
    const progress = {
      jobId: "review-v2",
      depthMode: "auto-refine" as const,
      terminal: true,
      paused: false,
      resumable: false,
      bestRevision: 2,
      deliverableRevision: 2,
      elapsedMs: 120_000,
      estimatedCostUsd: 0,
      activeAssetJobs: [],
      stageReceipts: [],
      unmetRequirements: [],
      stepCount: 42,
      totalTokens: 500_000,
      evidenceId: rev2.evidenceId,
      artifactDigestHex: rev2.artifactDigestHex,
      casVersion: snap.pointers.casVersion,
    };

    // Case 1: Same evidenceId already in snap.revisions, but stale activeTurn is stuck non-null (exact RCA condition).
    state.project.snapshot = {
      ...snap,
      activeTurn: {
        attemptId: "att-review-v2",
        commandId: "cmd-v2",
        kind: "edit",
        phase: "committing",
        startedAt: "2026-12-18T00:00:00.000Z",
        sqlCommitted: true,
        cancellable: false,
      },
    };
    refreshSnapshot.mockImplementationOnce(async () => {
      state.project.snapshot = { ...snap, activeTurn: null };
      return state.project.snapshot;
    });
    await stream.settleRevision(progress);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(refreshSnapshot).toHaveBeenCalledWith(snap.projectSessionId, { skipWhileSwitching: true });
    expect(state.project.snapshot?.activeTurn).toBeNull();
    expect(mountPreviewRevision).not.toHaveBeenCalled();
    const evidenceCallsAfterFirst = getRevisionEvidence.mock.calls.length;

    // Case 2: Identical terminal receipt arrives again while idle -> skipped (zero extra refresh or work).
    await stream.settleRevision(progress);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(getRevisionEvidence).toHaveBeenCalledTimes(evidenceCallsAfterFirst);

    // Case 3: Identical terminal receipt arrives again while busyByOtherProcess is truthy -> refreshes once, skips duplicate evidence work!
    state.project.snapshot = { ...snap, activeTurn: null, busyByOtherProcess: true };
    refreshSnapshot.mockImplementationOnce(async () => {
      state.project.snapshot = { ...snap, activeTurn: null, busyByOtherProcess: false };
      return state.project.snapshot;
    });
    await stream.settleRevision(progress);
    expect(refreshSnapshot).toHaveBeenCalledTimes(2);
    expect(state.project.snapshot?.busyByOtherProcess).toBe(false);
    expect(getRevisionEvidence).toHaveBeenCalledTimes(evidenceCallsAfterFirst);
    expect(mountPreviewRevision).not.toHaveBeenCalled();
  });

  it("refreshes pending proof on the same artifact and still requires independent share approval", async () => {
    setActiveWorkbenchLocale("en-US");
    const { stream, chatScroll, getRevisionEvidence, getShareSummary, snap } = createResultFixture();
    const revision = snap.revisions[0]!;
    snap.revisions = [revision];
    let passed = false;
    const artifactDigestHex = revision.artifactDigestHex;
    getRevisionEvidence.mockImplementation(async () => ({
      revision, frames: [],
      evidence: {
        evidenceId: revision.evidenceId, artifactDigestHex, promotable: true, assertions: [],
        environments: [{ viewportId: "desktop" }, { viewportId: "mobile" }],
        verificationLevel: "gameplay_verified", visualGateMode: "visual-review-v2",
        visualDeliveryStatus: passed ? "visual_passed" : "pending_visual_review",
        ...(passed ? { visualCriticVerdict: { artifactDigestHex, blindIsolationVerified: true,
          decision: "visual_passed", confidence: 1, overallScore: 96, minCriticalScore: 92,
          dimensionScores: Array.from({ length: 6 }, () => ({ score: 96 })), defects: [], unmetUserRequirements: [],
        } } : {}),
      },
    }));
    const share = deferred<unknown>();
    getShareSummary.mockReturnValue(share.promise);
    stream.addNote("agent", "First drive", { aiRevision: 1, timelineDurationSec: 90 });
    await vi.waitFor(() => expect(chatScroll.textContent).toContain("Visual review pending"));
    passed = true;
    stream.settleRevision({
      jobId: "job", depthMode: "auto-refine", terminal: true, paused: false, resumable: false,
      bestRevision: 1, deliverableRevision: 1, elapsedMs: 120000, estimatedCostUsd: 0,
      activeAssetJobs: [], stageReceipts: [], unmetRequirements: [],
    });
    await vi.waitFor(() => expect(chatScroll.textContent).toContain("Verified"));
    expect(chatScroll.textContent).not.toContain("Ready to Publish");
    expect(chatScroll.textContent).not.toContain("Visual review pending");
    expect(chatScroll.textContent).toContain("2m 0s");
    share.resolve({ revision: 1, artifactDigestHex, projectSessionId: snap.projectSessionId, casVersion: snap.pointers.casVersion, readiness: {
      status: "gameplay_verified", readyForInstantShare: true, recommendsFullShipCheck: false,
    } });
    await vi.waitFor(() => expect(chatScroll.textContent).toContain("Ready to Publish"));
    expect(getRevisionEvidence).toHaveBeenCalledTimes(2);
    expect(chatScroll.querySelectorAll(".stream-result")).toHaveLength(1);
  });

  it("item339 shows a shareable smoke result without granting the independent verification badge", async () => {
    setActiveWorkbenchLocale("en-US");
    const { stream, chatScroll, getRevisionEvidence, getShareSummary, snap } = createResultFixture();
    const revision = snap.revisions[0]!;
    snap.revisions = [revision];
    getRevisionEvidence.mockResolvedValue({ revision, frames: [], evidence: {
      evidenceId: revision.evidenceId, artifactDigestHex: revision.artifactDigestHex, verificationLevel: "boot_smoke_only",
      promotable: true, assertions: [], environments: [{ viewportId: "desktop" }], needsFullShipCheck: true,
    } });
    getShareSummary.mockResolvedValue({ projectSessionId: snap.projectSessionId, casVersion: snap.pointers.casVersion,
      revision: 1, artifactDigestHex: revision.artifactDigestHex, readiness: {
        status: "boot_smoke_only", readyForInstantShare: true, recommendsFullShipCheck: true,
      } });
    stream.addNote("agent", "Ready to drive", { aiRevision: 1 });
    await vi.waitFor(() => expect(chatScroll.textContent).toContain("Ready to Publish"));
    expect(chatScroll.querySelector(".stream-result-identity")?.textContent).not.toContain("Verified");
  });

  it("keeps a pending gameplay rule distinct from a share-ready technical check", async () => {
    setActiveWorkbenchLocale("en-US");
    const { stream, chatScroll, getRevisionEvidence, getShareSummary, snap } = createResultFixture();
    const revision = snap.revisions[0]!;
    snap.revisions = [revision];
    const { evidenceId, artifactDigestHex, sourceRev } = revision;
    getRevisionEvidence.mockResolvedValue({ revision, frames: [], evidence: {
      evidenceId, artifactDigestHex, verificationLevel: "gameplay_verified", promotable: true,
      assertions: [], environments: [{ viewportId: "desktop" }],
      gameplayRuleCheck: { evidenceId, artifactDigestHex, sourceRev,
        summary: { status: "pending", quote: "Only after the second jump", detail: "pending" } },
    } });
    getShareSummary.mockResolvedValue({ projectSessionId: snap.projectSessionId, casVersion: snap.pointers.casVersion,
      revision: 1, artifactDigestHex, readiness: { status: "gameplay_verified", readyForInstantShare: true },
    });
    stream.addNote("agent", "First drive", { aiRevision: 1 });
    await vi.waitFor(() => expect(getShareSummary).toHaveBeenCalledOnce());
    expect(chatScroll.textContent).toContain("Game rule not yet verified · Only after the second jump");
    expect(chatScroll.textContent).not.toContain("Ready to Publish");
  });

  it("does not suggest unavailable tuning or annotation tools", () => {
    setActiveWorkbenchLocale("en-US");
    const { stream, chatScroll, getRevisionEvidence } = createResultFixture();
    getRevisionEvidence.mockRejectedValue(new Error("offline"));
    stream.renderStream();
    expect(chatScroll.querySelectorAll(".stream-result").length).toBeGreaterThan(0);
    expect(chatScroll.textContent).not.toMatch(/Open Tuning|annotation tool|Edit here|Tune/);
  });

  it("binds each frame, verification and editing action to its own revision without stealing the live stage", async () => {
    setActiveWorkbenchLocale("en-US");
    const { stream, chatScroll, getRevisionEvidence, getShareSummary, playLatestAiRevision, mountPreviewRevision,
      snap, mounted, openPointEdit, setActiveTab, toggleProofDrawer } = createResultFixture(true);
    const [one, two] = snap.revisions;
    const result = (revision: typeof one, src: string) => ({
      revision,
      evidence: {
        evidenceId: revision!.evidenceId, artifactDigestHex: revision!.artifactDigestHex,
        assertions: [], environments: [{ viewportId: "desktop" }, { viewportId: "mobile" }],
        verificationLevel: "gameplay_verified", promotable: true, visualGateMode: "visual-review-v2",
        visualDeliveryStatus: "visual_passed", visualCriticVerdict: {
          artifactDigestHex: revision!.artifactDigestHex, blindIsolationVerified: true,
          decision: "visual_passed", confidence: 0.95, overallScore: 93, minCriticalScore: 90,
          dimensionScores: Array.from({ length: 6 }, () => ({ score: 93 })),
          defects: [], unmetUserRequirements: [],
        },
      },
      frames: [{ name: "desktop-playing.png", dataUrl: "data:image/png;base64,AAAA" },
        { name: "desktop-action.png", dataUrl: "data:image/png;base64," + src }],
    });
    const old = deferred<ReturnType<typeof result>>();
    getRevisionEvidence.mockImplementation(({ revision }) => revision === 1 ? old.promise : Promise.resolve(result(two, "BBBB")));
    getShareSummary.mockImplementation(async ({ revision }) => ({ revision,
      projectSessionId: snap.projectSessionId, casVersion: snap.pointers.casVersion,
      artifactDigestHex: snap.revisions.find(r => r.revision === revision)?.artifactDigestHex, readiness: {
      status: revision === 1 ? "unverified" : "gameplay_verified", readyForInstantShare: revision === 2, recommendsFullShipCheck: true,
    } }));
    stream.addNote("user", "Turn faster");
    stream.addNote("agent", "First drive", { aiRevision: 1 });
    snap.pointers.previewRev = 2;
    stream.addNote("agent", "Quicker corners", { aiRevision: 2 });
    await vi.waitFor(() => expect(chatScroll.textContent).toContain("Ready to Publish"));
    old.resolve(result(one, "CCCC"));
    await vi.waitFor(() => expect(chatScroll.querySelectorAll(".stream-result img")).toHaveLength(2));
    const cards = chatScroll.querySelectorAll(".stream-result");
    expect(cards.map(card => card.querySelector("img")!.src.slice(-4))).toEqual(["CCCC", "BBBB"]);
    const playingLabels = () => chatScroll.querySelectorAll(".stream-result-play").map(button =>
      [button.textContent, button.getAttribute("aria-current")]);
    expect(playingLabels()).toEqual([["Playing v1", "true"], ["Play v2", null]]);
    expect(cards[0]!.querySelector(".stream-result-identity")?.textContent).toContain("Playing");
    expect(cards[1]!.querySelector(".stream-result-identity")?.textContent).toContain("Playable");
    expect(cards[0]!.textContent).not.toMatch(/Editing|Ready to Publish|Edit here/);
    expect(cards[1]!.textContent).toContain("Playing v1 · Latest adopted v2");
    expect(cards[1]!.textContent).toContain("Verified");
    expect(chatScroll.textContent).not.toMatch(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/);
    expect(playLatestAiRevision).not.toHaveBeenCalled();
    expect(mountPreviewRevision).not.toHaveBeenCalled();
    cards[0]!.querySelector(".turn-verify-pill")!.click();
    expect(toggleProofDrawer).toHaveBeenCalledExactlyOnceWith(1);
    cards[1]!.querySelector(".stream-result-play")!.click();
    await Promise.resolve();
    expect(mounted.revision).toBe(2);
    expect(playingLabels()).toEqual([["Play v1", null], ["Playing v2", "true"]]);
    expect(chatScroll.querySelectorAll(".stream-result-identity")[1]?.textContent).toContain("Playing");
    expect(chatScroll.textContent).not.toContain("Playing v1");
    // The active game already has a stage edit button. Do not add a duplicate in chat.
    expect(chatScroll.textContent).not.toMatch(/Edit here|Mark up/);
    chatScroll.querySelectorAll("button").find(btn => btn.textContent === "Tune")!.click();
    expect(openPointEdit).not.toHaveBeenCalled();
    expect(setActiveTab).toHaveBeenCalledWith("tuning");
    chatScroll.querySelector(".stream-result-play")!.click();
    expect(mountPreviewRevision).toHaveBeenCalledWith({ projectSessionId: "road-1", revision: 1, captureFreeze: true });
    expect(getRevisionEvidence).toHaveBeenCalledTimes(2);
  });

  it("labels the target before switching away from a historical game to mark the latest build", async () => {
    setActiveWorkbenchLocale("en-US");
    const { stream, snap, mounted, chatScroll, openPointEdit, playLatestAiRevision } = createResultFixture(true);
    snap.pointers.previewRev = 2;
    stream.addNote("agent", "Quicker corners", { aiRevision: 2 });
    chatScroll.querySelectorAll("button").find(btn => btn.textContent === "Mark up v2")!.click();
    await vi.waitFor(() => expect(openPointEdit).toHaveBeenCalledOnce());
    expect(playLatestAiRevision).toHaveBeenCalledOnce();
    expect(mounted.revision).toBe(2);
    expect(chatScroll.textContent).not.toContain("Mark up v2");
  });

  it("never marks a draft, an unrelated session or a mismatched build as the playing revision", () => {
    setActiveWorkbenchLocale("en-US");
    const { stream, mounted, chatScroll, getRevisionEvidence } = createResultFixture();
    getRevisionEvidence.mockRejectedValue(new Error("offline"));
    const original = { ...mounted };
    for (const overrides of [{ isDraft: true }, { projectSessionId: "other" }, { artifactDigestHex: "e".repeat(64) }]) {
      Object.assign(mounted, original, { isDraft: false }, overrides);
      stream.renderStream();
      expect(chatScroll.querySelectorAll(".stream-result-play").map(el => el.getAttribute("aria-current"))).toEqual([null, null]);
      expect(chatScroll.textContent).not.toContain("Playing");
    }
  });

  it("drops mismatched proof and preserves the history position when a new note arrives", async () => {
    const { stream, chatScroll, getRevisionEvidence, snap, getShareSummary } = createResultFixture();
    const rev = snap.revisions[0]!;
    getRevisionEvidence.mockResolvedValue({
      revision: rev, evidence: { evidenceId: rev.evidenceId, artifactDigestHex: "f".repeat(64) },
      frames: [{ name: "desktop-action.png", dataUrl: "data:image/png;base64,AAAA" }],
    });
    stream.addNote("user", "Test");
    chatScroll.scrollHeight = 900;
    chatScroll.scrollTop = 484;
    stream.addNote("agent", "New result", { aiRevision: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(chatScroll.scrollTop).toBe(484);
    expect(chatScroll.querySelector(".stream-result img")).toBeNull();
    expect(getShareSummary).not.toHaveBeenCalled();
  });

  it("preserves Item 95 dual-schema (schemaVersion:1 and schemaVersion:2) interrupted-turn attachment lookup and recovery cards verbatim", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const now = Date.now();

    // Seed Item 95 schemaVersion:2 draft with matched attachment & attemptId
    upsertInstantOriginalDraft(
      {
        schemaVersion: 2,
        creationId: "11111111-1111-4111-8111-111111111111",
        rawPrompt: "参考 /Users/me/f1-ref.png 做一个 3D F1 赛车游戏",
        decoratedPrompt: "参考 /Users/me/f1-ref.png 做一个 3D F1 赛车游戏",
        style: null,
        initialName: "3D F1 赛车游戏",
        engineId: "three-3d",
        createdAtMs: now,
        updatedAtMs: now,
        expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
        state: "started",
        projectId: "proj-v2",
        workspaceDir: "/tmp/proj-v2",
        attachmentState: "ready",
        attachmentDraftKey: "att-v2-key",
        attachmentCount: 2,
        attemptId: "att-v2-exact",
      },
      storage,
      now,
    );

    // Seed legacy schemaVersion:1 draft for another project
    writeWelcomeOriginalDraft(
      {
        schemaVersion: 1,
        rawPrompt: "参考 C:\\Users\\me\\boat.png 做港湾小艇游戏",
        decoratedPrompt: "参考 C:\\Users\\me\\boat.png 做港湾小艇游戏",
        style: null,
        stage: "handed_off",
        createdAtMs: now,
        updatedAtMs: now,
        expiresAtMs: now + WELCOME_ORIGINAL_DRAFT_TTL_MS,
        projectId: "proj-v1",
        workspaceDir: "/tmp/proj-v1",
        attachmentDraftKey: "att-v1-key",
        attachmentCount: 1,
        attemptId: "att-v1-exact",
      },
      storage,
    );

    const makeViewFor = (snap: StudioProjectSnapshot, interruptedTurn: InterruptedTurnSummary) => {
      const chatScroll = new FakeNode("div", "chat-scroll");
      const composerInput = new FakeNode("textarea", "composer-input");
      const state = createWorkbenchState();
      state.project.snapshot = snap;
      const i18n = createWorkbenchI18n({ initialLocale: "zh-CN", storage: null });
      const stream = createStreamView({
        dom: { chatScroll, composerInput } as never,
        desktop: {
          getChatHistory: vi.fn(async () => ({
            revision: snap.pointers.previewRev ?? 0,
            items: [],
            interruptedTurn,
          })),
        } as never,
        stage: { getAbState: () => null, getCurrentPreview: () => null } as never,
        shell: {
          isAnyWriteRunning: () => false,
          showToast: vi.fn(),
          updateStatusChrome: vi.fn(),
          isCurrentWorkspaceRevision: () => true,
          setActiveTab: vi.fn(),
          isSyncPendingSnapshot: () => false,
          copyTextWithToast: vi.fn(),
          writeClipboardText: vi.fn(),
        } as never,
        state,
        settings: { t: i18n.t, isAiReady: () => true, openAiSettingsModal: vi.fn() } as never,
        assets: {} as never,
        preview: {} as never,
        projects: { recordWelcomeOriginalAttemptId: vi.fn() } as never,
        revisions: {
          readRevisionDrawers: () => ({ isProofOpen: false, isDiffOpen: false, evidence: undefined, diff: undefined }),
        } as never,
        tuning: {} as never,
        turns: { setComposerMode: vi.fn(), setComposerPromptText: vi.fn(), runAiAgentTurn: vi.fn() } as never,
      });
      return { chatScroll, stream };
    };

    // 1. schemaVersion:2 exact match -> shows attachment count and preserves raw user prompt verbatim
    const snapV2 = makeSnapshot({ projectId: "proj-v2", projectSessionId: "sess-v2", workspaceDir: "/tmp/proj-v2", previewRev: null });
    const v2Matched = makeViewFor(snapV2, {
      attemptId: "att-v2-exact",
      kind: "create",
      status: "cancelled",
      baseRevision: 0,
      prompt: "参考 /Users/me/f1-ref.png 做一个 3D F1 赛车游戏",
      startedAt: "2026-12-09T00:00:00.000Z",
      finishedAt: "2026-12-09T00:00:30.000Z",
    });
    await v2Matched.stream.refreshChatHistory(snapV2);
    const v2Card = v2Matched.chatScroll.querySelector(".interrupted-turn-card");
    expect(v2Card).not.toBeNull();
    expect(v2Card!.querySelector(".interrupted-turn-prompt")?.textContent).toBe(
      "参考 /Users/me/f1-ref.png 做一个 3D F1 赛车游戏",
    );
    expect(v2Card!.textContent).toContain("包含 2 张参考图");

    // 2. schemaVersion:2 ambiguous attempt -> renders missing-attachment warning & explicit recovery actions
    const v2Ambiguous = makeViewFor(snapV2, {
      attemptId: "att-v2-different",
      kind: "create",
      status: "cancelled",
      baseRevision: 0,
      prompt: "参考 /Users/me/f1-ref.png 做一个 3D F1 赛车游戏",
      startedAt: "2026-12-09T00:00:00.000Z",
    });
    await v2Ambiguous.stream.refreshChatHistory(snapV2);
    const v2WarnCard = v2Ambiguous.chatScroll.querySelector(".interrupted-turn-card");
    expect(v2WarnCard?.textContent).toContain("原请求包含参考图（原 2 张）");
    expect(v2WarnCard?.textContent).toContain("填入输入框并重新添加参考图");
    expect(v2WarnCard?.textContent).toContain("仅用文字重试");

    // 3. schemaVersion:1 exact match -> shows attachment count and preserves raw user prompt verbatim
    const snapV1 = makeSnapshot({ projectId: "proj-v1", projectSessionId: "sess-v1", workspaceDir: "/tmp/proj-v1", previewRev: null });
    const v1Matched = makeViewFor(snapV1, {
      attemptId: "att-v1-exact",
      kind: "create",
      status: "failed",
      baseRevision: 0,
      prompt: "参考 C:\\Users\\me\\boat.png 做港湾小艇游戏",
      startedAt: "2026-12-09T00:00:00.000Z",
    });
    await v1Matched.stream.refreshChatHistory(snapV1);
    const v1Card = v1Matched.chatScroll.querySelector(".interrupted-turn-card");
    expect(v1Card).not.toBeNull();
    expect(v1Card!.querySelector(".interrupted-turn-prompt")?.textContent).toBe(
      "参考 C:\\Users\\me\\boat.png 做港湾小艇游戏",
    );
    expect(v1Card!.textContent).toContain("包含 1 张参考图");

    const recovered = makeSnapshot({ projectId: "recovered", projectSessionId: "reopen", workspaceDir: "/tmp/recovered", previewRev: null });
    for (const recoveryStage of ["playable", "private"] as const) {
      const view = makeViewFor(recovered, {
        attemptId: "interrupted-" + recoveryStage, kind: "create", status: "failed",
        prompt: "Keep my progress", startedAt: "2026-12-09T00:00:00.000Z",
        baseRevision: 0, baseCasVersion: recovered.pointers.casVersion, baseSourceRev: "a".repeat(64),
        candidateSourceRev: "b".repeat(64), recoveryStage,
        ...(recoveryStage === "playable" ? { alternateDraftSourceRev: "c".repeat(64) } : {}),
      });
      await view.stream.refreshChatHistory(recovered);
      const content = view.chatScroll.querySelector(".interrupted-turn-card")!.textContent;
      expect(content).toContain("继续上次进度");
      expect(content).toContain(recoveryStage === "playable" ? "已保存通过试玩的检查点" : "已保存未验证的私稿");
      if (recoveryStage === "playable") expect(content).toContain("继续另一份未验证私稿");
      expect(content).toContain("忽略");
    }

    // 4. Budget-limit interrupted turn & settled timeline cards distinguish stage limit from user cancellation
    const budgetView = makeViewFor(snapV1, {
      attemptId: "att-budget-1",
      kind: "create",
      status: "failed",
      errorCode: "TIME_BUDGET_EXHAUSTED",
      errorMessage: "Creation deadline exceeded",
      baseRevision: 0,
      prompt: "做一个开放世界赛车游戏",
      startedAt: "2026-12-09T00:00:00.000Z",
    });
    await budgetView.stream.refreshChatHistory(snapV1);
    const budgetCard = budgetView.chatScroll.querySelector(".interrupted-turn-card");
    expect(budgetCard?.textContent).toContain("上次 AI 修改已达阶段限制（进度已保存）");
    expect(budgetCard?.textContent).not.toContain("已取消");
    expect(budgetView.stream.markResumed("unrelated")).toBe(false);
    expect(budgetView.chatScroll.querySelector(".interrupted-turn-card")).not.toBeNull();
    expect(budgetView.stream.markResumed("att-budget-1")).toBe(true);
    await budgetView.stream.refreshChatHistory(snapV1);
    expect(budgetView.chatScroll.querySelector(".interrupted-turn-card")).toBeNull();
    expect(budgetView.chatScroll.querySelector(".is-resumed")?.textContent).toContain("已继续");

    budgetView.stream.addNote("agent", "已达阶段限制，进度已自动保存，可点击继续完成。", {
      timeline: [{ id: "step-1", kind: "tool", label: "写入场景", status: "done", startedAtMs: 0 }],
      timelineDurationSec: 900,
      timelineStatus: "limit_reached",
    });
    budgetView.stream.addNote("agent", "已取消本轮 AI 修改，已自动保存已落盘的候选进度。", {
      timeline: [{ id: "step-2", kind: "tool", label: "写入场景", status: "done", startedAtMs: 0 }],
      timelineDurationSec: 30,
      timelineStatus: "cancelled",
    });
    const limitTimeline = budgetView.chatScroll.querySelector(".timeline-card.is-limit-reached");
    const cancelTimeline = budgetView.chatScroll.querySelector(".timeline-card.is-cancelled");
    expect(limitTimeline?.textContent).toContain("执行过程（已达阶段限制）");
    expect(limitTimeline?.textContent).not.toContain("已取消");
    expect(cancelTimeline?.textContent).toContain("执行过程（已取消）");
  });

  it("keeps follow-up edit live metrics intact against stale creation-job snapshots and supports clearSettledProgress", async () => {
    setActiveWorkbenchLocale("en-US");
    const storage = createMemoryStorage();
    vi.stubGlobal("window", { localStorage: storage });
    try {
      const { stream, chatScroll, snap, getRevisionEvidence } = createResultFixture();
      getRevisionEvidence.mockRejectedValue(new Error("offline"));
      const rev1 = snap.revisions[0]!;
      const rev2 = snap.revisions[1]!;
      const rev3 = {
        ...rev2,
        revision: 3,
        parentRevision: 2,
        commandId: "cmd-3",
        sourceRev: "3".repeat(64),
        artifactDigestHex: "3".repeat(64),
        evidenceId: "proof-3",
        summary: "Fix distant ocean shimmer",
      };
      snap.revisions = [rev1, rev2, rev3];
      snap.pointers.previewRev = 3;
      snap.pointers.casVersion = 3;

      // Forged v1->v2 creation-job snapshot stamped with v3's bestRevision/casVersion/digest/evidenceId
      // MUST be rejected because stageReceipts only contain v1 and v2 artifact digests.
      await stream.settleRevision({
        jobId: "job-v1-v2",
        depthMode: "auto-refine",
        terminal: true,
        paused: false,
        resumable: false,
        bestRevision: 3,
        elapsedMs: 2_829_786,
        estimatedCostUsd: 0,
        activeAssetJobs: [],
        stageReceipts: [
          {
            stage: "bootstrap-playable",
            status: "completed",
            assignedProviderId: "openai",
            assignedModelId: "gpt-5.4",
            actualProviderId: "openai",
            actualModelId: "gpt-5.4",
            wallTimeMs: 1_756_200,
            artifactDigestHex: rev1.artifactDigestHex,
            updatedAtIso: "2026-12-18T06:05:32.000Z",
          },
          {
            stage: "targeted-refinement",
            status: "completed",
            outcome: "visual_passed",
            assignedProviderId: "openai",
            assignedModelId: "gpt-5.4",
            actualProviderId: "openai",
            actualModelId: "gpt-5.4",
            wallTimeMs: 929_000,
            artifactDigestHex: rev2.artifactDigestHex,
            updatedAtIso: "2026-12-18T06:22:42.212Z",
          },
        ],
        unmetRequirements: [],
        stepCount: 391,
        totalTokens: 20_216_977,
        evidenceId: rev3.evidenceId,
        artifactDigestHex: rev3.artifactDigestHex,
        casVersion: snap.pointers.casVersion,
      });

      // Live follow-up edit note keeps its own duration/steps/tokens even if an unrelated settledProgress exists.
      stream.addNote("agent", "Fixed ocean shimmer", {
        aiRevision: 3,
        preserveOwnTurnMetrics: true,
        timelineDurationSec: 825,
        timelineStepCount: 42,
        timelineTokens: 8_742_160,
        timeline: [{ id: "s1", kind: "tool", label: "Edit shader", status: "done", startedAtMs: 0 }],
      });
      expect(chatScroll.textContent).toContain("13m 45s · 42 steps · 8.7M tokens");
      expect(chatScroll.textContent).not.toContain("47m 9s");
      expect(chatScroll.textContent).not.toContain("391 steps");
      expect(chatScroll.textContent).not.toContain("20.2M tokens");
      expect(storage.getItem("pressmake.turnMetrics.v2")).toContain("8742160");
      expect(storage.getItem("pressmake.turnMetrics.v2")).not.toContain("20216977");

      // Also verify clearSettledProgress removes an accepted settledProgress and re-renders.
      snap.pointers.previewRev = 2;
      snap.pointers.casVersion = 2;
      await stream.settleRevision({
        jobId: "job-v1-v2",
        depthMode: "auto-refine",
        terminal: true,
        paused: false,
        resumable: false,
        bestRevision: 2,
        elapsedMs: 2_829_786,
        estimatedCostUsd: 0,
        activeAssetJobs: [],
        stageReceipts: [
          {
            stage: "targeted-refinement",
            status: "completed",
            outcome: "visual_passed",
            assignedProviderId: "openai",
            assignedModelId: "gpt-5.4",
            actualProviderId: "openai",
            actualModelId: "gpt-5.4",
            wallTimeMs: 929_000,
            artifactDigestHex: rev2.artifactDigestHex,
            updatedAtIso: "2026-12-18T06:22:42.212Z",
          },
        ],
        unmetRequirements: [],
        stepCount: 391,
        totalTokens: 20_216_977,
        evidenceId: rev2.evidenceId,
        artifactDigestHex: rev2.artifactDigestHex,
        casVersion: 2,
      });
      expect(chatScroll.textContent).toContain("47m 9s · 391 steps · 20.2M tokens");
      storage.clear();
      const reopened = createResultFixture();
      reopened.snap.pointers.previewRev = 2;
      reopened.getRevisionEvidence.mockRejectedValue(new Error("offline"));
      await reopened.stream.settleRevision({
        jobId: "job-clear-test",
        depthMode: "auto-refine",
        terminal: false,
        visualDeliveryStatus: "visual_passed",
        paused: false,
        resumable: false,
        bestRevision: 2,
        elapsedMs: 2_829_786,
        estimatedCostUsd: 0,
        activeAssetJobs: [],
        stageReceipts: [
          {
            stage: "targeted-refinement",
            status: "completed",
            outcome: "visual_passed",
            assignedProviderId: "openai",
            assignedModelId: "gpt-5.4",
            actualProviderId: "openai",
            actualModelId: "gpt-5.4",
            wallTimeMs: 929_000,
            artifactDigestHex: reopened.snap.revisions[1]!.artifactDigestHex,
            updatedAtIso: "2026-12-18T06:22:42.212Z",
          },
        ],
        unmetRequirements: [],
        stepCount: 391,
        totalTokens: 20_216_977,
        evidenceId: reopened.snap.revisions[1]!.evidenceId,
        artifactDigestHex: reopened.snap.revisions[1]!.artifactDigestHex,
        casVersion: reopened.snap.pointers.casVersion,
      });
      expect(reopened.chatScroll.textContent).toContain("47m 9s · 391 steps · 20.2M tokens");
      // clearSettledProgress clears settledProgress and re-renders without the stale creation-job metrics.
      reopened.stream.clearSettledProgress();
      expect(reopened.chatScroll.textContent).not.toContain("47m 9s");
      expect(reopened.chatScroll.textContent).not.toContain("391 steps");
      expect(reopened.chatScroll.textContent).not.toContain("20.2M tokens");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["zh-CN", "en-US"] as const)(
    "ignores poisoned pressmake.turnMetrics.v1 on reopen and falls back to revision.turnMetrics cleanly in %s",
    async (locale) => {
      setActiveWorkbenchLocale(locale);
      const storage = createMemoryStorage();
      vi.stubGlobal("window", { localStorage: storage });
      try {
        const rev2Digest = "2".repeat(64);
        const rev3Digest = "3".repeat(64);
        const rev4Digest = "4".repeat(64);
        // Seed poisoned legacy v1 localStorage cache mimicking VoxaGame v0.2.7.
        storage.setItem(
          "pressmake.turnMetrics.v1",
          JSON.stringify([
            {
              key: JSON.stringify(["road", 4, "cmd-4", rev4Digest]),
              duration: 2829,
              count: 391,
              tokens: 20_216_977,
              steps: [{ id: "0", kind: "phase", label: "Auto refine", status: "done", startedAtMs: 0 }],
            },
            {
              key: JSON.stringify(["road", 3, "cmd-3", rev3Digest]),
              duration: 2829,
              count: 391,
              tokens: 20_216_977,
              steps: [{ id: "0", kind: "phase", label: "Auto refine", status: "done", startedAtMs: 0 }],
            },
          ]),
        );

        const fixture = createResultFixture();
        fixture.getRevisionEvidence.mockRejectedValue(new Error("offline"));
        const baseRev = fixture.snap.revisions[0]!;
        fixture.snap.revisions = [
          baseRev,
          {
            ...baseRev,
            revision: 2,
            parentRevision: 1,
            commandId: "cmd-2",
            sourceRev: rev2Digest,
            artifactDigestHex: rev2Digest,
            evidenceId: "proof-2",
            summary: "Genuine creation deliverable",
          },
          {
            ...baseRev,
            revision: 3,
            parentRevision: 2,
            commandId: "cmd-3",
            sourceRev: rev3Digest,
            artifactDigestHex: rev3Digest,
            evidenceId: "proof-3",
            summary: "Applied Art Bible metadata",
            // Instant metadata edit: ledger omits turnMetrics
          },
          {
            ...baseRev,
            revision: 4,
            parentRevision: 3,
            commandId: "cmd-4",
            sourceRev: rev4Digest,
            artifactDigestHex: rev4Digest,
            evidenceId: "proof-4",
            summary: "Fixed distant ocean shimmer",
            turnMetrics: { durationSec: 825, totalTokens: 8_742_160 },
          },
        ];
        fixture.snap.pointers.previewRev = 4;
        fixture.snap.pointers.casVersion = 4;
        fixture.getChatHistory.mockResolvedValue({
          revision: 4,
          items: [
            { id: "h-3", role: "assistant", text: "Applied Art Bible metadata", adapterKind: "mock" },
            { id: "h-4", role: "assistant", text: "Fixed distant ocean shimmer", adapterKind: "mock" },
          ],
        });

        await fixture.stream.refreshChatHistory(fixture.snap);
        // Legacy poisoned v1 key is scrubbed on startup.
        expect(storage.getItem("pressmake.turnMetrics.v1")).toBeNull();
        const text = fixture.chatScroll.textContent;
        const zh = locale === "zh-CN";
        expect(text).toContain(zh ? "用时 13 分 45 秒 · 8.7M tokens" : "13m 45s · 8.7M tokens");
        expect(text).not.toContain("47 分 9 秒");
        expect(text).not.toContain("47m 9s");
        expect(text).not.toContain("391");
        expect(text).not.toContain("20.2M");
        expect(text).not.toContain("0 步");
        expect(text).not.toContain("0 steps");
        expect(text).not.toContain("0 秒");
        // Only the v4 entry (with real ledger turnMetrics) should render a timeline card; v3 Art Bible has none.
        expect(fixture.chatScroll.querySelectorAll(".timeline-head")).toHaveLength(1);
      } finally {
        vi.unstubAllGlobals();
        setActiveWorkbenchLocale("zh-CN");
      }
    },
  );
});
