import { lstat } from "node:fs/promises";
import path from "node:path";
import * as acorn from "acorn";
import { ancestor as walkAcornAncestor } from "acorn-walk";
import { parse as parseHtml, type DefaultTreeAdapterTypes } from "parse5";
import { readGlbDocument } from "@pressmake/core";
import { assertTrackedSourcePath, isOfflineArtSourcePath } from "@pressmake/protocol";
import { decodeUtf8, isOfflineBlendMaster } from "@pressmake/protocol/node";
import {
  locateTypeScriptAssetLiterals,
  type Three3DEngineOptions,
  type TypeScriptDynamicStringLocation,
  type TypeScriptDynamicStringPart,
  type TypeScriptStringLiteralLocation,
} from "@pressmake/engine-three-3d";
import {
  AssetImportPathError,
  LOCAL_ASSET_IMPORT_LIMITS,
  isWebAssetImportEngine,
  planAssetImport,
  readWorkspaceFileBeforeHash,
  readWorkspaceFileWithIdentity,
  validateRawAssetImportPath,
  scanWorkspaceForAssetImport,
  type AssetImportCandidateInput,
  type AssetImportPlan,
  type AssetImportPlanLimits,
  type PlannedAssetImportEntry,
  type PlannedConsumerFileRewrite,
  type SourceFileIdentity,
} from "./asset-import-paths.js";

const MAX_CONSUMER_TEXT_BYTES = 4 * 1024 * 1024;
const EXTERNAL_URL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WORKSPACE_ASSET_PREFIX_HINT_RE = /^(?:\.{0,2}\/|\/)?(?:assets|public)(?:\/|$)/i;
const HTML_URL_ATTRIBUTES = new Set(["src", "href", "poster", "data", "xlink:href"]);
const HTML_SRCSET_ATTRIBUTES = new Set(["srcset", "imagesrcset"]);
const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".jsx"]);
const CONSUMER_TEXT_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".jsx",
  ".json",
  ".gltf",
]);

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

export interface DecodedReferenceParts {
  readonly kind: "local";
  readonly rawPath: string;
  readonly decodedPath: string;
  readonly suffix: string;
  readonly isRootRelative: boolean;
  readonly hasLeadingDotSlash: boolean;
  readonly usedPercentDecoding: boolean;
}

export interface ReferenceResolutionContext {
  readonly consumerOriginalRelPath: string;
  readonly consumerFinalRelPath: string;
  readonly consumerOriginalBaseDir: string;
  readonly consumerFinalBaseDir: string;
  readonly explicitUrlSlot: boolean;
  readonly allowPublicRootFallback: boolean;
}

/**
 * Performs AT MOST ONE strict percent-decoding pass on a URL reference path.
 * - Preserves legal `?query` and `#hash` suffix verbatim
 * - Rejects malformed `%`, encoded `%` (`%25`, i.e. double-encoding), encoded `/` (`%2f`),
 *   encoded `\` (`%5c`), encoded control/NUL bytes, encoded `?`/`#`, and encoded dot segments (`%2e`, `%2e%2e`).
 * - NEVER decodes raw on-disk filenames; ONLY decodes consumer URL references.
 */
export function decodeReferenceUrlOnceStrict(
  rawRef: string,
  options: { readonly strictOnInvalidEncoding: boolean; readonly filePath: string },
): DecodedReferenceParts | null {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("?")) return null;
  if (EXTERNAL_URL_SCHEME_RE.test(trimmed)) return null;

  const queryIdx = trimmed.indexOf("?");
  const hashIdx = trimmed.indexOf("#");
  const cutIdx =
    queryIdx >= 0 && hashIdx >= 0
      ? Math.min(queryIdx, hashIdx)
      : queryIdx >= 0
        ? queryIdx
        : hashIdx;

  const rawPath = cutIdx >= 0 ? trimmed.slice(0, cutIdx) : trimmed;
  const suffix = cutIdx >= 0 ? trimmed.slice(cutIdx) : "";
  if (!rawPath) return null;

  const failEncoding = (reason: string): never => {
    throw new AssetImportPathError(
      "INVALID_REFERENCE_ENCODING",
      `Invalid asset reference "${rawRef}" in ${options.filePath}: ${reason}`,
      { filePath: options.filePath, reference: rawRef },
    );
  };

  if (CONTROL_CHAR_RE.test(rawPath) || CONTROL_CHAR_RE.test(suffix)) {
    if (options.strictOnInvalidEncoding) failEncoding("control characters are forbidden");
    return null;
  }
  if (rawPath.includes("\\")) {
    if (options.strictOnInvalidEncoding) failEncoding("backslashes are forbidden in URL references");
    return null;
  }

  const isRootRelative = rawPath.startsWith("/");
  const hasLeadingDotSlash = rawPath.startsWith("./");
  const rawSegments = rawPath.split("/");
  const decodedSegments: string[] = [];
  let usedPercentDecoding = false;

  for (let i = 0; i < rawSegments.length; i++) {
    const rawSeg = rawSegments[i]!;
    if (rawSeg.includes("%")) {
      usedPercentDecoding = true;
      // Validate every percent escape sequence BEFORE decoding.
      for (let pos = 0; pos < rawSeg.length; pos++) {
        if (rawSeg[pos] !== "%") continue;
        const hex = rawSeg.slice(pos + 1, pos + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (options.strictOnInvalidEncoding) failEncoding(`malformed percent-encoding in segment "${rawSeg}"`);
          return null;
        }
        const byteVal = Number.parseInt(hex, 16);
        if (byteVal === 0x25) {
          if (options.strictOnInvalidEncoding) {
            failEncoding(`double percent-encoding (%25) is forbidden in segment "${rawSeg}"`);
          }
          return null;
        }
        if (byteVal === 0x2f || byteVal === 0x5c) {
          if (options.strictOnInvalidEncoding) {
            failEncoding(`encoded path separator (%${hex}) is forbidden in segment "${rawSeg}"`);
          }
          return null;
        }
        if (byteVal <= 0x1f || byteVal === 0x7f || byteVal === 0x3f || byteVal === 0x23) {
          if (options.strictOnInvalidEncoding) {
            failEncoding(`encoded forbidden character (%${hex}) in segment "${rawSeg}"`);
          }
          return null;
        }
        pos += 2;
      }

      let decodedSeg: string;
      try {
        decodedSeg = decodeURIComponent(rawSeg);
      } catch {
        if (options.strictOnInvalidEncoding) failEncoding(`invalid UTF-8 percent sequence in segment "${rawSeg}"`);
        return null;
      }
      if (decodedSeg === "." || decodedSeg === "..") {
        if (options.strictOnInvalidEncoding) {
          failEncoding(`percent-encoded dot segment ("${rawSeg}") is forbidden`);
        }
        return null;
      }
      if (
        decodedSeg.includes("%") ||
        decodedSeg.includes("/") ||
        decodedSeg.includes("\\") ||
        CONTROL_CHAR_RE.test(decodedSeg)
      ) {
        if (options.strictOnInvalidEncoding) {
          failEncoding(`decoded segment "${rawSeg}" produced forbidden characters`);
        }
        return null;
      }
      decodedSegments.push(decodedSeg);
    } else {
      decodedSegments.push(rawSeg);
    }
  }

  return {
    kind: "local",
    rawPath,
    decodedPath: decodedSegments.join("/"),
    suffix,
    isRootRelative,
    hasLeadingDotSlash,
    usedPercentDecoding,
  };
}

