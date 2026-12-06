import {
  factId, isFactNotFound, isFactReadDenied, isFactUnavailable,
  type FactId, type FactSnapshot, type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import { RequestError } from '@mangekyo/module-capture/views/request';
import { parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import type { FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import {
  buildDualBacktrace, type DualBacktraceAttemptInput, type DualBacktraceEdgeInput,
  type DualBacktraceHelpExposure, type DualBacktraceResult,
} from '@mangekyo/module-plan/views/dual-backtrace';
import {
  factBirthTick, frozenWorkbookRevision, mountedWorkbookItemProcess, readActivitySubmissionBirth,
  type ActivityEvidenceReadScope,
} from './evidence-read.ts';
import { helpExposure, helpExposureType } from './help-exposure-values.ts';
import { isInt32Revision, optionalRecord, tryOr } from './validation.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, WorkbookSourceMismatch,
} from './views/workbook-values.ts';

const clip = (text: string, limit: number) => text.replace(/\s+/g, ' ').trim().slice(0, limit) || undefined;
const bigTick = (tick: string) => tryOr(() => BigInt(tick)) ?? 0n;
const tryFactId = (raw: string) => tryOr(() => factId(raw));
const verdictOf = (value: unknown) => value === 'correct' || value === 'partial' || value === 'incorrect' ? value : undefined;

const BACKTRACE_EDGE_KINDS = new Set([
  'targets_concept', 'variant_of', 'instance_of', 'canonical_archetype', 'maps_to_chapter', 'explains',
]);
const exposureRank: Readonly<Record<DualBacktraceHelpExposure, number>> = {
  none: 0, unexposed: 0, unknown: 1, hint: 2, worked_example: 3, assisted: 4, solution_seen: 5,
};

type BacktraceItemRow = {
  readonly paperId: FactId; readonly paperRev: Revision; readonly itemId: string; readonly cutoffTick: string;
  readonly input: Omit<DualBacktraceAttemptInput, 'helpExposure'>;
};
export type PaperReadChecks = {
  readonly isReadDenied: (error: unknown) => boolean;
  readonly isNotFound: (error: unknown) => boolean;
  readonly isUnavailable: (error: unknown) => boolean;
};

function collectBacktraceRows(snap: FlowGraphSnapshot, limit = 500): readonly BacktraceItemRow[] {
  const rows: BacktraceItemRow[] = [];
  for (const fact of snap.factsById.values()) {
    if (fact.type !== workbookAttemptType) continue;
    const attempt = tryOr(() => workbookAttempt(fact.data));
    if (!attempt) continue;
    const paperFact = snap.factsById.get(attempt.paperId);
    const paperRev = paperFact && isInt32Revision(paperFact.rev) ? paperFact.rev as Revision : undefined;
    const paperId = paperRev !== undefined ? tryFactId(attempt.paperId) : undefined;
    if (!paperId || paperRev === undefined) continue;
    for (const feedback of attempt.feedback) {
      const question = attempt.paper.questions.find(item => item.id === feedback.questionId);
      const source = question?.sourceQuestionRef;
      const sourceId = source ? tryFactId(source.id) : undefined;
      if (!question || !source || !sourceId || !snap.factsById.has(sourceId)) continue;
      const assessment = snap.assessmentsByKey.get(`${fact.id}:${question.id}`);
      const verdict = verdictOf(assessment?.verdict) ?? verdictOf(feedback.result);
      if (!verdict) continue;
      const errorStage = typeof assessment?.errorStage === 'string' ? assessment.errorStage
        : typeof feedback.errorStage === 'string' ? feedback.errorStage : undefined;
      const duration = optionalRecord(question)?.effectiveDurationMs;
      const title = clip(question.prompt, 120);
      const answer = typeof feedback.answer === 'string' ? clip(feedback.answer, 240) : undefined;
      const purpose = (fact as { purpose?: readonly string[] }).purpose;
      rows.push({
        paperId, paperRev, itemId: question.id, cutoffTick: fact.createdTick,
        input: {
          attemptId: fact.id as FactId, attemptRev: fact.rev as Revision, questionId: sourceId, questionRev: source.rev, verdict,
          ...(title !== undefined ? { questionTitle: title } : {}),
          ...(answer !== undefined ? { learnerAnswer: answer } : {}),
          ...(typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? { durationMs: duration } : {}),
          ...(errorStage !== undefined ? { errorStage } : {}),
          ...(attempt.submittedAt ? { submittedAt: attempt.submittedAt } : {}),
          ...(purpose ? { purpose } : {}),
        },
      });
    }
  }
  rows.sort((a, b) => (b.input.submittedAt ?? '').localeCompare(a.input.submittedAt ?? '') ||
    a.input.attemptId.localeCompare(b.input.attemptId) || a.itemId.localeCompare(b.itemId));
  return rows.slice(0, limit);
}

function snapBacktraceEdges(snap: FlowGraphSnapshot): readonly DualBacktraceEdgeInput[] {
  const edges: DualBacktraceEdgeInput[] = [];
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'content.knowledgeEdge') continue;
    const edge = tryOr(() => parseKnowledgeEdge(fact.data));
    if (!edge || !BACKTRACE_EDGE_KINDS.has(edge.kind)) continue;
    const fromId = tryFactId(edge.from.sourceUse.id);
    const toId = tryFactId(edge.to.sourceUse.id);
    if (fromId && toId) edges.push({ kind: edge.kind as DualBacktraceEdgeInput['kind'], fromId, toId });
  }
  return edges;
}

