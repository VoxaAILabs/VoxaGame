import { composeAuthorContext, type AuthorContextInput } from "@pressmake/core/authoring";
import { cloudHostCapabilities } from "@pressmake/protocol";
import type { ComposeContext } from "./control.js";
import { digest, instructions } from "./tools.js";

const capabilities = cloudHostCapabilities({
  cloudWorkspace: { available: true, reason: "Restricted virtual project files and sealed previews" },
  managedBilling: { available: true, reason: "Metered per authorized route" },
});
const host = [
  instructions,
  "The host serializes native esbuild jobs in one isolated slot. Use only the restricted project VFS.",
  "Private review frames are device diagnostics. Only the independent checker can certify boot or play.",
].join("\n");

export function defaultComposeContext(input: Parameters<ComposeContext>[0]) {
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
  const compose = (phase: NonNullable<AuthorContextInput["phase"]>) =>
    composeAuthorContext({ ...common, phase, availableMedia: phase === "repair" ? [] : availableMedia }, "cloud");
  // Pin both legal phases up front. A compiler repair changes the prompt but
  // must not let a reclaimed job silently switch its policy or deployed routes.
  const initial = compose(input.edit === null ? "create" : "edit");
  const repair = compose("repair");
  // Decisions are already bound by the checkpoint digest. Reapply the
  // creator's answers to the shared permission policy, never model questions.
  // Keep the original deployment fingerprint stable across a decision.
  const current = input.decisions?.length ? composeAuthorContext({
    ...common, phase: input.phase, edit: [...edits, ...input.decisions],
    availableMedia: input.phase === "repair" ? [] : availableMedia,
  }, "cloud") : input.phase === "repair" ? repair : initial;
  return {
    ...current, includesBrief: true, system: current.system + "\n\n" + host,
    policyDigest: digest({ initial, repair, host, media: input.mediaPolicy, license: input.mediaLicense ?? null }),
    sharedPolicyDigest: current.policyDigest,
  };
}