function resolvePosixSegmentsInsideRoot(
  baseDir: string,
  decodedPath: string,
  isRootRelative: boolean,
): string | null {
  const stack: string[] = [];
  if (!isRootRelative && baseDir) {
    for (const seg of baseDir.split("/")) {
      if (seg && seg !== ".") stack.push(seg);
    }
  }
  const input = isRootRelative ? decodedPath.replace(/^\/+/, "") : decodedPath;
  for (const seg of input.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null; // Escaped root!
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  if (stack.length === 0) return null;
  return stack.join("/").normalize("NFC");
}

function formatRewrittenReference(
  parts: DecodedReferenceParts,
  targetRelPath: string,
  finalBaseDir: string,
): string {
  if (parts.isRootRelative) {
    return `/${targetRelPath}${parts.suffix}`;
  }
  if (!finalBaseDir) {
    return `${parts.hasLeadingDotSlash ? "./" : ""}${targetRelPath}${parts.suffix}`;
  }
  const rel = path.posix.relative(finalBaseDir, targetRelPath);
  if (parts.hasLeadingDotSlash && !rel.startsWith("../") && !rel.startsWith("./")) {
    return `./${rel}${parts.suffix}`;
  }
  return `${rel}${parts.suffix}`;
}

function shouldEnforceStrictReferenceValidation(rawRef: string, explicitUrlSlot: boolean): boolean {
  if (explicitUrlSlot) return true;
  const trimmed = rawRef.trim();
  return WORKSPACE_ASSET_PREFIX_HINT_RE.test(trimmed);
}

interface LookupTables {
  readonly byNfcOriginal: ReadonlyMap<string, PlannedAssetImportEntry>;
  readonly allWorkspaceFilesNfc: ReadonlySet<string>;
  readonly publicFilesNfc: ReadonlySet<string>;
  readonly renamedNonAsciiParentDirsNfc: ReadonlySet<string>;
  readonly renamedEntries: readonly PlannedAssetImportEntry[];
}

function buildLookupTables(
  plan: AssetImportPlan,
  allWorkspaceFiles: readonly string[],
  publicFiles: readonly string[],
): LookupTables {
  const allWorkspaceFilesNfc = new Set(allWorkspaceFiles.map((f) => f.normalize("NFC")));
  const publicFilesNfc = new Set(publicFiles.map((f) => f.normalize("NFC")));
  const renamedNonAsciiParentDirsNfc = new Set<string>();
  for (const entry of plan.entries) {
    const segs = entry.nfcRelPath.split("/");
    let acc = "";
    for (let i = 0; i < segs.length - 1; i++) {
      acc = acc ? `${acc}/${segs[i]!}` : segs[i]!;
      // Record non-ASCII / space parent directories (excluding plain `assets` / `public`).
      if (acc !== "assets" && acc !== "public" && /[^\x21-\x7e]/.test(acc)) {
        renamedNonAsciiParentDirsNfc.add(acc);
      }
    }
  }
  return {
    byNfcOriginal: plan.byNfcRelPath,
    allWorkspaceFilesNfc,
    publicFilesNfc,
    renamedNonAsciiParentDirsNfc,
    renamedEntries: plan.entries,
  };
}

function resolveMatchedImportEntry(
  decoded: DecodedReferenceParts,
  ctx: ReferenceResolutionContext,
  tables: LookupTables,
): PlannedAssetImportEntry | null {
  const resolved = resolvePosixSegmentsInsideRoot(
    ctx.consumerOriginalBaseDir,
    decoded.decodedPath,
    decoded.isRootRelative,
  );
  if (!resolved) {
    if (ctx.explicitUrlSlot && decoded.decodedPath.includes("..")) {
      throw new AssetImportPathError(
        "PATH_UNSAFE",
        `Asset reference "${decoded.rawPath}" in ${ctx.consumerOriginalRelPath} traverses outside project root`,
        { filePath: ctx.consumerOriginalRelPath, reference: decoded.rawPath },
      );
    }
    return null;
  }

  const direct = tables.byNfcOriginal.get(resolved);
  if (direct) return direct;

  if (
    ctx.allowPublicRootFallback &&
    decoded.isRootRelative &&
    !tables.allWorkspaceFilesNfc.has(resolved)
  ) {
    const publicCandidate = `public/${resolved}`.normalize("NFC");
    const pubHit = tables.byNfcOriginal.get(publicCandidate);
    if (pubHit) return pubHit;
  }

  return null;
}

function resolvePublicDiscoveryMatch(
  decoded: DecodedReferenceParts,
  ctx: ReferenceResolutionContext,
  allWorkspaceFilesNfc: ReadonlySet<string>,
  publicFilesByNfc: ReadonlyMap<string, string>,
): string | null {
  const resolved = resolvePosixSegmentsInsideRoot(
    ctx.consumerOriginalBaseDir,
    decoded.decodedPath,
    decoded.isRootRelative,
  );
  if (!resolved) return null;
  const direct = publicFilesByNfc.get(resolved);
  if (direct) return direct;
  if (ctx.consumerOriginalBaseDir && ctx.consumerOriginalRelPath.toLowerCase().endsWith(".json") &&
      !decoded.isRootRelative && WORKSPACE_ASSET_PREFIX_HINT_RE.test(decoded.decodedPath)) {
    const fromRoot = resolvePosixSegmentsInsideRoot("", decoded.decodedPath, false);
    if (fromRoot) return publicFilesByNfc.get(fromRoot) ?? null;
  }
  if (
    ctx.allowPublicRootFallback &&
    decoded.isRootRelative &&
    !allWorkspaceFilesNfc.has(resolved)
  ) {
    const viaPublic = publicFilesByNfc.get(`public/${resolved}`.normalize("NFC"));
    if (viaPublic) return viaPublic;
  }
  return null;
}

function rewriteSingleUrlReference(
  rawRef: string,
  ctx: ReferenceResolutionContext,
  tables: LookupTables,
): string | null {
  const strict = shouldEnforceStrictReferenceValidation(rawRef, ctx.explicitUrlSlot);
  const decoded = decodeReferenceUrlOnceStrict(rawRef, {
    strictOnInvalidEncoding: strict,
    filePath: ctx.consumerOriginalRelPath,
  });
  if (!decoded) return null;

  const matched = resolveMatchedImportEntry(decoded, ctx, tables);
  if (!matched) {
    // Static JSON files under `assets/` may store root-relative paths like `"assets/赛车贴图.png"`.
    if (
      ctx.consumerOriginalBaseDir !== "" &&
      !decoded.isRootRelative &&
      ctx.consumerOriginalRelPath.toLowerCase().endsWith(".json") &&
      WORKSPACE_ASSET_PREFIX_HINT_RE.test(decoded.decodedPath)
    ) {
      const rootCtx: ReferenceResolutionContext = {
        ...ctx,
        consumerOriginalBaseDir: "",
        consumerFinalBaseDir: "",
      };
      const rootMatched = resolveMatchedImportEntry(decoded, rootCtx, tables);
      if (rootMatched) {
        return formatRewrittenReference(decoded, rootMatched.targetRelPath, "");
      }
    }
    // Catch static literals that store a moved non-ASCII directory prefix (e.g. `const dir = "assets/中文贴图/"`).
    const resolved = resolvePosixSegmentsInsideRoot(
      ctx.consumerOriginalBaseDir,
      decoded.decodedPath,
      decoded.isRootRelative,
    );
    if (resolved && (tables.renamedNonAsciiParentDirsNfc.has(resolved) ||
        (decoded.decodedPath.endsWith("/") && tables.renamedEntries.some(entry =>
          entry.nfcRelPath.startsWith(`${resolved}/`))))) {
      throw new AssetImportPathError(
        "UNPROVABLE_REFERENCE",
        `Unprovable asset directory prefix "${rawRef}" in ${ctx.consumerOriginalRelPath}; bind each imported asset URL explicitly instead of building paths dynamically`,
        { filePath: ctx.consumerOriginalRelPath, reference: rawRef },
      );
    }
    return null;
  }

  return formatRewrittenReference(decoded, matched.targetRelPath, ctx.consumerFinalBaseDir);
}

function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = source;
  let lastStart = source.length + 1;
  for (const edit of sorted) {
    if (edit.end > lastStart) {
      throw new Error(`Overlapping reference rewrite edits detected at ${edit.start}..${edit.end}`);
    }
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
    lastStart = edit.start;
  }
  return out;
}

function escapeHtmlAttrValue(value: string, quote: "\"" | "'"): string {
  const base = value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return quote === "\"" ? base.replace(/"/g, "&quot;") : base.replace(/'/g, "&#39;");
}

function escapeJsStringLiteral(value: string, quote: "\"" | "'" | "`"): string {
  if (quote === "\"") return JSON.stringify(value).replace(/</g, "\\u003c");
  if (quote === "'") {
    const escaped = value
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'")
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
    return `'${escaped.replace(/</g, "\\u003c")}'`;
  }
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\$\{/g, "\\${");
  return `\`${escaped.replace(/</g, "\\u003c")}\``;
}

function unescapeCssString(raw: string): string {
  return raw.replace(/\\([0-9a-fA-F]{1,6}\s?|[\s\S])/g, (_match, seq: string) => {
    if (/^[0-9a-fA-F]/.test(seq)) {
      const cp = Number.parseInt(seq.trim(), 16);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        return String.fromCodePoint(cp);
      }
    }
    return seq;
  });
}

