/**
 * VoxaGame Official Website Configuration
 * Refresh the published Mac build with scripts/sync-website-release.mjs.
 */
window.VOXAGAME_CONFIG = {
  version: "0.3.13",
  macArm64Url: "https://github.com/VoxaAILabs/VoxaGame/releases/download/v0.3.13/VoxaGame-0.3.13-mac-arm64.dmg",
  license: "Apache-2.0",
  repoUrl: "https://github.com/VoxaAILabs/VoxaGame",
  releasesUrl: "https://github.com/VoxaAILabs/VoxaGame/releases",
  communityUrl: "https://play.bigsmart.cc",
  websiteUrl: "https://voxa3d.ai/voxagame/",
  voxa3dUrl: "https://voxa3d.ai/?utm_source=voxagame&utm_medium=website",
  sourceLaunchCmd: [
    "git clone https://github.com/VoxaAILabs/VoxaGame.git",
    "cd VoxaGame",
    "pnpm install",
    "pnpm build",
    "pnpm --dir apps/desktop start",
  ].join("\n"),
  docs: {
    architecture: "https://github.com/VoxaAILabs/VoxaGame/blob/main/docs/ARCHITECTURE-MVP.md",
    releaseSigning: "https://github.com/VoxaAILabs/VoxaGame/blob/main/docs/RELEASE-SIGNING.md",
    contributing: "https://github.com/VoxaAILabs/VoxaGame/blob/main/CONTRIBUTING.md",
    license: "https://github.com/VoxaAILabs/VoxaGame/blob/main/LICENSE",
  },
  heroDemos: {
    defaultId: "runespire",
    items: [
      {
        id: "runespire",
        title: "Runespire Vale",
        subtitle: "5v5 MOBA",
        iframeTitle: "Play Runespire Vale right in your browser",
        poster: "./assets/hero/hero-runespire.jpg",
        posterAlt: "Runespire Vale — 5v5 dark-fantasy 3D MOBA battle",
      },
      {
        id: "nightline",
        title: "Unbound Nightline",
        subtitle: "3D Racing",
        iframeTitle: "Play Unbound Nightline right in your browser",
        poster: "./assets/hero/hero-nightline.jpg",
        posterAlt: "Unbound Nightline racing through rain-slick neon streets",
      },
    ],
  },
  heroPresets: [
    {
      id: "nightline",
      label: "Neon Rain",
      labelZh: "霓虹雨夜",
      shortLabel: "Rain",
      poster: "./assets/hero/hero-nightline.jpg",
      video: "./assets/hero/hero-nightline.mp4",
    },
    {
      id: "sunset",
      label: "Golden Sunset",
      labelZh: "金色落日",
      shortLabel: "Sunset",
      poster: "./assets/hero/hero-sunset.jpg",
      video: "./assets/hero/hero-sunset.mp4",
    },
    {
      id: "snow",
      label: "Blizzard Snow",
      labelZh: "冬夜暴雪",
      shortLabel: "Snow",
      poster: "./assets/hero/hero-snow.jpg",
      video: "./assets/hero/hero-snow.mp4",
    },
    {
      id: "sparks",
      label: "Drift Sparks",
      labelZh: "漂移火花",
      shortLabel: "Sparks",
      poster: "./assets/hero/hero-sparks.jpg",
      video: "./assets/hero/hero-sparks.mp4",
    },
  ],
  // Featured desktop games
  worlds: [
    {
      id: "unbound-nightline",
      name: "Unbound Nightline",
      cover: "./assets/covers/unbound-nightline.webp",
      summary: "Tear down rain-slick neon streets, slide corners for boost, and outrun three rivals.",
      nameZh: "午夜赛线",
      summaryZh: "在雨夜霓虹下漂移过弯，积攒加速能量，甩开三位对手。",
      playableOnHero: true,
    },
    {
      id: "breakwater-ops",
      name: "Operation Breakwater",
      cover: "./assets/covers/breakwater-ops.webp",
      summary: "Drop into sunlit Tidal Bay 3v3 tactical deathmatch or a five-stage rain-night harbor assault.",
      nameZh: "断潮行动",
      summaryZh: "在潮汐湾展开 3 对 3 对战，或在雨夜突袭港口，连闯五关。",
    },
    {
      id: "reedlight-post",
      name: "Reedlight Post",
      cover: "./assets/covers/reedlight-post.webp",
      summary: "Row a wooden boat upstream while balancing a wobbly stack of eight capybaras.",
      nameZh: "苇灯邮航",
      summaryZh: "逆流划船，稳住船上叠得摇摇晃晃的八只水豚。",
    },
    {
      id: "alpine-drift",
      name: "Alpine Drift",
      cover: "./assets/covers/alpine-drift.webp",
      summary: "Carve down sunlit snowy ridges, launch off cliffs, and stick clean landings.",
      nameZh: "极雪御行",
      summaryZh: "沿雪脊滑下，跃出悬崖，稳稳落地。",
    },
    {
      id: "pixel-dash",
      name: "Pixel Dash",
      cover: "./assets/covers/pixel-dash.webp",
      summary: "Sprint and air-dash across neon rooftops with tight, forgiving jump timing.",
      nameZh: "像素跃迁",
      summaryZh: "穿梭在霓虹屋顶之间，用空中冲刺越过落差。",
    },
    {
      id: "gate-rush",
      name: "Gatefront Legion",
      cover: "./assets/covers/gate-rush.webp",
      summary: "Swipe through multiplier gates, grow your squad mid-run, and break the final boss.",
      nameZh: "星门战团",
      summaryZh: "左右滑动穿过倍增门，壮大队伍，击败最终首领。",
    },
  ],
  mcpTools: [
    {
      group: "Project & Skills",
      tools: ["pressmake_project_info", "pressmake_list_files", "pressmake_read_file", "pressmake_list_skills"],
    },
    {
      group: "Edit & Auto-Playtest",
      tools: ["pressmake_write_and_verify", "pressmake_playtest", "pressmake_simulate_game"],
    },
    {
      group: "Revisions & Rollback",
      tools: ["pressmake_revision_history", "pressmake_revision_diff", "pressmake_rollback"],
    },
    {
      group: "2D / 3D / Audio Workshop",
      tools: ["pressmake_check_pixel_art", "pressmake_image_process", "pressmake_generate_sfx", "pressmake_generate_3d_prop"],
    },
    {
      group: "Export",
      tools: ["pressmake_export_zip", "pressmake_export_html"],
    },
  ],
};
