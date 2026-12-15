import {
  MAX_REFERENCE_IMAGE_DATA_URL_CHARS,
  MAX_REFERENCE_IMAGE_RAW_BYTES,
  type Local3dMeshChecks,
  type UserPromptImageAttachment,
} from "@pressmake/protocol";

/** Re-encode a single raster frame. No EXIF, source path, animation or embedded profiles cross the model boundary. */
export async function prepareLocal3dReference(bytes: Buffer): Promise<UserPromptImageAttachment> {
  if (!bytes.length || bytes.length > MAX_REFERENCE_IMAGE_RAW_BYTES) throw new Error("INVALID_REFERENCE");
  const { default: sharp } = await import("sharp");
  const raster = sharp(bytes, { limitInputPixels: 24_000_000, failOn: "warning" });
  const info = await raster.metadata();
  if (!["png", "webp", "jpeg"].includes(info.format) || (info.pages ?? 1) !== 1) throw new Error("INVALID_REFERENCE");
  let data = await raster.rotate().resize(1280, 1280, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
  let dataUrl = "data:image/png;base64," + data.toString("base64");
  for (const edge of [960, 720]) {
    if (dataUrl.length <= MAX_REFERENCE_IMAGE_DATA_URL_CHARS) break;
    data = await sharp(bytes, { limitInputPixels: 24_000_000, failOn: "warning" })
      .rotate()
      .resize(edge, edge, { fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer();
    dataUrl = "data:image/png;base64," + data.toString("base64");
  }
  if (dataUrl.length > MAX_REFERENCE_IMAGE_DATA_URL_CHARS) throw new Error("INVALID_REFERENCE");
  return { id: "reference", mediaType: "image/png", dataUrl };
}

type Reader = { count: number; read(i: number, axis: number): number };
type Point = [number, number, number];

/** Consume the already-bounded, decoded primitive. Weld exact position seams for diagnostics only. */
export function checkLocal3dPrimitive(out: Local3dMeshChecks, count: number,
  point: (i: number) => Point, indices: Reader | undefined, normals: Reader | undefined,
  matrix: readonly number[], mode: number, signal?: AbortSignal) {
  if (mode !== 4 || (indices?.count ?? count) % 3) throw new Error("Expected triangulated geometry");
  const m = (i: number) => matrix[i]!;
  if (m(0)*(m(5)*m(10)-m(6)*m(9)) - m(4)*(m(1)*m(10)-m(2)*m(9)) +
      m(8)*(m(1)*m(6)-m(2)*m(5)) < 0) out.mirroredPrimitives++;
  const weld = new Map<string, number>();
  const ids = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const key = point(i).join(",");
    if (!weld.has(key)) weld.set(key, weld.size);
    ids[i] = weld.get(key)!;
    const n = normals && normals.count === count ? Math.hypot(normals.read(i, 0), normals.read(i, 1), normals.read(i, 2)) : 0;
    if (!Number.isFinite(n) || Math.abs(n - 1) > 0.05) out.invalidNormals++;
  }
  const faces = (indices?.count ?? count) / 3;
  const parents = Int32Array.from({ length: faces }, (_, i) => i);
  const volumes = new Float64Array(faces);
  const edges = new Map<number, { face: number; uses: number; direction: number }>();
  function root(i: number): number {
    while (parents[i] !== i) {
      parents[i] = parents[parents[i]!]!;
      i = parents[i]!;
    }
    return i;
  }
  const at = (i: number) => indices ? indices.read(i, 0) : i;
  for (let f = 0; f < faces; f++) {
    if (!(f % 4096)) signal?.throwIfAborted();
    const vertices = [at(3*f), at(3*f+1), at(3*f+2)];
    const [x,y,z] = point(vertices[0]!);
    const [a,b,c] = point(vertices[1]!);
    const [d,e,g] = point(vertices[2]!);
    const nx = (b-y)*(g-z)-(c-z)*(e-y), ny = (c-z)*(d-x)-(a-x)*(g-z), nz = (a-x)*(e-y)-(b-y)*(d-x);
    if (Math.hypot(nx,ny,nz) <= 1e-14) out.zeroAreaFaces++;
    volumes[f] = (x*nx+y*ny+z*nz)/6;
    for (let i = 0; i < 3; i++) {
      const u = ids[vertices[i]!]!, v = ids[vertices[(i+1)%3]!]!;
      const key = Math.min(u,v)*count + Math.max(u,v);
      const direction = u < v ? 1 : -1;
      const edge = edges.get(key);
      if (!edge) edges.set(key, { face: f, uses: 1, direction });
      else {
        parents[root(f)] = root(edge.face);
        edge.uses++;
        edge.direction += direction;
      }
    }
  }
  const open = new Set<number>();
  for (const edge of edges.values()) {
    if (edge.uses !== 2 || edge.direction) open.add(root(edge.face));
    if (edge.uses > 2 || (edge.uses === 2 && edge.direction)) out.inconsistentEdges++;
  }
  out.openComponents += open.size;
  for (let i = 0; i < faces; i++) {
    const r = root(i);
    if (i !== r) volumes[r] = volumes[r]! + volumes[i]!;
  }
  for (let i = 0; i < faces; i++) {
    if (root(i) === i && !open.has(i) && volumes[i]! < -1e-12) out.inwardClosedComponents++;
  }
}
