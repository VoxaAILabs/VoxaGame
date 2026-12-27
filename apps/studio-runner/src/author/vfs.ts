import { z } from "zod";
import { SourceManifestSchema, scanTextForSecrets, type SourceManifest } from "@pressmake/cloud-contract";
import * as protocol from "@pressmake/protocol";
import { previewMetricSlots } from "@pressmake/cloud-contract/studio/device-rule";
import * as authoring from "@pressmake/core/authoring";
import type { PreviewObservation } from "@pressmake/protocol/studio";
import { decodeUtf8, sha256Hex } from "@pressmake/protocol/node";
import { PlayDigestSchema } from "@pressmake/protocol/play";
import { AuthorToolSchema, digest, SceneSchema, sourcePath, type Media, type TuningPatch } from "./tools.js";
import { keepOmittedRule, projectJsonIssues, savedRule, schemaHint, validateTuning, type ProjectIssue } from "./project-json.js";

type File = SourceManifest["files"][number];
export interface Blob {
  kind: "file";
  bytes: Uint8Array;
}
export interface SourceAccess {
  // Scoped CAS only. The control plane resolves chunks and checks read authority.
  read(digest: string, signal: AbortSignal): Promise<Blob>;
}
export const SourcePolicySchema = z.object({
  maxBytes: z.number().int().safe().positive(), maxFiles: z.number().int().positive().max(4096),
  maxTextBytes: z.number().int().positive().max(4 * 1024 * 1024),
  // The catalog binds the engine lock to exact immutable tooling inputs.
  locks: z.array(z.object({
    digest: PlayDigestSchema, engine: z.enum(["phaser-2d", "three-3d"]),
    engineVersion: z.string(), runtimeVersion: z.string(),
    pinned: z.array(z.object({ path: sourcePath, digest: PlayDigestSchema }).strict()),
  }).strict()).min(1),
  tuningFiles: z.array(sourcePath),
}).strict();
export type SourcePolicy = z.infer<typeof SourcePolicySchema>;
export interface Change {
  path: string;
  previous: string | null;
  file: File | null;
  blob?: Blob;
  preview?: TuningPatch;
}
export interface ToolResult {
  output: unknown;
  change?: Change;
}

// Only local, side-effect-free editing mistakes can be repaired by the model.
// Storage, permission, integrity and budget failures must stop the turn.
export class EditRejected extends Error {
  constructor(code: string, readonly detail?: { path: string; issues: ProjectIssue[]; hint: string }) {
    super(code);
  }
}

const tooling = /^(?:package\.json|(?:npm-shrinkwrap|package-lock|deno|jsr|tsconfig[^/]*|jsconfig)\.json|(?:bun|yarn|deno)\.lockb?|pnpm-(?:lock|workspace)\.yaml|(?:vite|webpack|esbuild|rollup|babel|postcss|tailwind|next)\.config\..+)$/i;
function isTextFile(file: File) {
  return file.usage === "code" || file.usage === "config" || file.usage === "data";
}
function writableUsage(path: string): File["usage"] {
  if (/\.(?:[cm]?[jt]sx?|css|html|glsl|vert|frag|wgsl)$/i.test(path)) return "code";
  if (/\.json$/i.test(path)) return "config";
  if (/\.(txt|csv|md|svg)$/i.test(path)) return "data";
  throw Error("INVALID_SOURCE");
}
function mediaUsage(media: Media, path: string): File["usage"] {
  switch (media.kind) {
    case "model3d": case "rig": case "animation": if (/\.glb$/i.test(path)) return "model"; break;
    case "image": if (/\.(png|webp|jpe?g)$/i.test(path)) return "image"; break;
    default: if (/\.(wav|mp3|ogg|flac|m4a)$/i.test(path)) return "audio";
  }
  throw Error("INVALID_SOURCE");
}

