import path from "node:path";
import { isOutsideRoot, probeImageBytes, readRegularFileBounded, sanitizeLocalPathsForStorage } from "@pressmake/core";
import { linkAuthorShots, type AuthorReference, type AuthorShot } from "@pressmake/core/authoring";
import { reviewManifestForEvidence, type PlaytestEvidence, type VisualReviewEvidenceFrame,
  type VisualReviewEvidenceManifest } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { selectManifestFramesForReview, type BlindVisualCriticFrame } from "../../verification/visual-critic.js";
import type { AuthorTarget } from "../author-references.js";

const phases = {
  "gameplay-action": "action", "hud-action": "action", "gameplay-start": "start", "hud-playing": "start",
  "gameplay-before-input": "before input", "rear-quarter": "alternate view",
} as const;

function describe(frame: VisualReviewEvidenceFrame, manifest: VisualReviewEvidenceManifest, label: string) {
  const viewport = frame.id.startsWith("mobile-landscape-") ? "mobile-landscape" :
    frame.id.startsWith("mobile-") ? "mobile" : frame.id.startsWith("desktop-") ? "desktop" : manifest.viewport.id;
  const role = frame.kind === "hud_frame" ? "hud_overlay" : frame.kind === "clean_frame" ? "clean_gameplay" : "action_burst";
  const camera = frame.cameraLabel && Object.hasOwn(phases, frame.cameraLabel) ? frame.cameraLabel as keyof typeof phases : undefined;
  const shot: AuthorShot = { label, role, viewport, ...(camera ? { phase: phases[camera] } : {}) };
  return { shot, camera, tick: frame.tick, timestampMs: frame.timestampMs, sha256Hex: frame.sha256Hex };
}

/** Reproduce the host's selection and check each slot independently. Content
 * hashes alone do not distinguish identical pixels on two devices. */
export function packetShots(frames: readonly BlindVisualCriticFrame[], manifest: VisualReviewEvidenceManifest) {
  const selected = selectManifestFramesForReview(manifest.frames, frames.length);
  return frames.map(({ slotLabel, viewport, role, bytes, phase }, index) => {
    const frame = selected[index];
    if (!frame || frame.sha256Hex !== sha256Hex(bytes)) return;
    const row = describe(frame, manifest, slotLabel);
    if (role !== row.shot.role || (viewport && viewport !== row.shot.viewport) ||
        (phase && (phase === "playing" ? "start" : phase) !== row.shot.phase)) return;
    return row;
  });
}

export interface CandidateTargets {
  brief: string;
  read?(): Promise<readonly AuthorTarget[]>;
  /** Refinement targets already accompany the baseline in the author request. */
  attached?: boolean;
}

function capturedManifest(evidence: PlaytestEvidence) {
  const captures = evidence.visualReviewManifests;
  const manifest = captures?.length === 1 ? captures[0] : reviewManifestForEvidence(evidence);
  if (!manifest || manifest.artifactDigestHex !== evidence.artifactDigestHex || manifest.seed !== evidence.seed) return;
  if (captures && captures.some(m => !evidence.environments.some(env => env.viewportId === m.viewport.id &&
      env.viewportWidth === m.viewport.width && env.viewportHeight === m.viewport.height))) return;
  return manifest;
}

/** Read only selected originals from this build's evidence tree. Reuse the
 * four existing image slots. No browser launch, media submission or wait. */
export async function candidateShots(input: {
  targets: CandidateTargets;
  evidence: PlaytestEvidence;
  root: string;
  evidenceDir: string;
  sourceRev: string;
  seed: number;
  scene: string;
  keyFrame?: string | undefined;
  signal?: AbortSignal | undefined;
}) {
  const { targets, evidence, root, evidenceDir, sourceRev, signal } = input;
  const resolved = await targets.read?.() ?? [];
  if (!resolved.length && !input.keyFrame) return;
  const references = resolved.map(t => t.reference);
  const manifest = evidence.startSceneId === input.scene && evidence.seed === input.seed ? capturedManifest(evidence) : undefined;
  const picks = manifest?.frames.map((frame, i) => ({ frame, ...describe(frame, manifest, String(i)) })) ?? [];
  const choices = picks.map(p => p.shot);
  const wanted = new Set(linkAuthorShots(targets.brief, choices, references).flatMap(r => r.matches));
  const order = (shot: AuthorShot) => wanted.has(shot) ? 0 : shot.phase === "action" ?
    shot.role === "clean_gameplay" ? 1 : 2 : shot.phase === "before input" ? 3 : 4;
  const ordered = picks.filter(p => p.shot.phase).sort((a, b) => order(a.shot) - order(b.shot));
  const frames: { name: string; dataUrl: string }[] = [];
  const captures: ReturnType<typeof describe>[] = [];
  const views = new Set<string>();
  const add = async (entry: typeof picks[number]) => {
    const { frame, shot } = entry;
    const key = [shot.viewport, shot.role, shot.phase].join("/");
    if (views.has(key) || frames.length >= 4 || path.isAbsolute(frame.relPath)) return;
    views.add(key);
    const file = path.resolve(root, frame.relPath);
    if (isOutsideRoot(path.relative(evidenceDir, file))) return;
    try {
      const bytes = await readRegularFileBounded(file, 1_500_000, signal);
      if (sha256Hex(bytes) !== frame.sha256Hex) return;
      const info = probeImageBytes(bytes, { stillOnly: true });
      if (info.mediaType !== "image/png") return;
      const label = "Capture " + (frames.length + 1);
      const captured = describe(frame, manifest!, label);
      captured.shot.width = info.width;
      captured.shot.height = info.height;
      captures.push(captured);
      frames.push({ name: [label, shot.viewport, entry.camera].join(" "), dataUrl: "data:image/png;base64," + bytes.toString("base64") });
    } catch {
      signal?.throwIfAborted();
    }
  };
  // Reserve a primary shot per device even for identical ticks and bytes.
  for (const viewport of ["desktop", "mobile", "mobile-landscape"]) {
    const first = ordered.find(p => p.shot.viewport === viewport);
    if (first) await add(first);
  }
  for (const entry of ordered) await add(entry);
  const generated = !targets.attached && resolved.find(t => t.reference.source === "generated-study");
  const comparison = {
    sourceRev, artifactDigestHex: evidence.artifactDigestHex, seed: evidence.seed, inputTraceDigest: manifest?.inputTraceDigest,
    ...(input.keyFrame ? { keyFrame: sanitizeLocalPathsForStorage(input.keyFrame) } : {}),
    captures,
    targets: shotLinks(targets.brief, captures.map(c => c.shot), references),
    guidance: (references.length ? "Match target ordinal in author attachments or the separate generated study. " :
      "Key frame is editable design intent only. ") +
      "Compare size, contrast and visible consequences only if view and pose agree. No exact lens match. Missing or mismatched shots are unverified. Replay the same input and viewport.",
  };
  return { frames, comparison, ...(generated ? { authorReferenceDataUrl: generated.image.dataUrl } : {}) };
}

export function shotLinks(brief: string, shots: readonly AuthorShot[], references: readonly AuthorReference[]) {
  return linkAuthorShots(brief, shots, references).map(({ matches, ...target }) => ({
    ...target, views: matches.map(s => s.label),
    status: !matches.length ? "no comparable capture" : target.role === "unclassified" ? "check role first" : "check angle and pose",
  }));
}
