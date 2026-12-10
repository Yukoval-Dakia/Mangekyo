import {
  FactNotFoundError, isFactUnavailable, readSlotDerivations,
  type FactId, type ReadContext, type Tick,
} from '@mangekyo/kernel';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { asReadTx, isTick, optionalRecord } from './validation.ts';
import type { WorkspaceFactInput } from './workspace-entry-values.ts';

export type DigestSourceRef = WorkspaceFactInput;
export type ForegroundDigest = { id: string; kind: 'companion_completed'; summary: string; sourceRefs: DigestSourceRef[] };

export function buildForegroundDigest(
  id: string,
  inputs: readonly { readonly kind: string; readonly id?: FactId; readonly rev?: number; readonly accessEpoch?: Tick; readonly mode?: string }[],
  sourceIds: readonly string[], summary: string,
): ForegroundDigest {
  const allowed = new Set([id, ...sourceIds]);
  const sourceRefs = inputs.filter((entry): entry is DigestSourceRef =>
    entry.kind === 'fact' && typeof entry.id === 'string' && typeof entry.rev === 'number' &&
    typeof entry.accessEpoch === 'string' && (entry.mode === 'pinned' || entry.mode === 'following') && allowed.has(entry.id));
  return {
    id, kind: 'companion_completed', summary,
    sourceRefs: [...new Map(sourceRefs.map(ref => [`${ref.id}:${ref.rev}:${ref.accessEpoch}:${ref.mode}`, ref])).values()],
  };
}

export async function readAuthorizedForegroundDigests(
  tx: ActivityEvidenceReadScope,
  slotType: string,
  afterTick: string,
  read: Pick<ReadContext, 'fact'>,
  isManifestValid: (manifest: unknown) => Promise<boolean>,
) {
  if (!isTick(afterTick) || BigInt(afterTick) > 9223372036854775807n) throw new Error('Digest 游标无效。');
  const rows = (
    await readSlotDerivations(asReadTx(tx), {
      slotTypes: [slotType], currentOnly: true, afterEffectiveTick: afterTick as Tick, order: 'effective_asc',
    })
  ).flatMap(r => {
    const val = optionalRecord(r.value);
    return r.effectiveTick !== null && val && Object.hasOwn(val, 'foregroundDigest')
      ? [{ digest: val.foregroundDigest as ForegroundDigest, manifest: r.manifest, tick: r.effectiveTick }] : [];
  }).slice(0, 24);
  const digests: (ForegroundDigest & { readonly tick: Tick })[] = [];
  for (const row of rows) {
    if (!await isManifestValid(row.manifest)) continue;
    try {
      let visible = true;
      for (const ref of row.digest.sourceRefs) {
        const fact = await read.fact(ref.id, ref.mode === 'pinned' ? { mode: 'pinned', rev: ref.rev } : { mode: 'following' });
        if (fact.ref.rev !== ref.rev || fact.accessEpoch !== ref.accessEpoch) {
          visible = false;
          break;
        }
      }
      if (visible) digests.push({ ...row.digest, tick: row.tick });
    } catch (error) {
      if (!(error instanceof FactNotFoundError || isFactUnavailable(error))) throw error;
    }
  }
  return { digests, nextAfterTick: rows.at(-1)?.tick ?? afterTick };
}
