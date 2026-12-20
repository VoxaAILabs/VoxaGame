import { z } from "zod";
import {
  ModelRouteRequestSchema, StudioJobSchema, StudioProjectSchema, StudioRevisionSchema, scanTextForSecrets,
  isAllowedContentTypeForPath,
  type ModelRouteRequest, type SourceManifest, type StudioRevision,
} from "@pressmake/cloud-contract";
import { canonicalJson } from "@pressmake/protocol";
import { inspectGlbBufferAsync, probeImageBytes } from "@pressmake/core";
import { probeAudioAsset } from "@pressmake/protocol/node";
import { PlayDigestSchema, PlayIdSchema } from "@pressmake/protocol/play";
import { StudioModelChoiceSchema, StudioStartSchema } from "@pressmake/protocol/studio";
import type { IsolatedLauncher } from "../launcher.js";
import { AuthorVfs, EditRejected, type Change } from "./vfs.js";
import { digest, instructions, type MediaTool } from "./tools.js";
import { animationPlan } from "./media.js";
import { authorCapabilities, TextResultSchema, type MediaInput, type TextInput, type TextResult, type Operation } from "./router.js";
import { reviewCandidate, type PlaytestTarget } from "./quality.js";
import type { AuthorLease, AuthorRuntime, Checkpoint, Commit, Fence, Phase, Resume, Submission } from "./control.js";

function verifyLease(lease: AuthorLease) {
  const project = StudioProjectSchema.parse(lease.project);
  const job = StudioJobSchema.parse(lease.job);
  const start = StudioStartSchema.parse(lease.start);
  const { source, policy, origin } = lease;
  const edit = lease.edit && z.object({ commandId: PlayIdSchema, prompt: z.string().min(1).max(128_000),
    modelChoice: StudioModelChoiceSchema.optional() }).strict().parse(lease.edit);
  if (job.cancelledAt || job.status === "cancelled") throw Error("CANCELLED");
  if (job.status !== "running" || job.kind !== "author" || job.projectId !== project.projectId || job.userId !== project.ownerId ||
    (edit ?? start).commandId !== job.commandId || !job.leaseOwner || project.writerJobId !== job.jobId ||
    job.generation !== project.generation || !job.generation) throw Error("STALE_LEASE");
  if ((project.currentRevision ?? 0) !== job.baseRevision) throw Error("REVISION_CONFLICT");
  if (source.engine !== project.engine || digest(source) !== lease.sourceManifestDigest || start.kind !== origin.kind ||
    (start.kind === "blank" && start.engine !== source.engine) ||
    (start.kind === "template" && (origin.kind !== "template" ||
      start.templateId !== origin.templateId || start.templateVersion !== origin.templateVersion))) throw Error("INVALID_SOURCE");
  if (start.kind === "remix") {
    if (origin.kind !== "remix" || origin.authorized !== true || start.releaseId !== origin.releaseId ||
      start.expectedManifestDigest !== origin.expectedManifestDigest || project.source?.releaseId !== start.releaseId ||
      project.source.manifestDigest !== (origin.editableDigest ?? start.expectedManifestDigest)) throw Error("REMIX_REVOKED");
  } else if (project.source !== null) throw Error("PROJECT_FORBIDDEN");
  if (scanTextForSecrets(JSON.stringify([start, edit])).length) throw Error("INVALID_SOURCE");
  PlayDigestSchema.parse(policy.toolchainDigest);
  const identity = digest([job.projectId, job.userId, job.jobId, job.commandId, job.baseRevision, job.payloadDigest,
    start, edit ?? null, lease.sourceManifestDigest, project.bestRevision, policy]);
  if (job.checkpointDigest === null ? lease.checkpoint !== undefined : (!lease.checkpoint ||
    lease.checkpoint.version !== 1 || lease.checkpoint.identity !== identity ||
    digest(lease.checkpoint) !== job.checkpointDigest)) throw Error("OPERATION_CONFLICT");
  const fence: Fence = { projectId: job.projectId, userId: job.userId, jobId: job.jobId,
    baseRevision: job.baseRevision, generation: job.generation, leaseOwner: job.leaseOwner,
    expectedCheckpoint: job.checkpointDigest };
  const initial: Checkpoint = { version: 1, identity, step: 0, manifest: source,
    history: [], decisions: [], phase: { stage: "editing" } };
  return { fence, start, edit, job, project, checkpoint: structuredClone(lease.checkpoint ?? initial) };
}