function rewriteCssContent(
  css: string,
  ctx: ReferenceResolutionContext,
  tables: LookupTables,
  onPublicDiscover?: (rawRef: string) => void,
): string {
  const stringToken = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/y;
  const urlToken = /url\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|((?:\\[\s\S]|[^\\)\r\n'"])+))\s*\)/iy;
  const importToken = /@import\s+(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)')/iy;
  const edits: TextEdit[] = [];

  for (let i = 0; i < css.length;) {
    if (css.startsWith("/*", i)) {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? css.length : end + 2;
      continue;
    }
    if (css[i] === "@") {
      importToken.lastIndex = i;
      const imp = importToken.exec(css);
      if (imp) {
        const rawInner = imp[1] ?? imp[2] ?? "";
        const quote = imp[1] !== undefined ? "\"" : "'";
        const unescaped = unescapeCssString(rawInner);
        if (onPublicDiscover) {
          onPublicDiscover(unescaped);
        } else {
          const rewritten = rewriteSingleUrlReference(unescaped, { ...ctx, explicitUrlSlot: true }, tables);
          if (rewritten !== null) {
            const quoted = quote === "\"" ? JSON.stringify(rewritten) : `'${rewritten.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
            const replaced = `@import ${quoted.replace(/</g, "\\3c ")}`;
            edits.push({ start: i, end: importToken.lastIndex, replacement: replaced });
          }
        }
        i = importToken.lastIndex;
        continue;
      }
      i++;
      continue;
    }
    if (css[i] === "\"" || css[i] === "'") {
      stringToken.lastIndex = i;
      if (!stringToken.exec(css)) break;
      i = stringToken.lastIndex;
      continue;
    }
    if ((css[i] === "u" || css[i] === "U") && !/[-\w]/.test(css[i - 1] ?? "")) {
      urlToken.lastIndex = i;
      const match = urlToken.exec(css);
      if (match) {
        const rawInner = match[1] ?? match[2] ?? (match[3] ?? "").trim();
        const quote = match[1] !== undefined ? "\"" : match[2] !== undefined ? "'" : "\"";
        const unescaped = unescapeCssString(rawInner);
        if (onPublicDiscover) {
          onPublicDiscover(unescaped);
        } else {
          const rewritten = rewriteSingleUrlReference(unescaped, { ...ctx, explicitUrlSlot: true }, tables);
          if (rewritten !== null) {
            const quoted =
              quote === "\""
                ? JSON.stringify(rewritten)
                : `'${rewritten.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
            edits.push({ start: i, end: urlToken.lastIndex, replacement: `url(${quoted.replace(/</g, "\\3c ")})` });
          }
        }
        i = urlToken.lastIndex;
        continue;
      }
    }
    i++;
  }

  return onPublicDiscover ? css : applyTextEdits(css, edits);
}

function rewriteSrcsetValue(
  rawSrcset: string,
  ctx: ReferenceResolutionContext,
  tables: LookupTables,
  onPublicDiscover?: (rawRef: string) => void,
): { readonly changed: boolean; readonly value: string } {
  // Parse comma-separated HTML srcset candidates (`url [descriptor]`).
  const candidates = rawSrcset.split(",");
  let changed = false;
  const out = candidates.map((entry) => {
    const match = /^(\s*)(\S+)([\s\S]*)$/.exec(entry);
    if (!match) return entry;
    const [, lead, urlPart, tail] = match;
    if (onPublicDiscover) {
      onPublicDiscover(urlPart!);
      return entry;
    }
    const rewritten = rewriteSingleUrlReference(urlPart!, { ...ctx, explicitUrlSlot: true }, tables);
    if (rewritten === null) return entry;
    changed = true;
    return `${lead}${rewritten}${tail}`;
  });
  return { changed, value: out.join(",") };
}

// Match ordered literal parts without turning user-provided concatenations into
// a backtracking regular expression. Query/fragment text is outside the path.
function matchesDynamicPath(parts: readonly TypeScriptDynamicStringPart[], candidate: string): boolean {
  let offset = 0;
  let wildcard = false;
  for (const [index, part] of parts.entries()) {
    if (part.kind === "dynamic") {
      wildcard = true;
      continue;
    }
    const literal = part.value.split(/[?#]/, 1)[0]!.normalize("NFC");
    const last = index === parts.length - 1 || literal.length !== part.value.normalize("NFC").length;
    if (wildcard && last) return candidate.length - literal.length >= offset && candidate.endsWith(literal);
    const at = wildcard ? candidate.indexOf(literal, offset) : offset;
    if (at < 0 || !candidate.startsWith(literal, at)) return false;
    offset = at + literal.length;
    wildcard = false;
    if (last) return offset === candidate.length;
  }
  return wildcard || offset === candidate.length;
}

function dynamicExpressionCouldMatchRenamedAsset(
  expr: TypeScriptDynamicStringLocation,
  ctx: ReferenceResolutionContext,
  tables: LookupTables,
): PlannedAssetImportEntry | null {
  if (tables.renamedEntries.length === 0) return null;

  const literalParts = expr.parts
    .filter((p): p is { readonly kind: "literal"; readonly value: string } => p.kind === "literal")
    .map((p) => p.value);
  if (literalParts.length === 0) return null;

  const joinedLiterals = literalParts.join("");
  const hasPathNamespaceHint =
    /(?:^|\/)(?:assets|public)(?:\/|$)/i.test(joinedLiterals) ||
    literalParts.some((lit) => /(?:^\.?\.?\/?assets\/|^\.?\.?\/?public\/)/i.test(lit));

  for (const entry of tables.renamedEntries) {
    const stem = entry.displayName.slice(0, Math.max(0, entry.displayName.lastIndexOf(".")));
    const ext = path.posix.extname(entry.nfcRelPath).toLowerCase();
    const hasEntryNameHint =
      literalParts.some(lit => lit.split(/[?#]/, 1)[0]!.toLowerCase().endsWith(ext)) ||
      (stem.length > 0 && literalParts.some((lit) => lit.includes(stem))) ||
      literalParts.some((lit) => lit.includes(entry.displayName));
    const hasNonAsciiLiteralHint = literalParts.some((lit) => /[^\x00-\x7f]/.test(lit));

    if (!hasPathNamespaceHint && !hasEntryNameHint && !hasNonAsciiLiteralHint) {
      continue;
    }

    // Build candidate URL forms for this renamed asset relative to consumer base & root.
    const candidates = new Set<string>([
      entry.nfcRelPath,
      `./${entry.nfcRelPath}`,
      `/${entry.nfcRelPath}`,
      entry.rawRelPath,
      `./${entry.rawRelPath}`,
      `/${entry.rawRelPath}`,
    ]);
    const encodedNfc = entry.nfcRelPath
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    candidates.add(encodedNfc);
    candidates.add(`./${encodedNfc}`);
    candidates.add(`/${encodedNfc}`);
    if (ctx.consumerOriginalBaseDir) {
      const rel = path.posix.relative(ctx.consumerOriginalBaseDir, entry.nfcRelPath);
      candidates.add(rel);
      if (!rel.startsWith("../")) candidates.add(`./${rel}`);
    }
    if (entry.nfcRelPath.startsWith("public/")) {
      const stripped = entry.nfcRelPath.slice("public/".length);
      candidates.add(`/${stripped}`);
      candidates.add(stripped);
    }

    for (const candidate of candidates) {
      if (matchesDynamicPath(expr.parts, candidate.normalize("NFC"))) {
        return entry;
      }
    }
  }
  return null;
}

function flattenAcornPlusExpression(
  node: acorn.AnyNode,
  out: TypeScriptDynamicStringPart[],
): void {
  if (node.type === "BinaryExpression" && node.operator === "+") {
    flattenAcornPlusExpression(node.left, out);
    flattenAcornPlusExpression(node.right, out);
    return;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    out.push({ kind: "literal", value: node.value });
    return;
  }
  if (node.type === "TemplateLiteral") {
    for (let i = 0; i < node.quasis.length; i++) {
      const cooked = node.quasis[i]!.value.cooked ?? node.quasis[i]!.value.raw;
      if (cooked) out.push({ kind: "literal", value: cooked });
      if (i < node.expressions.length) out.push({ kind: "dynamic" });
    }
    return;
  }
  out.push({ kind: "dynamic" });
}

function mergeDynamicParts(parts: readonly TypeScriptDynamicStringPart[]): TypeScriptDynamicStringPart[] {
  const merged: TypeScriptDynamicStringPart[] = [];
  for (const part of parts) {
    const prev = merged[merged.length - 1];
    if (part.kind === "literal" && prev?.kind === "literal") {
      merged[merged.length - 1] = { kind: "literal", value: prev.value + part.value };
    } else if (part.kind === "dynamic" && prev?.kind === "dynamic") {
      continue;
    } else if (part.kind === "literal" && part.value === "") {
      continue;
    } else {
      merged.push(part);
    }
  }
  return merged;
}

function isAcornImportMetaUrl(node: acorn.AnyNode | undefined): boolean {
  if (!node || node.type !== "MemberExpression" || node.computed) return false;
  if (node.property.type !== "Identifier" || node.property.name !== "url") return false;
  return (
    node.object.type === "MetaProperty" &&
    node.object.meta.name === "import" &&
    node.object.property.name === "meta"
  );
}

function scanJavaScriptLiteralsWithAcorn(
  source: string,
  filePath: string,
): {
  readonly literals: readonly TypeScriptStringLiteralLocation[];
  readonly dynamicExpressions: readonly TypeScriptDynamicStringLocation[];
} {
  let ast: acorn.Program;
  try {
    ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module", ranges: true });
  } catch {
    try {
      ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "script", ranges: true });
    } catch (err) {
      throw new Error(
        `Failed to parse JavaScript file "${filePath}" for asset reference rewriting: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const literals: TypeScriptStringLiteralLocation[] = [];
  const dynamicExpressions: TypeScriptDynamicStringLocation[] = [];

  const recordDynamic = (node: acorn.AnyNode, rawParts: readonly TypeScriptDynamicStringPart[]): void => {
    const parts = mergeDynamicParts(rawParts);
    if (!parts.some((p) => p.kind === "literal")) return;
    dynamicExpressions.push({
      start: node.start,
      end: node.end,
      snippet: source.slice(node.start, Math.min(node.end, node.start + 160)),
      parts,
    });
  };

  walkAcornAncestor(ast, {
    Literal(node, _state, ancestors) {
      if (typeof node.value !== "string") return;
      const parent = ancestors[ancestors.length - 2];
      if (parent?.type === "MemberExpression" && parent.property === node) return;
      if (parent && (parent.type === "Property" || parent.type === "MethodDefinition" ||
          parent.type === "PropertyDefinition") && parent.key === node) return;
      const isModuleSpecifier = Boolean(
        parent &&
        ((parent.type === "ImportDeclaration" && parent.source === node) ||
          (parent.type === "ExportNamedDeclaration" && parent.source === node) ||
          (parent.type === "ExportAllDeclaration" && parent.source === node) ||
          (parent.type === "ImportExpression" && parent.source === node)),
      );
      const isImportMetaUrlArg = Boolean(
        parent &&
        parent.type === "NewExpression" &&
        parent.callee.type === "Identifier" &&
        parent.callee.name === "URL" &&
        parent.arguments[0] === node &&
        isAcornImportMetaUrl(parent.arguments[1]),
      );
      const quoteChar = source[node.start] === "'" ? "'" : "\"";
      literals.push({
        start: node.start,
        end: node.end,
        value: node.value,
        quote: quoteChar,
        isImportMetaUrlArg,
        isModuleSpecifier,
      });
    },
    TemplateLiteral(node, _state, ancestors) {
      if (node.expressions.length === 0 && node.quasis.length === 1) {
        const parent = ancestors[ancestors.length - 2];
        const isImportMetaUrlArg = Boolean(
          parent &&
          parent.type === "NewExpression" &&
          parent.callee.type === "Identifier" &&
          parent.callee.name === "URL" &&
          parent.arguments[0] === node &&
          isAcornImportMetaUrl(parent.arguments[1]),
        );
        literals.push({
          start: node.start,
          end: node.end,
          value: node.quasis[0]!.value.cooked ?? node.quasis[0]!.value.raw,
          quote: "`",
          isImportMetaUrlArg,
          isModuleSpecifier: false,
        });
        return;
      }
      const parts: TypeScriptDynamicStringPart[] = [];
      for (let i = 0; i < node.quasis.length; i++) {
        const cooked = node.quasis[i]!.value.cooked ?? node.quasis[i]!.value.raw;
        if (cooked) parts.push({ kind: "literal", value: cooked });
        if (i < node.expressions.length) parts.push({ kind: "dynamic" });
      }
      recordDynamic(node, parts);
    },
    BinaryExpression(node, _state, ancestors) {
      if (node.operator !== "+") return;
      const parent = ancestors[ancestors.length - 2];
      if (parent && parent.type === "BinaryExpression" && parent.operator === "+") return;
      const parts: TypeScriptDynamicStringPart[] = [];
      flattenAcornPlusExpression(node, parts);
      recordDynamic(node, parts);
    },
    CallExpression(node) {
      if (node.callee.type !== "MemberExpression" || node.callee.computed) return;
      if (node.callee.property.type !== "Identifier") return;
      const method = node.callee.property.name;
      const obj = node.callee.object;
      if (method === "concat" && obj.type === "Literal" && typeof obj.value === "string") {
        const parts: TypeScriptDynamicStringPart[] = [{ kind: "literal", value: obj.value }];
        for (const arg of node.arguments) {
          if (arg.type === "Literal" && typeof arg.value === "string") {
            parts.push({ kind: "literal", value: arg.value });
          } else {
            parts.push({ kind: "dynamic" });
          }
        }
        recordDynamic(node, parts);
      } else if (method === "join" && obj.type === "ArrayExpression") {
        const sepArg = node.arguments[0];
        const sep =
          sepArg === undefined
            ? ","
            : sepArg.type === "Literal" && typeof sepArg.value === "string"
              ? sepArg.value
              : null;
        if (sep !== null) {
          const parts: TypeScriptDynamicStringPart[] = [];
          obj.elements.forEach((el, idx) => {
            if (idx > 0 && sep) parts.push({ kind: "literal", value: sep });
            if (el && el.type === "Literal" && typeof el.value === "string") {
              parts.push({ kind: "literal", value: el.value });
            } else {
              parts.push({ kind: "dynamic" });
            }
          });
          recordDynamic(node, parts);
        }
      }
    },
  });

  return { literals, dynamicExpressions };
}

function scriptUrlContext(
  ctx: ReferenceResolutionContext,
  importMetaUrl: boolean,
): ReferenceResolutionContext {
  if (!importMetaUrl) return ctx;
  // Inline modules use the document URL. Bundled code runs as /assets/main.js.
  const base = (file: string) => file.startsWith("assets/") || /\.html?$/i.test(file)
    ? path.posix.dirname(file).replace(/^\.$/, "") : "assets";
  return {
    ...ctx, explicitUrlSlot: true,
    consumerOriginalBaseDir: base(ctx.consumerOriginalRelPath),
    consumerFinalBaseDir: base(ctx.consumerFinalRelPath),
  };
}

function rewriteScriptScanResult(
  source: string,
  scan: {
    readonly literals: readonly TypeScriptStringLiteralLocation[];
    readonly dynamicExpressions: readonly TypeScriptDynamicStringLocation[];
  },
  ctx: ReferenceResolutionContext,
  tables: LookupTables,
): string {
  // 1. Check all dynamic string concatenations / template expressions first!
  for (const dyn of scan.dynamicExpressions) {
    const matched = dynamicExpressionCouldMatchRenamedAsset(dyn, ctx, tables) ??
      dynamicExpressionCouldMatchRenamedAsset(dyn, scriptUrlContext(ctx, true), tables);
    if (matched) {
      throw new AssetImportPathError(
        "UNPROVABLE_REFERENCE",
        `Unprovable dynamic asset reference "${dyn.snippet}" in ${ctx.consumerOriginalRelPath} may refer to imported asset "${matched.nfcRelPath}". Bind asset paths as complete string literals or declared slots before adopting.`,
        {
          filePath: ctx.consumerOriginalRelPath,
          snippet: dyn.snippet,
          assetPath: matched.nfcRelPath,
        },
      );
    }
  }

  // 2. Rewrite complete URL string literals with targeted AST spans.
  const edits: TextEdit[] = [];
  for (const lit of scan.literals) {
    if (lit.isModuleSpecifier) {
      const dir = path.posix.dirname(ctx.consumerOriginalRelPath);
      const moduleCtx = { ...ctx, consumerOriginalBaseDir: dir === "." ? "" : dir };
      if (rewriteSingleUrlReference(lit.value, moduleCtx, tables) !== null) {
        throw new AssetImportPathError("UNPROVABLE_REFERENCE", `Use a complete runtime URL instead of importing "${lit.value}" as a module`);
      }
      continue;
    }
    const effectiveCtx = scriptUrlContext(ctx, lit.isImportMetaUrlArg);
    const rewritten = rewriteSingleUrlReference(lit.value, effectiveCtx, tables);
    if (rewritten !== null && rewritten !== lit.value) {
      edits.push({
        start: lit.start,
        end: lit.end,
        replacement: escapeJsStringLiteral(rewritten, lit.quote),
      });
    }
  }

  return applyTextEdits(source, edits);
}

// Validate once, then edit only string *values*. JSON.parse/stringify of the
// whole document would round large integers, drop duplicate keys and change trivia.
function rewriteJsonStrings(
  source: string,
  rewrite: (value: string, key: string | undefined, section: string | undefined) => string | null,
): string {
  try {
    JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch {
    return source;
  }
  const edits: TextEdit[] = [];
  const stack: (string | undefined)[] = [];
  let key: string | undefined;
  for (const match of source.matchAll(/"(?:\\[\s\S]|[^"\\])*"\s*:?|[{}\[\],]/g)) {
    const token = match[0];
    if (token === "{" || token === "[") {
      stack.push(key);
      key = undefined;
    } else if (token === "}" || token === "]") {
      stack.pop();
      key = undefined;
    } else if (token === ",") {
      key = undefined;
    } else if (token.endsWith(":")) {
      key = JSON.parse(token.slice(0, -1)) as string;
    } else {
      const literal = token.trimEnd();
      const value = JSON.parse(literal) as string;
      const updated = rewrite(value, key, stack.length === 3 ? stack[1] : undefined);
      if (updated !== null && updated !== value) {
        edits.push({
          start: match.index!, end: match.index! + literal.length,
          replacement: JSON.stringify(updated).replace(/</g, "\\u003c"),
        });
      }
    }
  }
  return applyTextEdits(source, edits);
}

function rewriteJsonContent(
  source: string,
  ctx: ReferenceResolutionContext,
  tables: LookupTables,
  isManifestOrEditableDoc: boolean,
  onPublicDiscover?: (rawRef: string) => void,
): string {
  return rewriteJsonStrings(source, (value, key) => {
    if (onPublicDiscover) {
      onPublicDiscover(value);
      return null;
    }
    const explicitUrlSlot = isManifestOrEditableDoc &&
      (key === "adoptedPath" || key === "sourceGlbPath" || key === "path");
    return rewriteSingleUrlReference(value, { ...ctx, explicitUrlSlot }, tables);
  });
}

function rewriteGltfDocument(
  source: string,
  ctx: ReferenceResolutionContext,
  tables: LookupTables,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    throw new AssetImportPathError(
      "MEDIA_FORMAT_MISMATCH",
      `Failed to parse glTF JSON "${ctx.consumerOriginalRelPath}": ${err instanceof Error ? err.message : String(err)}`,
      { filePath: ctx.consumerOriginalRelPath },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `glTF root must be a JSON object: ${ctx.consumerOriginalRelPath}`);
  }
  const doc = parsed as Record<string, unknown>;
  const replacements = new Map<string, string>();

  const rewriteUriList = (sectionName: "buffers" | "images"): void => {
    const list = doc[sectionName];
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (rec.uri === undefined) continue;
      if (typeof rec.uri !== "string" || !rec.uri.trim()) {
        throw new AssetImportPathError(
          "UNPROVABLE_REFERENCE",
          `glTF "${ctx.consumerOriginalRelPath}" contains an invalid ${sectionName}.uri value`,
          { filePath: ctx.consumerOriginalRelPath },
        );
      }
      const rawUri = rec.uri.trim();
      if (/^data:/i.test(rawUri)) continue;
      if (EXTERNAL_URL_SCHEME_RE.test(rawUri)) {
        throw new AssetImportPathError(
          "UNPROVABLE_REFERENCE",
          `glTF "${ctx.consumerOriginalRelPath}" references external URL "${rawUri}"; bundle assets locally before adopting`,
          { filePath: ctx.consumerOriginalRelPath, uri: rawUri },
        );
      }
      const decoded = decodeReferenceUrlOnceStrict(rawUri, {
        strictOnInvalidEncoding: true,
        filePath: ctx.consumerOriginalRelPath,
      });
      if (!decoded) {
        throw new AssetImportPathError(
          "UNPROVABLE_REFERENCE",
          `glTF "${ctx.consumerOriginalRelPath}" contains an unsupported dependency URI "${rawUri}"`,
          { filePath: ctx.consumerOriginalRelPath, uri: rawUri },
        );
      }
      const resolved = resolvePosixSegmentsInsideRoot(
        ctx.consumerOriginalBaseDir,
        decoded.decodedPath,
        decoded.isRootRelative,
      );
      if (!resolved) {
        throw new AssetImportPathError(
          "PATH_UNSAFE",
          `glTF "${ctx.consumerOriginalRelPath}" dependency URI "${rawUri}" traverses outside project root`,
          { filePath: ctx.consumerOriginalRelPath, uri: rawUri },
        );
      }
      const mapped = tables.byNfcOriginal.get(resolved);
      const finalTargetPath = mapped?.targetRelPath ??
        (tables.allWorkspaceFilesNfc.has(resolved) && resolved.startsWith("assets/") &&
          !isOfflineArtSourcePath(resolved) && !isOfflineBlendMaster(resolved) &&
          !/\.(?:md|markdown)$/i.test(resolved) ? resolved : null);
      if (!finalTargetPath) {
        throw new AssetImportPathError(
          "UNPROVABLE_REFERENCE",
          `glTF "${ctx.consumerOriginalRelPath}" references missing or unimported dependency "${rawUri}" (${resolved}); bind or embed this asset before adopting`,
          { filePath: ctx.consumerOriginalRelPath, uri: rawUri, resolved },
        );
      }
      if (mapped && (sectionName === "buffers"
          ? mapped.verifiedExt !== "bin" || rec.byteLength !== mapped.bytes
          : !mapped.mediaType.startsWith("image/"))) {
        throw new AssetImportPathError("MEDIA_FORMAT_MISMATCH", `Invalid glTF ${sectionName} dependency: ${rawUri}`);
      }
      const nextUri = formatRewrittenReference(decoded, finalTargetPath, ctx.consumerFinalBaseDir);
      if (nextUri !== rec.uri) {
        replacements.set(rec.uri, nextUri);
      }
    }
  };

  rewriteUriList("buffers");
  rewriteUriList("images");

  if (!replacements.size) return source;
  return rewriteJsonStrings(source, (value, key, section) =>
    key === "uri" && (section === "buffers" || section === "images") ? replacements.get(value) ?? null : null,
  );
}

