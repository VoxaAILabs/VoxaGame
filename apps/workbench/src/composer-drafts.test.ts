import { describe, expect, it, vi } from "vitest";
import type { CloudDesktopAuthStatus } from "@pressmake/cloud-contract";
import { ComposerDrafts, observeDraftAccount } from "./composer-drafts.js";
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
});
