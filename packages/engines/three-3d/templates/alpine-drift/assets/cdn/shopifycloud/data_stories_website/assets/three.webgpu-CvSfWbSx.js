// Keep the controller's existing ESM aliases while sharing the engine's Three instance.
export {
  PostProcessing as a, MeshLambertNodeMaterial as i, IndirectStorageBufferAttribute as n,
  MeshBasicNodeMaterial as r,
} from "../../../../main.js";

import { EventDispatcher, WebGPURenderer } from "../../../../main.js";
export * as c from "../../../../main.js";

// fb-early wraps this prototype to suppress the controller's duplicate render
// loop. Keep those hooks local to the simulation, away from the game's draw.
class SimulationRenderer extends WebGPURenderer {
  render(...args) { return super.render(...args); }
}

// Optional secondary canvas and backend selection for the controller inspector.
class CanvasTarget extends EventDispatcher {
  constructor(domElement) {
    super();
    this.domElement = domElement;
    this.pixelRatio = 1;
    this.width = domElement.width;
    this.height = domElement.height;
  }
  getPixelRatio() { return this.pixelRatio; }
  setPixelRatio(value) { this.pixelRatio = value; this.setSize(this.width, this.height, false); }
  getSize(size) { return size.set(this.width, this.height); }
  getDrawingBufferSize(size) { return size.set(this.domElement.width, this.domElement.height); }
  setSize(width, height, updateStyle = true) {
    this.width = width;
    this.height = height;
    this.domElement.width = Math.floor(width * this.pixelRatio);
    this.domElement.height = Math.floor(height * this.pixelRatio);
    if (updateStyle) {
      this.domElement.style.width = width + "px";
      this.domElement.style.height = height + "px";
    }
    this.dispatchEvent({ type: "resize" });
  }
  dispose() { this.dispatchEvent({ type: "dispose" }); }
}
function WebGLBackend(options) {
  return new WebGPURenderer({ ...options, forceWebGL: true }).backend;
}

export { SimulationRenderer as s, CanvasTarget as t, WebGLBackend as o };
