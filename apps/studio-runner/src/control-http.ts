import { sha256Hex } from "@pressmake/protocol/node";
import {
  CompleteRenewalSchema,
  PlayRenewalLeaseSchema,
  PlayRenewalClaimSchema,
  ReadRenewalArtifactSchema,
  type PlayRenewalSupervisor,
  StudioCheckTargetSchema,
  type StudioCheckTarget,
  type CheckTarget,
  StudioJobSchema,
  StudioErrorCodeSchema,
  type SourceManifest,
  type StudioJob,
  type StudioProject, type ReviewTask,
} from "@pressmake/cloud-contract";
import type { StudioStart } from "@pressmake/protocol/studio";
import type {
  AuthorControl,
  AuthorLease,
  AuthorPolicy,
  Checkpoint,
  Commit,
  Fence,
  Resume,
} from "./author/control.js";
import type { BuildDiagnosticDetail } from "./build/types.js";
import type { CheckSummary } from "./check/contract.js";

type Completion = (
  | { buildId: string; checkId?: string; ruleDeclared?: boolean }
  | { errorCode: string; diagnostic?: BuildDiagnosticDetail }
) & { checks?: CheckSummary[] };

export interface PulledJob {
  checkScope?: import("@pressmake/cloud-contract").StudioCheckScope;
  job: StudioJob;
  project: StudioProject;
  command: {
    change?: Omit<NonNullable<AuthorLease["edit"]>, "commandId"> | { kind: "check" };
    checkTarget?: CheckTarget;
  };
  start: StudioStart;
  priorEdits?: NonNullable<AuthorLease["priorEdits"]>;
  deviceChecks?: NonNullable<AuthorLease["deviceChecks"]>;
  ruleChecks?: NonNullable<AuthorLease["ruleChecks"]>;
  source: SourceManifest;
  sourceManifestDigest: string;
  checkpoint: Checkpoint | null;
  resume?: Resume;
  checkTarget?: StudioCheckTarget;
  stagedPreview?: {revision: number; sourceManifestDigest: string};
  review?: { task: ReviewTask; pair: import("./author/quality.js").ReviewPair; edit?: string; modelChoice?: StudioStart["modelChoice"] };
}

export class ControlHttp {
  readonly #url: string;
  readonly #token: string;
  constructor(
    origin: string,
    token: string,
    private readonly send: typeof fetch = fetch,
  ) {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin || token.length < 32) throw Error("INVALID_SUPERVISOR");
    this.#url = origin + "/api/v1/studio/supervisor/";
    this.#token = token;
  }
  async call<T>(action: string, data: unknown, signal: AbortSignal): Promise<T> {
    const response = await this.send(this.#url + action, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
      headers: { "content-type": "application/json", authorization: "Bearer " + this.#token },
      body: JSON.stringify(data),
    });
    if (!response.ok) {
      // Only schema-defined error codes leave the transport. A permanent
      // policy or budget refusal must release the writer instead of looping.
      const payload = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
      const code = StudioErrorCodeSchema.safeParse(payload?.error?.code);
      throw Error(code.success ? code.data : "CONTROL_" + response.status);
    }
    if (["read", "mediaPart", "reviewFrame", "readRenewalArtifact", "readOfficialArtifact"].includes(action))
      return new Uint8Array(await response.arrayBuffer()) as T;
    const result = (await response.json()) as { ok: boolean; data: T };
    if (!result.ok) throw Error("CONTROL_UNAVAILABLE");
    return result.data;
  }
  reconcile(
    operationId: string,
    requestDigest: string,
    outcome: { actual: number; receiptDigest: string } | { refund: true; receiptDigest: string },
    signal: AbortSignal,
    reply?: unknown,
  ) {
    return this.call("reconcile", { operationId, requestDigest, outcome, reply }, signal);
  }
  claim(signal: AbortSignal) {
    return this.call<PulledJob | null>("claim", {moments: true}, signal);
  }
  claimNext(signal: AbortSignal, staticCapable = false) {
    return this.call<PulledJob | {renewalDue: true} | null>("claim", {includeRenewal: true, moments: true, ...(staticCapable ? {staticCapable} : {})}, signal);
  }
  renewals(signal: AbortSignal): PlayRenewalSupervisor {
    return {
      claimRenewal: async () => PlayRenewalClaimSchema.nullable().parse(await this.call("claimRenewal", {}, signal)),
      heartbeatRenewal: async lease =>
        PlayRenewalLeaseSchema.parse(await this.call("heartbeatRenewal", PlayRenewalLeaseSchema.parse(lease), signal)),
      readRenewalArtifact: async input => {
        const bytes = await this.call<Uint8Array>("readRenewalArtifact", ReadRenewalArtifactSchema.parse(input), signal);
        if (sha256Hex(bytes) !== input.digest) throw Error("ARTIFACT_MISMATCH");
        return bytes;
      },
      completeRenewal: input => this.call("completeRenewal", CompleteRenewalSchema.parse(input), signal),
    };
  }
}

