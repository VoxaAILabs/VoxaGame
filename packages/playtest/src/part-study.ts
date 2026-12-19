const SEGMENT_VISIBLE = String.raw`
    // Split mixed draws by position-connected triangle islands. Welding within a
    // draw restores seams in unindexed batches without trusting a mesh name.
    // For very large batches fall back to visible connected patches. This avoids
    // a full mesh graph and cannot turn a hidden triangle count into prominence.
    const topology = new Map();
    let islandBudget = 65000;
    const connect = ({pos,idx,first,g,end}) => {
      const length = Math.floor((end - first)/3);
      if (length > 16000 || length > islandBudget) return null;
      islandBudget -= length;
      const roots = new Int32Array(length);
      const find = i => {
        while (roots[i] !== i) {
          roots[i] = roots[roots[i]];
          i = roots[i];
        }
        return i;
      };
      // Only complete, sorted, triangle-aligned partitions can refine the
      // islands. A claimed range cannot add geometry or contribute any pixels.
      const ranges = g.userData?.pressmakeParts;
      let cursor = 0, accepted = false;
      if (Array.isArray(ranges) && ranges.length && ranges.length <= 4096) {
        accepted = ranges.every(r => {
          if (!r || !Number.isSafeInteger(r.count) || r.count <= 0 || r.count%3 ||
              r.start !== cursor || typeof r.id !== "string" || !r.id.length || r.id.length > 256) return false;
          cursor += r.count;
          return cursor <= (idx || pos).count;
        }) && cursor === (idx || pos).count && first%3 === 0;
      }
      let range = 0, floor = 0;
      const welds = new Uint32Array(2 ** Math.ceil(Math.log2(length*6)));
      const coords = new Int32Array(3);
      const bits = new Float32Array(coords.buffer);
      // A translated Float32 seam can straddle zero by a few ulps of the
      // original dimension. Snap only that near-zero band, relative to the draw.
      let magnitude = 0;
      for (let i=first; i<end; i+=Math.ceil((end-first)/24)) {
        const j = idx ? idx.getX(i) : i;
        magnitude = Math.max(magnitude,Math.abs(pos.getX(j)),Math.abs(pos.getY(j)),Math.abs(pos.getZ(j)));
      }
      const snap = v => Math.abs(v) <= magnitude * 1.2e-7 ? 0 : v;
      for (let tri = 0; tri < length; tri++) {
        roots[tri] = tri;
        const start = first + tri*3;
        if (accepted && start >= ranges[range].start + ranges[range].count) {
          while (start >= ranges[range].start + ranges[range].count) ++range;
          floor = tri*3;
        }
        for (let j=0;j<3;++j) {
          const vertex = idx ? idx.getX(start+j) : start+j;
          bits[0] = snap(pos.getX(vertex)); bits[1] = snap(pos.getY(vertex)); bits[2] = snap(pos.getZ(vertex));
          // Diffuse the sign bit between axes. Mirrored vertices often share
          // every other bit. Always check the actual coordinates on collision.
          let hash = 2166136261;
          for (let axis = 0; axis < 3; ++axis) {
            hash = mix(hash,coords[axis]); hash ^= hash >>> 16;
          }
          for (let probe=0; ; ++probe) {
            if (probe >= 32) { partial = true; return null; }
            const slot = (hash+probe) & (welds.length-1);
            const last = welds[slot]-1;
            if (last < floor) { welds[slot]=tri*3+j+1; break; }
            const previous = idx ? idx.getX(first+last) : first+last;
            if (previous !== vertex && (snap(pos.getX(previous)) !== snap(pos.getX(vertex)) ||
              snap(pos.getY(previous)) !== snap(pos.getY(vertex)) || snap(pos.getZ(previous)) !== snap(pos.getZ(vertex)))) continue;
            const x = find(tri), y = find(Math.floor(last/3));
            if (x !== y) roots[Math.max(x,y)] = Math.min(x,y);
            break;
          }
        }
      }
      let split = false;
      for (let i=0;i<length;++i) { roots[i] = find(i); if (roots[i] !== 0) split = true; }
      return {roots, accepted, split};
    };
    for (const id of [...active].sort((a,b) => a-b)) {
      const item = draws[id].item;
      if (!topology.has(item)) topology.set(item, connect(item));
    }
    const {owner,face,z} = solid;
    const labels = new Int32Array(n).fill(-1), queue = new Int32Array(n);
    const regions = [], indices = new Map();
    function region(id, start, graph) {
      const ref = draws[id];
      const key = mix(ref.path,start);
      // A hash is only an external correlation hint. Never combine distinct
      // observed owners solely because their short keys collide.
      const identity = id + ":" + start;
      if (!indices.has(identity)) {
        indices.set(identity,regions.length);
        regions.push({id,key,graph,start,depths:[],faces:new Map(),edges:0,hits:0,
          l:w,t:h,r:0,b:0,layered:false,adjacent:false});
      }
      return indices.get(identity);
    }
    for (let i=0;i<n;i++) {
      const id = owner[i];
      if (id < 0 || labels[i] >= 0) continue;
      const item = draws[id].item, graph = topology.get(item);
      if (graph) {
        labels[i] = region(id, graph.roots[(face[i]-item.first)/3], graph);
        continue;
      }
      partial = true;
      // The fallback key is tied to a visible face, not a persistent part ID.
      let head = 0, tail = 1, start = face[i];
      queue[0] = i; labels[i] = -2;
      while (head < tail) {
        const j = queue[head++];
        start = Math.min(start,face[j]);
        for (const k of [j-1,j+1,j-w,j+w]) {
          if (k === j-1 && j%w===0 || k === j+1 && j%w===w-1) continue;
          if (owner[k] === id && labels[k] === -1 && Math.abs(z[k]-z[j]) <= Math.min(z[k],z[j])*.12) {
            labels[k] = -2; queue[tail++] = k;
          }
        }
      }
      const index = region(id,start,null);
      for (let j=0;j<tail;j++) labels[queue[j]]=index;
    }
`;