function mediaInput(tool: MediaTool, vfs: AuthorVfs): MediaInput {
  const { media } = tool;
  vfs.mediaTarget(tool.path, tool.parentRevision, media);
  if (media.kind === "animation") animationPlan(media);
  const path = "reference" in media ? media.reference : "source" in media ? media.source : undefined;
  if (!path) return { tool };
  const file = vfs.manifest().files.find(f => f.path === path);
  if (!file || file.usage !== ("source" in media ? "model" : "image")) throw Error("INVALID_SOURCE");
  return { tool, referenceDigest: file.digest };
}

function attachedAsset(vfs: AuthorVfs, input: MediaInput, receipt: Extract<Resume, { kind: "media" }>): Change {
  const { path, media, parentRevision } = input.tool;
  const usage = vfs.mediaTarget(path, parentRevision, media);
  if (receipt.bytes <= 0 || (usage === "model" && (!Number.isSafeInteger(receipt.triangles) ||
    !receipt.triangles || receipt.triangles <= 0 ||
    ("triangles" in media && receipt.triangles > media.triangles) ||
    (media.kind !== "model3d" && receipt.rigged !== true) ||
    (media.kind === "animation" && media.actions.some(a => !receipt.clips?.[a.slot]))))) throw Error("INVALID_SOURCE");
  return { path, previous: null, file: { path, usage, bytes: receipt.bytes, digest: receipt.digest } };
}

function revision(manifest: SourceManifest, lease: AuthorLease, createdAt: string): StudioRevision {
  const { job, project, start } = lease;
  return StudioRevisionSchema.parse({
    projectId: job.projectId, jobId: job.jobId, revision: project.revisionCount + 1,
    parentRevision: job.baseRevision || null, createdAt, briefDigest: digest(start.prompt),
    constraintsDigest: digest(start.constraints), sourceManifestDigest: digest(manifest),
    assetManifestDigest: digest(manifest.files.filter(f => ["image", "model", "font", "audio"].includes(f.usage))),
    configDigest: digest(manifest.files.filter(f => f.usage === "config")),
  });
}

async function verifyAsset(change: Change, receipt: Extract<Resume, { kind: "media" }>, bytes: Uint8Array, signal: AbortSignal) {
  const { usage, path } = change.file!;
  if (usage === "model") {
    const maxTriangles = Math.min(300_000, receipt.triangles!);
    const glb = await inspectGlbBufferAsync(bytes, { strictGeometry: { maxTriangles, maxVertices: maxTriangles * 3 }, signal });
    if (!glb.valid || !glb.selfContained || glb.geometryVerified === false || glb.triangleCount !== receipt.triangles ||
      (receipt.rigged && (!glb.hasSkinningAttributes || glb.invalidSkinningAttributes || !glb.jointCount)) ||
      (receipt.clips && (glb.playableAnimationCount ?? 0) < new Set(Object.values(receipt.clips)).size)) {
      throw Error("INVALID_SOURCE");
    }
    return;
  }
  const type = usage === "image" ? probeImageBytes(bytes).mediaType : probeAudioAsset(Buffer.from(bytes))?.mediaType;
  if (!type || !isAllowedContentTypeForPath(path, type)) throw Error("INVALID_SOURCE");
}

function changedSource(root: SourceManifest, manifest: SourceManifest) {
  const sources = (m: SourceManifest) => m.files.filter(f => ["code", "config", "data"].includes(f.usage))
    .map(f => [f.path, f.digest]).sort();
  return digest(sources(root)) !== digest(sources(manifest));
}

