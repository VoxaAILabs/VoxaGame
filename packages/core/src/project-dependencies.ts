import {
  BROWSER_PROJECT_PATH,
  ReviewedModuleSchema,
  digestReviewedModule,
  type BrowserDependencyDiscovery,
  type ReviewedModule,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { assertLocalNonNetworkRootAsync, readRegularFileBounded, resolveWorkspacePath } from "./sandbox.js";

/**
 * Host-only. Use a private local store outside the authoring workspace.
 * Both the project identity and approvals come from the trusted host. Never
 * pass voxa.project.json as a grant. Revoke the old snapshot before swapping
 * projects/permissions so its adapter and compilation receipts cannot be reused.
 */
export async function loadProjectDependencyOptions(input: {
  cacheDir: string;
  driveHelperPath?: string;
  projectId: string;
  approval: { projectId: string; digests: readonly string[]; revoked: AbortSignal };
  signal?: AbortSignal;
}) {
  const { projectId, approval, cacheDir } = input;
  if (!projectId || approval.projectId !== projectId) throw new Error("Dependency approval belongs to a different project");
  const revoked = approval.revoked;
  const signal = input.signal ? AbortSignal.any([input.signal, revoked]) : revoked;
  signal.throwIfAborted();
  const digests = new Set(approval.digests);
  const approvedDependencies: ReviewedModule[] = [];
  const root = await assertLocalNonNetworkRootAsync(cacheDir, input.driveHelperPath ? { driveHelperPath: input.driveHelperPath } : undefined);
  for (const digest of digests) {
    signal.throwIfAborted();
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid approved dependency digest");
    const file = await resolveWorkspacePath(root, digest + ".json");
    const bytes = await readRegularFileBounded(file, 32 * 1024 * 1024, signal);
    const item = ReviewedModuleSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (digestReviewedModule(item, sha256Hex) !== digest) throw new Error("Offline dependency digest mismatch for " + item.name);
    Object.freeze(item.imports);
    approvedDependencies.push(Object.freeze(item));
  }
  signal.throwIfAborted();
  return Object.freeze({ approvedDependencies: Object.freeze(approvedDependencies), dependencyRevocation: revoked });
}

/** Only public package names, versions and approved digests enter the prompt.
 * Do not copy source, arbitrary license/origin text, or machine paths into it.
 */
export async function projectDependencyGuidance(
  engine: Partial<BrowserDependencyDiscovery>,
  workspaceDir: string,
  signal?: AbortSignal,
): Promise<string> {
  if (!engine.inspectProjectDependencies) return "";
  try {
    const info = await engine.inspectProjectDependencies(workspaceDir, signal);
    const entries = info.approved.map(m => m.name + "@" + m.version);
    const requests = info.requests.map(r => r.name + "@" + r.version + " " + r.status);
    if (!entries.length && !requests.length && !info.issues.length) return "";
    // Surface only the requested closure. The read-only API returns the full catalog.
    const suggestions: string[] = [];
    let remaining = 2048;
    for (const request of info.requests) {
      if (request.status !== "available") continue;
      const added = Object.entries(request.dependencies).filter(([name, digest]) => info.dependencies[name] !== digest);
      if (!added.length) continue;
      const proposal = `For ${request.name} merge into dependencies: ${JSON.stringify(Object.fromEntries(added))}`;
      if (proposal.length > remaining) {
        suggestions.push("More locks require review in the offline catalog.");
        break;
      }
      suggestions.push(proposal);
      remaining -= proposal.length;
    }
    const preview = (items: string[]) => {
      const list = items.slice(0, 12).join(", ");
      return list.slice(0, 512) + (items.length > 12 || list.length > 512 ? " …" : "");
    };
    return [
      `Offline modules in ${BROWSER_PROJECT_PATH}. Prefer engine imports. Never run installs.`,
      entries.length ? "Approved: " + preview(entries) : "",
      requests.length ? "Requests (inactive until locked): " + preview(requests) : "",
      info.issues.length ? "Check missing or mismatched dependency locks." : "",
      ...suggestions,
    ].filter(Boolean).join("\n");
  } catch {
    signal?.throwIfAborted();
    // An invalid descriptor must remain repairable by the author.
    return "Check voxa.project.json before importing dependencies. Use only approved offline locks.";
  }
}
