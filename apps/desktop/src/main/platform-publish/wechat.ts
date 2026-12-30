import path from "node:path";
import type { PublishTransport } from "./handoff.js";
import { ToolError } from "./tools.js";

export const wechat: PublishTransport = {
  portal: "https://mp.weixin.qq.com/",
  download: "https://developers.weixin.qq.com/minigame/dev/devtools/download.html",
  // miniprogram-ci alone cannot authorize an upload. No private keys are requested or provisioned.
  detect: tools => tools.wechat,
  capabilities: tools => ({
    openTool: !!tools.wechat, preview: !!tools.wechat, upload: !!tools.wechat,
    tool: tools.wechat ? "available" : tools.batch || tools.ci ? "manual" : "missing",
  }),
  async prepare({ run, action }) {
    const help = await run(["--help"]);
    if (!/\bislogin\b/.test(help) || !help.includes(action === "openTool" ? "open" : action)) throw new ToolError("NO_TOOL");
    // islogin goes through the IDE service. Never change the user's port settings.
    const login = await run(["islogin"]);
    if (!/["']?(?:islogin|login)["']?\s*:\s*true\b/i.test(login)) throw new ToolError("SIGN_IN");
  },
  open: ctx => ctx.run(["open", "--project", ctx.project]),
  preview: ctx => ctx.run(["preview", "--project", ctx.project, "--qr-format", "image", "--qr-output", ctx.qr]),
  upload: ctx => ctx.run(["upload", "--project", ctx.project, "-v", ctx.version, "-d", ctx.notes,
    "-i", path.join(ctx.cwd, "receipt.json")]),
};
