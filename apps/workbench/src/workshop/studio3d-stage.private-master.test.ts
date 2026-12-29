import { afterEach, expect, it, vi } from "vitest";
import { setActiveWorkbenchLocale, tt } from "../i18n/runtime-locale.js";
import { createStudio3dStageController } from "./studio3d-stage.js";
import type { AssetsWorkshopContext, AssetsWorkshopLocalState } from "./types.js";

class ElementFixture {
  children: ElementFixture[] = [];
  events = new Map<string, () => void>();
  classList = { toggle: vi.fn() };
  isConnected = true;
  disabled = false;
  constructor(public tag: string, public value = "", public textContent = "") {}
  append(...elements: ElementFixture[]) { this.children.push(...elements); }
  appendChild(element: ElementFixture) { this.append(element); }
  replaceChildren() { this.children = []; }
  add(option: ElementFixture) { this.append(option); }
  addEventListener(name: string, fn: () => void) { this.events.set(name, fn); }
  setAttribute() {}
  all(): ElementFixture[] { return [this, ...this.children.flatMap(c => c.all())]; }
}

afterEach(() => {
  vi.unstubAllGlobals();
  setActiveWorkbenchLocale(null);
});

function shelf(status: "saved" | "quota" | "unverified" | "save-failed" | "missing") {
  const root = new ElementFixture("div");
  vi.stubGlobal("document", {
    createElement: (tag: string) => new ElementFixture(tag),
    getElementById: (id: string) => id === "studio3d-shelf-list" ? root : null,
  });
  vi.stubGlobal("Option", class extends ElementFixture {
    constructor(text: string, value: string) { super("option", value, text); }
  });
  const privateVoxaMaster = vi.fn(async (req: { action: string }) => {
    if (req.action === "list") return {
      status: "listed", entries: status === "missing" ? [] : [{ id: "private-handle", createdAt: "2026-01-01", status }],
    };
    if (req.action === "derive") return { status: "candidate", glbBase64: "AQID", bytes: 3, token: "candidate-only" };
    return { status: "deleted" };
  });
  const snapshot = {
    projectSessionId: "session", project: { projectId: "project" },
    assetsManifest: { slots: [{ slotId: "prop", kind: "model3d", label: "Rock", adoptedPath: "assets/rock.glb" }] },
  };
  const state = {
    workspaceGlbFiles: [], workspaceRawGlbFiles: [], studio3dRawBackupsExpanded: true, studio3dLoadSeq: 0,
  } as unknown as AssetsWorkshopLocalState;
  const callbacks = {
    readProjectMediaTasks: () => [], insertInstructionIntoComposer: vi.fn(), handleAi3d: vi.fn(), adoptVoxaCandidate: vi.fn(),
  };
  const controller = createStudio3dStageController({
    desktop: { privateVoxaMaster }, shell: { showToast: vi.fn() }, dom: { btnAi3dGenerate: new ElementFixture("button") },
    state: { project: { snapshot } },
  } as unknown as AssetsWorkshopContext, state, callbacks);
  controller.renderStudio3dShelf();
  const find = (text: string) => root.all().find(el => el.textContent === text);
  return { controller, snapshot, root, find, state, callbacks, privateVoxaMaster };
}

it.each(["zh-CN", "en-US"] as const)("offers offline preview then explicit adoption in %s", async locale => {
  setActiveWorkbenchLocale(locale);
  const { controller, root, find, state, callbacks, privateVoxaMaster } = shelf("saved");
  await vi.waitFor(() => expect(find(tt("studio3d.master.derive"))).toBeDefined());
  expect(root.all().map(el => el.textContent).join(" ")).not.toContain("private-handle");
  const tier = root.all().find(el => el.tag === "select")!;
  tier.value = "hero";
  find(tt("studio3d.master.derive"))!.events.get("click")!();
  await vi.waitFor(() => expect(find(tt("studio3d.master.adopt"))).toBeDefined());
  expect(privateVoxaMaster).toHaveBeenCalledWith({
    projectId: "project", projectSessionId: "session", id: "private-handle", action: "derive", tier: "hero",
  });
  expect(state.studio3dActiveModel?.glbDataUrl).toBe("data:model/gltf-binary;base64,AQID");
  expect(JSON.stringify(state)).not.toMatch(/private-handle|candidate-only/);
  await controller.handleEquipSelected3dModel();
  expect(callbacks.insertInstructionIntoComposer).not.toHaveBeenCalled();
  expect(callbacks.handleAi3d).not.toHaveBeenCalled();
  expect(callbacks.adoptVoxaCandidate).not.toHaveBeenCalled();
  const use = find(tt("studio3d.master.adopt"))!;
  expect(use.disabled).toBe(true);
  const target = root.all().filter(el => el.tag === "select")[1]!;
  target.value = "prop";
  target.events.get("change")!();
  use.events.get("click")!();
  expect(callbacks.adoptVoxaCandidate).toHaveBeenCalledExactlyOnceWith("prop", "candidate-only");
});

it.each(["quota", "unverified", "save-failed", "missing"] as const)("explains %s without regeneration", async status => {
  const { find, callbacks, privateVoxaMaster } = shelf(status);
  const label = status === "quota" ? "quota" : status === "missing" ? "unavailable" : status === "unverified" ? "unverified" : "writeFailed";
  await vi.waitFor(() => expect(find(tt(`studio3d.master.${label}`))).toBeDefined());
  expect(find(tt("studio3d.master.derive"))).toBeUndefined();
  expect(privateVoxaMaster).toHaveBeenCalledOnce();
  expect(callbacks.handleAi3d).not.toHaveBeenCalled();
});

it("drops a late preview when the project session changes", async () => {
  const { snapshot, state, find, callbacks } = shelf("saved");
  await vi.waitFor(() => expect(find(tt("studio3d.master.derive"))).toBeDefined());
  find(tt("studio3d.master.derive"))!.events.get("click")!();
  snapshot.projectSessionId = "different-session";
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(state.studio3dActiveModel).toBeUndefined();
  expect(callbacks.adoptVoxaCandidate).not.toHaveBeenCalled();
});
