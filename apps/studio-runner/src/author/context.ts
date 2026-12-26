import { composeAuthorContext, type AuthorContextInput } from "@pressmake/core/authoring";
import * as protocol from "@pressmake/protocol";
import type { ComposeContext } from "./control.js";
import { digest, instructions } from "./tools.js";

const capabilities = protocol.cloudHostCapabilities({
  cloudWorkspace: { available: true, reason: "Restricted virtual project files and sealed previews" },
  managedBilling: { available: true, reason: "Metered per authorized route" },
});
const ruleGuidance = "GAMEPLAY_RULE_GUIDANCE" in protocol && typeof protocol.GAMEPLAY_RULE_GUIDANCE === "string"
  ? protocol.GAMEPLAY_RULE_GUIDANCE : "";
const host = [
  instructions,
  "The host serializes native esbuild jobs in one isolated slot. Use only the restricted project VFS.",
  "Private review frames are device diagnostics. Only the independent checker can certify boot or play.",
].join("\n");

export function defaultComposeContext(input: Parameters<ComposeContext>[0], pinned?: string) {
  const current = compose(input);
  if (pinned && pinned !== current.policyDigest) {
    const previous = compose(input, "cloud-v0.3.4");
    if (previous.policyDigest === pinned) return previous;
  }
  // The engine compares the full digest before using the result, including
  // for custom composers. An unknown policy never falls back to a new one.
  return current;
}

function compose(input: Parameters<ComposeContext>[0], recovery?: "cloud-v0.3.4") {
  const availableMedia = Object.entries(input.mediaPolicy).flatMap(([kind, route]) =>
    route.choice.mode === "explicit" && input.capabilities.includes(route.choice.provider) ? [kind] : []);
  const edits = [...(input.priorEdits ?? []), ...(input.edit !== null ? [input.edit] : [])];
  const common: AuthorContextInput = {
    brief: input.brief, engine: input.engine, capabilities,
    edit: edits,
    ...(input.skeleton ? { skeleton: input.skeleton } : {}),
    locks: input.locks.flatMap((statement, i) => statement.trim() ? [{
      id: "constraint-" + (i + 1), category: "rule" as const, lockedAtRevision: 1, statement,
    }] : []),
    // The router enforces the full serialized request budget, including long briefs.
    maxTokens: 64_000,
  };
  const forPhase = (phase: NonNullable<AuthorContextInput["phase"]>) =>
    composeAuthorContext({ ...common, phase, availableMedia: phase === "repair" ? [] : availableMedia }, "cloud", recovery);
  // Pin both legal phases up front. A compiler repair changes the prompt but
  // must not let a reclaimed job silently switch its policy or deployed routes.
  const initial = forPhase(input.edit === null ? "create" : "edit");
  const repair = forPhase("repair");
  // Decisions are already bound by the checkpoint digest. Reapply the
  // creator's answers to the shared permission policy, never model questions.
  // Keep the original deployment fingerprint stable across a decision.
  const current = input.decisions?.length ? composeAuthorContext({
    ...common, phase: input.phase, edit: [...edits, ...input.decisions],
    availableMedia: input.phase === "repair" ? [] : availableMedia,
  }, "cloud", recovery) : input.phase === "repair" ? repair : initial;
  // Add the shared rule instructions once. Keep the host policy stable for
  // outstanding author leases. The request digest binds the actual prompt.
  const guidance = ruleGuidance && !recovery ? [
    current.system.includes(ruleGuidance) || current.context.includes(ruleGuidance) ? "" : ruleGuidance,
    "Cloud rule diagnostics support key and tap sequences. Expose scalar metrics in getSnapshot().metrics before and after input. Boot and device motion alone cannot verify a gameplay rule.",
  ].filter(Boolean) : [];
  return {
    ...current, includesBrief: true, system: [current.system, host, ...guidance].join("\n\n"),
    policyDigest: digest({ initial, repair, host, media: input.mediaPolicy, license: input.mediaLicense ?? null }),
    sharedPolicyDigest: current.policyDigest,
  };
}