const SUMMARIZE_VISIBLE = String.raw`
    const depths = [];
    const behind = (i,other) => {
      if (!other.graph || layered[i] || back.owner[i] !== other.id ||
          !(back.z[i] > z[i] && back.z[i] < z[i]*1.05)) return false;
      const first = draws[other.id].item.first;
      return other.graph.roots[(back.face[i]-first)/3] === other.start;
    };
    const focus = point ? Math.min(h-1,Math.floor(point.y*h))*w + Math.min(w-1,Math.floor(point.x*w)) : -1;
    for (let i=0;i<n;i++) {
      const label = labels[i];
      if (label < 0) continue;
      const row = regions[label], x = i%w, y = Math.floor(i/w);
      row.depths.push(z[i]); depths.push(z[i]);
      row.faces.set(face[i],(row.faces.get(face[i]) || 0)+1);
      row.l = Math.min(row.l,x); row.t = Math.min(row.t,y);
      row.r = Math.max(row.r,x+1); row.b = Math.max(row.b,y+1);
      if (layered[i]) row.layered = true;
      if (solid.cut[i]) row.clipped = true;
      if (i === focus) row.hits++;
      let edge = !x || !y || x===w-1 || y===h-1;
      for (const k of [i-w,i+w,i-1,i+1]) {
        if (k===i-1 && !x || k===i+1 && x===w-1 || labels[k] === label) continue;
        edge = true;
        // A neighbouring visible surface at similar depth is an inspection
        // hint only. Internal mesh intersections have no visible samples here.
        if (labels[k]>=0 && Math.abs(z[k]-z[i]) < Math.min(z[i],z[k])*.05) {
          row.adjacent = true;
          // Both surfaces must win on screen and both must be observed behind
          // each other on adjacent rays. Buried overlaps alone cannot do this.
          if (behind(i,regions[labels[k]]) && behind(k,row)) row.switches = true;
        }
      }
      if (edge) row.edges++;
    }
    const median = values => values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
    const reference = median(depths);
    const round = v => Number(v.toFixed(6));
    const candidates = [];
    for (const row of regions) {
      const {item} = draws[row.id], count = row.depths.length;
      const share = count/n, distance = median(row.depths);
      if (!(distance > 0 && Number.isFinite(distance))) continue;
      const cues = [...item.cues];
      if (row.graph?.accepted) cues.push("range-hint");
      if (row.graph?.split) cues.push("island");
      if (!row.graph) cues.push("patch");
      if (row.hits) cues.push("input");
      if (row.layered) cues.push("layered");
      if (row.clipped) cues.push("near-clipped");
      if (row.adjacent) cues.push("neighbour");
      if (row.switches) cues.push("depth-switch");
      if (!row.l || !row.t || row.r===w || row.b===h) cues.push("edge-clipped");
      const bounds = [row.l/w,row.t/h,row.r/w,row.b/h].map(round);
      const dominantFace = Math.max(...row.faces.values()) / count;
      // Saturating terms, relative depth and actual boundary length. Dominant
      // planar coverage invites a closer look; it does not imply a style defect.
      const presence = Math.sqrt(share) / (.15 + Math.sqrt(share));
      const proximity = reference/(distance+reference);
      const contour = row.edges/(row.edges+Math.sqrt(n));
      const mass = presence*(.34 + .14*dominantFace) + .17*proximity + .09*contour +
        (item.linked ? .13:0) + (item.focal ? .035:0) + (item.moving ? .04:0);
      // A depth switch is common at intentional joints. Keep it descriptive.
      const priority = round(Math.min(1, mass + (row.hits ? .55:0)));
      candidates.push({family:item.g, part:{
        key:"p"+row.key.toString(16).padStart(8,"0"), cues,bounds,share:round(share),
        distance:Number(distance.toPrecision(5)), visibleTriangles:row.faces.size,
        dominantFace:round(dominantFace), edgeShare:round(row.edges/count), priority
      }});
    }
    // Prevent repeated fittings from exhausting the crop budget. Diversify
    // within the draw family, but still keep multiple important merged islands.
    candidates.sort((a,b) => b.part.priority-a.part.priority || b.part.share-a.part.share);
    const seen = new Map();
    for (const {family,part} of candidates) {
      const rank = seen.get(family) || 0;
      part.priority = round(part.priority / (1 + .045*rank));
      seen.set(family,rank+1);
    }
    candidates.sort((a,b) => b.part.priority-a.part.priority || b.part.share-a.part.share);
    const keys = new Set();
    const parts = [];
    for (const {part} of candidates) {
      if (keys.has(part.key)) { partial = true; continue; }
      keys.add(part.key);
      parts.push(part);
      if (parts.length === 16) break;
    }
    return parts.length ? { version:1, method:"depth-grid", grid:[w,h], partial, parts } : null;
`;

