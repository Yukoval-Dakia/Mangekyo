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
  createAuthorizedFactReader,
  createCommandReadContext,
  factId,
  isFactUnavailable,
  listFactIds,
  listFactsStatus,
  listLiveFactRows,
  listRevisionProvenance,
  readAvailable,
  readCurrentFactValues,
  type CanonicalEvidenceSliceV1,
  type EvidenceEventV1,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { licensedQuestionCopy, workbookAnswerDisplayCandidates } from '@mangekyo/module-activity/views/evidence-read';
import { activityEvidenceSlice, workbookExamPacingEvent, workbookExamPacingItems } from '@mangekyo/module-activity/views/evidence';
import { readActivitySubmissionBirth } from '@mangekyo/module-activity/views/learning-attempt-read';
import { arithmeticPracticePaperId, practiceCustodyId, readPracticeCustody } from '@mangekyo/module-activity/views/sealed-practice';
import { practiceCustodyType } from '@mangekyo/module-activity/views/practice-custody-values';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import { posttestIssuanceType, posttestSubmissionType, retentionPaperType } from '@mangekyo/module-activity/views/retention-posttest';
import {
  workbookAttempt,
  workbookAttemptType,
  workbookPaper,
  workbookPaperType,
  type WorkbookSourceQuestionRef,
} from '@mangekyo/module-activity/views/workbook-values';
import { currentWorkbookScore, workbookAttemptView } from '@mangekyo/module-activity/views/workbook-assessment-values';
import { workspaceEntry, workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { openArithmeticPractice } from '@mangekyo/module-content/views/arithmetic-practice';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { buildPythonAttemptsResult, checkPythonAttemptMeta, projectPythonAttemptRow } from '@mangekyo/module-learner/views/retention-slice';
import { openWorkbookQuestionSources } from '../knowledge/source-read.ts';
import { readReleasedAssessment } from '../classroom-workbook/workbook-diagnosis.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { checkStudioExternalFact, createExternalSourceReader } from '../core/external-source-host.ts';
import { purpose, purposeReader } from '../core/identity.ts';
import {
  openKnowledgeEdge,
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

type ActivityEvidenceObservation = Parameters<typeof activityEvidenceSlice>[3][number];
type RawItemObservation = Omit<ActivityEvidenceObservation, 'novelty' | 'itemId'> & {
  readonly itemId: string;
  readonly paperId: string;
  readonly sourceQuestionId?: string;
};

const tutoringFallback = { tool: 'read_context', args: { intent: 'tutoring' } } as const;
const firstRev = 1 as Revision;
const badPaperMsg = '请提供当前获准的试卷引用。';
const badKcMsg = '请提供可读取的知识点 ID。';

async function readAttemptRefs(
  tx: ReadTransaction,
  q: {
    types: readonly string[];
    since: string | null;
    asOf: string;
    watermark: Tick;
    paperIds: readonly string[] | null;
    limit: number;
  },
) {
  const ids = await listFactIds(tx, { types: q.types, purpose, order: 'created_desc' });
  if (!ids.length) return [];
  const [statuses, values] = await Promise.all([listFactsStatus(tx, ids), readCurrentFactValues(tx, ids)]);
  const statusById = new Map(statuses.map(s => [s.id, s]));
  const valueById = new Map(values.map(v => [v.id, v.value as { submittedAt?: unknown; paperId?: unknown } | null]));
  const tickById = new Map(
    (
      await listRevisionProvenance(
        tx,
        statuses.map(s => ({ id: s.id, rev: s.currentRev as Revision })),
      )
    ).map(p => [p.id, BigInt(p.tick)]),
  );
  const watermark = BigInt(q.watermark);
  const paperSet = q.paperIds ? new Set(q.paperIds) : null;
  const issuanceIds =
    paperSet && q.types.includes(posttestSubmissionType)
      ? new Set(await listFactIds(tx, { types: [posttestIssuanceType], purpose }))
      : null;
  const issuanceCache = new Map<string, boolean>();
  const reader = createCommandReadContext(tx, purpose);
  const matchesIssuance = async (pid: string) => {
    if (issuanceCache.has(pid)) return issuanceCache.get(pid)!;
    const ok = Boolean(
      issuanceIds?.has(factId(pid)) &&
        (await readAvailable(async () => {
          const paper = ((await reader.fact(factId(pid), { mode: 'pinned', rev: firstRev })).value as { paper?: { id?: unknown } } | null)
            ?.paper?.id;
          return typeof paper === 'string' && paperSet!.has(paper);
        })),
    );
    issuanceCache.set(pid, ok);
    return ok;
  };
  const refs: { id: string; rev: number }[] = [];
  for (const id of ids) {
    const status = statusById.get(id);
    const tick = tickById.get(id);
    const val = valueById.get(id);
    if (!status || tick === undefined || tick > watermark || typeof val?.submittedAt !== 'string') continue;
    if ((q.since !== null && val.submittedAt < q.since) || val.submittedAt > q.asOf) continue;
    if (paperSet) {
      const pid = typeof val.paperId === 'string' ? val.paperId : '';
      if (
        !(status.type === workbookAttemptType
          ? paperSet.has(pid)
          : status.type === posttestSubmissionType && Boolean(pid) && (await matchesIssuance(pid)))
      )
        continue;
    }
    refs.push({ id, rev: status.currentRev });
    if (refs.length >= q.limit) break;
  }
  return refs;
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
  const absent = (field: string, message: string) => toolFailure('not_found', message, tutoringFallback, field);
  if (request.method === 'questions') return readPythonQuestions(tx, request.args, watermark, access);
  if (request.method === 'kg_prereqs') {
    const id = request.args.kc_id;
    if (!isSourceFactId(id)) return absent('kc_id', badKcMsg);
    const hops = typeof request.args.depth === 'number' ? request.args.depth : 2;
    const graph = await pythonPrerequisites(id, hops, (direction, select, fits) =>
      readKnowledgeGraph(
        tx,
        { conceptId: id, hops, direction, edgeKinds: pythonPrerequisiteKinds, conceptsOnly: true },
        { recipient: 'workspace', maySend: access.maySend, track: access.track, exactReadModes: true },
        select,
        fits,
      ),
    );
    if (graph.state === 'ready') return { value: graph.value };
    return graph.state === 'missing-root' && access.known(id)
      ? toolFailure('access_revoked', '先前打开的知识点已不可用。', tutoringFallback)
      : absent('kc_id', badKcMsg);
  }
  if (request.method === 'forgetting_risks') {
    return {
      value: await readForgettingRisks(tx, access.maySend, {
        asOf,
        watermark,
        horizonHours: typeof request.args.horizon_hours === 'number' ? request.args.horizon_hours : 48,
        track: access.track,
        trackRetention: access.trackRetention,
      }),
    };
  }
  if ('subject' in request.args && request.args.subject !== undefined) return absent('subject', '作答没有可核对的学科归属。');

  const tracked = createExternalSourceReader(tx, { purpose, recipient: access.maySend, track: access.track });
  const paperIds = 'paper_ids' in request.args && Array.isArray(request.args.paper_ids) ? (request.args.paper_ids as string[]) : null;
  for (const id of paperIds ?? []) {
    if (!isSourceFactId(id)) return absent('paper_ids', badPaperMsg);
    const paper = await readAvailable(() => tracked.fact(factId(id), { mode: 'following' }));
    if (!paper)
      return access.known(id)
        ? toolFailure('access_revoked', '先前打开的试卷已不可用。', tutoringFallback)
        : absent('paper_ids', badPaperMsg);
    if (paper.type !== workbookPaperType && paper.type !== retentionPaperType) return absent('paper_ids', badPaperMsg);
  }
  const includeExamItems = request.method === 'evidence_slice' && request.args.exam_pacing_items === true;
  const wholePaper = includeExamItems || (request.method === 'evidence_slice' && request.args.exam_pacing === true);
  const since = 'since' in request.args && typeof request.args.since === 'string' ? new Date(request.args.since).toISOString() : null;
  const refs = await readAttemptRefs(tx, {
    types: wholePaper ? [workbookAttemptType] : [workbookAttemptType, posttestSubmissionType],
    since,
    asOf,
    watermark,
    paperIds,
    limit: pythonAttemptsLimit + 1,
  });
  if (refs.length > pythonAttemptsLimit)
    return toolFailure('limit_exceeded', `本次选择超过 ${pythonAttemptsLimit} 份作答，请缩小时间范围。`, tutoringFallback);
  const events: EvidenceEventV1[] = [];
  const declared = refs.length
    ? await readPythonAttempts(
        tx,
        { refs },
        wholePaper
          ? { ...access, includeExamItems, cutoff: watermark, recordExam: (event: EvidenceEventV1) => events.push(event) }
          : access,
      )
    : undefined;
  const rows = declared?.ok ? declared.rows : [];
  if (declared?.issues?.some(item => item.code === 'access_revoked'))
    return toolFailure('access_revoked', '先前打开的作答已不可使用。', tutoringFallback);
  if (request.method === 'attempts') {
    if (declared && (!declared.ok || declared.issues.length))
      return absent('attempts', '选择中有无法确认的作答，未向 Python 提供部分统计。');
    return { value: rows };
  }
  if (declared && (!declared.ok || declared.issues.length)) return absent('evidence_slice', '部分作答来源无法确认，不能当作空证据切片。');
  if (wholePaper) {
    const v2Events = events.map(ev => ({
      ...ev,
      fact_ref: ev.exam_pacing_item?.attempt_ref ?? { id: ev.ref, rev: ev.rev },
      attribution_status: (ev.concept_ids.length === 1
        ? 'single_kc_fallback'
        : ev.concept_ids.length > 1
          ? 'question_fallback'
          : 'unknown') as 'single_kc_fallback' | 'question_fallback' | 'unknown',
    }));
    return { value: { ...activityEvidenceSlice(watermark, asOf, undefined, []), events: v2Events } };
  }

  const rawItems: RawItemObservation[] = [];
  const omissions: NonNullable<CanonicalEvidenceSliceV1['omissions']>[number][] = [];
  const evidence = studioWorkbookEvidence(purpose, access.maySend);
  const omitReason = (ref: { id: ReturnType<typeof factId>; rev: Revision }, reason: string, itemId?: string): void => {
    omissions.push({ ref, ...(itemId ? { item_id: itemId } : {}), reason } as NonNullable<CanonicalEvidenceSliceV1['omissions']>[number]);
  };

  async function collectAttempt(rowId: string) {
    const fact = await tracked.fact(factId(rowId), { mode: 'following' });
    const ref = { id: fact.ref.id, rev: fact.ref.rev };
    const attempt = workbookAttempt(fact.value);
    if (!attempt.paper.questions.length) return omitReason(ref, 'unresolved-item-identity');
    const birth = await readActivitySubmissionBirth(
      tx,
      fact.ref,
      fact.type === posttestSubmissionType ? posttestSubmissionType : workbookAttemptType,
    );
    if (!birth) return omitReason(ref, 'unwitnessed-submission');
    let controlled;
    try {
      controlled =
        fact.type === posttestSubmissionType ? await evidence.openControlledSubmission(tx, tracked, attempt, birth.tick) : undefined;
    } catch (error) {
      if (!(isFactUnavailable(error) || error instanceof RequestError)) throw error;
      return omitReason(ref, 'unavailable-process-witness');
    }
    const paperId = controlled?.source.ref.id ?? factId(attempt.paperId);
    const issuedItemId = controlled?.issued?.issuance?.itemId;
    const items = issuedItemId ? attempt.paper.questions.filter(q => q.id === issuedItemId) : attempt.paper.questions;
    if (!items.length) return omitReason(ref, 'unresolved-item-identity');
    for (const item of items) {
      if (!item.id) {
        omitReason(ref, 'unresolved-item-identity');
        continue;
      }
      try {
        const opened = await evidence.openRetentionTarget(tx, tracked, paperId, item.id);
        const { observation, process, recordedAt, duration } = await evidence.readWorkbookEvidence(
          tx,
          tracked,
          opened,
          fact.ref.id,
          undefined,
          watermark,
        );
        if (BigInt(recordedAt) > BigInt(watermark) || observation.submittedAt > asOf) {
          omitReason(ref, 'outside-evidence-window', item.id);
          continue;
        }
        const concepts = await evidence.readItemDimensions(tx, tracked, item.sourceQuestionRef, birth.tick);
        const itemDuration =
          attempt.pacing?.items.find(e => e.questionId === item.id)?.effectiveDurationMs ??
          (attempt.paper.questions.length === 1 ? duration : undefined);
        rawItems.push({
          submission: ref,
          itemId: item.id,
          paperId: String(paperId),
          ...(item.sourceQuestionRef?.id ? { sourceQuestionId: item.sourceQuestionRef.id } : {}),
          occurredAt: observation.submittedAt,
          concepts,
          helpLevel: process.helpLevel,
          result: observation.result,
          ...(observation.scoreNorm === undefined ? {} : { score: observation.scoreNorm }),
          ...(observation.errorStage === undefined ? {} : { errorStage: observation.errorStage }),
          ...(itemDuration === undefined ? {} : { duration: itemDuration }),
        });
      } catch (error) {
        if (!(isFactUnavailable(error) || error instanceof RequestError)) throw error;
        omitReason(ref, 'unavailable-process-witness', item.id);
      }
    }
  }
  for (const row of rows) await collectAttempt(row.id);
  const slice = activityEvidenceSlice(watermark, asOf, undefined, classifyEvidenceNovelty(rawItems));
  return { value: { ...slice, omissions: [...(slice.omissions ?? []), ...omissions] } };
}

export function classifyEvidenceNovelty(rawItems: readonly RawItemObservation[]): ActivityEvidenceObservation[] {
  const sorted = [...rawItems].sort((a, b) => {
    const lt = Date.parse(a.occurredAt);
    const rt = Date.parse(b.occurredAt);
    return (
      (Number.isFinite(lt) && Number.isFinite(rt) ? lt - rt : a.occurredAt.localeCompare(b.occurredAt)) ||
      String(a.submission.id).localeCompare(String(b.submission.id)) ||
      a.itemId.localeCompare(b.itemId)
    );
  });
  const seenQuestions = new Set<string>();
  const seenConceptKeys = new Set<string>();
  const seenConceptPapers = new Map<string, Set<string>>();
  return sorted.map(entry => {
    const questionKey = entry.sourceQuestionId ? `src:${entry.sourceQuestionId}` : `paper:${entry.paperId}#${entry.itemId}`;
    const conceptKey = entry.concepts.length ? [...entry.concepts].sort().join('|') : '';
    let novelty: EvidenceEventV1['item_novelty'];
    if (seenQuestions.has(questionKey)) {
      novelty = 'same';
    } else if (entry.sourceQuestionId) {
      const seenElsewhere = entry.concepts.some(c => [...(seenConceptPapers.get(c) ?? [])].some(id => id !== entry.paperId));
      const newMulti = entry.concepts.length > 1 && entry.concepts.some(c => seenConceptPapers.has(c)) && !seenConceptKeys.has(conceptKey);
      novelty = seenElsewhere || newMulti ? 'transfer' : 'isomorphic';
    } else {
      novelty = entry.concepts.some(c => seenConceptPapers.has(c)) ? 'isomorphic' : 'same';
    }
    seenQuestions.add(questionKey);
    if (conceptKey) seenConceptKeys.add(conceptKey);
    for (const c of entry.concepts) {
      const papers = seenConceptPapers.get(c) ?? new Set<string>();
      papers.add(entry.paperId);
      seenConceptPapers.set(c, papers);
    }
    const { paperId: _p, sourceQuestionId: _sq, ...rest } = entry;
    return { ...rest, novelty };
  });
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
  const read = purposeReader(tx, access.maySend);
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
        const { source } = await openControlledSubmission(
          tx,
          {
            async fact(id, opts) {
              const f = await read.fact(id, opts);
              sources.track(f, opts.mode);
              return f;
            },
          },
          attempt,
          birth.tick,
        );
        paperId = source.ref.id;
        if (scopePaperId && paperId !== scopePaperId) return { code: 'not_found' };
      } catch (error) {
        if (!isResearchUnavailable(error)) throw error;
        return { code: deniedCode(ref.id) };
      }
    } else {
      const frozen = (await openWorkbookQuestionSources(tx, opened.fact, sources)) as
        | { paper: Parameters<typeof workbookExamPacingEvent>[2] }
        | undefined;
      if (!frozen) return { code: deniedCode(ref.id) };
      if (attempt.paper.assessmentRelease)
        formal = (await readReleasedAssessment(tx, attempt, opened.fact, sources, access.cutoff)) as ReleasedAssessmentOutcome;
      appeals = await readWorkspaceAppealGrades(tx, opened.fact, sources.maySend, sources.track, access.cutoff);
      access.recordExam?.(workbookExamPacingEvent(opened.fact.ref, attempt, frozen.paper, formal, appeals));
      if (access.includeExamItems && access.recordExam) {
        for (const item of workbookExamPacingItems(opened.fact.ref, attempt, frozen.paper, formal, appeals)) access.recordExam(item);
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
  const read = createAuthorizedFactReader(tx, purpose, maySend);
  const record = await readPracticeCustody(read, await practiceCustodyId(id));
  if (!record || record.value.question.id !== ref || record.value.paper.id !== id) return;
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
  const read = createAuthorizedFactReader(tx, purpose, maySend);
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

async function readPythonQuestions(
  tx: ReadTransaction,
  args: PythonRead['args'],
  through: Tick,
  access: {
    maySend: WorkspaceSourceRecipient;
    track: SourceTrack;
    known(id: string): boolean;
    turn: string;
    trackNegative(id: string): void;
  },
): Promise<
  | { value: { scope: string; coverage: 'complete' | 'partial' | 'unknown'; truncated: boolean; items: PythonQuestionItem[] } }
  | ReturnType<typeof toolFailure>
> {
  const sourceAccess = { recipient: 'workspace', maySend: access.maySend, exactReadModes: true } as const;
  const concepts: { id: string; rev: number; type?: string }[] = [];
  const conceptWitnesses: QuestionWitness[] = [];
  const rawArgs = args as { kc_ids?: unknown; limit?: unknown; answer_exposed?: unknown };
  for (const id of Array.isArray(rawArgs.kc_ids) ? rawArgs.kc_ids : []) {
    const source = isSourceFactId(id)
      ? await resolveSource(tx, id, { ...sourceAccess, track: (...w) => conceptWitnesses.push(w) })
      : undefined;
    if (source?.kind !== 'concept' || source.sourceRef.fact.type !== workspaceEntryType) {
      return typeof id === 'string' && access.known(id)
        ? toolFailure('access_revoked', '先前打开的知识点已不可用。', tutoringFallback)
        : toolFailure('not_found', '请提供当前可读取的知识点 ID。', tutoringFallback, 'kc_ids');
    }
    concepts.push(source.sourceRef.fact);
  }
  const throughTick = BigInt(through);
  const conceptKeys = new Set(concepts.map(c => `${c.id}:${c.rev}`));
  const [candidatePool, custodyRows, edgePool] = await Promise.all([
    listLiveFactRows(tx, { types: [workspaceEntryType, assetType], purpose, order: 'created_desc' }),
    listLiveFactRows(tx, { types: [practiceCustodyType], purpose }),
    concepts.length ? listLiveFactRows(tx, { types: [knowledgeEdgeType], purpose, order: 'id' }) : Promise.resolve([]),
  ]);
  const custodiedQuestions = new Set(
    custodyRows.flatMap(r => {
      const qid = (r.data as { question?: { id?: unknown } } | null)?.question?.id;
      return typeof qid === 'string' ? [qid] : [];
    }),
  );
  const edgesByQuestionRev = new Map<string, string[]>();
  for (const e of edgePool) {
    if (BigInt(e.changedTick) > throughTick) continue;
    const d = e.data as {
      kind?: unknown;
      from?: { sourceUse?: { id?: unknown; rev?: unknown } };
      to?: { kind?: unknown; sourceUse?: { id?: unknown; rev?: unknown } };
    } | null;
    if (d?.kind !== 'targets_concept' || d.to?.kind !== 'concept' || !conceptKeys.has(`${d.to.sourceUse?.id}:${d.to.sourceUse?.rev}`))
      continue;
    const fromKey = `${d.from?.sourceUse?.id}:${d.from?.sourceUse?.rev}`;
    (edgesByQuestionRev.get(fromKey) ?? edgesByQuestionRev.set(fromKey, []).get(fromKey)!).push(e.id);
  }
  const rows = candidatePool
    .filter(
      r =>
        BigInt(r.changedTick) <= throughTick &&
        (r.data as { kind?: unknown } | null)?.kind === 'question' &&
        (r.type !== assetType || custodiedQuestions.has(r.id)) &&
        (!concepts.length || edgesByQuestionRev.has(`${r.id}:${r.currentRev}`)),
    )
    .slice(0, pythonQuestionsScanLimit + 1);

  const items: PythonQuestionItem[] = [];
  let truncated = rows.length > pythonQuestionsScanLimit;
  let known = 0;
  let unknown = 0;
  let remainingBytes = questionOutputBytes;
  const limit = typeof rawArgs.limit === 'number' ? rawArgs.limit : 30;
  for (const { id } of rows.slice(0, pythonQuestionsScanLimit)) {
    const witnesses: QuestionWitness[] = [];
    const track: SourceTrack = (...w) => witnesses.push(w);
    const source = await resolveSource(tx, id, { ...sourceAccess, track });
    const root = witnesses.find(([fact]) => fact.ref.id === id)?.[0];
    if (!isSourceFactId(id) || source?.kind !== 'question' || !root) continue;
    const kcIds = new Set<string>();
    if (concepts.length) {
      const edges = edgesByQuestionRev.get(`${id}:${source.rev}`) ?? [];
      truncated ||= edges.length > pythonQuestionsScanLimit;
      for (const edgeId of edges.slice(0, pythonQuestionsScanLimit)) {
        const edge = await openKnowledgeEdge(tx, edgeId, sourceAccess);
        if (
          !edge ||
          edge.value.kind !== 'targets_concept' ||
          edge.from.kind !== 'question' ||
          edge.from.id !== id ||
          edge.from.rev !== source.rev ||
          edge.to.kind !== 'concept' ||
          !concepts.some(kc => kc.id === edge.to.id && kc.rev === edge.to.rev) ||
          kcIds.has(edge.to.id)
        )
          continue;
        kcIds.add(edge.to.id);
        witnesses.push(...edge.opened);
      }
      if (!kcIds.size) continue;
    }
    const custody =
      root.type === assetType
        ? await readAvailable(() => practiceExposure(tx, root.ref.id, root.ref.rev, access.maySend, track))
        : undefined;
    if ((root.type === assetType && !custody) || (root.type !== assetType && root.type !== workspaceEntryType)) continue;
    const confirmed = await confirmedAnswerDisplay(tx, root.ref, through, access.maySend, track);
    const answerExposed =
      confirmed ?? (custody?.kind === 'sealed' && (await questionNegativeCurrent(tx, root.ref.id, access.turn, true)) ? false : null);
    if (answerExposed === null) unknown += 1;
    else known += 1;
    if (answerExposed === false) access.trackNegative(id);
    for (const witness of witnesses) access.track(...witness);
    if (rawArgs.answer_exposed !== undefined && rawArgs.answer_exposed !== answerExposed) continue;
    const prompt = root.type === workspaceEntryType ? workspaceEntry(root.value).body : source.content;
    if (typeof prompt !== 'string') continue;
    const item: PythonQuestionItem = {
      id,
      rev: source.rev,
      title: source.title,
      prompt,
      kc_ids: [...kcIds].sort(),
      answer_exposed: answerExposed,
      ...(custody && { practice_id: custody.paperId }),
    };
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
