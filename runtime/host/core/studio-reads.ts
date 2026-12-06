import { isDeepStrictEqual } from 'node:util';
import {
  createAuthorizedFactReader,
  factId,
  listEffectReceipts,
  listFactsStatus,
  listLiveFactRows,
  listRevisionProvenance,
  readable,
  readEffectiveDerivation,
  readFactCommandBirth,
  readFactOrigin,
  readRecordedCommand,
  type CommandId,
  type CommandReceipt,
  type ExternalSourceRecipient,
  type FactId,
  type FactSnapshot,
  type ReadTransaction,
  type Revision,
} from '../../../kernel/src/host-api.ts';
import { readActivitySubmissionBirth } from '../../../modules/activity/learning-attempt-read.ts';
import { posttestSubmissionType } from '../../../modules/activity/views/retention-posttest.ts';
import { workbookAttemptType } from '../../../modules/activity/views/workbook-values.ts';
import { objectiveBeliefEvidence } from '../../../modules/companion/belief.ts';
import { memoryAssertionType } from '../../../modules/companion/memory-assertion.ts';
import { checkMemoryClaimsCurrent } from '../companion/memory-overview.ts';
import { opensCitation, type ActivityCitation } from '../../../modules/companion/understanding.ts';

export type WorkspaceAccessRow = {
  id: string;
  type: string;
  current_rev: number;
  purpose: readonly string[];
  created_tick: string;
  author: string;
};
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

const CURRENT_REV_JOIN = 'JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)';
const WORKSPACE_ROW_FROM =
  `SELECT f.id, f.type, f.current_rev, f.purpose, f.created_tick, born.author FROM facts f ${CURRENT_REV_JOIN} ` +
  'JOIN fact_revs born ON (born.learner_id,born.fact_id,born.rev)=(f.learner_id,f.id,1)';
const RETRACTED_SQL =
  "(f.retracted_rev IS NOT NULL OR EXISTS(SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)) AS retracted";
const CURRENT_DATA_SQL = '(SELECT data FROM fact_revs r WHERE (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)) AS data';

export const openObjectiveActivity = (tx: ReadTransaction, id: string, purpose: string, maySend: ExternalSourceRecipient) =>
  readable(async () => {
    const fact = await createAuthorizedFactReader(tx, purpose, maySend).fact(factId(id), { mode: 'following' });
    if (
      (fact.type !== workbookAttemptType && fact.type !== posttestSubmissionType) ||
      !(await readActivitySubmissionBirth(tx, fact.ref, fact.type))
    )
      return;
    const evidence = objectiveBeliefEvidence(fact);
    return evidence?.fragments.length
      ? { ...evidence, fact, ref: { id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch } }
      : undefined;
  });

export async function openObjectiveCitations(
  tx: ReadTransaction,
  refs: readonly ActivityCitation[],
  purpose: string,
  maySend: ExternalSourceRecipient,
) {
  const sources = await Promise.all(refs.map(ref => openObjectiveActivity(tx, ref.id, purpose, maySend)));
  return sources.filter((source, index): source is NonNullable<typeof source> => Boolean(source && opensCitation(source, refs[index]!)));
}

export const hypothesisIsHead = (tx: ReadTransaction, id: string, ownTurn?: string, except?: string) =>
  checkMemoryClaimsCurrent(tx, [id], ownTurn, except, true, memoryAssertionType);

export function bindWorkspaceAccessCatalog(lexicalSql: (parameter: number, trigram?: string) => { fts: string; score: string }) {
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
    return (
      await tx.query<WorkspaceAccessRow>(
        `${WORKSPACE_ROW_FROM} WHERE ${where.join(' AND ')} ORDER BY f.created_tick DESC, f.id DESC LIMIT $${values.length}`,
        values,
      )
    ).rows;
  };
}

export async function readWorkspaceAccessRow(tx: ReadTransaction, id: FactId) {
  const [status] = await listFactsStatus(tx, [id]);
  if (!status || status.retractedRev !== null) return { rows: [] as WorkspaceAccessRow[] };
  const [live, origin] = await Promise.all([listLiveFactRows(tx, { types: [status.type] }), readFactOrigin(tx, id)]);
  const row = live.find(r => r.id === id);
  if (!row || !origin) return { rows: [] as WorkspaceAccessRow[] };
  return {
    rows: [
      {
        id: row.id,
        type: row.type,
        current_rev: row.currentRev,
        purpose: row.purpose,
        created_tick: row.createdTick,
        author: origin.author,
      },
    ],
  };
}

