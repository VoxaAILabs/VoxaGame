import path from "node:path";
import { projectHistoryCapacity, workspaceRecoveryPaths } from "@pressmake/core";

export type CliReceipt = { exitCode: number; stdout: string; stderr: string };

export function displacedFiles(workspace: string, relative: string): string {
  return "Displaced workspace files saved at " + path.join(workspace, relative);
}

// A command can both recover a pending sync and displace another version. It
// can also fail before producing a TurnExecutionResult. Collect once on exit,
// after closing the ledger. Preserve JSON stdout and the old status format.
export async function withRecoveryReceipt(
  result: CliReceipt, command: string | undefined, workspace: string | undefined, recovered: string | undefined,
): Promise<CliReceipt> {
  if (!workspace) return result;
  const lines: string[] = [];
  const text = result.exitCode === 0 && ["status", "commit", "tune", "rollback"].includes(command ?? "");
  const known = new Set((result.stdout + "\n" + result.stderr).split("\n"));
  if (recovered) lines.push(displacedFiles(workspace, recovered));
  try {
    for (const relative of await workspaceRecoveryPaths(workspace)) {
      const history = path.basename(relative).startsWith("previous-");
      if (history && !result.exitCode && !text) continue;
      lines.push((history ? "Previous files: " : "Restore files: ") + path.join(workspace, relative));
    }
    if (text) {
      for (const space of await projectHistoryCapacity(workspace)) {
        for (const relative of space.incompletePaths ?? []) {
          lines.push("Could not inspect recovery files at " + path.join(workspace, relative));
        }
        if (space.nearLimit) {
          lines.push(`History ${space.full ? "full" : "near limit"} (${space.directory}): ` +
            `${space.remainingEntries} entries and ${space.remainingBytes} bytes available. Review previous files before saving.`);
        }
      }
    }
  } catch {
    // A reporting failure must not hide the original publication receipt.
    lines.push("Could not list all recovery files. Check " + path.join(workspace, ".pressmake"));
  }
  const extra = lines.filter(line => !known.has(line));
  if (!extra.length) return result;
  const stream = text ? "stdout" : "stderr";
  return { ...result, [stream]: [result[stream], ...extra].filter(Boolean).join("\n") };
}
