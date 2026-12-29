<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/voxagame-lockup-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/voxagame-lockup-light.svg" />
  <img alt="VOXAGAME" src="./docs/assets/readme/voxagame-lockup-dark.svg" width="280" />
</picture>

<p><strong>把想法做成游戏，边玩边改。</strong><br />
开源、本地优先的 AI 3D 与 2D 可玩游戏创作工作室。</p>

<p>
  <a href="https://play.bigsmart.cc/create?play=pixel-dash&amp;lang=zh-CN"><strong>在线试玩 ↗</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/VoxaAILabs/VoxaGame/releases/download/v0.3.10/VoxaGame-0.3.10-mac-arm64.dmg">下载 Mac 版（Apple 芯片） DMG v0.3.10</a> &nbsp;·&nbsp;
  <a href="https://voxa3d.ai/voxagame/?lang=zh-CN"><strong>官网 ↗</strong></a>
</p>

<p>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-2ea44f?style=flat-square" alt="Apache-2.0 协议" /></a>
  <img src="https://img.shields.io/badge/Three.js-3D-111827?style=flat-square" alt="Three.js 3D" />
  <img src="https://img.shields.io/badge/Phaser-2D-0284c7?style=flat-square" alt="Phaser 2D" />
  <img src="https://img.shields.io/badge/Godot-4-478cbf?style=flat-square" alt="Godot 4" />
  <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme"><img src="https://img.shields.io/badge/3D_Assets-Voxa3D-111827?style=flat-square" alt="3D 资产 - Voxa3D" /></a>
</p>

<p><a href="./README.md">English</a> &nbsp;·&nbsp; <strong>简体中文</strong> &nbsp;·&nbsp; <a href="./README.ja.md">日本語</a> &nbsp;&nbsp;|&nbsp;&nbsp; <a href="#实时创作工作台">工作台</a> &nbsp;·&nbsp; <a href="#旗舰模板画廊">旗舰模板</a> &nbsp;·&nbsp; <a href="#核心体验">核心体验</a> &nbsp;·&nbsp; <a href="#工程架构">工程架构</a> &nbsp;·&nbsp; <a href="#快速开始">快速开始</a></p>

<img src="./docs/assets/readme/hero-home-zh.webp" alt="VoxaGame macOS 桌面创作工作室 — 实时动态首页展示《橘风冲线》与旗舰 3D 游戏世界" width="100%" />

</div>

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>本机优先 + 自带 AI</strong><br />
      <sub>项目始终以真实可编辑目录保留在你电脑上。支持直连 Codex CLI、Claude Code、Antigravity（ACP）、自有 API Key、Ollama/LM Studio 与 16 项本地 MCP 工具。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>多引擎 3D &amp; 2D 创作工坊</strong><br />
      <sub>自然语言自动路由至 Three.js 3D、Phaser 2D 与可选 Godot 4；内置 5 万/10 万面 GLB 优化、Draco、<a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme">Voxa3D</a> 自动绑骨动画、ElevenLabs 音频与彩绘 9-Slice 游戏 UI。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>隔离构建 + 双端自动试玩守卫</strong><br />
      <sub>每次 AI 修改都在独立副本完成构建，并通过桌面与模拟手机双视口自动试玩验收后才升级版本，随时支持 A/B 对比与一键回滚。</sub>
    </td>
  </tr>
</table>

---

## 实时创作工作台

<p align="center">
  <img src="./docs/assets/readme/workbench-zh.webp" alt="《玄武岩海湾》在 VoxaGame macOS 工作台实时运行，右侧显示已通过双端验证的 v2 修订与手感滑条" width="100%" />
</p>

<p align="center"><em>一句话提出物理或光影改动，经过桌面与触控双端自动验收后，在舞台实时微调手感。</em></p>

<table>
  <tr>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-basalt-cove.webp" alt="《玄武岩海湾》实机 WebGPU 写实海岸 4x4 越野画面" width="100%" /><br />
      <strong>玄武岩海湾 · Basalt Cove</strong><br />
      <sub><code>WebGPU 3D · 写实海岸越野</code></sub>
    </td>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-citrus-circuit.webp" alt="《橘风冲线》实机黄昏海岸卡丁车漂移火花与强喷尾焰画面" width="100%" /><br />
      <strong>橘风冲线 · Citrus Circuit</strong><br />
      <sub><code>Three.js 3D · 黄昏海岸卡丁车竞速</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-breakwater-ops.webp" alt="《断潮行动》3v3 团队竞技海岸战术射击实机对战画面" width="100%" /><br />
      <strong>断潮行动 · Operation Breakwater</strong><br />
      <sub><code>Three.js 3D · 3v3 团队竞技战术射击</code></sub>
    </td>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-brasswind-skyport.webp" alt="《铜风浮港》蒸汽浮空港翼车滑翔与高架列车实机巡航画面" width="100%" /><br />
      <strong>铜风浮港 · Brasswind Skyport</strong><br />
      <sub><code>Three.js 3D · 浮空港翼车、列车与飞艇</code></sub>
    </td>
  </tr>