function exposureEventLevels(data: unknown) {
  const event = tryOr(() => helpExposure(data));
  if (!event) return [];
  const mountOf = (target: { activityId: string; item: { itemId: string } }) => ({ activityId: target.activityId, itemId: target.item.itemId });
  if (event.kind === 'opened' || event.kind === 'displayed') {
    const level: DualBacktraceHelpExposure = event.step.kind === 'solution' ? 'solution_seen'
      : event.step.kind === 'worked-example' ? 'worked_example' : 'hint';
    return [{ ...mountOf(event.mount), level }, ...event.alsoAppliesTo.map(extra => ({ activityId: event.mount.activityId, itemId: extra.itemId, level }))];
  }
  if (event.kind === 'used') return [{ ...mountOf(event.target), level: 'hint' as const }];
  if (event.kind === 'assisted-completion' || event.kind === 'follow-up') return [{ ...mountOf(event.answer.target), level: 'assisted' as const }];
  return [];
}

async function scanBacktraceHelpLevels(
  tx: ActivityEvidenceReadScope, read: Pick<ReadContext, 'fact'>, rows: readonly BacktraceItemRow[],
  snapshots: ReadonlyMap<string, FactSnapshot>, unavailable: (error: unknown) => boolean,
): Promise<ReadonlyMap<string, DualBacktraceHelpExposure>> {
  const cutoff = rows.reduce((max, row) => bigTick(row.cutoffTick) > max ? bigTick(row.cutoffTick) : max, 0n) + 1n;
  const { rows: exposureRows } = await tx.query<{ id: string; tick: string; data: unknown }>(
    `SELECT r.fact_id AS id, r.tick::text AS tick, r.data FROM fact_revs r
     JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id)
     WHERE r.learner_id=$1 AND f.type=$2 AND r.rev=1 AND f.retracted_rev IS NULL
       AND r.kind='value' AND r.tick<$3::bigint AND f.purpose && ARRAY['storage','all']::text[]`,
    [tx.learner, helpExposureType, cutoff.toString()],
  );
  const events = exposureRows.flatMap(row => exposureEventLevels(row.data).map(parsed => ({ ...parsed, tick: bigTick(row.tick) })));
  const levels = new Map<string, DualBacktraceHelpExposure>();
  const pending: { row: BacktraceItemRow; key: string }[] = [];
  for (const row of rows) {
    const key = `${row.input.attemptId}:${row.itemId}`;
    const rowCutoff = bigTick(row.cutoffTick);
    let hit: DualBacktraceHelpExposure | undefined;
    for (const event of events) {
      if (event.activityId !== row.paperId || event.itemId !== row.itemId || event.tick >= rowCutoff) continue;
      if (hit === undefined || exposureRank[event.level] > exposureRank[hit]) hit = event.level;
    }
    if (hit !== undefined) levels.set(key, hit);
    else pending.push({ row, key });
  }
  let witnessed = 0;
  for (const { row, key } of pending) {
    if (row.input.verdict !== 'correct' || witnessed >= 40) {
      levels.set(key, 'unknown');
      continue;
    }
    witnessed += 1;
    let level: DualBacktraceHelpExposure = 'unknown';
    try {
      const attemptSnap = snapshots.get(row.input.attemptId);
      const paperSnap = snapshots.get(row.paperId);
      if (attemptSnap?.type === workbookAttemptType && paperSnap?.type === workbookPaperType) {
        const attempt = workbookAttempt(attemptSnap.value);
        if (sameWorkbookJson(workbookPaper(paperSnap.value), attempt.paper)) {
          const birth = await readActivitySubmissionBirth(tx, attemptSnap.ref, attemptSnap.type);
          if (birth?.unchanged && birth.submittedAt === attempt.submittedAt) {
            const [paperBirth, frozenRev] = await Promise.all([
              factBirthTick(tx, row.paperId), frozenWorkbookRevision(tx, row.paperId, birth.tick, null),
            ]);
            if (paperBirth && frozenRev) {
              const { process } = await mountedWorkbookItemProcess(
                tx, read, attemptSnap.ref, { id: row.paperId, rev: frozenRev.rev }, row.itemId, birth.tick, unavailable, paperBirth as Tick,
              );
              level = process.helpLevel === 'independent' ? 'none'
                : process.helpLevel === 'solution_seen' ? 'solution_seen'
                : process.helpLevel === 'hint_l1' || process.helpLevel === 'hint_l2' || process.helpLevel === 'hinted' ? 'hint'
                : 'unknown';
            }
          }
        }
      }
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
    levels.set(key, level);
  }
  return levels;
}

export function latestItemErrorStage(snap: FlowGraphSnapshot, paperId: string, itemId: string): string | undefined {
  let found: { submittedAt: string; errorStage: string } | undefined;
  for (const fact of snap.factsById.values()) {
    if (fact.type !== workbookAttemptType) continue;
    const attempt = tryOr(() => workbookAttempt(fact.data));
    if (!attempt || attempt.paperId !== paperId) continue;
    const assessed = snap.assessmentsByKey.get(`${fact.id}:${itemId}`)?.errorStage;
    const feedbackStage = attempt.feedback.find(item => item.questionId === itemId)?.errorStage;
    const stage = typeof assessed === 'string' ? assessed : typeof feedbackStage === 'string' ? feedbackStage : undefined;
    if (stage !== undefined && (!found || attempt.submittedAt > found.submittedAt)) {
      found = { submittedAt: attempt.submittedAt, errorStage: stage };
    }
  }
  return found?.errorStage;
}

export function excludeAttemptIdOf(raw: string | null): FactId | undefined {
  if (raw === null) return undefined;
  const id = tryFactId(raw);
  if (!id) throw new RequestError(400, '排除作答标识无效。');
  return id;
}

async function openAuthorizedPaper(
  read: Pick<ReadContext, 'fact'>, paperId: FactId,
  messages: { readonly denied: string; readonly missing: string; readonly missingStatus: number },
  checks?: PaperReadChecks,
) {
  const denied = checks?.isReadDenied ?? isFactReadDenied;
  const notFound = checks?.isNotFound ?? isFactNotFound;
  const unavail = checks?.isUnavailable ?? isFactUnavailable;
  let snapshot: FactSnapshot;
  try {
    snapshot = await read.fact(paperId, { mode: 'following' });
  } catch (error) {
    if (messages.missingStatus === 403) {
      if (unavail(error)) throw new RequestError(403, messages.denied);
      throw error;
    }
    throw denied(error) && !notFound(error) ? new RequestError(403, messages.denied) : new RequestError(404, messages.missing);
  }
  if (snapshot.type !== workbookPaperType) throw new RequestError(messages.missingStatus, messages.missing);
  const paper = workbookPaper(snapshot.value);
  try {
    await readFrozenWorkbookBank(read, paper);
  } catch (error) {
    if (unavail(error) || error instanceof WorkbookSourceMismatch) throw new RequestError(403, messages.denied);
    throw error;
  }
  return paper;
}

export async function readPaperItem(
  read: Pick<ReadContext, 'fact'>, paperId: FactId, itemId: string, checks?: PaperReadChecks,
): Promise<ReturnType<typeof workbookPaper>['questions'][number]> {
  const paper = await openAuthorizedPaper(
    read, paperId, { denied: '这份试卷当前不可读取。', missing: '这份试卷不存在。', missingStatus: 404 }, checks,
  );
  const question = paper.questions.find(item => item.id === itemId);
  if (!question) throw new RequestError(404, '这道题目不在该试卷中。');
  return question;
}

export async function verifyFrozenPaperAccess(
  read: Pick<ReadContext, 'fact'>, paperId: FactId, checks?: PaperReadChecks,
): Promise<void> {
  await openAuthorizedPaper(
    read, paperId, { denied: '已发放的练习卷当前不可读取。', missing: '已发放的练习卷当前不可读取。', missingStatus: 403 }, checks,
  );
}

export async function loadPaperItemBacktrace(input: {
  readonly tx: ActivityEvidenceReadScope; readonly read: Pick<ReadContext, 'fact'>;
  readonly paperId: FactId; readonly itemId: string;
  readonly snap: FlowGraphSnapshot; readonly snapshots: ReadonlyMap<string, FactSnapshot>;
  readonly excludeAttemptId?: FactId; readonly unavailable: (error: unknown) => boolean;
  readonly readChecks?: PaperReadChecks; readonly practice: boolean;
}): Promise<{ readonly kind: 'practice' | 'ok'; readonly result: DualBacktraceResult }> {
  const opened = await readPaperItem(input.read, input.paperId, input.itemId, input.readChecks);
  const questionId = opened.sourceQuestionRef ? tryFactId(opened.sourceQuestionRef.id) : undefined;
  if (input.practice) {
    return {
      kind: 'practice',
      result: { target: { ...(questionId !== undefined ? { questionId } : {}) }, similarMistakes: [], independentSuccesses: [], excludedRevokedCount: 0 },
    };
  }
  const bankChecked = new Map<string, boolean>();
  const rows: BacktraceItemRow[] = [];
  for (const row of collectBacktraceRows(input.snap)) {
    const id = row.input.attemptId;
    let ok = bankChecked.get(id);
    if (ok === undefined) {
      const attemptSnap = input.snapshots.get(id);
      ok = attemptSnap?.type === workbookAttemptType
        ? await readFrozenWorkbookBank(input.read, workbookAttempt(attemptSnap.value).paper).then(() => true, () => false) : false;
      bankChecked.set(id, ok);
    }
    if (ok) rows.push(row);
  }
  const levels = await scanBacktraceHelpLevels(input.tx, input.read, rows, input.snapshots, input.unavailable);
  const errorStage = latestItemErrorStage(input.snap, input.paperId, input.itemId);
  const edges = snapBacktraceEdges(input.snap);
  const targetConceptIds = questionId === undefined ? [] : [...new Set([
    ...edges.filter(e => e.kind === 'targets_concept' && e.fromId === questionId).map(e => e.toId),
    ...edges.filter(e => (e.kind === 'instance_of' || e.kind === 'canonical_archetype') && e.fromId === questionId)
      .flatMap(arch => edges.filter(e => e.kind === 'targets_concept' && e.fromId === arch.toId).map(e => e.toId)),
  ])].sort();
  const attempts: DualBacktraceAttemptInput[] = rows.map(row => ({
    ...row.input, helpExposure: levels.get(`${row.input.attemptId}:${row.itemId}`) ?? 'unknown',
  }));
  return {
    kind: 'ok',
    result: buildDualBacktrace({
      target: {
        ...(questionId !== undefined ? { questionId } : {}),
        ...(targetConceptIds.length ? { conceptIds: targetConceptIds } : {}),
        ...(errorStage !== undefined ? { errorStage } : {}),
        ...(input.excludeAttemptId !== undefined ? { excludeAttemptId: input.excludeAttemptId } : {}),
      },
      attempts, edges, requiredPurpose: 'storage',
    }),
  };
}
