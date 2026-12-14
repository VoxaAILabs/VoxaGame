import { Group } from "three";
import { expect, it } from "vitest";
import { collectNamedSockets, createConfiguredGltfLoader } from "./actor-loader.js";

it("keeps Draco enabled and resolves authored controls without renaming animation targets", () => {
  expect(createConfiguredGltfLoader()).toHaveProperty("dracoLoader.decodeDracoFile", expect.any(Function));
  const root = new Group();
  for (const name of ["Wheel_FL", "wheel_fr", "WHEEL_RL", "wheel_RR", "CTRL_Steer", "Socket_Light"]) {
    const node = new Group();
    node.name = name;
    root.add(node);
  }
  const sockets = collectNamedSockets(root);
  for (const node of root.children) {
    expect(sockets[node.name.toUpperCase()]).toBe(node);
    expect(sockets[node.name.toLowerCase()]).toBe(node);
  }
  sockets.wheel_fl!.rotation.x += 1;
  expect(root.getObjectByName("Wheel_FL")!.rotation.x).toBe(1);
});
