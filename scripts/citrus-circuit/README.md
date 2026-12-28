# Citrus Circuit art build

Run from the repository root. The baked game payload is tracked under
`packages/engines/three-3d/templates/citrus-circuit/assets/`. The tools below
are only required to regenerate it. The sources generate all geometry and maps
from seed data. No reference image or remote service is used by the build.

The tested macOS toolchain uses Blender 5.3.0, cwebp on PATH, Node, and uv.
Blender uses its bundled NumPy. The independent coast map generator uses
Pillow and NumPy.

```sh
art_tools=$(mktemp -d)
npm install --prefix "$art_tools" --no-audit --no-fund gltfpack@1.3.0
PATH="$art_tools/node_modules/.bin:$PATH" /Applications/Blender.app/Contents/MacOS/Blender \
  -b --factory-startup -t 10 --python-exit-code 1 -P scripts/citrus-circuit/paddock.py
uv run --no-project --with pillow==13.0.0 --with numpy==2.5.5 python scripts/citrus-circuit/coast.py
```

The skin UV seam is behind the head. Cycles bakes the assembled raccoon's
occlusion into the red channel of occlusion.webp. A seeded height field
produces the roughness in green, the tangent normal in nap.webp and the
neutral fibre modulation in roan.webp. The colour pattern comes from the
mesh tint. Guard hairs use skin normals. The natural lighting and reflections
come from the game at runtime.

Preserve the names and pivots when editing the GLB. The numbers 0 through 3
index raccoon, rabbit, fox and Shiba. Pelt, Tail and Helm are the pivot meshes.
Enamel, Intake and Fasteners are shared. Keep the cowl profile in sync with
createRacingDecals in view.ts. The scene applies its materials after decoding
the Meshopt payload through the bundled Three.js decoder. The chassis frame,
wheel assemblies, scarf streamers, lamps and exhaust systems are procedural.
The two coast textures drive triplanar rock, wall relief and leaf cutouts.

Use the actual template build to review material response, silhouettes, contact
and animation. An unlit GLB viewer omits the game materials and rig.
