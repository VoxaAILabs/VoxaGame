import { assertTrackedSourcePath, isOfflineArtSourcePath, scrubMediaProviderText } from "@pressmake/protocol";

export const configPath = "src/config.json";
export const slotsPath = "src/assets.manifest.json";
export const designPath = "design-constraints.json";
export const documentPath = "src/editable-document.json";
export const projectPath = "voxa.project.json";
const metadata = [projectPath, "project.godot", documentPath, configPath, slotsPath, designPath];

export interface ProjectMapFile {
  path: string;
  text?: string;
  digest?: string;
}

export interface ProjectFocus {
  objectId?: string;
  sceneId?: string;
  assetSlotId?: string;
  configKey?: string;
  event?: string;
  path?: string;
  symbol?: string;
}

export interface ProjectMapInput {
  files: readonly ProjectMapFile[];
  entry?: string;
  focus?: ProjectFocus;
  changedPaths?: readonly string[];
  changedConfigKeys?: readonly string[];
  /** Ranking hints from a scoped play observation, never access or edit authority. */
  observedMetrics?: readonly string[];
  /** Host-observed changes during the saved representative input, never proof of causality. */
  replay?: { sceneId: string; objects: readonly string[]; events: readonly string[]; metrics: readonly string[] };
}

export function safeName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && /^[\p{L}\p{N}_$][\p{L}\p{N}_$.:-]*$/u.test(value) &&
    !/(?:^|[.-])(?:gh[pousr]_|github_pat_|AKIA|xox[baprs]-)|[a-zA-Z0-9_]{48,}/.test(value) &&
    scrubMediaProviderText(value) === value;
}

export function safePath(path: string) {
  if (typeof path !== "string" || path.length > 180 || /(?:^|\/)(?:\.|node_modules\/|(?:secrets?|credentials?|private|tokens?|passwords?|id_rsa)(?:[._/-]|$))/i.test(path) ||
      isOfflineArtSourcePath(path) || !path.split("/").every(safeName)) return false;
  try { return assertTrackedSourcePath(path) === path; } catch { return false; }
}

export function codePath(path: string) {
  return /\.(?:[cm]?[jt]sx?|gd|tscn)$/.test(path) && !path.endsWith(".d.ts");
}

const maxFiles = 80;
const maxFileBytes = 384 * 1024;
const maxMapBytes = 1536 * 1024;

function mapPaths(paths: readonly string[], focus?: ProjectFocus, entry?: string) {
  const priority = [...metadata, focus?.path, entry, "src/main.ts"];
  const rank = (path: string) => priority.includes(path) ? priority.indexOf(path) : priority.length;
  const eligible = paths.filter(path => (codePath(path) || metadata.includes(path)) && safePath(path));
  return eligible.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

// Promote only an already listed and filtered path. A declaration cannot grant read access.
function promoteEntry(files: ProjectMapFile[]) {
  const project = files[0];
  if (project?.path !== projectPath || !project.text || project.text.length > maxFileBytes) return;
  try {
    const entry: unknown = JSON.parse(project.text)?.entry;
    const index = files.findIndex(file => file.path === entry);
    if (index > 1) files.splice(1, 0, ...files.splice(index, 1));
  } catch { /* Reported when declarations are read. */ }
}

// The host supplies an authorized inventory and bounded reader. Neither import specifiers nor
// focus values are ever opened. A missing file or exhausted budget leaves an explicit gap.
export async function readProjectMapFiles(
  paths: readonly string[],
  read: (path: string, maxBytes: number) => Promise<Uint8Array | null>,
  options: Pick<ProjectMapInput, "focus" | "entry"> & { signal?: AbortSignal } = {},
): Promise<ProjectMapFile[]> {
  const files = mapPaths(paths, options.focus, options.entry).map((path): ProjectMapFile => ({ path }));
  let left = maxMapBytes;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < Math.min(files.length, maxFiles); i++) {
    const file = files[i]!;
    options.signal?.throwIfAborted();
    if (!left) break;
    try {
      const limit = Math.min(left, maxFileBytes);
      const data = await read(file.path, limit);
      if (!data || data.byteLength > limit) continue;
      left -= data.byteLength;
      file.text = decoder.decode(data);
      if (i === 0) promoteEntry(files);
    } catch {
      options.signal?.throwIfAborted();
    }
  }
  // Resolve imports of project data without reading or returning the data itself.
  for (const path of paths) {
    if (path.endsWith(".json") && !metadata.includes(path) && safePath(path)) files.push({ path });
  }
  return files;
}

export function selectMapFiles({ files, focus, entry }: ProjectMapInput) {
  const byPath = new Map<string, ProjectMapFile | null>();
  for (const file of files) byPath.set(file.path, byPath.has(file.path) ? null : file);
  const sorted = mapPaths([...byPath.keys()], focus, entry).map(path => byPath.get(path) ?? { path });
  promoteEntry(sorted);
  const paths = sorted.map(file => file.path);
  const inventory = new Set(paths);
  for (const path of byPath.keys()) if (path.endsWith(".json") && safePath(path)) inventory.add(path);
  const sources = new Map<string, string>();
  let left = maxMapBytes;
  const encoder = new TextEncoder();
  for (const path of paths.slice(0, maxFiles)) {
    const text = byPath.get(path)?.text;
    if (typeof text !== "string" || text.length > Math.min(maxFileBytes, left) || text.includes("\0")) continue;
    const size = encoder.encode(text).byteLength;
    if (size > Math.min(maxFileBytes, left)) continue;
    sources.set(path, text);
    left -= size;
  }
  // A diagnostic fingerprint of the inspected subset, never authority to edit, accept a pick
  // or reuse evidence. Sort independently of query order and do not retain any source bytes.
  let hash = 0x811c9dc5;
  for (const path of [...inventory].sort()) {
    const digest = byPath.get(path)?.digest;
    const content = sources.get(path) ?? (typeof digest === "string" ? digest.slice(0, 128) : "");
    for (const part of [path, sources.has(path) ? "+" : "-", String(content.length), ":", content]) {
      for (let i = 0; i < part.length; i++) hash = Math.imul(hash ^ part.charCodeAt(i), 16777619);
    }
  }
  return { sources, paths, inventory, snapshot: "map-" + (hash >>> 0).toString(16).padStart(8, "0") };
}
