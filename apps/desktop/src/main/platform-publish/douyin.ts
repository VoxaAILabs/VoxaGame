import type { PublishTransport } from "./handoff.js";
import { ToolError } from "./tools.js";

export const douyin: PublishTransport = {
  portal: "https://developer.open-douyin.com/console",
  download: "https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/dev-tools/developer-instrument-update-and-download",
  detect: (tools, action) => action === "openTool" ? tools.douyin : tools.tmg,
  capabilities: tools => ({
    tool: tools.tmg || tools.douyin ? "available" : tools.tma ? "tmaOnly" : "missing",
    openTool: !!tools.douyin, preview: !!tools.tmg, upload: !!tools.tmg,
  }),
  async prepare({ action, run }) {
    if (action === "openTool") return;
    const help = await run([action, "--help"]);
    const flags = action === "preview" ? ["-o"] : ["-v", "-c"];
    if (!help.includes(action) || !flags.every(flag => help.includes(flag))) throw new ToolError("NO_TOOL");
  },
  // Launch the installed IDE for manual import. The MiniGame CLI has no open command.
  open: ctx => ctx.run([]),
  preview: ctx => ctx.run(["preview", "-o", ctx.qr, ctx.project]),
  upload: ctx => ctx.run(["upload", "-v", ctx.version, "-c", ctx.notes, ctx.project]),
};
