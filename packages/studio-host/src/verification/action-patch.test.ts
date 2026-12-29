import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cropRgba, decodePngRgba, encodePngRgba, type DecodedRgbaImage } from "@pressmake/core";
import { readActionMedia } from "@pressmake/playtest/kernel";
import {
  ActionEvidenceSchema, MAX_VISUAL_REVIEW_BYTES, type PartStudy, type VisualReviewEvidenceManifest,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { CheckedExperience } from "../host/turn-helpers/experience-review.js";
import { matchedActionFrames } from "./action-frames.js";
import { compareCandidatesBlindAB, createOpenAiCompatibleVisualCriticAdapter } from "./visual-critic.js";

const quote = "Land on the pad";
const rect = { x: 184, y: 72, width: 144, height: 144 };
const width = 512, height = 288;
const defects = ["contact gap", "silhouette tear", "clipping", "text edge", "material seam"] as const;
type Appearance = { kind: typeof defects[number] | "unchanged" | "style" | "occluded"; variant: number };
const plain: Appearance = { kind: "unchanged", variant: 0 };
type Run = Awaited<ReturnType<typeof readActionMedia>>;
type Side = { manifest: VisualReviewEvidenceManifest; checked: CheckedExperience };
let root: string, primary: Run, repeat: Run, reference: Side;

// The same moving lander at three positions. The two feet meet the light pad,
// the top rim and highlight are continuous, and the HUD numeral has intact edges.
function render({ kind, variant }: Appearance, offset: number) {
  const rgba = new Uint8Array(width * height * 4);
  function box(x: number, y: number, w: number, h: number, color: number[]) {
    for (let row = y; row < y + h; row++) {
      for (let col = x; col < x + w; col++) {
        rgba.set(color, ((row + height / 2) * width + col + width / 2 + offset) * 4);
      }
    }
  }
  const sky = [16, 22, 38, 255], white = [246, 251, 252, 255], dark = [21, 31, 51, 255];
  const colors = [[45, 144, 173], [130, 110, 186], [184, 105, 65], [36, 155, 99], [193, 93, 146], [84, 148, 79]];
  const paint = [...colors[kind === "style" ? variant : 0]!, 255];
  box(-width / 2 - offset, -height / 2, width, height, sky);
  box(-66 - offset, 28, 132, 4, white);
  box(-58 - offset, 32, 116, 12, [47, 71, 99, 255]);
  box(-32, -28, 64, 48, white);
  box(-28, -24, 56, 40, paint);
  box(-24, -20, 48, 3, white);
  for (const x of [-24, 12]) box(x, 20, 12, 8, white);
  box(-12, -13, 24, 26, dark);
  for (const y of [-10, -2, 6]) box(-8, y, 16, 4, white);
  for (const x of [-8, 4]) box(x, -10, 4, 20, white);
  const thickness = variant + 1;
  switch (kind) {
    case "contact gap": box(-24, 28 - thickness, 12, thickness, sky); break;
    case "silhouette tear": box(8, -28, 12, thickness, sky); break;
    case "clipping": box(-32, -8, thickness + 1, 12, dark); break;
    case "text edge": box(8 - thickness, -6, thickness, 12, dark); break;
    case "material seam": box(-8, -20, thickness, 3, dark); break;
    case "occluded": box(-36, -32, 72, 60, dark); break;
  }
  return { width, height, rgba };
}

async function media(image: DecodedRgbaImage) {
  const bytes = encodePngRgba(image), digest = sha256Hex(bytes);
  const name = "experience-fixture/" + digest + ".png";
  await writeFile(path.join(root, name), bytes);
  return { path: name, sha256Hex: digest };
}

// Reopen through the production verifier, including the pixel comparison
// against the original, before the selector or HTTP adapter sees a fixture.
async function run(appearance: Appearance, secondary = false, offset = 0) {
  const positions = secondary ? [-144, 48, 144] : [-120, offset, 120];
  const start = render(plain, positions[0]!);
  const frames = [];
  for (const [i, role] of ["before", "peak", "after"].entries()) {
    const image = i === 0 ? start : render(i === 1 ? appearance : plain, positions[i]!);
    let changed = 0;
    for (let p = 0; p < image.rgba.length; p += 4) {
      if (image.rgba[p] !== start.rgba[p] || image.rgba[p+1] !== start.rgba[p+1] ||
          image.rgba[p+2] !== start.rgba[p+2]) changed++;
    }
    frames.push({
      ...await media(image), role, phase: "playing", tick: 10 + i * 10,
      atMs: [-30, secondary ? 260 : 160, 420][i], uncertaintyMs: 8,
      changedFraction: changed / (width * height), changes: [],
      ...(i === 1 && !secondary ? {
        crop: { ...rect, ...await media(cropRgba(image, rect.x, rect.y, rect.width, rect.height)) },
      } : {}),
    });
  }
  const evidence = ActionEvidenceSchema.parse({
    id: secondary ? "private-probe-92" : "private-probe-91", action: quote, expected: "landed", width, height, viewportId: "desktop",
    basis: "declared", status: "observed", reason: "Landed", mode: "motion", idleCompared: true,
    captures: 5, elapsedMs: 500, planDigestHex: (secondary ? "2" : "1").repeat(64),
    inputs: [true, false].map(down => ({ step: 0, control: "Space", down, atMs: down ? 0 : 300 })),
    diagnostics: { outcome: "confirmed", transition: "distinct", result: "distinct", contactVisibility: "unverified" },
    frames,
  });
  return readActionMedia(root, evidence, new AbortController().signal);
}

function side(first: Run, id = "b", other = repeat): Side {
  const artifactDigestHex = id.repeat(64);
  const kinds = ["clean_frame", "hud_frame", "burst_frame"] as const;
  return {
    manifest: {
      schemaVersion: 2, artifactDigestHex, seed: 42, backend: "webgl2", qualityTier: "high-desktop",
      viewport: { id: "desktop", width, height, dpr: 1 }, exposure: 1, createdAt: "2026-12-14T00:00:00.000Z",
      frames: first.frames.map(({ path: relPath, sha256Hex: digest, tick }, i) => ({
        id: "private-version-17-" + i, relPath, sha256Hex: digest, tick, timestampMs: 100 * i, kind: kinds[i]!,
      })),
    },
    checked: { artifactDigestHex, actions: [first, other], frames: [], views: [], issues: [] },
  };
}

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "pm-native-pair-"));
  await mkdir(path.join(root, "experience-fixture"));
  primary = await run(plain);
  repeat = await run(plain, true);
  reference = side(primary, "a");
});

