/** The main Rapier trimesh and the wrapped strips share a regular height grid. */
export function indexTerrainFacets(shape, {nx, nz, step, x0, z0}) {
  const positions = shape.vertices, indices = shape.indices;
  if (positions.length !== nx * nz * 3) return null;
  const heights = new Float32Array(nx * nz), cells = new Uint32Array(nx * nz);
  for (let vertex = 0; vertex < cells.length; vertex++) {
    const i = Math.round((positions[vertex * 3] - x0) / step);
    const j = Math.round((positions[vertex * 3 + 2] - z0) / step);
    if (i < 0 || i >= nx || j < 0 || j >= nz) return null;
    cells[vertex] = j * nx + i;
    heights[cells[vertex]] = positions[vertex * 3 + 1];
  }
  const normals = new Float32Array(nx * nz * 3);
  function normalOffset(cell) {
    const k = cell * 3;
    if (normals[k + 1] !== 0) return k;
    const i = cell % nx, j = Math.floor(cell / nx);
    const left = i === 0 ? nx - 2 : i - 1, right = i === nx - 1 ? 1 : i + 1;
    const down = Math.max(0, j - 1), up = Math.min(nz - 1, j + 1);
    const dx = (heights[j * nx + right] - heights[j * nx + left]) / (2 * step);
    const dz = (heights[up * nx + i] - heights[down * nx + i]) / ((up - down) * step);
    const length = Math.hypot(dx, 1, dz);
    normals[k] = -dx / length;
    normals[k + 1] = 1 / length;
    normals[k + 2] = -dz / length;
    return k;
  }
  const makeTable = (positions, indices, cellOf) => ({
    P: positions, N: normals, indices, normalOffset: (vertex) => normalOffset(cellOf(vertex)),
  });
  return {heights, makeTable, main: makeTable(positions, indices, (vertex) => cells[vertex])};
}
