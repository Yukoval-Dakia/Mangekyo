import { pythonAttemptsLimit } from '../../../executors/teaching/agent-tools.ts';
import { toolFailure, type LearningError } from '../../../executors/teaching/learning-tools.ts';
import { pythonPrerequisiteKinds, pythonPrerequisites, type PythonRead, type PythonReadValue } from '../../../executors/teaching/python-sdk.ts';
import { createCommandReadContext, factId, isFactUnavailable, listFactIds, listFactsStatus, listRevisionProvenance, readAvailable, readCurrentFactValues, type CanonicalEvidenceSliceV1, type EvidenceEventV1, type ReadTransaction, type Revision, type Tick } from '../../../kernel/src/index.ts';
import { activityEvidenceSlice } from '../../../modules/activity/evidence-slice.ts';
import { readActivitySubmissionBirth } from '../../../modules/activity/learning-attempt-read.ts';
import { posttestIssuanceType, posttestSubmissionType, retentionPaperType } from '../../../modules/activity/views/retention-posttest.ts';
import { isSourceFactId } from '../../../modules/activity/source-values.ts';
import { workbookAttempt, workbookAttemptType, workbookPaperType } from '../../../modules/activity/views/workbook-values.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { createExternalSourceReader } from '../core/external-source-host.ts';
import { purpose } from '../core/identity.ts';
import { readKnowledgeGraph } from '../knowledge/knowledge-graph.ts';
import type { SourceTrack, WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { readForgettingRisks, type RetentionBasis } from '../research/learner-radar.ts';
import { readPythonAttempts } from '../research/python-attempts.ts';
import { readPythonQuestions } from '../research/python-questions.ts';
import { studioWorkbookEvidence } from '../research/retention-workbook.ts';

type ActivityEvidenceObservation = Parameters<typeof activityEvidenceSlice>[3][number];
type RawItemObservation = Omit<ActivityEvidenceObservation, 'novelty' | 'itemId'> & { readonly itemId: string; readonly paperId: string; readonly sourceQuestionId?: string };

const tutoringFallback = { tool: 'read_context', args: { intent: 'tutoring' } } as const;
const firstRev = 1 as Revision;
const badPaperMsg = '请提供当前获准的试卷引用。';
const badKcMsg = '请提供可读取的知识点 ID。';

async function readAttemptRefs(tx: ReadTransaction, q: {
  types: readonly string[]; since: string | null; asOf: string; watermark: Tick; paperIds: readonly string[] | null; limit: number;
}) {
  const ids = await listFactIds(tx, { types: q.types, purpose, order: 'created_desc' });
  if (!ids.length) return [];
  const [statuses, values] = await Promise.all([listFactsStatus(tx, ids), readCurrentFactValues(tx, ids)]);
  const statusById = new Map(statuses.map(s => [s.id, s]));
  const valueById = new Map(values.map(v => [v.id, v.value as { submittedAt?: unknown; paperId?: unknown } | null]));
  const tickById = new Map((await listRevisionProvenance(tx, statuses.map(s => ({ id: s.id, rev: s.currentRev as Revision })))).map(p => [p.id, BigInt(p.tick)]));
  const watermark = BigInt(q.watermark);
  const paperSet = q.paperIds ? new Set(q.paperIds) : null;
  const issuanceIds = paperSet && q.types.includes(posttestSubmissionType) ? new Set(await listFactIds(tx, { types: [posttestIssuanceType], purpose })) : null;
  const issuanceCache = new Map<string, boolean>();
  const reader = createCommandReadContext(tx, purpose);
  const matchesIssuance = async (pid: string) => {
    if (issuanceCache.has(pid)) return issuanceCache.get(pid)!;
    const ok = Boolean(issuanceIds?.has(factId(pid)) && await readAvailable(async () => {
      const paper = ((await reader.fact(factId(pid), { mode: 'pinned', rev: firstRev })).value as { paper?: { id?: unknown } } | null)?.paper?.id;
      return typeof paper === 'string' && paperSet!.has(paper);
    }));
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
      if (!(status.type === workbookAttemptType ? paperSet.has(pid) : status.type === posttestSubmissionType && Boolean(pid) && await matchesIssuance(pid))) continue;
    }
    refs.push({ id, rev: status.currentRev });
    if (refs.length >= q.limit) break;
  }
  return refs;
}

