import type { OfficialStudioTemplate } from "./templates.js";

const chinese: Record<string, [string, string, string]> = {
  "basalt-cove": ["玄武岩海湾", "3D 海岸越野", "沿海岸布置救援信号弹，让我赶在涨潮前开车找到被困的勘探队。"],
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
