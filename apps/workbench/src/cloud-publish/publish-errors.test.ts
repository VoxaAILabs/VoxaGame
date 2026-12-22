import { expect, it } from "vitest";
import {
  CLOUD_ERROR_CODES, PUBLISH_FAILURE_STAGES, parsePublishFailure, serializePublishFailure,
  type PublishFailure,
} from "@pressmake/cloud-contract";
import { I18N_DICTIONARIES, type I18nKey } from "../i18n.js";
import { formatPublishErrorReason, sanitizeRenderedPublishError } from "./publish-errors.js";

const failure: PublishFailure = {
  code: "BUNDLE_TOO_LARGE", stage: "create", status: 413, retryable: false,
  totalBytes: 35_363_814, maxTotalBytes: 31_457_280, reference: "P7K4Q2",
};
const secret = "/private/game/secret.txt Bearer token-value";

it.each(["zh-CN", "en-US"])("maps all cloud codes and stages safely in %s", locale => {
  const format = (raw: unknown) => formatPublishErrorReason(raw, { locale });
  const generic = format("unknown");
  expect(CLOUD_ERROR_CODES).toHaveLength(58);
  for (const code of CLOUD_ERROR_CODES) {
    const copy = format({ code });
    expect(copy).not.toBe(generic);
    expect(copy).toBe(format(new Error(`[${code}] mobile input ${secret}`)));
    expect(copy).toBe(format(serializePublishFailure({ stage: "create", code, reference: "P7K4Q2" }))
      .replace(/(?:诊断码| Reference) P7K4Q2$/, ""));
    expect(copy).not.toMatch(/private|token-value/);
    expect(/[\u4e00-\u9fff]/.test(copy)).toBe(locale === "zh-CN");
    expect(sanitizeRenderedPublishError(copy, { locale })).toBe(copy);
  }
  const copies = PUBLISH_FAILURE_STAGES.map(stage => format(serializePublishFailure({
    stage, code: "PUBLISH_FAILED", reference: "P7K4Q2",
  })));
  expect(new Set(copies).size).toBe(PUBLISH_FAILURE_STAGES.length);
  for (const copy of copies) expect(sanitizeRenderedPublishError(copy, { locale })).toBe(copy);
  const restart = format("mobile: Insufficient restart evidence: no exact control sample at end tick 27");
  expect(restart).toMatch(/重启|Restart/);
  expect(restart).not.toMatch(/触控|touch/);
  expect(format("mobile control failed")).toMatch(/触控|touch/);
});

it.each(["zh-CN", "en-US"])("preserves exact limit copy through Electron and a second render in %s", locale => {
  const wire = "Error invoking remote method 'publish': Error: " + serializePublishFailure(failure);
  expect(parsePublishFailure(wire)).toEqual(failure);
  const copy = formatPublishErrorReason(new Error(wire), { locale });
  expect(copy).toBe(locale === "zh-CN"
    ? "作品包 33.73 MiB，超过当前云端 30 MiB 上限。请减小作品包或联系支持。诊断码 P7K4Q2"
    : "Build size 33.73 MiB exceeds the current cloud limit of 30 MiB. Reduce the build size or contact support. Reference P7K4Q2");
  for (const fake of ["0 MiB", "30 MiB", "9999999999999999 MiB", "33.73 B", secret]) {
    const forged = copy.replace("33.73 MiB", fake);
    expect(sanitizeRenderedPublishError(forged, { locale })).not.toBe(forged);
  }
  const prefix = locale === "zh-CN" ? "发布失败：" : "Publish failed: ";
  for (const message of [
    copy,
    formatPublishErrorReason(serializePublishFailure({ ...failure, code: "FILE_TOO_LARGE", bytes: 16 * 1048576, maxSingleFileBytes: 15 * 1048576 }), { locale }),
    formatPublishErrorReason(serializePublishFailure({ ...failure, code: "COVER_INVALID", bytes: 16 * 1048576, maxCoverBytes: 2 * 1048576 }), { locale }),
    formatPublishErrorReason(serializePublishFailure({ ...failure, code: "TOO_MANY_FILES", fileCount: 65, maxFiles: 64 }), { locale }),
  ]) {
    expect(message).toMatch(/33\.73 MiB|16 MiB|65/);
    expect(sanitizeRenderedPublishError(prefix + message, { locale })).toBe(prefix + message);
    expect(sanitizeRenderedPublishError(prefix + message + secret, { locale })).not.toMatch(/private|token-value/);
  }
});

it("rejects forged fields and never infers counts from free text or malformed values", () => {
  for (const extra of [{ path: secret }, { reference: secret }, { stage: secret }, { code: "__proto__" },
    { totalBytes: -1 }, { maxTotalBytes: 2.7 }, { totalBytes: "35363814" }, { totalBytes: Number.MAX_VALUE }]) {
    const wire = "PM_CLOUD_FAILURE:" + JSON.stringify({ ...failure, ...extra });
    expect(parsePublishFailure(wire)).toBeNull();
    expect(formatPublishErrorReason(wire)).not.toMatch(/MiB|private|token-value/);
  }
  expect(formatPublishErrorReason("[BUNDLE_TOO_LARGE] 123 MiB")).not.toContain("MiB");
  expect(formatPublishErrorReason(serializePublishFailure({ ...failure, maxTotalBytes: 0 }))).not.toContain("MiB");
  expect(formatPublishErrorReason(serializePublishFailure({ ...failure, maxTotalBytes: failure.totalBytes! - 1 }))).toContain("35363814 B");
});

it.each(["zh-CN", "en-US"] as const)("preserves cover, preflight, guard, and wrapped validation messages in %s", locale => {
  const dict = I18N_DICTIONARIES[locale];
  const generic = locale === "zh-CN"
    ? "操作未能完成，请稍后重试。"
    : "The operation could not be completed. Please try again.";
  const safeKeys: readonly I18nKey[] = [
    "pmCloud.cover.unavailable",
    "pmCloud.cover.uploadError",
    "pmCloud.preflight.noRevision",
    "pmCloud.preflight.godotUnsupported",
    "pmCloud.guard.switchingDesc",
    "pmCloud.guard.needsRepairDesc",
    "pmCloud.guard.busyDesc",
    "pmCloud.guard.draftPreviewDesc",
    "pmCloud.guard.degradedSessionDesc",
    "pmCloud.guard.blankDesc",
    "pmCloud.guard.presetDesc",
  ];
  for (const key of safeKeys) {
    const message = dict[key];
    expect(sanitizeRenderedPublishError(message, { locale })).toBe(message);
    expect(sanitizeRenderedPublishError(message, { locale })).not.toBe(generic);
  }

  const innerInvalid = formatPublishErrorReason({ code: "INVALID_REQUEST" }, { locale });
  const wrappedValidation = dict["pmCloud.form.validationGeneric"].replace("{error}", innerInvalid);
  expect(sanitizeRenderedPublishError(wrappedValidation, { locale })).toBe(wrappedValidation);

  const forgedValidation = dict["pmCloud.form.validationGeneric"].replace("{error}", secret);
  expect(sanitizeRenderedPublishError(forgedValidation, { locale })).toBe(generic);

  const innerCoverInvalid = formatPublishErrorReason({ code: "COVER_INVALID" }, { locale });
  const wrappedCapture = dict["pmCloud.cover.captureError"].replace("{error}", innerCoverInvalid);
  expect(sanitizeRenderedPublishError(wrappedCapture, { locale })).toBe(wrappedCapture);
});
