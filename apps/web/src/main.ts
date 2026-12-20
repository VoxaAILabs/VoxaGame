import { routeWebShell } from "./router.js";

const root = document.getElementById("app");
if (root) {
  void routeWebShell(root, new URL(location.href), {
    studio: root.dataset.studio === "1" || import.meta.env.VITE_STUDIO_ENABLED === "1",
    play: root.dataset.play === "1" || import.meta.env.VITE_PLAY_FEED_ENABLED === "1",
  });
}
