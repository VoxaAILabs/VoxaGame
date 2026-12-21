import icon from "../../../website/assets/brand/voxagame-favicon.svg?inline";
import { parseCreatePath } from "@pressmake/cloud-contract";
import { routeWebShell } from "./router.js";

const root = document.getElementById("app");
if (root) {
  if (!document.documentElement.lang) {
    const create = parseCreatePath(location.pathname);
    const pref = document.cookie.match(/(?:^|;\s*)vg_lang=(zh-CN|en-US)(?:;|$)/)?.[1];
    const lang = new URL(location.href).searchParams.get("lang");
    document.documentElement.lang = /^zh(?:-|$)/i.test(
      (lang && /^(zh|en)(-|$)/i.test(lang) ? lang : null) ??
        pref ??
        (create ? "zh" : navigator.languages.find((l) => /^(zh|en)(-|$)/i.test(l))) ??
        "en",
    )
      ? "zh-CN"
      : "en-US";
  }
  // Both the static Create page and the server-rendered Play feed load this entry.
  const favicon = document.createElement("link");
  favicon.rel = "icon";
  favicon.href = icon;
  document.head.appendChild(favicon);
  void routeWebShell(root, new URL(location.href), {
    studio: root.dataset.studio === "1" || import.meta.env.VITE_STUDIO_ENABLED === "1",
    play: root.dataset.play === "1" || import.meta.env.VITE_PLAY_FEED_ENABLED === "1",
  });
}
