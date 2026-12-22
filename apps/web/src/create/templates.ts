import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";

export interface OfficialStudioTemplate {
  readonly templateId: string;
  readonly templateVersion: string;
  readonly title: string;
  readonly engine: "phaser-2d" | "three-3d";
  readonly description: string;
  readonly gradient: string;
  readonly starterPrompt: string;
}

export const OFFICIAL_STUDIO_TEMPLATES: readonly OfficialStudioTemplate[] = Object.freeze([
  {
    templateId: "pixel-dash",
    templateVersion: "wave-c2-v1",
    title: "Pixel Dash",
    engine: "phaser-2d",
    description: "Crisp rooftop platformer with coyote time, jump buffering, and air dash.",
    gradient: "linear-gradient(135deg, #1d2238 0%, #263d5a 55%, #37617a 100%)",
    starterPrompt: "Add golden star routes with a live speedrun timer and bouncy rooftop spring pads.",
  },
  {
    templateId: "gate-rush",
    templateVersion: "wave-c2-v1",
    title: "Gate Rush",
    engine: "phaser-2d",
    description: "Steer a marching squad through gates and take down the titan.",
    gradient: "linear-gradient(135deg,#152439,#177284)",
    starterPrompt: "Add a risky route with shield gates and a faster boss charge.",
  },
  {
    templateId: "atelier-chronometer",
    templateVersion: "wave-c2-v1",
    title: "Atelier Chronometer",
    engine: "three-3d",
    description: "Wind a clockwork instrument and compose a tune with its pins.",
    gradient: "linear-gradient(135deg,#34211a,#93653d)",
    starterPrompt: "Add a second drum with a slower bass pattern.",
  },
  {
    templateId: "reedlight-post",
    templateVersion: "wave-c2-v1",
    title: "Reedlight Post",
    engine: "three-3d",
    description: "Pilot a river skiff and deliver passengers through the reeds.",
    gradient: "linear-gradient(135deg,#112f37,#377460)",
    starterPrompt: "Add a moonlit delivery route with glowing buoys.",
  },
  {
    templateId: "brasswind-skyport",
    templateVersion: "wave-c2-v1",
    title: "Brasswind Skyport",
    engine: "three-3d",
    description: "Sunlit 3D glider flight through floating brass rings and wind updrafts.",
    gradient: "linear-gradient(135deg, #27221d 0%, #5c4632 55%, #8a6c48 100%)",
    starterPrompt: "Shift the skyport to golden sunset and add thermal tailwind rings for speed chains.",
  },
  {
    templateId: "breakwater-ops",
    templateVersion: "wave-c2-v2",
    title: "Operation Breakwater",
    engine: "three-3d",
    description: "3v3 tactical deathmatch in sunlit Tidal Bay plus a five-stage rain-night harbor campaign.",
    gradient: "linear-gradient(135deg,#8d1c15,#be271b 55%,#14283c)",
    starterPrompt: "Add a rooftop zipline flanking route and a capture-the-beacon overtime round.",
  },
  {
    templateId: "runespire-vale",
    templateVersion: "wave-c2-v1",
    title: "Aegis of Glory",
    engine: "three-3d",
    description: "5v5 high-fantasy 3D MOBA arena with 15 champions, dual builds, and river Elder Wyrm sieges.",
    gradient: "linear-gradient(135deg, #1f272b 0%, #2b79c2 55%, #d9a74a 100%)",
    starterPrompt: "Add a frost-wraith assassin champion with blink strikes and restyle the vale into a volcanic sanctum.",
  },
  {
    templateId: "open-world-racing",
    templateVersion: "wave-c2-v1",
    title: "Open-World Racing",
    engine: "three-3d",
    description: "Neon rain-soaked Shinmachi open-world street racing with free roam, three cars, and dynamic weather.",
    gradient: "linear-gradient(135deg, #121a2a 0%, #e64663 55%, #4fd1ff 100%)",
    starterPrompt: "Add a midnight coastal highway tunnel with neon checkpoint gates and a fourth widebody drift coupe.",
  },
]);

export function resolveFallbackRemixProvenance(releaseId: string) {
  const matched = starterManifests.find((item) => item.releaseId === releaseId);
  if (!matched) return null;
  const tpl = OFFICIAL_STUDIO_TEMPLATES.find((item) => item.templateId === matched.projectId);
  const title = tpl?.title ?? matched.projectId ?? matched.releaseId;
  return {
    releaseId: matched.releaseId,
    title,
    attribution: matched.remix.attribution ?? "Voxa Official",
    engine: matched.engine,
    expectedManifestDigest: matched.artifactDigest,
    allowed: matched.remix.allowed,
    editableSnapshot: matched.remix.editableSnapshot,
    contextualPromptStarter:
      tpl?.starterPrompt ??
      `Keep ${title}'s core ${matched.experience.coreAction.toLowerCase()} loop and add a new scoring twist.`,
  };
}

export const templateCovers: Readonly<Record<string, string>> = {
  "breakwater-ops": "a16f0cae6677e2133d19149d31534068da7ee531fb4c61088ab2c416c1e0eba0",
  "open-world-racing": "8f8a4ee2249a379d77cdc70bec113990f247c42adce1f6e5c92c0405658ae8cc",
  "runespire-vale": "d6c29f76bff50f7b125226648a157af8e53174b484910ac3df9b6e507369cf02",
  "brasswind-skyport": "863a36f7f1a2a3c446fff67ae47aa7299a270295130252c75ffaa44d54377544",
  "atelier-chronometer": "16884f58d913f262efa1eb03e05db83f39a40fca0ce39a0afe9e0f2383784760",
  "reedlight-post": "1678efc965d6a380d975eb1afe018efde3c9e4f70331e0fa22f5add552757af7",
  "gate-rush": "71dc7b0a0445aa0e1a8f1b7b2b0132c8a86f80d88339f6bd49aca3248ed3262f",
  "pixel-dash": "9d5fe44302ab56b2f7db530716781f299227ae3b3696a28e491eda72361c4be6",
};

const chinese: Record<string, [string, string, string]> = {
  "breakwater-ops": ["断潮行动", "3D 战术射击", "增加屋顶滑索绕后路线，并加入夺点加时回合。"],
  "open-world-racing": ["开放世界赛车", "3D 街头赛车", "新增午夜海岸隧道与霓虹检查点，并加入第四辆漂移跑车。"],
  "runespire-vale": ["圣符峡谷", "3D 5v5 峡谷竞技", "新增寒冰刺客英雄与双流派天赋树，并把峡谷改为熔岩暮光圣殿。"],
  "brasswind-skyport": ["铜风浮港", "3D 飞行竞速", "把浮港变成金色落日，加入可以连续加速的热气流。"],
  "atelier-chronometer": ["时光工坊", "3D 音乐解谜", "加入第二个滚筒，演奏慢节奏的低音。"],
  "reedlight-post": ["苇灯邮航", "3D 航海探索", "增加一条月下航线，用发光浮标指引方向。"],
  "gate-rush": ["冲门小队", "2D 策略跑酷", "增加护盾门和更快的首领冲锋。"],
  "pixel-dash": ["像素跃迁", "2D 平台跳跃", "添加金星路线、竞速计时和屋顶弹簧。"],
};
export function localizedTemplate(t: OfficialStudioTemplate, locale: string) {
  const labels = locale === "zh-CN" && chinese[t.templateId];
  return labels ? { ...t, title: labels[0], description: labels[1], starterPrompt: labels[2] } : t;
}
