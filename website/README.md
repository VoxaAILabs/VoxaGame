# VoxaGame Official Website (`website/`)

Standalone, zero-dependency static website. The homepage embeds **Runespire Vale** and **Unbound Nightline**. The racing demo switches between four fixed scenes. Copy scene link opens the selected preset for a friend. It carries only the demo, preset and language. The new-game link opens a separate creation page without passing any text, project or preset. **Pixel Dash** opens the browser studio for play and editing.

## Local Preview

Because the playable 3D hero loads ES modules, `.glb` meshes, and `.hdr` lighting over HTTP, serve the `website/` folder with any local static server (do not open via `file://`):

```bash
python3 -m http.server 4180 --directory website
# or, from inside an extracted preview zip:
python3 -m http.server 4180
```

Then open <http://localhost:4180>.

## Release handoff

1. Publish the web studio **before** exposing the new homepage or README links. Verify that `https://play.bigsmart.cc/create?play=pixel-dash` opens the playable Pixel Dash project and supports editing the jump in a fresh session. Test both `&lang=zh-CN` and `&lang=en-US`. The Japanese README uses the English studio.
2. From the repository root, use Node 22 to check the public release. After a new stable build is **published**, refresh the pinned URLs and review the diff.

   ```sh
   node scripts/sync-website-release.mjs --check
   node scripts/sync-website-release.mjs --write
   ```

   The script reads the GitHub release, checks the uploaded Apple silicon DMG and its HTTP response size, then updates the three READMEs and `website/config.js` in write mode. If verification fails, keep the last verified links and check [GitHub Releases](https://github.com/VoxaAILabs/VoxaGame/releases). Review platform copy when additional installers appear. Visitors make no release API requests. Static HTML falls back to GitHub Releases if the configuration is missing.
3. Check the deployed `game/nightline/`, `game/runespire/` and `assets/` against the same commit. Verify content types and file contents. A fallback page can return HTTP 200 for a missing image such as `assets/covers/breakwater-ops.webp`. For a different baseline, stage the complete site with its matching assets and both game bundles. For a matching baseline, replace just `index.html`, `developers.html`, `config.js`, `app.js` and `styles.css` together under `/voxagame/`. Keep the script and READMEs in the repository. Refresh changed cache entries, including any versioned URLs. Later version-only updates need only `config.js`.
4. Check the homepage in English and Chinese (`?lang=en-US`, `?lang=zh-CN`), both Mac links, both footer versions and `?demo=nightline` on desktop and mobile. Confirm the four presets and Undo still apply to Unbound Nightline. Open a copied scene link in a fresh browser session and confirm the same scene is selected.

## Static Asset Sources

- `website/game/runespire/`: Offline self-contained static browser build of `packages/engines/three-3d/templates/runespire-vale` (`three@0.180.0`) with website embed mode (skips lobby directly into active midlane 5v5 AI combat + seamless takeover on keyboard, canvas click, or mobile thumbstick/skill wheel).
- `website/game/nightline/`: Lazy-loaded compiled static browser build of `packages/engines/three-3d/templates/unbound-nightline` (`three@0.180.0`) with website embed mode, four real-time scene presets (`nightline`, `sunset`, `snow`, `sparks`), 1K HDRI (`1.5 MB`), and 768px asphalt PBR textures (`400 KB`) — loaded only when switched to `Unbound Nightline`.
- `website/assets/hero/`: Real Chromium captures (`hero-runespire.jpg` + Nightline `.jpg`/`.mp4` clips) for instant first-frame paint and fallback when WebGL2 is unavailable.
- `website/assets/covers/` & `website/assets/images/`: Official captures copied from `docs/assets/readme/`.
