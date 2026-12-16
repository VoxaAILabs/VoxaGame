import { sanitizeLocalPathsForStorage, type VerifiedSourceSnapshot } from "@pressmake/core";
import {
  AssetsManifestSchema,
  BlenderSourceProvenanceSchema,
  isOfflineArtSourcePath,
  type ModelSurfaceEvidence,
  type PlaytestEvidence,
  type ViewportId,
} from "@pressmake/protocol";
import type { OpenProjectSession } from "../types.js";

export type SurfaceViewFeedback = {
  readonly viewport: ViewportId | "unknown";
  readonly lights?: number;
  readonly environment?: boolean;
  readonly contactShadow?: boolean;
  readonly shadowLights?: number;
  readonly heroOcclusionRatio?: number;
  readonly surfaces: ModelSurfaceEvidence;
};

export interface RefinementModelObservation {
  readonly viewport: ViewportId | "unknown";
  readonly lodPath: string;
  readonly hash: string;
}

export interface RefinementModelSurfaceRef {
  readonly viewport: ViewportId | "unknown";
  readonly mesh: string;
  readonly material: string;
  readonly triangles: number;
  readonly bounds: readonly [number, number, number, number];
  readonly positionSample: string;
  readonly missingMaps: readonly string[];
  readonly intent: ModelSurfaceEvidence[number]["intent"];
}

export interface RefinementModelClue {
  readonly jobKey: string;
  readonly slotId: string;
  readonly track: string;
  readonly adoptedPath: string;
  readonly adoptedHash: string;
  /** Explicit editable workspace script path when verified (never points at read-only offline copies). */
  readonly scriptPath?: string;
  /** Read-only retained offline copy under `art-source/` when no editable workspace copy matches. */
  readonly retainedScriptPath?: string;
  readonly scriptReadOnly?: boolean;
  readonly scriptSourceSha256?: string;
  readonly seed?: number;
  /** Unique observed LOD paths across probed viewports (backward-compatible summary). */
  readonly observed: readonly string[];
  /** Per-viewport LOD observations keyed by viewport + jobKey. */
  readonly observedByViewport: readonly RefinementModelObservation[];
  /** Bounded surface/missing-map/bounds clues matched by verified LOD hash per viewport. */
  readonly surfaceRefs: readonly RefinementModelSurfaceRef[];
}

export type StructuredLightingGapCode =
  | "probe_missing"
  | "viewport_missing"
  | "viewport_probe_missing"
  | "unlit_world_without_shadows_or_ibl"
  | "insufficient_lighting_or_surface_depth";

export interface StructuredLightingGap {
  readonly viewport: ViewportId | "all" | "unknown";
  readonly code: StructuredLightingGapCode;
  readonly message: string;
}

function sanitizeLabel(value: string, maxLen = 80): string {
  const cleaned = sanitizeLocalPathsForStorage(value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  return cleaned.slice(0, maxLen);
}

function sanitizeRelPath(value: string | undefined): string | undefined {
  if (!value || typeof value !== "string") return undefined;
  const normalized = value.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!normalized || normalized.includes("..") || /^[a-zA-Z]:/.test(normalized)) return undefined;
  return normalized.slice(0, 240);
}

export function artifactSceneAudit(evidence: Pick<PlaytestEvidence, "sceneAudit" | "visualAssessment" | "artifactDigestHex">) {
  return evidence.sceneAudit ?? (evidence.visualAssessment?.artifactDigestHex === evidence.artifactDigestHex
    ? evidence.visualAssessment?.sceneAudit : undefined);
}

export function surfaceFeedback(evidence: PlaytestEvidence): SurfaceViewFeedback[] {
  const audit = artifactSceneAudit(evidence);
  if (!audit?.viewports?.length) return [];
  const views: SurfaceViewFeedback[] = [];
  for (const view of audit.viewports) {
    if (!view.probeDetected || !view.modelSurfaces?.length) continue;
    const surfaces: ModelSurfaceEvidence = view.modelSurfaces.slice(0, 12).map((surface) => ({
      ...surface,
      mesh: sanitizeLabel(surface.mesh, 80),
      material: sanitizeLabel(surface.material, 80),
    }));
    views.push({
      viewport: view.viewportId ?? "unknown",
      ...(view.activeLightCount !== undefined ? { lights: view.activeLightCount } : {}),
      ...(view.environmentActive !== undefined ? { environment: view.environmentActive } : {}),
      ...(view.contactShadowObserved !== undefined ? { contactShadow: view.contactShadowObserved } : {}),
      ...(view.activeShadowLightCount !== undefined ? { shadowLights: view.activeShadowLightCount } : {}),
      ...(view.heroOcclusionRatio !== undefined ? { heroOcclusionRatio: view.heroOcclusionRatio } : {}),
      surfaces,
    });
    if (views.length >= 4) break;
  }
  return views;
}

