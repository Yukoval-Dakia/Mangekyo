import { pythonAttemptsLimit } from '../../executors/teaching/agent-tools.ts';
import { toolFailure, type LearningError } from '../../executors/teaching/learning-tools.ts';
import { pythonPrerequisiteKinds, pythonPrerequisites, type PythonRead, type PythonReadValue } from '../../executors/teaching/python-sdk.ts';
import {
  factId, isFactUnavailable, readAvailable,
  type CanonicalEvidenceSliceV1, type EvidenceEventV1, type ReadTransaction, type Tick,
} from '../../kernel/src/index.ts';
import { activityEvidenceSlice } from '../../modules/activity/evidence-slice.ts';
import { readActivitySubmissionBirth } from '../../modules/activity/learning-attempt-read.ts';
import { posttestIssuanceType, posttestSubmissionType, retentionPaperType } from '../../modules/activity/retention-posttest.ts';
import { isSourceFactId } from '../../modules/activity/source-values.ts';
import { workbookAttempt, workbookAttemptType, workbookPaperType } from '../../modules/activity/workbook-values.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { purpose } from '../host-core/identity.ts';
import { readKnowledgeGraph } from '../knowledge/knowledge-graph.ts';
import { createExternalSourceReader } from '../host-core/external-source-host.ts';
import type { SourceTrack, WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { readForgettingRisks, type RetentionBasis } from '../research/learner-radar.ts';
import { readPythonAttempts } from '../research/python-attempts.ts';
import { readPythonQuestions } from '../research/python-questions.ts';
import { studioWorkbookEvidence } from '../research/retention-workbook.ts';

type Value = { value: PythonReadValue };
type ActivityEvidenceObservation = Parameters<typeof activityEvidenceSlice>[3][number];

async function readAttemptRefs(tx: ReadTransaction, query: {
  types: readonly string[];
  since: string | null;
  asOf: string;
  watermark: Tick;
  paperIds: readonly string[] | null;
  limit: number;
}) {
  const { rows: refs } = await tx.query<{ id: string; rev: number }>(
    `SELECT f.id,f.current_rev AS rev FROM facts f JOIN fact_revs r
      ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type=ANY($2) AND f.retracted_rev IS NULL AND r.kind='value'
      AND f.purpose && ARRAY[$3,'all'] AND r.purpose && ARRAY[$3,'all'] AND NOT EXISTS
        (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id) AND f.changed_tick<=$4::bigint
      AND ($5::text IS NULL OR r.data->>'submittedAt'>=$5) AND r.data->>'submittedAt'<=$6
      AND ($7::text[] IS NULL OR (f.type=$8 AND r.data->>'paperId'=ANY($7)) OR
        (f.type=$9 AND EXISTS (SELECT 1 FROM facts i JOIN fact_revs ir
          ON (ir.learner_id,ir.fact_id,ir.rev)=(i.learner_id,i.id,1)
          WHERE i.learner_id=f.learner_id AND i.id=r.data->>'paperId' AND i.type=$10
            AND i.retracted_rev IS NULL AND ir.kind='value' AND i.purpose && ARRAY[$3,'all'] AND ir.purpose && ARRAY[$3,'all']
            AND NOT EXISTS (SELECT 1 FROM tombstones it WHERE it.learner_id=i.learner_id AND it.kind='fact' AND it.id=i.id)
            AND ir.data->'paper'->>'id'=ANY($7))))
    ORDER BY f.created_tick DESC,f.id LIMIT $11`,
    [tx.learner, query.types, purpose, query.watermark, query.since, query.asOf, query.paperIds, workbookAttemptType, posttestSubmissionType, posttestIssuanceType, query.limit],
  );
  return refs;
}

type RawItemObservation = {
  readonly submission: ActivityEvidenceObservation['submission'];
  readonly itemId: string;
  readonly paperId: string;
  readonly sourceQuestionId?: string;
  readonly occurredAt: string;
  readonly concepts: readonly string[];
  readonly helpLevel: ActivityEvidenceObservation['helpLevel'];
  readonly result: ActivityEvidenceObservation['result'];
  readonly score?: number;
  readonly errorStage?: ActivityEvidenceObservation['errorStage'];
  readonly duration?: number;
};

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
): Promise<Value | LearningError> {
  const absent = (field: string, message: string) =>
    toolFailure('not_found', message, { tool: 'read_context', args: { intent: 'tutoring' } }, field);

  if (request.method === 'questions') return readPythonQuestions(tx, request.args, watermark, access);
  if (request.method === 'kg_prereqs') {
    const id = request.args.kc_id;
    if (!isSourceFactId(id)) return absent('kc_id', '请提供可读取的知识点 ID。');
    const hops = typeof request.args.depth === 'number' ? request.args.depth : 2;
    const graph = await pythonPrerequisites(id, hops, (direction, select, fits) =>
      readKnowledgeGraph(
        tx,
        { conceptId: id, hops, direction, edgeKinds: pythonPrerequisiteKinds, conceptsOnly: true },
        { recipient: 'workspace', maySend: access.maySend, track: access.track, exactReadModes: true },
        select,
        fits,
      ));
    if (graph.state === 'ready') return { value: graph.value };
    return graph.state === 'missing-root' && access.known(id)
      ? toolFailure('access_revoked', '先前打开的知识点已不可用。', { tool: 'read_context', args: { intent: 'tutoring' } })
      : absent('kc_id', '请提供可读取的知识点 ID。');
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
  if ('subject' in request.args && request.args.subject !== undefined) {
    return absent('subject', '作答没有可核对的学科归属。');
  }

  const tracked = createExternalSourceReader(tx, { purpose, recipient: access.maySend, track: access.track });
  const rawPaperIds = 'paper_ids' in request.args ? request.args.paper_ids : undefined;
  const paperIds = Array.isArray(rawPaperIds) ? rawPaperIds as string[] : null;
  for (const id of paperIds ?? []) {
    if (!isSourceFactId(id)) return absent('paper_ids', '请提供当前获准的试卷引用。');
    const paper = await readAvailable(() => tracked.fact(factId(id), { mode: 'following' }));
    if (!paper) {
      return access.known(id)
        ? toolFailure('access_revoked', '先前打开的试卷已不可用。', { tool: 'read_context', args: { intent: 'tutoring' } })
        : absent('paper_ids', '请提供当前获准的试卷引用。');
    }
    if (paper.type !== workbookPaperType && paper.type !== retentionPaperType) {
      return absent('paper_ids', '请提供当前获准的试卷引用。');
    }
  }
  const includeExamItems = request.method === 'evidence_slice' && request.args.exam_pacing_items === true;
  const wholePaper = includeExamItems || (request.method === 'evidence_slice' && request.args.exam_pacing === true);
  const sinceVal = 'since' in request.args && typeof request.args.since === 'string' ? new Date(request.args.since).toISOString() : null;
  const refs = await readAttemptRefs(tx, {
    types: wholePaper ? [workbookAttemptType] : [workbookAttemptType, posttestSubmissionType],
    since: sinceVal,
    asOf,
    watermark,
    paperIds,
    limit: pythonAttemptsLimit + 1,
  });
  if (refs.length > pythonAttemptsLimit) {
    return toolFailure('limit_exceeded', `本次选择超过 ${pythonAttemptsLimit} 份作答，请缩小时间范围。`, { tool: 'read_context', args: { intent: 'tutoring' } });
  }
  const events: EvidenceEventV1[] = [];
  const declared = refs.length
    ? await readPythonAttempts(tx, { refs }, wholePaper ? { ...access, includeExamItems, cutoff: watermark, recordExam: (event: EvidenceEventV1) => events.push(event) } : access)
    : undefined;
  const rows = declared?.ok ? declared.rows : [];
  if (declared?.issues?.some(item => item.code === 'access_revoked')) {
    return toolFailure('access_revoked', '先前打开的作答已不可使用。', { tool: 'read_context', args: { intent: 'tutoring' } });
  }
  if (request.method === 'attempts') {
    if (declared && (!declared.ok || declared.issues.length)) return absent('attempts', '选择中有无法确认的作答，未向 Python 提供部分统计。');
    return { value: rows };
  }
  if (declared && (!declared.ok || declared.issues.length)) return absent('evidence_slice', '部分作答来源无法确认，不能当作空证据切片。');
  if (wholePaper) {
    const v2Events = events.map(ev => ({
      ...ev,
      fact_ref: ev.exam_pacing_item?.attempt_ref ?? { id: ev.ref, rev: ev.rev },
      attribution_status: (ev.concept_ids.length === 1 ? 'single_kc_fallback' : ev.concept_ids.length > 1 ? 'question_fallback' : 'unknown') as 'single_kc_fallback' | 'question_fallback' | 'unknown',
    }));
    return { value: { ...activityEvidenceSlice(watermark, asOf, undefined, []), events: v2Events } };
  }

  const rawItems: RawItemObservation[] = [];
  const omissions: NonNullable<CanonicalEvidenceSliceV1['omissions']>[number][] = [];
  const evidence = studioWorkbookEvidence(purpose, access.maySend);
  for (const row of rows) {
    const fact = await tracked.fact(factId(row.id), { mode: 'following' });
    const ref = { id: fact.ref.id, rev: fact.ref.rev };
    const attempt = workbookAttempt(fact.value);
    if (!attempt.paper.questions.length) {
      omissions.push({ ref, reason: 'unresolved-item-identity' });
      continue;
    }
    const birth = await readActivitySubmissionBirth(tx, fact.ref, fact.type === posttestSubmissionType ? posttestSubmissionType : workbookAttemptType);
    if (!birth) {
      omissions.push({ ref, reason: 'unwitnessed-submission' });
      continue;
    }
    let controlled;
    try {
      controlled = fact.type === posttestSubmissionType
        ? await evidence.openControlledSubmission(tx, tracked, attempt, birth.tick)
        : undefined;
    } catch (error) {
      if (!(isFactUnavailable(error) || error instanceof RequestError)) throw error;
      omissions.push({ ref, reason: 'unavailable-process-witness' });
      continue;
    }
    const paperId = controlled?.source.ref.id ?? factId(attempt.paperId);
    const issuedItemId = controlled?.issued?.issuance?.itemId;
    const items = issuedItemId
      ? attempt.paper.questions.filter(question => question.id === issuedItemId)
      : attempt.paper.questions;
    if (!items.length) {
      omissions.push({ ref, reason: 'unresolved-item-identity' });
      continue;
    }
    for (const item of items) {
      if (!item.id) {
        omissions.push({ ref, reason: 'unresolved-item-identity' });
        continue;
      }
      try {
        const opened = await evidence.openRetentionTarget(tx, tracked, paperId, item.id);
        const { observation, process, recordedAt, duration } = await evidence.readWorkbookEvidence(tx, tracked, opened, fact.ref.id, undefined, watermark);
        if (BigInt(recordedAt) > BigInt(watermark) || observation.submittedAt > asOf) {
          omissions.push({ ref, item_id: item.id, reason: 'outside-evidence-window' } as NonNullable<CanonicalEvidenceSliceV1['omissions']>[number]);
          continue;
        }
        const concepts = await evidence.readItemDimensions(tx, tracked, item.sourceQuestionRef, birth.tick);
        const pacingDuration = attempt.pacing?.items.find(entry => entry.questionId === item.id)?.effectiveDurationMs;
        const itemDuration = pacingDuration ?? (attempt.paper.questions.length === 1 ? duration : undefined);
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
        omissions.push({ ref, item_id: item.id, reason: 'unavailable-process-witness' } as NonNullable<CanonicalEvidenceSliceV1['omissions']>[number]);
      }
    }
  }
  const observations = classifyEvidenceNovelty(rawItems);
  const slice = activityEvidenceSlice(watermark, asOf, undefined, observations);
  return { value: { ...slice, omissions: [...(slice.omissions ?? []), ...omissions] } };
}

export function classifyEvidenceNovelty(rawItems: readonly RawItemObservation[]): ActivityEvidenceObservation[] {
  const sorted = [...rawItems].sort((left, right) => {
    const lt = Date.parse(left.occurredAt);
    const rt = Date.parse(right.occurredAt);
    const byTime = Number.isFinite(lt) && Number.isFinite(rt) ? lt - rt : left.occurredAt.localeCompare(right.occurredAt);
    return byTime || String(left.submission.id).localeCompare(String(right.submission.id)) || left.itemId.localeCompare(right.itemId);
  });
  const seenQuestions = new Set<string>();
  const seenConceptKeys = new Set<string>();
  const seenConceptPapers = new Map<string, Set<string>>();
  const observations: ActivityEvidenceObservation[] = [];
  for (const entry of sorted) {
    const questionKey = entry.sourceQuestionId ? `src:${entry.sourceQuestionId}` : `paper:${entry.paperId}#${entry.itemId}`;
    const conceptKey = entry.concepts.length ? [...entry.concepts].sort().join('|') : '';
    let novelty: EvidenceEventV1['item_novelty'];
    if (seenQuestions.has(questionKey)) {
      novelty = 'same';
    } else if (entry.sourceQuestionId) {
      const seenOnOtherPaper = entry.concepts.some(c => {
        const papers = seenConceptPapers.get(c);
        return papers ? [...papers].some(id => id !== entry.paperId) : false;
      });
      const isNewMultiConcept = entry.concepts.length > 1 && entry.concepts.some(c => seenConceptPapers.has(c)) && !seenConceptKeys.has(conceptKey);
      novelty = seenOnOtherPaper || isNewMultiConcept ? 'transfer' : 'isomorphic';
    } else {
      novelty = entry.concepts.some(c => seenConceptPapers.has(c)) ? 'isomorphic' : 'same';
    }
    seenQuestions.add(questionKey);
    if (conceptKey) seenConceptKeys.add(conceptKey);
    for (const c of entry.concepts) {
      let papers = seenConceptPapers.get(c);
      if (!papers) seenConceptPapers.set(c, papers = new Set());
      papers.add(entry.paperId);
    }
    observations.push({
      submission: entry.submission,
      itemId: entry.itemId,
      occurredAt: entry.occurredAt,
      concepts: entry.concepts,
      novelty,
      helpLevel: entry.helpLevel,
      result: entry.result,
      ...(entry.score === undefined ? {} : { score: entry.score }),
      ...(entry.errorStage === undefined ? {} : { errorStage: entry.errorStage }),
      ...(entry.duration === undefined ? {} : { duration: entry.duration }),
    });
  }
  return observations;
}
