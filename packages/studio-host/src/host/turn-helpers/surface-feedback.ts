import type { VerifiedSourceSnapshot } from "@pressmake/core";
import { AssetsManifestSchema, type PlaytestEvidence } from "@pressmake/protocol";
import type { OpenProjectSession } from "../types.js";

export function surfaceFeedback(evidence: PlaytestEvidence) {
  const audit = evidence.sceneAudit ?? evidence.visualAssessment?.sceneAudit;
  return audit?.viewports.flatMap(view => {
    if (!view.probeDetected || !view.modelSurfaces?.length) return [];
    return [{
      viewport: view.viewportId, lights: view.activeLightCount, environment: view.environmentActive,
      contactShadow: view.contactShadowObserved, shadowLights: view.activeShadowLightCount,
      heroOcclusionRatio: view.heroOcclusionRatio,
      surfaces: view.modelSurfaces,
    }];
  }) ?? [];
}

/** Moving the camera changes bounds. Only compare mesh data, and never infer
 * a geometry fix from a changed digest (e.g. a material-only re-export). */
export function surfaceNotes(evidence: PlaytestEvidence, geometryReference?: PlaytestEvidence) {
  const previous = geometryReference ? surfaceFeedback(geometryReference) : [];
  return surfaceFeedback(evidence).flatMap(view => {
    const prior = previous.find(v => v.viewport === view.viewport);
    const notes = view.surfaces.filter(s => s.missingMaps.length && s.intent === "unspecified")
      .slice(0, 4).map(s => [view.viewport, JSON.stringify([s.mesh, s.material]),
        "Check unbound glTF maps", ...s.missingMaps].join(" "));
    const unchanged = prior && view.surfaces.filter(s => s.mesh && prior.surfaces.some(p =>
      p.mesh === s.mesh && p.material === s.material && p.triangles === s.triangles &&
      p.positionSample === s.positionSample)).map(s => s.mesh);
    if (unchanged?.length) notes.push(view.viewport + " unchanged mesh samples " +
      JSON.stringify([...new Set(unchanged)].slice(0, 6)) + ". Check the geometry source and loaded model at the original angle.");
    return notes;
  });
}

/** Join by host-issued job and exact sealed file hashes, never by a guessed asset name. */
export async function refinementModels(ctx: OpenProjectSession, source: VerifiedSourceSnapshot, evidence: PlaytestEvidence,
  targets: readonly string[]) {
  const views = surfaceFeedback(evidence);
  const file = await source.readFile("assets/slot-adoptions.json", 4 * 1024 * 1024);
  if (!file) return { views };
  const slots = JSON.parse(file.toString())?.slots;
  const manifest = await source.readFile("src/assets.manifest.json", 16 * 1024 * 1024);
  const bindings = manifest ? AssetsManifestSchema.parse(JSON.parse(manifest.toString())).slots : [];
  const hashes = new Map(source.files.map(f => [f.path, f.sha256Hex]));
  const audit = evidence.sceneAudit ?? evidence.visualAssessment?.sceneAudit;
  const visible = new Set(audit?.viewports.flatMap(v => v.probeDetected ? (v.visibleModelHashes ?? []) : []));
  const models = (ctx.assetProductionJobs?.getPersistedRecords() ?? []).flatMap(job => {
    const slot = slots?.[job.slotId];
    if (!slot || slot.jobKey !== job.jobKey || slot.artifactDigestHex !== job.artifactDigestHex) return [];
    const files = job.entries.filter(lod => hashes.get(lod.glbRelPath) === lod.glbSha256Hex);
    const binding = bindings.find(b => b.slotId === job.slotId);
    const primary = files.find(lod => binding
      ? lod.glbRelPath === binding.adoptedPath && lod.glbSha256Hex === binding.adoptedHash
      : lod.glbRelPath === slot.primaryGlbRelPath);
    if (!primary) return [];
    const digest = job.assetReceipt?.scriptSourceSha256;
    const scriptPath = digest && (hashes.get(slot.scriptPath) === digest ? slot.scriptPath :
      source.files.find(f => f.sha256Hex === digest && /\.py$/i.test(f.path))?.path);
    const observed = files.filter(f => visible.has(f.glbSha256Hex)).map(f => f.glbRelPath);
    return [{ slotId: job.slotId, track: job.track, adoptedPath: primary.glbRelPath,
      adoptedHash: primary.glbSha256Hex, scriptPath, scriptSourceSha256: digest,
      seed: job.blenderReceipt?.seed, observed }];
  });
  const rank = (model: typeof models[number]) => Number(targets.includes(model.slotId)) * 2 + Number(!!model.observed.length);
  return { views, models: models.sort((a, b) => rank(b) - rank(a)).slice(0, 16) };
}
