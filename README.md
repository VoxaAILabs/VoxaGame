<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/voxagame-lockup-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/voxagame-lockup-light.svg" />
  <img alt="VOXAGAME" src="./docs/assets/readme/voxagame-lockup-dark.svg" width="280" />
</picture>

<p><strong>Describe your game. Shape it as you play.</strong><br />
Open-source, local-first AI studio for creating playable 3D and 2D games.</p>

<p>
  <a href="https://play.bigsmart.cc/create?play=pixel-dash&amp;lang=en-US"><strong>Play a demo ↗</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/VoxaAILabs/VoxaGame/releases/download/v0.3.13/VoxaGame-0.3.13-mac-arm64.dmg">Download for Mac (Apple Silicon) — DMG v0.3.13</a> &nbsp;·&nbsp;
  <a href="https://voxa3d.ai/voxagame/"><strong>Website ↗</strong></a>
</p>

<p>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-2ea44f?style=flat-square" alt="Apache-2.0 License" /></a>
  <img src="https://img.shields.io/badge/Three.js-3D-111827?style=flat-square" alt="Three.js 3D" />
  <img src="https://img.shields.io/badge/Phaser-2D-0284c7?style=flat-square" alt="Phaser 2D" />
  <img src="https://img.shields.io/badge/Godot-4-478cbf?style=flat-square" alt="Godot 4" />
  <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme"><img src="https://img.shields.io/badge/3D_Assets-Voxa3D-111827?style=flat-square" alt="3D Assets - Voxa3D" /></a>
</p>

<p><strong>English</strong> &nbsp;·&nbsp; <a href="./README.zh-CN.md">简体中文</a> &nbsp;·&nbsp; <a href="./README.ja.md">日本語</a> &nbsp;&nbsp;|&nbsp;&nbsp; <a href="#live-studio-workbench">Workbench</a> &nbsp;·&nbsp; <a href="#flagship-templates">Templates</a> &nbsp;·&nbsp; <a href="#core-experience">Highlights</a> &nbsp;·&nbsp; <a href="#architecture">Architecture</a> &nbsp;·&nbsp; <a href="#quick-start">Quick Start</a></p>

<img src="./docs/assets/readme/hero-home-en.webp" alt="VoxaGame macOS Desktop Studio — live animated Home showcasing Citrus Circuit and flagship 3D worlds" width="100%" />

</div>

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>Local-First &amp; Bring Your Own AI</strong><br />
      <sub>Projects stay as real editable folders on your machine. Connect Codex CLI, Claude Code, Antigravity (ACP), BYOK API keys, Ollama/LM Studio, or the 16-tool local MCP server.</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>Multi-Engine 3D &amp; 2D Studio</strong><br />
      <sub>Routes ideas across Three.js 3D, Phaser 2D, and optional Godot 4 — with built-in 50K/100K GLB optimization, Draco, <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme">Voxa3D</a> auto-rigging &amp; animation, ElevenLabs audio, and painted 9-slice UI.</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>Isolated Build &amp; Auto-Playtest Guard</strong><br />
      <sub>Every AI edit builds in an isolated copy and runs automated desktop + simulated phone playtests before promoting a verified revision with instant A/B compare and rollback.</sub>
    </td>
  </tr>
</table>

---

## Live Studio Workbench

<p align="center">
  <img src="./docs/assets/readme/workbench-en.webp" alt="Basalt Cove running live in the VoxaGame macOS Workbench with a verified v2 AI revision and live tuning controls" width="100%" />
</p>

<p align="center"><em>Describe a physics or lighting change, verify it automatically on desktop and touch, then tune the feel live on stage.</em></p>

<table>
  <tr>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-basalt-cove.webp" alt="Basalt Cove — real-time WebGPU photoreal coastal 4x4 off-roading captured live in VoxaGame" width="100%" /><br />
      <strong>Basalt Cove</strong><br />
      <sub><code>WebGPU 3D · Photoreal Coastal Off-Roading</code></sub>
    </td>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-citrus-circuit.webp" alt="Citrus Circuit — golden-hour Amalfi kart drift sparks and Super Boost flames captured live in VoxaGame" width="100%" /><br />
      <strong>Citrus Circuit</strong><br />
      <sub><code>Three.js 3D · Golden-Hour Kart Racing</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-breakwater-ops.webp" alt="Operation Breakwater — 3v3 Team Battle coastal tactical FPS firefight captured live in VoxaGame" width="100%" /><br />
      <strong>Operation Breakwater</strong><br />
      <sub><code>Three.js 3D · 3v3 Team Battle Tactical FPS</code></sub>
    </td>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-brasswind-skyport.webp" alt="Brasswind Skyport — steampunk floating skyport wing-bike ramp glide and elevated sky-train captured live in VoxaGame" width="100%" /><br />
      <strong>Brasswind Skyport</strong><br />
      <sub><code>Three.js 3D · Floating Skyport — Bike, Train &amp; Skyship</code></sub>
    </td>
  </tr>
