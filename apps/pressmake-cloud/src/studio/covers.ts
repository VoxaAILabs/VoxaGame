import { CLOUD_LIMITS, isValidSha256Hex, validateCoverImageBytes } from "@pressmake/cloud-contract";
import { sha256Hex } from "../auth/pkce.js";
import { id, requireStudio, sql, StudioError, type StudioContext } from "./core.js";
import { readVerified, store, tenant } from "./sources.js";

// 0007 deployments may serve old clients while 0008 is rolling out. Never
// cache a negative result or silently downgrade on a failed schema read.
export async function activeProject(repository: StudioContext["repository"]) {
  const columns = await repository.prepare("PRAGMA table_info(studio_projects)").all<{name: string}>();
  requireStudio(columns.success && columns.results.some(c => c.name === "project_id"), "ROUTE_UNAVAILABLE", 503);
  return columns.results.some(c => c.name === "archived_at") ? " AND p.archived_at IS NULL" : "";
}

const limit = CLOUD_LIMITS.maxCoverBytes;
const tag = (data: Uint8Array, start: number) => String.fromCharCode(...data.subarray(start, start + 4));

export async function readLimited(request: Request, limit: number = CLOUD_LIMITS.maxCoverBytes) {
  const length = request.headers.get("content-length");
  requireStudio(length === null || (/^[1-9]\d*$/.test(length) && Number(length) <= limit), "INVALID_SOURCE", 413);
  const reader = request.body?.getReader();
  requireStudio(reader);
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      if (size + part.value.byteLength > limit) {
        await reader.cancel();
        throw new StudioError("INVALID_SOURCE", 413);
      }
      bytes.set(part.value, size);
      size += part.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  requireStudio(size && (length === null || size === Number(length)));
  return bytes.subarray(0, size);
}

const crcTable = Uint32Array.from({length: 256}, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

// Non-interlaced 8-bit RGB(A). Verify every chunk, the zlib stream and
// scanline boundaries without allocating a decoded image.
export async function staticPng(b: Uint8Array, v: DataView, width: number, height: number, canvas = false) {
  requireStudio(b[4] === 13 && b[5] === 10 && b[6] === 26 && b[7] === 10);
  const blocks = new Uint8Array(b.length);
  let size = 0;
  for (let p = 8; p + 12 <= b.length;) {
    const length = v.getUint32(p);
    const end = p + 8 + length;
    requireStudio(end + 4 <= b.length);
    let crc = 0xffffffff;
    for (let i = p + 4; i < end; i++) crc = crcTable[(crc ^ b[i]!) & 255]! ^ (crc >>> 8);
    requireStudio((~crc >>> 0) === v.getUint32(end));
    const chunk = tag(b, p + 4);
    if (p === 8) {
      requireStudio(chunk === "IHDR" && length === 13 && b[24] === 8 && (b[25] === 2 || b[25] === 6) &&
        !b[26] && !b[27] && !b[28]);
    } else if (canvas && chunk === "sRGB" && length === 1 && !size && b[p + 8]! <= 3) {
      // Browser canvas encoders can tag the standard color space.
    } else if (chunk === "IDAT") {
      blocks.set(b.subarray(p + 8, end), size);
      size += length;
    } else {
      requireStudio(chunk === "IEND" && !length && end + 4 === b.length && size > 0);
      const stride = 1 + width * (b[25] === 2 ? 3 : 4);
      const reader = new Blob([blocks.subarray(0, size)]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
      let offset = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          requireStudio(offset + part.value.length <= stride * height);
          for (let i = (stride - offset % stride) % stride; i < part.value.length; i += stride) {
            requireStudio(part.value[i]! <= 4);
          }
          offset += part.value.length;
        }
        requireStudio(offset === stride * height);
      } catch {
        await reader.cancel().catch(() => {});
        throw new StudioError("INVALID_SOURCE", 400);
      }
      return;
    }
    p = end + 4;
  }
  throw new StudioError("INVALID_SOURCE", 400);
}

