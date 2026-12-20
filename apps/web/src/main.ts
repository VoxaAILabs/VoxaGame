import { routeWebShell } from "./router.js";

const root = document.getElementById("app");
if (root) {
  void routeWebShell(root, new URL(location.href), {
    studio: import.meta.env.VITE_STUDIO_ENABLED === "1",
    play: import.meta.env.VITE_PLAY_FEED_ENABLED === "1",
  });
}
