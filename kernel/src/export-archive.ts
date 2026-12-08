import { queryOne, queryRows } from './db/insert.ts';
import type { LearnerId, ReadTransaction } from './db/types.ts';
import type { Json } from './declarations/types.ts';
import { deletionWatermark } from './lifecycle.ts';

export const LEARNER_ARCHIVE_SCHEMA_VERSION = 'mangekyo.learner-archive.v1' as const;
export const LEARNER_ARCHIVE_OMISSIONS = ['permanently_erased', 'ephemeral_24h'] as const;

export type ExportedFactRevision = Readonly<{
  rev: number; kind: string; author: string; purpose: readonly string[]; sticky: boolean;
  sourceDerivationId: string | null; tick: string; correctsRev: number | null; data: Json;
}>;
export type ExportedFact = Readonly<{
  id: string; type: string; currentRev: number; accessEpoch: string; purpose: readonly string[]; sticky: boolean;
  createdTick: string; changedTick: string; value: Json | null; revisions: readonly ExportedFactRevision[];
}>;
export type ExportedDerivation = Readonly<{
  id: string; slotType: string; slotKey: string; deriver: string; lifecycle: string; freshness: string; isShadow: boolean;
  purpose: string | null; gatherTick: string; effectiveTick: string | null; selectionEndedTick: string | null;
  invalidatedTick: string | null; manifest: Json; value: Json;
}>;
export type LearnerArchive = Readonly<{
  schemaVersion: typeof LEARNER_ARCHIVE_SCHEMA_VERSION; exportedAt: string; learnerId: string;
  deletionWatermark: string; omissions: typeof LEARNER_ARCHIVE_OMISSIONS;
  summary: Readonly<{
    factCount: number; revisionCount: number; derivationCount: number; activeDerivationCount: number;
    historicalDerivationCount: number; omittedErasedCount: number; omittedRetractedCount: number;
  }>;
  facts: readonly ExportedFact[]; derivations: readonly ExportedDerivation[]; recoveryNotes: readonly string[];
}>;
const notEphemeral = (p: string, d: string) =>
  `cardinality(${p})>0 AND NOT ('ephemeral_24h'=ANY(${p}))` +
  ` AND COALESCE(${d}->>'purposePreset','')<>'ephemeral_24h' AND COALESCE(${d}->>'retention','')<>'ephemeral_24h'`;
const RECOVERY_NOTES = [
  '本归档包含全部有效学习记录、修订历史以及有效与历史派生判断（含来源、方法与用途元数据）。',
  '已永久删除（进入 tombstones 或正文已擦除）的内容以及 24 小时临时不留存（ephemeral_24h）载荷已自动排除。',
  '恢复或导入前，请先核对 deletionWatermark，避免将已永久删除的内容重新带回本机。',
] as const;

export async function exportLearnerArchive(
  tx: ReadTransaction, options: Readonly<{ learnerId?: LearnerId | string; exportedAt?: string }> = {},
): Promise<LearnerArchive> {
  const learner = options.learnerId ?? tx.learner, exportedAt = options.exportedAt ?? new Date().toISOString();
  if (learner !== tx.learner) throw new Error('Learner archive export scope does not match transaction learner');
  const [watermark, counts, factRows, derivations] = await Promise.all([
    deletionWatermark(tx),
    queryOne<{ erased_count: string; retracted_count: string }>(tx, `SELECT
      (SELECT count(*)::text FROM tombstones WHERE learner_id=$1 AND kind='fact') AS erased_count,
      (SELECT count(*)::text FROM facts WHERE learner_id=$1 AND retracted_rev IS NOT NULL) AS retracted_count`, [learner]),
    queryRows<Omit<ExportedFact, 'value' | 'revisions'>>(tx, `SELECT f.id, f.type, f.current_rev AS "currentRev",
      f.access_epoch::text AS "accessEpoch", f.purpose, f.sticky, f.created_tick::text AS "createdTick",
      f.changed_tick::text AS "changedTick" FROM facts f
      JOIN fact_revs cur ON (cur.learner_id,cur.fact_id,cur.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.retracted_rev IS NULL AND ${notEphemeral('f.purpose', 'cur.data')}
        AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
      ORDER BY f.created_tick ASC, f.id ASC`, [learner]),
    queryRows<ExportedDerivation>(tx, `SELECT d.id, d.slot_type AS "slotType", d.slot_key AS "slotKey", d.deriver, d.lifecycle,
      d.freshness, d.is_shadow AS "isShadow", d.manifest->>'purpose' AS purpose, d.gather_tick::text AS "gatherTick",
      d.effective_tick::text AS "effectiveTick", d.selection_ended_tick::text AS "selectionEndedTick",
      d.invalidated_tick::text AS "invalidatedTick", d.manifest, d.value FROM derivations d
      WHERE d.learner_id=$1 AND d.value IS NOT NULL AND COALESCE(d.manifest->>'purpose','')<>'ephemeral_24h'
        AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=d.learner_id AND t.kind='fact' AND t.id=d.slot_key)
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(d.manifest->'inputs','[]'::jsonb)) i
          JOIN tombstones t ON t.learner_id=d.learner_id AND t.kind='fact' AND t.id=i->>'id')
      ORDER BY d.gather_tick ASC, d.id ASC`, [learner]),
  ]);
  const factIds = factRows.map(row => row.id), revsByFact = new Map<string, ExportedFactRevision[]>();
  let revisionCount = 0;
  if (factIds.length > 0) {
    for (const { factId, ...rev } of await queryRows<ExportedFactRevision & Readonly<{ factId: string }>>(tx, `SELECT fact_id AS "factId",
      rev, kind, author, purpose, sticky, source_derivation_id AS "sourceDerivationId", tick::text, corrects_rev AS "correctsRev", data
      FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[]) AND ${notEphemeral('purpose', 'data')}
      ORDER BY fact_id ASC, rev ASC`, [learner, factIds])) {
      const list = revsByFact.get(factId) ?? [];
      list.push(rev);
      revsByFact.set(factId, list);
      revisionCount += 1;
    }
  }
  const facts: ExportedFact[] = factRows.map(row => {
    const revisions = revsByFact.get(row.id) ?? [];
    return { ...row, value: revisions.find(rev => rev.rev === row.currentRev)?.data ?? null, revisions };
  });
  const activeDerivationCount = derivations.filter(d => d.lifecycle === 'effective').length;
  return {
    schemaVersion: LEARNER_ARCHIVE_SCHEMA_VERSION, exportedAt, learnerId: learner,
    deletionWatermark: watermark, omissions: LEARNER_ARCHIVE_OMISSIONS,
    summary: {
      factCount: facts.length, revisionCount, derivationCount: derivations.length, activeDerivationCount,
      historicalDerivationCount: derivations.length - activeDerivationCount,
      omittedErasedCount: Number(counts?.erased_count ?? 0), omittedRetractedCount: Number(counts?.retracted_count ?? 0),
    },
    facts, derivations, recoveryNotes: RECOVERY_NOTES,
  };
}
