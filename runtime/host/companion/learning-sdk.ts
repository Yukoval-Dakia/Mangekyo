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
  type AuthorizedReadContext,
  factId,
  isFactUnavailable,
  isFactWitnessMismatch,
  listFactIds,
  listFactsStatus,
  stableId,
  listRevisionProvenance,
  readAvailable,
  type CanonicalEvidenceSliceV1,
  type EvidenceEventV1,
  type FactId,
  type FactIdsQuery,
  type FactReadOptions,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel/host-api';
import {
  licensedQuestionCopy, openMountedWorkbookItems, workbookAnswerDisplayCandidates,
} from '@mangekyo/module-activity/views/evidence-read';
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
import { readQuestionState } from '@mangekyo/module-content/views/question-release';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { eventAttributionStatus } from '@mangekyo/module-learner/views/evidence-slice-v2';
import { buildPythonAttemptsResult, checkPythonAttemptMeta, projectPythonAttemptRow } from '@mangekyo/module-learner/views/retention-slice';
import { readReleasedAssessment } from '../classroom-workbook/workbook-diagnosis.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { checkStudioExternalFact } from '../core/external-source-host.ts';
import { openModelRead } from '../core/outbound-read.ts';
import { purpose } from '../core/identity.ts';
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
import { studioWorkbookEvidence } from '../knowledge/posttest-reads.ts';
import { readWorkspaceAppealGrades } from '../knowledge/workspace-read.ts';
import { decodeReadCursor, encodeReadCursor, readCursorAuthority } from '../knowledge/read-cursor.ts';

const tutoringFallback = { tool: 'read_context', args: { intent: 'tutoring' } } as const;
const firstRev = 1 as Revision;
const badPaperMsg = '请提供当前获准的试卷引用。';
const badKcMsg = '请提供可读取的知识点 ID。';

function parseOffsetCursor(raw: unknown): { offset: number } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (Object.keys(row).length !== 1 || typeof row.o !== 'number' || !Number.isSafeInteger(row.o) ||
      row.o < 1 || row.o > 10_000) return undefined;
  return { offset: row.o };
}

function parsePrereqCursor(raw: unknown): { inboundSkip: number; outboundSkip: number } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (Object.keys(row).some(k => k !== 'i' && k !== 'o')) return undefined;
  const { i, o } = row;
  if (typeof i !== 'number' || !Number.isSafeInteger(i) || i < -1 || i > 1024) return undefined;
  if (typeof o !== 'number' || !Number.isSafeInteger(o) || o < -1 || o > 1024) return undefined;
  if (i === -1 && o === -1) return undefined;
  return { inboundSkip: i, outboundSkip: o };
}

type TeachingRead = AuthorizedReadContext<'teaching'>;

async function* visibleCandidates(
  tx: ReadTransaction, read: TeachingRead, query: FactIdsQuery, through?: bigint,
) {
  const ids = await listFactIds(tx, { ...query, purpose });
  let eligible: Set<FactId> | undefined;
  if (through !== undefined) {
    const heads = await listFactsStatus(tx, ids);
    const refs = heads.map(row => ({ id: row.id, rev: row.currentRev as Revision }));
    const ticks = await listRevisionProvenance(tx, refs);
    eligible = new Set(ticks.filter(row => BigInt(row.tick) <= through).map(row => row.id));
  }
  for (const id of ids) {
    if (eligible && !eligible.has(id)) continue;
    const fact = await readAvailable(() => read.fact(id, { mode: 'following' }));
    if (fact) yield fact;
  }
}

function trackedModelFact(
  tx: ReadTransaction, read: TeachingRead, maySend: WorkspaceSourceRecipient, track: SourceTrack,
) {
  return async (id: FactId, options: FactReadOptions) => {
    const snapshot = await read.fact(id, options);
    await checkStudioExternalFact(tx, snapshot, purpose, maySend);
    track(snapshot, options.mode);
    return snapshot;
  };
}

