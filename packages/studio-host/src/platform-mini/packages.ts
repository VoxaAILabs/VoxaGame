import { posix } from "node:path";
import { canonicalJson, type PlatformBudget, type PlatformConfig, type PlatformIssue } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { PlatformAdapterInput, PlatformExportAdapter, PlatformFiles } from "../platform-publish/adapter.js";
import { scanPlatformConfig, scanPlatformFiles, storeImages } from "../platform-publish/checks.js";
import { checkedPaths, platformFilesHash, PlatformError } from "../platform-publish/verified-entries.js";
import { buildDeterministicZip, extractZipEntries } from "../zip-export.js";
import { compileGame, type CompiledGame } from "./compiler.js";
import { approvedUrl, problem, scanScript, validDomain, type MiniTarget, type Policy } from "./preflight.js";
import { bootstrap } from "./runtime/bootstrap.js";

export const MiB = 1024 * 1024;
interface Rules {
  id: MiniTarget;
  splitKey: "subpackages" | "subPackages";
  appId: RegExp;
  project(name: string, title: string): object;
  limits(split: boolean, paid: boolean): { main: number; play?: number; total: number; advisory?: number };
}
export interface Selection {
  origin: string;
  paths: readonly string[];
}
interface Remote {
  url: string;
  bytes: number;
  sha256: string;
  mime: string;
}
const json = (value: unknown) => Buffer.from(canonicalJson(value) + "\n");
function warning(code: string, blocks: PlatformIssue["blocks"] = ["submit"]): PlatformIssue {
  return { code, severity: "warning", blocks, fixKey: "platform." + code };
}

export function measure(rules: Rules, split: boolean, paid: boolean, project: PlatformFiles) {
  const limits = rules.limits(split, paid);
  const sizes = { main: 0, play: 0, total: 0 };
  for (const [path, data] of project) {
    sizes[split && path.startsWith("packs/play/") ? "play" : "main"] += data.length;
    sizes.total += data.length;
  }
  const budgets: PlatformBudget[] = [];
  const issues: PlatformIssue[] = [];
  for (const name of ["main", "play", "total"] as const) {
    const limit = limits[name],
      bytes = sizes[name];
    if (limit === undefined) {
      if (split && name === "play") budgets.push({ name, bytes });
      continue;
    }
    budgets.push({ name, bytes, limit });
    if (bytes > limit)
      issues.push({
        ...problem("OVER_" + name.toUpperCase(), "game.json", "platform.reduceBytes"),
        actual: bytes,
        limit,
      });
  }
  if (limits.advisory && sizes.total > limits.advisory)
    issues.push({
      ...warning("COMPAT_20_MIB", []),
      actual: sizes.total,
      limit: limits.advisory,
    });
  return { budgets, issues, sizes };
}

// Strict media allowlist plus file signatures. Extensions alone cannot opt
// JavaScript, WASM or arbitrary binary payloads into the download channel.
function media(path: string, data: Buffer) {
  const head = data.subarray(0, 16);
  switch (posix.extname(path).toLowerCase()) {
    case ".png":
      return head.toString("hex", 0, 8) === "89504e470d0a1a0a" && "image/png";
    case ".jpg":
    case ".jpeg":
      return head.toString("hex", 0, 3) === "ffd8ff" && "image/jpeg";
    case ".webp":
      return /^RIFF....WEBP/s.test(head.toString("latin1")) && "image/webp";
    case ".wav":
      return /^RIFF....WAVE/s.test(head.toString("latin1")) && "audio/wav";
    case ".ogg":
      return head.toString("ascii", 0, 4) === "OggS" && "audio/ogg";
    case ".mp3":
      return (head.toString("ascii", 0, 3) === "ID3" || (head[0] === 255 && (head[1]! & 224) === 224)) && "audio/mpeg";
    case ".glb":
      return head.toString("hex", 0, 8) === "676c544602000000" && "model/gltf-binary";
    default:
      return false;
  }
}

