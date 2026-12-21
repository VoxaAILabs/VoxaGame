import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { scanTextForSecrets, type SourceManifest } from "@pressmake/cloud-contract";
import type { LaunchRequest } from "../launcher.js";
import { sourcePath } from "../author/tools.js";
import { isProjectJson, projectJsonIssues, type ProjectIssue } from "../author/project-json.js";
import {
  BuildDiagnosticsEnvelopeSchema, BuildDiagnosticsError,
  type BuildDiagnosticsEnvelope, type OfficialBuildReceipt,
} from "./types.js";

export const RejectionSchema = z.object({
  code: z.enum(["OFFICIAL_BUILD_FAILED", "LOCK_MISMATCH"]),
}).strict();

interface Context {
  request: LaunchRequest;
  source: SourceManifest;
  pinned?: readonly string[];
}
type Detail = BuildDiagnosticsEnvelope["detail"];
type Item = Detail["diagnostics"][number];

const root = "/input/source/";
const credential = /(?:\b(?:bearer|basic)\s+|(?:auth|api[_-]?key|token|authorization|passwd|password|secret|signature|cookie|credential|private[_-]?key)\s*["']?\s*[:=]|\b(?:sk|xox[baprs])[-_][\w-]{6,}|\bgh[pous]_\w+|\beyJ[\w-]+\.[\w.-]+)/i;
const blob = /[A-Za-z0-9+_=-]{40,}/;
const location = /[\\/?#]|%[0-9a-f]{2}|\b(?:file|data|https?|wss?):|www\./i;
const tooling = /^(?:(?:vite|webpack|esbuild|rollup|babel|postcss|tailwind|next)\.config\.|(?:tsconfig|jsconfig|package)\b)/i;

function editableFiles({ source, pinned = [] }: Context) {
  const locked = new Set(pinned);
  return new Set(source.files.filter(({ usage, path }) =>
    usage === "code" && !locked.has(path) && Buffer.byteLength(path) <= 200 &&
    sourcePath.safeParse(path).success && !path.includes("..") && !path.split("/").some(s => tooling.test(s)) &&
    /\.(?:[cm]?[jt]sx?|css|html|glsl|vert|frag|wgsl)$/i.test(path) &&
    !credential.test(path) && !blob.test(path) && !scanTextForSecrets(path).length,
  ).map(file => file.path));
}

function editableJson({ source, pinned = [] }: Context) {
  return new Set(source.files.filter(({ path, usage }) => isProjectJson(path) &&
    (usage === "config" || usage === "data") && !pinned.includes(path)).map(file => file.path));
}

// Zod positions are field paths. Anchor the editor at the file start and
// preserve the field path instead of inventing a compiler line number.
function schemaItems(file: string, issues: ProjectIssue[]): Item[] {
  return issues.map(({ path, code, message }) => ({
    file, line: 1, col: 1, code: "SCHEMA_INVALID", message: path + ": " + message + " (" + code + ")",
  }));
}

// An isolated result alone cannot grant the model write access to a config.
// Reproduce each reported failure from the author's own scoped CAS snapshot.
export async function verifySchemaEvidence(detail: Detail, read: (path: string) => Promise<Uint8Array>) {
  for (const file of new Set(detail.diagnostics.map(item => item.file))) {
    const text = Buffer.from(await read(file)).toString("utf8");
    const expected = schemaItems(file, projectJsonIssues(file, text));
    if (detail.diagnostics.some(item => item.file === file && !expected.some(e => e.message === item.message)))
      throw Error("INVALID_OUTPUT");
  }
}

// Compiler strings may quote source, arbitrary import specifiers and secrets.
// Preserve useful identifiers, never a stack, a second line or an encoded payload.
function sanitize(text: string) {
  if (!text || text.length > 32_768) return "";
  const first = stripVTControlCharacters(text).split(/[\r\n\u2028\u2029]/, 1)[0]!
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ").trim();
  if (!first || /^(?:at\s|Error:|Stack trace|[0-9]+\s*\|)/i.test(first)) return "";
  if (scanTextForSecrets(first).length || credential.test(first)) return "[redacted]";
  const safe = first
    .replace(/\x60[^\x60]*\x60?|\{[^{}]*\}|<[^<>]*>|(?:const|var|let|function|class|import)\s+\w+\s*[=({].*$/g, "[redacted]")
    .replace(/\S+/g, word => location.test(word) || blob.test(word) || /[<>]/.test(word) ? "[redacted]" : word)
    .replace(/\s+/g, " ").trim();
  if (credential.test(safe) || blob.test(safe) || location.test(safe) || scanTextForSecrets(safe).length) return "";
  let result = "";
  for (const char of safe) {
    if (Buffer.byteLength(result + char) > 320) break;
    result += char;
  }
  return result.trimEnd();
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pack(request: LaunchRequest, kind: Detail["kind"], items: Item[]): BuildDiagnosticsEnvelope {
  const unique = [...new Map(items.map(i => [JSON.stringify(i), i])).values()];
  // Preserve the representative fields selected by the JSON validator.
  if (kind !== "schema") unique.sort((a, b) =>
    compare(a.file, b.file) || a.line - b.line || a.col - b.col || compare(a.code, b.code) || compare(a.message, b.message));
  const diagnostics = unique.slice(0, 8);
  const envelope = { code: "BUILD_DIAGNOSTICS", ...request, detail: { kind, diagnostics } } as const;
  while (diagnostics.length && Buffer.byteLength(JSON.stringify(envelope)) > 4096) diagnostics.pop();
  const parsed = BuildDiagnosticsEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) throw Error("INVALID_OUTPUT");
  return parsed.data;
}

// Resolver plugins can report a positioned BUNDLE_ERROR for a policy violation.
// Accept compiler errors only, including syntax, named export and binding errors.
const compilerMessage = /^(?:Unexpected\b|Expected\b|Unterminated\b|Invalid (?:assignment|binding|escape|identifier|number|regular expression|syntax|target|token)\b|Syntax error\b|No matching export\b|Multiple exports\b|Duplicate\b|The symbol .+ has already been declared|Cannot assign to\b|Transforming\b|Top-level await\b|Could not resolve\b|Missing\b)/i;
const policyFailure = /\b(?:forbidden|disallowed|unapproved|unauthorized|symlink|policy|sandbox|plugin|immutable snapshot|escaped?|escapes|dependency lock|node_modules|boundary violation)\b/i;

export function officialFailure(receipt: OfficialBuildReceipt, context: Context,
  invalid: ReadonlyMap<string, ProjectIssue[]> = new Map(), sourceRoot?: string) {
  const { request, source } = context;
  const refused = { code: "OFFICIAL_BUILD_FAILED" } as const;
  if (receipt.kind !== "official" || receipt.official !== true || receipt.studioBuildKind !== "formal" ||
      receipt.status !== "rejected" || receipt.semanticCheck !== "failed" || receipt.artifactDigest !== null ||
      receipt.jobId !== request.jobId || receipt.sourceManifestDigest !== request.manifestDigest ||
      receipt.engine !== source.engine || receipt.runtimeVersion !== source.runtimeVersion ||
      receipt.compilerDigest !== request.toolchainDigest || receipt.dependencyLock !== source.dependencyLock) return refused;
  if (receipt.diagnostics.some(d => d.code === "LOCK_MISMATCH")) return { code: "LOCK_MISMATCH" } as const;
  const files = editableFiles(context);
  const configs = editableJson(context);
  const schema = new Set<string>();
  // esbuild qualifies immutable sources with the adapter's namespace. Resolve
  // only exact identifiers for this mount, never a basename or an arbitrary prefix.
  const modules = new Map([...files, ...configs].map(path =>
    ["pressmake-immutable-src:" + (sourceRoot ? join(sourceRoot, path) : root + path), path]));
  const tsc: Item[] = [];
  const esbuild: Item[] = [];
  for (const group of receipt.diagnostics) {
    if (!["TYPE_ERROR", "BUNDLE_ERROR", "VALIDATION_ERROR"].includes(group.code) || !group.issues?.length ||
        group.oomKilled || group.signal || group.exitCode) return refused;
    for (const issue of group.issues) {
      if (issue.severity === "warning") continue;
      if (issue.severity !== "error" || !issue.file) return refused;
      // Do not parse adapter prose. A descriptor also gets SCHEMA_INVALID for
      // filesystem and dependency errors. Require independent Zod evidence.
      if (issue.code === "SCHEMA_INVALID" || issue.code === "JSON_INVALID") {
        if (group.code !== "VALIDATION_ERROR" || !configs.has(issue.file) || !invalid.get(issue.file)?.length) return refused;
        schema.add(issue.file);
        continue;
      }
      if (!issue.line || !Number.isSafeInteger(issue.line) || issue.line < 1) return refused;
      const bundle = issue.code === "BUNDLE_ERROR";
      const file = issue.file.startsWith(root) ? issue.file.slice(root.length)
        : bundle ? modules.get(issue.file) ?? issue.file : issue.file;
      if (!files.has(file)) {
        // An imported malformed declaration may stop esbuild before packaging.
        if (!bundle || !configs.has(file) || invalid.get(file)?.[0]?.code !== "invalid_json" ||
            policyFailure.test(issue.message) || !(compilerMessage.test(issue.message) ||
            /^JSON does not support\b/.test(issue.message))) return refused;
        schema.add(file);
        continue;
      }
      const ts = issue.code === "TYPECHECK_ERROR" && /^TS([1-9]\d{0,7}) \(col (\d+)\): /.exec(issue.message);
      if (!ts && !bundle) return refused;
      const col = ts ? Number(ts[2]) : issue.column;
      if (!col || !Number.isSafeInteger(col) || col < 1) return refused;
      const raw = ts ? issue.message.slice(ts[0].length) : issue.message;
      if (bundle && (policyFailure.test(raw) || !compilerMessage.test(stripVTControlCharacters(raw)))) return refused;
      const message = sanitize(raw);
      if (!message || (bundle && !compilerMessage.test(message))) return refused;
      (ts ? tsc : esbuild).push({ file, line: issue.line, col, code: ts ? "TS" + ts[1] : "BUNDLE_ERROR", message });
    }
  }
  // A malformed Play import can cause a secondary type error in the entry.
  // Fix the declaration first, without permitting a cast or ignoring checks.
  if (tsc.length && invalid.has("src/voxa-play.json")) {
    if (!configs.has("src/voxa-play.json")) return refused;
    schema.add("src/voxa-play.json");
  }
  if (schema.size) {
    // Include at least one issue per affected file before the eight-item cap.
    const groups = [...schema].sort().map(file => schemaItems(file, invalid.get(file)!));
    return pack(request, "schema", [...groups.map(items => items[0]!), ...groups.flatMap(items => items.slice(1))]);
  }
  if (!tsc.length && !esbuild.length) return refused;
  return tsc.length ? pack(request, "tsc", tsc) : pack(request, "esbuild", esbuild);
}

export function verifyDiagnostics(raw: unknown, context: Context): BuildDiagnosticsError {
  const parsed = BuildDiagnosticsEnvelopeSchema.safeParse(raw);
  const { request } = context;
  if (!parsed.success || parsed.data.jobId !== request.jobId ||
      parsed.data.manifestDigest !== request.manifestDigest ||
      parsed.data.toolchainDigest !== request.toolchainDigest) throw Error("INVALID_OUTPUT");
  const { kind, diagnostics } = parsed.data.detail;
  const files = kind === "schema" ? editableJson(context) : editableFiles(context);
  const items = diagnostics.map(item => {
    if (!files.has(item.file) || (kind === "esbuild" &&
        (policyFailure.test(item.message) || !compilerMessage.test(item.message)))) throw Error("INVALID_OUTPUT");
    const message = sanitize(item.message);
    if (kind === "schema" && (item.line !== 1 || item.col !== 1 || message !== item.message ||
        !/^[\w$.\[\]-]+: [\w .,\-"]+ \([a-z_]+\)$/.test(message) || message.length > 280))
      throw Error("INVALID_OUTPUT");
    return { ...item, message };
  });
  return new BuildDiagnosticsError(pack(request, kind, items));
}