</table>

<p align="center"><em>100% 实机 WebGL / WebGPU 引擎内实时 3D 渲染录制——零预渲染宣传片，所见即可玩。</em></p>

---

## 旗舰模板画廊

桌面端内置 10 款 Three.js 3D 游戏与 2 款 Phaser 2D 游戏，开箱即可实机试玩与深度改编；也可从空白项目或 Godot 4 模板起步。

<table>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-citrus-circuit.webp" alt="橘风冲线 · Citrus Circuit" width="100%" /><br />
      <strong>橘风冲线 · Citrus Circuit</strong><br />
      <sub><code>Three.js 3D · 卡丁车竞速</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-basalt-cove.webp" alt="玄武岩海湾 · Basalt Cove" width="100%" /><br />
      <strong>玄武岩海湾 · Basalt Cove</strong><br />
      <sub><code>Three.js 3D · 海岸越野</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-breakwater-ops.webp" alt="断潮行动 · Operation Breakwater" width="100%" /><br />
      <strong>断潮行动 · Operation Breakwater</strong><br />
      <sub><code>Three.js 3D · 3D 战术射击</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-open-world-racing.webp" alt="开放世界赛车 · Open-World Racing" width="100%" /><br />
      <strong>开放世界赛车 · Open-World Racing</strong><br />
      <sub><code>Three.js 3D · 街头竞速与自由漫游</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-runespire-vale.webp" alt="圣符峡谷 · Aegis of Glory" width="100%" /><br />
      <strong>圣符峡谷 · Aegis of Glory</strong><br />
      <sub><code>Three.js 3D · 5v5 峡谷竞技</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-unbound-nightline.webp" alt="午夜赛线 · UNBOUND // NIGHTLINE" width="100%" /><br />
      <strong>午夜赛线 · UNBOUND // NIGHTLINE</strong><br />
      <sub><code>Three.js 3D · 霓虹街头竞速</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-brasswind-skyport.webp" alt="铜风浮港 · Brasswind Skyport" width="100%" /><br />
      <strong>铜风浮港 · Brasswind Skyport</strong><br />
      <sub><code>Three.js 3D · 浮空港探索</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-atelier-chronometer.webp" alt="星晷工坊 · Atelier Chronometer" width="100%" /><br />
      <strong>星晷工坊 · Atelier Chronometer</strong><br />
      <sub><code>Three.js 3D · 精密机械雕塑</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-alpine-drift.webp" alt="极雪御行 · Alpine Drift" width="100%" /><br />
      <strong>极雪御行 · Alpine Drift</strong><br />
      <sub><code>Three.js 3D · 雪山滑雪动作</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/media/tpl-reedlight-post.webp" alt="苇灯邮航 · Reedlight Post" width="100%" /><br />
      <strong>苇灯邮航 · Reedlight Post</strong><br />
      <sub><code>Three.js 3D · 休闲河谷摆渡</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-pixel-dash.webp" alt="像素跃迁 · Pixel Dash" width="100%" /><br />
      <a href="https://play.bigsmart.cc/create?play=pixel-dash&amp;lang=zh-CN"><strong>像素跃迁 · Pixel Dash ↗</strong></a><br />
      <sub><code>Phaser 2D · 横版 3C 跑酷</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-gate-rush.webp" alt="星门战团 · Gatefront Legion" width="100%" /><br />
      <strong>星门战团 · Gatefront Legion</strong><br />
      <sub><code>Phaser 2D · 9:16 战团战役</code></sub>
    </td>
  </tr>
</table>

---

## 核心体验

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-home-zh.webp" alt="VoxaGame 浅色主题首页展示《玄武岩海湾》与旗舰 3D 模板" width="100%" /><br />
      <strong>从一个世界或一句话开始</strong><br />
      <sub>深浅双色主题无缝切换，从首页任选旗舰作品改编，附上参考图从零原创，或一键继续最近项目。</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-3d-zh.webp" alt="内置 3D 资产管线与 Voxa3D 自动绑骨工坊，展示高精 PBR 跑车模型与 T-Pose 自动绑骨入口" width="100%" /><br />
      <strong>内置 3D 资产管线 + <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme">Voxa3D</a> 自动绑骨</strong><br />
      <sub>支持通过 <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme"><strong>Voxa3D</strong></a> 图生 10 万面 PBR 模型、2K 贴图与 Draco 压缩、T-Pose 自动绑骨动画，以及 CC0 ambientCG PBR 与 HDRI。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-audio-zh.webp" alt="实时 WebGL 特效工坊、ElevenLabs AI 音频与双轨叙事 9-Slice 游戏 UI" width="100%" /><br />
      <strong>实时 WebGL 特效工坊 + AI 音效配乐 + 9-Slice 游戏 UI</strong><br />
      <sub>实时 WebGL 粒子与着色器预览、ElevenLabs 音效配乐、离线波形合成与场景内彩绘 9-Slice 界面。</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-share-zh.webp" alt="VoxaGame 桌面创作台、局域网扫码卡片与 iPhone 实机竖屏触控 3D 试玩联动" width="100%" /><br />
      <strong>多引擎自动路由 + 手机扫码秒开真机试玩</strong><br />
      <sub>自动匹配 Three.js 3D / Phaser 2D / Godot 4，同 Wi-Fi 扫码即刻在手机上体验 60fps 触控竖屏 3D 实玩。</sub>
    </td>
  </tr>
