import { expect, it } from "vitest";
import { ActionEvidenceSchema } from "./index.js";

const sha = (ch: string) => ch.repeat(64);
const frame = (role: "before" | "peak" | "after", atMs: number, tick: number, ch: string, changedFraction: number) => ({
  path: `experience-abc/${sha(ch)}.png`,
  sha256Hex: sha(ch),
  role,
  atMs,
  uncertaintyMs: 10,
  tick,
  phase: "playing",
  changedFraction,
  changes: [],
});

const baseMotion = {
  id: "lift",
  action: "Lift crate",
  expected: "Arm lifts crate to shelf",
  viewportId: "desktop" as const,
  width: 640,
  height: 360,
  mode: "motion" as const,
  basis: "declared" as const,
  status: "observed" as const,
  reason: "Trusted controls, distinct ordered frames and state consequence differ from idle",
  planDigestHex: sha("1"),
  inputs: [
    { step: 0, control: "KeyE", down: true, atMs: 0 },
    { step: 0, control: "KeyE", down: false, atMs: 400 },
  ],
  frames: [
    frame("before", -20, 10, "a", 0),
    frame("peak", 200, 22, "b", 0.35),
    frame("after", 600, 45, "c", 0.2),
  ],
  idleCompared: true,
  captures: 8,
  elapsedMs: 1200,
};

const diffMetrics = {
  signalEnergy: 80000,
  noiseEnergy: 4000,
  excessEnergy: 76000,
  signalRatio: 20,
  contrastingPixels: 240,
  activePeak: 120000,
  passivePeak: 15000,
  distinct: true,
};

it("accepts legacy action evidence without diagnostics and validates new diagnostics invariants", () => {
  expect(ActionEvidenceSchema.safeParse(baseMotion).success).toBe(true);
  expect(ActionEvidenceSchema.safeParse({
    ...baseMotion,
    diagnostics: {
      outcome: "confirmed",
      transition: "distinct",
      result: "distinct",
      contactVisibility: "unverified",
      failureCode: "none",
      transitionMetrics: diffMetrics,
      resultMetrics: diffMetrics,
      selection: {
        candidateCount: 5,
        anchorMs: 220,
        selectedAtMs: 200,
        anchorDistanceMs: 20,
        selectedExposureScore: 0.82,
        anchorExposureScore: 0.64,
        risingParts: 3,
        unclippedRisingParts: 3,
        clippedRisingParts: 0,
        promotedForExposure: true,
      },
    },
  }).success).toBe(true);

  // Reversible motion returning to idle pose can be observed when outcome and transition are distinct
  expect(ActionEvidenceSchema.safeParse({
    ...baseMotion,
    diagnostics: {
      outcome: "confirmed",
      transition: "distinct",
      result: "indistinct",
      contactVisibility: "unverified",
      failureCode: "none",
      transitionMetrics: diffMetrics,
      resultMetrics: { ...diffMetrics, excessEnergy: 200, signalRatio: 1.05, distinct: false },
    },
  }).success).toBe(true);

  // Restricted outcome-only clue when motion transition is missing/indistinct
  expect(ActionEvidenceSchema.safeParse({
    ...baseMotion,
    status: "insufficient",
    reason: "No distinct intermediate frame at the requested phase",
    frames: [baseMotion.frames[0]!, baseMotion.frames[2]!],
    diagnostics: {
      outcome: "confirmed",
      transition: "missing",
      result: "distinct",
      contactVisibility: "unverified",
      failureCode: "missing_transition",
      resultMetrics: diffMetrics,
    },
  }).success).toBe(true);

  // Discrete action requires not_applicable transition/contactVisibility and distinct result for observed
  const discrete = {
    ...baseMotion,
    mode: "discrete" as const,
    frames: [baseMotion.frames[0]!, baseMotion.frames[2]!],
  };
  expect(ActionEvidenceSchema.safeParse({
    ...discrete,
    diagnostics: {
      outcome: "confirmed",
      transition: "not_applicable",
      result: "distinct",
      contactVisibility: "not_applicable",
      failureCode: "none",
      resultMetrics: diffMetrics,
    },
  }).success).toBe(true);
});

it("rejects inconsistent or unverified diagnostics claims", () => {
  const invalidCases = [
    // Cannot claim confirmed outcome without idle comparison
    {
      ...baseMotion,
      status: "insufficient" as const,
      idleCompared: false,
      diagnostics: { outcome: "confirmed", transition: "missing", result: "unverified", contactVisibility: "unverified" },
    },
    // Cannot claim distinct result without idle comparison
    {
      ...baseMotion,
      status: "insufficient" as const,
      idleCompared: false,
      diagnostics: { outcome: "unverified", transition: "missing", result: "distinct", contactVisibility: "unverified" },
    },
    // Cannot claim distinct result when before and after share identical pixels
    {
      ...baseMotion,
      status: "insufficient" as const,
      frames: [baseMotion.frames[0]!, frame("after", 600, 45, "a", 0)],
      diagnostics: { outcome: "confirmed", transition: "missing", result: "distinct", contactVisibility: "unverified" },
    },
    // Cannot claim distinct transition with only 2 frames
    {
      ...baseMotion,
      status: "insufficient" as const,
      frames: [baseMotion.frames[0]!, baseMotion.frames[2]!],
      diagnostics: { outcome: "confirmed", transition: "distinct", result: "distinct", contactVisibility: "unverified" },
    },
    // Discrete action cannot be observed with indistinct result
    {
      ...baseMotion,
      mode: "discrete" as const,
      frames: [baseMotion.frames[0]!, baseMotion.frames[2]!],
      diagnostics: { outcome: "confirmed", transition: "not_applicable", result: "indistinct", contactVisibility: "not_applicable" },
    },
    // Unavailable without frames cannot claim confirmed outcome
    {
      ...baseMotion,
      status: "unavailable" as const,
      idleCompared: false,
      inputs: [],
      frames: [],
      diagnostics: { outcome: "confirmed", transition: "unverified", result: "unverified", contactVisibility: "unverified" },
    },
    // Unknown contactVisibility value (runtime cannot self-certify contact)
    {
      ...baseMotion,
      diagnostics: { outcome: "confirmed", transition: "distinct", result: "distinct", contactVisibility: "visible" },
    },
  ];
  for (const candidate of invalidCases) {
    expect(ActionEvidenceSchema.safeParse(candidate).success).toBe(false);
  }
});

it("rejects empty claims, incompatible metrics and false exposure counts", () => {
  const diag = { outcome: "confirmed", transition: "distinct", result: "distinct", contactVisibility: "unverified" };
  for (const patch of [
    { status: "unavailable", inputs: [], frames: [], diagnostics: { ...diag, transition: "missing", result: "unverified" } },
    { diagnostics: { ...diag, resultMetrics: { ...diffMetrics, distinct: false } } },
    { diagnostics: { ...diag, transitionMetrics: { ...diffMetrics, distinct: false } } },
    { diagnostics: { ...diag, selection: { candidateCount: 1, risingParts: 2, clippedRisingParts: 3 } } },
  ]) expect(ActionEvidenceSchema.safeParse({ ...baseMotion, ...patch }).success, JSON.stringify(patch)).toBe(false);
});
