export interface CollisionXZ {
  readonly x: number;
  readonly z: number;
}

/** World-space XZ center. Yaw is Three's rotation.y in radians. Dimensions are half extents. */
export interface ObbBody {
  x: number;
  z: number;
  readonly yaw: number;
  readonly halfWidth: number;
  readonly halfLength: number;
  readonly vx?: number;
  readonly vz?: number;
}

export interface ObbContact {
  readonly separated: true;
  /** Midpoint of the touching features after the positional correction. */
  readonly contactPoint: CollisionXZ;
  /** Unit direction from the first body towards the second. */
  readonly normal: CollisionXZ;
  readonly penetration: number;
  /** Closing speed along the normal. Tangential and receding motion contribute zero. */
  readonly relativeImpactSpeed: number;
}

export type ObbResult = ObbContact | {
  readonly separated: false;
  readonly contactPoint: null;
  readonly normal: null;
  readonly penetration: 0;
  readonly relativeImpactSpeed: 0;
};

export interface PackContact extends ObbContact {
  /** Indices in the input array. */
  readonly a: number;
  readonly b: number;
}

export type ObstaclePrimitive =
  | ({ readonly kind: "box" } & Readonly<Omit<ObbBody, "vx" | "vz">>)
  | ({ readonly kind: "cylinder"; readonly radius: number } & CollisionXZ);

const epsilon = 1e-10;

function frame(body: ObbBody) {
  const { x, z, yaw, halfWidth, halfLength, vx = 0, vz = 0 } = body;
  if (!(halfWidth > 0 && halfLength > 0) || ![x, z, yaw, halfWidth, halfLength, vx, vz].every(Number.isFinite)) {
    throw new RangeError("Expected finite OBB parameters and positive half extents");
  }
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return { body, u: { x: c, z: -s }, v: { x: s, z: c } };
}
type Frame = ReturnType<typeof frame>;

function dot(a: CollisionXZ, b: CollisionXZ) {
  return a.x * b.x + a.z * b.z;
}

function radius(box: Frame, axis: CollisionXZ) {
  return Math.abs(dot(box.u, axis)) * box.body.halfWidth + Math.abs(dot(box.v, axis)) * box.body.halfLength;
}

function sat(a: Frame, b: Frame, threshold = epsilon) {
  const delta = { x: b.body.x - a.body.x, z: b.body.z - a.body.z };
  let penetration = Infinity, normal = a.u;
  for (const axis of [a.u, a.v, b.u, b.v]) {
    const distance = dot(delta, axis);
    const depth = radius(a, axis) + radius(b, axis) - Math.abs(distance);
    if (depth <= threshold) return null;
    if (depth < penetration) {
      penetration = depth;
      normal = distance < 0 ? { x: -axis.x, z: -axis.z } : axis;
    }
  }
  return { normal, penetration };
}

// The support feature is a face for an axis-aligned normal, otherwise a single
// corner. Clip their tangent intervals to locate the real seam, even off-center.
function supportSpan(box: Frame, normal: CollisionXZ, tangent: CollisionXZ, sign: number) {
  let center = dot(box.body, tangent), extent = 0;
  for (const [axis, half] of [[box.u, box.body.halfWidth], [box.v, box.body.halfLength]] as const) {
    const facing = dot(axis, normal);
    const projection = half * dot(axis, tangent);
    if (Math.abs(facing) <= Number.EPSILON * 8) extent += Math.abs(projection);
    else center += sign * Math.sign(facing) * projection;
  }
  return { min: center - extent, max: center + extent };
}

function seam(a: Frame, b: Frame, normal: CollisionXZ): CollisionXZ {
  const tangent = { x: -normal.z, z: normal.x };
  const first = supportSpan(a, normal, tangent, 1), second = supportSpan(b, normal, tangent, -1);
  const t = (Math.max(first.min, second.min) + Math.min(first.max, second.max)) / 2;
  const n = dot(b.body, normal) - radius(b, normal);
  return { x: normal.x * n + tangent.x * t, z: normal.z * n + tangent.z * t };
}

function move(body: ObbBody, normal: CollisionXZ, amount: number) {
  body.x += normal.x * amount;
  body.z += normal.z * amount;
}

function closingSpeed(a: ObbBody, normal: CollisionXZ, b?: ObbBody) {
  return Math.max(0, ((a.vx ?? 0) - (b?.vx ?? 0)) * normal.x + ((a.vz ?? 0) - (b?.vz ?? 0)) * normal.z);
}

