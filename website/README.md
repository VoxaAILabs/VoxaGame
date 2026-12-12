# VoxaGame Official Website (`website/`)

Standalone, zero-dependency static website for **VoxaGame** — featuring a directly playable 3D hero (`UNBOUND // NIGHTLINE`) with four real-time scene presets, real gameplay video fallback for mobile/low-end devices, the six flagship playable worlds, open-source quick start, and a dedicated technical `developers.html`.

## Local Preview

Because the playable 3D hero loads ES modules, `.glb` meshes, and `.hdr` lighting over HTTP, serve the `website/` folder with any local static server (do not open via `file://`):

```bash
python3 -m http.server 4180 --directory website
# or, from inside an extracted preview zip:
python3 -m http.server 4180
```

Then open <http://localhost:4180>.

## Plugging in Signed Installer URLs

When signed `.dmg` and `.exe` builds are published, fill in `downloads.*.directUrl` inside `website/config.js`. When empty, the download section honestly displays that installers are coming soon alongside the GitHub repository and source launch commands.

## Static Asset Sources

- `website/game/nightline/`: Compiled static browser build of `packages/engines/three-3d/templates/unbound-nightline` with website embed mode, four real-time scene presets (`nightline`, `sunset`, `snow`, `sparks`), 1K HDRI (`1.5 MB`), and 768px asphalt PBR textures (`400 KB`) — total game bundle `4.6 MB`.
- `website/assets/hero/`: Real Chromium captures (`.jpg` posters & `.mp4` looping gameplay clips) recorded directly from `website/game/nightline/` for instant first-frame paint and mobile/low-end fallback.
- `website/assets/covers/` & `website/assets/images/`: Official captures copied from `docs/assets/readme/`.
