import { z } from "zod";
import {
  AssetsManifestSchema, BROWSER_PROJECT_PATH, BrowserProjectSchema, canonicalJson, DesignConstraintsSchema,
  GameConfigSchema, PersistedEditableDocumentSchema,
} from "@pressmake/protocol";
import { PlayDeclarationsSchema } from "@pressmake/protocol/play";

// Mirror both browser adapters' structure checks and their Play packaging step.
// The editable document explicitly permits additional host fields.
const schemas = new Map<string, z.ZodTypeAny>([
  ["design-constraints.json", DesignConstraintsSchema],
  ["src/config.json", GameConfigSchema],
  ["src/assets.manifest.json", AssetsManifestSchema],
  ["src/editable-document.json", PersistedEditableDocumentSchema.passthrough()],
  [BROWSER_PROJECT_PATH, BrowserProjectSchema],
  ["src/voxa-play.json", PlayDeclarationsSchema],
  ["voxa-play.json", PlayDeclarationsSchema],
]);

export const isProjectJson = (path: string) => schemas.has(path);
export const schemaHint = "Use read_file to inspect the current file. Preserve its required schema and existing sections. Do not invent keys.";

export interface ProjectIssue {
  path: string;
  code: string;
  message: string;
}

function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (schema instanceof z.ZodEffects) return unwrap(schema.innerType());
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return unwrap(schema.unwrap());
  if (schema instanceof z.ZodDefault) return unwrap(schema.removeDefault());
  return schema;
}

// Record keys, unknown keys, actual values and even custom Zod messages can
// contain arbitrary source text. Only print schema-owned names and array indices.
function field(schema: z.ZodTypeAny, path: z.ZodIssue["path"]) {
  let name = "";
  for (const key of path) {
    schema = unwrap(schema);
    if (schema instanceof z.ZodArray && typeof key === "number") {
      name += "[" + key + "]";
      schema = schema.element;
    } else if (schema instanceof z.ZodObject && typeof key === "string" && Object.hasOwn(schema.shape, key)) {
      name += (name ? "." : "") + key;
      schema = schema.shape[key];
    } else break;
  }
  return { name: name || "$", schema: unwrap(schema) };
}

function explain(issue: z.ZodIssue, schema: z.ZodTypeAny) {
  const required = schema instanceof z.ZodObject
    ? Object.keys(schema.shape).filter(key => !schema.shape[key].isOptional()).slice(0, 6) : [];
  switch (issue.code) {
    case "invalid_type": {
      const expected = schema instanceof z.ZodEnum ? "one of " + schema.options.join(", ") : issue.expected;
      return (issue.received === "undefined" ? "Required " : "Expected ") + expected +
        (required.length ? " with " + required.join(", ") : "");
    }
    case "unrecognized_keys": {
      return "Unrecognized keys. " + (required.length ? "Required fields include " + required.join(", ")
        : "Remove fields outside the schema");
    }
    case "invalid_enum_value": case "invalid_union_discriminator": return "Expected one of " + issue.options.join(", ");
    case "invalid_literal": return "Expected " + JSON.stringify(issue.expected);
    case "too_small": return "Minimum " + issue.type + " size or value is " + issue.minimum;
    case "too_big": return "Maximum " + issue.type + " size or value is " + issue.maximum;
    case "invalid_string": return "Expected a string in the required format";
    case "invalid_union": return "Expected one of the declared shapes";
    default:
      if (schema === GameConfigSchema.innerType()) return "Match each unique spec to a value with the declared type, range and step";
      if (schema === DesignConstraintsSchema.innerType()) return "Use unique lockedRules IDs";
      return "Value violates a schema constraint";
  }
}

// Preserve the original object for tuning edits. Serializing Zod's parsed
// output would also apply defaults and strip unrelated fields.
function validateJson<S extends z.ZodTypeAny>(schema: S, text: string):
    { ok: true; value: z.input<S> } | { ok: false; issues: ProjectIssue[] } {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, issues: [{ path: "$", code: "invalid_json", message: "Invalid JSON syntax" }] };
  }
  const result = schema.safeParse(value);
  if (result.success) return { ok: true, value };

  // Report a representative index per repeated array error so one long list
  // cannot crowd out missing sections in the bounded repair prompt.
  const unique = new Set<string>();
  const groups = new Map<string, ProjectIssue>();
  const rest: ProjectIssue[] = [];
  for (const issue of result.error.issues) {
    const { name, schema: part } = field(schema, issue.path);
    const key = name.replace(/\[\d+\]/g, "[]") + ":" + issue.code;
    if (unique.has(key)) continue;
    unique.add(key);
    const item = { path: name, code: issue.code, message: explain(issue, part).slice(0, 160) };
    const group = name.split(/[.\[]/, 1)[0] + ":" + issue.code;
    if (!groups.has(group)) groups.set(group, item);
    else if (rest.length < 12) rest.push(item);
    if (groups.size === 12) break;
  }
  return { ok: false, issues: [...groups.values(), ...rest].slice(0, 12) };
}

export const validateTuning = (text: string) => validateJson(GameConfigSchema, text);

// Keep omitted fields in their original form. Parsing a whole design back
// through Zod would also apply defaults to unrelated sections.
export function designRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* An invalid candidate still goes through projectJsonIssues. */ }
}

export function savedRule(text: string) {
  const design = designRecord(text);
  if (!design?.gameplayRule || !DesignConstraintsSchema.safeParse(design).success) return;
  const {gameplayRule, experienceProbe, creatorRequest} = design;
  const rule = gameplayRule as {kind: string; quote: string; expected?: string};
  if (rule.kind === "contrast" || rule.kind === "pending")
    return {gameplayRule: rule, experienceProbe, creatorRequest};
}

export function keepOmittedRule(content: string, prior: NonNullable<ReturnType<typeof savedRule>>) {
  const next = designRecord(content);
  if (!next) return content;
  // An explicit replacement (including open) is the author's way to reflect
  // a changed request. Omitting the field in an unrelated rewrite is not.
  if (Object.hasOwn(next, "gameplayRule") &&
      canonicalJson(next.gameplayRule) !== canonicalJson(prior.gameplayRule)) return content;
  let changed = false;
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined || Object.hasOwn(next, key)) continue;
    next[key] = value;
    changed = true;
  }
  return changed ? JSON.stringify(next, null, content.includes("\n") ? 2 : undefined) : content;
}

export function projectJsonIssues(file: string, text: string, tuning = false): ProjectIssue[] {
  const schema = schemas.get(file) ?? (tuning ? GameConfigSchema : undefined);
  if (!schema) return [];
  const max = schema === PlayDeclarationsSchema ? 8192 : schema === BrowserProjectSchema ? 65536 : undefined;
  if (max && Buffer.byteLength(text) > max)
    return [{ path: "$", code: "too_big", message: "Maximum file size is " + max + " bytes" }];
  const result = validateJson(schema, text);
  return result.ok ? [] : result.issues;
}
