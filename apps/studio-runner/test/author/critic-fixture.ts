import { buildVisualCriticContext } from "@pressmake/core/authoring";

export function criticReply() {
  const side = (score: number) => ({
    dimensionScores: buildVisualCriticContext().dimensions.map(dimension => ({
      dimension, score, rationale: "Clear silhouettes",
    })),
    overallScore: score, minCriticalScore: score, defects: [], unmetUserRequirements: [],
    confidence: 0.9, decision: "visual_passed",
  });
  return {
    left: side(88), right: side(82),
    pair: { winner: "left", scoreDelta: -6, rationale: "Increase contrast on the finish line." },
  };
}