/** Compare mesh position samples independently of camera framing; never penalize or infer a geometry fix from digest alone. */
export function unchangedGeometryNotes(
  currentViews: readonly SurfaceViewFeedback[],
  referenceViews: readonly SurfaceViewFeedback[],
): string[] {
  if (!currentViews.length || !referenceViews.length) return [];
  const notes: string[] = [];
  for (const view of currentViews) {
    const prior = referenceViews.find((v) => v.viewport === view.viewport);
    if (!prior) continue;
    const unchanged = view.surfaces
      .filter((s) =>
        Boolean(s.mesh) &&
        prior.surfaces.some(
          (p) =>
            p.mesh === s.mesh &&
            p.material === s.material &&
            p.triangles === s.triangles &&
            p.positionSample === s.positionSample,
        ),
      )
      .map((s) => s.mesh);
    if (unchanged.length) {
      notes.push(
        `${view.viewport} unchanged mesh samples ${JSON.stringify([...new Set(unchanged)].slice(0, 6))}. Check the geometry source and loaded model at the original angle.`,
      );
    }
  }
  return notes;
}

/**
 * Bounded, sanitized diagnostic hints only.
 * Respects explicit `stylized`, `procedural`, and `custom` material intent and never penalizes stylized games.
 */
export function surfaceNotes(evidence: PlaytestEvidence, geometryReference?: PlaytestEvidence): string[] {
  const currentViews = surfaceFeedback(evidence);
  const referenceViews = geometryReference ? surfaceFeedback(geometryReference) : [];
  const notes: string[] = [];
  for (const view of currentViews) {
    const missingMapNotes = view.surfaces
      .filter((s) => s.missingMaps.length > 0 && s.intent === "unspecified")
      .slice(0, 4)
      .map((s) =>
        [view.viewport, JSON.stringify([s.mesh, s.material]), "Check unbound glTF maps", ...s.missingMaps].join(" "),
      );
    notes.push(...missingMapNotes);
  }
  notes.push(...unchangedGeometryNotes(currentViews, referenceViews));
  return notes;
}

/**
 * Join managed model & surface clues strictly by host-issued `jobKey` and exact sealed file hashes
 * (never by guessed asset names). Prioritizes editable script paths and keeps offline `art-source/` copies read-only.
 */
