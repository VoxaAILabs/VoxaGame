import icon from "../../../website/assets/brand/voxagame-favicon.svg?inline";
import { routeWebShell } from "./router.js";

const root = document.getElementById("app");
if (root) {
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
