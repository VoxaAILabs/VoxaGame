import type { PlatformPlan, PublishTarget } from "@pressmake/protocol";
import type { CloudPublishTargetInfo } from "../cloud-publish/cloud-publish-panel.js";
import type {
  PlatformPublishRequest, PlatformPublishResult, PressMakeDesktopBridge, PublishCapabilities, PublishFailure, PublishSettings,
} from "../types.js";

type Source = CloudPublishTargetInfo | null;
type Action = PlatformPublishRequest["action"];
type Request = PlatformPublishRequest;
type Binding = Pick<Request, "projectId" | "projectSessionId" | "revision" | "casVersion" | "artifactDigestHex" | "target">;

function binding(source: Source, target: PublishTarget): Binding | undefined {
  if (!source?.revision || source.casVersion === undefined || !source.artifactDigestHex?.match(/^[0-9a-f]{64}$/)) return;
  const { projectId, projectSessionId, revision, casVersion, artifactDigestHex } = source;
  return { projectId, projectSessionId, revision, casVersion, artifactDigestHex, target };
}

function identity(source: Source) {
  return JSON.stringify([source?.projectId, source?.projectSessionId, source?.revision, source?.casVersion,
    source?.artifactDigestHex, source?.abSide]);
}

export class PublishState {
  target: PublishTarget = "taptap-h5";
  plan: PlatformPlan | undefined;
  receipt: Extract<PlatformPublishResult, { action: "export" }> | undefined;
  capabilities: PublishCapabilities | undefined;
  config: PublishSettings = {};
  error: PublishFailure | undefined;
  message: "upload" | "preview" | "openTool" | undefined;
  busy: Action | undefined;
  private revisionKey = "";
  private generation = 0;
  private request: Request | undefined;

  constructor(
    readonly source: () => Source,
    private readonly send: NonNullable<PressMakeDesktopBridge["platformPublish"]>,
    private readonly update: () => void,
  ) {}

  private reset() {
    this.cancel(false);
    this.plan = this.receipt = this.capabilities = this.error = this.message = undefined;
    this.config = {};
  }

  close() {
    this.reset();
    this.revisionKey = "";
  }

  sync() {
    if (this.revisionKey && this.revisionKey !== identity(this.source())) {
      this.reset();
      this.revisionKey = identity(this.source());
      this.error = "STALE_TARGET";
      this.update();
    }
  }

  cancel(render = true) {
    ++this.generation;
    const previous = this.request;
    this.busy = this.request = undefined;
    if (previous) {
      const { projectId, projectSessionId, revision, casVersion, artifactDigestHex, target, idempotencyKey } = previous;
      void this.send({ projectId, projectSessionId, revision, casVersion, artifactDigestHex, target,
        idempotencyKey, action: "cancel" }).catch(() => {});
    }
    if (render) this.update();
  }

  select(target: PublishTarget) {
    this.reset();
    this.target = target;
    this.revisionKey = identity(this.source());
    return this.run("inspect");
  }

  async run(action: Exclude<Action, "cancel">, config?: PublishSettings, option?: "download" | "pick") {
    this.sync();
    if (this.busy || (this.error === "STALE_TARGET" && action !== "inspect")) return;
    const bound = binding(this.source(), this.target);
    if (!bound) {
      this.error = "SEAL_REQUIRED";
      return this.update();
    }
    const base = { ...bound, idempotencyKey: crypto.randomUUID() };
    let request: Request;
    switch (action) {
      case "inspect": request = { ...base, action }; break;
      case "export":
        if (this.plan?.readiness !== "exportable" || this.receipt) return;
        request = { ...base, action, planId: this.plan.planId };
        break;
      case "saveConfig": request = { ...base, action, config: config ?? {} }; break;
      case "portal": request = { ...base, action, page: option === "download" ? "download" : "developer" }; break;
      case "openTool":
        if (!this.receipt || (!this.capabilities?.openTool && option !== "pick")) return;
        request = { ...base, action, receiptId: this.receipt.receiptId, ...(option === "pick" ? { pick: true } : {}) };
        break;
      default:
        if (!this.receipt || (action !== "reveal" && !this.capabilities?.[action])) return;
        request = { ...base, action, receiptId: this.receipt.receiptId };
    }
    const gen = ++this.generation;
    this.request = request;
    this.busy = action;
    this.error = this.message = undefined;
    this.update();
    const response = await this.send(request).catch(() => ({ ok: false, code: "TOOL_FAILED" } as const));
    if (gen !== this.generation) return;
    this.sync();
    if (gen !== this.generation) return;
    this.request = this.busy = undefined;
    if (!response.ok) {
      if (response.code === "STALE_TARGET") this.reset();
      if (response.code !== "CANCELLED") this.error = response.code;
    } else if (response.action !== action || ("plan" in response &&
        (Object.keys(bound) as (keyof Binding)[]).some(key => response.plan[key] !== bound[key])) ||
        (response.action === "export" && response.plan.planId !== this.plan?.planId)) {
      this.reset();
      this.error = "STALE_TARGET";
    } else if ("plan" in response) {
      this.plan = response.plan;
      this.capabilities = response.capabilities;
      if (response.action === "export") this.receipt = response;
      else {
        this.config = response.config;
        this.receipt = undefined;
      }
    } else if (action === "upload" || action === "preview" || action === "openTool") {
      this.message = action;
    }
    this.update();
  }
}
