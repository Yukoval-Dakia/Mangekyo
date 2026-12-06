import type { LearnerId, ReadTransaction } from './db/types.ts';
import type { Json } from './declarations/types.ts';
import { deletionWatermark } from './lifecycle.ts';

export const LEARNER_ARCHIVE_SCHEMA_VERSION = 'mangekyo.learner-archive.v1' as const;
export const LEARNER_ARCHIVE_OMISSIONS = ['permanently_erased', 'ephemeral_24h'] as const;

export type ExportedFactRevision = {
  readonly rev: number; readonly kind: string; readonly author: string; readonly purpose: readonly string[];
  readonly sticky: boolean; readonly sourceDerivationId: string | null; readonly tick: string;
  readonly correctsRev: number | null; readonly data: Json;
};
export type ExportedFact = {
  readonly id: string; readonly type: string; readonly currentRev: number; readonly accessEpoch: string;
  readonly purpose: readonly string[]; readonly sticky: boolean; readonly createdTick: string;
  readonly changedTick: string; readonly value: Json | null; readonly revisions: readonly ExportedFactRevision[];
};
export type ExportedDerivation = {
  readonly id: string; readonly slotType: string; readonly slotKey: string; readonly deriver: string;
  readonly lifecycle: string; readonly freshness: string; readonly isShadow: boolean; readonly purpose: string | null;
  readonly gatherTick: string; readonly effectiveTick: string | null; readonly selectionEndedTick: string | null;
  readonly invalidatedTick: string | null; readonly manifest: Json; readonly value: Json;
};
export type LearnerArchive = {
  readonly schemaVersion: typeof LEARNER_ARCHIVE_SCHEMA_VERSION; readonly exportedAt: string;
  readonly learnerId: string; readonly deletionWatermark: string; readonly omissions: typeof LEARNER_ARCHIVE_OMISSIONS;
  readonly summary: {
    readonly factCount: number; readonly revisionCount: number; readonly derivationCount: number;
    readonly activeDerivationCount: number; readonly historicalDerivationCount: number;
    readonly omittedErasedCount: number; readonly omittedRetractedCount: number;
  };
  readonly facts: readonly ExportedFact[];
  readonly derivations: readonly ExportedDerivation[];
  readonly recoveryNotes: readonly string[];
};

const notEphemeral = (purposeCol: string, dataCol: string) =>
  `cardinality(${purposeCol}) > 0 AND NOT ('ephemeral_24h' = ANY(${purposeCol}))
   AND COALESCE(${dataCol}->>'purposePreset', '') <> 'ephemeral_24h'
   AND COALESCE(${dataCol}->>'retention', '') <> 'ephemeral_24h'`;

const RECOVERY_NOTES = [
  '本归档包含全部有效学习记录、修订历史以及有效与历史派生判断（含来源、方法与用途元数据）。',
  '已永久删除（进入 tombstones 或正文已擦除）的内容以及 24 小时临时不留存（ephemeral_24h）载荷已自动排除。',
  '恢复或导入前，请先核对 deletionWatermark，避免将已永久删除的内容重新带回本机。',
] as const;

export async function exportLearnerArchive(
  tx: ReadTransaction,
  options: { readonly learnerId?: LearnerId | string; readonly exportedAt?: string } = {},
): Promise<LearnerArchive> {
  const learner = options.learnerId ?? tx.learner;
  if (learner !== tx.learner) throw new Error('Learner archive export scope does not match transaction learner');
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const [watermark, countsResult, factsResult, derivationsResult] = await Promise.all([
    deletionWatermark(tx),
    tx.query<{ erased_count: string; retracted_count: string }>(
      `SELECT (SELECT count(*)::text FROM tombstones WHERE learner_id=$1 AND kind='fact') AS erased_count,
              (SELECT count(*)::text FROM facts WHERE learner_id=$1 AND retracted_rev IS NOT NULL) AS retracted_count`,
      [learner],
    ),
    tx.query<Omit<ExportedFact, 'value' | 'revisions'>>(
      `SELECT f.id, f.type, f.current_rev AS "currentRev", f.access_epoch::text AS "accessEpoch",
              f.purpose, f.sticky, f.created_tick::text AS "createdTick", f.changed_tick::text AS "changedTick"
       FROM facts f JOIN fact_revs cur ON (cur.learner_id, cur.fact_id, cur.rev) = (f.learner_id, f.id, f.current_rev)
       WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND ${notEphemeral('f.purpose', 'cur.data')}
         AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
       ORDER BY f.created_tick ASC, f.id ASC`,
      [learner],
    ),
    tx.query<ExportedDerivation>(
      `SELECT d.id, d.slot_type AS "slotType", d.slot_key AS "slotKey", d.deriver, d.lifecycle, d.freshness,
              d.is_shadow AS "isShadow", d.manifest->>'purpose' AS purpose,
              d.gather_tick::text AS "gatherTick", d.effective_tick::text AS "effectiveTick",
              d.selection_ended_tick::text AS "selectionEndedTick", d.invalidated_tick::text AS "invalidatedTick",
              d.manifest, d.value
       FROM derivations d
       WHERE d.learner_id=$1 AND d.value IS NOT NULL AND COALESCE(d.manifest->>'purpose', '') <> 'ephemeral_24h'
         AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=d.learner_id AND t.kind='fact' AND t.id=d.slot_key)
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
    const revsResult = await tx.query<ExportedFactRevision & { readonly factId: string }>(
      `SELECT fact_id AS "factId", rev, kind, author, purpose, sticky, source_derivation_id AS "sourceDerivationId",
              tick::text, corrects_rev AS "correctsRev", data
       FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[]) AND ${notEphemeral('purpose', 'data')}
       ORDER BY fact_id ASC, rev ASC`,
      [learner, factIds],
    );
    for (const { factId, ...rev } of revsResult.rows) {
      let list = revsByFact.get(factId);
      if (!list) revsByFact.set(factId, list = []);
      list.push(rev);
      revisionCount += 1;
    }
  }

  const facts: ExportedFact[] = factsResult.rows.map(row => {
    const revisions = revsByFact.get(row.id) ?? [];
    const current = revisions.find(rev => rev.rev === row.currentRev);
    return { ...row, value: current?.data ?? null, revisions };
  });
  const derivations = derivationsResult.rows;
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
    recoveryNotes: RECOVERY_NOTES,
  };
}
