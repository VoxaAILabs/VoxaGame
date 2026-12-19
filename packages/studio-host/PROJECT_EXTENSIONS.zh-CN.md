# 项目离线扩展

打开 Phaser 或 Three 工程，在「设置 → 创作偏好」开启开发者模式。进入同页「插件扩展」，点「管理离线模块与工具输出」。如果列表尚未刷新，点「刷新插件列表」。文件选择与最终确认均由桌面系统对话框处理。请把审核包和导出的源文件放在工程目录以外。

## 批准浏览器模块

1. 选择「批准离线模块」并选取已审查的本地 JSON 审核包。核对项目目录、文件路径、模块名、版本、来源声明、许可证与 SHA-256。摘要可以核对内容完整性，发布者身份和许可仍需自行核实。仅批准你信任并已检查过的代码。
2. 在工程的 `voxa.project.json` 中保留入口、样式和 worker 设置，将每个要使用的模块及其传递依赖的名称与摘要写入 `dependencies`。如果用创作助手编辑，可以请它先用 `dependencyRequests` 声明名称和确切版本，再根据宿主返回的授权清单补全锁。请求本身没有授权效果。
3. 在项目代码中按模块名导入，照常保存并验证。只会从本项目已批准的本地内容构建。复制工程、改变工作目录或换用其他设备需要重新授权。
4. 要撤回，选择「撤回全部模块授权」并核对本项目的列表。撤回会中断当前操作，清除构建复用。已经保存的版本保留。下次构建前请删除失效的导入与锁，或重新审批受信版本。

一个最小审核包如下。此例只提供一个纯函数，实际使用时请替换成确有使用权的内容。

```json
{
  "version": 1,
  "modules": [{
    "digest": "7c30430f5007317958f637c991f82166d7d252e0f252db36558ac1ad52179115",
    "module": {
      "name": "local-scale",
      "version": "1.0.0",
      "platform": "browser",
      "capability": "math",
      "license": "MIT",
      "origin": "audit fixture",
      "imports": {},
      "source": "export const scale = (x:number) => x * 2;"
    }
  }]
}
```

审核包制作者可用两个 Web 引擎导出的 `reviewedModuleDigest(module)` 计算摘要。它绑定来源、许可、代码和依赖摘要，不能用 JSON 文件的原始字节摘要代替。多个模块可以放在同一个包内，`imports` 中的依赖也需要受审。

此例在使用默认入口的新工程中对应以下描述文件。已有描述文件只合并对应字段。

```json
{
  "version": 1,
  "entry": "src/main.ts",
  "style": "src/style.css",
  "dependencies": {
    "local-scale": "7c30430f5007317958f637c991f82166d7d252e0f252db36558ac1ad52179115"
  }
}
```

## 导入专业工具已生成的素材

1. 工具应已在应用用户数据目录的 `plugins/<工具 ID>/pressmake-plugin.json` 中登记声明式 `assetGenerators` 条目，并附上该条目引用的本地配置。插件列表显示清单所在目录。工程自带的插件清单不能为输出提供信任依据。
2. 选「导入工具输出」，选择图片、音频或 GLB 原文件。例如 `scene.png` 应附同目录 `scene.png.voxa.json`。下面的 `outputSha256` 替换为素材原始字节的 64 位小写十六进制 SHA-256，`pluginId` 和 `generatorId` 应与用户目录的清单匹配。来源用 `local` 或 `downloads`，后者指已有的下载文件。
3. 核对当前项目、工具、来源、署名、许可、摘要及目标位置后确认。宿主把已验文件放入独立临时库，在候选版本中按正常素材库流程导入，并核对真实构建产物。不会启动插件、联网下载或生成收费素材。
4. 成功后新版本含 `assets/tool-imports/` 下的素材、`CREDITS.md` 署名和 `art-source/tool-imports/` 下的来源与权限记录。导入会新增项目素材。需要显示或播放时再在游戏中引用它，已有槽位不会被自动替换。

```json
{
  "version": 1,
  "pluginId": "canvas-tool",
  "generatorId": "draw",
  "outputSha256": "<素材的 SHA-256>",
  "source": "local",
  "attribution": { "license": "CC0", "author": "Local artist" }
}
```
