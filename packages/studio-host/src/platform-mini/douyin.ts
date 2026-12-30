import { createMiniAdapter, MiB } from "./packages.js";

export const douyinRules = {
  id: "douyin-minigame",
  splitKey: "subPackages",
  appId: /^tt[a-zA-Z0-9]{16,32}$/,
  project: (projectname: string, description: string) => ({ projectname, description, setting: { es6: true } }),
  limits(split: boolean, paid: boolean) {
    const total = split && paid ? 30 * MiB : 20 * MiB;
    return split ? { main: 4 * MiB, play: total, total } : { main: total, total };
  },
} as const;

export const douyinMiniGameAdapter = createMiniAdapter(douyinRules);
