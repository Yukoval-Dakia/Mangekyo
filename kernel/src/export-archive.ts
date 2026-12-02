import type { LearnerId, ReadTransaction } from './db/types.ts';
import type { Json } from './declarations/types.ts';
import { deletionWatermark } from './lifecycle.ts';

export const LEARNER_ARCHIVE_SCHEMA_VERSION = 'mangekyo.learner-archive.v1' as const;
export const LEARNER_ARCHIVE_OMISSIONS = ['permanently_erased', 'ephemeral_24h'] as const;

export type ExportedFactRevision = {
  readonly rev: number;
  readonly kind: string;
  readonly author: string;
  readonly purpose: readonly string[];
  readonly sticky: boolean;
  readonly sourceDerivationId: string | null;
  readonly tick: string;
  readonly correctsRev: number | null;
  readonly data: Json;
};

export type ExportedFact = {
  readonly id: string;
  readonly type: string;
  readonly currentRev: number;
  readonly accessEpoch: string;
  readonly purpose: readonly string[];
  readonly sticky: boolean;
  readonly createdTick: string;
  readonly changedTick: string;
  readonly value: Json | null;
  readonly revisions: readonly ExportedFactRevision[];
};

export type ExportedDerivation = {
  readonly id: string;
  readonly slotType: string;
  readonly slotKey: string;
  readonly deriver: string;
  readonly lifecycle: string;
  readonly freshness: string;
  readonly isShadow: boolean;
  readonly purpose: string | null;
  readonly gatherTick: string;
  readonly effectiveTick: string | null;
  readonly selectionEndedTick: string | null;
  readonly invalidatedTick: string | null;
  readonly manifest: Json;
  readonly value: Json;
};

export type LearnerArchive = {
  readonly schemaVersion: typeof LEARNER_ARCHIVE_SCHEMA_VERSION;
  readonly exportedAt: string;
  readonly learnerId: string;
  readonly deletionWatermark: string;
  readonly omissions: typeof LEARNER_ARCHIVE_OMISSIONS;
  readonly summary: {
    readonly factCount: number;
    readonly revisionCount: number;
    readonly derivationCount: number;
    readonly activeDerivationCount: number;
    readonly historicalDerivationCount: number;
    readonly omittedErasedCount: number;
    readonly omittedRetractedCount: number;
  };
  readonly facts: readonly ExportedFact[];
  readonly derivations: readonly ExportedDerivation[];
  readonly recoveryNotes: readonly string[];
};

type FactRow = {
  id: string;
  type: string;
  current_rev: number;
  access_epoch: string;
  purpose: string[];
  sticky: boolean;
  created_tick: string;
  changed_tick: string;
};

type FactRevRow = {
  fact_id: string;
  rev: number;
  kind: string;
  author: string;
  purpose: string[];
  sticky: boolean;
  source_derivation_id: string | null;
  tick: string;
  corrects_rev: number | null;
  data: Json;
};

type DerivationRow = {
  id: string;
  slot_type: string;
  slot_key: string;
  deriver: string;
  lifecycle: string;
  freshness: string;
  is_shadow: boolean;
  purpose: string | null;
  gather_tick: string;
  effective_tick: string | null;
  selection_ended_tick: string | null;
  invalidated_tick: string | null;
  manifest: Json;
  value: Json;
};