export async function refinementModels(
  ctx: OpenProjectSession,
  source: VerifiedSourceSnapshot,
  evidence: PlaytestEvidence,
  targets: readonly string[],
): Promise<{ readonly views: SurfaceViewFeedback[]; readonly models?: RefinementModelClue[] }> {
  const views = surfaceFeedback(evidence);
  const file = await source.readFile("assets/slot-adoptions.json", 4 * 1024 * 1024).catch(() => null);
  if (!file) return { views };
  let slots: Record<string, {
    slotId?: string;
    jobKey?: string;
    artifactDigestHex?: string;
    primaryGlbRelPath?: string;
    scriptPath?: string;
    provenanceRelPath?: string;
    provenanceSha256Hex?: string;
  }> | undefined;
  try {
    slots = (JSON.parse(file.toString("utf8")) as { slots?: typeof slots })?.slots;
  } catch {
    return { views };
  }
  if (!slots || typeof slots !== "object") return { views };

  const manifestFile = await source.readFile("src/assets.manifest.json", 16 * 1024 * 1024).catch(() => null);
  if (!manifestFile && source.files.some(f => f.path === "src/assets.manifest.json")) return { views };
  let bindings: ReturnType<typeof AssetsManifestSchema.parse>["slots"] = [];
  if (manifestFile) {
    try {
      const parsed = AssetsManifestSchema.safeParse(JSON.parse(manifestFile.toString("utf8")));
      if (!parsed.success) return { views };
      bindings = parsed.data.slots;
    } catch {
      return { views };
    }
  }
  const hashes = new Map(source.files.map((f) => [f.path, f.sha256Hex]));
  const audit = artifactSceneAudit(evidence);
  const probedViewports = (audit?.viewports ?? []).filter((v) => v.probeDetected);

  const models: RefinementModelClue[] = [];
  for (const job of ctx.assetProductionJobs?.getPersistedRecords() ?? []) {
    const slot = slots[job.slotId];
    if (!slot || slot.slotId !== job.slotId || slot.jobKey !== job.jobKey || slot.artifactDigestHex !== job.artifactDigestHex) continue;
    const verifiedLods = job.entries.filter((lod) => hashes.get(lod.glbRelPath) === lod.glbSha256Hex);
    const binding = bindings.find((b) => b.slotId === job.slotId);
    const primary = verifiedLods.find((lod) =>
      binding
        ? lod.glbRelPath === binding.adoptedPath && lod.glbSha256Hex === binding.adoptedHash
        : lod.glbRelPath === slot.primaryGlbRelPath,
    );
    if (!primary) continue;

    const digest = job.assetReceipt?.scriptSourceSha256;
    let editableScriptPath: string | undefined;
    let retainedScriptPath: string | undefined;
    if (digest) {
      const editable = (path: string | undefined) =>
        typeof path === "string" && /\.py$/i.test(path) && !isOfflineArtSourcePath(path) && hashes.get(path) === digest
          ? sanitizeRelPath(path) : undefined;
      editableScriptPath = editable(slot.scriptPath);
      if (!editableScriptPath && typeof slot.provenanceRelPath === "string" && slot.provenanceSha256Hex &&
          hashes.get(slot.provenanceRelPath) === slot.provenanceSha256Hex && isOfflineArtSourcePath(slot.provenanceRelPath)) {
        try {
          const bytes = await source.readFile(slot.provenanceRelPath, 1024 * 1024);
          const proof = bytes && BlenderSourceProvenanceSchema.parse(JSON.parse(bytes.toString("utf8")));
          if (proof && proof.jobKey === job.jobKey && proof.slotId === job.slotId &&
              proof.artifacts.artifactDigestHex === job.artifactDigestHex && proof.scriptSourceSha256 === digest) {
            if (!slot.scriptPath) editableScriptPath = editable(proof.originalScriptPath);
            if (proof.scriptRelPath && hashes.get(proof.scriptRelPath) === digest) {
              retainedScriptPath = sanitizeRelPath(proof.scriptRelPath);
            }
          }
        } catch {
          // Advisory metadata is optional. Never infer an editable path from a broken binding.
        }
      }
      if (!slot.scriptPath && !slot.provenanceRelPath && !slot.provenanceSha256Hex) {
        const matches = source.files.filter(f => f.sha256Hex === digest && editable(f.path));
        if (matches.length === 1) editableScriptPath = sanitizeRelPath(matches[0]!.path);
      }
      if (!retainedScriptPath && typeof slot.scriptPath === "string" && isOfflineArtSourcePath(slot.scriptPath) &&
          hashes.get(slot.scriptPath) === digest) retainedScriptPath = sanitizeRelPath(slot.scriptPath);
    }

    const lodHashSet = new Set(verifiedLods.map((lod) => lod.glbSha256Hex));
    const observedByViewport: RefinementModelObservation[] = [];
    const observedPaths = new Set<string>();
    for (const view of probedViewports) {
      const visibleHashes = new Set(view.visibleModelHashes ?? []);
      for (const lod of verifiedLods) {
        const tagged = view.visibleModelSlots?.filter(s => s.hash === lod.glbSha256Hex);
        if (visibleHashes.has(lod.glbSha256Hex) && (!tagged?.length || tagged.some(s => s.slotId === job.slotId))) {
          observedPaths.add(lod.glbRelPath);
          observedByViewport.push({
            viewport: view.viewportId ?? "unknown",
            lodPath: lod.glbRelPath,
            hash: lod.glbSha256Hex,
          });
        }
      }
    }

    const surfaceRefs: RefinementModelSurfaceRef[] = [];
    for (const view of views) {
      for (const surface of view.surfaces) {
        if (surface.modelHash && lodHashSet.has(surface.modelHash)) {
          surfaceRefs.push({
            viewport: view.viewport,
            mesh: surface.mesh,
            material: surface.material,
            triangles: surface.triangles,
            bounds: surface.bounds,
            positionSample: surface.positionSample,
            missingMaps: surface.missingMaps,
            intent: surface.intent,
          });
          if (surfaceRefs.length >= 8) break;
        }
      }
      if (surfaceRefs.length >= 8) break;
    }

    models.push({
      jobKey: job.jobKey,
      slotId: job.slotId,
      track: job.track,
      adoptedPath: primary.glbRelPath,
      adoptedHash: primary.glbSha256Hex,
      ...(editableScriptPath ? { scriptPath: editableScriptPath, scriptReadOnly: false } : {}),
      ...(!editableScriptPath && retainedScriptPath ? { retainedScriptPath, scriptReadOnly: true } : {}),
      ...(digest ? { scriptSourceSha256: digest } : {}),
      ...(job.blenderReceipt?.seed !== undefined ? { seed: job.blenderReceipt.seed } : {}),
      observed: [...observedPaths],
      observedByViewport: observedByViewport.slice(0, 12),
      surfaceRefs,
    });
  }

  const rank = (model: RefinementModelClue) =>
    Number(targets.includes(model.slotId)) * 2 + Number(model.observed.length > 0);
  return {
    views,
    models: models.sort((a, b) => rank(b) - rank(a)).slice(0, 16),
  };
}