function rewriteHtmlContent(
  html: string,
  ctx: ReferenceResolutionContext,
  tables: LookupTables,
  onPublicDiscover?: (rawRef: string) => void,
): string {
  const doc = parseHtml(html, { sourceCodeLocationInfo: true });
  const edits: TextEdit[] = [];

  const visitNode = (node: DefaultTreeAdapterTypes.Node): void => {
    if ("tagName" in node) {
      const el = node as DefaultTreeAdapterTypes.Element;
      const loc = el.sourceCodeLocation;
      if (loc?.attrs) {
        for (const attr of el.attrs) {
          const attrNameLower = attr.name.toLowerCase();
          const fullName = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
          const attrLoc = loc.attrs[fullName.toLowerCase()] ?? loc.attrs[attrNameLower];
          if (!attrLoc) continue;

          if (HTML_URL_ATTRIBUTES.has(attrNameLower)) {
            if (onPublicDiscover) {
              onPublicDiscover(attr.value);
            } else {
              const rewritten = rewriteSingleUrlReference(
                attr.value,
                { ...ctx, explicitUrlSlot: true },
                tables,
              );
              if (rewritten !== null && rewritten !== attr.value) {
                const rawAttrSlice = html.slice(attrLoc.startOffset, attrLoc.endOffset);
                const eqIdx = rawAttrSlice.indexOf("=");
                const valSlice = eqIdx >= 0 ? rawAttrSlice.slice(eqIdx + 1).trimStart() : "";
                const quote: "\"" | "'" = valSlice.startsWith("'") ? "'" : "\"";
                const attrPrefix = eqIdx >= 0 ? rawAttrSlice.slice(0, eqIdx + 1) : `${fullName}=`;
                edits.push({
                  start: attrLoc.startOffset,
                  end: attrLoc.endOffset,
                  replacement: `${attrPrefix}${quote}${escapeHtmlAttrValue(rewritten, quote)}${quote}`,
                });
              }
            }
          } else if (HTML_SRCSET_ATTRIBUTES.has(attrNameLower)) {
            const res = rewriteSrcsetValue(attr.value, ctx, tables, onPublicDiscover);
            if (!onPublicDiscover && res.changed) {
              const rawAttrSlice = html.slice(attrLoc.startOffset, attrLoc.endOffset);
              const eqIdx = rawAttrSlice.indexOf("=");
              const valSlice = eqIdx >= 0 ? rawAttrSlice.slice(eqIdx + 1).trimStart() : "";
              const quote: "\"" | "'" = valSlice.startsWith("'") ? "'" : "\"";
              const attrPrefix = eqIdx >= 0 ? rawAttrSlice.slice(0, eqIdx + 1) : `${fullName}=`;
              edits.push({
                start: attrLoc.startOffset,
                end: attrLoc.endOffset,
                replacement: `${attrPrefix}${quote}${escapeHtmlAttrValue(res.value, quote)}${quote}`,
              });
            }
          } else if (attrNameLower === "style") {
            const nextCss = rewriteCssContent(attr.value, ctx, tables, onPublicDiscover);
            if (!onPublicDiscover && nextCss !== attr.value) {
              const rawAttrSlice = html.slice(attrLoc.startOffset, attrLoc.endOffset);
              const eqIdx = rawAttrSlice.indexOf("=");
              const valSlice = eqIdx >= 0 ? rawAttrSlice.slice(eqIdx + 1).trimStart() : "";
              const quote: "\"" | "'" = valSlice.startsWith("'") ? "'" : "\"";
              const attrPrefix = eqIdx >= 0 ? rawAttrSlice.slice(0, eqIdx + 1) : `${fullName}=`;
              edits.push({
                start: attrLoc.startOffset,
                end: attrLoc.endOffset,
                replacement: `${attrPrefix}${quote}${escapeHtmlAttrValue(nextCss, quote)}${quote}`,
              });
            }
          }
        }
      }

      if ("content" in el && el.tagName === "template") {
        visitNode((el as DefaultTreeAdapterTypes.Template).content);
      }
      if (el.tagName === "style") {
        for (const child of el.childNodes) {
          if ("value" in child && child.nodeName === "#text" && child.sourceCodeLocation) {
            const nextCss = rewriteCssContent(child.value, ctx, tables, onPublicDiscover);
            if (!onPublicDiscover && nextCss !== child.value) {
              edits.push({
                start: child.sourceCodeLocation.startOffset,
                end: child.sourceCodeLocation.endOffset,
                replacement: nextCss,
              });
            }
          }
        }
        return;
      }

      if (el.tagName === "script") {
        const typeAttr = el.attrs.find((a) => a.name.toLowerCase() === "type")?.value.trim().toLowerCase() ?? "";
        const idAttr = el.attrs.find((a) => a.name.toLowerCase() === "id")?.value.trim() ?? "";
        const isJsonScript =
          typeAttr === "application/json" ||
          typeAttr === "application/ld+json" ||
          idAttr === "pm-asset-paths" ||
          idAttr === "pm-editable-document";
        const isJsScript =
          typeAttr === "" ||
          typeAttr === "module" ||
          typeAttr === "text/javascript" ||
          typeAttr === "application/javascript";

        for (const child of el.childNodes) {
          if (!("value" in child) || child.nodeName !== "#text" || !child.sourceCodeLocation) continue;
          if (!child.value.trim()) continue;
          if (isJsonScript) {
            const nextJson = rewriteJsonContent(child.value, ctx, tables,
              idAttr === "pm-asset-paths" || idAttr === "pm-editable-document", onPublicDiscover);
            if (!onPublicDiscover && nextJson !== child.value) {
              edits.push({
                start: child.sourceCodeLocation.startOffset,
                end: child.sourceCodeLocation.endOffset,
                replacement: nextJson,
              });
            }
          } else if (isJsScript) {
            const scan = scanJavaScriptLiteralsWithAcorn(child.value, `${ctx.consumerOriginalRelPath}#inline-script`);
            if (onPublicDiscover) {
              for (const lit of scan.literals) {
                if (!lit.isModuleSpecifier) onPublicDiscover(lit.value);
              }
            } else {
              const nextJs = rewriteScriptScanResult(child.value, scan, ctx, tables);
              if (nextJs !== child.value) {
                edits.push({
                  start: child.sourceCodeLocation.startOffset,
                  end: child.sourceCodeLocation.endOffset,
                  replacement: nextJs,
                });
              }
            }
          }
        }
        return;
      }
    }

    if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        visitNode(child);
      }
    }
  };

  visitNode(doc);
  return onPublicDiscover ? html : applyTextEdits(html, edits);
}