export const listExternalSourceRevisions = (tx: ReadTransaction, factType: string, ids: readonly FactId[]) =>
  tx.query<{ id: string; rev: number }>(
    `SELECT f.id,r.rev FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id)=(f.learner_id,f.id)
     WHERE f.learner_id=$1 AND f.type=$2 AND f.id=ANY($3) AND (r.data ? 'sourceSelectionId' OR r.data ? 'connectorId')`,
    [tx.learner, factType, ids],
  );

export async function readPaperReturnAssignment(tx: ReadTransaction, sourceId: string, commandType: string) {
  const birth = await readFactCommandBirth(tx, factId(sourceId), { rev: 1, commandTypes: [commandType] });
  const inner = (birth?.commandInput as { input?: { paperReturn?: unknown } } | undefined)?.input;
  return { rows: birth ? [{ assignment: inner?.paperReturn ?? null }] : [] };
}

export const listRecentStudyConversations = (tx: ReadTransaction, slotType: string) =>
  tx.query<{ id: string; isCrisis: boolean; generatedTitle: string | null; firstReply: string | null }>(
    `SELECT r.data->>'sessionId' AS id, COALESCE(d.value ? 'carePause', FALSE) AS "isCrisis", MAX(et.result->>'title') AS "generatedTitle", MAX(d.value->>'reply') AS "firstReply"
     FROM facts f ${CURRENT_REV_JOIN}
     LEFT JOIN slot_state s ON s.learner_id=f.learner_id AND s.slot_type=$2 AND s.slot_key=r.data->>'sessionId'
     LEFT JOIN derivations d ON d.learner_id=s.learner_id AND d.id=COALESCE(s.current_id, s.last_id)
     LEFT JOIN effects et ON et.learner_id=f.learner_id AND et.owner_kind='session' AND et.owner_id=r.data->>'sessionId'
       AND et.step_key='session-title:v1' AND et.label='companion:session-title' AND et.state='done'
     WHERE f.learner_id=$1 AND f.type='activity.studyTurn' AND f.retracted_rev IS NULL AND r.data->>'caseId' IN ('companion','riding') AND NOT (r.data ? 'classroom')
     GROUP BY r.data->>'sessionId', COALESCE(d.value ? 'carePause', FALSE) ORDER BY MAX(f.created_tick) DESC LIMIT 100`,
    [tx.learner, slotType],
  );

export const listPriorTeachingWrites = <Receipt>(tx: ReadTransaction, slotType: string, turnIds: readonly string[]) =>
  tx.query<{ id: string; writes: Receipt[] }>(
    `SELECT s.slot_key AS id, d.value->'writes' AS writes FROM slot_state s JOIN derivations d ON d.learner_id=s.learner_id AND d.id=s.last_id
     WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.slot_key=ANY($3::text[]) AND jsonb_typeof(d.value->'writes')='array'`,
    [tx.learner, slotType, turnIds],
  );

export const listPinnedTeachingMetadata = (tx: ReadTransaction, ids: readonly string[], revisions: readonly number[]) =>
  tx.query<{ id: string; type: string; purpose: readonly string[]; epoch: string; rev: number; data: FactSnapshot['value'] }>(
    `SELECT f.id, f.type, f.purpose, f.access_epoch::text AS epoch, r.rev, r.data
     FROM unnest($2::text[], $3::int[]) AS req(id, rev) JOIN facts f ON f.learner_id=$1 AND f.id=req.id
     JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev)=(f.learner_id, f.id, req.rev)
     WHERE f.retracted_rev IS NULL AND r.kind='value' AND ('teaching'=ANY(f.purpose) OR 'all'=ANY(f.purpose))
       AND ('teaching'=ANY(r.purpose) OR 'all'=ANY(r.purpose) OR EXISTS (
         SELECT 1 FROM fact_revs cur WHERE (cur.learner_id, cur.fact_id, cur.rev)=(f.learner_id, f.id, f.current_rev)
           AND cur.kind='value' AND cur.data = r.data AND ('teaching'=ANY(cur.purpose) OR 'all'=ANY(cur.purpose))))`,
    [tx.learner, ids, revisions],
  );

