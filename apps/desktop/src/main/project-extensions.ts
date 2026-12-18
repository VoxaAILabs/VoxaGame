import type { BrowserWindow, Dialog } from "electron";
import { z } from "zod";
import type { StudioWorkerBridge } from "./worker-bridge.js";

const scopeSchema = z.object({ projectId: z.string().min(1), projectSessionId: z.string().uuid() }).strict();
const operations = ["approve", "import", "revoke"] as const;
interface Review { ticket: string; details: string; project: string; workspace: string }
interface Result { action: string; revision?: number; count?: number; targetPath?: string }

/** The only renderer input is an active project handle. Both operation and
 * source come from native UI. Keep the one-use worker ticket in Main. */
export async function manageNativeProjectExtension(
  raw: unknown,
  mainWindow: BrowserWindow,
  dialog: Pick<Dialog, "showMessageBox" | "showOpenDialog">,
  worker: Pick<StudioWorkerBridge, "call">,
  assertCurrent: (scope: z.infer<typeof scopeSchema>) => void,
) {
  const scope = scopeSchema.parse(raw);
  const cancelled = { action: "cancelled" };
  const buttons = ["批准离线模块", "导入工具输出", "撤回全部模块授权", "取消"];
  assertCurrent(scope);
  const choice = await dialog.showMessageBox(mainWindow, {
    type: "question", message: "管理当前项目的离线扩展", buttons, cancelId: 3, defaultId: 3, noLink: true,
    detail: "模块请选择审核包 JSON。工具输出请选择原文件，同目录需有同名 .voxa.json 来源记录。不会下载或启动插件。",
  });
  const action = operations[choice.response];
  if (!action) return cancelled;
  assertCurrent(scope);
  let file: string | undefined;
  if (action !== "revoke") {
    const selected = await dialog.showOpenDialog(mainWindow, {
      title: buttons[choice.response]!, properties: ["openFile"],
      filters: action === "approve" ? [{ name: "审核包", extensions: ["json"] }]
        : [{ name: "已生成的素材", extensions: ["png", "jpg", "jpeg", "webp", "wav", "mp3", "ogg", "flac", "m4a", "glb"] }],
    });
    if (selected.canceled || selected.filePaths.length !== 1) return cancelled;
    file = selected.filePaths[0]!;
    assertCurrent(scope);
  }
  const review = await worker.call<Review>("manageProjectExtension", { ...scope, action, ...(file ? { file } : {}) }, 0);
  let dispatched = false;
  try {
    assertCurrent(scope);
    const detail = [review.workspace, file, review.details].filter(Boolean).join("\n\n");
    if (/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(detail + review.project)) {
      throw new Error("审批信息包含不安全的控制字符");
    }
    const decision = await dialog.showMessageBox(mainWindow, {
      type: "warning", message: `${buttons[choice.response]} · ${review.project}`, detail,
      buttons: ["取消", buttons[choice.response]!], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (decision.response !== 1) return cancelled;
    assertCurrent(scope);
    dispatched = true;
    return await worker.call<Result>("manageProjectExtension", { ...scope, action: "confirm", ticket: review.ticket }, 0);
  } finally {
    if (!dispatched) {
      await worker.call("manageProjectExtension", { ...scope, action: "cancel", ticket: review.ticket }).catch(() => {});
    }
  }
}