function layout(game: CompiledGame, rules: Rules, config: PlatformConfig, remote: Map<string, Remote>, split: boolean) {
  const title = config.title ?? "Game";
  const name =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 64)
      .replace(/^-|-$/g, "") || "game";
  const project = bootstrap(game, rules.id, title, split, remote.size > 0);
  project.set(
    "project.config.json",
    json({
      ...rules.project(name, title),
      ...(config.appId && { appid: config.appId }),
    }),
  );
  project.set(
    "game.json",
    json({
      deviceOrientation: config.orientation ?? "landscape",
      ...(split && { [rules.splitKey]: [{ name: "play", root: "packs/play/" }] }),
    }),
  );
  const index: Record<string, object> = Object.create(null);
  for (const [key, data] of game.assets) {
    const path = (split ? "packs/play/" : "") + (key.startsWith("assets/") ? key : "assets/" + key);
    if (remote.has(key)) index[key] = remote.get(key)!;
    else {
      if (project.has(path)) throw new PlatformError("SECURITY_ERROR");
      project.set(path, data);
      index[key] = { path, bytes: data.length };
    }
  }
  project.set(
    "runtime/files.js",
    Buffer.from(
      "const files=Object.assign(Object.create(null),JSON.parse(" +
        JSON.stringify(canonicalJson(index)) +
        "));\n" +
        "Object.values(files).forEach(Object.freeze);\nmodule.exports=Object.freeze(files);\n",
    ),
  );
  checkedPaths(project.keys());
  return { project, split, ...measure(rules, split, config.virtualPaymentConfirmed === true, project) };
}

