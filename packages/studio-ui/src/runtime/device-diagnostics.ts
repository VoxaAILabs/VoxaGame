import type { CloudOriginConfigInput, PlayMountConfig, StudioPreviewOriginPolicy } from "@pressmake/cloud-contract";
import {
  StudioDiagnosticReceiptSchema,
  StudioFrameCaptureSchema,
  type StudioDiagnosticReceipt,
  type StudioFrameCapture,
} from "@pressmake/protocol/studio";
import type { StudioTransport } from "../transport.js";
import { extractOriginFromPreviewUrl, isPublicPlayOrigin } from "./origin-guard.js";

export type DiagnosticHookState =
  | "disabled"
  | "armed"
  | "capturing"
  | "paused_user_input"
  | "paused_hidden";

export interface AuthorizedPreviewMount {
  readonly jobId: string;
  readonly revision: number;
  readonly buildId: string;
  readonly artifactDigest: string;
  readonly mountId: string;
  readonly generation: number;
  readonly previewUrl: string;
  readonly expiresAt: string;
  readonly mountConfig?: PlayMountConfig;
}

export interface SameFrameCapturePayload {
  readonly phase: StudioFrameCapture["phase"];
  readonly tick: number;
  readonly atMs: number;
  readonly bytes: Uint8Array;
  readonly source: "same_render_frame";
}

export interface DomHitTestResult {
  readonly hitTarget: boolean;
  readonly occludedBy?: string | null;
  readonly inSafeArea: boolean;
  readonly targetRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

export interface DiagnosticCaptureRunInput {
  readonly seed: string;
  readonly actionId: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly inputObserved: boolean;
  readonly audible: boolean;
  /**
   * Synchronous same-render-frame capture hook invoked inside the render pass (e.g. immediately
   * after WebGL renderFrame / Phaser frame end), never via blind delayed screenshots.
   */
  readonly captureSameFrame: (phase: StudioFrameCapture["phase"]) => SameFrameCapturePayload | null;
  readonly runDomHitTest: () => DomHitTestResult;
  readonly phases?: readonly StudioFrameCapture["phase"][];
}

export interface DiagnosticRunOutcome {
  readonly status: "uploaded" | "skipped_disabled" | "paused_user_input" | "paused_hidden" | "expired" | "inconclusive";
  readonly reason?: string;
  readonly frames: readonly StudioFrameCapture[];
  readonly receipt: StudioDiagnosticReceipt | null;
}

export interface DeviceDiagnosticControllerOptions {
  readonly transport: Pick<StudioTransport, "mode" | "capture" | "diagnose">;
  readonly originConfig?: CloudOriginConfigInput;
  readonly previewPolicy?: StudioPreviewOriginPolicy;
  readonly now?: () => number;
  readonly userInputCooldownMs?: number;
  readonly onStateChange?: (state: DiagnosticHookState, reason?: string) => void;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Device-side same-render-frame WebGL capture & DOM hit-test diagnostic hook.
 *
 * Security & priority guarantees:
 * 1. Strictly enabled ONLY on authorized private preview mounts (configured prefix and domain,
 *    or local desktop loopback when `transport.mode === "desktop"`).
 * 2. Strictly disabled on public play mounts (`g-<releaseId>.*`) and expired grants.
 * 3. Always yields immediately to real user touch/pointer/keyboard input or hidden tabs,
 *    aborting any in-flight upload and refusing to claim `observed` or `audible` in the background.
 */
export class DeviceDiagnosticController {
  private state: DiagnosticHookState = "disabled";
  private activeMount: AuthorizedPreviewMount | null = null;
  private activeOrigin: string | null = null;
  private foreground = true;
  private lastUserInputAtMs = -Infinity;
  private activeRunAbort: AbortController | null = null;
  private readonly now: () => number;
  private readonly cooldownMs: number;

  constructor(private readonly options: DeviceDiagnosticControllerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.cooldownMs = Math.max(0, options.userInputCooldownMs ?? 1500);
  }

  getState(): DiagnosticHookState {
    return this.state;
  }