// Single key frame only. No extended container, animation, EXIF or ICC.
function staticWebp(b: Uint8Array, v: DataView) {
  requireStudio(b.length >= 26 && v.getUint32(4, true) + 8 === b.length && tag(b, 8) === "WEBP");
  const size = v.getUint32(16, true);
  requireStudio(size + (size & 1) + 20 === b.length && (!(size & 1) || b.at(-1) === 0));
  if (tag(b, 12) === "VP8L") {
    requireStudio(size > 5 && b[20] === 0x2f && !(b[24]! & 0xe0));
  } else {
    requireStudio(tag(b, 12) === "VP8 " && size > 10 && (b[20]! & 0x19) === 0x10 &&
      b[23] === 0x9d && b[24] === 1 && b[25] === 0x2a && !(b[27]! & 192) && !(b[29]! & 192));
    const partition = (v.getUint32(20, true) & 0xffffff) >>> 5;
    requireStudio(partition > 0 && partition + 10 < size);
  }
}

// Baseline, one interleaved sequential scan, no thumbnails or metadata.
function staticJpeg(b: Uint8Array, v: DataView) {
  let frame = false;
  const quant = new Set<number>(), huffman = new Set<number>();
  const components = new Set<number>();
  for (let p = 2; p + 4 <= b.length;) {
    const marker = b[p + 1];
    const length = v.getUint16(p + 2);
    const end = p + 2 + length;
    requireStudio(b[p] === 255 && length > 2 && end <= b.length);
    let i = p + 4;
    if (marker === 0xe0) {
      requireStudio(p === 2 && length === 16 && tag(b, i) === "JFIF" && !b[i + 4] && !b[end - 2] && !b[end - 1]);
    } else if (marker === 0xdb) {
      while (i < end) {
        requireStudio(b[i]! <= 3 && i + 65 <= end && !b.subarray(i + 1, i + 65).includes(0));
        quant.add(b[i]!);
        i += 65;
      }
    } else if (marker === 0xc4) {
      while (i < end) {
        requireStudio(i + 17 <= end && !(b[i]! & 0xec));
        huffman.add(b[i++]!);
        let count = 0;
        for (let j = 0; j < 16; j++) count += b[i++]!;
        requireStudio(count > 0 && count <= 256 && i + count <= end);
        i += count;
      }
    } else if (marker === 0xc0) {
      requireStudio(!frame && length === 17 && b[i] === 8 && b[i + 5] === 3);
      for (i += 6; i < end; i += 3) {
        components.add(b[i]!);
        requireStudio([0x11, 0x12, 0x21, 0x22].includes(b[i + 1]!) && quant.has(b[i + 2]!));
      }
      frame = true;
    } else {
      requireStudio(marker === 0xda && frame && components.size === 3 && length === 12 && b[i++] === 3 &&
        b[end - 3] === 0 && b[end - 2] === 63 && b[end - 1] === 0);
      for (; i < end - 3; i += 2) {
        const selector = b[i + 1]!;
        requireStudio(components.delete(b[i]!) && huffman.has(selector >>> 4) && huffman.has(16 + (selector & 15)));
      }
      requireStudio(end + 2 < b.length && b.at(-2) === 255 && b.at(-1) === 217);
      for (i = end; i < b.length - 2; i++) if (b[i] === 255) requireStudio(b[++i] === 0);
      return;
    }
    p = end;
  }
  throw new StudioError("INVALID_SOURCE", 400);
}

export async function inspect(bytes: Uint8Array, expected?: string) {
  const result = validateCoverImageBytes(bytes);
  requireStudio(result.ok);
  const {width, height, mimeType} = result.value;
  requireStudio(width * 9 === height * 16 && (!expected || mimeType === expected));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mimeType === "image/png") await staticPng(bytes, view, width, height);
  else if (mimeType === "image/webp") staticWebp(bytes, view);
  else staticJpeg(bytes, view);
  return {bytes, width, height, mimeType};
}

interface Target {
  projectId: string;
  revision: number;
  buildId: string;
  mountId?: string;
  generation?: number;
}

