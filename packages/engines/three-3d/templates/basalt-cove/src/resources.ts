import * as T from "three/webgpu";

// Each coast owns its scene and its loaders. Neither coast borrows GPU objects
// from the other. Mesh clones within a coast do share geometry and materials.
export class CoastResources {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly world = new T.Scene();
  readonly maps: Record<string, T.Texture> = {};
  private readonly objects = new Set<{ dispose(): void }>();
  private readonly roots = new Set<T.Object3D>([this.world]);
  private deadline = 0;

  constructor(readonly background: boolean) {}

  own<R extends { dispose(): void }>(resource: R) {
    this.objects.add(resource);
    return resource;
  }

  // A GLTF parse may complete after a sibling request failed or teardown ran.
  track(root: T.Object3D) {
    if (this.signal.aborted) {
      this.collect(root);
      this.release();
      this.signal.throwIfAborted();
    }
    this.roots.add(root);
  }

  // Give driving a frame between slices of the terrain and water builds.
  async checkpoint() {
    this.signal.throwIfAborted();
    if (!this.background || performance.now() < this.deadline) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        cancelAnimationFrame(id);
        this.signal.removeEventListener("abort", finish);
        resolve();
      };
      const id = requestAnimationFrame(finish);
      this.signal.addEventListener("abort", finish, { once: true });
    });
    this.signal.throwIfAborted();
    this.deadline = performance.now() + 6;
  }

  private collect(root: T.Object3D) {
    // Three owns an extra sky mesh outside the scene graph, tied to this node.
    if (root instanceof T.Scene && root.backgroundNode) this.own(root.backgroundNode);
    root.traverse((o) => {
      if (o instanceof T.DirectionalLight) this.own(o.shadow);
      if (!(o instanceof T.Mesh)) return;
      if (o instanceof T.InstancedMesh) this.own(o);
      this.own(o.geometry);
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        this.own(m);
        for (const v of Object.values(m)) if (v instanceof T.Texture) this.own(v);
      }
    });
    root.clear();
  }

  private release() {
    for (const item of this.objects) item.dispose();
    this.objects.clear();
  }

  dispose() {
    if (this.signal.aborted) return;
    this.controller.abort();
    for (const scene of this.roots) this.collect(scene);
    this.roots.clear();
    for (const t of Object.values(this.maps)) this.own(t);
    this.release();
  }
}
