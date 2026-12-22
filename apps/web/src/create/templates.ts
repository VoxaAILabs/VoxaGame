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
    templateId: "toy-warehouse-night-race",
    templateVersion: "wave-c2-v2",
    title: "Toy Warehouse Night Race",
    engine: "three-3d",
    description: "Miniature 3D arcade kart racing across glowing warehouse aisles.",
    gradient: "linear-gradient(135deg, #171b28 0%, #2d3550 55%, #4a4566 100%)",
    starterPrompt: "Add drift boost pads on the warehouse corners and a ghost lap timer.",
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
  "brasswind-skyport": "863a36f7f1a2a3c446fff67ae47aa7299a270295130252c75ffaa44d54377544",
  "toy-warehouse-night-race": "62af74692f5e7c52f8483ec211a38bbc930502e692a48b86af6a159d36e97032",
  "reedlight-post": "1678efc965d6a380d975eb1afe018efde3c9e4f70331e0fa22f5add552757af7",
  "pixel-dash": "9d5fe44302ab56b2f7db530716781f299227ae3b3696a28e491eda72361c4be6",
  "gate-rush": "71dc7b0a0445aa0e1a8f1b7b2b0132c8a86f80d88339f6bd49aca3248ed3262f",
  "atelier-chronometer": "16884f58d913f262efa1eb03e05db83f39a40fca0ce39a0afe9e0f2383784760",
};

const chinese: Record<string, [string, string, string]> = {
  "breakwater-ops": ["断潮行动", "3D 战术射击", "增加屋顶滑索绕后路线，并加入夺点加时回合。"],
  "brasswind-skyport": ["铜风浮港", "3D 飞行竞速", "把浮港变成金色落日，加入可以连续加速的热气流。"],
  "toy-warehouse-night-race": ["玩具仓库夜赛", "3D 卡丁车竞速", "在弯道增加漂移加速带和幽灵计时。"],
  "reedlight-post": ["苇灯邮航", "3D 航海探索", "增加一条月下航线，用发光浮标指引方向。"],
  "pixel-dash": ["像素跃迁", "2D 平台跳跃", "添加金星路线、竞速计时和屋顶弹簧。"],
  "gate-rush": ["冲门小队", "2D 策略跑酷", "增加护盾门和更快的首领冲锋。"],
  "atelier-chronometer": ["时光工坊", "3D 音乐解谜", "加入第二个滚筒，演奏慢节奏的低音。"],
};
export function localizedTemplate(t: OfficialStudioTemplate, locale: string) {
  const labels = locale === "zh-CN" && chinese[t.templateId];
  return labels ? { ...t, title: labels[0], description: labels[1], starterPrompt: labels[2] } : t;
}