export async function readClassroomCarePause(tx: ReadTransaction, slotType: string, sessionId: FactId) {
  const turns = (await listLiveFactRows(tx, { types: ['activity.studyTurn'] })).filter(
    r => (r.data as { sessionId?: unknown } | null)?.sessionId === sessionId,
  );
  const derivs = await Promise.all(turns.map(r => readEffectiveDerivation(tx, { slotType, slotKey: r.id, requireCurrent: true })));
  const paused = (v: unknown) => Boolean(v && typeof v === 'object' && 'carePause' in (v as Record<string, unknown>));
  const any = derivs.some(d => paused(d?.value));
  const start = turns.some((r, i) => r.id === sessionId && paused(derivs[i]?.value));
  return { rows: [{ any, start }] };
}

export async function listArtifactActionReceipts(tx: ReadTransaction, mountId: string, through: number | null) {
  const live = (await listLiveFactRows(tx, { types: ['activity.artifactAction'] }))
    .filter(r => {
      const d = r.data as { mountId?: unknown; stateRev?: unknown } | null;
      return d?.mountId === mountId && (through === null || BigInt(String(d.stateRev ?? 0)) <= BigInt(through));
    })
    .sort((a, b) => {
      const diff = BigInt(a.createdTick) - BigInt(b.createdTick);
      return diff === 0n ? 0 : diff < 0n ? -1 : 1;
    });
  const rows = await Promise.all(
    live.map(async r => {
      const birth = await readFactCommandBirth(tx, r.id, { rev: r.currentRev });
      const cmd = birth ? await readRecordedCommand(tx, birth.commandId) : undefined;
      return { id: r.id as string, receipt: (cmd?.receipt ?? null) as CommandReceipt | null };
    }),
  );
  return { rows };
}

export const listTurnArtifactIds = async (tx: ReadTransaction, session: string, turn: string) => {
  const rows = (await listLiveFactRows(tx, { types: ['content.mountedArtifact'], order: 'id' }))
    .filter(r => {
      const d = r.data as { sessionId?: unknown; turnId?: unknown } | null;
      return d?.sessionId === session && d?.turnId === turn;
    })
    .sort((a, b) => Number(BigInt(a.createdTick) - BigInt(b.createdTick)))
    .map(r => ({ id: r.id as string }));
  return { rows };
};

export async function findLatestRecallSubmission(
  tx: ReadTransaction,
  factType: string,
  issuanceJson: string,
  itemId: string,
  responseId: string,
  commandType: string,
) {
  const expectedIssuance = JSON.parse(issuanceJson) as unknown;
  const rows = await listLiveFactRows(tx, { types: [factType], order: 'created_desc' });
  for (const row of rows) {
    const d = row.data as { issuance?: unknown; itemId?: unknown; responseId?: unknown } | null;
    if (!d || d.itemId !== itemId || d.responseId !== responseId || !isDeepStrictEqual(d.issuance, expectedIssuance)) continue;
    const birth = await readFactCommandBirth(tx, row.id, { rev: 1, commandTypes: [commandType], author: 'learner' });
    if (birth) return { rows: [{ id: row.id as string }] };
  }
  return { rows: [] as { id: string }[] };
}

export async function readCurrentTeachingFeedback<Feedback>(tx: ReadTransaction, slotType: string, id: string) {
  const [deriv, receipts] = await Promise.all([
    readEffectiveDerivation(tx, { slotType, slotKey: id, requireCurrent: true }),
    listEffectReceipts(tx, { ownerKind: 'session', ownerId: id, labels: ['local:python_attempts'] }),
  ]);
  if (!deriv) return { rows: [] as { id: string; value: Feedback; manifest: unknown }[] };
  for (const e of receipts) {
    let parsed: unknown = e.result;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        parsed = null;
      }
    }
    if (!parsed || typeof parsed !== 'object' || String((parsed as Record<string, unknown>).pythonAttemptsProjection ?? '') !== '1') {
      return { rows: [] as { id: string; value: Feedback; manifest: unknown }[] };
    }
  }
  return { rows: [{ id: deriv.id, value: deriv.value as Feedback, manifest: deriv.manifest }] };
}

