import type { UserPromptImageAttachment } from "@pressmake/protocol";
import type { CloudDesktopAuthStatus } from "@pressmake/cloud-contract";
import type { PressMakeDesktopBridge, StudioProjectSnapshot } from "./types.js";
import { MAX_COMPOSER_ATTACHMENTS } from "./composer-attachments.js";

// A renderer retention budget, independent of a single prompt's protocol limits.
// Leaves room for two full-size projects (~128 MiB of ASCII per set) plus smaller drafts.
const WINDOW_IMAGE_CHARS = 320 * 1024 * 1024;

function newReadBatch() {
  return { pending: 0, started: 0, removed: new Map<string, number>() };
}

class ComposerDraft {
  text = "";
  pendingNotice = "";
  attachments: UserPromptImageAttachment[] = [];
  // Retiring this object invalidates pending decodes without keeping a map of old session IDs.
  reads = newReadBatch();

  replace(items: readonly UserPromptImageAttachment[]) {
    this.pendingNotice = "";
    this.reads.removed.clear();
    this.reads = newReadBatch();
    this.attachments = items.slice(0, MAX_COMPOSER_ATTACHMENTS);
  }

  remove(item: UserPromptImageAttachment) {
    // Ignore an older duplicate still decoding, without cancelling a different incoming file.
    if (this.reads.pending) this.reads.removed.set(item.dataUrl, this.reads.started);
    this.attachments = this.attachments.filter(current => current !== item);
  }

  clear() {
    this.text = "";
    this.replace([]);
  }
}

const key = (id: string, dir: string) => JSON.stringify([id, dir]);
const projectKey = (snap: StudioProjectSnapshot) => key(snap.project.projectId, snap.workspaceDir);

/** One window, one account. The home handoff and project composers are separate owners. */
export class ComposerDrafts {
  home = new ComposerDraft();
  workspace = new ComposerDraft();
  private readonly inactive = new Map<string, ComposerDraft>();

  switchProject(previous: StudioProjectSnapshot | null, next: StudioProjectSnapshot | null, text: string) {
    const draft = this.workspace;
    if (previous && (text || draft.attachments.length || draft.reads.pending || draft.pendingNotice)) {
      draft.text = text;
      this.inactive.set(projectKey(previous), draft);
    } else {
      draft.clear();
    }
    const id = next && projectKey(next);
    this.workspace = (id && this.inactive.get(id)) || new ComposerDraft();
    if (id) this.inactive.delete(id);
    const restored = this.workspace.text;
    this.workspace.text = "";
    return restored;
  }

  forget(projectId: string, workspaceDir: string) {
    const id = key(projectId, workspaceDir);
    this.inactive.get(id)?.clear();
    this.inactive.delete(id);
  }

  clear() {
    for (const draft of this.inactive.values()) draft.clear();
    this.inactive.clear();
    this.home.clear();
    this.workspace.clear();
    this.home = new ComposerDraft();
    this.workspace = new ComposerDraft();
  }

  canStore(target: ComposerDraft, images: readonly UserPromptImageAttachment[]) {
    if (images.length > MAX_COMPOSER_ATTACHMENTS) return false;
    // Replacing a draft releases its old references. A home handoff can share the
    // very same attachment objects with the newly created project.
    const counted = new Set<UserPromptImageAttachment>();
    let remaining = WINDOW_IMAGE_CHARS;
    for (const draft of [this.home, this.workspace, ...this.inactive.values()]) {
      for (const item of draft === target ? images : draft.attachments) {
        if (counted.has(item)) continue;
        counted.add(item);
        remaining -= item.dataUrl.length;
        if (remaining < 0) return false;
      }
    }
    return true;
  }
}

// Observe the existing community and publish calls. Do not poll the account service for local drafts.
type AccountBridge = Pick<PressMakeDesktopBridge, "cloudGetAuthStatus" | "cloudCompleteDesktopLogin" | "cloudLogout">;

export function observeDraftAccount<T extends AccountBridge>(bridge: T, clear: () => void): T & AccountBridge {
  let account: string | null | undefined;
  let generation = 0;
  function update(status: CloudDesktopAuthStatus | null, explicit: boolean) {
    const next = status?.signedIn && status.user ? JSON.stringify([status.portalOrigin, status.user.id]) : null;
    if (account !== next && (explicit || account !== undefined)) clear();
    account = next;
  }
  const observed: AccountBridge = {
    ...(bridge.cloudGetAuthStatus && { cloudGetAuthStatus: async () => {
      const request = ++generation;
      const status = await bridge.cloudGetAuthStatus!();
      if (request === generation) update(status, false);
      return status;
    } }),
    ...(bridge.cloudCompleteDesktopLogin && { cloudCompleteDesktopLogin: async (req) => {
      const status = await bridge.cloudCompleteDesktopLogin!(req);
      ++generation;
      update(status, true);
      return status;
    } }),
    ...(bridge.cloudLogout && { cloudLogout: async () => {
      const result = await bridge.cloudLogout!();
      ++generation;
      update(null, true);
      return result;
    } }),
  };
  // Electron can freeze the preload bridge. Shadow just the observed methods
  // without modifying it or snapshotting the other live methods.
  return Object.create(bridge, Object.getOwnPropertyDescriptors(observed));
}