  getAuthorizedOrigin(): string | null {
    return this.activeOrigin;
  }

  isForeground(): boolean {
    return this.foreground;
  }

  private setState(next: DiagnosticHookState, reason?: string): void {
    if (this.state === next) return;
    this.state = next;
    this.options.onStateChange?.(next, reason);
  }

  /**
   * Arms the diagnostic hook ONLY if the mount points to an authorized private preview origin
   * and carries a non-expired private build identity. Public play mounts are strictly refused.
   */
  authorizeMount(mount: AuthorizedPreviewMount): { readonly enabled: boolean; readonly reason?: string } {
    this.disarm("reauthorizing");
    if (mount.mountConfig && "releaseId" in mount.mountConfig.identity) {
      return { enabled: false, reason: "public_play_mount_forbidden" };
    }
    try {
      const parsedUrl = new URL(mount.previewUrl);
      if (isPublicPlayOrigin(parsedUrl.origin)) {
        return { enabled: false, reason: "public_play_mount_forbidden" };
      }
    } catch {
      return { enabled: false, reason: "invalid_preview_url" };
    }

    const originCheck = extractOriginFromPreviewUrl(mount.previewUrl, {
      ...this.options.previewPolicy,
      allowDesktopLocal: this.options.transport.mode === "desktop",
      allowCloudPrivatePreview: true,
      ...(this.options.originConfig ? { originConfig: this.options.originConfig } : {}),
    });
    if (!originCheck.ok) {
      return { enabled: false, reason: originCheck.reason };
    }

    const expiresMs = Date.parse(mount.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= this.now()) {
      return { enabled: false, reason: "preview_grant_expired" };
    }

    this.activeMount = mount;
    this.activeOrigin = originCheck.origin;
    if (!this.foreground) {
      this.setState("paused_hidden", "tab_hidden");
    } else if (this.now() - this.lastUserInputAtMs < this.cooldownMs) {
      this.setState("paused_user_input", "user_input_active");
    } else {
      this.setState("armed");
    }
    return { enabled: true };
  }

  disarm(reason = "disarmed"): void {
    this.activeRunAbort?.abort();
    this.activeRunAbort = null;
    this.activeMount = null;
    this.activeOrigin = null;
    this.setState("disabled", reason);
  }

  /**
   * Called immediately when real user touch, pointer, or keyboard input arrives.
   * Aborts any active diagnostic probe and yields control to the player.
   */
  notifyUserInput(): void {
    this.lastUserInputAtMs = this.now();
    this.activeRunAbort?.abort();
    this.activeRunAbort = null;
    if (this.activeMount) {
      this.setState("paused_user_input", "user_input_priority");
    }
  }

  /**
   * Called when tab visibility changes (`document.hidden` / `visibilitychange` / `blur`).
   */
  setForeground(visible: boolean): void {
    this.foreground = visible;
    if (!visible) {
      this.activeRunAbort?.abort();
      this.activeRunAbort = null;
      if (this.activeMount) {
        this.setState("paused_hidden", "document_hidden");
      }
      return;
    }
    if (this.activeMount && this.state === "paused_hidden") {
      if (this.now() - this.lastUserInputAtMs < this.cooldownMs) {
        this.setState("paused_user_input", "user_input_cooldown");
      } else {
        this.setState("armed", "foreground_restored");
      }
    }
  }

  resumeIfIdle(): boolean {
    if (!this.activeMount || !this.foreground) return false;
    if (this.now() - this.lastUserInputAtMs < this.cooldownMs) return false;
    this.setState("armed", "idle_resumed");
    return true;
  }

