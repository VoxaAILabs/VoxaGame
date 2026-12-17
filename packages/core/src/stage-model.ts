import { computeCanonicalFingerprint } from "@pressmake/protocol/node";
import { effectiveMediaRules, mediaDecision, type CreatorMediaPolicy, type PlaytestEvidence, type StageModelScope } from "@pressmake/protocol";
import type { MediaJobJournal, PaidMediaAuthorization } from "./media-job-journal.js";

/** A re-opened project may replay the same constraints in a different order.
 * Preserve provenance in the Host ledger but compare effective permissions. */
export function mediaPermissionDigest(policy: CreatorMediaPolicy | undefined) {
  if (!policy) return undefined;
  const rules = effectiveMediaRules(policy).map(rule => {
    const fields = [rule.source, rule.effect, rule.provider ?? null, rule.slot ?? null];
    // Reversing a broad ban and a scoped exception changes the permission.
    if (rule.effect === "allow" && (rule.provider || rule.slot) &&
        mediaDecision(policy, rule.source, rule) !== "allow") fields.push("blocked");
    return JSON.stringify(fields);
  });
  return computeCanonicalFingerprint({ version: policy.version, rules: [...new Set(rules)].sort() });
}

/** Local Blender never consumes paid service permissions. Match the same
 * dependencies as the workshop gate, including image bans for references. */
export function local3dPermissionDigest(policy: CreatorMediaPolicy | undefined, slotIds: readonly string[], usesReference: boolean) {
  const sources = usesReference ? ["local", "reference", "image", "user"] : ["local"];
  const rules = (policy?.rules ?? []).filter(rule => sources.includes(rule.source) &&
    (!rule.slot || !slotIds.length || slotIds.some(id => id.toLowerCase() === rule.slot!.toLowerCase())));
  return mediaPermissionDigest({ version: policy?.version ?? 1, rules });
}

export function modelScope(creationJobId: string, policy: CreatorMediaPolicy | undefined,
  revision: number, casVersion: number, required: boolean): StageModelScope | undefined {
  if (!policy || !policy.rules.some(r => r.source === "model3d" && r.effect === "allow" &&
    mediaDecision(policy, "model3d", { provider: r.provider, slot: r.slot }) === "allow")) return;
  const policyDigest = mediaPermissionDigest(policy)!;
  return { creationJobId, revision, casVersion, policyVersion: policy.version, policyDigest, required };
}

/** Business identity is independent of the selected account, process and retry count. */
export function paidMediaOperationId(projectId: string, kind: string,
  { creationJobId, slot, intentVersion }: Pick<PaidMediaAuthorization, "creationJobId" | "slot" | "intentVersion">) {
  return computeCanonicalFingerprint({ projectId, kind, creationJobId, slot, intentVersion });
}

export function stageModelPlan(scope: StageModelScope, slot: string, paid?: { projectId: string; intentVersion: number }) {
  const operationId = paid ? paidMediaOperationId(paid.projectId, "model3d", {
    creationJobId: scope.creationJobId, slot, intentVersion: paid.intentVersion,
  }) : computeCanonicalFingerprint({ creation: scope.creationJobId, kind: "model3d", slot });
  return { operationId, outputPath: "assets/generated/" + operationId + ".glb" };
}

export function permittedStageModel(journal: MediaJobJournal, projectId: string, policy: CreatorMediaPolicy,
  scope: StageModelScope, operationId?: string) {
  if (scope.policyDigest !== mediaPermissionDigest(policy)) return null;
  const grant = journal.stageModel(projectId, scope, operationId);
  if (!grant || grant.adoptedDigest || mediaDecision(policy, "model3d", { provider: grant.job.providerId, slot: grant.slot }) !== "allow") return null;
  return grant;
}

/** The decoded file hash must also occur in the action camera of every required viewport. */
export function stageModelVisible(evidence: PlaytestEvidence, hash: string) {
  const views = evidence.sceneAudit?.viewports ?? evidence.visualAssessment?.sceneAudit?.viewports;
  return Boolean(views?.length && evidence.environments.length && evidence.environments.every(env =>
    views.some(view => view.probeDetected && view.viewportId === env.viewportId && view.visibleModelHashes?.includes(hash))));
}