async function readAttemptRefs(
  tx: ReadTransaction, reader: AuthorizedReadContext<'teaching'>,
  selection: {
    paperIds: readonly string[] | null;
    wholePaper: boolean;
    since: string | null;
    asOf: string;
    watermark: Tick;
    offset?: number;
  },
) {
  const { paperIds, wholePaper, since, asOf, offset = 0 } = selection;
  const types = wholePaper ? [workbookAttemptType] : [workbookAttemptType, posttestSubmissionType];
  const query = { types, order: 'created_desc' } as const;
  const attempts = visibleCandidates(tx, reader, query, BigInt(selection.watermark));
  const paperSet = paperIds ? new Set(paperIds) : null;
  const issuanceIds = paperSet && !wholePaper && new Set(await listFactIds(tx, { types: [posttestIssuanceType], purpose }));
  const matchesIssuance = memoAsync(async (pid: string) => {
    if (!paperSet || !issuanceIds || !issuanceIds.has(factId(pid))) return false;
    const issuance = await readAvailable(() => reader.fact(factId(pid), { mode: 'pinned', rev: firstRev }));
    const paper = (issuance?.value as { paper?: { id?: unknown } } | null)?.paper?.id;
    return typeof paper === 'string' && paperSet.has(paper);
  });
  const refs: { id: string; rev: number }[] = [];
  let matched = 0;
  for await (const { ref, type, value: data } of attempts) {
    const val = data as { submittedAt?: unknown; paperId?: unknown; focusIds?: unknown } | null;
    if (wholePaper && val?.focusIds != null) continue;
    if (typeof val?.submittedAt !== 'string') continue;
    if ((since !== null && val.submittedAt < since) || val.submittedAt > asOf) continue;
    if (paperSet) {
      const pid = typeof val.paperId === 'string' ? val.paperId : '';
      const matches = type === workbookAttemptType
        ? paperSet.has(pid)
        : type === posttestSubmissionType && pid && await matchesIssuance(pid);
      if (!matches) continue;
    }
    matched += 1;
    if (matched <= offset) continue;
    refs.push({ id: ref.id, rev: ref.rev });
    if (refs.length > pythonAttemptsLimit) break;
  }
  return refs;
}

const absent = (field: string, message: string) => toolFailure('not_found', message, tutoringFallback, field);

async function readPrerequisites(tx: ReadTransaction, args: PythonRead['args'], access: Parameters<typeof readLearningSdk>[2]) {
  const id = args.kc_id;
  if (!isSourceFactId(id)) return absent('kc_id', badKcMsg);
  const hops = typeof args.depth === 'number' ? args.depth : 2;
  const authority = await readCursorAuthority(tx, {
    entry: 'sdk_kg_prereqs', purpose, recipient: `workspace:${access.maySend.recipientId ?? ''}`,
    query: { kc_id: id, depth: hops },
  });
  let page: { inboundSkip: number; outboundSkip: number } | undefined;
  if (args.cursor !== undefined) {
    const decoded = decodeReadCursor(args.cursor, authority, parsePrereqCursor);
    if (!decoded.ok) return toolFailure(decoded.code, decoded.message, tutoringFallback, 'cursor');
    page = decoded.payload;
  }
  const graph = await pythonPrerequisites(id, hops, (direction, select, fits, skipEdges) => {
    const query = {
      conceptId: id, hops, direction, edgeKinds: pythonPrerequisiteKinds,
      conceptsOnly: true, skipEdges, maxBytes: 12 * 1024,
    };
    const source = { recipient: 'workspace', maySend: access.maySend, track: access.track, exactReadModes: true } as const;
    return readKnowledgeGraph(tx, query, source, select, fits);
  }, page);
  if (graph.state === 'ready') {
    const nextCursor = graph.nextPage
      ? encodeReadCursor(authority, { i: graph.nextPage.inboundSkip, o: graph.nextPage.outboundSkip })
      : undefined;
    return {
      value: {
        ...graph.value,
        ...(nextCursor ? { cursor: nextCursor, nextCursor } : {}),
      },
    };
  }
  return graph.state === 'missing-root' && access.known(id)
    ? toolFailure('access_revoked', '先前打开的知识点已不可用。', tutoringFallback)
    : absent('kc_id', badKcMsg);
}

