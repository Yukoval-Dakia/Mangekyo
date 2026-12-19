import { pythonAttemptsLimit, type PythonAttemptRow, type PythonAttemptsRead } from '@mangekyo/teaching/agent-tools';
import { toolFailure, type LearningError } from '@mangekyo/teaching/learning-tools';
import { parsePythonAttemptSelection } from '@mangekyo/teaching/python-attempt-selection';
import {
  pythonPrerequisiteKinds,
  pythonPrerequisites,
  type PythonRead,
  type PythonReadValue,
} from '@mangekyo/teaching/python-sdk';
import { questionScope } from '@mangekyo/teaching/question-read-receipts';
import {
  snapshotFactReaders,
  createCommandReadContext,
  factId,
  isFactUnavailable,
  listFactIds,
  listFactsStatus,
  readFactCommandBirth,
  stableId,
  listLiveFactRows,
  listRevisionProvenance,
  readAvailable,
  type CanonicalEvidenceSliceV1,
  type EvidenceEventV1,
  type FactId,
  type FactSnapshot,
  type LiveFactRow,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { licensedQuestionCopy, workbookAnswerDisplayCandidates } from '@mangekyo/module-activity/views/evidence-read';
import {
  activityEvidenceSlice, classifyEvidenceNovelty, workbookExamPacingEvent, workbookExamPacingItems,
  type ActivityEvidenceNoveltyInput,
} from '@mangekyo/module-activity/views/evidence';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/learning-attempt-read';
import { arithmeticPracticePaperId, practiceCustodyId, readPracticeCustody } from '@mangekyo/module-activity/views/sealed-practice';
import { practiceCustodyType } from '@mangekyo/module-activity/views/practice-custody-values';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import { posttestIssuanceType, posttestSubmissionType, retentionPaperType } from '@mangekyo/module-activity/views/retention-posttest';
import { memoAsync, pushToMap } from '@mangekyo/module-activity/views/validation';
import {
  workbookAttempt,
  workbookAttemptType,
  workbookPaper,
  workbookPaperType,
  type WorkbookQuestion,
  type WorkbookSourceQuestionRef,
} from '@mangekyo/module-activity/views/workbook-values';
import { currentWorkbookScore, workbookAttemptView } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { workspaceEntry, workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { openArithmeticPractice } from '@mangekyo/module-content/views/arithmetic-practice';
import { assetType, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { recordAt } from '@mangekyo/module-activity/views/validation';
import { readQuestionState } from '@mangekyo/module-content/views/question-release';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { eventAttributionStatus } from '@mangekyo/module-learner/views/evidence-slice-v2';
import { buildPythonAttemptsResult, checkPythonAttemptMeta, projectPythonAttemptRow } from '@mangekyo/module-learner/views/retention-slice';
import { readReleasedAssessment } from '../classroom-workbook/workbook-diagnosis.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { checkStudioExternalFact, createExternalSourceReader } from '../core/external-source-host.ts';
import { purpose, purposeReader } from '../core/identity.ts';
import {
  openKnowledgeEdge,
  openWorkbookQuestionSources,
  questionNegativeCurrent,
  readKnowledgeGraph,
  resolveSource,
  type SourceTrack,
  type WorkspaceSourceRecipient,
} from '../knowledge/source-read.ts';
import { readForgettingRisks, type RetentionBasis } from '../knowledge/learner-radar.ts';
import { isResearchUnavailable, trySync } from '../research/research-shared.ts';
import { openControlledSubmission, studioWorkbookEvidence } from '../knowledge/posttest-reads.ts';
import { readWorkspaceAppealGrades } from '../knowledge/workspace-read.ts';

const tutoringFallback = { tool: 'read_context', args: { intent: 'tutoring' } } as const;
const firstRev = 1 as Revision;
const badPaperMsg = '请提供当前获准的试卷引用。';
const badKcMsg = '请提供可读取的知识点 ID。';

async function readAttemptRefs(
  tx: ReadTransaction,
  selection: {
    paperIds: readonly string[] | null;
    wholePaper: boolean;
    since: string | null;
    asOf: string;
    watermark: Tick;
  },
) {
  const { paperIds, wholePaper, since, asOf } = selection;
  const types = wholePaper ? [workbookAttemptType] : [workbookAttemptType, posttestSubmissionType];
  const attempts = await listLiveFactRows(tx, {
    types, purpose, order: 'created_desc',
    ...(wholePaper && { jsonClauses: [{ field: 'focusIds', op: 'inOrMissing', values: [] }] }),
  });
  if (!attempts.length) return [];
  const revisions = attempts.map(s => ({ id: s.id, rev: s.currentRev as Revision }));
  const tickById = new Map((await listRevisionProvenance(tx, revisions)).map(p => [p.id, BigInt(p.tick)]));
  const watermark = BigInt(selection.watermark);
  const paperSet = paperIds ? new Set(paperIds) : null;
  const issuanceIds = paperSet && !wholePaper && new Set(await listFactIds(tx, { types: [posttestIssuanceType], purpose }));
  const reader = createCommandReadContext(tx, purpose);
  const matchesIssuance = memoAsync(async (pid: string) => {
    if (!paperSet || !issuanceIds || !issuanceIds.has(factId(pid))) return false;
    const issuance = await readAvailable(() => reader.fact(factId(pid), { mode: 'pinned', rev: firstRev }));
    const paper = (issuance?.value as { paper?: { id?: unknown } } | null)?.paper?.id;
    return typeof paper === 'string' && paperSet.has(paper);
  });
  const refs: { id: string; rev: number }[] = [];
  for (const { id, type, data, currentRev } of attempts) {
    const tick = tickById.get(id);
    const val = data as { submittedAt?: unknown; paperId?: unknown } | null;
    if (tick === undefined || tick > watermark || typeof val?.submittedAt !== 'string') continue;
    if ((since !== null && val.submittedAt < since) || val.submittedAt > asOf) continue;
    if (paperSet) {
      const pid = typeof val.paperId === 'string' ? val.paperId : '';
      const matches = type === workbookAttemptType
        ? paperSet.has(pid)
        : type === posttestSubmissionType && pid && await matchesIssuance(pid);
      if (!matches) continue;
    }
    refs.push({ id, rev: currentRev });
    if (refs.length > pythonAttemptsLimit) break;
  }
  return refs;
}

const absent = (field: string, message: string) => toolFailure('not_found', message, tutoringFallback, field);

async function readPrerequisites(tx: ReadTransaction, args: PythonRead['args'], access: Parameters<typeof readLearningSdk>[2]) {
  const id = args.kc_id;
  if (!isSourceFactId(id)) return absent('kc_id', badKcMsg);
  const hops = typeof args.depth === 'number' ? args.depth : 2;
  const graph = await pythonPrerequisites(id, hops, (direction, select, fits) => {
    const query = { conceptId: id, hops, direction, edgeKinds: pythonPrerequisiteKinds, conceptsOnly: true };
    const source = { recipient: 'workspace', maySend: access.maySend, track: access.track, exactReadModes: true } as const;
    return readKnowledgeGraph(tx, query, source, select, fits);
  });
  if (graph.state === 'ready') return { value: graph.value };
  return graph.state === 'missing-root' && access.known(id)
    ? toolFailure('access_revoked', '先前打开的知识点已不可用。', tutoringFallback)
    : absent('kc_id', badKcMsg);
}

export async function readLearningSdk(
  tx: ReadTransaction,
  request: PythonRead,
  access: {
    maySend: WorkspaceSourceRecipient;
    track: SourceTrack;
    trackRetention(basis: RetentionBasis): void;
    known(id: string): boolean;
    turn: string;
    trackNegative(id: string): void;
  },
  asOf: string,
  watermark: Tick,
): Promise<{ value: PythonReadValue } | LearningError> {
  const { args, method } = request;
  if (method === 'questions') return readPythonQuestions(tx, args, watermark, access);
  if (method === 'kg_prereqs') return readPrerequisites(tx, args, access);
  if (method === 'forgetting_risks') {
    const horizonHours = typeof args.horizon_hours === 'number' ? args.horizon_hours : 48;
    const { maySend, track, trackRetention } = access;
    return { value: await readForgettingRisks(tx, maySend, { asOf, watermark, horizonHours, track, trackRetention }) };
  }
  if (args.subject !== undefined) return absent('subject', '作答没有可核对的学科归属。');

  const base = snapshotFactReaders(tx)(purpose, access.maySend);
  const tracked = createExternalSourceReader(tx, { purpose, base, recipient: access.maySend, track: access.track });
  const includeExamItems = method === 'evidence_slice' && args.exam_pacing_items === true;
  const wholePaper = includeExamItems || (method === 'evidence_slice' && args.exam_pacing === true);
  const events: EvidenceEventV1[] = [];
  async function selectedAttempts(): Promise<PythonAttemptRow[] | LearningError> {
    const paperIds = Array.isArray(args.paper_ids) ? args.paper_ids : null;
    for (const id of paperIds ?? []) {
      if (!isSourceFactId(id)) return absent('paper_ids', badPaperMsg);
      const paper = await readAvailable(() => tracked.fact(factId(id), { mode: 'following' }));
      if (!paper && access.known(id)) return toolFailure('access_revoked', '先前打开的试卷已不可用。', tutoringFallback);
      if (paper?.type !== workbookPaperType && paper?.type !== retentionPaperType) return absent('paper_ids', badPaperMsg);
    }
    const since = typeof args.since === 'string' ? new Date(args.since).toISOString() : null;
    const refs = await readAttemptRefs(tx, { paperIds, wholePaper, since, asOf, watermark });
    if (!refs.length) return [];
    if (refs.length > pythonAttemptsLimit)
      return toolFailure('limit_exceeded', `本次选择超过 ${pythonAttemptsLimit} 份作答，请缩小时间范围。`, tutoringFallback);
    const recordExam = (event: EvidenceEventV1) => events.push(event);
    const reader = wholePaper ? { ...access, includeExamItems, cutoff: watermark, recordExam } : access;
    const declared = await readPythonAttempts(tx, { refs }, reader);
    if (declared.ok && !declared.issues.length) return declared.rows;
    if (declared.issues?.some(item => item.code === 'access_revoked'))
      return toolFailure('access_revoked', '先前打开的作答已不可使用。', tutoringFallback);
    return method === 'attempts'
      ? absent('attempts', '选择中有无法确认的作答，未向 Python 提供部分统计。')
      : absent('evidence_slice', '部分作答来源无法确认，不能当作空证据切片。');
  }
  const rows = await selectedAttempts();
  if ('ok' in rows) return rows;
  if (method === 'attempts') return { value: rows };
  if (wholePaper) {
    const slice = activityEvidenceSlice(watermark, asOf, undefined, []);
    const v2Events = events.map((ev): (typeof slice.events)[number] => ({
      ...ev,
      fact_ref: ev.exam_pacing_item?.attempt_ref ?? { id: ev.ref, rev: ev.rev },
      attribution_status: eventAttributionStatus({ concept_ids: ev.concept_ids }),
    }));
    return { value: { ...slice, events: v2Events } };
  }

  const rawItems: ActivityEvidenceNoveltyInput[] = [];
  const omissions: NonNullable<CanonicalEvidenceSliceV1['omissions']>[number][] = [];
  const evidence = studioWorkbookEvidence(purpose, access.maySend);
  function omit(ref: { id: FactId; rev: Revision }, reason: string, itemId?: string) {
    omissions.push({ ref, ...(itemId ? { item_id: itemId } : {}), reason });
  }

  async function collectAttempt(rowId: string) {
    const fact = await tracked.fact(factId(rowId), { mode: 'following' });
    const ref = { id: fact.ref.id, rev: fact.ref.rev };
    const attempt = workbookAttempt(fact.value);
    const { questions } = attempt.paper;
    if (!questions.length) return omit(ref, 'unresolved-item-identity');
    const posttest = fact.type === posttestSubmissionType;
    const birth = await readActivitySubmissionBirth(tx, fact.ref, posttest ? posttestSubmissionType : workbookAttemptType);
    if (!birth) return omit(ref, 'unwitnessed-submission');
    const { tick } = birth;
    function unavailable(error: unknown, itemId?: string) {
      if (!isFactUnavailable(error) && !(error instanceof RequestError)) throw error;
      omit(ref, 'unavailable-process-witness', itemId);
    }
    let controlled;
    try {
      if (posttest) controlled = await evidence.openControlledSubmission(tx, tracked, attempt, tick);
    } catch (error) {
      return unavailable(error);
    }
    const paperId = controlled?.source.ref.id ?? factId(attempt.paperId);
    const issuedItemId = controlled?.issued?.issuance?.itemId;
    const items = questions.filter(q =>
      issuedItemId ? q.id === issuedItemId : !attempt.focusIds || attempt.focusIds.includes(q.id),
    );
    if (!items.length) return omit(ref, 'unresolved-item-identity');
    const pacing = new Map(attempt.pacing?.items.map(e => [e.questionId, e.effectiveDurationMs]));
    async function collectItem(item: WorkbookQuestion) {
      if (!item.id) return omit(ref, 'unresolved-item-identity');
      try {
        const opened = await evidence.openRetentionTarget(tx, tracked, paperId, item.id);
        const { observation, process, recordedAt, duration } =
          await evidence.readWorkbookEvidence(tx, tracked, opened, ref.id, undefined, watermark);
        if (BigInt(recordedAt) > BigInt(watermark) || observation.submittedAt > asOf)
          return omit(ref, 'outside-evidence-window', item.id);
        const concepts = await evidence.readItemDimensions(tx, tracked, item.sourceQuestionRef, tick);
        const itemDuration = pacing.get(item.id) ?? (items.length === 1 ? duration : undefined);
        rawItems.push({
          submission: ref,
          itemId: item.id,
          paperId: String(paperId),
          ...(item.sourceQuestionRef?.id && { sourceQuestionId: item.sourceQuestionRef.id }),
          ...(item.prompt.trim() && { promptKey: stableId(item.prompt.normalize('NFC').trim()) }),
          occurredAt: observation.submittedAt,
          concepts,
          helpLevel: process.helpLevel,
          result: observation.result,
          ...(observation.scoreNorm !== undefined && { score: observation.scoreNorm }),
          ...(observation.errorStage !== undefined && { errorStage: observation.errorStage }),
          ...(itemDuration !== undefined && { duration: itemDuration }),
        });
      } catch (error) {
        unavailable(error, item.id);
      }
    }
    for (const item of items) await collectItem(item);
  }
  await base.preloadFollowing(rows.map(row => factId(row.id)));
  for (const row of rows) await collectAttempt(row.id);
  const slice = activityEvidenceSlice(watermark, asOf, undefined, classifyEvidenceNovelty(rawItems));
  return { value: { ...slice, omissions: [...(slice.omissions ?? []), ...omissions] } };
}

type ReleasedAssessmentOutcome = Parameters<typeof workbookExamPacingEvent>[3];
type AttemptIssueCode = Extract<PythonAttemptsRead, { ok: true }>['issues'][number]['code'];

export async function readPythonAttempts(
  tx: ReadTransaction,
  args: Record<string, unknown>,
  access: {
    maySend: WorkspaceSourceRecipient;
    known: (id: string) => boolean;
    track: SourceTrack;
    recordExam?: (event: EvidenceEventV1) => void;
    includeExamItems?: boolean;
    cutoff?: Tick;
  },
): Promise<PythonAttemptsRead> {
  const scope = parsePythonAttemptSelection(args);
  if (!scope)
    return {
      ok: false,
      code: 'invalid_args',
      field: 'attempts',
      message: `请传 1–${pythonAttemptsLimit} 个不重复的作答 refs（{id, rev?}）。只统计一份卷时可传 paper_id。`,
    };
  const { paperId: scopePaperId, attempts } = scope;
  const readers = snapshotFactReaders(tx);
  const read = readers(purpose, access.maySend);
  const deniedCode = (id: string) => (access.known(id) ? ('access_revoked' as const) : ('not_found' as const));
  const open = async (id: string, types: readonly string[]) => {
    const fact = await readAvailable(() => read.fact(factId(id), { mode: 'following' }));
    return !fact ? { code: deniedCode(id) } : types.includes(fact.type) ? { fact } : { code: 'not_found' as const };
  };
  if (scopePaperId) {
    const paper = await open(scopePaperId, [workbookPaperType, retentionPaperType]);
    if ('code' in paper) return { ok: false, code: paper.code, field: 'paper_id', message: '请使用当前可读的试卷。' };
  }
  await read.preloadFollowing(attempts.map(ref => factId(ref.id)));
  async function resolveAttempt(ref: (typeof attempts)[number]): Promise<{ row: PythonAttemptRow } | { code: AttemptIssueCode }> {
    const opened = await open(ref.id, [workbookAttemptType, posttestSubmissionType]);
    if ('code' in opened) return { code: opened.code };
    const attempt = trySync(() => workbookAttempt(opened.fact.value));
    if (!attempt) return { code: 'unknown' };
    const controlled = opened.fact.type === posttestSubmissionType;
    const metaError = checkPythonAttemptMeta(controlled, scopePaperId, attempt.paperId, ref.rev, opened.fact.ref.rev);
    if (metaError) return { code: metaError };
    const collected: Parameters<SourceTrack>[] = [];
    const sources = { maySend: access.maySend, track: (...fact: Parameters<SourceTrack>) => collected.push(fact) };
    let paperId = attempt.paperId;
    let formal: ReleasedAssessmentOutcome;
    let appeals: Awaited<ReturnType<typeof readWorkspaceAppealGrades>> | undefined;
    if (controlled) {
      const birth = await readActivitySubmissionBirth(tx, opened.fact.ref, posttestSubmissionType);
      if (!birth?.unchanged || birth.submittedAt !== attempt.submittedAt) return { code: 'unknown' };
      try {
        const tracked = readers(purpose, access.maySend, { onRead: sources.track });
        const { source } = await openControlledSubmission(tx, tracked, attempt, birth.tick);
        paperId = source.ref.id;
        if (scopePaperId && paperId !== scopePaperId) return { code: 'not_found' };
      } catch (error) {
        if (!isResearchUnavailable(error)) throw error;
        return { code: deniedCode(ref.id) };
      }
    } else {
      const frozen = await openWorkbookQuestionSources(tx, opened.fact, sources);
      if (!frozen) return { code: deniedCode(ref.id) };
      if (attempt.paper.assessmentRelease)
        formal = (await readReleasedAssessment(tx, attempt, opened.fact, sources, access.cutoff)) as ReleasedAssessmentOutcome;
      appeals = await readWorkspaceAppealGrades(tx, opened.fact, sources.maySend, sources.track, access.cutoff);
      if (access.recordExam && !attempt.focusIds) {
        const event = workbookExamPacingEvent(opened.fact.ref, attempt, frozen.paper, formal, appeals);
        if (event) access.recordExam(event);
        if (access.includeExamItems) {
          const items = workbookExamPacingItems(opened.fact.ref, attempt, frozen.paper, formal, appeals);
          items.forEach(access.recordExam);
        }
      }
    }
    for (const fact of collected) access.track(...fact);
    access.track(opened.fact, 'following');
    return {
      row: projectPythonAttemptRow({
        id: ref.id,
        paperId,
        submittedAt: attempt.submittedAt,
        controlled,
        feedback: workbookAttemptView(ref.id, attempt, [], formal?.result, appeals).feedback,
        effectiveDurationMs: attempt.effectiveDurationMs,
        formalScore: formal?.state === 'complete' ? currentWorkbookScore(attempt.paper, formal.result, formal.score, appeals) : null,
      }),
    };
  }
  const rows: PythonAttemptRow[] = [];
  const issues: Extract<PythonAttemptsRead, { ok: true }>['issues'] = [];
  for (const [index, ref] of scope.attempts.entries()) {
    const resolved = await resolveAttempt(ref);
    if ('row' in resolved) rows.push(resolved.row);
    else issues.push({ index, code: resolved.code });
  }
  return buildPythonAttemptsResult(rows, issues);
}

const pythonQuestionsScanLimit = 96;
const questionOutputBytes = 12 * 1024;
type QuestionWitness = Parameters<SourceTrack>;
type PythonQuestionItem = {
  id: string;
  rev: number;
  title: string;
  prompt: string;
  kc_ids: string[];
  answer_exposed: boolean | null;
  practice_id?: string;
};

async function practiceExposure(
  tx: ReadTransaction,
  ref: Parameters<typeof arithmeticPracticePaperId>[0],
  version: number,
  maySend: WorkspaceSourceRecipient,
  track: SourceTrack,
) {
  const id = await arithmeticPracticePaperId(ref);
  const read = purposeReader(tx, maySend);
  const custodyId = await practiceCustodyId(id);
  const record = await readPracticeCustody(read, custodyId);
  if (!record) {
    // A hidden or withdrawn custody record must never downgrade a sealed exercise to a bank prompt.
    if ((await listFactsStatus(tx, [custodyId])).length) return;
    const { state, snapshot } = await readQuestionState(read, ref);
    if (state.arithmeticPractice || state.restrictions.some(
      r => ['all', 'practice', purpose].includes(r.scope),
    )) return;
    const birth = await readFactCommandBirth(tx, ref, {
      rev: 1, factType: assetType, commandTypes: ['content.saveQuestion'],
    });
    const input = recordAt(birth?.commandInput, 'input');
    if (!input || input.id !== ref || input.arithmeticPractice !== undefined) return;
    track(snapshot, 'following');
    return { kind: 'bank' as const };
  }
  if (record.value.question.id !== ref || record.value.paper.id !== id) return;
  if (record.value.kind === 'sealed' && record.value.question.rev !== version) {
    const licensed = await licensedQuestionCopy(tx, record.value.question, purpose);
    const fact = await read.fact(ref, { mode: 'pinned', rev: licensed.rev });
    if (!(await openArithmeticPractice(read, ref, fact))) return;
    track(fact, 'pinned');
  }
  track(record.fact, 'following');
  return { kind: record.value.kind, paperId: id };
}

async function confirmedAnswerDisplay(
  tx: ReadTransaction,
  source: WorkbookSourceQuestionRef,
  through: Tick,
  maySend: WorkspaceSourceRecipient,
  track: SourceTrack,
): Promise<true | null> {
  const read = purposeReader(tx, maySend);
  for (const row of await workbookAnswerDisplayCandidates(tx, source, through, purpose, 8)) {
    try {
      const evidence = await Promise.all([row.display_id, row.paper_id, row.attempt_id].map(id => read.fact(id, { mode: 'following' })));
      const material = workbookPaper(evidence[1]!.value).materialId;
      const sources: QuestionWitness[] = [];
      if (
        material &&
        !(await resolveSource(tx, material, { recipient: 'workspace', maySend, exactReadModes: true, track: (...w) => sources.push(w) }))
      )
        continue;
      for (const fact of evidence) {
        await checkStudioExternalFact(tx, fact, purpose, maySend);
        sources.push([fact, 'following']);
      }
      for (const witness of sources) track(...witness);
      return true;
    } catch (error) {
      if (!isFactUnavailable(error)) throw error;
    }
  }
  return null;
}

type EdgeEndpoint = { id?: unknown; rev?: unknown };
const revisionKey = (ref?: EdgeEndpoint) => `${ref?.id}:${ref?.rev}`;

function indexConceptEdges(edgePool: readonly LiveFactRow[], conceptKeys: ReadonlySet<string>, throughTick: bigint) {
  const edgesByQuestionRev = new Map<string, FactId[]>();
  const ids = new Set<string>();
  for (const { id, data, changedTick } of edgePool) {
    if (BigInt(changedTick) > throughTick) continue;
    const edge = data as {
      kind?: unknown;
      from?: { sourceUse?: EdgeEndpoint };
      to?: { kind?: unknown; sourceUse?: EdgeEndpoint };
    } | null;
    if (edge?.kind !== 'targets_concept' || edge.to?.kind !== 'concept' || !conceptKeys.has(revisionKey(edge.to.sourceUse)))
      continue;
    if (typeof edge.from?.sourceUse?.id !== 'string') continue;
    ids.add(edge.from.sourceUse.id);
    pushToMap(edgesByQuestionRev, revisionKey(edge.from.sourceUse), id);
  }
  return { edgesByQuestionRev, ids: [...ids] };
}

async function questionCandidates(
  tx: ReadTransaction, conceptKeys: ReadonlySet<string>, conceptIds: readonly string[], throughTick: bigint,
  held: ReadonlySet<string>,
) {
  const edges = conceptIds.length ? await listLiveFactRows(tx, {
    types: [knowledgeEdgeType], purpose, order: 'id',
    jsonClauses: [{ field: ['to', 'sourceUse', 'id'], op: 'in', values: conceptIds }],
  }) : [];
  const { edgesByQuestionRev, ids } = indexConceptEdges(edges.filter(e => !held.has(e.id)), conceptKeys, throughTick);
  const candidatePool = await listLiveFactRows(tx, {
    types: [workspaceEntryType, assetType], purpose, order: 'created_desc',
    jsonField: ['kind', 'question'], ...(conceptIds.length && { ids }),
  });
  const custodyRows = conceptIds.length ? [] : await listLiveFactRows(tx, { types: [practiceCustodyType], purpose });
  const custodiedQuestions = new Set(custodyRows.map(row => recordAt(row.data, 'question')?.id));
  const questions: FactId[] = [];
  for (const { id, currentRev, changedTick, type } of candidatePool) {
    if (held.has(id) || BigInt(changedTick) > throughTick) continue;
    if (type === assetType && !conceptKeys.size && !custodiedQuestions.has(id)) continue;
    if (conceptKeys.size && !edgesByQuestionRev.has(`${id}:${currentRev}`)) continue;
    if (questions.length === pythonQuestionsScanLimit) return { questions, edgesByQuestionRev, truncated: true };
    questions.push(id);
  }
  return { questions, edgesByQuestionRev, truncated: false };
}

async function readPythonQuestions(
  tx: ReadTransaction,
  args: PythonRead['args'],
  through: Tick,
  access: Parameters<typeof readLearningSdk>[2],
): Promise<{ value: PythonReadValue } | LearningError> {
  const held = await listMemoryHolds(tx);
  const maySend: WorkspaceSourceRecipient = Object.assign(
    (fact: FactSnapshot) => !held.has(fact.ref.id) && access.maySend(fact),
    access.maySend.recipientId ? { recipientId: access.maySend.recipientId } : {},
  );
  const sourceAccess = { recipient: 'workspace', maySend, exactReadModes: true, trackAssetBasis: true } as const;
  const conceptKeys = new Set<string>();
  const conceptWitnesses: QuestionWitness[] = [];
  const conceptIds: string[] = [];
  for (const id of Array.isArray(args.kc_ids) ? args.kc_ids : []) {
    const source = isSourceFactId(id)
      ? await resolveSource(tx, id, { ...sourceAccess, track: (...w) => conceptWitnesses.push(w) })
      : undefined;
    const root = conceptWitnesses.find(([fact]) => fact.ref.id === id && fact.ref.rev === source?.rev)?.[0];
    const asset = root?.type === assetType ? parseAsset(root.value) : undefined;
    if (source?.kind !== 'concept' ||
        (root?.type !== workspaceEntryType && !(asset?.kind === 'concept' && !asset.merged_into))) {
      return typeof id === 'string' && access.known(id)
        ? toolFailure('access_revoked', '先前打开的知识点已不可用。', tutoringFallback)
        : absent('kc_ids', '请提供当前可读取的知识点 ID。');
    }
    conceptIds.push(source.id);
    conceptKeys.add(revisionKey(source.sourceRef.fact));
  }
  const pool = await questionCandidates(tx, conceptKeys, conceptIds, BigInt(through), held);
  let truncated = pool.truncated;
  let known = false;
  let unknown = false;

  async function matchingConcepts(id: FactId, rev: Revision, witnesses: QuestionWitness[]) {
    if (!conceptKeys.size) return [];
    const edges = pool.edgesByQuestionRev.get(`${id}:${rev}`) ?? [];
    truncated ||= edges.length > pythonQuestionsScanLimit;
    const kcIds = new Set<string>();
    for (const edgeId of edges.slice(0, pythonQuestionsScanLimit)) {
      const edge = await openKnowledgeEdge(tx, edgeId, sourceAccess);
      if (edge?.value.kind !== 'targets_concept') continue;
      const { from, to } = edge;
      if (
        from.kind !== 'question' || from.id !== id || from.rev !== rev ||
        to.kind !== 'concept' || !conceptKeys.has(revisionKey(to)) || kcIds.has(to.id)
      ) continue;
      kcIds.add(to.id);
      witnesses.push(...edge.opened);
    }
    return kcIds.size ? [...kcIds].sort() : undefined;
  }

  async function readQuestion(id: FactId): Promise<PythonQuestionItem | undefined> {
    const witnesses: QuestionWitness[] = [];
    const track: SourceTrack = (...w) => witnesses.push(w);
    const source = await resolveSource(tx, id, { ...sourceAccess, track });
    const root = witnesses.find(([fact]) => fact.ref.id === id)?.[0];
    if (!isSourceFactId(id) || source?.kind !== 'question' || !root) return;
    const kcIds = await matchingConcepts(id, source.rev, witnesses);
    if (!kcIds) return;
    const custody =
      root.type === assetType
        ? await readAvailable(() => practiceExposure(tx, root.ref.id, root.ref.rev, maySend, track))
        : undefined;
    if (root.type !== workspaceEntryType && !custody) return;
    const confirmed = await confirmedAnswerDisplay(tx, root.ref, through, maySend, track);
    const answerExposed =
      confirmed ?? (custody?.kind === 'sealed' && (await questionNegativeCurrent(tx, root.ref.id, access.turn, true)) ? false : null);
    if (answerExposed === null) unknown = true;
    else known = true;
    if (answerExposed === false) access.trackNegative(id);
    for (const witness of witnesses) access.track(...witness);
    if (args.answer_exposed !== undefined && args.answer_exposed !== answerExposed) return;
    const prompt = root.type === workspaceEntryType ? workspaceEntry(root.value).body : source.content;
    if (typeof prompt !== 'string' || !prompt.trim()) return;
    return {
      id, rev: source.rev, title: source.title, prompt, kc_ids: kcIds, answer_exposed: answerExposed,
      ...(custody && custody.kind !== 'bank' && { practice_id: custody.paperId }),
    };
  }

  const items: PythonQuestionItem[] = [];
  let remainingBytes = questionOutputBytes;
  const limit = typeof args.limit === 'number' ? args.limit : 30;
  for (const id of pool.questions) {
    const item = await readQuestion(id);
    if (!item) continue;
    remainingBytes -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (items.length === limit || remainingBytes < 0) {
      truncated = true;
      break;
    }
    items.push(item);
  }
  for (const witness of conceptWitnesses) access.track(...witness);
  return {
    value: { scope: questionScope, coverage: unknown || truncated ? (known ? 'partial' : 'unknown') : 'complete', truncated, items },
  };
}
