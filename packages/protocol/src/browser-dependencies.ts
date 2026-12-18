import { z } from "zod";
import { isOfflineArtSourcePath } from "./codec.js";

export const BROWSER_PROJECT_PATH = "voxa.project.json";
const moduleName = z.string().regex(/^(?:@[a-z0-9-]+\/)?[a-z0-9-]+(?:\/[a-z0-9-]+)*$/)
  .refine(name => !/^(?:three|phaser|@pressmake)(?:\/|$)/.test(name));
const version = z.string().regex(/^\d+\.\d+\.\d+$/);
const locks = z.record(moduleName, z.string().regex(/^[a-f0-9]{64}$/));
const utf8 = new TextEncoder();
const graphLimit = 16 * 1024 * 1024;

/** Trusted host input only. Project files can request a version or pin a digest, never supply code here. */
export const ReviewedModuleSchema = z.object({
  name: moduleName,
  version,
  capability: z.enum(["physics", "pathfinding", "math", "solver", "layout", "typography", "geometry"]),
  platform: z.literal("browser"),
  license: z.string().trim().min(1),
  origin: z.string().trim().min(1),
  imports: locks,
  source: z.string().min(1).refine(s => utf8.encode(s).byteLength <= 4 * 1024 * 1024),
}).strict();
export type ReviewedModule = z.infer<typeof ReviewedModuleSchema>;

const projectPath = z.string().regex(/^(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/)*[\p{L}\p{N}_.-]+$/u)
  .refine(p => !/(^|\/)(?:node_modules|\.{1,2})(\/|$)/i.test(p) && !isOfflineArtSourcePath(p));
const entryPath = projectPath.refine(p => /\.(?:[cm]?js|tsx?)$/.test(p) && !p.endsWith(".d.ts"));
export const BrowserProjectSchema = z.object({
  version: z.literal(1),
  entry: entryPath,
  style: projectPath.refine(p => p.endsWith(".css")).optional(),
  workers: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), entryPath).default({})
    .refine(entries => Object.keys(entries).length <= 32, "Too many worker entries"),
  dependencies: locks.default({}),
  /** Requests are advisory, including when an exact version is already available. */
  dependencyRequests: z.record(moduleName, version).default({}),
}).strict();
type BrowserProject = Pick<z.infer<typeof BrowserProjectSchema>, "dependencies" | "dependencyRequests">;

// Preserve the original v1 lock bytes. SHA-256 is supplied by each engine so
// browser consumers of the protocol never import Node's crypto or filesystem.
type Hash = (text: string) => string;
function digestParsed(module: ReviewedModule, hash: Hash) {
  return hash(JSON.stringify({ ...module, imports: Object.entries(module.imports).sort() }));
}

export function digestReviewedModule(input: ReviewedModule, hash: Hash) {
  return digestParsed(ReviewedModuleSchema.parse(input), hash);
}

type Lock = Record<string, string>;
type RequestResult = { name: string; version: string } & (
  { status: "available"; dependencies: Lock } |
  { status: "pending" | "conflict"; reason: string }
);
export interface ProjectDependencies {
  builtins: string[];
  approved: (Omit<ReviewedModule, "source"> & { digest: string })[];
  requests: RequestResult[];
  dependencies: Lock;
  issues: string[];
}

export interface BrowserDependencyDiscovery {
  inspectProjectDependencies(workspaceDir: string, signal?: AbortSignal): Promise<ProjectDependencies>;
}

/** Immutable approval snapshot for one adapter. Neither requests nor lock files extend the grant. */
export class ReviewedDependencyCatalog {
  readonly #cache = new Map<string, ReviewedModule>();
  readonly #sizes = new Map<string, number>();

  readonly #revoked: AbortSignal | undefined;

  constructor(approved: readonly ReviewedModule[], hash: Hash, revoked?: AbortSignal) {
    this.#revoked = revoked;
    for (const raw of approved) {
      const module = ReviewedModuleSchema.parse(raw);
      const digest = digestParsed(module, hash);
      Object.freeze(module.imports);
      this.#cache.set(digest, Object.freeze(module));
      this.#sizes.set(digest, utf8.encode(module.source).byteLength);
    }
  }