function validate(manifest: SourceManifest, policy: SourcePolicy): Set<string> {
  const lock = policy.locks.find(l => l.digest === manifest.dependencyLock && l.engine === manifest.engine &&
    l.engineVersion === manifest.engineVersion && l.runtimeVersion === manifest.runtimeVersion);
  if (!lock || lock.pinned.some(p => !manifest.files.some(f => f.path === p.path && f.digest === p.digest))) {
    throw Error("LOCK_MISMATCH");
  }
  const pinned = new Set(lock.pinned.map(p => p.path));
  let remaining = policy.maxBytes;
  if (manifest.files.length > policy.maxFiles) throw Error("BUDGET_EXCEEDED");
  const names = new Map<string, string>();
  for (const file of manifest.files) {
    sourcePath.parse(file.path);
    if ((remaining -= file.bytes) < 0) throw Error("BUDGET_EXCEEDED");
    const parts = file.path.split("/");
    if (file.usage === "lock" && file.digest !== lock.digest && !pinned.has(file.path)) throw Error("LOCK_MISMATCH");
    if (parts.some(p => tooling.test(p)) && !pinned.has(file.path) && file.usage !== "lock") throw Error("LOCK_MISMATCH");
    if (file.usage === "lock") pinned.add(file.path);
    for (let i = 1; i <= parts.length; i++) {
      const path = parts.slice(0, i).join("/");
      const existing = names.get(path.toLowerCase());
      if (existing && path !== existing) throw Error("INVALID_SOURCE");
      names.set(path.toLowerCase(), path);
    }
  }
  return pinned;
}

// One immutable working snapshot per step. Edits return a diff, never a host path.
export class AuthorVfs {
  readonly #manifest: SourceManifest;
  readonly #policy: SourcePolicy;
  readonly #pinned: Set<string>;
  constructor(source: SourceManifest, readonly parentRevision: number, policy: SourcePolicy,
    private readonly access: SourceAccess) {
    this.#manifest = SourceManifestSchema.parse(source);
    this.#policy = SourcePolicySchema.parse(policy);
    this.#pinned = validate(this.#manifest, this.#policy);
  }

