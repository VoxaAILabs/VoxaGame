import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AUDIO_ASSET_EXTENSIONS,
  CreatorMediaPolicySchema,
  MAX_MEDIA_FILE_BYTES,
  MAX_MODEL3D_FILE_BYTES,
  assertTrackedSourcePath,
  mediaBlocked,
  type CreatorMediaPolicy,
} from "@pressmake/protocol";
import { probeAudioAsset, sha256Hex } from "@pressmake/protocol/node";
import { AssetAttributionSchema, importAssetToUserLibrary, type AssetAttribution, type LibraryAssetEntry } from "./asset-library.js";
import { assessGlbRuntimeIntakeAsync } from "./glb-runtime-intake.js";
import { createTempWorkspace } from "./healthy-temp.js";
import { probeImageBytes } from "./image-probe.js";
import { loadPluginManifestFromDir, MAX_PLUGIN_MANIFEST_BYTES, type PluginAssetGeneratorKind, type PluginPermission } from "./plugin-manifest.js";
import { assertLocalNonNetworkRootAsync, readRegularFileBounded, resolveWorkspacePath } from "./sandbox.js";

/** Trusted host decision for a specific existing output. A plugin manifest,
 * workspace file or provider response cannot serve as its own authorization. */
export interface ToolOutputApproval {
  projectId: string;
  slotId: string;
  pluginId: string;
  generatorId: string;
  manifestSha256: string;
  entrySha256: string;
  outputSha256: string;
  source: "local" | "downloads";
  attribution: AssetAttribution;
  revoked: AbortSignal;
}

export interface StagedToolOutput {
  libraryDir: string;
  asset: LibraryAssetEntry;
  signal: AbortSignal;
  receipt: Omit<ToolOutputApproval, "revoked"> & {
    version: string;
    kind: PluginAssetGeneratorKind;
    declaredPermissions: PluginPermission[];
    grantedPermissions: [];
  };
}

async function verifyOutput(bytes: Buffer, kind: PluginAssetGeneratorKind, ext: string) {
  if (kind === "image") {
    const info = probeImageBytes(bytes, { stillOnly: true });
    if (info.extension === ext || (ext === ".jpeg" && info.extension === ".jpg")) return;
  } else if (kind === "model3d") {
    if (ext === ".glb") {
      const intake = await assessGlbRuntimeIntakeAsync(bytes);
      if (intake.status === "eligible-for-scene-review") return;
      throw new Error("Invalid model output: " + intake.issues.join(", "));
    }
  } else {
    const audio = probeAudioAsset(bytes);
    if (audio && AUDIO_ASSET_EXTENSIONS[audio.mediaType] === ext) return;
  }
  throw new Error("Tool output does not match declared type " + kind);
}

/**
 * Import one pre-existing file into a fresh private library. The trusted host
 * can inspect it or use its regular candidate adoption path during consume().
 * No plugin execution, permission grant, download or automatic publication.
 */
export async function withApprovedToolOutput<T>(input: {
  projectId: string;
  slotId: string;
  pluginDir: string;
  outputDir: string;
  driveHelperPath?: string;
  outputPath: string;
  approval: ToolOutputApproval;
  mediaPolicy: CreatorMediaPolicy;
  signal?: AbortSignal;
}, consume: (staged: StagedToolOutput) => Promise<T>): Promise<T> {
  const { projectId, slotId, approval, outputPath } = input;
  const { revoked, pluginId, generatorId, manifestSha256, entrySha256, outputSha256, source } = approval;
  const signal = input.signal ? AbortSignal.any([input.signal, revoked]) : revoked;
  signal.throwIfAborted();
  if (!projectId || !slotId || projectId !== approval.projectId || slotId !== approval.slotId ||
      (source !== "local" && source !== "downloads")) throw new Error("Tool output approval scope mismatch");
  const attribution = AssetAttributionSchema.parse(approval.attribution);
  const policy = CreatorMediaPolicySchema.parse(input.mediaPolicy);
  assertTrackedSourcePath(outputPath);
  const driveOptions = input.driveHelperPath ? { driveHelperPath: input.driveHelperPath } : undefined;
  const [pluginDir, outputDir] = await Promise.all([
    assertLocalNonNetworkRootAsync(input.pluginDir, driveOptions),
    assertLocalNonNetworkRootAsync(input.outputDir, driveOptions),
  ]);
  signal.throwIfAborted();
  const { manifest, manifestSha256: digest, resolvedEntries } = await loadPluginManifestFromDir(pluginDir);
  const generator = manifest.contributes.assetGenerators?.find(g => g.id === generatorId);
  const entry = resolvedEntries["assetGenerator:" + generatorId];
  if (manifest.id !== pluginId || !entry || !generator) throw new Error("Unknown tool output generator");
  if (digest !== manifestSha256 || sha256Hex(await readRegularFileBounded(entry, MAX_PLUGIN_MANIFEST_BYTES, signal)) !== entrySha256) {
    throw new Error("Tool manifest or generator digest mismatch");
  }
  const kind = generator.kind;
  const scope = { provider: pluginId, slot: slotId };
  if (mediaBlocked(policy, source, scope) || mediaBlocked(policy, kind === "tts" ? "speech" : kind, scope)) {
    throw new Error("Tool output blocked by project media policy");
  }
  const file = await resolveWorkspacePath(outputDir, outputPath);
  const bytes = await readRegularFileBounded(file, kind === "model3d" ? MAX_MODEL3D_FILE_BYTES : MAX_MEDIA_FILE_BYTES, signal);
  if (sha256Hex(bytes) !== outputSha256) throw new Error("Tool output digest mismatch");
  const ext = path.posix.extname(outputPath).toLowerCase();
  await verifyOutput(bytes, kind, ext);
  signal.throwIfAborted();
  const libraryDir = await createTempWorkspace("voxa-output-");
  try {
    const receipt: StagedToolOutput["receipt"] = {
      projectId, slotId, pluginId, generatorId, manifestSha256, entrySha256, outputSha256, source, attribution,
      version: manifest.version, kind, declaredPermissions: manifest.permissions, grantedPermissions: [],
    };
    const asset = await importAssetToUserLibrary({
      libraryDir, bytes, targetRelPath: `${pluginId}/${generatorId}/${outputSha256}${ext}`,
      tags: [pluginId, generatorId], attribution, signal,
    });
    await writeFile(path.join(libraryDir, "receipt.json"), JSON.stringify(receipt), { flag: "wx", mode: 0o600, signal });
    signal.throwIfAborted();
    const result = await consume({ libraryDir, asset, signal, receipt });
    signal.throwIfAborted();
    return result;
  } finally {
    await rm(libraryDir, { recursive: true, force: true });
  }
}
