import { isDeepStrictEqual } from 'node:util';
import {
  createAuthorizedFactReader, factId, listEffectReceipts, listEffectRows, listFactsStatus, listLiveFactRows,
  listRevisionProvenance, listSlotStates, readable, readCommandsLog, readEffectiveDerivation, readFactCommandBirth,
  readFactOrigin, readFactRevHistory, readFactsWithRevs, readRecordedCommand, readSlotDerivations, searchFactsLexical,
  type CommandReceipt, type ExternalSourceRecipient, type FactId, type FactSnapshot, type ReadTransaction, type Revision,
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

const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);
const hasTeaching = (p: readonly string[]) => p.includes('teaching') || p.includes('all');

export function bindWorkspaceAccessCatalog(
  _lexicalSql?: (parameter: number, trigram?: string) => { fts: string; score: string },
) {
  return async (tx: ReadTransaction, criteria: WorkspaceAccessCatalog, _trigram?: string): Promise<WorkspaceAccessRow[]> => {
    const { types, studyRecordType, syntheticRecords, workspaceEntryType, assetType, kind, query, cursor, limit } = criteria;
    const { rows } = await searchFactsLexical(tx, {
      types, excludeTypeIds: { type: studyRecordType, ids: syntheticRecords },
      ...(kind ? { kindFilter: { types: [workspaceEntryType, assetType], kind } } : {}),
      ...(query ? { query } : {}), ...(cursor ? { cursor } : {}),
      includeOriginAuthor: true, order: 'created_desc', limit: limit + 1,
    });
    return rows.map(r => ({
      id: r.id, type: r.type, current_rev: r.rev, purpose: r.purpose, created_tick: r.createdTick, author: r.author ?? '',
    }));
  };
}

export async function readWorkspaceAccessRow(tx: ReadTransaction, id: FactId) {
  const [status] = await listFactsStatus(tx, [id]);
  if (!status || status.retractedRev !== null) return { rows: [] as WorkspaceAccessRow[] };
  const [live, origin] = await Promise.all([listLiveFactRows(tx, { types: [status.type] }), readFactOrigin(tx, id)]);
  const row = live.find(r => r.id === id);
  if (!row || !origin) return { rows: [] as WorkspaceAccessRow[] };
  return {
    rows: [{ id: row.id, type: row.type, current_rev: row.currentRev, purpose: row.purpose, created_tick: row.createdTick, author: origin.author }],
  };
}

export async function listExternalSourceRevisions(tx: ReadTransaction, factType: string, ids: readonly FactId[]) {
  if (!ids.length) return { rows: [] as { id: string; rev: number }[] };
  const revs = await readFactRevHistory(tx, { factIds: ids, types: [factType] });
  return {
    rows: revs
      .filter(r => {
        const d = rec(r.data);
        return Boolean(d && ('sourceSelectionId' in d || 'connectorId' in d));
      })
      .map(r => ({ id: r.factId as string, rev: r.rev })),
  };
}

export async function readPaperReturnAssignment(tx: ReadTransaction, sourceId: string, commandType: string) {
  const birth = await readFactCommandBirth(tx, factId(sourceId), { rev: 1, commandTypes: [commandType] });
  const inner = (birth?.commandInput as { input?: { paperReturn?: unknown } } | undefined)?.input;
  return { rows: birth ? [{ assignment: inner?.paperReturn ?? null }] : [] };
}

export async function listRecentStudyConversations(tx: ReadTransaction, slotType: string) {
  const turns = await readFactsWithRevs(tx, { types: ['activity.studyTurn'], includeTombstoned: true });
  const latest = new Map<string, bigint>();
  for (const t of turns) {
    const d = rec(t.data);
    if (!d || (d.caseId !== 'companion' && d.caseId !== 'riding') || 'classroom' in d || typeof d.sessionId !== 'string') continue;
    const tick = BigInt(t.createdTick);
    if ((latest.get(d.sessionId) ?? -1n) < tick) latest.set(d.sessionId, tick);
  }
  const sessionIds = [...latest.entries()].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)).slice(0, 100).map(([id]) => id);
  if (!sessionIds.length) {
    return { rows: [] as { id: string; isCrisis: boolean; generatedTitle: string | null; firstReply: string | null }[] };
  }
  const [slots, derivs, effects] = await Promise.all([
    listSlotStates(tx, { slotTypes: [slotType], slotKeys: sessionIds }),
    readSlotDerivations(tx, { slotTypes: [slotType], slotKeys: sessionIds }),
    listEffectRows(tx, {
      ownerKind: 'session', ownerIds: sessionIds, stepKey: 'session-title:v1', label: 'companion:session-title', state: 'done',
    }),
  ]);
  const slotByKey = new Map(slots.map(s => [s.slotKey, s]));
  const derivById = new Map(derivs.map(d => [d.id, d]));
  const titleBySession = new Map(effects.map(e => [e.ownerId, rec(e.result)?.title != null ? String(rec(e.result)!.title) : null]));
  return {
    rows: sessionIds.map(id => {
      const slot = slotByKey.get(id);
      const val = rec(derivById.get(slot?.currentId ?? slot?.lastId ?? '')?.value);
      return {
        id, isCrisis: Boolean(val && 'carePause' in val),
        generatedTitle: titleBySession.get(id) ?? null,
        firstReply: val?.reply != null ? String(val.reply) : null,
      };
    }),
  };
}

