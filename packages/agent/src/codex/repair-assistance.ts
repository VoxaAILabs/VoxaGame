import type { AiRepairFeedback } from "@pressmake/protocol";
import { asRecord, type CodexAppServer } from "./app-server.js";

// The assistant sees a closed vocabulary, not project files, prior turns,
// screenshots, paths, raw errors or tool output. Its reply has no authority.
const checks = {
  dependencies: "Check import resolution and existing local dependencies before changing code.",
  types: "Reconcile caller and callee types, including nullable values and overloads.",
  syntax: "Check the earliest parse error and the preceding block before downstream failures.",
  lifecycle: "Trace initialization, event subscription order and cleanup on restart.",
  assets: "Check the local manifest, asset names, decoding and ready state.",
  input: "Verify focus, input mapping, press and release at the failing viewport.",
  state: "Trace state transitions from input through simulation and visible feedback.",
  timing: "Check frame pacing, delta time and ordering of asynchronous callbacks.",
  rendering: "Check viewport, camera, visibility, scale and layering at the failing frame.",
  physics: "Verify collider bounds, world scale, contact filters and update order.",
};

export function diagnosticTask(feedback: AiRepairFeedback) {
  const text = [feedback.summary, ...feedback.details.slice(0, 32)].join("\n");
  const signatures = {
    import: /import|module|resolve|模块/i, typeMismatch: /type|类型|assignable/i,
    parse: /syntax|unexpected|parse|语法/i, missingValue: /undefined|null|not defined/i,
    load: /load|texture|asset|资源/i, controls: /input|keyboard|touch|pointer|触控|按键/i,
    simulation: /state|score|progress|反馈|状态/i, slow: /frame|timeout|slow|超时|卡顿/i,
    visibility: /canvas|viewport|camera|blank|画面|镜头/i, contact: /collision|physics|overlap|碰撞/i,
  };
  return JSON.stringify({
    stage: ["validation", "playtest", "build"].find(s => s === feedback.stage),
    symptoms: Object.entries(signatures).filter(([, re]) => re.test(text)).map(([name]) => name),
    codes: [...new Set(text.match(/\bTS\d{4,5}\b/g) ?? [])].slice(0, 12),
    choices: checks,
  });
}

export function readAdvice(text: string): string | undefined {
  if (text.length > 256) return;
  try {
    const ids: unknown = JSON.parse(text);
    if (!Array.isArray(ids) || !ids.length || ids.length > 3 ||
        !ids.every(id => typeof id === "string" && Object.hasOwn(checks, id))) return;
    return "Read-only diagnostic suggestions. Verify against the actual failure.\n" +
      [...new Set(ids)].map(id => checks[id as keyof typeof checks]).join("\n");
  } catch { return; }
}

export function supportsRepairAssistance(cfg: Record<string, unknown> | undefined) {
  const features = asRecord(cfg?.features);
  return cfg && asRecord(cfg.agents)?.enabled === false && features?.multi_agent === false &&
    features.multi_agent_v2 === false && (!cfg.model_provider || cfg.model_provider === "openai") &&
    !cfg.profile && !cfg.openai_base_url && (!cfg.chatgpt_base_url || cfg.chatgpt_base_url === "https://chatgpt.com/backend-api/") &&
    !cfg.instructions && !cfg.developer_instructions && !cfg.base_instructions && !cfg.model_instructions_file &&
    !cfg.hooks && !cfg.skills && (!cfg.notify || Array.isArray(cfg.notify) && !cfg.notify.length) &&
    [cfg.mcp_servers, cfg.plugins, cfg.model_providers].every(table => !table || Object.keys(table).length === 0);
}

export async function verifyAssistanceThread(server: CodexAppServer, threadId: string) {
  const result = await server.request<{ data?: { name: string; enabled: boolean }[] }>(
    "experimentalFeature/list", { threadId, limit: 200 }, 10_000);
  const flags = new Map(result?.data?.map(flag => [flag.name, flag.enabled]));
  for (const name of ["multi_agent", "multi_agent_v2", "shell_tool", "apps", "plugins", "hooks", "image_generation", "code_mode",
    "code_mode_host", "view_image", "browser_use", "computer_use"]) {
    if (flags.get(name) !== false) throw new Error("Unverified read-only assistance");
  }
}