function resolveStyleEntryFromProjectJson(rawText: string | null): string {
  if (!rawText) return "src/style.css";
  try {
    const parsed = JSON.parse(rawText) as { style?: unknown };
    if (typeof parsed?.style === "string" && parsed.style.trim()) {
      return parsed.style.trim().replace(/^\.\//, "");
    }
  } catch {
    // Fall back to default style path.
  }
  return "src/style.css";
}

function buildConsumerResolutionContext(
  consumerOriginalRelPath: string,
  consumerFinalRelPath: string,
  declaredStylePath: string,
): ReferenceResolutionContext {
  const ext = path.posix.extname(consumerOriginalRelPath).toLowerCase();
  if (ext === ".gltf") {
    const origDir = path.posix.dirname(consumerOriginalRelPath);
    const finalDir = path.posix.dirname(consumerFinalRelPath);
    return {
      consumerOriginalRelPath,
      consumerFinalRelPath,
      consumerOriginalBaseDir: origDir === "." ? "" : origDir,
      consumerFinalBaseDir: finalDir === "." ? "" : finalDir,
      explicitUrlSlot: true,
      allowPublicRootFallback: false,
    };
  }
  if (ext === ".css") {
    const isMainBundledStyle = consumerOriginalRelPath === declaredStylePath;
    const effectiveFinal = isMainBundledStyle ? "assets/style.css" : consumerFinalRelPath;
    const baseDir = path.posix.dirname(effectiveFinal);
    return {
      consumerOriginalRelPath,
      consumerFinalRelPath: effectiveFinal,
      consumerOriginalBaseDir: baseDir === "." ? "" : baseDir,
      consumerFinalBaseDir: baseDir === "." ? "" : baseDir,
      explicitUrlSlot: true,
      allowPublicRootFallback: true,
    };
  }
  if (ext === ".html" || ext === ".htm") {
    const baseDir = path.posix.dirname(consumerFinalRelPath);
    return {
      consumerOriginalRelPath,
      consumerFinalRelPath,
      consumerOriginalBaseDir: baseDir === "." ? "" : baseDir,
      consumerFinalBaseDir: baseDir === "." ? "" : baseDir,
      explicitUrlSlot: true,
      allowPublicRootFallback: true,
    };
  }
  // JS/TS/JSON in `src/` resolve relative to document root `/` at runtime;
  // static files directly inside `assets/` resolve relative to their served directory or root.
  const isStaticAssetDir = consumerFinalRelPath.startsWith("assets/");
  const staticBase = isStaticAssetDir ? path.posix.dirname(consumerFinalRelPath) : "";
  return {
    consumerOriginalRelPath,
    consumerFinalRelPath,
    consumerOriginalBaseDir: staticBase === "." ? "" : staticBase,
    consumerFinalBaseDir: staticBase === "." ? "" : staticBase,
    explicitUrlSlot: false,
    allowPublicRootFallback: true,
  };
}

function isEligibleConsumerFile(relPath: string): boolean {
  if (isOfflineArtSourcePath(relPath) || relPath.startsWith("public/")) return false;
  const ext = path.posix.extname(relPath).toLowerCase();
  if (!CONSUMER_TEXT_EXTENSIONS.has(ext)) return false;
  if (relPath === "index.html" || relPath === "voxa.project.json") return true;
  if (relPath.startsWith("src/")) return true;
  if (relPath.startsWith("assets/")) return true;
  return false;
}

/**
 * Rewrites references inside a single consumer file content (pure function for unit tests & host).
 */
export async function rewriteConsumerFileReferences(params: {
  readonly relPath: string;
  readonly finalRelPath?: string;
  readonly content: string;
  readonly plan: AssetImportPlan;
  readonly allWorkspaceFiles: readonly string[];
  readonly publicFiles?: readonly string[];
  readonly declaredStylePath?: string;
  readonly threeEngineOptions?: Three3DEngineOptions;
}): Promise<string> {
  const { relPath, content, plan } = params;
  const finalRelPath = params.finalRelPath ?? relPath;
  const declaredStylePath = params.declaredStylePath ?? "src/style.css";
  const tables = buildLookupTables(plan, params.allWorkspaceFiles, params.publicFiles ?? []);
  const ctx = buildConsumerResolutionContext(relPath, finalRelPath, declaredStylePath);
  const ext = path.posix.extname(relPath).toLowerCase();

  if (ext === ".gltf") {
    return rewriteGltfDocument(content, ctx, tables);
  }
  if (ext === ".html" || ext === ".htm") {
    return rewriteHtmlContent(content, ctx, tables);
  }
  if (ext === ".css") {
    return rewriteCssContent(content, ctx, tables);
  }
  if (ext === ".json") {
    const isManifestOrDoc = relPath === "src/assets.manifest.json" || relPath === "src/editable-document.json";
    return rewriteJsonContent(content, ctx, tables, isManifestOrDoc);
  }
  if (JS_EXTENSIONS.has(ext)) {
    const scan = scanJavaScriptLiteralsWithAcorn(content, relPath);
    return rewriteScriptScanResult(content, scan, ctx, tables);
  }
  if (TS_EXTENSIONS.has(ext)) {
    const scan = await locateTypeScriptAssetLiterals(content, relPath, params.threeEngineOptions);
    return rewriteScriptScanResult(content, scan, ctx, tables);
  }
  return content;
}

function extractGltfRelativeDependencies(
  gltfText: string,
  gltfRelPath: string,
): Array<{ readonly resolvedNfcPath: string; readonly byteLength?: number; readonly isBuffer: boolean }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(gltfText);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const doc = parsed as Record<string, unknown>;
  const baseDir = path.posix.dirname(gltfRelPath);
  const effectiveBase = baseDir === "." ? "" : baseDir;
  const out: Array<{ readonly resolvedNfcPath: string; readonly byteLength?: number; readonly isBuffer: boolean }> = [];

  for (const [section, isBuffer] of [["buffers", true], ["images", false]] as const) {
    const list = doc[section];
    if (!Array.isArray(list)) continue;
    for (const [index, item] of list.entries()) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.uri !== "string" || !rec.uri.trim() || /^data:/i.test(rec.uri.trim())) continue;
      const decoded = decodeReferenceUrlOnceStrict(rec.uri.trim(), {
        strictOnInvalidEncoding: true,
        filePath: gltfRelPath,
      });
      if (!decoded) continue;
      const resolved = resolvePosixSegmentsInsideRoot(effectiveBase, decoded.decodedPath, decoded.isRootRelative);
      if (!resolved) continue;
      const byteLength =
        isBuffer && typeof rec.byteLength === "number" && Number.isSafeInteger(rec.byteLength) && rec.byteLength > 0
          ? rec.byteLength
          : undefined;
      // An arbitrary JSON file declaring a matching byte count cannot vouch
      // for a binary. Require glTF 2 and a real, in-bounds view into this buffer.
      const hasValidView = byteLength !== undefined && (doc.asset as { version?: unknown } | null)?.version === "2.0" &&
        Array.isArray(doc.bufferViews) && doc.bufferViews.some(view => {
          if (view?.buffer !== index) return false;
          const offset = view.byteOffset ?? 0;
          return Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(view.byteLength) &&
            view.byteLength > 0 && offset + view.byteLength <= byteLength;
        });
      out.push({
        resolvedNfcPath: resolved,
        ...(hasValidView && byteLength !== undefined ? { byteLength } : {}),
        isBuffer,
      });
    }
  }
  return out;
}