afterAll(async () => { await rm(root, { recursive: true, force: true }); });

// Simulate a fixed 144px review tile with a box filter. The evaluator receives
// only PNGs, no label, crop coordinate, order or score. Count high-contrast
// luminance losses, ignoring palette swaps of comparable brightness.
function tile(bytes: Buffer) {
  const { width, height, rgba } = decodePngRgba(bytes);
  const step = Math.ceil(Math.max(width, height) / 144);
  const values = new Float32Array(width * height / (step * step));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const k = Math.floor(y / step) * (width / step) + Math.floor(x / step);
      values[k]! += (0.2126 * rgba[i]! + 0.7152 * rgba[i+1]! + 0.0722 * rgba[i+2]!) / (step * step);
    }
  }
  return values;
}

function signal(images: Buffer[]) {
  const n = images.length / 2;
  for (let i = 0; i < n; i++) {
    const left = tile(images[i]!), right = tile(images[i+n]!);
    let missingLeft = 0, missingRight = 0;
    for (let j = 0; j < left.length; j++) {
      if (left[j]! - right[j]! > 70) missingRight++;
      if (right[j]! - left[j]! > 70) missingLeft++;
    }
    if (Math.max(missingLeft, missingRight) >= 3) return missingLeft > missingRight ? "right" : "left";
  }
  return "tie";
}

type Options = {
  seed?: 0 | 2; limit?: number; approved?: boolean; authorized?: () => boolean;
  main?: "B" | "A" | "tie"; baseline?: Side;
};

async function compare(candidate: Side, options: Options = {}) {
  const baseline = options.baseline ?? reference;
  const seed = options.seed ?? 2;
  const calls: { images: Buffer[]; text: string; bytes: number }[] = [];
  const adapter = createOpenAiCompatibleVisualCriticAdapter({
    baseUrl: "https://example.invalid", apiKey: "unused", modelId: "blind",
    async fetchImpl(_, init) {
      const body = JSON.parse(String(init!.body));
      const images: Buffer[] = body.messages[1].content.flatMap((part: { image_url?: { url: string } }) =>
        part.image_url ? [Buffer.from(part.image_url.url.split(",")[1]!, "base64")] : []);
      const text = JSON.stringify(body, (key, value) => key === "url" ? "" : value);
      calls.push({ images, text, bytes: images.reduce((n, image) => n + image.byteLength, 0) });
      // Script only the prerequisite main vote. Score the action read from the actual wire images.
      const main = options.main ?? "B";
      const winner = calls.length > 1 ? signal(images) : main === "tie" ? "tie" :
        (main === "B") === (seed === 0) ? "left" : "right";
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        winner, scoreDelta: winner === "tie" ? 0 : winner === "left" ? -7 : 7, rationale: "private-prior-score-93",
      }) } }] });
    },
  });
  const result = await compareCandidatesBlindAB({
    candidateAId: "private-rev-12", candidateBId: "private-round-5",
    manifestA: baseline.manifest, manifestB: candidate.manifest, evidenceBaseDirA: root, evidenceBaseDirB: root,
    originalPrompt: quote, maxFramesPerCandidate: options.limit ?? 4, orderSeed: seed,
    actions: { baseline: baseline.checked, candidate: candidate.checked, quotes: [quote], authorized: options.authorized ?? (() => true) },
    adapter: { ...adapter, approvedReviewGroups: options.approved ?? true },
  });
  return { result, calls };
}

