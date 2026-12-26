import { describe, expect, it, vi } from "vitest";
import type { CloudDesktopAuthStatus } from "@pressmake/cloud-contract";
import { ComposerDrafts, observeDraftAccount } from "./composer-drafts.js";
import { MAX_ATTACHMENT_DATA_URL_LENGTH, MAX_COMPOSER_ATTACHMENTS } from "./composer-attachments.js";
import type { StudioProjectSnapshot } from "./types.js";

const snap = (id: string, dir: string) => ({
  project: { projectId: id }, workspaceDir: dir,
} as StudioProjectSnapshot);
const image = { id: "a", mediaType: "image/png" as const, dataUrl: "data:image/png;base64,AAAA" };

describe("window-local project drafts", () => {
  it("keys by both project and directory and forgets inactive image-only drafts", () => {
    const store = new ComposerDrafts();
    const a = snap("a", "/one");
    const b = snap("b", "/one");
    const copy = snap("b", "/copy");
    store.workspace.replace([image]);
    expect(store.switchProject(a, b, "")).toBe("");
    expect(store.workspace.attachments).toEqual([]);
    expect(store.switchProject(b, copy, "  B \n")).toBe("");
    expect(store.switchProject(copy, a, "copy")).toBe("");
    expect(store.workspace.attachments).toEqual([image]);
    expect(store.switchProject(a, b, "")).toBe("  B \n");
    store.forget("a", "/one");
    expect(store.switchProject(b, a, "")).toBe("");
    expect(store.workspace.attachments).toEqual([]);
    expect(store.switchProject(a, copy, "")).toBe("copy");
  });

  it("bounds retained data across projects and frees capacity on forget, replacement and sign-out", () => {
    const store = new ComposerDrafts();
    const a = snap("a", "/one");
    const b = snap("b", "/two");
    const c = snap("c", "/three");
    const full = () => Array.from({ length: MAX_COMPOSER_ATTACHMENTS }, (_, i) => ({
      ...image, id: String(i), dataUrl: "A".repeat(MAX_ATTACHMENT_DATA_URL_LENGTH),
    }));
    const first = full();
    store.workspace.replace(first);
    store.switchProject(a, b, "");
    const second = full();
    expect(store.canStore(store.workspace, second)).toBe(true);
    store.workspace.replace(second);
    expect(store.canStore(store.workspace, full())).toBe(true);
    expect(store.canStore(store.home, second)).toBe(true);
    store.switchProject(b, c, "");
    expect(store.canStore(store.workspace, full())).toBe(false);
    store.forget(a.project.projectId, a.workspaceDir);
    expect(store.canStore(store.workspace, full())).toBe(true);
    store.switchProject(c, b, "");
    expect(store.workspace.attachments[0]).toBe(second[0]);
    store.clear();
    expect(store.canStore(store.workspace, full())).toBe(true);
  });

  it("drops all owners on account changes and ignores a late observation from before logout", async () => {
    const store = new ComposerDrafts();
    const clear = vi.fn(() => store.clear());
    const status = (id: string) => ({ signedIn: true, portalOrigin: "https://example.invalid", user: { id } } as CloudDesktopAuthStatus);
    const auth = vi.fn(async () => status("A"));
    const bridge = observeDraftAccount({
      cloudGetAuthStatus: auth,
      cloudCompleteDesktopLogin: async () => status("B"),
      cloudLogout: async () => ({ ok: true }),
    }, clear);
    expect(auth).not.toHaveBeenCalled();
    await bridge.cloudGetAuthStatus!();
    store.workspace.replace([image]);
    const reads = store.workspace.reads;
    const a = snap("a", "/one");
    const b = snap("b", "/two");
    store.switchProject(a, b, "A");
    store.home.replace([image]);
    store.workspace.replace([image]);
    await bridge.cloudGetAuthStatus!();
    expect(clear).not.toHaveBeenCalled();
    await bridge.cloudCompleteDesktopLogin!({ code: "test", state: "test" });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(store.workspace.attachments).toEqual([]);
    expect(store.home.attachments).toEqual([]);
    expect(store.switchProject(b, a, "")).toBe("");
    expect(store.workspace.reads).not.toBe(reads);
    let finish!: (value: CloudDesktopAuthStatus) => void;
    auth.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = bridge.cloudGetAuthStatus!();
    await bridge.cloudLogout!();
    store.workspace.replace([image]);
    finish(status("B"));
    await pending;
    expect(clear).toHaveBeenCalledTimes(2);
    expect(store.workspace.attachments).toEqual([image]);
    await bridge.cloudGetAuthStatus!();
    expect(clear).toHaveBeenCalledTimes(3);
    expect(store.workspace.attachments).toEqual([]);
  });

  it("observes a frozen preload without taking a snapshot of unrelated methods", async () => {
    const clear = vi.fn();
    let reads = 0;
    let version = 1;
    const preload = Object.freeze({
      cloudLogout: vi.fn(async () => ({ ok: true as const })),
      get currentVersion() { reads++; return version; },
    });
    const observed = observeDraftAccount(preload, clear);
    expect(reads).toBe(0);
    version++;
    expect(observed.currentVersion).toBe(2);
    await observed.cloudLogout();
    expect(clear).toHaveBeenCalledOnce();
    expect(preload.cloudLogout).toHaveBeenCalledOnce();
  });
});