export async function listPriorTeachingWrites<Receipt>(tx: ReadTransaction, slotType: string, turnIds: readonly string[]) {
  if (!turnIds.length) return { rows: [] as { id: string; writes: Receipt[] }[] };
  const derivs = await readSlotDerivations(tx, { slotTypes: [slotType], slotKeys: turnIds, lastOnly: true });
  return {
    rows: derivs.flatMap(d => (Array.isArray(rec(d.value)?.writes) ? [{ id: d.slotKey, writes: rec(d.value)!.writes as Receipt[] }] : [])),
  };
}

export async function listPinnedTeachingMetadata(tx: ReadTransaction, ids: readonly string[], revisions: readonly number[]) {
  type Row = { id: string; type: string; purpose: readonly string[]; epoch: string; rev: number; data: FactSnapshot['value'] };
  if (!ids.length) return { rows: [] as Row[] };
  const uniqueIds = [...new Set(ids)];
  const [facts, revs] = await Promise.all([
    readFactsWithRevs(tx, { ids: uniqueIds, includeTombstoned: true }),
    readFactRevHistory(tx, { factIds: uniqueIds, kind: 'value' }),
  ]);
  const factById = new Map(facts.filter(f => hasTeaching(f.purpose)).map(f => [f.id as string, f]));
  const revByKey = new Map(revs.map(r => [`${r.factId}:${r.rev}`, r]));
  const rows: Row[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    const f = factById.get(ids[i]!);
    const r = f ? revByKey.get(`${ids[i]!}:${revisions[i]!}`) : undefined;
    if (!f || !r) continue;
    const cur = revByKey.get(`${ids[i]!}:${f.currentRev}`);
    if (!hasTeaching(r.purpose) && !(cur && hasTeaching(cur.purpose) && isDeepStrictEqual(cur.data, r.data))) continue;
    rows.push({ id: f.id, type: f.type, purpose: f.purpose, epoch: f.accessEpoch, rev: r.rev, data: r.data as FactSnapshot['value'] });
  }
  return { rows };
}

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

export const listGardeningContent = async (tx: ReadTransaction) => ({
  rows: (
    await readFactsWithRevs(tx, {
      types: ['content.asset', 'content.textbookPage', 'content.knowledgeEdge', 'activity.organizerNote'],
      includeRetracted: true, includeTombstoned: true, includeAnyLearnerRev: true,
    })
  ).map(r => ({
    id: r.id, type: r.type, rev: r.currentRev as Revision, accessEpoch: r.accessEpoch, purpose: [...r.purpose],
    sticky: r.sticky, retracted: r.retractedRev !== null || r.tombstoned, anyLearnerRev: r.anyLearnerRev,
    data: r.data as Record<string, unknown>, changedTick: r.changedTick,
  })),
});

export const listGardeningDependencies = async (tx: ReadTransaction) => ({
  rows: (
    await readFactsWithRevs(tx, {
      types: [
        'activity.workbookAttempt', 'activity.workbookPaper', 'content.questionState', 'capture.source',
        'activity.workspaceEntry', 'companion.memoryAssertion', 'companion.mistakeCrystal',
      ],
      includeRetracted: true, includeTombstoned: true,
    })
  ).map(r => ({
    id: r.id, type: r.type, rev: r.currentRev as Revision, accessEpoch: r.accessEpoch, purpose: [...r.purpose],
    retracted: r.retractedRev !== null || r.tombstoned, data: r.data as Record<string, unknown>,
  })),
});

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

export async function findTextbookEditReceipt(
  tx: ReadTransaction, commandType: string, purpose: string, id: FactId, editSequence: string,
) {
  const cmds = await readCommandsLog(tx, { types: [commandType], states: ['done'], order: 'tick_asc' });
  const hit = cmds.find(c => {
    const ci = rec(typeof c.input === 'string' ? JSON.parse(c.input) : c.input);
    const inner = rec(ci?.input);
    return ci?.purpose === purpose && inner?.id === id && inner.clientEditSeq != null && String(inner.clientEditSeq) === editSequence;
  });
  return { rows: hit ? [{ id: hit.id, receipt: hit.receipt as CommandReceipt, input: hit.input }] : [] };
}
