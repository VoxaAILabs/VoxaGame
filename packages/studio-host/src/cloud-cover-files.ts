import { randomUUID } from "node:crypto";
import { lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { CLOUD_LIMITS, validateCoverImageBytes, type CloudCoverExtension } from "@pressmake/cloud-contract";
import {
  assertNoSymlinkPath, assertNoSymlinkPathSync, readRegularFileBounded, renameWithWindowsRetry,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";

const EXTENSIONS = ["webp", "png", "jpg"] as const;
const SIDECAR = "cloud-cover.meta.json";
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const CloudCoverMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  source: z.enum(["poster", "stage_auto", "stage_manual", "upload"]),
  revision: z.number().int().positive().nullable(),
  artifactDigestHex: digest.nullable(),
  posterPath: z.string().max(CLOUD_LIMITS.maxPathLength).optional(),
  posterSha256Hex: digest.optional(),
  updatedAt: z.string().datetime(),
  // Bind the two atomic renames so a crash or edit cannot give different bytes an old provenance.
  coverSha256Hex: digest.optional(),
  extension: z.enum(EXTENSIONS).default("webp"),
});

export type CloudCoverMetadata = z.infer<typeof CloudCoverMetadataSchema>;
type Origin = Omit<CloudCoverMetadata, "schemaVersion" | "updatedAt" | "extension" | "coverSha256Hex">;

export function parseCloudCoverMetadata(raw: string): CloudCoverMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = CloudCoverMetadataSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

async function coverDirectory(workspace: string) {
  const dir = path.join(workspace, ".pressmake");
  await assertNoSymlinkPath(dir, { leaf: "directory" });
  const canonical = await realpath(dir);
  if (path.relative(await realpath(workspace), canonical) !== ".pressmake") {
    throw new Error("[PATH_UNSAFE] Cover directory escaped the project");
  }
  return canonical;
}

async function readOptional(dir: string, filename: string, limit: number) {
  const file = path.join(dir, filename);
  try {
    await assertNoSymlinkPath(file, { leaf: "file" });
    if (path.relative(dir, await realpath(file)) !== filename) {
      throw new Error("[PATH_UNSAFE] Cover file escaped the project");
    }
    if (lstatSync(file).size > limit) return null;
    return await readRegularFileBounded(file, limit);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Missing or malformed metadata is an unbound legacy capture, never an upload. */
export async function readProjectCloudCover(workspace: string) {
  const dir = await coverDirectory(workspace);
  const raw = await readOptional(dir, SIDECAR, 4096);
  if (!raw) return null;
  const meta = parseCloudCoverMetadata(raw.toString("utf8"));
  if (!meta) return null;
  const name = `cloud-cover.${meta.extension}`;
  const bytes = await readOptional(dir, name, CLOUD_LIMITS.maxCoverBytes);
  if (!bytes) return null;
  const sha = sha256Hex(bytes);
  if (meta.coverSha256Hex && meta.coverSha256Hex !== sha) return null;
  const image = validateCoverImageBytes(bytes);
  if (!image.ok || image.value.extension !== meta.extension) return null;
  return { meta, bytes, sha, image: image.value, path: path.join(dir, name) };
}

/** The caller holds the project's exclusive workspace lock through selection and replacement. */
export async function writeProjectCloudCover(
  canonicalWorkspaceDir: string,
  bytes: Buffer,
  extension: CloudCoverExtension,
  origin: Origin,
  verifyActiveWorkspace?: () => void,
) {
  const realMetaDir = await coverDirectory(canonicalWorkspaceDir);
  const workspaceIdentity = lstatSync(canonicalWorkspaceDir, { bigint: true });
  const metadata = CloudCoverMetadataSchema.parse({
    ...origin, schemaVersion: 1, extension, coverSha256Hex: sha256Hex(bytes), updatedAt: new Date().toISOString(),
  });
  const metaPath = path.join(realMetaDir, SIDECAR);
  const target = path.join(realMetaDir, `cloud-cover.${extension}`);
  for (const file of [metaPath, ...EXTENSIONS.map(ext => path.join(realMetaDir, `cloud-cover.${ext}`))]) {
    await assertNoSymlinkPath(file, { leaf: "file", allowMissing: true });
  }
  const dirIdentity = lstatSync(realMetaDir, { bigint: true });
  const checkDirectory = () => {
    assertNoSymlinkPathSync(realMetaDir, { leaf: "directory" });
    const currentWorkspace = lstatSync(canonicalWorkspaceDir, { bigint: true });
    const currentDir = lstatSync(realMetaDir, { bigint: true });
    if (currentWorkspace.dev !== workspaceIdentity.dev || currentWorkspace.ino !== workspaceIdentity.ino ||
        currentDir.dev !== dirIdentity.dev || currentDir.ino !== dirIdentity.ino) {
      throw new Error("Project metadata directory changed while saving cloud cover");
    }
  };

  const pending: { tmp: string; destination: string; identity: BigIntStats }[] = [];
  const checkTemporary = ({ tmp, identity }: typeof pending[number]) => {
    checkDirectory();
    const current = lstatSync(tmp, { bigint: true });
    if (!current.isFile() || identity.dev !== current.dev || identity.ino !== current.ino) {
      throw new Error("Temporary cloud cover changed while saving");
    }
  };
  const stage = async (destination: string, data: Buffer) => {
    checkDirectory();
    const tmp = path.join(realMetaDir, `.cloud-cover-${randomUUID()}.tmp`);
    const fh = await open(tmp, "wx", 0o600);
    try {
      const item = { tmp, destination, identity: await fh.stat({ bigint: true }) };
      pending.push(item);
      checkTemporary(item);
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
  };

  try {
    await stage(target, bytes);
    await stage(metaPath, Buffer.from(JSON.stringify(metadata)));
    // Finish both writes and the last cancellable check before replacing either file.
    verifyActiveWorkspace?.();
    for (const item of pending) {
      checkTemporary(item);
      assertNoSymlinkPathSync(item.destination, { leaf: "file", allowMissing: true });
    }
    for (const item of pending) {
      await renameWithWindowsRetry(item.tmp, item.destination, undefined, () => {
        checkTemporary(item);
        assertNoSymlinkPathSync(item.destination, { leaf: "file", allowMissing: true });
      });
    }
  } finally {
    for (const item of pending) {
      try {
        checkTemporary(item);
        unlinkSync(item.tmp);
      } catch {
        // Already published or no longer owned by this write.
      }
    }
  }
  checkDirectory();
  for (const ext of EXTENSIONS) {
    if (ext === extension) continue;
    const sibling = path.join(realMetaDir, `cloud-cover.${ext}`);
    if (lstatSync(sibling, { throwIfNoEntry: false })?.isFile()) unlinkSync(sibling);
  }
  if (process.platform !== "win32") {
    const dir = await open(realMetaDir, "r");
    try { await dir.sync().catch(() => {}); } finally { await dir.close(); }
  }
  return metadata.coverSha256Hex!;
}
