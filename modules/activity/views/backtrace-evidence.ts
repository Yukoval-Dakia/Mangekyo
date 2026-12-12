import {
  isFactNotFound, isFactReadDenied, isFactUnavailable, listLiveFactRows, readFactCommandBirth,
  type FactId, type FactSnapshot, type ReadContext, type Revision,
} from '@mangekyo/kernel';
import { RequestError } from '@mangekyo/module-capture/views/request';
import { parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import type { FlowGraphSnapshot, RawFlowFact } from '@mangekyo/module-learner/views/record-flow';
import {
  buildDualBacktrace, type DualBacktraceAttemptInput, type DualBacktraceEdgeInput,
  type DualBacktraceHelpExposure, type DualBacktraceResult,
} from '@mangekyo/module-plan/views/dual-backtrace';
import {
  factBirthTick, frozenWorkbookRevision, openMountedWorkbookItems, verifiedWorkbookBirth, type ActivityEvidenceReadScope,
} from './evidence-read.ts';
import { helpExposure, helpExposureType } from './help-exposure-values.ts';
import { asReadTx, catchUnavailable, isInt32Revision, memoAsync, optionalRecord, tryFactId, tryOr } from './validation.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { feedbackOf, isWorkbookUnavailable, questionOf } from './workbook-read-helpers.ts';
import { sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType } from './workbook-values.ts';

const clip = (value: unknown, limit: number) => typeof value === 'string' && value.replace(/\s+/g, ' ').trim().slice(0, limit);
const bigTick = (tick: string) => tryOr(() => BigInt(tick)) ?? 0n;
const verdictOf = (value: unknown) => value === 'correct' || value === 'partial' || value === 'incorrect' ? value : undefined;
const BACKTRACE_EDGE_KINDS = new Set(['targets_concept', 'variant_of', 'instance_of', 'canonical_archetype', 'maps_to_chapter', 'explains']);
const exposurePriority = ['solution_seen', 'assisted', 'worked_example', 'hint'] as const;
type BacktraceItemRow = {
  readonly paperId: FactId; readonly itemId: string;
  readonly cutoffTick: bigint; readonly input: Omit<DualBacktraceAttemptInput, 'helpExposure'> & { readonly submittedAt: string };
};

const errorStageOf = (assessed: unknown, feedback: unknown) =>
  typeof assessed === 'string' ? assessed : typeof feedback === 'string' ? feedback : undefined;

const snapshotAttempt = (fact: RawFlowFact) => fact.type === workbookAttemptType ? tryOr(() => workbookAttempt(fact.data)) : undefined;

function collectBacktraceRows(snap: FlowGraphSnapshot, limit = 500): readonly BacktraceItemRow[] {
  const rows: BacktraceItemRow[] = [];
  for (const fact of snap.factsById.values()) {
    const attempt = snapshotAttempt(fact);
    const paperId = tryFactId(attempt?.paperId);
    if (!attempt || !paperId || !isInt32Revision(snap.factsById.get(paperId)?.rev)) continue;
    const cutoffTick = bigTick(fact.createdTick);
    // workbookAttempt 已按原卷题序对齐归档反馈。
    for (const [index, feedback] of attempt.feedback.entries()) {
      const question = attempt.paper.questions[index]!;
      const { id: itemId, sourceQuestionRef: source } = question;
      const sourceId = tryFactId(source?.id);
      if (!source || !sourceId || !snap.factsById.has(sourceId)) continue;
      const assessment = snap.assessmentsByKey.get(`${fact.id}:${itemId}`);
      const verdict = verdictOf(assessment?.verdict) ?? verdictOf(feedback.result);
      if (!verdict) continue;
      const errorStage = errorStageOf(assessment?.errorStage, feedback.errorStage);
      const durationMs = optionalRecord(question)?.effectiveDurationMs;
      const questionTitle = clip(question.prompt, 120);
      const learnerAnswer = clip(feedback.answer, 240);
      rows.push({
        paperId, itemId, cutoffTick,
        input: {
          attemptId: fact.id as FactId, attemptRev: fact.rev as Revision, questionId: sourceId, questionRev: source.rev, verdict,
          ...(questionTitle && { questionTitle }), ...(learnerAnswer && { learnerAnswer }),
          ...(typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 && { durationMs }),
          ...(errorStage !== undefined && { errorStage }), submittedAt: attempt.submittedAt, ...(fact.purpose && { purpose: fact.purpose }),
        },
      });
    }
  }
  return rows.sort((a, b) => b.input.submittedAt.localeCompare(a.input.submittedAt) ||
    a.input.attemptId.localeCompare(b.input.attemptId) || a.itemId.localeCompare(b.itemId)).slice(0, limit);
}

function snapBacktraceEdges(snap: FlowGraphSnapshot): readonly DualBacktraceEdgeInput[] {
  const edges: DualBacktraceEdgeInput[] = [];
  for (const fact of snap.factsById.values()) {
    const edge = fact.type === 'content.knowledgeEdge' ? tryOr(() => parseKnowledgeEdge(fact.data)) : undefined;
    if (!edge || !BACKTRACE_EDGE_KINDS.has(edge.kind)) continue;
    const [fromId, toId] = [tryFactId(edge.from.sourceUse.id), tryFactId(edge.to.sourceUse.id)];
    if (fromId && toId) edges.push({ kind: edge.kind as DualBacktraceEdgeInput['kind'], fromId, toId });
  }
  return edges;
}

function exposureEventLevels(data: unknown) {
  const event = tryOr(() => helpExposure(data));
  if (!event) return [];
  const mountOf = (t: { activityId: string; item: { itemId: string } }) => ({ activityId: t.activityId, itemId: t.item.itemId });
  if (event.kind === 'opened' || event.kind === 'displayed') {
    const level: DualBacktraceHelpExposure = event.step.kind === 'solution' ? 'solution_seen' : event.step.kind === 'worked-example' ? 'worked_example' : 'hint';
    return [{ ...mountOf(event.mount), level }, ...event.alsoAppliesTo.map(extra => ({ activityId: event.mount.activityId, itemId: extra.itemId, level }))];
  }
  if (event.kind === 'used') return [{ ...mountOf(event.target), level: 'hint' as const }];
  return event.kind === 'assisted-completion' || event.kind === 'follow-up' ? [{ ...mountOf(event.answer.target), level: 'assisted' as const }] : [];
}

const witnessedExposure = new Map<string, DualBacktraceHelpExposure>([
  ['independent', 'none'], ['solution_seen', 'solution_seen'], ['hint_l1', 'hint'], ['hint_l2', 'hint'], ['hinted', 'hint'],
]);

async function scanBacktraceHelpLevels(
  tx: ActivityEvidenceReadScope, read: Pick<ReadContext, 'fact'>, rows: readonly BacktraceItemRow[],
  snapshots: ReadonlyMap<string, FactSnapshot>, unavailable: (error: unknown) => boolean,
): Promise<ReadonlyMap<string, DualBacktraceHelpExposure>> {
  if (!rows.length) return new Map();
  const readTx = asReadTx(tx);
  const cutoff = rows.reduce((max, row) => row.cutoffTick > max ? row.cutoffTick : max, 0n);
  const firstExposure = new Map<string, bigint>();
  for (const row of await listLiveFactRows(readTx, { types: [helpExposureType], purposes: ['storage'] })) {
    const tick = bigTick(row.createdTick);
    if (tick > cutoff) continue;
    const data = row.currentRev === 1 ? row.data : (await readFactCommandBirth(readTx, row.id, { rev: 1 }))?.data ?? row.data;
    for (const { activityId, itemId, level } of exposureEventLevels(data)) {
      const key = `${activityId}:${itemId}:${level}`;
      if (tick <= (firstExposure.get(key) ?? tick)) firstExposure.set(key, tick);
    }
  }
  const levels = new Map<string, DualBacktraceHelpExposure>();
  const readItem = openMountedWorkbookItems(tx, read, unavailable);
  const openAttempt = memoAsync(async (id: FactId, paperId: FactId) => {
    const submission = snapshots.get(id);
    const paper = snapshots.get(paperId);
    if (submission?.type !== workbookAttemptType || paper?.type !== workbookPaperType) return;
    const attempt = workbookAttempt(submission.value);
    if (!sameWorkbookJson(workbookPaper(paper.value), attempt.paper)) return;
    const birth = await verifiedWorkbookBirth(tx, submission, attempt.submittedAt);
    if (!birth) return;
    const [start, frozen] = await Promise.all([factBirthTick(tx, paperId), frozenWorkbookRevision(tx, paperId, birth.tick, null)]);
    if (!start || !frozen) return;
    return (item: string) => readItem(submission.ref, { id: paperId, rev: frozen.rev }, item, birth.tick, start);
  });
  let witnessed = 0;
  for (const { input, paperId, itemId, cutoffTick } of rows) {
    const key = `${input.attemptId}:${itemId}`;
    const hit = exposurePriority.find(level => (firstExposure.get(`${paperId}:${itemId}:${level}`) ?? cutoffTick) < cutoffTick);
    if (hit) levels.set(key, hit);
    if (hit || input.verdict !== 'correct' || witnessed >= 40) continue;
    witnessed += 1;
    const found = await catchUnavailable(async () => (await openAttempt(input.attemptId, paperId))?.(itemId), unavailable);
    const level = found && witnessedExposure.get(found.process.helpLevel);
    if (level) levels.set(key, level);
  }
  return levels;
}

export function latestItemErrorStage(snap: FlowGraphSnapshot, paperId: string, itemId: string): string | undefined {
  let found: { submittedAt: string; errorStage: string } | undefined;
  for (const fact of snap.factsById.values()) {
    const attempt = snapshotAttempt(fact);
    if (!attempt || attempt.paperId !== paperId) continue;
    const assessed = snap.assessmentsByKey.get(`${fact.id}:${itemId}`)?.errorStage;
    const stage = errorStageOf(assessed, feedbackOf(attempt, itemId)?.errorStage);
    if (stage !== undefined && (!found || attempt.submittedAt > found.submittedAt)) found = { submittedAt: attempt.submittedAt, errorStage: stage };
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
) {
  let snapshot: FactSnapshot;
  try { snapshot = await read.fact(paperId, { mode: 'following' }); }
  catch (error) {
    if (messages.missingStatus === 403) {
      if (isFactUnavailable(error)) throw new RequestError(403, messages.denied);
      throw error;
    }
    throw isFactReadDenied(error) && !isFactNotFound(error) ? new RequestError(403, messages.denied) : new RequestError(404, messages.missing);
  }
  if (snapshot.type !== workbookPaperType) throw new RequestError(messages.missingStatus, messages.missing);
  const paper = workbookPaper(snapshot.value);
  if ((await catchUnavailable(() => readFrozenWorkbookBank(read, paper).then(() => true), isWorkbookUnavailable)) === undefined) {
    throw new RequestError(403, messages.denied);
  }
  return paper;
}

export async function readPaperItem(read: Pick<ReadContext, 'fact'>, paperId: FactId, itemId: string, _legacyChecks?: object) {
  const paper = await openAuthorizedPaper(read, paperId, { denied: '这份试卷当前不可读取。', missing: '这份试卷不存在。', missingStatus: 404 });
  const question = questionOf(paper, itemId);
  if (!question) throw new RequestError(404, '这道题目不在该试卷中。');
  return question;
}

export async function verifyFrozenPaperAccess(read: Pick<ReadContext, 'fact'>, paperId: FactId, _legacyChecks?: object): Promise<void> {
  await openAuthorizedPaper(read, paperId, { denied: '已发放的练习卷当前不可读取。', missing: '已发放的练习卷当前不可读取。', missingStatus: 403 });
}

export async function loadPaperItemBacktrace(input: {
  readonly tx: ActivityEvidenceReadScope; readonly read: Pick<ReadContext, 'fact'>;
  readonly paperId: FactId; readonly itemId: string;
  readonly snap: FlowGraphSnapshot; readonly snapshots: ReadonlyMap<string, FactSnapshot>;
  readonly excludeAttemptId?: FactId; readonly unavailable: (error: unknown) => boolean;
  readonly readChecks?: object; readonly practice: boolean;
}): Promise<{ readonly kind: 'practice' | 'ok'; readonly result: DualBacktraceResult }> {
  const opened = await readPaperItem(input.read, input.paperId, input.itemId);
  const questionId = opened.sourceQuestionRef ? tryFactId(opened.sourceQuestionRef.id) : undefined;
  if (input.practice) {
    return { kind: 'practice', result: { target: { ...(questionId !== undefined ? { questionId } : {}) }, similarMistakes: [], independentSuccesses: [], excludedRevokedCount: 0 } };
  }
  const canReadBank = memoAsync(async (id: string) => {
    const snap = input.snapshots.get(id);
    if (snap?.type !== workbookAttemptType) return false;
    return readFrozenWorkbookBank(input.read, workbookAttempt(snap.value).paper).then(() => true, () => false);
  });
  const rows: BacktraceItemRow[] = [];
  for (const row of collectBacktraceRows(input.snap)) {
    if (await canReadBank(row.input.attemptId)) rows.push(row);
  }
  const levels = await scanBacktraceHelpLevels(input.tx, input.read, rows, input.snapshots, input.unavailable);
  const errorStage = latestItemErrorStage(input.snap, input.paperId, input.itemId);
  const edges = snapBacktraceEdges(input.snap);
  const targetConceptIds = questionId === undefined ? [] : [...new Set([
    ...edges.filter(e => e.kind === 'targets_concept' && e.fromId === questionId).map(e => e.toId),
    ...edges.filter(e => (e.kind === 'instance_of' || e.kind === 'canonical_archetype') && e.fromId === questionId)
      .flatMap(arch => edges.filter(e => e.kind === 'targets_concept' && e.fromId === arch.toId).map(e => e.toId)),
  ])].sort();
  return {
    kind: 'ok',
    result: buildDualBacktrace({
      target: {
        ...(questionId !== undefined ? { questionId } : {}), ...(targetConceptIds.length ? { conceptIds: targetConceptIds } : {}),
        ...(errorStage !== undefined ? { errorStage } : {}), ...(input.excludeAttemptId !== undefined ? { excludeAttemptId: input.excludeAttemptId } : {}),
      },
      attempts: rows.map(row => ({ ...row.input, helpExposure: levels.get(`${row.input.attemptId}:${row.itemId}`) ?? 'unknown' })),
      edges, requiredPurpose: 'storage',
    }),
  };
}