</table>

<p align="center"><em>100% real-time in-engine WebGL &amp; WebGPU 3D gameplay captured live from VoxaGame — zero pre-rendered trailers.</em></p>

---

## Flagship Templates

Play and remix 10 Three.js 3D worlds and 2 Phaser 2D games out of the box in the desktop app — or start from a blank project or Godot 4 template.

<table>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-citrus-circuit.webp" alt="Citrus Circuit" width="100%" /><br />
      <strong>Citrus Circuit</strong><br />
      <sub><code>Three.js 3D · Kart Racing</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-basalt-cove.webp" alt="Basalt Cove" width="100%" /><br />
      <strong>Basalt Cove</strong><br />
      <sub><code>Three.js 3D · Coastal Off-Roading</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-breakwater-ops.webp" alt="Operation Breakwater" width="100%" /><br />
      <strong>Operation Breakwater</strong><br />
      <sub><code>Three.js 3D · 3D Tactical FPS</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-open-world-racing.webp" alt="Open-World Racing" width="100%" /><br />
      <strong>Open-World Racing</strong><br />
      <sub><code>Three.js 3D · Street Racing &amp; Free Roam</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-runespire-vale.webp" alt="Aegis of Glory" width="100%" /><br />
      <strong>Aegis of Glory</strong><br />
      <sub><code>Three.js 3D · 5v5 3D Arena</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-unbound-nightline.webp" alt="UNBOUND // NIGHTLINE" width="100%" /><br />
      <strong>UNBOUND // NIGHTLINE</strong><br />
      <sub><code>Three.js 3D · Neon Street Racing</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-brasswind-skyport.webp" alt="Brasswind Skyport" width="100%" /><br />
      <strong>Brasswind Skyport</strong><br />
      <sub><code>Three.js 3D · Skyport Exploration</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-atelier-chronometer.webp" alt="Atelier Chronometer" width="100%" /><br />
      <strong>Atelier Chronometer</strong><br />
      <sub><code>Three.js 3D · Clockwork Sculpture</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-alpine-drift.webp" alt="Alpine Drift" width="100%" /><br />
      <strong>Alpine Drift</strong><br />
      <sub><code>Three.js 3D · Alpine Ski Action</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/media/tpl-reedlight-post.webp" alt="Reedlight Post" width="100%" /><br />
      <strong>Reedlight Post</strong><br />
      <sub><code>Three.js 3D · Cozy River Ferry</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-pixel-dash.webp" alt="Pixel Dash" width="100%" /><br />
      <a href="https://play.bigsmart.cc/create?play=pixel-dash&amp;lang=en-US"><strong>Pixel Dash ↗</strong></a><br />
      <sub><code>Phaser 2D · 3C Rooftop Platformer</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-gate-rush.webp" alt="Gatefront Legion" width="100%" /><br />
      <strong>Gatefront Legion</strong><br />
      <sub><code>Phaser 2D · 9:16 Legion Campaign</code></sub>
    </td>
  </tr>
</table>

---

## Core Experience

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-home-en.webp" alt="VoxaGame Light Mode Home showcasing Basalt Cove and flagship 3D templates" width="100%" /><br />
      <strong>Start with a world or a single sentence</strong><br />
      <sub>Jump into any flagship world in Dark or Light mode, attach a reference image, or resume your latest project with one click.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-3d-en.webp" alt="Built-in 3D Pipeline &amp; Voxa3D Auto-Rigging Studio showing a genuine Voxa3D 2K PBR Armored Expedition Pilot in T-Pose" width="100%" /><br />
      <strong>Built-in 3D Pipeline &amp; <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme">Voxa3D</a> Auto-Rigging</strong><br />
      <sub>Image-to-3D 100K PBR meshes, 2K textures &amp; Draco, T-Pose auto-rigging &amp; animation via <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme"><strong>Voxa3D</strong></a>, plus CC0 ambientCG PBR &amp; HDRI.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-tuning-en.webp" alt="Live Feel &amp; Physics Tuning Studio alongside real-time 3D Brasswind Skyport gameplay and Claude Sonnet 4.6 creation stream" width="100%" /><br />
      <strong>Live Feel &amp; Physics Tuning · AI Co-Creation</strong><br />
      <sub>Dial speed, handling, thrust, and atmosphere sliders beside live 3D gameplay, iterate with AI, and save verified versions.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-share-en.webp" alt="Desktop VoxaGame Studio paired with Scan to Play LAN QR and live 60fps mobile-touch 3D gameplay on iPhone" width="100%" /><br />
      <strong>Multi-Engine Routing &amp; Instant Mobile QR Playtest</strong><br />
      <sub>Auto-routes Three.js 3D, Phaser 2D, and Godot 4 — scan the LAN QR to playtest live touch-portrait 3D builds on your phone in seconds.</sub>
    </td>
  </tr>
