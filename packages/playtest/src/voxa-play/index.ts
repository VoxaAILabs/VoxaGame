import type { PlayDeclarations } from "@pressmake/protocol/play";

export interface PlayCheckInput {
  readonly artifactDigest: string;
  readonly challenge: string;
  readonly policyVersion: string;
  readonly deviceProfile: string;
  readonly declarations: PlayDeclarations;
}