async function release(input: PlatformAdapterInput, rules: Rules, selection?: Selection) {
  const { config, signal, revision } = input;
  scanPlatformConfig(config);
  scanPlatformFiles(input.entries, signal);
  const policy: Policy = { target: rules.id, domains: config.domains ?? [] };
  const issues: PlatformIssue[] = [];
  const fail = (...errors: PlatformIssue[]) => ({
    files: new Map<string, Buffer>(),
    issues: [...issues, ...errors],
    budgets: [] as PlatformBudget[],
  });
  if (policy.domains.some((d) => !validDomain(d, rules.id)))
    return fail(problem("INVALID_DOMAIN", "game.json", "platform.checkDomains"));
  if (config.appId && !rules.appId.test(config.appId))
    return fail(problem("INVALID_APP_ID", "project.config.json", "platform.checkAppId"));
  if (!config.appId) issues.push(warning("APP_ID_MISSING", ["upload", "submit"]));
  if (config.orientation && !["landscape", "portrait"].includes(config.orientation))
    return fail(problem("INVALID_ORIENTATION", "game.json"));
  if (!config.orientation) issues.push(warning("CHECK_ORIENTATION"));
  for (const code of ["CHECK_TOUCH", "CHECK_SAFE_AREA", "CHECK_AUDIO_RESUME", "CHECK_DEVICE"])
    issues.push(warning(code));
  if (!config.privacyConfirmed) issues.push(warning("CHECK_PRIVACY"));
  if (!config.rightsConfirmed) issues.push(warning("CHECK_RIGHTS"));
  const game = await compileGame(input, policy);
  if (Array.isArray(game)) return fail(...game);
  const { files, sources } = storeImages(input);
  if (sources.some((s) => !s.rightsConfirmed)) issues.push(warning("CHECK_IMAGE_RIGHTS"));
  const remote = new Map<string, Remote>();
  if (selection) {
    if (
      !config.rightsConfirmed ||
      !selection.origin.startsWith("https://") ||
      !validDomain(selection.origin, rules.id) ||
      !approvedUrl(selection.origin, policy) ||
      !selection.paths.length
    )
      return fail(problem("CDN_NOT_APPROVED", "game.json"));
    for (const path of checkedPaths(selection.paths)) {
      const data = game.assets.get(path);
      const mime = data && media(path, data);
      if (!data || !mime) return fail(problem("CDN_MEDIA_ONLY", path));
      const sha256 = sha256Hex(data);
      const name = sha256 + posix.extname(path).toLowerCase();
      remote.set(path, { url: selection.origin + "/" + name, bytes: data.length, sha256, mime });
      files.set("cdn/" + name, data);
    }
    files.set(
      "cdn/manifest.json",
      json({
        version: 1,
        revision,
        files: Array.from(remote, ([path, item]) => ({ path, ...item, dependencies: [] })),
      }),
    );
    issues.push(warning("VERIFY_CDN_DEPLOYMENT", ["preview", "upload", "submit"]));
  }
  const single = layout(game, rules, config, remote, false);
  let chosen = single;
  if (single.sizes.main > 4 * MiB) {
    const split = layout(game, rules, config, remote, true);
    if (
      split.issues.some((i) => i.blocks.includes("export")) &&
      !single.issues.some((i) => i.blocks.includes("export"))
    ) {
      issues.push(warning("LARGE_STARTUP", []));
    } else chosen = split;
  }
  const { project, budgets } = chosen;
  issues.push(...chosen.issues);
  if (issues.some((i) => i.blocks.includes("export"))) {
    const largest = [...project].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).slice(0, 5);
    for (const [relativePath, data] of largest)
      issues.push({ ...warning("LARGE_FILE", []), relativePath, actual: data.length });
    return { files: new Map<string, Buffer>(), issues, budgets };
  }
  for (const [path, data] of project) {
    signal.throwIfAborted();
    if (path.endsWith(".js")) {
      const check = scanScript(data.toString(), path, policy, true);
      if (check.issues.length) return fail(...check.issues);
    }
    files.set("project/" + path, data);
  }
  const zip = buildDeterministicZip(Array.from(project, ([path, data]) => ({ path, data })));
  budgets.push({ name: "zip", bytes: zip.length });
  files.set("game.zip", zip);
  files.set(
    "report.json",
    json({
      target: rules.id,
      revision,
      artifactDigestHex: input.artifactDigestHex,
      zipSha256: sha256Hex(zip),
      split: chosen.split,
      budgets,
      issues,
      modules: game.groups,
      sources,
      deviceVerified: false,
      canHandoff: false,
      canUpload: false,
    }),
  );
  scanPlatformFiles(files, signal);
  return { files, issues, budgets };
}

// The frozen config has no externalization flag. Require an explicit, trusted
// per-file selection, bound to the host plan ID via the adapter version.
export function createMiniAdapter(
  rules: Rules,
  selection?: Selection,
): PlatformExportAdapter & {
  withCdn(options: Selection): PlatformExportAdapter;
} {
  return {
    id: rules.id,
    version: selection ? "1." + sha256Hex(canonicalJson(selection)) : "1",
    withCdn: ({ origin, paths }) => createMiniAdapter(rules, { origin, paths: [...paths].sort() }),
    supports: (engine) => engine === "phaser-2d" || engine === "three-3d",
    async plan(input) {
      const { issues, budgets } = await release(input, rules, selection);
      return { issues, budgets };
    },
    async materialize(input) {
      const { files, issues } = await release(input, rules, selection);
      return { files, issues };
    },
    async verify(input, files) {
      scanPlatformFiles(files, input.signal);
      const zip = files.get("game.zip");
      if (!zip || platformFilesHash(files) !== platformFilesHash((await release(input, rules, selection)).files)) {
        throw new PlatformError("VERIFICATION_FAILED");
      }
      const project = new Map(
        [...files].filter(([key]) => key.startsWith("project/")).map(([key, data]) => [key.slice(8), data]),
      );
      if (platformFilesHash(extractZipEntries(zip)) !== platformFilesHash(project))
        throw new PlatformError("VERIFICATION_FAILED");
      return [];
    },
  };
}