export async function readLearningSdk(
  tx: ReadTransaction, request: PythonRead,
  access: { maySend: WorkspaceSourceRecipient; track: SourceTrack; trackRetention(basis: RetentionBasis): void; known(id: string): boolean; turn: string; trackNegative(id: string): void },
  asOf: string, watermark: Tick,
): Promise<{ value: PythonReadValue } | LearningError> {
  const absent = (field: string, message: string) => toolFailure('not_found', message, tutoringFallback, field);
  if (request.method === 'questions') return readPythonQuestions(tx, request.args, watermark, access);
  if (request.method === 'kg_prereqs') {
    const id = request.args.kc_id;
    if (!isSourceFactId(id)) return absent('kc_id', badKcMsg);
    const hops = typeof request.args.depth === 'number' ? request.args.depth : 2;
    const graph = await pythonPrerequisites(id, hops, (direction, select, fits) =>
      readKnowledgeGraph(tx, { conceptId: id, hops, direction, edgeKinds: pythonPrerequisiteKinds, conceptsOnly: true },
        { recipient: 'workspace', maySend: access.maySend, track: access.track, exactReadModes: true }, select, fits));
    if (graph.state === 'ready') return { value: graph.value };
    return graph.state === 'missing-root' && access.known(id)
      ? toolFailure('access_revoked', '先前打开的知识点已不可用。', tutoringFallback)
      : absent('kc_id', badKcMsg);
  }
  if (request.method === 'forgetting_risks') {
    return {
      value: await readForgettingRisks(tx, access.maySend, {
        asOf, watermark, horizonHours: typeof request.args.horizon_hours === 'number' ? request.args.horizon_hours : 48,
        track: access.track, trackRetention: access.trackRetention,
      }),
    };
  }
  if ('subject' in request.args && request.args.subject !== undefined) return absent('subject', '作答没有可核对的学科归属。');

  const tracked = createExternalSourceReader(tx, { purpose, recipient: access.maySend, track: access.track });
  const paperIds = 'paper_ids' in request.args && Array.isArray(request.args.paper_ids) ? (request.args.paper_ids as string[]) : null;
  for (const id of paperIds ?? []) {
    if (!isSourceFactId(id)) return absent('paper_ids', badPaperMsg);
    const paper = await readAvailable(() => tracked.fact(factId(id), { mode: 'following' }));
    if (!paper) return access.known(id) ? toolFailure('access_revoked', '先前打开的试卷已不可用。', tutoringFallback) : absent('paper_ids', badPaperMsg);
    if (paper.type !== workbookPaperType && paper.type !== retentionPaperType) return absent('paper_ids', badPaperMsg);
  }
  const includeExamItems = request.method === 'evidence_slice' && request.args.exam_pacing_items === true;
  const wholePaper = includeExamItems || (request.method === 'evidence_slice' && request.args.exam_pacing === true);
  const since = 'since' in request.args && typeof request.args.since === 'string' ? new Date(request.args.since).toISOString() : null;
  const refs = await readAttemptRefs(tx, {
    types: wholePaper ? [workbookAttemptType] : [workbookAttemptType, posttestSubmissionType],
    since, asOf, watermark, paperIds, limit: pythonAttemptsLimit + 1,
  });
  if (refs.length > pythonAttemptsLimit) return toolFailure('limit_exceeded', `本次选择超过 ${pythonAttemptsLimit} 份作答，请缩小时间范围。`, tutoringFallback);
  const events: EvidenceEventV1[] = [];
  const declared = refs.length
    ? await readPythonAttempts(tx, { refs }, wholePaper ? { ...access, includeExamItems, cutoff: watermark, recordExam: (event: EvidenceEventV1) => events.push(event) } : access)
    : undefined;
  const rows = declared?.ok ? declared.rows : [];
  if (declared?.issues?.some(item => item.code === 'access_revoked')) return toolFailure('access_revoked', '先前打开的作答已不可使用。', tutoringFallback);
  if (request.method === 'attempts') {
    if (declared && (!declared.ok || declared.issues.length)) return absent('attempts', '选择中有无法确认的作答，未向 Python 提供部分统计。');
    return { value: rows };
  }
  if (declared && (!declared.ok || declared.issues.length)) return absent('evidence_slice', '部分作答来源无法确认，不能当作空证据切片。');
  if (wholePaper) {
    const v2Events = events.map(ev => ({
      ...ev, fact_ref: ev.exam_pacing_item?.attempt_ref ?? { id: ev.ref, rev: ev.rev },
      attribution_status: (ev.concept_ids.length === 1 ? 'single_kc_fallback' : ev.concept_ids.length > 1 ? 'question_fallback' : 'unknown') as 'single_kc_fallback' | 'question_fallback' | 'unknown',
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
    const birth = await readActivitySubmissionBirth(tx, fact.ref, fact.type === posttestSubmissionType ? posttestSubmissionType : workbookAttemptType);
    if (!birth) return omitReason(ref, 'unwitnessed-submission');
    let controlled;
    try { controlled = fact.type === posttestSubmissionType ? await evidence.openControlledSubmission(tx, tracked, attempt, birth.tick) : undefined; }
    catch (error) {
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
        const { observation, process, recordedAt, duration } = await evidence.readWorkbookEvidence(tx, tracked, opened, fact.ref.id, undefined, watermark);
        if (BigInt(recordedAt) > BigInt(watermark) || observation.submittedAt > asOf) {
          omitReason(ref, 'outside-evidence-window', item.id);
          continue;
        }
        const concepts = await evidence.readItemDimensions(tx, tracked, item.sourceQuestionRef, birth.tick);
        const itemDuration = attempt.pacing?.items.find(e => e.questionId === item.id)?.effectiveDurationMs ?? (attempt.paper.questions.length === 1 ? duration : undefined);
        rawItems.push({
          submission: ref, itemId: item.id, paperId: String(paperId),
          ...(item.sourceQuestionRef?.id ? { sourceQuestionId: item.sourceQuestionRef.id } : {}),
          occurredAt: observation.submittedAt, concepts, helpLevel: process.helpLevel, result: observation.result,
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
    return (Number.isFinite(lt) && Number.isFinite(rt) ? lt - rt : a.occurredAt.localeCompare(b.occurredAt))
      || String(a.submission.id).localeCompare(String(b.submission.id)) || a.itemId.localeCompare(b.itemId);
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
