<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/voxagame-lockup-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/voxagame-lockup-light.svg" />
  <img alt="VOXAGAME" src="./docs/assets/readme/voxagame-lockup-dark.svg" width="280" />
</picture>

<p><strong>アイデアをゲームに。遊びながら磨き上げよう。</strong><br />
遊べる 3D・2D ゲームをローカルで作れる、オープンソースの AI ゲームスタジオ。</p>

<p>
  <a href="https://play.bigsmart.cc/create?play=pixel-dash&amp;lang=en-US"><strong>デモを遊ぶ（英語）↗</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/VoxaAILabs/VoxaGame/releases/download/v0.3.13/VoxaGame-0.3.13-mac-arm64.dmg">Mac 版をダウンロード（Apple シリコン） DMG v0.3.13</a> &nbsp;·&nbsp;
  <a href="https://voxa3d.ai/voxagame/"><strong>公式サイト ↗</strong></a>
</p>

<p>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-2ea44f?style=flat-square" alt="Apache-2.0 ライセンス" /></a>
  <img src="https://img.shields.io/badge/Three.js-3D-111827?style=flat-square" alt="Three.js 3D" />
  <img src="https://img.shields.io/badge/Phaser-2D-0284c7?style=flat-square" alt="Phaser 2D" />
  <img src="https://img.shields.io/badge/Godot-4-478cbf?style=flat-square" alt="Godot 4" />
  <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme"><img src="https://img.shields.io/badge/3D_Assets-Voxa3D-111827?style=flat-square" alt="3D アセット - Voxa3D" /></a>
</p>

<p><a href="./README.md">English</a> &nbsp;·&nbsp; <a href="./README.zh-CN.md">简体中文</a> &nbsp;·&nbsp; <strong>日本語</strong> &nbsp;&nbsp;|&nbsp;&nbsp; <a href="#ライブワークベンチ">ワークベンチ</a> &nbsp;·&nbsp; <a href="#フラッグシップテンプレート">テンプレート</a> &nbsp;·&nbsp; <a href="#主な特徴">主な特徴</a> &nbsp;·&nbsp; <a href="#アーキテクチャ">アーキテクチャ</a> &nbsp;·&nbsp; <a href="#クイックスタート">クイックスタート</a></p>

<img src="./docs/assets/readme/hero-home-en.webp" alt="VoxaGame macOS デスクトップスタジオ — Citrus Circuit とフラッグシップ 3D ワールドが動くライブホーム画面" width="100%" />

</div>

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>ローカルファースト＆Bring Your Own AI</strong><br />
      <sub>プロジェクトは編集可能なフォルダのまま手元に完結。Codex CLI、Claude Code、Antigravity（ACP）、BYOK キー、Ollama／LM Studio、16 ツールのローカル MCP サーバーに対応します。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>マルチエンジン 3D・2D スタジオ</strong><br />
      <sub>アイデアを Three.js 3D・Phaser 2D・オプションの Godot 4 へ自動ルーティング。5 万／10 万ポリゴン GLB 最適化、Draco、<a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme">Voxa3D</a> 自動リギング＆アニメーション、ElevenLabs 音源、ペイント調 9-Slice UI を標準搭載。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>隔離ビルド＆自動テストプレイ保護</strong><br />
      <sub>AI による変更は毎回独立したコピーでビルドし、デスクトップ＋モバイル（シミュレート環境）の自動テストプレイ通過後にのみ反映。A/B 比較やワンクリック復元も可能です。</sub>
    </td>
  </tr>
</table>

---

## ライブワークベンチ

<p align="center">
  <img src="./docs/assets/readme/workbench-en.webp" alt="VoxaGame macOS ワークベンチで Basalt Cove を実機テストプレイしながら、検証済み v2 の AI 編集とチューニングを確認" width="100%" />
</p>

<p align="center"><em>物理挙動やライティングの調整を言葉で伝え、デスクトップ＆タッチ両対応の自動検証を経て、ステージ上で手触りをリアルタイムに追い込めます。</em></p>

<table>
  <tr>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-basalt-cove.webp" alt="Basalt Cove — VoxaGame エンジン内で実機キャプチャした WebGPU フォトリアル海岸オフロード" width="100%" /><br />
      <strong>Basalt Cove</strong><br />
      <sub><code>WebGPU 3D · フォトリアル海岸オフロード</code></sub>
    </td>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-citrus-circuit.webp" alt="Citrus Circuit — ドリフト火花とスーパーブースト炎を実機キャプチャした夕暮れカートレース" width="100%" /><br />
      <strong>Citrus Circuit</strong><br />
      <sub><code>Three.js 3D · 夕暮れ海岸カートレース</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-breakwater-ops.webp" alt="Operation Breakwater — 3対3 チーム戦・海岸タクティカル FPS の実機プレイ" width="100%" /><br />
      <strong>Operation Breakwater</strong><br />
      <sub><code>Three.js 3D · 3対3 チーム戦タクティカル FPS</code></sub>
    </td>
    <td align="center" width="50%" valign="top">
      <img src="./docs/assets/readme/demo-brasswind-skyport.webp" alt="Brasswind Skyport — スチームパンク空中都市のウィングバイク滑空と高架蒸気列車" width="100%" /><br />
      <strong>Brasswind Skyport</strong><br />
      <sub><code>Three.js 3D · 空中都市 — バイク・列車＆飛行船</code></sub>
    </td>
  </tr>
