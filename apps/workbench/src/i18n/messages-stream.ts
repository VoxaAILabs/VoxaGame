export const STREAM_ZH_CN = {
  // Global / Index / Home Lobby additions
  "app.workspaceAria": "项目工作台",
  "home.recoveryAria": "未完成创意恢复",
  "home.inspoGroupAria": "灵感示例",
  "home.filterTemplatesAria": "按引擎筛选精选模板",

  // Chat Composer & Stream additions
  "stream.compactTitle": "整理并压缩早期对话记忆，让 AI 更聚焦且省额度",
  "stream.newChatTitle": "开启全新对话（当前游戏版本和成果会完整保留）",
  "ms.speedAria": "Codex 响应速度",
  "skills.mentionAria": "调用专业游戏技能 ($skill)",
  "skills.mentionHead": "调用游戏制作技能（↑↓ 选择 · Enter/Tab 插入）",
  "skills.mentionManage": "管理 / 新建",
  "composer.selectedObjPlaceholder": "已选对象",
  "composer.attachRefAria": "添加参考图片或截图",
  "composer.skillsTitle": "插入专业游戏制作技能（输入框键入 $技能名 也可快速唤起）",
  "composer.modeGroupAria": "创作模式",
  "composer.modeExecuteTitle": "直接修改代码、自动构建与试玩验收",
  "composer.modePlanTitle": "只读规划与澄清短问卷，批准后再执行改动",
  "composer.effortShortAuto": "智能",
} as const;

export const STREAM_EN_US: Readonly<Record<keyof typeof STREAM_ZH_CN, string>> = {
  "app.workspaceAria": "Project Workspace",
  "home.recoveryAria": "Recover unfinished idea",
  "home.inspoGroupAria": "Inspiration ideas",
  "home.filterTemplatesAria": "Filter featured templates by engine",

  "stream.compactTitle": "Compact earlier conversation memory to keep AI focused and save tokens",
  "stream.newChatTitle": "Start a new chat (your current game version and progress are preserved)",
  "ms.speedAria": "Codex response speed",
  "skills.mentionAria": "Invoke game craft skills ($skill)",
  "skills.mentionHead": "Game Craft Skills (↑↓ to select · Enter/Tab to insert)",
  "skills.mentionManage": "Manage / New",
  "composer.selectedObjPlaceholder": "Selected object",
  "composer.attachRefAria": "Attach reference image or screenshot",
  "composer.skillsTitle": "Insert game craft skill (or type $skill-name in the input)",
  "composer.modeGroupAria": "Creation mode",
  "composer.modeExecuteTitle": "Edit code directly, build, and run automated playtest verification",
  "composer.modePlanTitle": "Read-only planning and quick clarification before making changes",
  "composer.effortShortAuto": "Auto",
};