export async function runAuthorLease(launcher: IsolatedLauncher, runtime: AuthorRuntime, lease: AuthorLease): Promise<Phase> {
  const { start, edit, job, project, fence, checkpoint } = verifyLease(lease);
  const { control, router } = runtime;
  const { policy } = lease;
  const signal = AbortSignal.any([runtime.signal, lease.signal]);
  const now = runtime.now ?? (() => new Date());
  const guard = async () => {
    signal.throwIfAborted();
    const current = StudioJobSchema.parse(await control.current({ ...fence }, signal));
    signal.throwIfAborted();
    if (current.cancelledAt || current.status === "cancelled") throw Error("CANCELLED");
    if (current.kind !== "author" || current.status !== "running" || current.jobId !== fence.jobId ||
      current.projectId !== fence.projectId || current.userId !== fence.userId ||
      current.commandId !== job.commandId || current.payloadDigest !== job.payloadDigest ||
      current.leaseOwner !== fence.leaseOwner || current.generation !== fence.generation ||
      current.baseRevision !== fence.baseRevision || current.checkpointDigest !== fence.expectedCheckpoint ||
      !current.leaseExpiresAt || Date.parse(current.leaseExpiresAt) <= now().getTime()) throw Error("STALE_LEASE");
  };
  const save = async (phase: Phase, extra: Omit<Commit, "checkpoint" | "checkpointDigest" | "status"> = {}) => {
    await guard();
    checkpoint.phase = phase;
    checkpoint.step++;
    const checkpointDigest = digest(checkpoint);
    const status = phase.stage === "done" ? "succeeded" :
      phase.stage.startsWith("waiting_") || phase.stage === "pending_reconciliation" ? "waiting" : "running";
    if (!await control.commit({ ...fence }, {
      ...extra, status, checkpointDigest, checkpoint: structuredClone(checkpoint),
    }, signal)) throw Error("STALE_LEASE");
    fence.expectedCheckpoint = checkpointDigest;
    return phase;
  };
  const record = (tool: string, result: unknown) => {
    if (scanTextForSecrets(JSON.stringify(result)).length) throw Error("INVALID_SOURCE");
    checkpoint.history.push({ tool, result });
    checkpoint.history = checkpoint.history.slice(-16);
  };
  const prompt = (): TextInput => ({ prompt: canonicalJson({
    start, edit: edit ?? null, decisions: checkpoint.decisions, parentRevision: job.baseRevision,
    engine: checkpoint.manifest.engine, recent: checkpoint.history,
    availableMedia: policy.allowExternalAssets ? Object.keys(policy.media) : [],
    tuningFiles: policy.source.tuningFiles,
  }) });
  const prepare = async (input: TextInput | MediaInput): Promise<Operation> => {
    const media = "tool" in input ? input.tool.media : undefined;
    const routePolicy = media ? policy.media[media.kind] : policy.text;
    if (!routePolicy || (media && !policy.allowExternalAssets)) throw Error("ROUTE_UNAVAILABLE");
    const request: ModelRouteRequest = ModelRouteRequestSchema.parse({
      jobId: job.jobId, projectId: project.projectId, requestDigest: digest(input),
      operationId: digest([project.projectId, job.jobId, checkpoint.step, media?.kind ?? "text"]),
      permittedProviders: policy.permittedProviders, allowExternalAssets: policy.allowExternalAssets,
      required: media ? [media.kind, "metering"] : authorCapabilities,
      contextTokens: media ? Buffer.byteLength(canonicalJson(media)) :
        Buffer.byteLength(prompt().prompt) + Buffer.byteLength(instructions) + 2048,
      billingUnit: routePolicy.billingUnit, budget: routePolicy.budget,
      choice: media ? routePolicy.choice : edit?.modelChoice ?? start.modelChoice ?? routePolicy.choice,
    });
    if (request.choice.mode === "auto" && (edit?.modelChoice ?? start.modelChoice)?.mode !== "auto") {
      throw Error("ROUTE_UNAVAILABLE");
    }
    const route = await router.resolve(request, signal);
    const caps = router.capabilities().find(a => a.provider === route.provider && a.model === route.model)!;
    if (caps.requiresReferenceImage && !("referenceDigest" in input && input.referenceDigest)) throw Error("ROUTE_UNAVAILABLE");
    return { request, route };
  };
  const submit = async (submission: Submission) => {
    await save({ stage: "submitted", submission }, { reserve: submission.operation });
    await guard();
    let result: TextResult | { externalJobId: string };
    try {
      result = submission.kind === "text" ? await router.text(submission.operation, prompt(), signal)
        : await router.submit(submission.operation, submission.input, signal);
    } catch {
      return save({ stage: "pending_reconciliation", submission });
    }
    return acknowledge(submission, result);
  };
  const acknowledge = (submission: Submission, result: TextResult | { externalJobId: string }) => {
    const { operation } = submission;
    if (submission.kind === "media" && "externalJobId" in result) {
      return save({ stage: "waiting_media", operation, input: submission.input,
        externalJobId: PlayIdSchema.parse(result.externalJobId) });
    }
    if (submission.kind !== "text") throw Error("OPERATION_CONFLICT");
    const reply = TextResultSchema.parse(result);
    return save({ stage: "reply", reply }, { settle: { operation, usage: reply.usage, receiptDigest: digest(reply) } });
  };
  let resume = lease.resume;
  await guard();
  for (;;) {
    signal.throwIfAborted();
    const phase = checkpoint.phase;
    const vfs = new AuthorVfs(checkpoint.manifest, job.baseRevision, policy.source, control.access({ ...fence }));
    switch (phase.stage) {
      case "editing": {
        const result = await submit({ kind: "text", operation: await prepare(prompt()) });
        if (result.stage !== "reply") return result;
        break;
      }
      case "submitted": case "pending_reconciliation": {
        const { submission } = phase;
        const { request, route } = submission.operation;
        if (!resume) return save({ stage: "pending_reconciliation", submission });
        if (resume.kind !== "reconciled" || resume.operationId !== route.operationId ||
          resume.requestDigest !== route.requestDigest) throw Error("OPERATION_CONFLICT");
        const { result } = resume;
        resume = undefined;
        if (result === "not_executed") await router.resolve(request, signal, route);
        const next = result === "not_executed" ? await submit(submission) : await acknowledge(submission, result);
        if (next.stage !== "reply") return next;
        break;
      }
      case "reply": {
        const { tool } = TextResultSchema.parse(phase.reply);
        if (tool.name === "request_decision") return save({ stage: "waiting_decision", question: tool.question });
        if (tool.name === "request_media") {
          const input = mediaInput(tool, vfs);
          return submit({ kind: "media", operation: await prepare(input), input });
        }
        if (tool.name === "request_playtest") {
          if (tool.parentRevision !== job.baseRevision) throw Error("REVISION_CONFLICT");
          if (!changedSource(lease.source, checkpoint.manifest)) {
            record(tool.name, "Customize gameplay or tuning before requesting a playtest.");
            await save({ stage: "editing" });
            break;
          }
          const seal = revision(checkpoint.manifest, lease, now().toISOString());
          const target: PlaytestTarget = { jobId: job.jobId, projectId: job.projectId, revision: seal.revision,
            sourceManifestDigest: seal.sourceManifestDigest, bestRevisionId: project.bestRevision, request: tool };
          await save({ stage: "building", target }, { seal });
          break;
        }
        const { output, change } = await vfs.execute(tool, lease.scene, signal).catch(error => {
          if (!(error instanceof EditRejected)) throw error;
          return { output: { error: error.message, hint: "Read the current source and revise the edit." }, change: undefined };
        });
        if (change) checkpoint.manifest = vfs.manifest(change);
        if (change?.preview) {
          await guard();
          const preview = await control.preview({ ...fence }, structuredClone(change.preview), signal);
          record(tool.name, { output, preview });
        } else record(tool.name, output);
        await save({ stage: "editing" }, change ? { change } : {});
        break;
      }
      case "waiting_decision": {
        if (!resume) return save(phase);
        if (resume.kind !== "decision") throw Error("OPERATION_CONFLICT");
        const answer = z.string().min(1).max(128_000).parse(resume.answer);
        checkpoint.decisions.push(canonicalJson({ question: phase.question, answer }));
        record("request_decision", answer);
        resume = undefined;
        await save({ stage: "editing" });
        break;
      }
      case "waiting_media": {
        if (!resume) return save(phase);
        const { operation } = phase;
        if ((resume.kind !== "media" && resume.kind !== "unknown") || resume.operationId !== operation.route.operationId ||
          resume.externalJobId !== phase.externalJobId) throw Error("OPERATION_CONFLICT");
        if (resume.kind === "unknown") {
          return save({ stage: "pending_reconciliation", submission: { kind: "media", operation, input: phase.input } });
        }
        const change = attachedAsset(vfs, phase.input, resume);
        checkpoint.manifest = vfs.manifest(change);
        const bytes = await new AuthorVfs(checkpoint.manifest, job.baseRevision, policy.source, control.access({ ...fence }))
          .bytes(change.path, signal);
        await verifyAsset(change, resume, bytes, signal);
        record("request_media", { path: change.path, clips: resume.clips ?? {} });
        const usage = z.number().int().safe().nonnegative().parse(resume.usage);
        await save({ stage: "editing" }, { change, settle: { operation, usage, receiptDigest: digest(resume) } });
        resume = undefined;
        break;
      }
      case "building": {
        await guard();
        const build = await launcher.launch("build", { jobId: job.jobId, toolchainDigest: policy.toolchainDigest,
          manifestDigest: phase.target.sourceManifestDigest }, signal);
        return save({ stage: "waiting_playtest", target: phase.target, artifactDigest: PlayDigestSchema.parse(build.outputDigest) });
      }
      case "waiting_playtest": {
        if (!resume) return save(phase);
        if (resume.kind !== "review") throw Error("OPERATION_CONFLICT");
        const { target } = phase;
        const review = resume.review;
        const decision = review?.candidate?.build?.artifactDigest === phase.artifactDigest
          ? reviewCandidate(target, review, [start.prompt, ...start.constraints, edit?.prompt ?? ""]) : "private";
        const adopt = decision !== "private";
        return save({ stage: "done", decision, bestRevisionId: adopt ? target.revision : project.bestRevision },
          adopt ? { adopt: { expectedBest: project.bestRevision, revision: target.revision } } : {});
      }
      case "done": return phase;
    }
  }
}