async function authorize(ctx: StudioContext, target: Target) {
  const {projectId, buildId, revision, mountId, generation} = target;
  requireStudio(Number.isSafeInteger(revision) && revision > 0);
  const bound = await sql(ctx, `SELECT 1 FROM studio_builds b JOIN studio_projects p USING(project_id)
    JOIN users u ON u.id=p.owner_id AND u.suspended_at IS NULL
    WHERE p.owner_id=? AND p.project_id=? AND b.build_id=? AND b.revision=? AND b.status<>'rejected'
    ${await activeProject(ctx.repository)}
    ${mountId ? `AND EXISTS (SELECT 1 FROM studio_preview_grants g WHERE g.user_id=p.owner_id
        AND g.project_id=p.project_id AND g.build_id=b.build_id AND g.mount_id=? AND g.generation=?
        AND g.revoked_at IS NULL AND g.expires_at>?)` : ""}`,
    ctx.ownerId, id(projectId), id(buildId), revision,
    ...mountId ? [mountId, generation, ctx.now().toISOString()] : []).first();
  requireStudio(bound, "PROJECT_FORBIDDEN", 404);
}

function candidate(ctx: StudioContext, {projectId, revision, buildId}: Target, digest: string) {
  return `${tenant(ctx)}/covers/${projectId}/${revision}/${buildId}/${digest}`;
}

export async function putCover(ctx: StudioContext, projectId: string, request: Request) {
  const mime = request.headers.get("content-type");
  requireStudio(request.method === "POST" && mime && /^image\/(webp|jpeg|png)$/.test(mime));
  const query = new URL(request.url).searchParams;
  for (const name of query.keys()) {
    requireStudio(["buildId", "revision", "mountId", "generation"].includes(name) && query.getAll(name).length === 1);
  }
  const revision = query.get("revision") ?? "";
  requireStudio(/^[1-9]\d*$/.test(revision));
  const target: Target = {projectId, revision: Number(revision), buildId: id(query.get("buildId"))};
  if (query.has("mountId") || query.has("generation")) {
    const generation = query.get("generation") ?? "";
    requireStudio(/^[1-9]\d*$/.test(generation) && Number.isSafeInteger(Number(generation)));
    target.mountId = id(query.get("mountId"));
    target.generation = Number(generation);
  }
  await authorize(ctx, target);
  const {bytes} = await inspect(await readLimited(request), mime);
  const coverId = await sha256Hex(bytes);
  await authorize(ctx, target);
  await store(ctx, candidate(ctx, target, coverId), bytes, coverId);
  await authorize(ctx, target);
  return {coverId};
}

export async function readBoundCover(ctx: StudioContext, projectId: string, revision: number,
  buildId: string, coverId: string) {
  const target = {projectId, revision, buildId};
  requireStudio(isValidSha256Hex(coverId));
  await authorize(ctx, target);
  const cover = await inspect(await readVerified(ctx, candidate(ctx, target, coverId), coverId));
  await authorize(ctx, target);
  // Only the managed publication transaction can advance the project pointer.
  await store(ctx, tenant(ctx) + "/cas/" + coverId, cover.bytes, coverId);
  await authorize(ctx, target);
  return cover;
}

export async function serveCover(ctx: StudioContext, projectId: string, request: Request): Promise<Response> {
  const query = new URL(request.url).searchParams;
  requireStudio(["GET", "HEAD"].includes(request.method) &&
    (!query.size || (query.size === 1 && query.has("digest"))));
  const current = () => sql(ctx, `SELECT p.cover_blob_digest FROM studio_projects p
    JOIN users u ON u.id=p.owner_id AND u.suspended_at IS NULL
    WHERE p.owner_id=? AND p.project_id=? AND p.archived_at IS NULL`, ctx.ownerId, id(projectId))
    .first<string>("cover_blob_digest");
  const digest = await current();
  requireStudio(digest && isValidSha256Hex(digest) && (!query.size || query.get("digest") === digest),
    "PROJECT_FORBIDDEN", 404);
  const {bytes, mimeType} = await inspect(await readVerified(ctx, tenant(ctx) + "/cas/" + digest, digest));
  requireStudio(await current() === digest, "PROJECT_FORBIDDEN", 404);
  return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), {headers: {
    "content-type": mimeType, "content-length": String(bytes.length), "cache-control": "private, no-store",
    "x-content-type-options": "nosniff", "vary": "Cookie, Authorization",
  }});
}
