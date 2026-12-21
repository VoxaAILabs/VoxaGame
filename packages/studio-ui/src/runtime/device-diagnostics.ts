import {
  FRAME_LIMIT, FrameSampleSchema, DeviceFrameSchema, type FrameSample, type DeviceFrame,
  PlayMountConfigSchema, type CloudOriginConfigInput, type PlayMountConfig, type StudioPreviewOriginPolicy,
} from "@pressmake/cloud-contract";
import { PlayIdSchema } from "@pressmake/protocol/play";
import {
  MAX_RUNTIME_FAULTS, PrivatePreviewIdentitySchema, RuntimeFaultSchema, runtimeFaultKey, samePreviewIdentity,
  type RuntimeFault, StudioDiagnosticReceiptSchema,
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
  readonly projectId?: string;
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
  // The copy callback must run inside the child's render pass. Encoding,
  // hashing and binary transport are serialized and can be cancelled later.
  static frameQueue(binding: Pick<DeviceFrame, "mountId" | "generation" | "artifactDigest" | "buildId" |
    "projectId" | "jobId" | "revision">, options: {
    active(): boolean;
    encode(sample: FrameSample, pixels: Uint8ClampedArray, signal: AbortSignal): Promise<Uint8Array>;
    upload(frame: DeviceFrame, png: Uint8Array, signal: AbortSignal): Promise<void>;
  }) {
    const abort = new AbortController();
    const {signal} = abort;
    const seen = new Set<FrameSample["phase"]>();
    const active = () => !signal.aborted && options.active();
    let tail = Promise.resolve();
    return {
      cancel: () => abort.abort(),
      drain: () => tail,
      copy(raw: unknown, copyPixels: () => Uint8ClampedArray) {
        const parsed = FrameSampleSchema.safeParse(raw);
        if (!parsed.success || !active() || seen.has(parsed.data.phase)) return false;
        const sample = parsed.data;
        const {width, height, ...data} = sample;
        const pixels = copyPixels();
        if (!(pixels instanceof Uint8ClampedArray) || pixels.byteLength !== width * height * 4) return false;
        // Take ownership before the renderer or the next frame can mutate it.
        const snapshot = pixels.slice();
        seen.add(data.phase);
        tail = tail.then(async () => {
          if (!active()) return;
          const png = await options.encode(sample, snapshot, signal);
          if (!active() || !png.length || png.length > FRAME_LIMIT) return;
          const {buildId, artifactDigest, generation, mountId, projectId, jobId, revision} = binding;
          const frame = DeviceFrameSchema.parse({buildId, artifactDigest, generation, mountId, projectId, jobId, revision, ...data, authority: "device_diagnostic",
            source: "same_render_frame", viewport: {width, height}, frameDigest: await sha256Hex(png)});
          if (active()) await options.upload(frame, png, signal);
        }).catch(() => abort.abort());
        return true;
      },
    };
  }

  private state: DiagnosticHookState = "disabled";
  private activeMount: AuthorizedPreviewMount | null = null;
  private readonly generations = new Map<string, {generation: number; expiresMs: number}>();
  private readonly faults = new Set<string>();
  private faultSeq = 0;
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

  private expireIfNeeded(): void {
    if (this.activeMount && Date.parse(this.activeMount.expiresAt) <= this.now()) {
      this.disarm("preview_grant_expired");
    }
  }

  getState(): DiagnosticHookState {
    this.expireIfNeeded();
    return this.state;
  }

  getAuthorizedOrigin(): string | null {
    this.expireIfNeeded();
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
    const now = this.now();
    for (const [key, value] of this.generations) {
      if (value.expiresMs <= now) this.generations.delete(key);
    }
    const previous = this.generations.get(mount.mountId);
    if (previous !== undefined && mount.generation <= previous.generation) {
      return {enabled: false, reason: "stale_generation"};
    }
    this.disarm("reauthorizing");
    if (mount.mountConfig?.identity && "releaseId" in mount.mountConfig.identity) {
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
      mountIdentity: mount,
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

    if (originCheck.kind === "cloud_private_preview") {
      const config = PlayMountConfigSchema.safeParse(mount.mountConfig);
      const identity = config.success && PrivatePreviewIdentitySchema.safeParse(config.data.identity);
      if (!identity || !identity.success || !samePreviewIdentity(mount, identity.data) ||
          !PlayIdSchema.safeParse(mount.jobId).success ||
          (mount.projectId !== undefined && !PlayIdSchema.safeParse(mount.projectId).success) ||
          !Number.isSafeInteger(mount.revision) || mount.revision < 1) {
        return {enabled: false, reason: "private_identity_mismatch"};
      }
    }
    this.generations.set(mount.mountId, {generation: mount.generation, expiresMs});
    this.activeMount = {...mount};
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

  acceptRuntimeFault(input: unknown): RuntimeFault | null {
    this.expireIfNeeded();
    const mount = this.activeMount;
    if (!mount?.projectId || this.options.transport.mode !== "cloud" || !this.activeOrigin ||
        !mount.previewUrl.startsWith(this.activeOrigin + "/mount_") ||
        this.faults.size >= MAX_RUNTIME_FAULTS) return null;
    const parsed = RuntimeFaultSchema.safeParse(input);
    if (!parsed.success) return null;
    const fault = parsed.data;
    if (fault.seq <= this.faultSeq || !samePreviewIdentity(mount, fault) || fault.projectId !== mount.projectId ||
        fault.revision !== mount.revision || fault.jobId !== mount.jobId) return null;
    this.faultSeq = fault.seq;
    const key = runtimeFaultKey(fault);
    if (this.faults.has(key)) return null;
    this.faults.add(key);
    return fault;
  }

  disarm(reason = "disarmed"): void {
    this.faultSeq = 0;
    this.faults.clear();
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
    this.expireIfNeeded();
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
    this.activeRunAbort?.abort();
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
        if (!captured || captured.phase !== phase || captured.source !== "same_render_frame" ||
            captured.bytes.byteLength === 0 || captured.bytes.byteLength > 2 * 1024 * 1024) {
          continue;
        }
        const bytes = captured.bytes.slice();
        const frameDigest = await sha256Hex(bytes);
        if (Date.parse(mount.expiresAt) <= this.now() && this.activeMount === mount) {
          this.disarm("preview_grant_expired");
          return {status: "expired", frames, receipt: null};
        }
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
        await this.options.transport.capture(frameMeta, bytes, runController.signal);
        frames.push(frameMeta);
        uploadedDigests.push(frameDigest);
      }

      if (runController.signal.aborted || !this.foreground) {
        const pausedStatus = !this.foreground ? "paused_hidden" : "paused_user_input";
        return { status: pausedStatus, reason: "yielded_before_receipt", frames, receipt: null };
      }

      if (Date.parse(mount.expiresAt) <= this.now()) {
        this.disarm("preview_grant_expired");
        return {status: "expired", frames, receipt: null};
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
      if (runController.signal.aborted || this.activeMount !== mount || Date.parse(mount.expiresAt) <= this.now()) {
        if (this.activeRunAbort === runController) this.disarm("preview_grant_expired");
        return {status: "inconclusive", frames, receipt: null};
      }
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
