import { canonicalJson, type PlaytestEvidence, type PlaytestProfile } from "@pressmake/protocol";

/** A private desktop preview never qualifies as a checkpoint or a ship check.
 * The blank 3D starter already starts, restarts and increments a metric on Space.
 * Require a live game canvas as well as a same-tick difference from idle. */
export function hasDesktopControlEvidence(
  evidence: PlaytestEvidence,
  profile: PlaytestProfile,
  artifactDigestHex: string,
  suite: string,
  seed: number,
  sceneId: string,
): boolean {
  if (!evidence.hookDetected || evidence.artifactDigestHex !== artifactDigestHex ||
      evidence.testSuiteVersion !== suite || evidence.seed !== seed || evidence.startSceneId !== sceneId ||
      evidence.verificationTrack === "fast_tweak" || evidence.verificationLevel === "boot_smoke_only" ||
      evidence.pageErrors.length || evidence.consoleErrors.length ||
      canonicalJson(evidence.experienceProbe ?? null) !== canonicalJson(profile.experienceProbe ?? null)) return false;
  const desktop = profile.viewports.find(view => view.id === "desktop");
  if (!desktop || !evidence.environments.some(env => env.viewportId === desktop.id &&
      env.viewportWidth === desktop.width && env.viewportHeight === desktop.height) ||
      !evidence.uiLayoutAudit?.some(audit => audit.viewportId === desktop.id &&
        audit.phase === "playing" && audit.dimensions.canvasCredibility === "passed")) return false;
  const checks = ["boot_no_errors", "seed_and_scene_bound", "start_transitions_to_playing", "real_input_moves_player"];
  if (profile.experienceProbe) checks.push("representative_action_replayed");
  return checks.every(id => {
    const matches = evidence.assertions.filter(a => a.viewportId === desktop.id && a.id === id);
    return matches.length === 1 && matches[0]!.passed;
  });
}
