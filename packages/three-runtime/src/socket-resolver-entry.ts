import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
export { resolveActorSockets } from "./socket-resolver.js";

// Studio Host supplies a geometry-free hierarchy. Keep decoder imports out of
// the Node bundles and the parser out of the resolver used by game scenes.
export async function parseSocketHierarchy(json: string) {
  return (await new GLTFLoader().parseAsync(json, "")).scene;
}