  async runSameFrameDiagnostic(input: DiagnosticCaptureRunInput): Promise<DiagnosticRunOutcome> {
    if (!this.activeMount || !this.activeOrigin || this.state === "disabled") {
      return { status: "skipped_disabled", reason: "diagnostic_hook_disabled", frames: [], receipt: null };
    }
    if (!this.foreground) {
      this.setState("paused_hidden", "document_hidden");
      return { status: "paused_hidden", reason: "document_hidden", frames: [], receipt: null };
    }
    if (this.now() - this.lastUserInputAtMs < this.cooldownMs) {
      this.setState("paused_user_input", "user_input_priority");
      return { status: "paused_user_input", reason: "user_input_priority", frames: [], receipt: null };
    }
    if (Date.parse(this.activeMount.expiresAt) <= this.now()) {
      this.disarm("preview_grant_expired");
      return { status: "expired", reason: "preview_grant_expired", frames: [], receipt: null };
    }

    const mount = this.activeMount;
    const runController = new AbortController();
    this.activeRunAbort = runController;
    this.setState("capturing");

    const phases = input.phases ?? (["before", "peak", "after", "no_input"] as const);
    const frames: StudioFrameCapture[] = [];
    const uploadedDigests: string[] = [];

    try {
      const hitTest = input.runDomHitTest();
      for (const phase of phases) {
        if (runController.signal.aborted || !this.foreground) {
          const pausedStatus = !this.foreground ? "paused_hidden" : "paused_user_input";
          return { status: pausedStatus, reason: "yielded_during_capture", frames, receipt: null };
        }
        const captured = input.captureSameFrame(phase);
        if (!captured || captured.source !== "same_render_frame" || captured.bytes.byteLength === 0) {
          continue;
        }
        const frameDigest = await sha256Hex(captured.bytes);
        if (runController.signal.aborted || !this.foreground) {
          const pausedStatus = !this.foreground ? "paused_hidden" : "paused_user_input";
          return { status: pausedStatus, reason: "yielded_after_hash", frames, receipt: null };
        }
        const frameMeta = StudioFrameCaptureSchema.parse({
          authority: "device_diagnostic",
          jobId: mount.jobId,
          revision: mount.revision,
          buildId: mount.buildId,
          artifactDigest: mount.artifactDigest,
          mountId: mount.mountId,
          generation: mount.generation,
          viewport: input.viewport,
          seed: input.seed,
          actionId: input.actionId,
          phase: captured.phase,
          tick: captured.tick,
          atMs: captured.atMs,
          frameDigest,
          source: "same_render_frame",
        });
        await this.options.transport.capture(frameMeta, captured.bytes, runController.signal);
        frames.push(frameMeta);
        uploadedDigests.push(frameDigest);
      }

      if (runController.signal.aborted || !this.foreground) {
        const pausedStatus = !this.foreground ? "paused_hidden" : "paused_user_input";
        return { status: pausedStatus, reason: "yielded_before_receipt", frames, receipt: null };
      }

      const hitTarget = hitTest.hitTarget && hitTest.inSafeArea;
      const observed =
        this.foreground &&
        input.inputObserved &&
        hitTarget &&
        uploadedDigests.length > 0;

      const receipt = StudioDiagnosticReceiptSchema.parse({
        authority: "device_diagnostic",
        jobId: mount.jobId,
        revision: mount.revision,
        buildId: mount.buildId,
        artifactDigest: mount.artifactDigest,
        mountId: mount.mountId,
        generation: mount.generation,
        viewport: input.viewport,
        seed: input.seed,
        actionId: input.actionId,
        inputObserved: input.inputObserved,
        hitTarget,
        audible: this.foreground ? input.audible : false,
        foreground: this.foreground,
        frameDigests: uploadedDigests,
        result: observed ? "observed" : "inconclusive",
      });

      await this.options.transport.diagnose(receipt, runController.signal);
      if (this.activeRunAbort === runController) {
        this.activeRunAbort = null;
        this.setState("armed");
      }
      return {
        status: observed ? "uploaded" : "inconclusive",
        frames,
        receipt,
      };
    } catch (error) {
      if (runController.signal.aborted) {
        const pausedStatus = !this.foreground ? "paused_hidden" : "paused_user_input";
        return { status: pausedStatus, reason: "aborted_by_priority_yield", frames, receipt: null };
      }
      if (this.activeRunAbort === runController) {
        this.activeRunAbort = null;
        this.setState("armed");
      }
      throw error;
    }
  }
}