</table>

---

## Architecture

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/architecture-en-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/architecture-en-light.webp" />
    <img src="./docs/assets/readme/architecture-en-dark.webp" alt="VoxaGame Architecture — Local-First Multi-Engine AI Game Studio" width="100%" />
  </picture>
</p>

| Layer | Capability |
| :--- | :--- |
| **Creation & Routing** | One-sentence prompt routing across **Three.js 3D**, **Phaser 2D**, and optional **Godot 4** plugins with live progressive preview. |
| **3D & Material Pipeline** | Built-in 50K/100K GLB optimization, 2K textures, Draco compression, **[Voxa3D](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme)** auto-rigging/motion, and CC0 **ambientCG** PBR/HDRI. |
| **Audio, VFX & Diegetic UI** | **ElevenLabs** SFX/BGM, **Gemini TTS**, offline synth, WebGL VFX preview, and dual-track painted **9-Slice** in-game UI. |
| **Safe Verification** | Every AI edit builds in an isolated copy and runs automated desktop + simulated phone playtests before promoting a revision. |
| **Bring Your Own AI** | Local-first projects with Codex CLI, Claude Code, Antigravity (ACP), BYOK API keys, Ollama/LM Studio, and a 16-tool local MCP server. |
| **Publish & Export** | One-click phone LAN QR playtest, web hosting (Cloudflare / GitHub Pages / S3), offline HTML, itch.io ZIP, mini-game scaffolds & playable ads. |

> Deep-dive docs: [Architecture](./docs/ARCHITECTURE-MVP.md) · [Release & Signing](./docs/RELEASE-SIGNING.md) · [Contributing](./CONTRIBUTING.md)

---

## Quick Start

The prebuilt installer supports Apple silicon Macs ([all releases](https://github.com/VoxaAILabs/VoxaGame/releases)). For Windows and Intel Macs, run from source below.

Requires **Node.js 22.19+**, **pnpm 10.x**, and a local Chromium-based browser for automated playtests.

```bash
git clone https://github.com/VoxaAILabs/VoxaGame.git
cd VoxaGame
pnpm install
pnpm build
pnpm --dir apps/desktop start
```

- **Live UI dev mode**: run `pnpm dev:ui` to launch the desktop app with workbench hot-rebuild.
- **Language & theme switch**: switch seamlessly between **English** / **Simplified Chinese** and **Dark** / **Light** themes inside **Settings** anytime.
- **Optional extensions**: connect **[Voxa3D](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme)** (Image-to-3D generation, T-Pose auto-rigging & animation — get an API key at [voxa3d.ai](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme)), **ElevenLabs** (SFX/BGM), **Gemini TTS**, **Godot 4** plugin, or external agents via **Settings → External Agent (MCP)** and `node cli/dist/index.js --help`.

---

## Voxa AI Labs Ecosystem

<p align="center">
  <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/voxa3d-banner-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/voxa3d-banner-light.svg" />
      <img alt="Voxa3D — AI 3D Model Generator · Auto-Rig &amp; Animation" src="./docs/assets/readme/voxa3d-banner-light.svg" width="640" />
    </picture>
  </a>
</p>

| **[VoxaGame Website ↗](https://voxa3d.ai/voxagame/)** | **[Voxa3D ↗](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme)** |
| :--- | :--- |
| Open-source local-first AI studio for playable 2D & 3D games. | Production AI 3D model generator, T-Pose auto-rigging & motion with native VoxaGame MCP & API integration. |

---

## License

Licensed under the [Apache License, Version 2.0](./LICENSE). See [NOTICE](./NOTICE) for attribution details.