export async function sourcesExistedAtTurnStart(tx: ReadTransaction, turn: string, refs: readonly { id: string; rev: number }[]) {
  if (!refs.length) return true;
  const [turnOrigin, prov] = await Promise.all([
    readFactOrigin(tx, factId(turn)),
    listRevisionProvenance(
      tx,
      refs.map(r => ({ id: factId(r.id), rev: r.rev as Revision })),
    ),
  ]);
  if (!turnOrigin || prov.length !== refs.length) return false;
  const turnTick = BigInt(turnOrigin.tick);
  return prov.every(p => BigInt(p.tick) <= turnTick);
}

export const listGardeningContent = (tx: ReadTransaction) =>
  tx.query(
    `SELECT f.id, f.type, f.current_rev AS rev, f.access_epoch::text AS "accessEpoch", f.purpose, f.sticky, ${RETRACTED_SQL},
       EXISTS(SELECT 1 FROM fact_revs r WHERE r.learner_id=f.learner_id AND r.fact_id=f.id AND r.author='learner') AS "anyLearnerRev",
       ${CURRENT_DATA_SQL}, f.changed_tick::text AS "changedTick"
     FROM facts f WHERE f.learner_id=$1 AND f.type IN ('content.asset', 'content.textbookPage', 'content.knowledgeEdge', 'activity.organizerNote')`,
    [tx.learner],
  );

export const listGardeningDependencies = (tx: ReadTransaction) =>
  tx.query(
    `SELECT f.id, f.type, f.current_rev AS rev, f.access_epoch::text AS "accessEpoch", f.purpose, ${RETRACTED_SQL}, ${CURRENT_DATA_SQL}
     FROM facts f WHERE f.learner_id=$1 AND f.type IN ('activity.workbookAttempt', 'activity.workbookPaper', 'content.questionState', 'capture.source', 'activity.workspaceEntry', 'companion.memoryAssertion', 'companion.mistakeCrystal')`,
    [tx.learner],
  );

export const listStoredQuestionIds = async (tx: ReadTransaction, assetType: string, teachingPurpose: string) => ({
  rows: (await listLiveFactRows(tx, { types: [assetType], purposes: ['storage', teachingPurpose], order: 'id' }))
    .filter(r => (r.data as { kind?: unknown } | null)?.kind === 'question')
    .map(r => ({ id: r.id, purpose: r.purpose })),
});

export const listKnowledgeEdgeCandidateIds = async (
  tx: ReadTransaction,
  edgeType: string,
  purpose: string,
  kinds: readonly string[],
  endpointsJson: string,
  direction: string,
  conceptsOnly: boolean,
) => {
  const endpoints = JSON.parse(endpointsJson) as readonly { id: string; rev: number }[];
  const epSet = new Set(endpoints.map(e => `${e.id}:${e.rev}`));
  const kindSet = kinds.length ? new Set(kinds) : undefined;
  const rows = (await listLiveFactRows(tx, { types: [edgeType], purpose, order: 'id' }))
    .filter(r => {
      const d = r.data as {
        kind?: string;
        from?: { kind?: string; sourceUse?: { id?: string; rev?: number } };
        to?: { kind?: string; sourceUse?: { id?: string; rev?: number } };
      } | null;
      if (!d || (kindSet && (!d.kind || !kindSet.has(d.kind)))) return false;
      if (conceptsOnly && (d.from?.kind !== 'concept' || d.to?.kind !== 'concept')) return false;
      const matchFrom = direction !== 'inbound' && epSet.has(`${d.from?.sourceUse?.id}:${d.from?.sourceUse?.rev}`);
      const matchTo = direction !== 'outbound' && epSet.has(`${d.to?.sourceUse?.id}:${d.to?.sourceUse?.rev}`);
      return matchFrom || matchTo;
    })
    .map(r => ({ id: r.id as string }));
  return { rows };
};

export const findTextbookEditReceipt = (tx: ReadTransaction, commandType: string, purpose: string, id: FactId, editSequence: string) =>
  tx.query<{ id: CommandId; receipt: CommandReceipt; input: unknown }>(
    `SELECT id,receipt,input FROM commands WHERE learner_id=$1 AND type=$2 AND state='done'
     AND input->>'purpose'=$3 AND input->'input'->>'id'=$4 AND input->'input'->>'clientEditSeq'=$5 ORDER BY tick,id LIMIT 1`,
    [tx.learner, commandType, purpose, id, editSequence],
  );