async function discoverReferencedPublicFiles(params: {
  readonly canonicalRoot: string;
  readonly allTrackedFiles: readonly string[];
  readonly publicFiles: readonly string[];
  readonly selectedPublicPaths?: readonly string[];
  readonly declaredStylePath: string;
  readonly threeEngineOptions?: Three3DEngineOptions;
  readonly signal?: AbortSignal;
}): Promise<Set<string>> {
  const { canonicalRoot, allTrackedFiles, publicFiles, declaredStylePath, threeEngineOptions, signal } = params;
  const discovered = new Set<string>();
  const publicByNfc = new Map<string, string>();
  for (const pf of publicFiles) {
    publicByNfc.set(pf.normalize("NFC"), pf);
  }
  const allFilesNfc = new Set(allTrackedFiles.map((f) => f.normalize("NFC")));

  for (const sel of params.selectedPublicPaths ?? []) {
    const clean = sel.replace(/^\.\//, "");
    const hit = publicByNfc.get(clean.normalize("NFC"));
    if (hit) {
      discovered.add(hit);
    } else if (clean.startsWith("public/")) {
      throw new AssetImportPathError("PATH_UNSAFE", `Selected public asset does not exist: ${sel}`);
    }
  }

  if (publicFiles.length === 0) return discovered;

  const emptyTables: LookupTables = {
    byNfcOriginal: new Map(),
    allWorkspaceFilesNfc: allFilesNfc,
    publicFilesNfc: new Set(publicByNfc.keys()),
    renamedNonAsciiParentDirsNfc: new Set(),
    renamedEntries: [],
  };

  for (const rel of allTrackedFiles) {
    signal?.throwIfAborted();
    if (!isEligibleConsumerFile(rel)) continue;
    const ext = path.posix.extname(rel).toLowerCase();
    const { bytes } = await readWorkspaceFileBeforeHash(canonicalRoot, rel, MAX_CONSUMER_TEXT_BYTES, signal);
    if (bytes.includes(0)) continue;
    let content: string;
    try {
      content = decodeUtf8(bytes);
    } catch {
      continue;
    }

    const ctx = buildConsumerResolutionContext(rel, rel, declaredStylePath);
    const onRef = (rawRef: string, importMetaUrl = false) => {
      const decoded = decodeReferenceUrlOnceStrict(rawRef, {
        strictOnInvalidEncoding: shouldEnforceStrictReferenceValidation(rawRef, false),
        filePath: rel,
      });
      if (!decoded) return;
      const hit = resolvePublicDiscoveryMatch(decoded, scriptUrlContext(ctx, importMetaUrl), allFilesNfc, publicByNfc);
      if (hit) discovered.add(hit);
    };

    if (ext === ".html" || ext === ".htm") {
      rewriteHtmlContent(content, ctx, emptyTables, onRef);
    } else if (ext === ".css") {
      rewriteCssContent(content, ctx, emptyTables, onRef);
    } else if (ext === ".json") {
      rewriteJsonContent(content, ctx, emptyTables, false, onRef);
    } else if (ext === ".gltf") {
      for (const dep of extractGltfRelativeDependencies(content, rel)) {
        const hit = publicByNfc.get(dep.resolvedNfcPath);
        if (hit) discovered.add(hit);
      }
    } else if (JS_EXTENSIONS.has(ext)) {
      const scan = scanJavaScriptLiteralsWithAcorn(content, rel);
      for (const lit of scan.literals) {
        if (!lit.isModuleSpecifier) onRef(lit.value, lit.isImportMetaUrlArg);
      }
    } else if (TS_EXTENSIONS.has(ext)) {
      const scan = await locateTypeScriptAssetLiterals(content, rel, threeEngineOptions);
      for (const lit of scan.literals) {
        if (!lit.isModuleSpecifier) onRef(lit.value, lit.isImportMetaUrlArg);
      }
    }
  }

  // Transitively follow any discovered `.gltf` files under `public/`.
  const queue = [...discovered];
  const visited = new Set<string>(queue);
  while (queue.length > 0) {
    signal?.throwIfAborted();
    const cur = queue.shift()!;
    if (!cur.toLowerCase().endsWith(".gltf")) continue;
    validateRawAssetImportPath(cur);
    const { bytes } = await readWorkspaceFileBeforeHash(canonicalRoot, cur, MAX_CONSUMER_TEXT_BYTES, signal);
    if (bytes.includes(0)) continue;
    const text = decodeUtf8(bytes);
    for (const dep of extractGltfRelativeDependencies(text, cur)) {
      const hit = publicByNfc.get(dep.resolvedNfcPath);
      if (hit && !visited.has(hit)) {
        visited.add(hit);
        discovered.add(hit);
        queue.push(hit);
      }
    }
  }

  return discovered;
}

export interface PreparedWorkspaceAssetImport {
  readonly plan: AssetImportPlan;
  readonly rewrites: readonly PlannedConsumerFileRewrite[];
}

/**
 * Pure read-only planning phase run BEFORE `snapshotSource` during explicit external edit adoption.
 * - Scoped strictly to Web engines (`phaser-2d`, `three-3d`)
 * - Leaves safe ASCII projects, Godot, managed slots, generated code, and offline `art-source/` untouched
 * - Imports loose non-ASCII/space `assets/` media AND explicitly referenced/selected `public/` media
 *   without turning on blanket `public/` copying
 * - Plans all structured consumer reference rewrites in memory BEFORE mutating any workspace file.
 */
export async function prepareWorkspaceAssetImport(params: {
  readonly workspaceDir: string;
  readonly engineId: string;
  readonly selectedPublicPaths?: readonly string[];
  readonly threeEngineOptions?: Three3DEngineOptions;
  readonly limits?: AssetImportPlanLimits;
  readonly signal?: AbortSignal;
}): Promise<PreparedWorkspaceAssetImport | null> {
  const { workspaceDir, engineId, selectedPublicPaths, threeEngineOptions, limits, signal } = params;
  signal?.throwIfAborted();
  if (!isWebAssetImportEngine(engineId)) return null;

  const scanned = await scanWorkspaceForAssetImport(workspaceDir, {
    ...(limits ? { limits } : {}),
    ...(signal ? { signal } : {}),
  });

  // Existing ASCII-only workspaces do not opt into normalization through adoption alone.
  if (
    scanned.unsafeAssetFiles.length === 0 &&
    !scanned.publicFiles.some(rel => /[^\x21-\x7e]/.test(rel)) &&
    (!selectedPublicPaths || selectedPublicPaths.length === 0)
  ) {
    return null;
  }

  let declaredStylePath = "src/style.css";
  if (scanned.allTrackedFiles.includes("voxa.project.json")) {
    const { bytes } = await readWorkspaceFileWithIdentity(
      scanned.canonicalRoot,
      "voxa.project.json",
      64 * 1024,
      signal,
    );
    declaredStylePath = resolveStyleEntryFromProjectJson(decodeUtf8(bytes));
  }

  const referencedPublicFiles = await discoverReferencedPublicFiles({
    canonicalRoot: scanned.canonicalRoot,
    allTrackedFiles: scanned.allTrackedFiles,
    publicFiles: scanned.publicFiles,
    ...(selectedPublicPaths ? { selectedPublicPaths } : {}),
    declaredStylePath,
    ...(threeEngineOptions ? { threeEngineOptions } : {}),
    ...(signal ? { signal } : {}),
  });

  const candidatePaths = new Set<string>([
    ...scanned.unsafeAssetFiles,
    ...referencedPublicFiles,
  ]);
  for (const rel of scanned.publicFiles) {
    if (!candidatePaths.has(rel) && /[^\x21-\x7e]/.test(rel)) {
      throw new AssetImportPathError("UNPROVABLE_REFERENCE", `Bind public asset "${rel}" using a complete URL before adopting`);
    }
  }
  if (candidatePaths.size === 0) return null;

  const maxSingleFileBytes = limits?.maxSingleFileBytes ?? LOCAL_ASSET_IMPORT_LIMITS.maxSingleFileBytes;
  const maxTotalBytes = limits?.maxTotalBytes ?? LOCAL_ASSET_IMPORT_LIMITS.maxTotalBytes;
  const runtimeFiles = scanned.allTrackedFiles.filter(rel => !isOfflineArtSourcePath(rel) && !isOfflineBlendMaster(rel));
  if (runtimeFiles.length > (limits?.maxFiles ?? LOCAL_ASSET_IMPORT_LIMITS.maxFiles)) {
    throw new AssetImportPathError("LIMIT_EXCEEDED", "Too many workspace files for asset import");
  }
  for (const rel of runtimeFiles) {
    if (candidatePaths.has(rel)) validateRawAssetImportPath(rel, limits);
    else assertTrackedSourcePath(rel);
  }

  // Read every candidate asset strictly with no-symlink + bounded post-open identity verification.
  const candidateInputs: AssetImportCandidateInput[] = [];
  const allowedGltfBinByteLengths = new Map<string, number>();

  let loadedBytes = 0;
  for (const rel of [...candidatePaths].sort()) {
    signal?.throwIfAborted();
    const { bytes, identity } = await readWorkspaceFileBeforeHash(
      scanned.canonicalRoot,
      rel,
      Math.min(maxSingleFileBytes, maxTotalBytes - loadedBytes),
      signal,
    );
    loadedBytes += bytes.length;
    candidateInputs.push({
      rawRelPath: rel,
      bytes,
      identity,
      sourceScope: rel.startsWith("public/") ? "public" : "assets",
    });
    if (rel.toLowerCase().endsWith(".gltf") && !bytes.includes(0)) {
      const text = decodeUtf8(bytes);
      for (const dep of extractGltfRelativeDependencies(text, rel)) {
        if (dep.isBuffer && dep.byteLength !== undefined) {
          allowedGltfBinByteLengths.set(dep.resolvedNfcPath, dep.byteLength);
        }
      }
    }
  }

  // A binary GLB already at an ASCII path can also have external URIs that
  // would break when a loose dependency is moved. Do not edit the binary.
  for (const rel of scanned.safeAssetFiles) {
    if (rel.toLowerCase().endsWith(".glb")) {
      const { bytes } = await readWorkspaceFileBeforeHash(scanned.canonicalRoot, rel, maxSingleFileBytes, signal);
      const { doc } = readGlbDocument(bytes, maxSingleFileBytes);
      for (const list of [doc.buffers, doc.images]) {
        if (Array.isArray(list) && list.some(item => typeof item?.uri === "string" && !/^data:/i.test(item.uri))) {
          throw new AssetImportPathError("EXTERNAL_GLB_DEPENDENCY", `Re-export "${rel}" as a self-contained GLB before importing`);
        }
      }
    }
    if (!rel.toLowerCase().endsWith(".gltf")) continue;
    const { bytes } = await readWorkspaceFileWithIdentity(scanned.canonicalRoot, rel, MAX_CONSUMER_TEXT_BYTES, signal);
    if (bytes.includes(0)) continue;
    const text = decodeUtf8(bytes);
    for (const dep of extractGltfRelativeDependencies(text, rel)) {
      if (dep.isBuffer && dep.byteLength !== undefined) {
        allowedGltfBinByteLengths.set(dep.resolvedNfcPath, dep.byteLength);
      }
    }
  }

  // Measure untouched runtime workspace bytes honestly so `maxTotalBytes` reflects the whole bundle,
  // excluding offline art-source and `.blend` masters that are never packaged into runtime builds.
  let existingUntouchedBytes = 0;
  for (const rel of scanned.allTrackedFiles) {
    if (candidatePaths.has(rel)) continue;
    if (isOfflineArtSourcePath(rel) || isOfflineBlendMaster(rel)) continue;
    signal?.throwIfAborted();
    const st = await lstat(path.join(scanned.canonicalRoot, ...rel.split("/")));
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new AssetImportPathError("SYMLINK_FORBIDDEN", `Unexpected non-regular file during size scan: ${rel}`);
    }
    existingUntouchedBytes += st.size;
  }

  const plan = await planAssetImport(candidateInputs, {
    existingWorkspacePaths: runtimeFiles,
    existingWorkspaceBytes: existingUntouchedBytes,
    allowedGltfBinByteLengths,
    ...(limits ? { limits } : {}),
    ...(signal ? { signal } : {}),
  });

  if (plan.entries.length === 0) return null;

  // Plan structured reference rewrites for all untouched consumer files + any imported `.gltf` files.
  const rewrites: PlannedConsumerFileRewrite[] = [];
  const consumerFilesToCheck: Array<{
    readonly relPath: string;
    readonly finalRelPath: string;
    readonly isImportedGltf: boolean;
    readonly preRead?: { readonly bytes: Buffer; readonly identity: SourceFileIdentity };
  }> = [];

  for (const rel of scanned.allTrackedFiles) {
    if (candidatePaths.has(rel)) continue;
    if (!isEligibleConsumerFile(rel)) continue;
    consumerFilesToCheck.push({ relPath: rel, finalRelPath: rel, isImportedGltf: false });
  }
  for (const entry of plan.entries) {
    if (entry.verifiedExt === "gltf" && entry.identity) {
      consumerFilesToCheck.push({
        relPath: entry.rawRelPath,
        finalRelPath: entry.targetRelPath,
        isImportedGltf: true,
        preRead: { bytes: entry.payload, identity: entry.identity },
      });
    }
  }

  for (const item of consumerFilesToCheck) {
    signal?.throwIfAborted();
    const loaded =
      item.preRead ??
      (await readWorkspaceFileWithIdentity(scanned.canonicalRoot, item.relPath, MAX_CONSUMER_TEXT_BYTES, signal));
    if (loaded.bytes.includes(0)) {
      throw new AssetImportPathError("UNPROVABLE_REFERENCE", `Binary data in asset consumer: ${item.relPath}`);
    }
    let originalContent: string;
    try {
      originalContent = decodeUtf8(loaded.bytes);
    } catch {
      throw new AssetImportPathError("UNPROVABLE_REFERENCE", `Invalid UTF-8 in asset consumer: ${item.relPath}`);
    }

    const updatedContent = await rewriteConsumerFileReferences({
      relPath: item.relPath,
      finalRelPath: item.finalRelPath,
      content: originalContent,
      plan,
      allWorkspaceFiles: scanned.allTrackedFiles,
      publicFiles: scanned.publicFiles,
      declaredStylePath,
      ...(threeEngineOptions ? { threeEngineOptions } : {}),
    });

    if (updatedContent !== originalContent) {
      rewrites.push({
        relPath: item.relPath,
        finalRelPath: item.finalRelPath,
        originalContent,
        updatedContent,
        identity: loaded.identity,
        ...(item.isImportedGltf ? { isImportedGltf: true } : {}),
      });
    }
  }

  return { plan, rewrites };
}