  manifest(change?: Change): SourceManifest {
    const files = this.#manifest.files.filter(f => f.path !== change?.path);
    if (change?.file) files.push(change.file);
    if (change) files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const next = SourceManifestSchema.parse({ ...this.#manifest, files });
    validate(next, this.#policy);
    return next;
  }

  private entry(path: string) {
    return this.#manifest.files.find(f => f.path === path);
  }

  async bytes(path: string, signal: AbortSignal): Promise<Uint8Array> {
    const file = this.entry(sourcePath.parse(path));
    if (!file) throw Error("INVALID_SOURCE");
    signal.throwIfAborted();
    const blob = await this.access.read(file.digest, signal);
    signal.throwIfAborted();
    if (blob.kind !== "file" || !(blob.bytes instanceof Uint8Array) || blob.bytes.length !== file.bytes ||
      sha256Hex(blob.bytes) !== file.digest) throw Error("INVALID_SOURCE");
    if (file.chunks) {
      let offset = 0;
      for (const chunk of file.chunks) {
        if (sha256Hex(blob.bytes.subarray(offset, offset += chunk.bytes)) !== chunk.digest) throw Error("INVALID_SOURCE");
      }
    }
    return blob.bytes;
  }

  private async text(path: string, signal: AbortSignal) {
    const file = this.entry(path);
    if (!file || !isTextFile(file)) throw Error("INVALID_SOURCE");
    if (file.bytes > this.#policy.maxTextBytes) throw Error("BUDGET_EXCEEDED");
    const content = this.sourceText(await this.bytes(path, signal));
    if (content === undefined) throw Error("INVALID_SOURCE");
    return content;
  }

  private sourceText(bytes: Uint8Array) {
    try {
      const content = decodeUtf8(bytes);
      if (!content.includes("\0") && !scanTextForSecrets(content).length) return content;
    } catch { /* Invalid UTF-8 cannot be indexed or returned as text. */ }
  }

  private writable(path: string, parentRevision: number) {
    if (parentRevision !== this.parentRevision) throw Error("REVISION_CONFLICT");
    sourcePath.parse(path);
    if (this.#pinned.has(path) || path.split("/").some(p => tooling.test(p))) throw Error("LOCK_MISMATCH");
  }

  async projectMap(observation: PreviewObservation | undefined, signal: AbortSignal) {
    const builder = "buildProjectMap" in authoring && typeof authoring.buildProjectMap === "function"
      ? authoring.buildProjectMap : undefined;
    if (!builder && !observation) return;
    // Restrict discovery to the same verified project text as read_file.
    // Index missing/oversize text as unknown. Never read media or locks.
    let remaining = 512 * 1024, reads = 24;
    const files: {path: string; digest: string; text?: string}[] = [];
    const priority = (p: string) => ["design-constraints.json", protocol.BROWSER_PROJECT_PATH, "src/main.ts", "src/config.json"].includes(p) ? 0 : 1;
    for (const file of [...this.#manifest.files].sort((a, b) => priority(a.path) - priority(b.path))) {
      if (file.usage !== "code" && file.usage !== "config") continue;
      if (!builder && file.path !== "design-constraints.json") continue;
      const {path, digest, bytes} = file;
      const item: typeof files[number] = {path, digest};
      if (reads > 0 && bytes <= remaining && bytes <= this.#policy.maxTextBytes && !this.#pinned.has(path)) {
        remaining -= bytes;
        reads--;
        const text = this.sourceText(await this.bytes(path, signal));
        if (text !== undefined) item.text = text;
      }
      files.push(item);
    }
    const gesture = observation?.action !== "point" ? observation : undefined;
    const context: { metricSlots?: string[]; map?: unknown; alternativeToTry?: unknown } = {};
    let symbol: string | undefined;
    try {
      const design = files.find(file => file.path === "design-constraints.json")?.text;
      if (design && gesture) {
        const raw = JSON.parse(design);
        const slots = previewMetricSlots(raw);
        if (slots.length) context.metricSlots = slots;
        symbol = slots.find((_, i) => gesture.before?.declared?.[i] != null &&
          gesture.after?.declared?.[i] != null && gesture.before.declared[i] !== gesture.after.declared[i]);
        const parsed = protocol.DesignConstraintsSchema.safeParse(raw);
        if (parsed.success && "directionProbe" in protocol && typeof protocol.directionProbe === "function") {
          const variant = protocol.directionProbe(parsed.data);
          if (variant && symbol && symbol === parsed.data.experienceProbe?.metric?.name) {
            const observed = gesture.after?.declared?.[slots.indexOf(symbol)];
            const steps: protocol.ExperienceProbe["desktop"] = gesture.pointer === "touch" ? variant.mobile : variant.desktop;
            context.alternativeToTry = {metric: symbol, compare: raw.playDirection.compare,
              observed, expected: parsed.data.experienceProbe.metric.equals,
              alternativeInputs: steps.map(step => ({type: step.type,
                ...("holdMs" in step && step.holdMs !== undefined ? {holdMs: step.holdMs} : {})})),
              instruction: "Compare this gesture and outcome with the planned variant. Retest both paths. The sample alone cannot verify a contrast."};
          }
        }
      }
    } catch { /* Invalid or legacy design. Keep the observed gesture. */ }
    const focus = gesture ? {event: gesture.action === "drag" ? "pointermove" : "pointerdown",
      ...(symbol ? {symbol} : {})} : undefined;
    try {
      if (builder) {
        const encoded = JSON.stringify(builder({files, ...(focus ? {focus} : {})}));
        if (Buffer.byteLength(encoded) <= 16384 && !scanTextForSecrets(encoded).length) context.map = JSON.parse(encoded);
      }
    } catch { /* An optional index cannot block an otherwise valid edit. */ }
    return Object.keys(context).length ? context : undefined;
  }

  async savedRule(signal: AbortSignal) {
    const file = this.entry("design-constraints.json");
    if (!file || !isTextFile(file) || file.bytes > this.#policy.maxTextBytes) return;
    return savedRule(await this.text(file.path, signal));
  }

  private changed(change: Change): ToolResult {
    this.manifest(change);
    return { change, output: { path: change.path, digest: change.file?.digest ?? null } };
  }

  mediaTarget(path: string, parentRevision: number, media: Media): File["usage"] {
    this.writable(path, parentRevision);
    const usage = mediaUsage(media, path);
    if (this.entry(path)) throw Error("INVALID_SOURCE");
    this.manifest({ path, previous: null, file: { path, usage, bytes: 1, digest: digest(null) } });
    return usage;
  }

  async execute(input: unknown, scene: unknown, signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    const parsed = AuthorToolSchema.safeParse(input);
    if (!parsed.success) throw Error("INVALID_TOOL");
    const tool = parsed.data;
    switch (tool.name) {
      case "list_dir": {
        const prefix = tool.path ? tool.path + "/" : "";
        const children = new Set<string>();
        for (const { path } of this.#manifest.files) {
          if (!path.startsWith(prefix)) continue;
          const [name, rest] = path.slice(prefix.length).split("/");
          children.add(name + (rest ? "/" : ""));
        }
        return { output: [...children].sort() };
      }
      case "read_file": {
        // A valid path absent from this revision is a model lookup miss.
        // A missing or corrupt blob for a listed file remains a hard failure.
        const file = this.entry(tool.path);
        if (!file) return { output: { error: "FILE_NOT_FOUND", hint: "Check list_dir or create a new file." } };
        // A directory listing can include locks or binary assets. Never open
        // them as text or abort unrelated reads in the same paid batch.
        if (!isTextFile(file)) return { output: { error: "FILE_NOT_READABLE",
          hint: "Only read code, configuration and data files. Leave protected files and binary assets unchanged." } };
        const value = await this.text(tool.path, signal);
        const offset = tool.offset ?? 0;
        let end = Math.min(offset + 32_768, value.length);
        if (/[\uD800-\uDBFF]/.test(value[end - 1] ?? "")) end--;
        if (offset > end || /[\uDC00-\uDFFF]/.test(value[offset] ?? "")) throw Error("INVALID_SOURCE");
        return { output: { content: value.slice(offset, end), next: end < value.length ? end : null } };
      }
      case "search_files": {
        const matches = [];
        for (const file of this.#manifest.files) {
          if (!isTextFile(file) || file.bytes > this.#policy.maxTextBytes) continue;
          const value = await this.text(file.path, signal);
          const offset = value.indexOf(tool.query);
          if (offset !== -1) matches.push({ path: file.path, offset });
          if (matches.length >= 128) break;
        }
        return { output: matches };
      }
      case "read_scene_context": return { output: scene == null ? null : SceneSchema.parse(scene) };
      case "request_media": case "request_decision": case "request_playtest": throw Error("INVALID_TOOL");
    }

    const { path } = tool;
    this.writable(path, tool.parentRevision);
    const previous = this.entry(path);
    if (tool.name === "delete_file") {
      if (!previous) throw Error("INVALID_SOURCE");
      // A delete followed by a rejected rewrite would discard the last valid
      // copy. Both adapters require these files in their default layout.
      if ((!this.entry(protocol.BROWSER_PROJECT_PATH) &&
          ["design-constraints.json", "src/config.json", "src/assets.manifest.json"].includes(path)) ||
          (path === "design-constraints.json" && await this.savedRule(signal))) {
        throw new EditRejected("SCHEMA_INVALID", { path, hint: schemaHint,
          issues: [{ path: "$", code: "required", message: "Required project file. Edit it in place" }] });
      }
      return this.changed({ path, previous: previous.digest, file: null });
    }
    const usage = writableUsage(path);
    let content: string;
    let original: string | undefined;
    if (tool.name === "write_file") {
      content = tool.content;
    } else {
      original = await this.text(path, signal);
      if (tool.name === "edit_file" || tool.name === "patch_file") {
        const index = original.indexOf(tool.find);
        if (index < 0 || original.lastIndexOf(tool.find) !== index) throw new EditRejected("EDIT_CONFLICT");
        content = original.replace(tool.find, () => tool.replace);
      } else {
        if (!this.#policy.tuningFiles.includes(path) || usage !== "config") throw Error("INVALID_SOURCE");
        const config = validateTuning(original);
        if (!config.ok) throw new EditRejected("SCHEMA_INVALID", { path, issues: config.issues, hint: schemaHint });
        const tuning = config.value;
        if (!tuning.specs.some(spec => spec.key === tool.key) ||
          tuning.values[tool.key] === tool.value) throw new EditRejected("INVALID_TUNING");
        tuning.values[tool.key] = tool.value;
        content = JSON.stringify(tuning, null, 2) + "\n";
      }
    }
    if (previous && path === "design-constraints.json") {
      const prior = original === undefined ? await this.savedRule(signal) : savedRule(original);
      if (prior) content = keepOmittedRule(content, prior);
    }
    if (content.includes("\0") || scanTextForSecrets(content).length || /[\uD800-\uDFFF]/u.test(content)) throw Error("INVALID_SOURCE");
    const bytes = Buffer.from(content);
    if (bytes.length > this.#policy.maxTextBytes) throw Error("BUDGET_EXCEEDED");
    if (usage === "config") {
      const issues = projectJsonIssues(path, content, this.#policy.tuningFiles.includes(path));
      if (issues.length) throw new EditRejected(tool.name === "apply_tuning_patch" ? "INVALID_TUNING" : "SCHEMA_INVALID",
        { path, issues, hint: schemaHint });
    }
    const file = { path, usage: previous?.usage ?? usage, bytes: bytes.length, digest: sha256Hex(bytes) };
    if (previous?.digest === file.digest) throw new EditRejected("EDIT_CONFLICT");
    return this.changed({ path, previous: previous?.digest ?? null, file, blob: { kind: "file", bytes },
      ...(tool.name === "apply_tuning_patch" ? { preview: tool } : {}) });
  }
}