export class HttpAuthorControl implements AuthorControl {
  #claimed = false;
  // Private to one author lease. Keep only immutable bytes from its current
  // manifest so a matching preview and formal build need one source transfer.
  readonly #sourceBytes = new Map<string, Uint8Array>();
  #retainedBytes = 0;
  readonly lease;
  attachment?: { hash: string; bytes: Uint8Array };
  manifest: SourceManifest;
  constructor(
    readonly http: ControlHttp,
    readonly work: PulledJob,
    readonly policy: AuthorPolicy,
  ) {
    const { jobId, generation, leaseOwner } = StudioJobSchema.parse(work.job);
    this.lease = { jobId, generation, leaseOwner };
    this.manifest = work.checkpoint?.manifest ?? work.source;
  }
  rpc<T>(action: string, payload: object, signal: AbortSignal) {
    return this.http.call<T>(action, { ...payload, lease: this.lease }, signal);
  }
  complete(payload: Completion, signal: AbortSignal) {
    return this.rpc("complete", payload, signal);
  }
  checkTarget() {
    const parsed = StudioCheckTargetSchema.safeParse(this.work.checkTarget);
    if (!["check", "publish"].includes(this.work.job.kind) || !parsed.success) throw Error("CHECK_REQUIRED");
    return parsed.data;
  }
  async claim(signal: AbortSignal): Promise<AuthorLease | null> {
    if (this.#claimed || this.work.job.kind !== "author") return null;
    this.#claimed = true;
    const { job, project, start, command, source, sourceManifestDigest, checkpoint, resume } = this.work;
    const origin =
      start.kind === "remix"
        ? { ...start, authorized: true, editableDigest: project.source!.manifestDigest }
        : start;
    const change = command.change && "prompt" in command.change ? command.change : undefined;
    return {
      job,
      project,
      start,
      ...(this.work.priorEdits?.length ? { priorEdits: this.work.priorEdits } : {}),
      ...(this.work.deviceChecks?.length ? { deviceChecks: this.work.deviceChecks } : {}),
      ...(this.work.ruleChecks?.length ? { ruleChecks: this.work.ruleChecks } : {}),
      origin,
      source,
      sourceManifestDigest,
      policy: this.policy,
      signal,
      ...(change
        ? {
            edit: {
              commandId: job.commandId,
              prompt: change.prompt,
              ...(change.moment ? { moment: change.moment } : {}),
              ...(change.modelChoice ? { modelChoice: change.modelChoice } : {}),
            },
          }
        : {}),
      ...(checkpoint ? { checkpoint } : {}),
      ...(resume ? { resume } : {}),
    };
  }
  current(_fence: Fence, signal: AbortSignal) {
    return this.rpc<StudioJob>("heartbeat", {}, signal);
  }
  async read(digest: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.attachment?.hash === digest) return this.attachment.bytes;
    const cached = this.#sourceBytes.get(digest);
    if (cached) return cached.slice();
    const bytes = await this.rpc<Uint8Array>("read", { digest }, signal);
    signal.throwIfAborted();
    if (sha256Hex(bytes) !== digest) throw Error("INVALID_SOURCE");
    if (this.work.job.kind === "author" && !this.#sourceBytes.has(digest) &&
        this.#retainedBytes + bytes.byteLength <= this.policy.source.maxBytes &&
        this.manifest.files.some(file => file.digest === digest)) {
      this.#sourceBytes.set(digest, new Uint8Array(bytes));
      this.#retainedBytes += bytes.byteLength;
    }
    return bytes;
  }
  async put(bytes: Uint8Array, signal: AbortSignal) {
    const digest = sha256Hex(bytes);
    return this.rpc<string>("put", { digest, bytes: Buffer.from(bytes).toString("base64") }, signal);
  }
  access() {
    return {
      read: async (digest: string, signal: AbortSignal) => ({
        kind: "file" as const,
        bytes: await this.read(digest, signal),
      }),
    };
  }
  async preview() {
    return "unmounted" as const;
  }
  async commit(fence: Fence, update: Commit, signal: AbortSignal) {
    if (update.change?.blob) await this.put(update.change.blob.bytes, signal);
    const { change: _, ...data } = update;
    const saved = await this.rpc<boolean>(
      "author",
      { expectedCheckpoint: fence.expectedCheckpoint, update: data },
      signal,
    );
    if (saved) {
      this.manifest = update.checkpoint.manifest;
      const previous = update.change?.previous;
      if (previous && !this.manifest.files.some(file => file.digest === previous)) {
        this.#retainedBytes -= this.#sourceBytes.get(previous)?.byteLength ?? 0;
        this.#sourceBytes.delete(previous);
      }
    }
    return saved;
  }
}
