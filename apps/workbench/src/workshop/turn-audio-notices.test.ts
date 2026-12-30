import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setActiveWorkbenchLocale } from "../i18n/runtime-locale.js";
import { formatWorkshopAudioNoticeCopy } from "./media-tasks-and-ai-gen.js";
import { projectAudioRuntimeEventNotice, projectWorkbenchTurnAudioNotice } from "./turn-audio-notices.js";

const source = { projectSessionId: "session-1", kind: "music", operationId: "op-1" } as const;

describe("turn audio notices", () => {
  beforeEach(() => setActiveWorkbenchLocale("en-US"));
  afterEach(() => setActiveWorkbenchLocale(null));

  it("preserves a custom provider across a zh-CN plan failure and its en-US runtime projection", () => {
    setActiveWorkbenchLocale("zh-CN");
    const job = projectWorkbenchTurnAudioNotice({
      ...source,
      outcome: "failed",
      provider: "Acme",
      httpStatus: 402,
      providerErrorCode: "subscription_required",
    });
    expect(job.message).toMatch(/\p{Script=Han}/u);
    expect(job.message).toContain("Acme");
    expect(job.failureKind).toBe("plan_required");
    const event = { ...source, state: "failed", summary: job.message } as const;
    expect(projectAudioRuntimeEventNotice(event).message).toBe(job.message);

    setActiveWorkbenchLocale("en-US");
    expect(projectAudioRuntimeEventNotice(event)).toEqual({
      dedupeKey: job.dedupeKey,
      outcome: "failed",
      message: "Your current Acme plan does not include music generation. Upgrade your plan or try built-in music.",
      providerLabel: "Acme",
      failureKind: "plan_required",
      showProviderAction: false,
      showWorkshopAction: true,
    });
  });

  it.each([
    ["Generating built-in preview music.", "Built-in Audio"],
    ["Built-in Preview · Original ElevenLabs job unfinished", "Built-in Audio"],
    ["Waiting for ELEVENLABS", "ElevenLabs"],
    ["minimax music", "MiniMax Audio"],
    ["FAL.AI job", "fal.ai SFX & Music"],
    ["NotElevenLabs", "External Audio Provider"],
  ])("identifies the provider in %s", (summary, providerLabel) => {
    const notice = projectAudioRuntimeEventNotice({ ...source, state: "pending", summary });
    expect(notice.providerLabel).toBe(providerLabel);
    expect(notice.showProviderAction).toBe(false);
  });

  it("localizes built-in and unnamed zh-CN jobs without treating generic labels as provider names", () => {
    setActiveWorkbenchLocale("zh-CN");
    const pending = { kind: "sfx", outcome: "pending" } as const;
    const builtin = formatWorkshopAudioNoticeCopy({ ...pending, providerId: "pressmake-procedural" });
    const unnamed = formatWorkshopAudioNoticeCopy(pending);
    setActiveWorkbenchLocale("en-US");
    const event = { ...source, kind: "sfx", state: "pending" } as const;
    expect(projectAudioRuntimeEventNotice({ ...event, summary: builtin })).toMatchObject({
      providerLabel: "Built-in Audio",
      message: "Generating built-in preview SFX.",
    });
    expect(projectAudioRuntimeEventNotice({ ...event, summary: unnamed })).toMatchObject({
      providerLabel: "External Audio Provider",
      message: "External Audio Provider received the request. Track progress in Audio Tasks.",
    });
    expect(projectWorkbenchTurnAudioNotice({ ...source, ...pending }).showProviderAction).toBe(true);
  });

  it("scrubs model, summary and error credentials while retaining the failure and recovery actions", () => {
    const errorMessage = "authorization: Bearer private_error_value";
    const job = projectWorkbenchTurnAudioNotice({
      ...source,
      outcome: "failed",
      provider: "elevenlabs",
      model: " music_v2 sk_private_model_value ",
      errorMessage,
    });
    const runtime = projectAudioRuntimeEventNotice({
      ...source,
      state: "failed",
      summary: "ElevenLabs offline ?api_key=private_summary_value",
      errorMessage,
    });
    expect(job.subtext).toContain("ElevenLabs · music_v2");
    expect(runtime.message).toContain("ElevenLabs offline");
    for (const notice of [job, runtime]) {
      expect(JSON.stringify(notice)).not.toContain("private_");
      expect(notice.failureKind).toBe("connection_or_unavailable");
      expect(notice.showProviderAction).toBe(true);
      expect(notice.showWorkshopAction).toBe(true);
    }
  });

  it("redacts a long credential before limiting the runtime error used for classification", () => {
    const notice = projectAudioRuntimeEventNotice({
      ...source,
      state: "failed",
      summary: "ElevenLabs unavailable",
      errorMessage: "Bearer " + "private_token".repeat(30) + " HTTP 429",
    });
    expect(notice.failureKind).toBe("rate_limited");
    expect(notice.message).toContain("rate-limited");
    expect(notice.showProviderAction).toBe(false);
    expect(JSON.stringify(notice)).not.toContain("private_token");
  });

  it.each(["verified", "fallback_preview"] as const)("maps %s to the same completed job key", (state) => {
    const job = projectWorkbenchTurnAudioNotice({ ...source, outcome: "completed" });
    const runtime = projectAudioRuntimeEventNotice({ ...source, state, summary: "Ready" });
    expect(runtime.outcome).toBe("completed");
    expect(runtime.dedupeKey).toBe(job.dedupeKey);
    expect(runtime.showProviderAction).toBe(false);
    expect(runtime).not.toHaveProperty("failureKind");
  });

  it("keys retries by session, kind, operation and outcome independent of summary or locale", () => {
    const event = { ...source, state: "unknown_outcome", summary: "Checking" } as const;
    const { dedupeKey } = projectAudioRuntimeEventNotice(event);
    expect(dedupeKey).toBe('["session-1","music","op-1","unknown_outcome"]');
    setActiveWorkbenchLocale("zh-CN");
    expect(projectAudioRuntimeEventNotice({ ...event, summary: "Retry" }).dedupeKey).toBe(dedupeKey);
    for (const change of [
      { projectSessionId: "session-2" },
      { kind: "sfx" },
      { operationId: "op-2" },
      { state: "failed" },
    ] as const) {
      expect(projectAudioRuntimeEventNotice({ ...event, ...change }).dedupeKey).not.toBe(dedupeKey);
    }
  });
});
