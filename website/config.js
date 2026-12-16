/**
 * VoxaGame Official Website Configuration
 * Populate `downloads.*.directUrl` once signed .dmg / .exe installers are uploaded to GitHub Releases.
 */
window.VOXAGAME_CONFIG = {
  version: "0.1.0",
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
  // Leave directUrl empty until signed installers are published — the UI stays honest automatically.
  downloads: {
    macArm64: {
      label: "macOS (Apple Silicon)",
      filename: "VoxaGame-0.1.0-mac-arm64.dmg",
      directUrl: "",
      requirement: "macOS 13+ · M1–M4",
    },
    macX64: {
      label: "macOS (Intel)",
      filename: "VoxaGame-0.1.0-mac-x64.dmg",
      directUrl: "",
      requirement: "macOS 13+ · x64",
    },
    winX64: {
      label: "Windows (64-bit)",
      filename: "VoxaGame-0.1.0-win-x64.exe",
      directUrl: "",
      requirement: "Windows 10 / 11 · x64",
    },
    winArm64: {
      label: "Windows (ARM64)",
      filename: "VoxaGame-0.1.0-win-arm64.exe",
      directUrl: "",
      requirement: "Windows 11 · ARM64",
    },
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
      prompt: "Rain-slick neon night with wet street reflections",
      poster: "./assets/hero/hero-nightline.jpg",
      video: "./assets/hero/hero-nightline.mp4",
      keywords: ["rain", "night", "neon", "original", "default", "wet", "midnight", "reset"],
    },
    {
      id: "sunset",
      label: "Golden Sunset",
      prompt: "Switch to a warm golden sunset with glowing dusk reflections",
      poster: "./assets/hero/hero-sunset.jpg",
      video: "./assets/hero/hero-sunset.mp4",
      keywords: ["sunset", "golden", "dusk", "orange", "warm", "amber", "sun", "evening", "red"],
    },
    {
      id: "snow",
      label: "Blizzard Snow",
      prompt: "Turn the avenue into a snowy winter night with falling snow",
      poster: "./assets/hero/hero-snow.jpg",
      video: "./assets/hero/hero-snow.mp4",
      keywords: ["snow", "winter", "blizzard", "ice", "frost", "cold", "white", "storm"],
    },
    {
      id: "sparks",
      label: "Drift Sparks",
      prompt: "Paint the car yellow and crank up drift sparks and nitro wings",
      poster: "./assets/hero/hero-sparks.jpg",
      video: "./assets/hero/hero-sparks.mp4",
      keywords: ["spark", "sparks", "drift", "yellow", "nitro", "wing", "wings", "turbo", "fast", "boost"],
    },
  ],
  // Exactly the 6 official flagship playable worlds
  worlds: [
    {
      id: "unbound-nightline",
      name: "UNBOUND // NIGHTLINE",
      cover: "./assets/covers/unbound-nightline.webp",
      summary: "Tear down rain-slick neon streets, slide corners for boost, and outrun three rivals.",
      playableOnHero: true,
    },
    {
      id: "toy-warehouse-night-race",
      name: "Toy Warehouse Night Race",
      cover: "./assets/covers/toy-warehouse-night-race.webp",
      summary: "Drift a toy kart between towering midnight shelves, hit boost pads, and fight for first.",
    },
    {
      id: "reedlight-post",
      name: "Reedlight Post",
      cover: "./assets/covers/reedlight-post.webp",
      summary: "Row a wooden boat upstream while balancing a wobbly stack of eight capybaras.",
    },
    {
      id: "alpine-drift",
      name: "Alpine Drift",
      cover: "./assets/covers/alpine-drift.webp",
      summary: "Carve down sunlit snowy ridges, launch off cliffs, and stick clean landings.",
    },
    {
      id: "pixel-dash",
      name: "Pixel Dash",
      cover: "./assets/covers/pixel-dash.webp",
      summary: "Sprint and air-dash across neon rooftops with tight, forgiving jump timing.",
    },
    {
      id: "gate-rush",
      name: "Gatefront Legion",
      cover: "./assets/covers/gate-rush.webp",
      summary: "Swipe through multiplier gates, grow your squad mid-run, and break the final boss.",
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
