import type { PlayDeclarations, VoxaPlayEnvelope } from "@pressmake/protocol/play";

// Implemented inside one untrusted game document. No host bridge crosses the boundary.
export interface VoxaPlayRuntime {
  readonly declarations: PlayDeclarations;
  receive(message: VoxaPlayEnvelope): void;
  dispose(): void;
}