/**
 * Synchronous, bounded, read-only snapshot. This code runs inside the page on
 * selected host captures only. No scene updates, layer changes, GPU readbacks,
 * renderer hooks or timers. A coarse depth grid is intentional: never call this
 * an exact segmentation of the screenshot. The host also keeps the RGB image.
 */
export const STUDY_SUBMITTED_PARTS = String.raw`((entry, renderer, list, point) => {
  try {
    const {scene, camera} = entry;
    if (!camera || !list || !renderer?.isWebGLRenderer ||
        (!camera.isPerspectiveCamera && !camera.isOrthographicCamera) ||
        !camera.matrixWorldInverse?.elements || !camera.projectionMatrix?.elements) return null;
    const canvas = renderer.domElement;
    const aspect = canvas.width / canvas.height;
    if (!Number.isFinite(aspect) || aspect <= 0) return null;
    const w = Math.max(1, Math.round(128 * Math.min(1, aspect)));
    const h = Math.max(1, Math.round(128 * Math.min(1, 1 / aspect)));
    const n = w * h;
    const perspective = !!camera.isPerspectiveCamera;
    const near = Math.max(camera.near, 1e-7), far = camera.far;
    if (!(far > near) || (camera.isOrthographicCamera && camera.near < 0)) return null;
    const {elements: proj} = camera.projectionMatrix;
    const sx = w * .5 * proj[0], sy = -h * .5 * proj[5];
    const ox = w * .5 * (1 + (perspective ? -proj[8] : proj[12]));
    const oy = h * .5 * (1 - (perspective ? -proj[9] : proj[13]));
    let hero;
    try { hero = entry.getHeroObject?.() || entry.heroObject; } catch {}
    let partial = false;
    const mix = (hash, x) => Math.imul(hash ^ x, 16777619) >>> 0;
    const items = [];
    // Do not use the registered focal object as a filter. Ignore unattached,
    // hidden and non-submitted items, including objects in a reflection scene.
    let visits = 8192;
    outer: for (const bucket of [list.opaque, list.transmissive, list.transparent]) {
      if (!Array.isArray(bucket)) return null;
      for (const item of bucket) {
        if (--visits < 0) { partial = true; break outer; }
        const {object: obj, geometry: g, material: m, group} = item;
        if (!obj?.isMesh || !m || !g?.attributes?.position || obj.isBatchedMesh ||
            m.wireframe || m.stencilWrite || m.depthTest === false) {
          partial = true;
          continue;
        }
        if (m.visible === false || obj.layers && !obj.layers.test(camera.layers)) continue;
        // Transparent materials normally still write depth. A faded draw
        // may affect later layers but cannot supply its own visible detail.
        if (m.transparent && m.opacity === 0) {
          if (m.depthWrite) partial = true;
          continue;
        }
        let cur = obj, linked = false, focal = false, path = 2166136261;
        for (let i = 0; i < 64 && cur && cur !== scene; i++, cur = cur.parent) {
          if (cur.visible === false) break;
          if (cur === camera) linked = true;
          if (cur === hero) focal = true;
          const siblings = cur.parent?.children;
          const slot = siblings && siblings.length <= 4096 ? siblings.indexOf(cur) : -1;
          if (slot < 0) { partial = true; path = mix(path, obj.id); }
          else path = mix(path, slot + 1);
        }
        if (cur !== scene) continue;
        const pos = g.attributes.position, idx = g.index;
        const count = (idx || pos).count;
        const first = Math.max(0, g.drawRange?.start ?? 0, group?.start ?? 0);
        const end = Math.min(count, (g.drawRange?.start ?? 0) + (g.drawRange?.count ?? Infinity),
          (group?.start ?? 0) + (group?.count ?? Infinity));
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(end) || !(end >= first + 3) ||
            !Number.isSafeInteger(pos.count) || pos.itemSize < 3 || !obj.matrixWorld?.elements) continue;
        const instanceCount = obj.isInstancedMesh ? Math.min(obj.count, obj.instanceMatrix?.count ?? 0) : 1;
        if (!Number.isSafeInteger(instanceCount) || instanceCount < 1) continue;
        const custom = m.isShaderMaterial || m.isNodeMaterial ||
          (m.onBeforeCompile && Object.hasOwn(m, "onBeforeCompile"));
        const layer = m.transparent || m.transmission > 0 || m.depthWrite === false || m.alphaTest > 0;
        if (custom || layer || m.displacementMap || m.clippingPlanes?.length || obj.morphTexture ||
            m.polygonOffset || m.depthFunc !== undefined && m.depthFunc !== 3) partial = true;
        const cues = [];
        if (linked) cues.push("camera-linked");
        if (focal) cues.push("focal");
        if (obj.isInstancedMesh) cues.push("instance");
        if (custom) cues.push("custom-shader");
        if (m.map?.isTexture || m.roughnessMap?.isTexture || m.metalnessMap?.isTexture) cues.push("mapped");
        if (m.normalMap?.isTexture || m.bumpMap?.isTexture || m.displacementMap?.isTexture) cues.push("relief");
        if (m.vertexColors && g.attributes.color || custom && (g.attributes.tint || g.attributes.color)) cues.push("vertex-color");
        if (obj.isSkinnedMesh) cues.push("skinning");
        if (g.morphAttributes?.position?.length) cues.push("morph");
        if (g.attributes.joint || g.attributes.skinIndex) cues.push("joint-attribute");
        try {
          const registry = globalThis[Symbol.for("pressmake.surfaceSourceRegistry")];
          if (registry?.verifiedModel?.(g) || registry?.get?.(obj)) cues.push("surface-source");
        } catch {}
        const moving = obj.isSkinnedMesh || g.morphAttributes?.position?.length;
        const matrix = camera.matrixWorldInverse.clone().multiply(obj.matrixWorld);
        items.push({obj,g,pos,idx,m,cues,linked,focal,instanceCount,moving,matrix,first,end,
          layer: Boolean(layer), path: mix(mix(path, count), first)});
      }
    }
    if (!items.length) return null;

    // Respect material groups and drawRange. Bound both vertex work and fragment
    // work (many full-screen triangles can cost more than a large offscreen mesh).
    // Process camera children early, then near and small draws before large batches.
    const cost = item => (item.end - item.first) * item.instanceCount;
    items.sort((a,b) => Number(cost(a)>1200000) - Number(cost(b)>1200000) ||
      Number(b.linked) - Number(a.linked) || Number(a.layer) - Number(b.layer) ||
      cost(a) - cost(b) || Math.abs(a.matrix.elements[14]) - Math.abs(b.matrix.elements[14]));
    const buffer = () => ({z:new Float32Array(n).fill(Infinity), cut:new Uint8Array(n),
      owner:new Int32Array(n).fill(-1), face:new Int32Array(n)});
    const solid = buffer(), overlay = buffer(), back = buffer(), draws = [];
    let verticesLeft = 1200000, fragmentsLeft = 4000000, poseLeft = 60000;
    const point3 = () => ({x:0,y:0,z:0,u:0,v:0,t:0});
    const a = point3(), b = point3(), c = point3(), d = point3(), e = point3();
    const project = p => {
      const scale = perspective ? 1 / p.z : 1;
      p.u = p.x * sx * scale + ox;
      p.v = p.y * sy * scale + oy;
      p.t = perspective ? scale : p.z;
    };
    const cut = (p,q,r) => {
      const t = (near - p.z) / (q.z - p.z);
      r.x = p.x + t * (q.x - p.x); r.y = p.y + t * (q.y - p.y); r.z = near;
      project(r);
    };
    let target, side, draw, clipped;
    const raster = (p,q,r,face) => {
      const x0 = Math.max(0, Math.ceil(Math.min(p.u,q.u,r.u) - .5));
      const x1 = Math.min(w-1, Math.floor(Math.max(p.u,q.u,r.u) - .5));
      if (x0 > x1) return;
      const y0 = Math.max(0, Math.ceil(Math.min(p.v,q.v,r.v) - .5));
      const y1 = Math.min(h-1, Math.floor(Math.max(p.v,q.v,r.v) - .5));
      if (y0 > y1) return;
      const ux = q.u-p.u, uy = q.v-p.v, vx = r.u-p.u, vy = r.v-p.v;
      const det = ux*vy - uy*vx;
      if (!det || side === 0 && det > 0 || side === 1 && det < 0) return;
      fragmentsLeft -= (x1 - x0 + 1) * (y1 - y0 + 1);
      if (fragmentsLeft < 0) return;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const dx = x+.5-p.u, dy = y+.5-p.v;
          const s = (dx*vy - dy*vx)/det, t = (ux*dy - uy*dx)/det;
          if (s < 0 || t < 0 || s+t > 1) continue;
          const value = p.t + s*(q.t-p.t) + t*(r.t-p.t);
          const depth = perspective ? 1/value : value, cell = y*w+x;
          if (!(depth > 0 && depth <= far)) continue;
          if (depth < target.z[cell]) {
            if (target === solid) {
              back.z[cell] = target.z[cell];
              back.owner[cell] = target.owner[cell];
              back.face[cell] = target.face[cell];
            }
            target.z[cell] = depth;
            target.owner[cell] = draw;
            target.face[cell] = face;
            target.cut[cell] = clipped ? 1 : 0;
          } else if (target === solid && depth < back.z[cell]) {
            back.z[cell] = depth; back.owner[cell] = draw; back.face[cell] = face;
          }
        }
      }
    };
    const clip = (p,q,r,face) => {
      // Rotate cyclically so p is the only vertex on its side of the near plane.
      cut(p,q,d); cut(p,r,e);
      if (p.z >= near) raster(p,d,e,face);
      else { raster(d,q,r,face); raster(d,r,e,face); }
    };
    const tempMatrix = camera.matrixWorldInverse.clone();
    const scratch = camera.position.clone();
    let mv, pos, idx, source, pose;
    const vertex = (offset, p) => {
      const i = idx ? idx.getX(offset) : offset;
      let x,y,z;
      if (pose) {
        pose.getVertexPosition(i, scratch);
        x = scratch.x; y = scratch.y; z = scratch.z;
      } else if (source) {
        x = source[i*3]; y = source[i*3+1]; z = source[i*3+2];
      } else {
        x = pos.getX(i); y = pos.getY(i); z = pos.getZ(i);
      }
      p.x = x*mv[0] + y*mv[4] + z*mv[8] + mv[12];
      p.y = x*mv[1] + y*mv[5] + z*mv[9] + mv[13];
      p.z = -(x*mv[2] + y*mv[6] + z*mv[10] + mv[14]);
      if (p.z >= near) project(p);
    };
    for (const item of items) {
      const {obj, m, first, end, instanceCount} = item;
      pos = item.pos; idx = item.idx;
      source = !pos.normalized && !pos.isFloat16BufferAttribute && pos.itemSize === 3 && !pos.isInterleavedBufferAttribute ? pos.array : null;
      target = item.layer ? overlay : solid;
      for (let instance = 0; instance < instanceCount; ++instance) {
        if (verticesLeft < 3 || fragmentsLeft < 0 || draws.length >= 4096) { partial = true; break; }
        const matrix = obj.isInstancedMesh ? item.matrix.clone().multiply(
          tempMatrix.fromArray(obj.instanceMatrix.array, instance*16)) : item.matrix;
        mv = matrix.elements;
        side = m.side ?? 0;
        if (side !== 2 && matrix.determinant() < 0) side = 1-side;
        pose = item.moving && typeof obj.getVertexPosition === "function" ? obj : null;
        if (item.moving && !pose) { partial = true; continue; }
        const stop = Math.min(end, first + verticesLeft, first + (pose ? poseLeft : Infinity));
        if (stop < end) partial = true;
        if (stop < first + 3) break;
        verticesLeft -= stop-first;
        if (pose) poseLeft -= stop-first;
        draw = draws.length;
        draws.push({item, path: mix(item.path,instance)});
        for (let i = first; i+2 < stop && fragmentsLeft >= 0; i+=3) {
          vertex(i,a); vertex(i+1,b); vertex(i+2,c);
          if (a.z < near && b.z < near && c.z < near || a.z > far && b.z > far && c.z > far) continue;
          const mask = (a.z >= near ? 1:0) | (b.z >= near ? 2:0) | (c.z >= near ? 4:0);
          clipped = mask !== 7;
          if (mask === 7) raster(a,b,c,i);
          else if (mask) {
            if (mask === 1 || mask === 6) clip(a,b,c,i);
            if (mask === 2 || mask === 5) clip(b,c,a,i);
            if (mask === 4 || mask === 3) clip(c,a,b,i);
          }
        }
      }
    }
    if (fragmentsLeft < 0) partial = true;
    // Alpha, procedural discard, modified clip coordinates and material-specific
    // depth writes cannot be inferred exactly. Never erase solid samples with a
    // translucent layer. Mark affected crops, showing that layer alone over empty cells.
    const active = new Set(), layered = new Uint8Array(n);
    for (let i=0;i<n;i++) {
      if (overlay.owner[i] >= 0 && overlay.z[i] <= solid.z[i]) {
        layered[i] = 1;
        if (solid.owner[i] < 0) {
          solid.owner[i] = overlay.owner[i]; solid.face[i] = overlay.face[i]; solid.z[i] = overlay.z[i];
          solid.cut[i] = overlay.cut[i];
        }
      }
      if (solid.owner[i] >= 0 && draws[solid.owner[i]].item.m.colorWrite !== false) active.add(solid.owner[i]);
      else solid.owner[i] = -1;
    }
    if (!active.size) return null;
    ${SEGMENT_VISIBLE}
    ${SUMMARIZE_VISIBLE}
  } catch { return null; }
})`;