</table>

<p align="center"><em>すべてエンジン内のリアルタイム WebGL／WebGPU 3D 描画を実機キャプチャ——プリレンダ映像なし、見たまま遊べます。</em></p>

---

## フラッグシップテンプレート

デスクトップ版には Three.js の 3D ゲーム 10 本と Phaser の 2D ゲーム 2 本を標準収録。すぐに遊んでリミックスできるほか、空のプロジェクトや Godot 4 テンプレートからも始められます。

<table>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-citrus-circuit.webp" alt="Citrus Circuit" width="100%" /><br />
      <strong>Citrus Circuit</strong><br />
      <sub><code>Three.js 3D · カートレース</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-basalt-cove.webp" alt="Basalt Cove" width="100%" /><br />
      <strong>Basalt Cove</strong><br />
      <sub><code>Three.js 3D · 海岸オフロード</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-breakwater-ops.webp" alt="Operation Breakwater" width="100%" /><br />
      <strong>Operation Breakwater</strong><br />
      <sub><code>Three.js 3D · 3D タクティカル FPS</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-open-world-racing.webp" alt="Open-World Racing" width="100%" /><br />
      <strong>Open-World Racing</strong><br />
      <sub><code>Three.js 3D · ストリートレース＆自由走行</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-runespire-vale.webp" alt="Aegis of Glory" width="100%" /><br />
      <strong>Aegis of Glory</strong><br />
      <sub><code>Three.js 3D · 5対5の 3D アリーナ</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-unbound-nightline.webp" alt="UNBOUND // NIGHTLINE" width="100%" /><br />
      <strong>UNBOUND // NIGHTLINE</strong><br />
      <sub><code>Three.js 3D · ネオンストリートレース</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-brasswind-skyport.webp" alt="Brasswind Skyport" width="100%" /><br />
      <strong>Brasswind Skyport</strong><br />
      <sub><code>Three.js 3D · 空中都市の探索</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-atelier-chronometer.webp" alt="Atelier Chronometer" width="100%" /><br />
      <strong>Atelier Chronometer</strong><br />
      <sub><code>Three.js 3D · からくり彫刻</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-alpine-drift.webp" alt="Alpine Drift" width="100%" /><br />
      <strong>Alpine Drift</strong><br />
      <sub><code>Three.js 3D · 雪山スキーアクション</code></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/media/tpl-reedlight-post.webp" alt="Reedlight Post" width="100%" /><br />
      <strong>Reedlight Post</strong><br />
      <sub><code>Three.js 3D · 穏やかな川辺の渡し船</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-pixel-dash.webp" alt="Pixel Dash" width="100%" /><br />
      <a href="https://play.bigsmart.cc/create?play=pixel-dash&amp;lang=en-US"><strong>Pixel Dash ↗</strong></a><br />
      <sub><code>Phaser 2D · 屋上 3C プラットフォーマー</code></sub>
    </td>
    <td align="center" width="33.3%">
      <img src="./apps/workbench/src/rail-templates-craft/covers/tpl-gate-rush.webp" alt="Gatefront Legion" width="100%" /><br />
      <strong>Gatefront Legion</strong><br />
      <sub><code>Phaser 2D · 縦画面 9:16 軍団バトル</code></sub>
    </td>
  </tr>
</table>

---

## 主な特徴

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-home-en.webp" alt="ライトモードの VoxaGame ホーム画面 — Basalt Cove とフラッグシップ 3D テンプレート" width="100%" /><br />
      <strong>ワールド選び、またはひと言からスタート</strong><br />
      <sub>ダーク／ライト両テーマ対応。ホームから好きな 3D ワールドをアレンジしたり、参考画像を添えてオリジナル作品を作ったり、前回の制作をワンクリックで再開できます。</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-3d-en.webp" alt="内蔵 3D パイプラインと Voxa3D 自動リギング — Voxa3D で生成した 2K PBR アーマーパイロットの T ポーズモデル" width="100%" /><br />
      <strong>内蔵 3D パイプライン＆<a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme">Voxa3D</a> 自動リギング</strong><br />
      <sub><a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme"><strong>Voxa3D</strong></a> による画像からの 10 万ポリゴン PBR 生成、2K テクスチャ＆Draco 圧縮、T ポーズ自動リギング＆モーション、さらに CC0 ambientCG PBR・HDRI に対応。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-tuning-en.webp" alt="リアルタイム 3D プレイ画面の横で物理・操作感スライダーを調整し、AI と共同制作できるライブチューニングスタジオ" width="100%" /><br />
      <strong>ライブ操作感・物理チューニング＆AI 共同制作</strong><br />
      <sub>リアルタイム 3D ゲーム画面の横で速度・ハンドリング・推進力・ライティングを即座に調整し、AI と対話しながら検証済みバージョンをワンクリック保存。</sub>
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/readme/feature-share-en.webp" alt="デスクトップスタジオの LAN QR コードと iPhone 縦画面タッチ操作での 60fps 3D 実機プレイ" width="100%" /><br />
      <strong>マルチエンジン自動ルーティング＆スマホ QR 即時テストプレイ</strong><br />
      <sub>Three.js 3D・Phaser 2D・Godot 4 を自動選択。同一 LAN の QR コードを読み取るだけで、スマホの縦画面タッチ操作ですぐ実機テスト可能。</sub>
    </td>
  </tr>
