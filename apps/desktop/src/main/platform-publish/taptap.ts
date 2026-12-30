import type { Context, PublishTransport } from "./handoff.js";
import { ToolError } from "./tools.js";

function ids({ config }: Context) {
  if (!config.devId || !config.appId) throw new ToolError("INVALID_REQUEST");
  return ["--dev-id", config.devId, "--app-id", config.appId];
}
function supportsH5(output: string) {
  try {
    const result = JSON.parse(output);
    const data = result.data ?? result;
    const types: unknown = data.package_types ?? data.available_package_types ?? data.types ?? data;
    return result.ok !== false && Array.isArray(types) &&
      types.some(item => /^(?:h5)$/i.test(typeof item === "string" ? item : item?.type ?? item?.package_type));
  } catch { return false; }
}

export const taptap: PublishTransport = {
  portal: "https://developer.taptap.cn/",
  download: "https://developer.taptap.cn/v3/cli/",
  detect: tools => tools.taptap,
  capabilities: tools => ({
    tool: tools.taptap ? "available" : "missing", openTool: false, preview: false, upload: !!tools.taptap,
  }),
  async prepare(ctx) {
    const scope = ids(ctx);
    const auth = await ctx.run(["auth", "status"]);
    if (!auth || /(?:unauthenticated|not logged in|false|expired|signed out)/i.test(auth)) throw new ToolError("SIGN_IN");
    const schema = await ctx.run(["schema", "package-management", "get-available-package-types"]);
    const help = await ctx.run(["upload-h5-package", "--help"]);
    if (!schema.includes("get-available-package-types") || !help.includes("--dry-run") || !help.includes("--yes")) {
      throw new ToolError("NO_TOOL");
    }
    const types = await ctx.run(["package-management", "get-available-package-types", ...scope]);
    if (!supportsH5(types)) throw new ToolError("NO_H5");
    await ctx.run(["upload-h5-package", ctx.zip, ...scope, "--dry-run"]);
  },
  upload: ctx => ctx.run(["upload-h5-package", ctx.zip, ...ids(ctx), "--yes"]),
  async status(ctx, remoteId) {
    const versions = await ctx.run(["package-management", "list-h5-packages", ...ids(ctx)]);
    return new RegExp('"version_id"\\s*:\\s*"?' + remoteId + '(?="|,|\\s|})').test(versions);
  },
};