function withoutCrop(action: Run): Run {
  return { ...action, frames: action.frames.map(({ crop: _crop, ...frame }) => frame) };
}

function select(other: Run, limit = 4, first = primary, extra = repeat) {
  return matchedActionFrames(side(first, "a", extra).checked, side(other, "b", extra).checked, [quote], limit);
}

function expectUnchanged(action: Run, limit = 4) {
  const original = select(withoutCrop(action), limit);
  expect(original.length).toBeGreaterThan(0);
  expect(select(action, limit)).toEqual(original);
}

function checkPixels(full: Buffer, detail: Buffer) {
  const source = decodePngRgba(full), patch = decodePngRgba(detail);
  expect([patch.width / rect.width, patch.height / rect.height]).toEqual([1, 1]);
  for (let y = 0; y < patch.height; y++) {
    const start = ((y + rect.y) * source.width + rect.x) * 4;
    const row = source.rgba.subarray(start, start + patch.width * 4);
    expect(Buffer.from(row).equals(patch.rgba.subarray(y * patch.width * 4, (y + 1) * patch.width * 4))).toBe(true);
  }
}

describe("native action detail in the second blind batch", () => {
  it("compares ten small defects, five unchanged pairs and five legitimate color treatments", async () => {
    const cases: Appearance[] = [
      ...defects.flatMap(kind => [0, 1].map(variant => ({ kind, variant }))),
      ...Array.from({ length: 5 }, (_, variant) => ({ kind: "unchanged" as const, variant })),
      ...Array.from({ length: 5 }, (_, variant) => ({ kind: "style" as const, variant: variant + 1 })),
    ];
    const counts = { full: 0, patch: 0, falsePositives: 0, addedFalsePositives: 0 };
    const breakdown: Record<string, number[]> = {};
    for (const [index, appearance] of cases.entries()) {
      const unchanged = appearance.kind === "unchanged";
      const positive = !unchanged && appearance.kind !== "style";
      const candidate = await run(unchanged ? { kind: "style", variant: appearance.variant } : appearance);
      const base = unchanged ? candidate : primary;
      const seed = index % 2 === 0 ? 2 : 0;
      const options = { seed, baseline: side(base, "a") } as const;
      const full = await compare(side(withoutCrop(candidate)), options);
      const patched = await compare(side(candidate), options);
      expect(full.calls).toHaveLength(2);
      expect(patched.calls.length - full.calls.length).toBe(0);
      expect(patched.calls[0]).toEqual(full.calls[0]);
      const control = full.calls[1]!, detail = patched.calls[1]!;
      expect(detail.images).toHaveLength(8);
      expect(detail.images.length).toBeLessThanOrEqual(control.images.length);
      expect(detail.bytes).toBeLessThanOrEqual(Math.min(MAX_VISUAL_REVIEW_BYTES, control.bytes));
      expect(control.text).not.toContain("native_patch");
      expect(detail.text.match(/native_patch/g)).toHaveLength(1);
      expect(detail.text).toMatch(/normal-distance.*1:1 source pixels/);
      for (const packet of patched.calls) {
        expect(packet.text).not.toMatch(/private-|experience-fixture|presentedOrder|digest|planDigestHex|sha256Hex|candidate[AB]Id|\b[ab]{64}\b/i);
      }
      const order = seed === 2 ? [base, candidate] : [candidate, base];
      for (const [i, action] of order.entries()) {
        const start = i * 4;
        const [peak, patch, after, before] = detail.images.slice(start, start + 4);
        expect([peak, after, before]).toEqual([action.frames[1]!.bytes, action.frames[2]!.bytes, action.frames[0]!.bytes]);
        expect(control.images[start + 1]).toEqual(repeat.frames[1]!.bytes);
        checkPixels(peak!, patch!);
      }
      expect(full.result.ok && patched.result.ok).toBe(true);
      const seenFull = full.result.ok && full.result.pairwise.winner === "A";
      const seenPatch = patched.result.ok && patched.result.pairwise.winner === "A";
      const row = breakdown[appearance.kind] ??= [0, 0];
      row[0]! += Number(seenFull);
      row[1]! += Number(seenPatch);
      if (positive) {
        counts.full += Number(seenFull);
        counts.patch += Number(seenPatch);
      } else {
        expect(signal(detail.images)).toBe("tie");
        counts.falsePositives += Number(seenPatch);
        counts.addedFalsePositives += Number(seenPatch && !seenFull);
      }
    }
    console.info("Native action evaluation (full only, with patch)", JSON.stringify({ breakdown, counts }));
    expect(cases).toHaveLength(20);
    expect(counts.patch - counts.full).toBeGreaterThanOrEqual(2);
    expect(counts.addedFalsePositives).toBeLessThanOrEqual(1);
    expect(counts.falsePositives).toBe(0);
    for (const kind of defects) expect(breakdown[kind]![1]).toBe(2);
  });

  it("keeps the same blind permutation in both reads and selects the same pixels on reversal", async () => {
    const variant = await run({ kind: "silhouette tear", variant: 1 });
    const a = await compare(side(variant), { seed: 2 }), b = await compare(side(variant), { seed: 0 });
    expect(a.result).toMatchObject({ ok: true, pairwise: { winner: "A", presentedOrder: ["A", "B"] } });
    expect(b.result).toMatchObject({ ok: true, pairwise: { winner: "A", presentedOrder: ["B", "A"] } });
    for (const [i, packet] of a.calls.entries()) {
      const n = packet.images.length / 2;
      expect(b.calls[i]!.images).toEqual([...packet.images.slice(n), ...packet.images.slice(0, n)]);
      expect(b.calls[i]!.text).toBe(packet.text);
    }
    expect(select(variant)).toEqual(select(primary, 4, variant).map(({ a, b, ...rest }) => ({ ...rest, a: b, b: a })));
  });

  it("does not expand a three-pair sequence, drop endpoints or take another action's primary slot", () => {
    const only = { ...reference.checked, actions: [primary] };
    const candidate = { ...side(primary).checked, actions: [primary] };
    for (const limit of [3, 4]) {
      expect(matchedActionFrames(only, candidate, [quote], limit).map(p => p.role)).toEqual(["peak", "after", "before"]);
    }
    for (const limit of [1, 2, 3]) expectUnchanged(primary, limit);
    const second = { ...repeat, action: "Jump" };
    const multi = matchedActionFrames({ ...only, actions: [primary, second] },
      { ...candidate, actions: [primary, second] }, [quote, "Jump"], 4);
    expect(multi.map(p => p.quote)).toEqual([quote, "Jump", quote, "Jump"]);
    expect(multi.every(p => !p.scope)).toBe(true);
  });

  it("never spends more bytes than the displaced pair", () => {
    const extra = { ...repeat, width: 90, height: 160, viewportId: "mobile" as const, frames: repeat.frames.map(f => {
      const bytes = encodePngRgba({ width: 90, height: 160, rgba: new Uint8Array(90 * 160 * 4).fill(f.tick) });
      return { ...f, bytes, sha256Hex: sha256Hex(bytes) };
    }) };
    expect(extra.frames[1]!.bytes.length).toBeLessThan(primary.frames[1]!.crop!.bytes.length);
    expect(select(primary, 4, primary, extra)).toEqual(select(withoutCrop(primary), 4, primary, extra));
  });

  it("supports a matched discrete after frame without converting result-only clues", () => {
    const discrete = (run: Run): Run => ({
      ...run, mode: "discrete", frames: [run.frames[0]!, { ...run.frames[1]!, role: "after" }],
      diagnostics: { outcome: "confirmed", result: "distinct", transition: "not_applicable", contactVisibility: "not_applicable" },
    });
    const first = discrete(primary), extra = discrete(repeat);
    const paired = select(first, 3, first, extra);
    expect(paired.map(p => p.scope ?? p.role)).toEqual(["after", "native_patch", "before"]);
    const restricted = { ...first, status: "insufficient" as const };
    const clue = matchedActionFrames({ ...reference.checked, actions: [restricted] },
      { ...side(first).checked, actions: [first] }, [quote], 4);
    expect(clue.map(p => p.scope)).toEqual(["result_only", "result_only"]);
  });

  it.each([
    "wrong plan", "viewport", "pixel scale", "time", "phase", "unsealed pixels", "corrupt original",
    "missing bytes", "missing crop", "other region", "scaled detail", "unconfirmed",
  ])("keeps ordinary evidence on %s", (reason) => {
    const run = { ...primary, frames: primary.frames.map(f => ({ ...f })) };
    const peak = run.frames[1]!;
    switch (reason) {
      case "wrong plan": run.planDigestHex = "3".repeat(64); break;
      case "viewport": run.width += 1; break;
      case "pixel scale": {
        const bytes = encodePngRgba({ width: width / 2, height: height / 2, rgba: new Uint8Array(width * height) });
        Object.assign(peak, { bytes, sha256Hex: sha256Hex(bytes) });
        break;
      }
      case "time": peak.atMs += 17; break;
      case "phase": peak.phase = "menu"; break;
      case "unsealed pixels": peak.sha256Hex = "9".repeat(64); break;
      case "corrupt original": peak.bytes = Buffer.from("corrupt"); peak.sha256Hex = sha256Hex(peak.bytes); break;
      case "missing bytes": Reflect.deleteProperty(peak, "bytes"); break;
      case "missing crop": Reflect.deleteProperty(peak, "crop"); break;
      case "other region": peak.crop = { ...peak.crop!, x: rect.x + 1 }; break;
      case "scaled detail": peak.crop = { ...peak.crop!, bytes: peak.bytes, sha256Hex: peak.sha256Hex }; break;
      case "unconfirmed": run.idleCompared = false; break;
    }
    expectUnchanged(run);
  });

  it("requires actual visible action pixels and refuses mismatched or occluded depth observations", async () => {
    expectUnchanged(await run({ kind: "occluded", variant: 0 }));
    expectUnchanged(await run(plain, false, 12));
    const study: PartStudy = { version: 1, method: "depth-grid", grid: [128, 72], partial: false, parts: [{
      key: "p01234567", bounds: [0.4, 0.4, 0.6, 0.6], share: 0.04, distance: 2, visibleTriangles: 5,
      dominantFace: 0.5, edgeShare: 0.3, cues: ["focal"], priority: 0.5,
    }] };
    const observed = (partStudy: PartStudy): Run => ({
      ...primary, frames: primary.frames.map(f => f.role === "peak" ? { ...f, partStudy } : f),
      diagnostics: { ...primary.diagnostics!, selection: { candidateCount: 2, risingParts: 1, unclippedRisingParts: 1 } },
    });
    const first = observed(study);
    expect(select(first, 4, first)[1]?.scope).toBe("native_patch");
    for (const second of [primary, observed({ ...study, partial: true }), observed({ ...study, parts: [] }),
      observed({ ...study, parts: [{ ...study.parts[0]!, key: "p00000000" }] }),
      observed({ ...study, parts: [{ ...study.parts[0]!, cues: ["layered", "focal"] }] })]) {
      expect(select(second, 4, first)).toEqual(select(withoutCrop(second), 4, first));
    }
  });

  it("admits touching time brackets but skips a drifted endpoint and preserves the wire budget", async () => {
    const atBoundary = { ...primary, frames: primary.frames.map(f => ({ ...f, atMs: f.atMs + 16 })) };
    expect(select(atBoundary)[1]?.scope).toBe("native_patch");
    atBoundary.frames[0]!.atMs++;
    expectUnchanged(atBoundary);
    const limited = await compare(side(primary), { limit: 3 });
    expect(limited.calls[1]!.images).toHaveLength(6);
    expect(limited.calls[1]!.text).not.toContain("native_patch");
  });

  it("does not request action images after a main tie, loss, wrong artifact or missing permission", async () => {
    const candidate = side(primary);
    for (const main of ["A", "tie"] as const) {
      const { result, calls } = await compare(candidate, { main });
      expect(result).toMatchObject({ ok: true, pairwise: { winner: main } });
      expect(calls).toHaveLength(1);
    }
    expect((await compare(candidate, { approved: false })).calls).toHaveLength(1);
    const wrong = { ...candidate, checked: { ...candidate.checked, artifactDigestHex: "e".repeat(64) } };
    const stale = await compare(wrong);
    expect(stale.calls).toHaveLength(1);
    expect(stale.result.ok).toBe(true);
    const revoked = await compare(candidate, { authorized: () => false });
    expect(revoked.calls).toHaveLength(1);
    expect(revoked.result.ok).toBe(false);
    let authorized = true;
    const late = await compare(candidate, { authorized: () => {
      const current = authorized;
      authorized = false;
      return current;
    } });
    expect(late.calls).toHaveLength(2);
    expect(late.result.ok).toBe(false);
  });
});