function separate(a: Frame, b: Frame) {
  if (a.body === b.body) throw new RangeError("Expected distinct bodies");
  const hit = sat(a, b);
  if (!hit) return null;
  const { normal, penetration } = hit;
  move(a.body, normal, -penetration / 2);
  move(b.body, normal, penetration / 2);
  return hit;
}

function pairContact(a: Frame, b: Frame, normal: CollisionXZ, penetration: number): ObbContact {
  return { separated: true, normal, penetration, contactPoint: seam(a, b, normal),
    relativeImpactSpeed: closingSpeed(a.body, normal, b.body) };
}

/** Split the minimum translation equally in place. The caller owns velocity response. */
export function resolveObbPair(a: ObbBody, b: ObbBody): ObbResult {
  const first = frame(a), second = frame(b);
  const hit = separate(first, second);
  if (hit) return pairContact(first, second, hit.normal, hit.penetration);
  return { separated: false, normal: null, contactPoint: null, penetration: 0, relativeImpactSpeed: 0 };
}

/**
 * Iterate until clear or the sweep budget is spent. Report each remaining seam
 * once, using the first penetration and the final poses, never transient contacts.
 */
export function resolvePackObbCollisions(bodies: readonly ObbBody[], iterations = 128): PackContact[] {
  if (!Number.isSafeInteger(iterations) || iterations < 1) throw new RangeError("Invalid sweep count");
  const boxes = bodies.map(frame);
  const firstHits = new Map<number, { a: number; b: number; penetration: number }>();
  for (let pass = 0; pass < iterations; pass++) {
    let changed = false;
    for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
      const hit = separate(boxes[a]!, boxes[b]!);
      if (!hit) continue;
      changed = true;
      const key = a * boxes.length + b;
      if (!firstHits.has(key)) firstHits.set(key, { a, b, penetration: hit.penetration });
    }
    if (!changed) break;
  }
  const contacts: PackContact[] = [];
  for (const { a, b, penetration } of firstHits.values()) {
    const first = boxes[a]!, second = boxes[b]!;
    const touching = sat(first, second, -epsilon);
    if (touching) contacts.push({ ...pairContact(first, second, touching.normal, penetration), a, b });
  }
  return contacts;
}

function obstacle(primitive: ObstaclePrimitive) {
  if (primitive.kind === "box") return frame(primitive);
  if (!(primitive.radius > 0) || ![primitive.radius, primitive.x, primitive.z].every(Number.isFinite)) {
    throw new RangeError("Invalid cylinder");
  }
  return primitive;
}
type Obstacle = ReturnType<typeof obstacle>;

function overlap(a: Frame, b: Obstacle, threshold = epsilon) {
  if ("body" in b) return sat(a, b, threshold);
  const { body, u, v } = a;
  const delta = { x: b.x - body.x, z: b.z - body.z };
  const x = dot(delta, u), z = dot(delta, v);
  const dx = Math.abs(x) - body.halfWidth, dz = Math.abs(z) - body.halfLength;
  // Outside, use the closest point on the box. Inside, escape through the nearest face.
  const distance = Math.hypot(Math.max(dx, 0), Math.max(dz, 0));
  const penetration = b.radius - (distance || Math.max(dx, dz));
  if (penetration <= threshold) return null;
  const nx = (x < 0 ? -1 : 1) * (distance ? Math.max(dx, 0) / distance : Number(dx >= dz));
  const nz = (z < 0 ? -1 : 1) * (distance ? Math.max(dz, 0) / distance : Number(dz > dx));
  return { penetration, normal: { x: nx * u.x + nz * v.x, z: nx * u.z + nz * v.z } };
}

function obstacleContact(a: Frame, b: Obstacle, hit: NonNullable<ReturnType<typeof overlap>>): ObbContact {
  const { normal } = hit;
  const contactPoint = "body" in b ? seam(a, b, normal) :
    { x: b.x - normal.x * b.radius, z: b.z - normal.z * b.radius };
  return { separated: true, ...hit, contactPoint, relativeImpactSpeed: closingSpeed(a.body, normal) };
}

export interface ObstacleContact extends ObbContact {
  readonly primitiveIndex: number;
}