/**
 * Evaluates realistic lighting readiness into stable `(viewport, code)` structured records
 * so refinement gates never rely on brittle English string matching.
 */
export function inspectStructuredLightingGaps(
  ev: Pick<PlaytestEvidence, "sceneAudit" | "visualAssessment" | "artifactDigestHex" | "environments">,
  expectedViewports?: readonly ViewportId[],
): StructuredLightingGap[] {
  const assessment = ev.visualAssessment?.artifactDigestHex === ev.artifactDigestHex ? ev.visualAssessment : undefined;
  const audit = ev.sceneAudit ?? assessment?.sceneAudit;
  if (!audit?.probeDetected || !audit.viewports.length) {
    return [{
      viewport: "all",
      code: "probe_missing",
      message: "Lighting pending verification: inspect the primary view in motion on both devices.",
    }];
  }
  const gaps: StructuredLightingGap[] = [];
  const required = new Set<ViewportId>(expectedViewports ?? []);
  for (const env of ev.environments ?? []) required.add(env.viewportId);
  for (const vp of required) {
    if (!audit.viewports.some((view) => view.viewportId === vp)) {
      gaps.push({
        viewport: vp,
        code: "viewport_missing",
        message: `Lighting gap (${vp}): missing viewport audit evidence.`,
      });
    }
  }
  for (const view of audit.viewports) {
    const viewport = view.viewportId ?? "unknown";
    const vpEvidence = assessment?.viewportEvidence?.find((v) => v.viewportId === view.viewportId);
    const ibl = view.environmentActive ?? vpEvidence?.telemetry.iblLoaded;
    const shadow =
      view.shadowMapEnabled &&
      view.activeShadowLightCount > 0 &&
      view.visibleShadowCasterCount > 0 &&
      view.visibleShadowReceiverCount > 0;
    if (!view.probeDetected) {
      gaps.push({
        viewport,
        code: "viewport_probe_missing",
        message: `Lighting gap (${viewport}): missing scene evidence.`,
      });
    } else if (view.unlitOpaqueWorldTriangleRatio >= 0.75 && !shadow && !ibl) {
      gaps.push({
        viewport,
        code: "unlit_world_without_shadows_or_ibl",
        message: `Lighting gap (${viewport}): ${Math.round(view.unlitOpaqueWorldTriangleRatio * 100)}% of opaque world triangles unlit, no verified shadows or environment.`,
      });
    } else if (
      view.activeLightCount !== undefined &&
      (view.activeLightCount < 2 || !ibl || (view.roughnessLayers ?? 0) < 2 || (!shadow && !view.contactShadowObserved))
    ) {
      gaps.push({
        viewport,
        code: "insufficient_lighting_or_surface_depth",
        message: `Lighting gap (${viewport}): verify local reflections, key/fill, cast or contact shadows and roughness layers in the action view.`,
      });
    }
  }
  return gaps;
}

/** Detects newly introduced realistic-lighting or dual-viewport probe gaps using stable `(viewport, code)` keys. */
export function findNewLightingGap(
  baseline: Pick<PlaytestEvidence, "sceneAudit" | "visualAssessment" | "artifactDigestHex" | "environments">,
  candidate: Pick<PlaytestEvidence, "sceneAudit" | "visualAssessment" | "artifactDigestHex" | "environments">,
): StructuredLightingGap | undefined {
  const baselineAudit = artifactSceneAudit(baseline);
  const expectedViewports = [
    ...new Set<ViewportId>([
      ...(baseline.environments?.map((e) => e.viewportId) ?? []),
      ...(baselineAudit?.viewports
        .map((v) => v.viewportId)
        .filter((vp): vp is ViewportId => vp !== undefined) ?? []),
    ]),
  ];
  const baselineKeys = new Set(
    inspectStructuredLightingGaps(baseline, expectedViewports).map((g) => `${g.viewport}:${g.code}`),
  );
  return inspectStructuredLightingGaps(candidate, expectedViewports).find(
    (g) => !baselineKeys.has(`${g.viewport}:${g.code}`),
  );
}
