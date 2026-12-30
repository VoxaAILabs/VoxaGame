import { createMiniAdapter, MiB } from "./packages.js";

export const wechatRules = {
  id: "wechat-minigame",
  splitKey: "subpackages",
  appId: /^wx[a-f\d]{16}$/i,
  project: (projectname: string) => ({ projectname, compileType: "minigame", setting: { es6: true, urlCheck: true } }),
  limits: () => ({ main: 4 * MiB, total: 30 * MiB, advisory: 20 * MiB }),
} as const;

export const wechatMiniGameAdapter = createMiniAdapter(wechatRules);