// When adjacent solids push back into one another, leave along a single ray.
// Projection supplies a clear upper bound. The exit is unique by convexity,
// including on a rounded corner of the box/cylinder configuration space.
function exitAlongRay(a: Frame, b: Obstacle, direction: CollisionXZ) {
  const { body } = a;
  const start = { x: body.x, z: body.z };
  const center = "body" in b ? b.body : b;
  let lo = 0, hi = dot(start, direction) - dot(center, direction) + radius(a, direction) +
    ("body" in b ? radius(b, direction) : b.radius);
  const place = (distance: number) => {
    body.x = start.x - direction.x * distance;
    body.z = start.z - direction.z * distance;
  };
  for (let k = 0; k < 48 && hi - lo > epsilon; k++) {
    const mid = (lo + hi) / 2;
    place(mid);
    if (overlap(a, b, 0)) lo = mid;
    else hi = mid;
  }
  place(hi);
}

/** Resolve against individual solids, leaving unoccupied parts of the compound traversable. */
export function resolveCompoundObstacle(body: ObbBody, primitives: readonly ObstaclePrimitive[]): ObstacleContact[] {
  const a = frame(body), solids = primitives.map(obstacle);
  const depths = new Map<number, number>();
  let direction: CollisionXZ | undefined;
  for (const [i, b] of solids.entries()) {
    const hit = overlap(a, b);
    if (!hit) continue;
    direction ??= hit.normal;
    depths.set(i, hit.penetration);
    move(body, hit.normal, -hit.penetration);
  }
  if (direction && depths.size > 1) {
    // Each convex solid can be exited at most once along this ray.
    for (let step = 0; step < solids.length; step++) {
      const i = solids.findIndex(b => overlap(a, b));
      if (i < 0) break;
      const b = solids[i]!;
      if (!depths.has(i)) depths.set(i, overlap(a, b)!.penetration);
      exitAlongRay(a, b, direction);
    }
  }
  const contacts: ObstacleContact[] = [];
  for (const [primitiveIndex, penetration] of depths) {
    const b = solids[primitiveIndex]!;
    const touching = overlap(a, b, -2 * epsilon);
    if (touching) contacts.push({ ...obstacleContact(a, b, { normal: touching.normal, penetration }), primitiveIndex });
  }
  return contacts;
}

export interface BreakableProp {
  readonly id: string;
  readonly kind: "fence" | "pole" | "barrier";
  readonly collider: ObstaclePrimitive;
  readonly breakSpeed: number;
}

export interface PropImpact {
  readonly id: string;
  readonly kind: BreakableProp["kind"];
  readonly contactPoint: CollisionXZ;
  readonly relativeImpactSpeed: number;
  readonly state: "intact" | "broken";
  readonly debrisVelocity: (CollisionXZ & { readonly y: number }) | null;
}

/** Sub-threshold hits block movement. A breaking impact passes through and ejects debris once. */
export class BreakablePropField {
  private readonly props: { prop: BreakableProp; solid: Obstacle }[];
  private readonly broken = new Set<string>();

  constructor(props: readonly BreakableProp[]) {
    const ids = new Set<string>();
    this.props = props.map(prop => {
      if (ids.has(prop.id) || !Number.isFinite(prop.breakSpeed) || prop.breakSpeed <= 0) {
        throw new RangeError("Expected unique prop IDs and positive break speeds");
      }
      ids.add(prop.id);
      return { prop, solid: obstacle(prop.collider) };
    });
  }

  state(id: string): PropImpact["state"] {
    return this.broken.has(id) ? "broken" : "intact";
  }

  resolve(body: ObbBody): PropImpact[] {
    const a = frame(body), impacts: PropImpact[] = [];
    for (const { prop, solid } of this.props) {
      if (this.broken.has(prop.id)) continue;
      const hit = overlap(a, solid);
      if (!hit) continue;
      const { contactPoint, relativeImpactSpeed: speed, normal } = obstacleContact(a, solid, hit);
      const breaks = speed >= prop.breakSpeed;
      if (breaks) this.broken.add(prop.id);
      else move(body, normal, -hit.penetration);
      impacts.push({ id: prop.id, kind: prop.kind, state: this.state(prop.id), contactPoint,
        relativeImpactSpeed: speed, debrisVelocity: breaks ?
          { x: normal.x * speed, y: speed * 0.5, z: normal.z * speed } : null });
    }
    return impacts;
  }

  reset(): void {
    this.broken.clear();
  }
}
