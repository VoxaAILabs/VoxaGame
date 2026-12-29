# Reedlight Post crew

Run the art build from the repository root. The tested tools are Blender 5.3.0
with its bundled NumPy, cwebp on PATH, and gltfpack 1.3.0. The following
installs the compressor in a temporary directory. All geometry and maps come
from the seeded generator. Players only need the tracked game files.

```sh
art_tools=$(mktemp -d)
npm install --prefix "$art_tools" --no-audit --no-fund gltfpack@1.3.0
PATH="$art_tools/node_modules/.bin:$PATH" /Applications/Blender.app/Contents/MacOS/Blender \
  -b --factory-startup -t 10 --python-exit-code 1 -P scripts/reedlight-post/ferry.py
pnpm exec vitest run packages/engines/three-3d/src/reedlight-post.test.ts
```

The script writes the Meshopt GLB and three WebP textures to the template's
assets/models folder and updates the capybara slot hash. Cycles bakes facial
occlusion on the assembled head without the cap, the letter or the
articulated ears so the two ear positions share the same shading. The red
channel of shade.webp holds occlusion and green holds roughness. Bristle
supplies tangent normals and honey
modulates the underlying vertex tint. The surface and grooming helpers are
adapted from scripts/citrus-circuit/paddock.py.

Coordinates use metres with Y up. The nose faces negative Z in model space.
The captain faces the stern when rowing. Keep the eye, ear and head pivots
intact. Mitt curls around the local X axis through its origin. Both grips
use copies of this mesh on their oar frames. Only the blades feather. The
sleeves deform between shoulder and palm independently of the grip.

The Web instant preview uses the same scene and pose interpolation. Its Vite
plugin expands Meshopt at build time because the Create portal does not
permit WebAssembly compilation. The lazy river chunk contains the gzipped
GLB and the three WebP maps. The sealed game retains the original Meshopt
payload and loads its textures from local asset paths.

After changing shipped bytes, follow scripts/web-studio/official-templates.md
to refresh the official version and digest and exercise both feed profiles.