  private get cache(): ReadonlyMap<string, ReviewedModule> {
    return this.#revoked?.aborted ? new Map() : this.#cache;
  }

  /** Check once more before publishing a result if approval changed during a build. */
  assertActive(modules: ReadonlyMap<string, ReviewedModule>) {
    if (modules.size) this.#revoked?.throwIfAborted();
  }

  fingerprint(): string {
    return JSON.stringify(["browser-lock-v1", ...[...this.cache.keys()].sort()]);
  }

  private get(name: string, digest: string): ReviewedModule {
    const item = this.cache.get(digest);
    if (item?.name === name) return item;
    const drift = [...this.cache.values()].some(m => m.name === name);
    throw new Error(`Unapproved dependency lock for ${name} (${digest}). ${drift
      ? "Digest mismatch. Review the changed source and its license before updating the lock."
      : "Missing or revoked offline approval. Request an exact version in voxa.project.json dependencyRequests."}`);
  }

  resolve({ dependencies }: BrowserProject): ReadonlyMap<string, ReviewedModule> {
    const modules = new Map<string, ReviewedModule>();
    let bytes = 0;
    for (const [name, digest] of Object.entries(dependencies)) {
      const item = this.get(name, digest);
      bytes += this.#sizes.get(digest)!;
      if (bytes > graphLimit) throw new Error("Dependency graph exceeds byte limit");
      modules.set(name, item);
    }
    for (const item of modules.values()) {
      for (const [name, digest] of Object.entries(item.imports)) {
        if (!modules.has(name) || dependencies[name] !== digest) {
          throw new Error(`Missing or mismatched transitive lock for ${name}. ${item.name} requires ${digest}.`);
        }
      }
    }
    return modules;
  }

  // Expand a proposal only. Never fill missing transitive locks during a build.
  private propose(project: BrowserProject, name: string, version: string): RequestResult {
    const matches = [...this.cache].filter(([, m]) => m.name === name && m.version === version);
    if (!matches.length) return { name, version, status: "pending", reason: "No offline approval for this version." };
    if (matches.length !== 1) return { name, version, status: "conflict", reason: "Multiple approved digests. Select one explicitly." };
    const proposed = new Map(Object.entries(project.dependencies));
    const queue = new Map([[name, matches[0]![0]]]);
    try {
      for (const [key, digest] of queue) {
        const current = proposed.get(key);
        if (current && current !== digest) throw new Error("Conflicting lock for " + key);
        proposed.set(key, digest);
        for (const [child, pinned] of Object.entries(this.get(key, digest).imports)) {
          if (queue.has(child) && queue.get(child) !== pinned) throw new Error("Conflicting transitive lock for " + child);
          queue.set(child, pinned);
        }
      }
      const dependencies = Object.fromEntries(proposed);
      this.resolve({ ...project, dependencies });
      return { name, version, status: "available", dependencies };
    } catch (error) {
      return { name, version, status: "conflict", reason: (error as Error).message };
    }
  }

  inspect(project: BrowserProject, builtins: readonly string[]): ProjectDependencies {
    const issues: string[] = [];
    try { this.resolve(project); } catch (error) { issues.push((error as Error).message); }
    return {
      builtins: [...builtins],
      approved: [...this.cache].map(([digest, { source: _source, ...meta }]) => ({ ...meta, digest })),
      dependencies: { ...project.dependencies },
      requests: Object.entries(project.dependencyRequests).map(([name, v]) => this.propose(project, name, v)),
      issues,
    };
  }

  importHint(name: string): string {
    if (name.startsWith(".") || !moduleName.safeParse(name).success) return "";
    const versions = [...this.cache].filter(([, item]) => item.name === name);
    const detail = versions.length
      ? "Approved offline. Pin dependencies including transitive imports: " +
        versions.map(([digest, item]) => `${name}@${item.version}=${digest}`).join(", ")
      : "No offline approval. Declare the exact version in dependencyRequests for host review";
    return ` ${BROWSER_PROJECT_PATH}: ${detail}. Never install from the workspace.`;
  }
}
