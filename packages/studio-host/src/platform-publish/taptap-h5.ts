import { canonicalJson, type PlatformIssue } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { buildDeterministicZip, extractZipEntries, verifyItchHtml5Zip } from "../zip-export.js";
import type { PlatformAdapterInput, PlatformExportAdapter, PlatformFiles } from "./adapter.js";
import { scanPlatformConfig, scanPlatformFiles, storeImages, tapTapChecks } from "./checks.js";
import { PlatformError, platformFileHashes, platformFilesHash } from "./verified-entries.js";

const json = (value: unknown) => Buffer.from(canonicalJson(value) + "\n");
const invalidGame: PlatformIssue = {
  code: "INVALID_H5", severity: "error", blocks: ["export", "preview", "upload", "submit"], fixKey: "platform.checkRelativeAssets",
};

function gameZip(input: PlatformAdapterInput) {
  input.signal.throwIfAborted();
  if (input.entry !== "index.html") throw new PlatformError("NOT_EXPORTABLE");
  const zip = buildDeterministicZip(Array.from(input.entries, ([path, data]) => ({ path, data })));
  verifyItchHtml5Zip(zip);
  if (platformFilesHash(extractZipEntries(zip)) !== platformFilesHash(input.entries)) {
    throw new PlatformError("VERIFICATION_FAILED");
  }
  return zip;
}

function release(input: PlatformAdapterInput) {
  const { config, entries, revision, artifactDigestHex, signal } = input;
  scanPlatformFiles(entries, signal);
  scanPlatformConfig(config);
  const { files, sources } = storeImages(input);
  const issues = tapTapChecks(input);
  const zip = gameZip(input);
  const budgets = [
    { name: "raw", bytes: platformFileHashes(entries).reduce((n, file) => n + file.bytes, 0) },
    { name: "zip", bytes: zip.length },
  ];
  const { title, description, language, category, releaseNotes, orientation, rightsConfirmed, privacyConfirmed } = config;
  files.set("game.zip", zip);
  files.set("store/metadata.json", json({
    title: title ?? "", description: description ?? "", language: language ?? "", category: category ?? "",
    releaseNotes: releaseNotes ?? "", orientation: orientation ?? null,
    rightsConfirmed: rightsConfirmed ?? false, privacyConfirmed: privacyConfirmed ?? false,
  }));
  files.set("report.json", json({
    target: "taptap-h5", revision, budgets, issues, deviceVerified: false, canHandoff: false, canUpload: false,
    next: ["checkH5Access", "uploadGameZip", "testDevelopmentVersion", "reviewStoreContent"],
  }));
  files.set("taptap-manifest.json", json({
    schema: "voxa.taptap-h5/1", target: "taptap-h5", revision, artifactDigestHex, zipSha256: sha256Hex(zip),
    entry: "index.html", orientation: orientation ?? null, files: platformFileHashes(files), sources,
    ...(config.appId && { appId: config.appId }), ...(config.clientId && { clientId: config.clientId }),
  }));
  scanPlatformFiles(files, signal);
  return { files, issues, budgets };
}

export const tapTapH5Adapter: PlatformExportAdapter = {
  id: "taptap-h5",
  version: "1",
  supports: engineId => engineId === "three-3d" || engineId === "phaser-2d",
  plan(input) {
    try {
      const { issues, budgets } = release(input);
      return { issues, budgets };
    } catch (error) {
      input.signal.throwIfAborted();
      if (error instanceof PlatformError && error.code !== "NOT_EXPORTABLE") throw error;
      return { issues: [invalidGame], budgets: [] };
    }
  },
  materialize(input) {
    const { files, issues } = release(input);
    return { files, issues };
  },
  verify(input, files: PlatformFiles) {
    input.signal.throwIfAborted();
    scanPlatformFiles(files, input.signal);
    // Recreate from trusted inputs so even a substituted image with a rewritten
    // manifest or a ZIP with modified headers fails verification.
    if (platformFilesHash(files) !== platformFilesHash(release(input).files)) {
      throw new PlatformError("VERIFICATION_FAILED");
    }
    return [];
  },
};
