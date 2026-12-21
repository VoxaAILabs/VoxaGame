export const NO_AI_MUSIC = { zh: "不要 AI 音乐。", en: " No AI music." };
export const AUTHORING_PARITY_CASES = ([
  ["platformer", "phaser-2d", "pixel-dash",
    "A rooftop platformer with two jumps and a safe landing.", "Add a trail on the second jump.",
    "屋顶平台跳跃，保留两次跳跃和安全落点。", "给第二跳增加拖尾。"],
  ["kart", "three-3d", "blank",
    "Race a 3D kart with articulated wheels on a moonlit circuit.", "Add touch drift controls.",
    "月光赛道上驾驶四轮独立的 3D 卡丁车。", "增加触控漂移。"],
  ["puzzle", "phaser-2d", "blank",
    "A rule puzzle where each move flips the adjacent tiles.", "Show the last move without changing the rules.",
    "规则解谜，每步翻转相邻格子。", "显示上一步，不改规则。"],
  ["original", "three-3d", "blank",
    "Tune the 3D shadows of paper birds to weave weather into a calendar.", "Make the wind leave a trace.",
    "调节立体纸鸟的影子，把天气织进日历。", "让风留下痕迹。"],
] as const).flatMap(([genre, engine, skeleton, en, enEdit, zh, zhEdit]) => [
  { genre, engine, skeleton, language: "en" as const, brief: en, edit: enEdit },
  { genre, engine, skeleton, language: "zh" as const, brief: zh, edit: zhEdit },
]);
