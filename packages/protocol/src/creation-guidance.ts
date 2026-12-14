import type { CreationDepthMode } from "./deep-creation.js";
import type { PlaytestEvidence } from "./playtest.js";

export function requiresExperienceProbe(input: { originalCreate: boolean; visibleTurn: boolean; baselineHasProbe: boolean }) {
  return input.originalCreate || (input.visibleTurn && input.baselineHasProbe);
}

export function firstPlayablePolicy(depth: CreationDepthMode, three: boolean, prompt: string) {
  const fast = depth === "fast-prototype";
  const deep = depth === "deep-aaa";
  const goal = fast ? "Aim for a runnable entry in ~60s. Stop once the representative slice is verified."
    : deep ? "Offer an interactive preview early. Use a soft 4–8 minute first-pass target if needed, with no minimum wait."
    : "Offer an interactive preview early. Aim for a verified first playable in 1–3 minutes.";
  const verification = "Define design-constraints.json.experienceProbe for a representative action. Verify start, input, result and restart on desktop and touch before formal visual review.";
  const presentation = three && requiresRealisticLighting(prompt)
    ? "Choose one lighting owner. Bind a compatible lookSpec with verified permitted local resources, or self-manage local environment reflections, key/fill lights, cast or contact shadows, varied roughness and exposure. Inspect the focal object, contact surface and background in motion in both viewports. Never fetch implicit HDRIs."
    : "";
  const finish = fast ? "Leave optional work for a later turn." :
    "Resolve the largest first-view gap before sealing. Report unmet requirements. Preserve playable controls and defer secondary polish to the separately budgeted review.";
  return { goal, verification, presentation, finish };
}

export function requiresRealisticLighting(prompt: string) {
  const text = prompt.normalize("NFKC").replace(/\b(?:no|without|avoid|not|non[- ]?)\s*(?:photo[- ]?)?realism|\b(?:no|without|avoid|not|non[- ]?)\s*(?:photorealistic|realistic|pbr|reflections?|dynamic shadows?)|(?:不要|非|拒绝)(?:写实|真实感|反射|动态阴影)/giu, "");
  if (/像素|无光(?:照)?风格|卡通|赛璐璐|\b(?:unlit|pixel[- ]art|cartoon|cel[- ]shaded)\b/iu.test(text)) return false;
  return /写实|逼真|照片级|真实感|动态(?:光影|阴影)|环境反射|镜面反射|\b(?:photo[- ]?realis(?:m|tic)|realistic|PBR|physically[- ]based (?:rendering|materials?)|reflections?|dynamic (?:lighting|shadows?))\b/iu.test(text);
}

/** Delivery gaps only. A technically playable draft and a visually complete game are separate outcomes. */
export function lightingGaps(ev: Pick<PlaytestEvidence, "sceneAudit" | "visualAssessment" | "artifactDigestHex">) {
  const assessment = ev.visualAssessment?.artifactDigestHex === ev.artifactDigestHex ? ev.visualAssessment : undefined;
  const audit = ev.sceneAudit ?? assessment?.sceneAudit;
  if (!audit?.probeDetected || !audit.viewports.length) return ["Lighting pending verification: inspect the primary view in motion on both devices."];
  const gaps: string[] = [];
  for (const view of audit.viewports) {
    const vp = assessment?.viewportEvidence?.find(v => v.viewportId === view.viewportId);
    const ibl = view.environmentActive ?? vp?.telemetry.iblLoaded;
    const shadow = view.shadowMapEnabled && view.activeShadowLightCount > 0 &&
      view.visibleShadowCasterCount > 0 && view.visibleShadowReceiverCount > 0;
    const prefix = "Lighting gap (" + (view.viewportId ?? "unknown") + "): ";
    if (!view.probeDetected) gaps.push(prefix + "missing scene evidence.");
    else if (view.unlitOpaqueWorldTriangleRatio >= 0.75 && !shadow && !ibl) {
      gaps.push(prefix + Math.round(view.unlitOpaqueWorldTriangleRatio * 100) +
        "% of opaque world triangles unlit, no verified shadows or environment. Relight the focal subject and contact surfaces, add local reflections and layered roughness.");
    } else if (view.activeLightCount !== undefined && (view.activeLightCount < 2 || !ibl || (view.roughnessLayers ?? 0) < 2 ||
        (!shadow && !view.contactShadowObserved))) {
      gaps.push(prefix + "verify local reflections, key/fill, cast or contact shadows and roughness layers in the action view.");
    }
  }
  return gaps;
}
