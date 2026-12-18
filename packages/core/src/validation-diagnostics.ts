import path from "node:path";
import { assertSafeRelativePosixPath, type ValidationIssue } from "@pressmake/protocol";
import { sanitizeLocalPathsForStorage } from "./chat-sanitize.js";

// An esbuild namespace identifies its loader, not a trusted root. Never infer
// the workspace from a suffix like "/src/main.ts" in an absolute diagnostic.
function sourceFile(file: string, sourceRoot?: string): string | undefined {
  let name = file.replace(/^pressmake-immutable-src:/, "").replace(/\\/g, "/");
  if (/^(?:[a-z]:)?\//i.test(name)) {
    if (!sourceRoot || !path.isAbsolute(sourceRoot) || !path.isAbsolute(name) ||
        name.split("/").includes("..")) return;
    name = path.relative(sourceRoot, name).replace(/\\/g, "/");
  }
  try {
    return assertSafeRelativePosixPath(name.replace(/^\.\//, ""));
  } catch {
    return;
  }
}

export function projectDiagnostic(issue: ValidationIssue, sourceRoot?: string): ValidationIssue {
  const { file, line, column, ...rest } = issue;
  const relative = file && sourceFile(file, sourceRoot);
  const message = sanitizeLocalPathsForStorage(issue.message) || "Compiler diagnostic";
  return {
    ...rest, message,
    ...(relative ? { file: relative, ...(line ? { line, ...(column ? { column } : {}) } : {}) } : {}),
  };
}

export function formatProjectDiagnostic(issue: ValidationIssue, sourceRoot?: string): string {
  const { code, file, line, column, message } = projectDiagnostic(issue, sourceRoot);
  const location = [file, line, column].filter(Boolean).join(":");
  return location ? `${code} (${location}): ${message}` : `${code}: ${message}`;
}
