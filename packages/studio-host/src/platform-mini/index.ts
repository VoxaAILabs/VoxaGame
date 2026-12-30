import { douyinMiniGameAdapter } from "./douyin.js";
import { wechatMiniGameAdapter } from "./wechat.js";

export { wechatMiniGameAdapter, douyinMiniGameAdapter };
export const miniAdapters = [wechatMiniGameAdapter, douyinMiniGameAdapter] as const;
