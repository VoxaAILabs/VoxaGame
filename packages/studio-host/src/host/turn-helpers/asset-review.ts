import { bindingReviewLine, reviewBindingReplacement } from "../../asset-binding-review.js";
import type { AuthorReference } from "@pressmake/core/authoring";
import type { packetShots } from "./author-shots.js";
import * as protocol from "@pressmake/protocol";
import { actionRuns, numberedActionFrames } from "../../verification/action-frames.js";
import type { CheckedExperience } from "./experience-review.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  cropRgba, decodeImageRgba, encodePngRgba, isOutsideRoot, MAX_MEDIA_FILE_BYTES,
  readRegularFileBounded, sanitizeLocalPathsForStorage,
} from "@pressmake/core";
import {
  REFINEMENT_IMAGE_TARGET, UserPromptImageAttachmentSchema, type DesignConstraints, type PlaytestEvidence, type StableObjectRef,
  type UserPromptImageAttachment, type VisualReviewEvidenceManifest,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { BlindVisualCriticFrame } from "../../verification/visual-critic.js";
import { artifactSceneAudit, type RefinementModelClue } from "./surface-feedback.js";

type Rect = readonly [number, number, number, number];
interface AssetReviewInput {
  sourceRev: string;
  experience?: CheckedExperience | undefined;
  coverage?: protocol.VisualCoverage | undefined;
  actionTargets?: readonly string[] | undefined;
  problemDigests?: readonly string[] | undefined;
  evidenceDir?: string;
  signal?: AbortSignal;
  artifactDigestHex: string;
  evidence?: PlaytestEvidence | undefined;
  manifest: VisualReviewEvidenceManifest;
  rows?: ReturnType<typeof packetShots>;
  references?: readonly AuthorReference[];
  models?: readonly RefinementModelClue[] | undefined;
  frames: readonly BlindVisualCriticFrame[];
  /** Already policy-filtered originals, gameplay first. Never load references by path. */
  userAttachments: readonly UserPromptImageAttachment[];
  selectedObject?: StableObjectRef | undefined;
  stageScreenshotDataUrl?: string | undefined;
  targets: readonly string[];
  visualDirection?: DesignConstraints["visualDirection"] | undefined;
  artDirection?: DesignConstraints["artDirection"];
}

type Study = protocol.PartStudy;
type Exposure = ReturnType<typeof protocol.rankPartStudies>[number];
type StudyFrame = { study: Study; pixels?: number; original: string; sha256Hex: string; view: string; tick?: number; phase?: string };

interface Detail {
  original: string;
  sha256Hex: string;
  bounds: Rect;
  mesh?: string;
  modelHash?: string;
  material?: string;
  tick?: number;
  view?: string;
  attachment?: string;
  pixels?: { x: number; y: number; width: number; height: number };
  cropSha256Hex?: string;
}
const area = ([l, t, r, b]: Rect) => (r - l) * (b - t);
const label = (s: string) => sanitizeLocalPathsForStorage(s).replace(/[\u0000-\u001f\u007f]/g, " ").trim();

function detailImage(bytes: Buffer, detail: Detail, name: string) {
  try {
    const frame = decodeImageRgba(bytes);
    const [left, top, right, bottom] = detail.bounds;
    const x = Math.floor(frame.width * left), y = Math.floor(frame.height * top);
    const width = Math.min(frame.width, Math.ceil(frame.width * right)) - x;
    const height = Math.min(frame.height, Math.ceil(frame.height * bottom)) - y;
    if (x < 0 || y < 0 || width <= 0 || height <= 0 || (width === frame.width && height === frame.height)) return;
    const crop = encodePngRgba(cropRgba(frame, x, y, width, height));
    const parsed = UserPromptImageAttachmentSchema.safeParse({ id: randomUUID(), name,
      mediaType: "image/png", dataUrl: "data:image/png;base64," + crop.toString("base64") });
    if (parsed.success) {
      detail.attachment = name;
      detail.pixels = { x, y, width, height };
      detail.cropSha256Hex = sha256Hex(crop);
      return parsed.data;
    }
  } catch { /* Keep full images and bounds when a codec cannot make an optional crop. */ }
  return undefined;
}

/** Author-only evidence. Never send identities, selection or derived images to blind comparison. */
export async function buildAssetReview(input: AssetReviewInput) {
  const { sourceRev, artifactDigestHex, manifest, selectedObject, userAttachments } = input;
  const current = manifest.artifactDigestHex === artifactDigestHex;
  const evidence = current && input.evidence?.artifactDigestHex === artifactDigestHex ? input.evidence : undefined;
  const assessment = evidence?.visualAssessment?.artifactDigestHex === artifactDigestHex ? evidence.visualAssessment : undefined;
  const views = evidence ? artifactSceneAudit(evidence)?.viewports ?? [] : [];
  const originals = new Map<string, Buffer>();
  const gameplay = input.frames.flatMap(({ slotLabel, bytes }, index) => {
    const digest = sha256Hex(bytes);
    if (!current || !manifest.frames.some(f => f.sha256Hex === digest)) return [];
    originals.set(digest, bytes);
    const row = input.rows?.[index];
    return [{ original: slotLabel, sha256Hex: digest, ...(row ? {
      viewport: row.shot.viewport, camera: row.camera, tick: row.tick, timestampMs: row.timestampMs,
    } : {}) }];
  });
  const references = userAttachments.slice(input.frames.length).map((att, index) => ({
    number: input.references?.[index]?.number ?? index + 1,
    ...(input.references?.[index]?.source ? { source: input.references[index]!.source } : {}),
    sha256Hex: sha256Hex(Buffer.from(att.dataUrl.slice(att.dataUrl.indexOf(",") + 1), "base64")),
  }));
  const rows = new Map<string, { id: string; selected: boolean; targeted: boolean; views: Set<string>;
    detail?: Detail; model?: RefinementModelClue;
    exposure?: Exposure & { action?: string; phase?: string; partial: boolean; shareGain?: number } }>();
  function row(id: string) {
    let item = rows.get(id);
    if (!item) {
      item = { id: label(id), selected: selectedObject?.objectId === id, targeted: input.targets.includes(id), views: new Set() };
      rows.set(id, item);
    }
    return item;
  }
  input.targets.forEach(row);
  if (current && input.evidence?.artifactDigestHex === artifactDigestHex) {
    for (const model of input.models ?? []) row(model.slotId).model = model;
  }
  if (selectedObject) {
    const selected = row(selectedObject.objectId);
    selected.selected = true;
    const bounds = selectedObject.screenBounds;
    const shot = UserPromptImageAttachmentSchema.safeParse({ id: "stage", mediaType: "image/png", dataUrl: input.stageScreenshotDataUrl });
    if (bounds && shot.success) {
      const bytes = Buffer.from(shot.data.dataUrl.split(",")[1]!, "base64");
      const digest = sha256Hex(bytes);
      originals.set(digest, bytes);
      selected.detail = { original: "selected stage", sha256Hex: digest,
        bounds: [bounds.x, bounds.y, bounds.x + bounds.w, bounds.y + bounds.h] };
    }
  }
  const extras = new Map<string, UserPromptImageAttachment>();
  const samples = assessment?.viewportEvidence ?? [];
  const reports = new Set([...views, ...samples.flatMap(s => s.sceneAudit ? [s.sceneAudit] : [])]);
  const groups = new Map<string, StudyFrame[]>();
  const addStudy = (action: string, sample: StudyFrame) => {
    const group = groups.get(action) ?? [];
    if (!group.some(s => s.sha256Hex === sample.sha256Hex && s.view === sample.view)) group.push(sample);
    groups.set(action, group);
  };
  const checked = evidence && input.experience?.artifactDigestHex === artifactDigestHex &&
    (!input.experience.sourceRev || input.experience.sourceRev === sourceRev) ? input.experience : undefined;
  const runs = checked ? actionRuns(checked) : [];
  const priorityActionIds = [...new Set(runs.filter(run => input.actionTargets?.some(quote =>
    quote.includes(run.action) || run.action.includes(quote))).map(run => run.id))];
  if (checked && runs.length) {
    const labels = new Map(numberedActionFrames(input.frames, checked)
      .map(({ sample, slotLabel }) => [sha256Hex(sample.bytes), slotLabel]));
    for (const run of runs) {
      for (const frame of run.frames) {
        input.signal?.throwIfAborted();
        // A reviewer can mark a region on any verified native frame,
        // including a 2D sprite or a renderer without depth samples.
        const digest = sha256Hex(frame.bytes);
        originals.set(digest, frame.bytes);
        const study = protocol.PartStudySchema.safeParse(frame.partStudy).data;
        if (!study?.parts.length) continue;
        addStudy(run.id, { study, view: run.viewportId, phase: frame.role, sha256Hex: digest,
          ...(run.width && run.height ? { pixels: run.width * run.height } : {}),
          original: labels.get(digest) ?? "Local replay " + run.viewportId + " " + frame.role });
      }
    }
  }
  if (current && input.coverage?.sourceRev === sourceRev) {
    for (const item of input.coverage.items) {
      const digest = item.digests[0];
      if (item.status !== "defect" || !item.region || !digest || !originals.has(digest)) continue;
      const goal = row(item.id);
      goal.targeted = true;
      if (item.sequence) goal.views.add(item.sequence.viewport);
      goal.detail = { original: item.frames[0]!, sha256Hex: digest, bounds: item.region,
        ...(item.sequence ? { view: item.sequence.viewport } : {}) };
    }
  }
  for (const view of reports) {
    const study = protocol.PartStudySchema.safeParse(view.partStudy).data;
    if (!view.actionFrame || (!study?.parts.length && (!view.probeDetected || !view.modelSurfaces?.length))) continue;
    const { tick, sha256Hex: digest } = view.actionFrame!;
    const viewport = view.viewportId ?? "unknown";
    let frame = gameplay.find(f => f.sha256Hex === digest && (input.rows
      ? f.viewport === viewport && f.camera === "gameplay-action" && f.tick === tick
      : manifest.frames.some(m => m.sha256Hex === digest && m.tick === tick)));
    // Quality scoring and blind review can capture different poses. Never borrow a nearby frame.
    if (!frame && input.evidenceDir) {
      const shot = samples.find(s => s.viewportId === viewport && s.action?.sha256Hex === digest && s.action.tick === tick)?.action;
      if (!shot || path.basename(shot.path) !== `quality-${viewport}-action.png`) continue;
      const fullPath = path.resolve(input.evidenceDir, shot.path.replace(/^evidence\//, ""));
      if (isOutsideRoot(path.relative(input.evidenceDir, fullPath))) continue;
      const bytes = await readRegularFileBounded(fullPath, MAX_MEDIA_FILE_BYTES, input.signal).catch(() => null);
      input.signal?.throwIfAborted();
      if (!bytes || sha256Hex(bytes) !== digest) continue;
      const name = "Action " + viewport;
      const parsed = UserPromptImageAttachmentSchema.safeParse({ id: randomUUID(), name,
        mediaType: "image/png", dataUrl: "data:image/png;base64," + bytes.toString("base64") });
      if (!parsed.success) continue;
      originals.set(digest, bytes);
      extras.set(digest, parsed.data);
      frame = { original: name, sha256Hex: digest };
    }
    if (!frame) continue;
    if (study?.parts.length) addStudy("", { study, ...frame, tick, view: viewport });
    if (!view.probeDetected) continue;
    for (const surface of view.modelSurfaces ?? []) {
      const candidates = surface.modelHash && input.models?.filter(model => model.observedByViewport.some(obs =>
        obs.viewport === viewport && obs.hash === surface.modelHash));
      // A shared LOD hash is not a unique editable source.
      const model = candidates && candidates.length === 1 ? candidates[0] : undefined;
      const id = model?.slotId ?? surface.mesh;
      if (!id || area(surface.bounds) <= 0) continue;
      const item = row(id);
      if (!model && item.model) continue;
      item.views.add(viewport);
      if (!item.detail || (!item.selected && area(surface.bounds) > area(item.detail.bounds))) {
        item.detail = { ...frame, tick, view: viewport, bounds: surface.bounds,
          ...(surface.modelHash ? { modelHash: surface.modelHash } : {}),
          mesh: label(surface.mesh), material: label(surface.material) };
      }
    }
  }
  // Rank across viewpoints within each action. Never transfer a box from
  // another pose, use a part key as an asset slot or infer a defect from size.
  for (const [action, group] of groups) {
    const run = runs.find(r => r.id === action);
    const requested = priorityActionIds.includes(action);
    for (const part of protocol.rankPartStudies(group.map(sample => sample.study)).slice(0, 6)) {
      const patch = part.cues.includes("patch");
      // The largest fractional projection may be a tiny portrait crop.
      // For a comparable part choose the actual action phase with the most
      // visible source pixels. Patches cannot be tracked across views.
      const phase = run?.mode === "discrete" ? "after" : "peak";
      const native = run && !patch ? group.flatMap((frame, index) => {
        const sample = frame.study.parts.find(p => p.key === part.key && !p.cues.includes("patch"));
        return frame.phase === phase && sample ? [{ index, sample, area: sample.share * (frame.pixels ?? 1) }] : [];
      }).sort((a, b) => b.area - a.area)[0] : undefined;
      const peak = group[native?.index ?? part.peakIndex]!;
      const region = native?.sample ?? part;
      const item = row("exposure/" + groupsKey(action) + "/" + part.key + (patch ? "/" + part.peakIndex : ""));
      item.targeted ||= Boolean(requested || input.problemDigests?.includes(peak.sha256Hex));
      const prior = group.find(f => f.view === peak.view && f.phase === "before");
      const priorShare = prior?.study.parts.find(p => p.key === region.key)?.share;
      item.exposure = { ...part, ...region,
        ...(!patch && prior && peak.phase === phase ? { shareGain: region.share - (priorShare ?? 0) } : {}), peakIndex: native?.index ?? part.peakIndex,
        priority: part.priority, partial: peak.study.partial,
        ...(action ? { action: label(action) } : {}), ...(peak.phase ? { phase: peak.phase } : {}) };
      for (const sample of patch ? [peak] : group) {
        if (sample.study.parts.some(p => p.key === part.key)) item.views.add(sample.view);
      }
      // Leave room around the measured surface for neighboring contact cues.
      const [l, t, r, b] = region.bounds;
      const x = (r - l) / 3, y = (b - t) / 3;
      item.detail = { original: peak.original, sha256Hex: peak.sha256Hex, view: peak.view,
        bounds: [Math.max(0, l - x), Math.max(0, t - y), Math.min(1, r + x), Math.min(1, b + y)],
        ...(peak.tick !== undefined ? { tick: peak.tick } : {}) };
    }
  }
  function groupsKey(action: string) { return action ? sha256Hex(action).slice(0, 12) : "main"; }
  const crops: UserPromptImageAttachment[] = [];
  // Never displace an original or report an unsent detail.
  const available = Math.max(0, REFINEMENT_IMAGE_TARGET - userAttachments.length);
  const detailBudget = runs.length ? Math.floor(available / 2) : available;
  const peakMoment = (exposure?: { action?: string; phase?: string }) =>
    Number(Boolean(exposure?.action && (exposure.phase === "peak" ||
      (exposure.phase === "after" && runs.some(run => run.id === exposure.action && run.mode === "discrete")))));
  const attention = (e?: Exposure & { shareGain?: number }) =>
    e ? e.priority * (1 + Math.sqrt(Math.max(0, e.shareGain ?? 0))) : 0;
  const focus = [...rows.values()].map(item => {
    const { id, selected, targeted, detail, model } = item;
    const projectedArea = detail ? area(detail.bounds) : 0;
    const observedViews = item.views.size;
    const source = model && { slotId: model.slotId, jobKey: model.jobKey, adoptedHash: model.adoptedHash,
      scriptPath: model.scriptPath, copyFromReadOnly: model.retainedScriptPath,
      scriptSourceSha256: model.scriptSourceSha256, seed: model.seed };
    const reported = input.coverage?.items.some(t => t.id === id && t.status === "defect") ?? false;
    return { id, selected, targeted, projectedArea, observedViews, detail, source, exposure: item.exposure, reported };
  }).sort((a, b) => Number(b.selected) - Number(a.selected) || Number(b.targeted) - Number(a.targeted) ||
    Number(b.reported) - Number(a.reported) ||
    peakMoment(b.exposure) - peakMoment(a.exposure) ||
    attention(b.exposure) - attention(a.exposure) ||
    b.projectedArea * b.observedViews - a.projectedArea * a.observedViews);
  // The same visible model often contributes several near-identical submesh
  // boxes. Keep all measurements but attach just the highest priority crop
  // per model unless another part was explicitly requested.
  const illustrated = new Set<string>();
  const priority = new Set<string>();
  const deferred: typeof focus = [];
  const first = focus.filter(item => {
    if (!item.exposure || item.targeted) return true;
    const run = item.exposure.action ?? "";
    if (priority.has(run)) { deferred.push(item); return false; }
    priority.add(run);
    return true;
  });
  const uniqueCrops = new Set<string>();
  for (const { detail, targeted, selected, exposure } of [...first, ...deferred]) {
    input.signal?.throwIfAborted();
    if (!detail || crops.length >= detailBudget) continue;
    const subject = exposure ? exposure.key : detail.modelHash ?? detail.sha256Hex;
    const region = [detail.sha256Hex, ...detail.bounds].join("/");
    if (uniqueCrops.has(region)) continue;
    if (!selected && !targeted && illustrated.has(subject)) continue;
    const bytes = originals.get(detail.sha256Hex);
    if (!bytes) continue;
    const extra = extras.get(detail.sha256Hex);
    if (extra && crops.length + 2 > detailBudget) continue;
    const crop = detailImage(bytes, detail, "Detail " + (crops.length + 1));
    if (crop) {
      if (extra) {
        crops.push(extra);
        extras.delete(detail.sha256Hex);
      }
      crops.push(crop);
      illustrated.add(subject);
      uniqueCrops.add(region);
    }
  }
  const bindingDiffs = current && input.evidenceDir
    ? await reviewBindingReplacement(input.evidenceDir, sourceRev).catch(() => []) : [];
  const findings = bindingDiffs.filter(diff => diff.status !== "ok").map(bindingReviewLine);
  return {
    ...(bindingDiffs.length ? { bindingDiffs } : {}),
    priorityActionIds,
    handoff: {
      sourceRev, artifactDigestHex, artDirection: input.artDirection, visualDirection: input.visualDirection,
      ...(findings.length ? { bindingFindings: findings } : {}),
      gameplay, references, focus, appendedImages: crops.map(c => c.name),
      review: "Exposure rows are estimates of rendered parts, including procedural geometry. Inspect peak and ordinary views, especially partial samples and custom shaders. Never treat keys as slots or estimates as quality. Detail images follow originals in order. Compare actual pixels and contact in motion, including an alternate angle. Projected area may include occlusion. Keep the source version for rollback. Follow newer creator intent when changing direction.",
    },
    crops,
  };
}