export async function exportLearnerArchive(
  tx: ReadTransaction,
  options: { readonly learnerId?: LearnerId | string; readonly exportedAt?: string } = {},
): Promise<LearnerArchive> {
  const learner = options.learnerId ?? tx.learner;
  if (learner !== tx.learner) {
    throw new Error('Learner archive export scope does not match transaction learner');
  }
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const [watermark, countsResult, factsResult, derivationsResult] = await Promise.all([
    deletionWatermark(tx),
    tx.query<{ erased_count: string; retracted_count: string }>(
      `SELECT
         (SELECT count(*)::text FROM tombstones WHERE learner_id=$1 AND kind='fact') AS erased_count,
         (SELECT count(*)::text FROM facts WHERE learner_id=$1 AND retracted_rev IS NOT NULL) AS retracted_count`,
      [learner],
    ),
    tx.query<FactRow>(
      `SELECT f.id, f.type, f.current_rev, f.access_epoch::text, f.purpose, f.sticky,
              f.created_tick::text, f.changed_tick::text
       FROM facts f
       JOIN fact_revs cur ON (cur.learner_id, cur.fact_id, cur.rev) = (f.learner_id, f.id, f.current_rev)
       WHERE f.learner_id=$1
         AND f.retracted_rev IS NULL
         AND cardinality(f.purpose) > 0
         AND NOT ('ephemeral_24h' = ANY(f.purpose))
         AND COALESCE(cur.data->>'purposePreset', '') <> 'ephemeral_24h'
         AND COALESCE(cur.data->>'retention', '') <> 'ephemeral_24h'
         AND NOT EXISTS (
           SELECT 1 FROM tombstones t
           WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id
         )
       ORDER BY f.created_tick ASC, f.id ASC`,
      [learner],
    ),
    tx.query<DerivationRow>(
      `SELECT d.id, d.slot_type, d.slot_key, d.deriver, d.lifecycle, d.freshness, d.is_shadow,
              d.manifest->>'purpose' AS purpose,
              d.gather_tick::text, d.effective_tick::text,
              d.selection_ended_tick::text, d.invalidated_tick::text,
              d.manifest, d.value
       FROM derivations d
       WHERE d.learner_id=$1
         AND d.value IS NOT NULL
         AND COALESCE(d.manifest->>'purpose', '') <> 'ephemeral_24h'
         AND NOT EXISTS (
           SELECT 1 FROM tombstones t
           WHERE t.learner_id=d.learner_id AND t.kind='fact' AND t.id=d.slot_key
         )
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(COALESCE(d.manifest->'inputs', '[]'::jsonb)) i
           JOIN tombstones t ON t.learner_id=d.learner_id AND t.kind='fact' AND t.id=i->>'id'
         )
       ORDER BY d.gather_tick ASC, d.id ASC`,
      [learner],
    ),
  ]);

  const factIds = factsResult.rows.map(row => row.id);
  const revsByFact = new Map<string, ExportedFactRevision[]>();
  let revisionCount = 0;

  if (factIds.length > 0) {
    const revsResult = await tx.query<FactRevRow>(
      `SELECT fact_id, rev, kind, author, purpose, sticky, source_derivation_id,
              tick::text, corrects_rev, data
       FROM fact_revs
       WHERE learner_id=$1
         AND fact_id=ANY($2::text[])
         AND cardinality(purpose) > 0
         AND NOT ('ephemeral_24h' = ANY(purpose))
         AND COALESCE(data->>'purposePreset', '') <> 'ephemeral_24h'
         AND COALESCE(data->>'retention', '') <> 'ephemeral_24h'
       ORDER BY fact_id ASC, rev ASC`,
      [learner, factIds],
    );
    for (const row of revsResult.rows) {
      let list = revsByFact.get(row.fact_id);
      if (!list) {
        list = [];
        revsByFact.set(row.fact_id, list);
      }
      list.push({
        rev: row.rev,
        kind: row.kind,
        author: row.author,
        purpose: row.purpose,
        sticky: row.sticky,
        sourceDerivationId: row.source_derivation_id,
        tick: row.tick,
        correctsRev: row.corrects_rev,
        data: row.data,
      });
      revisionCount += 1;
    }
  }

  const facts: ExportedFact[] = factsResult.rows.map(row => {
    const revisions = revsByFact.get(row.id) ?? [];
    const current = revisions.find(rev => rev.rev === row.current_rev);
    return {
      id: row.id,
      type: row.type,
      currentRev: row.current_rev,
      accessEpoch: row.access_epoch,
      purpose: row.purpose,
      sticky: row.sticky,
      createdTick: row.created_tick,
      changedTick: row.changed_tick,
      value: current?.data ?? null,
      revisions,
    };
  });

  const derivations: ExportedDerivation[] = derivationsResult.rows.map(row => ({
    id: row.id,
    slotType: row.slot_type,
    slotKey: row.slot_key,
    deriver: row.deriver,
    lifecycle: row.lifecycle,
    freshness: row.freshness,
    isShadow: row.is_shadow,
    purpose: row.purpose,
    gatherTick: row.gather_tick,
    effectiveTick: row.effective_tick,
    selectionEndedTick: row.selection_ended_tick,
    invalidatedTick: row.invalidated_tick,
    manifest: row.manifest,
    value: row.value,
  }));

  const activeDerivationCount = derivations.filter(d => d.lifecycle === 'effective').length;
  const counts = countsResult.rows[0];

  return {
    schemaVersion: LEARNER_ARCHIVE_SCHEMA_VERSION,
    exportedAt,
    learnerId: learner,
    deletionWatermark: watermark,
    omissions: LEARNER_ARCHIVE_OMISSIONS,
    summary: {
      factCount: facts.length,
      revisionCount,
      derivationCount: derivations.length,
      activeDerivationCount,
      historicalDerivationCount: derivations.length - activeDerivationCount,
      omittedErasedCount: Number(counts?.erased_count ?? 0),
      omittedRetractedCount: Number(counts?.retracted_count ?? 0),
    },
    facts,
    derivations,
    recoveryNotes: [
      '本归档包含全部有效学习记录、修订历史以及有效与历史派生判断（含来源、方法与用途元数据）。',
      '已永久删除（进入 tombstones 或正文已擦除）的内容以及 24 小时临时不留存（ephemeral_24h）载荷已自动排除。',
      '恢复或导入前，请先核对 deletionWatermark，避免将已永久删除的内容重新带回本机。',
    ],
  };
}
