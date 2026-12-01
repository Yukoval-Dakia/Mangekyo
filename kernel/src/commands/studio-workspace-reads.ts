import type { ReadTransaction } from '../db/types.ts';
import type { CommandId, FactId } from '../declarations/ids.ts';
import type { CommandReceipt } from '../declarations/types.ts';

export type WorkspaceAccessRow = {
  id: string;
  type: string;
  current_rev: number;
  purpose: readonly string[];
  created_tick: string;
  author: string;
};

export function listGardeningContent(tx: ReadTransaction) {
  return tx.query(
    `SELECT f.id, f.type, f.current_rev AS rev, f.access_epoch::text AS "accessEpoch", f.purpose, f.sticky,
         (f.retracted_rev IS NOT NULL OR EXISTS(SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)) AS retracted,
         EXISTS(SELECT 1 FROM fact_revs r WHERE r.learner_id=f.learner_id AND r.fact_id=f.id AND r.author='learner') AS "anyLearnerRev",
         (SELECT data FROM fact_revs r WHERE r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev) AS data,
         f.changed_tick::text AS "changedTick"
       FROM facts f WHERE f.learner_id=$1
         AND f.type IN ('content.asset', 'content.textbookPage', 'content.knowledgeEdge', 'activity.organizerNote')`,
    [tx.learner],
  );
}

export function listGardeningDependencies(tx: ReadTransaction) {
  return tx.query(
    `SELECT f.id, f.type, f.current_rev AS rev, f.access_epoch::text AS "accessEpoch", f.purpose,
         (f.retracted_rev IS NOT NULL OR EXISTS(SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)) AS retracted,
         (SELECT data FROM fact_revs r WHERE r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev) AS data
       FROM facts f WHERE f.learner_id=$1
         AND f.type IN ('activity.workbookAttempt', 'activity.workbookPaper', 'content.questionState', 'capture.source', 'activity.workspaceEntry', 'companion.memoryAssertion', 'companion.mistakeCrystal')`,
    [tx.learner],
  );
}

export function readWorkspaceAccessRow(tx: ReadTransaction, id: FactId) {
  return tx.query<WorkspaceAccessRow>(
    `SELECT f.id, f.type, f.current_rev, f.purpose, f.created_tick, born.author FROM facts f
       JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       JOIN fact_revs born ON born.learner_id=f.learner_id AND born.fact_id=f.id AND born.rev=1
       WHERE f.learner_id=$1 AND f.id=$2 AND f.retracted_rev IS NULL`,
    [tx.learner, id],
  );
}

export function listStoredQuestionIds(tx: ReadTransaction, assetType: string, teachingPurpose: string) {
  return tx.query<{ id: FactId; purpose: readonly string[] }>(
    `SELECT f.id, f.purpose FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.data->>'kind'='question'
         AND f.purpose && ARRAY['storage',$3,'all']::text[] ORDER BY f.id`,
    [tx.learner, assetType, teachingPurpose],
  );
}

export function listKnowledgeEdgeCandidateIds(
  tx: ReadTransaction,
  edgeType: string,
  purpose: string,
  kinds: readonly string[],
  endpointsJson: string,
  direction: string,
  conceptsOnly: boolean,
) {
  return tx.query<{ id: string }>(
    `SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.kind='value'
       AND f.purpose && ARRAY[$3,'all']::text[] AND r.purpose && ARRAY[$3,'all']::text[]
       AND (cardinality($4::text[])=0 OR r.data->>'kind'=ANY($4))
       AND (NOT $7::boolean OR (r.data#>>'{from,kind}'='concept' AND r.data#>>'{to,kind}'='concept'))
       AND EXISTS (SELECT 1 FROM jsonb_to_recordset($5::jsonb) AS n(id text, rev integer)
         WHERE ($6<>'inbound' AND r.data#>>'{from,sourceUse,id}'=n.id AND r.data#>>'{from,sourceUse,rev}'=n.rev::text)
            OR ($6<>'outbound' AND r.data#>>'{to,sourceUse,id}'=n.id AND r.data#>>'{to,sourceUse,rev}'=n.rev::text))
     ORDER BY f.id`,
    [tx.learner, edgeType, purpose, kinds, endpointsJson, direction, conceptsOnly],
  );
}

