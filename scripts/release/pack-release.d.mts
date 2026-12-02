export type PackedVerification = { status: 'verified' | 'unverified'; verifiedAt: string | null; gates: Record<string, unknown> };
export type PackedManifest = {
  releaseId: string; commitSha: string; version: string; temporalBuildId: string; minSchemaVersion: number; maxSchemaVersion: number; verification: PackedVerification;
};
export function packRelease(input: { releaseDir: string; commitSha: string; verification?: PackedVerification | null; buildId?: string | undefined }): Promise<PackedManifest>;
