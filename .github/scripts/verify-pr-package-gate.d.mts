export interface PrPackageGatePlanInput {
  runUnitAndTypecheck: boolean;
  runBrowserGates: boolean;
  runPackageAndSmoke: boolean;
  sharedBuilds: ReadonlyArray<{ label?: string }>;
  sharedLabels: readonly string[];
  browserShards: ReadonlyArray<{ shard?: string; label?: string }>;
}

export interface PrPackageGateNeedsInput {
  plan: string;
  sharedBuild: string;
  unitAndTypecheck: string;
  browserGates: string;
  blenderSeatbelt: string;
  prPackageAndSmokeCandidate: string;
}

export interface PrPackageGateCandidateInput {
  verifiedSha: string;
  verifiedDistSha256: string;
  verifiedBuildArtifact: string;
  verifiedPlatform: string;
  verifiedLabel: string;
  verifiedSmokePassed: string;
}

export interface SharedBuildDigestInput {
  distSha256File?: string | null | undefined;
  actualDistTarSha256?: string | null | undefined;
}

export interface PrPackageGateInput {
  eventName: string;
  githubSha: string;
  matrixLabel: string;
  matrixPlatform: string;
  plan: PrPackageGatePlanInput;
  needs: PrPackageGateNeedsInput;
  expectedBuildArtifact: string;
  candidate: PrPackageGateCandidateInput;
  sharedBuildDigest?: SharedBuildDigestInput | null | undefined;
}

export interface PrPackageGateCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PrPackageGateResult {
  ok: boolean;
  errors: string[];
  checks: PrPackageGateCheck[];
}

export declare function isBlenderSeatbeltPlanned(options: {
  runUnitAndTypecheck: boolean;
  browserShards: ReadonlyArray<{ shard?: string }>;
}): boolean;

export declare function sha256File(filePath: string): string;

export declare function readSharedBuildDigest(
  sharedBuildDir: string,
): { distSha256File: string | null; actualDistTarSha256: string | null } | null;

export declare function evaluatePrPackageGate(input: PrPackageGateInput): PrPackageGateResult;

export declare function formatPrPackageGateSummaryMarkdown(result: PrPackageGateResult): string;

export declare function evaluatePrPackageGateFromEnv(
  env?: Readonly<Record<string, string | undefined>>,
): PrPackageGateResult;
