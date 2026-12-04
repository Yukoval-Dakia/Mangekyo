import { createHash } from 'node:crypto';
import { canonicalJsonString } from './commands/canonical.ts';
import type { ReadTransaction } from './db/types.ts';
import { parseManifest, type Manifest, type ManifestInput } from './derivations/manifest.ts';
import { revalidateManifest } from './derivations/revalidate.ts';
import { deletionWatermark } from './lifecycle.ts';

export type SpeculativeWitness = ManifestInput;
export type SpeculativeManifestRecord = {
  readonly manifest: Manifest;
  readonly basisDigest: string;
  readonly deletionWatermark: string;
  readonly capturedAt: string;
};
export type SpeculativeRevalidationFailureReason = 'digest_mismatch' | 'watermark_advanced' | 'manifest_invalid' | 'stale_following';
export type SpeculativeRevalidationResult =
  | { readonly valid: true; readonly freshness: 'current' | 'behind'; readonly basisDigest: string; readonly deletionWatermark: string }
  | { readonly valid: false; readonly reason: SpeculativeRevalidationFailureReason; readonly detail: string; readonly basisDigest: string; readonly deletionWatermark: string };

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const canonicalWitnessList = (inputs: readonly ManifestInput[]): ManifestInput[] =>
  inputs
    .map(i => (i.kind === 'range' ? { ...i, members: [...i.members].sort((a, b) => cmp(a.slotKey, b.slotKey)) } : i))
    .map(item => ({ item, key: canonicalJsonString(item) }))
    .sort((a, b) => cmp(a.key, b.key))
    .map(e => e.item);

const isWitnessList = (v: Manifest | readonly SpeculativeWitness[]): v is readonly SpeculativeWitness[] => Array.isArray(v);

/** Deterministic 64-hex SHA-256 basis digest over a Manifest or sorted witness list. */
export function computeBasisDigest(manifestOrWitnesses: Manifest | readonly SpeculativeWitness[]): string {
  const payload = isWitnessList(manifestOrWitnesses)
    ? { witnesses: canonicalWitnessList(manifestOrWitnesses) }
    : { version: manifestOrWitnesses.version, learner: manifestOrWitnesses.learner, purpose: manifestOrWitnesses.purpose, gatherTick: manifestOrWitnesses.gatherTick, inputs: canonicalWitnessList(manifestOrWitnesses.inputs) };
  return createHash('sha256').update(canonicalJsonString(payload)).digest('hex');
}

/** Validate a manifest, snapshot the learner's deletion watermark, and freeze its basis digest. */
export async function captureSpeculativeManifest(
  tx: ReadTransaction, rawManifest: unknown, capturedAt = new Date().toISOString(),
): Promise<SpeculativeManifestRecord> {
  const manifest = parseManifest(rawManifest);
  return { manifest, basisDigest: computeBasisDigest(manifest), deletionWatermark: await deletionWatermark(tx), capturedAt };
}

/** Fail-closed revalidation gate for speculative outputs prior to presentation or commit. */
export async function revalidateSpeculativeManifest(
  tx: ReadTransaction,
  record: SpeculativeManifestRecord,
  options: { readonly requireCurrent?: boolean; readonly purpose?: string } = {},
): Promise<SpeculativeRevalidationResult> {
  const manifest = parseManifest(record.manifest);
  const basisDigest = computeBasisDigest(manifest);
  const currentWatermark = await deletionWatermark(tx);
  const fail = (reason: SpeculativeRevalidationFailureReason, detail: string): SpeculativeRevalidationResult =>
    ({ valid: false, reason, detail, basisDigest, deletionWatermark: currentWatermark });

  if (basisDigest !== record.basisDigest) return fail('digest_mismatch', 'Speculative manifest basisDigest does not match manifest contents');
  if (BigInt(currentWatermark) !== BigInt(record.deletionWatermark)) {
    return fail('watermark_advanced', `Deletion watermark advanced from ${record.deletionWatermark} to ${currentWatermark}`);
  }
  const verdict = await revalidateManifest(tx, manifest, options.purpose ?? manifest.purpose);
  if (verdict.kind === 'invalid') return fail('manifest_invalid', verdict.reason);
  if (options.requireCurrent && verdict.freshness !== 'current') {
    return fail('stale_following', 'Speculative manifest is behind current learner state');
  }
  return { valid: true, freshness: verdict.freshness, basisDigest, deletionWatermark: currentWatermark };
}
