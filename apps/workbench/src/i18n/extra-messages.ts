import { PUBLISH_EN_US, PUBLISH_ZH_CN } from "./messages-publish.js";
import { SETTINGS_EN_US, SETTINGS_ZH_CN } from "./messages-settings.js";
import { STAGE_EN_US, STAGE_ZH_CN } from "./messages-stage.js";
import { STREAM_EN_US, STREAM_ZH_CN } from "./messages-stream.js";
import { WORKSHOP_EN_US, WORKSHOP_ZH_CN } from "./messages-workshop.js";

export const EXTRA_ZH_CN_MESSAGES = {
  ...SETTINGS_ZH_CN,
  ...PUBLISH_ZH_CN,
  ...STAGE_ZH_CN,
  ...WORKSHOP_ZH_CN,
  ...STREAM_ZH_CN,
} as const;

export type ExtraI18nKey = keyof typeof EXTRA_ZH_CN_MESSAGES;

export const EXTRA_EN_US_MESSAGES: Readonly<Record<ExtraI18nKey, string>> = {
  ...SETTINGS_EN_US,
  ...PUBLISH_EN_US,
  ...STAGE_EN_US,
  ...WORKSHOP_EN_US,
  ...STREAM_EN_US,
};
