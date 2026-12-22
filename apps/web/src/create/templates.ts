import { OFFICIAL_WEB_TEMPLATES } from "@pressmake/protocol";
import { officialCoverHashes } from "@pressmake/cloud-contract";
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

export const OFFICIAL_STUDIO_TEMPLATES: readonly OfficialStudioTemplate[] = OFFICIAL_WEB_TEMPLATES;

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

export const templateCovers: Readonly<Record<string, string>> = officialCoverHashes;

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
