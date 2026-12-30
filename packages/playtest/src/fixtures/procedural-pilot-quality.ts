import type { PlaytestEvidence } from "@pressmake/protocol";
import { expect } from "vitest";

// The zero-key pilots draw their own geometry without imported models or IBL.
// They can seal a playable revision, but must retain the two-device craft cap.
export function expectProceduralPilotQuality(evidence: PlaytestEvidence, diag: string) {
  const quality = evidence.qualityAssessment;
  expect(quality, diag).toMatchObject({ tier: "playable_needs_polish", score0to10: 5.5 });
  expect(quality?.checks.filter(check => check.required && !check.passed), diag).toEqual([]);
  expect(quality?.rejectionReasons.map(reason => reason.split(": ", 2).join(": ")), diag).toEqual([
    "desktop: MISSING_3D_GLB_ASSETS",
    "desktop: MISSING_PBR_IBL_ENVIRONMENT",
    "mobile: MISSING_3D_GLB_ASSETS",
    "mobile: MISSING_PBR_IBL_ENVIRONMENT",
  ]);
}
