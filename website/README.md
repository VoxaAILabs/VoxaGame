# VoxaGame Official Website (`website/`)

Standalone, zero-dependency static website for **VoxaGame** — featuring a dual-demo playable 3D hero (defaulting to **Runespire Vale**, a 5v5 dark-fantasy 3D MOBA with instant auto-battle & zero-latency player takeover, with an on-demand lazy-loaded toggle to **Unbound Nightline** 3D neon street racing with four real-time scene presets), the six flagship playable worlds, open-source quick start, and a dedicated technical `developers.html`.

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

- `website/game/runespire/`: Offline self-contained static browser build of `packages/engines/three-3d/templates/runespire-vale` (`three@0.180.0`) with website embed mode (skips lobby directly into active midlane 5v5 AI combat + seamless takeover on keyboard, canvas click, or mobile thumbstick/skill wheel).
- `website/game/nightline/`: Lazy-loaded compiled static browser build of `packages/engines/three-3d/templates/unbound-nightline` (`three@0.180.0`) with website embed mode, four real-time scene presets (`nightline`, `sunset`, `snow`, `sparks`), 1K HDRI (`1.5 MB`), and 768px asphalt PBR textures (`400 KB`) — loaded only when switched to `Unbound Nightline`.
- `website/assets/hero/`: Real Chromium captures (`hero-runespire.jpg` + Nightline `.jpg`/`.mp4` clips) for instant first-frame paint and fallback when WebGL2 is unavailable.
- `website/assets/covers/` & `website/assets/images/`: Official captures copied from `docs/assets/readme/`.