export async function readLearningSdk(
  tx: ReadTransaction,
  request: PythonRead,
  recipient: {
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
  const { read, maySend } = await openModelRead(tx, purpose, recipient.maySend);
  const access = { ...recipient, maySend };
  if (method === 'questions') return readPythonQuestions(tx, args, watermark, access, read);
  if (method === 'kg_prereqs') return readPrerequisites(tx, args, access);
  if (method === 'forgetting_risks') {
    const horizonHours = typeof args.horizon_hours === 'number' ? args.horizon_hours : 48;
    const { maySend, track, trackRetention } = access;
    return { value: await readForgettingRisks(tx, maySend, { asOf, watermark, horizonHours, track, trackRetention }) };
  }
  if (args.subject !== undefined) return absent('subject', '作答没有可核对的学科归属。');

  const trackedFact = trackedModelFact(tx, read, maySend, access.track);
  const tracked = { fact: trackedFact };
  const includeExamItems = method === 'evidence_slice' && args.exam_pacing_items === true;
  const wholePaper = includeExamItems || (method === 'evidence_slice' && args.exam_pacing === true);
  const events: EvidenceEventV1[] = [];
  const paperIds = Array.isArray(args.paper_ids) ? args.paper_ids : null;
  const since = typeof args.since === 'string' ? new Date(args.since).toISOString() : null;
  const authority = await readCursorAuthority(tx, {
    entry: method === 'attempts' ? 'sdk_attempts' : 'sdk_evidence_slice',
    purpose,
    recipient: `workspace:${maySend.recipientId ?? ''}`,
    query: { paperIds, since, wholePaper, includeExamItems },
  });
  let offset = 0;
  if (args.cursor !== undefined) {
    const decoded = decodeReadCursor(args.cursor, authority, parseOffsetCursor);
    if (!decoded.ok) return toolFailure(decoded.code, decoded.message, tutoringFallback, 'cursor');
    offset = decoded.payload.offset;
  }
  let hasMoreAttempts = false;
  async function selectedAttempts(): Promise<PythonAttemptRow[] | LearningError> {
    for (const id of paperIds ?? []) {
      if (!isSourceFactId(id)) return absent('paper_ids', badPaperMsg);
      const paper = await readAvailable(() => trackedFact(factId(id), { mode: 'following' }));
      if (!paper && access.known(id)) return toolFailure('access_revoked', '先前打开的试卷已不可用。', tutoringFallback);
      if (paper?.type !== workbookPaperType && paper?.type !== retentionPaperType) return absent('paper_ids', badPaperMsg);
    }
    const fetched = await readAttemptRefs(tx, read, { paperIds, wholePaper, since, asOf, watermark, offset });
    hasMoreAttempts = fetched.length > pythonAttemptsLimit;
    const refs = fetched.slice(0, pythonAttemptsLimit);
    if (!refs.length) return [];
    const recordExam = (event: EvidenceEventV1) => events.push(event);
    const reader = wholePaper ? { ...access, includeExamItems, cutoff: watermark, recordExam } : access;
    const declared = await resolvePythonAttempts(tx, { refs }, reader, read);
    if (declared.ok && !declared.issues.length) return declared.rows;
    if (declared.issues?.some(item => item.code === 'access_revoked'))
      return toolFailure('access_revoked', '先前打开的作答已不可使用。', tutoringFallback);
    return method === 'attempts'
      ? absent('attempts', '选择中有无法确认的作答，未向 Python 提供部分统计。')
      : absent('evidence_slice', '部分作答来源无法确认，不能当作空证据切片。');
  }
  const rows = await selectedAttempts();
  if ('ok' in rows) return rows;
  const nextCursor = hasMoreAttempts ? encodeReadCursor(authority, { o: offset + rows.length }) : undefined;
  const pageMeta = hasMoreAttempts || args.cursor !== undefined
    ? {
        truncated: hasMoreAttempts, incomplete: hasMoreAttempts,
        ...(nextCursor ? { cursor: nextCursor, nextCursor } : {}),
      }
    : undefined;
  if (method === 'attempts') {
    return { value: pageMeta ? { items: rows, ...pageMeta } : rows };
  }
  if (wholePaper) {
    const slice = activityEvidenceSlice(watermark, asOf, undefined, []);
    const v2Events = events.map((ev): (typeof slice.events)[number] => ({
      ...ev,
      fact_ref: ev.exam_pacing_item?.attempt_ref ?? { id: ev.ref, rev: ev.rev },
      attribution_status: eventAttributionStatus({ concept_ids: ev.concept_ids }),
    }));
    return { value: { ...slice, events: v2Events, ...(pageMeta ?? {}) } };
  }

  const rawItems: ActivityEvidenceNoveltyInput[] = [];
  const omissions: NonNullable<CanonicalEvidenceSliceV1['omissions']>[number][] = [];
  const evidence = studioWorkbookEvidence(purpose, access.maySend);
  const mountedItem = openMountedWorkbookItems(tx, tracked, isResearchUnavailable);
  function omit(ref: { id: FactId; rev: Revision }, reason: string, itemId?: string) {
    omissions.push({ ref, ...(itemId ? { item_id: itemId } : {}), reason });
  }

  async function collectAttempt(rowId: string) {
    const fact = await trackedFact(factId(rowId), { mode: 'following' });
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
        // Ordinary workbook help events alone cannot attest to a clean display. Reopen its presentation,
        // previous feedback and other mounts before accepting an independent result.
        const helpLevel = !posttest && process.helpLevel === 'unknown'
          ? (await mountedItem(fact.ref, opened.source.ref, item.id, tick, undefined, item)).process.helpLevel
          : process.helpLevel;
        const itemDuration = pacing.get(item.id) ?? (items.length === 1 ? duration : undefined);
        rawItems.push({
          submission: ref,
          itemId: item.id,
          paperId: String(paperId),
          ...(item.sourceQuestionRef?.id && { sourceQuestionId: item.sourceQuestionRef.id }),
          ...(item.prompt.trim() && { promptKey: stableId(item.prompt.normalize('NFC').trim()) }),
          occurredAt: observation.submittedAt,
          concepts,
          helpLevel,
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
  for (const row of rows) await collectAttempt(row.id);
  const slice = activityEvidenceSlice(watermark, asOf, undefined, classifyEvidenceNovelty(rawItems));
  return { value: { ...slice, omissions: [...(slice.omissions ?? []), ...omissions], ...(pageMeta ?? {}) } };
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
  const { read, maySend } = await openModelRead(tx, purpose, access.maySend);
  return resolvePythonAttempts(tx, args, { ...access, maySend }, read);
}

async function resolvePythonAttempts(
  tx: ReadTransaction, args: Record<string, unknown>,
  access: Parameters<typeof readPythonAttempts>[2], read: TeachingRead,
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
  const evidence = studioWorkbookEvidence(purpose, access.maySend);
  const deniedCode = (id: string) => (access.known(id) ? ('access_revoked' as const) : ('not_found' as const));
  const open = async (id: string, types: readonly string[]) => {
    const fact = await readAvailable(() => read.fact(factId(id), { mode: 'following' }));
    return !fact ? { code: deniedCode(id) } : types.includes(fact.type) ? { fact } : { code: 'not_found' as const };
  };
  if (scopePaperId) {
    const paper = await open(scopePaperId, [workbookPaperType, retentionPaperType]);
    if ('code' in paper) return { ok: false, code: paper.code, field: 'paper_id', message: '请使用当前可读的试卷。' };
  }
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
        const tracked = { fact: trackedModelFact(tx, read, access.maySend, sources.track) };
        const { source } = await evidence.openControlledSubmission(tx, tracked, attempt, birth.tick);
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
  read: AuthorizedReadContext<'teaching'>,
  track: SourceTrack,
) {
  const id = await arithmeticPracticePaperId(ref);
  const custodyId = await practiceCustodyId(id);
  const record = await readPracticeCustody(read, custodyId);
  if (!record) {
    // A hidden or withdrawn custody record must never downgrade a sealed exercise to a bank prompt.
    if ((await listFactsStatus(tx, [custodyId])).length) return;
    const { state, snapshot } = await readQuestionState(read, ref);
    if (state.arithmeticPractice || state.restrictions.some(
      r => ['all', 'practice', purpose].includes(r.scope),
    )) return;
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
  read: AuthorizedReadContext<'teaching'>,
  maySend: WorkspaceSourceRecipient,
  track: SourceTrack,
): Promise<true | null> {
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

async function questionCandidates(
  tx: ReadTransaction, read: TeachingRead, conceptKeys: ReadonlySet<string>, through: bigint, skip = 0,
) {
  const edgesByQuestionRev = new Map<string, FactId[]>();
  const edges = { types: [knowledgeEdgeType], jsonField: ['kind', 'targets_concept'] } as const;
  if (conceptKeys.size) for await (const { ref, value: data } of visibleCandidates(tx, read, edges, through)) {
    const edge = data as {
      kind?: unknown;
      from?: { sourceUse?: EdgeEndpoint };
      to?: { kind?: unknown; sourceUse?: EdgeEndpoint };
    } | null;
    if (edge?.kind !== 'targets_concept' || edge.to?.kind !== 'concept' || !conceptKeys.has(revisionKey(edge.to.sourceUse)))
      continue;
    pushToMap(edgesByQuestionRev, revisionKey(edge.from?.sourceUse), ref.id);
  }
  const custodiedQuestions = new Set<string>();
  if (!conceptKeys.size) for await (const row of visibleCandidates(tx, read, { types: [practiceCustodyType] })) {
    const qid = (row.value as { question?: { id?: unknown } } | null)?.question?.id;
    if (typeof qid === 'string') custodiedQuestions.add(qid);
  }
  const candidates = {
    types: [workspaceEntryType, assetType], order: 'created_desc', jsonField: ['kind', 'question'],
  } as const;
  const questions: FactId[] = [];
  let matched = 0;
  for await (const { ref, type } of visibleCandidates(tx, read, candidates, through)) {
    const { id, rev: currentRev } = ref;
    if (type === assetType && !conceptKeys.size && !custodiedQuestions.has(id)) continue;
    if (conceptKeys.size && !edgesByQuestionRev.has(`${id}:${currentRev}`)) continue;
    matched += 1;
    if (matched <= skip) continue;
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
  read: TeachingRead,
): Promise<{ value: PythonReadValue } | LearningError> {
  const { maySend } = access;
  const limit = typeof args.limit === 'number' ? args.limit : 30;
  const authority = await readCursorAuthority(tx, {
    entry: 'sdk_questions',
    purpose,
    recipient: `workspace:${maySend.recipientId ?? ''}`,
    query: { kc_ids: args.kc_ids ?? null, answer_exposed: args.answer_exposed ?? null, limit },
  });
  let skip = 0;
  if (args.cursor !== undefined) {
    const decoded = decodeReadCursor(args.cursor, authority, parseOffsetCursor);
    if (!decoded.ok) return toolFailure(decoded.code, decoded.message, tutoringFallback, 'cursor');
    skip = decoded.payload.offset;
  }
  const sourceAccess = { recipient: 'workspace', maySend, exactReadModes: true, trackAssetBasis: true } as const;
  const conceptKeys = new Set<string>();
  const conceptWitnesses: QuestionWitness[] = [];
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
    conceptKeys.add(revisionKey(source.sourceRef.fact));
  }
  const pool = await questionCandidates(tx, read, conceptKeys, BigInt(through), skip);
  let truncated = pool.truncated;
  let known = false;
  let unknown = false;

  async function matchingConcepts(id: FactId, rev: Revision, witnesses: QuestionWitness[]) {
    if (!conceptKeys.size) return [];
    const edges = pool.edgesByQuestionRev.get(`${id}:${rev}`) ?? [];
    truncated ||= edges.length > pythonQuestionsScanLimit;
    const kcIds = new Set<string>();
    for (const edgeId of edges.slice(0, pythonQuestionsScanLimit)) {
      let edge;
      try { edge = await openKnowledgeEdge(tx, edgeId, sourceAccess); }
      catch (error) { if (isFactWitnessMismatch(error)) continue; throw error; }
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
        ? await readAvailable(() => practiceExposure(tx, root.ref.id, root.ref.rev, read, track))
        : undefined;
    if (root.type !== workspaceEntryType && !custody) return;
    const confirmed = await confirmedAnswerDisplay(tx, root.ref, through, read, maySend, track);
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
  let consumedCandidates = 0;
  for (let idx = 0; idx < pool.questions.length; idx += 1) {
    const id = pool.questions[idx]!;
    const item = await readQuestion(id);
    if (!item) {
      consumedCandidates = idx + 1;
      continue;
    }
    remainingBytes -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (items.length === limit || (items.length > 0 && remainingBytes < 0)) {
      truncated = true;
      break;
    }
    items.push(item);
    consumedCandidates = idx + 1;
  }
  const nextOffset = skip + consumedCandidates;
  const hasNext = truncated && consumedCandidates > 0;
  const nextCursor = hasNext ? encodeReadCursor(authority, { o: nextOffset }) : undefined;
  for (const witness of conceptWitnesses) access.track(...witness);
  return {
    value: {
      scope: questionScope,
      coverage: unknown || truncated ? (known ? 'partial' : 'unknown') : 'complete',
      truncated,
      incomplete: truncated,
      ...(nextCursor ? { cursor: nextCursor, nextCursor } : {}),
      items,
    },
  };
}
