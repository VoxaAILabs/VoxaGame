import type { BrowserWindow } from "electron";
import { WORKBENCH_ORIGIN } from "../shared/ipc-contract.js";
import type { DesktopIpcController } from "./ipc.js";

interface WorkbenchShell {
  win: BrowserWindow;
  ipc: DesktopIpcController;
}

interface WindowLifecycleOptions {
  platform: NodeJS.Platform;
  interactive: boolean;
  isQuitting: () => boolean;
  create: () => WorkbenchShell;
  onLoaded: (shell: WorkbenchShell) => void;
  confirmClose: (shell: WorkbenchShell) => Promise<boolean>;
  closeProject: () => Promise<void>;
}

export class WorkbenchWindowLifecycle {
  private shell: WorkbenchShell | undefined;
  private transition = Promise.resolve();
  private closing = false;
  private activationQueued = false;

  constructor(private readonly options: WindowLifecycleOptions) {}

  get current() {
    return this.shell;
  }

  get pendingClose() {
    return this.closing ? this.transition : undefined;
  }

  // Reserve the transition before invoking any Electron callbacks. A failed
  // navigation must not poison subsequent Dock requests.
  private enqueue(run: () => Promise<void>) {
    const result = this.transition.then(run);
    this.transition = result.catch((error) => console.error("[workbench] window transition failed:", error));
    return result;
  }

  start() {
    return this.enqueue(() => this.open());
  }

  activate() {
    const { platform, interactive, isQuitting } = this.options;
    if (!interactive || isQuitting()) return;
    const win = this.shell?.win;
    if (win && !win.isDestroyed() && !this.closing) {
      this.focus(win);
      return;
    }
    if (platform !== "darwin" || this.activationQueued) return;
    if (this.shell && win?.isDestroyed()) this.close(this.shell);
    this.activationQueued = true;
    void this.enqueue(async () => {
      this.activationQueued = false;
      if (isQuitting()) return;
      // The user may have declined the close while this request waited.
      if (this.shell) this.focus(this.shell.win);
      else await this.open();
    });
  }

  private focus(win: BrowserWindow) {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  }

  private async open() {
    if (this.shell || this.options.isQuitting()) return;
    const shell = this.options.create();
    this.shell = shell;
    const { win } = shell;
    if (this.options.interactive) {
      win.on("close", (event) => {
        if (this.shell !== shell || event.defaultPrevented) return;
        event.preventDefault();
        if (!this.options.isQuitting()) this.close(shell);
      });
      // destroy() can also bypass the cancelable close event.
      win.once("closed", () => this.close(shell));
    }
    try {
      await win.loadURL(`${WORKBENCH_ORIGIN}/index.html`);
    } catch (error) {
      if (win.isDestroyed() || this.shell !== shell) return;
      this.dispose();
      win.destroy();
      throw error;
    }
    if (this.shell === shell && !win.isDestroyed()) this.options.onLoaded(shell);
  }

  private close(shell: WorkbenchShell) {
    if (this.shell !== shell || this.closing) return;
    this.closing = true;
    void this.enqueue(async () => {
      const { win } = shell;
      try {
        if (this.shell !== shell || this.options.isQuitting()) return;
        const confirmed = await this.options.confirmClose(shell);
        if (!confirmed && !win.isDestroyed()) return;
        if (this.shell !== shell) return;
        this.dispose();
        try {
          await this.options.closeProject();
        } finally {
          if (!win.isDestroyed()) win.destroy();
        }
      } finally {
        this.closing = false;
      }
    });
  }

  dispose() {
    const shell = this.shell;
    this.shell = undefined;
    shell?.ipc.dispose();
  }
}