export function readOnboardingAssetCounts(tx: ReadTransaction, kinds: readonly string[]) {
  return tx.query<{ kind: string; total: number }>(
    `SELECT r.data->>'kind' AS kind, count(*)::int AS total
     FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type='content.asset' AND f.retracted_rev IS NULL AND r.kind='value'
       AND f.purpose && ARRAY['storage','all']::text[] AND r.data->>'kind' = ANY($2::text[]) GROUP BY 1`,
    [tx.learner, kinds],
  );
}

export function readOnboardingGoalAndExamCount(tx: ReadTransaction) {
  return tx.query<{ text: string | null; total: number }>(
    `SELECT
      (SELECT r.data->>'text' FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type='activity.studyGoal' AND f.retracted_rev IS NULL AND r.kind='value'
         AND f.purpose && ARRAY['storage','all']::text[] ORDER BY r.tick DESC, f.id DESC LIMIT 1) AS text,
      (SELECT count(*)::int FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type='plan.rule' AND f.retracted_rev IS NULL AND r.kind='value'
         AND f.purpose && ARRAY['storage','all']::text[] AND r.data->>'kind'='exam') AS total`,
    [tx.learner],
  );
}

export function findTextbookEditReceipt(tx: ReadTransaction, commandType: string, purpose: string, id: FactId, editSequence: string) {
  return tx.query<{ id: CommandId; receipt: CommandReceipt; input: unknown }>(
    `SELECT id,receipt,input FROM commands WHERE learner_id=$1 AND type=$2 AND state='done'
     AND input->>'purpose'=$3 AND input->'input'->>'id'=$4 AND input->'input'->>'clientEditSeq'=$5 ORDER BY tick,id LIMIT 1`,
    [tx.learner, commandType, purpose, id, editSequence],
  );
}

export type WorkspaceAccessCatalog = {
  readonly types: readonly string[];
  readonly studyRecordType: string;
  readonly syntheticRecords: readonly string[];
  readonly workspaceEntryType: string;
  readonly assetType: string;
  readonly kind: string | null | undefined;
  readonly query: string | null | undefined;
  readonly cursor: { tick: string; id: string } | null | undefined;
  readonly limit: number;
};

/** Bind the host-selected lexical search implementation before exposing catalog reads. */
export function bindWorkspaceAccessCatalog(
  lexicalSql: (parameter: number, trigram?: string) => { fts: string; score: string },
) {
  return async (tx: ReadTransaction, criteria: WorkspaceAccessCatalog, trigram?: string) => {
    const { types, studyRecordType, syntheticRecords, workspaceEntryType, assetType, kind, query, cursor, limit } = criteria;
    const where = ['f.learner_id=$1', 'f.retracted_rev IS NULL', 'f.type = ANY($2::text[])', 'NOT (f.type=$3 AND f.id = ANY($4::text[]))'];
    const values: (string | number | readonly string[])[] = [tx.learner, types, studyRecordType, syntheticRecords];
    if (kind) {
      values.push([workspaceEntryType, assetType], kind);
      where.push(`f.type = ANY($5::text[]) AND r.data->>'kind'=$6`);
    }
    if (query) {
      values.push(query);
      const { fts, score } = lexicalSql(values.length, trigram);
      where.push(`(${fts} OR ${score}>=0.45)`);
    }
    if (cursor) {
      values.push(cursor.tick, cursor.id);
      where.push(`(f.created_tick, f.id) < ($${values.length - 1}::bigint, $${values.length}::text)`);
    }
    values.push(limit + 1);
    const { rows } = await tx.query<WorkspaceAccessRow>(
      `SELECT f.id, f.type, f.current_rev, f.purpose, f.created_tick, born.author FROM facts f
       JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       JOIN fact_revs born ON born.learner_id=f.learner_id AND born.fact_id=f.id AND born.rev=1
       WHERE ${where.join(' AND ')} ORDER BY f.created_tick DESC, f.id DESC LIMIT $${values.length}`,
      values,
    );
    return rows;
  };
}