</table>

---

## 工程架构

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/architecture-zh-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/architecture-zh-light.webp" />
    <img src="./docs/assets/readme/architecture-zh-dark.webp" alt="VoxaGame 系统架构 — 本地优先多引擎 AI 游戏创作工作室" width="100%" />
  </picture>
</p>

| 模块 | 核心能力 |
| :--- | :--- |
| **创意与引擎路由** | 自然语言自动匹配 **Three.js 3D**、**Phaser 2D** 与可选 **Godot 4** 插件，实时渐进呈现可玩版本。 |
| **3D 资产与绑骨管线** | 内置 5 万/10 万面 GLB 自动优化、2K 贴图、Draco 压缩、**[Voxa3D](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme)** 自动绑骨动作与 CC0 **ambientCG** PBR/HDRI。 |
| **音频、VFX 与精绘 UI** | **ElevenLabs** 音效/配乐、**Gemini TTS** 配音、离线波形合成、VFX 实时预览与双轨叙事 **9-Slice** 游戏 UI。 |
| **防崩坏自动验收** | 每次 AI 改动均在独立副本构建并通过桌面与模拟手机触控试玩后才升级版本，支持随时对比与一键回滚。 |
| **本机优先 + 自带 AI** | 项目全留本机，支持 Codex CLI、Claude Code、Antigravity（ACP）、自有密钥、Ollama/LM Studio 与 16 项本地 MCP 工具。 |
| **多端分享与导出** | 同 Wi-Fi 手机扫码试玩、在线网页发布（Cloudflare / GitHub Pages / S3）、离线单文件 HTML、itch.io ZIP 与小游戏/试玩广告导出。 |

> 深入工程文档：[架构设计](./docs/ARCHITECTURE-MVP.md) · [签名与发布](./docs/RELEASE-SIGNING.md) · [参与贡献](./CONTRIBUTING.md)

---

## 快速开始

当前预编译安装包适用于搭载 Apple 芯片的 Mac（[查看全部版本](https://github.com/VoxaAILabs/VoxaGame/releases)）。Windows 与 Intel Mac 用户可按以下步骤从源码启动。

需要 **Node.js 22.19+**、**pnpm 10.x** 以及本机 Chromium 系浏览器（用于自动试玩验证）。

```bash
git clone https://github.com/VoxaAILabs/VoxaGame.git
cd VoxaGame
pnpm install
pnpm build
pnpm --dir apps/desktop start
```

- **实时开发模式**：运行 `pnpm dev:ui` 启动桌面应用并开启工作台热构建。
- **语言与主题切换**：在应用 **设置** 中可随时无缝切换 **简体中文 / English** 及 **深色 / 浅色** 主题。
- **可选扩展能力**：按需接入 **[Voxa3D](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme)**（图生 3D 模型、T-Pose 自动绑骨与动画——可在 [voxa3d.ai](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme) 获取 API Key）、**ElevenLabs**（音效/配乐）、**Gemini TTS**、**Godot 4** 引擎插件，或通过 **设置 → 外部 Agent (MCP)** 与 `node cli/dist/index.js --help` 连接外部 Agent。

---

## Voxa AI Labs 生态

<p align="center">
  <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/voxa3d-banner-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/voxa3d-banner-light.svg" />
      <img alt="Voxa3D — AI 3D 模型生成 · 自动绑骨与动画" src="./docs/assets/readme/voxa3d-banner-light.svg" width="640" />
    </picture>
  </a>
</p>

| **[VoxaGame 官网 ↗](https://voxa3d.ai/voxagame/?lang=zh-CN)** | **[Voxa3D ↗](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme)** |
| :--- | :--- |
| 开源、本地优先的 AI 2D / 3D 可玩游戏创作工作室。 | 面向生产的 AI 3D 模型生成、T-Pose 自动绑骨与动作平台，原生集成 VoxaGame MCP 与 API。 |

---

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源，版权与归属信息见 [NOTICE](./NOTICE)。
