import { expect, it } from "vitest";
import type { PlaytestEvidence } from "@pressmake/protocol";
import { surfaceNotes } from "./surface-feedback.js";

function view(intent: string, positionSample: string, offset = 0) {
  return { sceneAudit: { viewports: [{ viewportId: "desktop", probeDetected: true, modelSurfaces: [{
    mesh: "Shell", material: "Glaze", intent, positionSample, triangles: 64, bounds: [offset, 0, 1, 1],
    missingMaps: ["normalMap"], sourceMaps: ["normalMap"],
  }] }] } } as PlaytestEvidence;
}

it("reports unexplained map loss and unchanged shape samples independently of framing", () => {
  const original = view("unspecified", "ff");
  expect(surfaceNotes(original).join(" ")).toContain("normalMap");
  const moved = surfaceNotes(view("unspecified", "ff", 0.2), original);
  expect(moved.join(" ")).toContain("unchanged mesh samples");
  expect(surfaceNotes(view("custom", "ff", 0.2), original)).toHaveLength(1);
  expect(surfaceNotes(view("procedural", "aa"), original)).toEqual([]);
  expect(surfaceNotes(view("stylized", "ff"))).toEqual([]);
  expect(surfaceNotes({} as PlaytestEvidence, original)).toEqual([]);
});