</table>

---

## アーキテクチャ

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/architecture-en-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/architecture-en-light.webp" />
    <img src="./docs/assets/readme/architecture-en-dark.webp" alt="VoxaGame アーキテクチャ — ローカルファースト・マルチエンジン AI ゲームスタジオ" width="100%" />
  </picture>
</p>

| レイヤー | 主な機能 |
| :--- | :--- |
| **生成＆エンジンルーティング** | ひと言のプロンプトから **Three.js 3D**・**Phaser 2D**・オプションの **Godot 4** プラグインへ自動ルーティングし、ライブ・プログレッシブプレビューで即座に可視化。 |
| **3D＆マテリアルパイプライン** | 5 万／10 万ポリゴン GLB 最適化、2K テクスチャ、Draco 圧縮、**[Voxa3D](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme)** 自動リギング＆モーション、CC0 **ambientCG** PBR／HDRI を標準装備。 |
| **サウンド・VFX・演出 UI** | **ElevenLabs** 効果音／BGM、**Gemini TTS**、オフラインシンセ、WebGL VFX プレビュー、世界観に溶け込むデュアルトラック **9-Slice** ゲーム UI。 |
| **安全な自動検証** | AI による編集は毎回独立したコピーでビルドされ、デスクトップ＋モバイル（シミュレート環境）の自動テストプレイを通過したリビジョンのみを反映。 |
| **Bring Your Own AI** | プロジェクトはすべてローカル完結。Codex CLI、Claude Code、Antigravity（ACP）、BYOK API キー、Ollama／LM Studio、16 ツールのローカル MCP サーバーに対応。 |
| **公開＆エクスポート** | 同一 LAN 内のスマホ QR テストプレイ、Web ホスティング（Cloudflare / GitHub Pages / S3）、オフライン単一 HTML、itch.io ZIP、ミニゲーム用テンプレート＆プレイアブル広告出力に対応。 |

> 詳細ドキュメント：[アーキテクチャ](./docs/ARCHITECTURE-MVP.md) · [リリース＆署名](./docs/RELEASE-SIGNING.md) · [コントリビュート](./CONTRIBUTING.md)

---

## クイックスタート

ビルド済みインストーラーは Apple シリコン搭載 Mac 向けです（[リリース一覧](https://github.com/VoxaAILabs/VoxaGame/releases)）。Windows と Intel Mac では、以下の手順でソースから起動できます。

**Node.js 22.19+**、**pnpm 10.x**、および自動テストプレイ用のローカル Chromium 系ブラウザが必要です。

```bash
git clone https://github.com/VoxaAILabs/VoxaGame.git
cd VoxaGame
pnpm install
pnpm build
pnpm --dir apps/desktop start
```

- **UI ライブ開発モード**：`pnpm dev:ui` を実行すると、ワークベンチのホットリビルド付きでデスクトップアプリが起動します。
- **言語・テーマ切り替え**：アプリ内の **Settings** から、いつでも **English / 簡体字中国語** および **ダーク / ライト** テーマを切り替えられます。
- **オプション拡張**：**[Voxa3D](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme)**（画像からの 3D 生成・T ポーズ自動リギング＆アニメーション — API キーは [voxa3d.ai](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme) で取得）、**ElevenLabs**（効果音／BGM）、**Gemini TTS**、**Godot 4** プラグインを必要に応じて連携できます。外部エージェントは **Settings → External Agent (MCP)** または `node cli/dist/index.js --help` から接続可能です。

---

## Voxa AI Labs エコシステム

<p align="center">
  <a href="https://voxa3d.ai/?utm_source=voxagame&amp;utm_medium=readme">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/readme/voxa3d-banner-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="./docs/assets/readme/voxa3d-banner-light.svg" />
      <img alt="Voxa3D — AI 3D モデル生成・自動リギング＆アニメーション" src="./docs/assets/readme/voxa3d-banner-light.svg" width="640" />
    </picture>
  </a>
</p>

| **[VoxaGame 公式サイト ↗](https://voxa3d.ai/voxagame/)** | **[Voxa3D ↗](https://voxa3d.ai/?utm_source=voxagame&utm_medium=readme)** |
| :--- | :--- |
| 遊べる 2D・3D ゲームをローカルで作れるオープンソース AI スタジオ。 | プロダクション向け AI 3D モデル生成・T ポーズ自動リギング＆モーションプラットフォーム。VoxaGame の MCP・API とネイティブ連携。 |

---

## ライセンス

[Apache License, Version 2.0](./LICENSE) のもとで公開されています。帰属表示の詳細は [NOTICE](./NOTICE) をご覧ください。
