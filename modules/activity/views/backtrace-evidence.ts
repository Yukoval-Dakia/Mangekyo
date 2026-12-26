import {
  isFactNotFound, isFactReadDenied, isFactUnavailable, listFactIds, listFactsStatus, listLiveFactRows,
  listRevisionProvenance, readFactCommandBirth, readLearnerClock,
  type FactId, type FactSnapshot, type ReadContext, type Revision,
} from '@mangekyo/kernel';
import { knowledgeEndpointKind, parseKnowledgeEdge, verifyKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { projectCognitiveRebuttalsIntoEvents } from '@mangekyo/module-learner/views/evidence-slice-v2';
import type { FlowGraphSnapshot, RawFlowFact } from '@mangekyo/module-learner/views/record-flow';
import {
  buildDualBacktrace, type DualBacktraceAttemptInput, type DualBacktraceEdgeInput,
  type DualBacktraceHelpExposure, type DualBacktraceResult,
} from '@mangekyo/module-plan/views/dual-backtrace';
import {
  factBirthTick, frozenWorkbookRevision, openMountedWorkbookItems, verifiedWorkbookBirth, type ActivityEvidenceReadScope,
} from './evidence-read.ts';
import { activityEvidenceEventRef, activityEvidenceSlice, type ActivityEvidenceObservation } from './evidence.ts';
import { helpExposure, helpExposureType } from './help-exposure-values.ts';
import { materialType } from './library-values.ts';
import { readMasteryRebuttals } from './mastery-rebuttals.ts';
import { firstWorkbookBirths } from './submission-birth.ts';
import { asReadTx, catchUnavailable, memoAsync, optionalRecord, tryFactId, tryOr } from './validation.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { feedbackOf, isWorkbookUnavailable, questionOf, WorkbookEvidenceError } from './workbook-read-helpers.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
  type WorkbookPaper, type WorkbookQuestion,
} from './workbook-values.ts';

const clip = (value: unknown, limit: number) => typeof value === 'string' && value.replace(/\s+/g, ' ').trim().slice(0, limit);
const bigTick = (tick: string) => tryOr(() => BigInt(tick)) ?? 0n;
const verdictOf = (value: unknown) => value === 'correct' || value === 'partial' || value === 'incorrect' ? value : undefined;
const BACKTRACE_EDGE_KINDS = new Set(['targets_concept', 'variant_of', 'instance_of', 'canonical_archetype', 'maps_to_chapter', 'explains']);
const exposurePriority = ['solution_seen', 'assisted', 'worked_example', 'hint'] as const;
type BacktraceItemRow = {
  readonly cutoffTick: bigint;
  readonly input: Omit<DualBacktraceAttemptInput, 'helpExposure' | 'paperId' | 'itemId'> & {
    readonly paperId: FactId; readonly itemId: string; readonly submittedAt: string;
  };
};

const errorStageOf = (assessed: unknown, feedback: unknown) =>
  typeof assessed === 'string' ? assessed : typeof feedback === 'string' ? feedback : undefined;

const snapshotAttempt = (fact: RawFlowFact) => fact.type === workbookAttemptType ? tryOr(() => workbookAttempt(fact.data)) : undefined;

const paperMaterial = (snap: FlowGraphSnapshot, paper: WorkbookPaper) => {
  const id = tryFactId(paper.materialId);
  return id && snap.factsById.get(id)?.type === materialType ? id : undefined;
};

const questionConceptIds = (snapshots: ReadonlyMap<string, FactSnapshot>, question: WorkbookQuestion) =>
  (question.conceptIds ?? []).filter(id => {
    const concept = snapshots.get(id);
    return concept !== undefined && knowledgeEndpointKind(concept) === 'concept';
  });

function collectBacktraceRows(snap: FlowGraphSnapshot, snapshots: ReadonlyMap<string, FactSnapshot>): readonly BacktraceItemRow[] {
  const rows: BacktraceItemRow[] = [];
  for (const fact of snap.factsById.values()) {
    const attempt = snapshotAttempt(fact);
    const paperId = tryFactId(attempt?.paperId);
    const paper = paperId && snapshots.get(paperId);
    if (!attempt || !paperId || paper?.type !== workbookPaperType ||
        !tryOr(() => sameWorkbookJson(workbookPaper(paper.value), attempt.paper))) continue;
    const materialId = paperMaterial(snap, attempt.paper);
    const cutoffTick = bigTick(fact.createdTick);
    // workbookAttempt 已按原卷题序对齐归档反馈。
    for (const [index, feedback] of attempt.feedback.entries()) {
      const question = attempt.paper.questions[index]!;
      const { id: itemId, sourceQuestionRef: source } = question;
      const sourceId = tryFactId(source?.id);
      const conceptIds = questionConceptIds(snapshots, question);
      if (source ? !sourceId || !snapshots.has(sourceId) : !conceptIds.length) continue;
      const assessment = snap.assessmentsByKey.get(`${fact.id}:${itemId}`);
      const verdict = verdictOf(assessment?.verdict) ?? verdictOf(feedback.result);
      if (!verdict) continue;
      const errorStage = errorStageOf(assessment?.errorStage, feedback.errorStage);
      const durationMs = optionalRecord(question)?.effectiveDurationMs;
      const questionTitle = clip(question.prompt, 120);
      const learnerAnswer = clip(feedback.answer, 240);
      rows.push({
        cutoffTick,
        input: {
          attemptId: fact.id as FactId, attemptRev: fact.rev as Revision,
          questionId: sourceId ?? paperId, questionRev: source?.rev ?? attempt.paperRev ?? paper.ref.rev,
          paperId, itemId, conceptIds, verdict,
          ...(materialId !== undefined && { materialId }),
          ...(questionTitle && { questionTitle }), ...(learnerAnswer && { learnerAnswer }),
          ...(typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 && { durationMs }),
          ...(errorStage !== undefined && { errorStage }), submittedAt: attempt.submittedAt, ...(fact.purpose && { purpose: fact.purpose }),
        },
      });
    }
  }
  return rows.sort((a, b) => b.input.submittedAt.localeCompare(a.input.submittedAt) ||
    a.input.attemptId.localeCompare(b.input.attemptId) || a.input.itemId.localeCompare(b.input.itemId));
}

async function snapBacktraceEdges(
  learner: FactSnapshot['ref']['learner'], read: Pick<ReadContext, 'fact'>, snap: FlowGraphSnapshot,
): Promise<readonly DualBacktraceEdgeInput[]> {
  const edges: DualBacktraceEdgeInput[] = [];
  for (const fact of snap.factsById.values()) {
    const edge = fact.type === 'content.knowledgeEdge' ? tryOr(() => parseKnowledgeEdge(fact.data)) : undefined;
    if (!edge || !BACKTRACE_EDGE_KINDS.has(edge.kind)) continue;
    if (edge.kind === 'explains' && edge.from.kind !== 'chapter') continue;
    const [fromId, toId] = [tryFactId(edge.from.sourceUse.id), tryFactId(edge.to.sourceUse.id)];
    if (!fromId || !toId || !snap.factsById.has(fromId) || !snap.factsById.has(toId)) continue;
    const sources = await verifyKnowledgeEdge({ learner, read }, edge).catch(() => undefined);
    if (sources) edges.push({ kind: edge.kind as DualBacktraceEdgeInput['kind'], fromId, toId });
  }
  return edges;
}

function exposureEventLevels(data: unknown) {
  const event = tryOr(() => helpExposure(data));
  if (!event) return [];
  const mountOf = (t: { activityId: string; item: { itemId: string } }) => ({ activityId: t.activityId, itemId: t.item.itemId });
  if (event.kind === 'displayed') {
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
  snapshots: ReadonlyMap<string, FactSnapshot>, evidence: FlowGraphSnapshot['workbookEvidence'], unavailable: (error: unknown) => boolean,
  verifyMistakes = false,
): Promise<ReadonlyMap<string, DualBacktraceHelpExposure>> {
  if (!rows.length) return new Map();
  const readTx = asReadTx(tx);
  const cutoff = rows.reduce((max, row) => row.cutoffTick > max ? row.cutoffTick : max, 0n);
  const firstExposure = new Map<string, bigint>();
  const papers = [...new Set(rows.map(row => row.input.paperId))];
  // Include the original mount even if a later revision moved the event. Only current storage grants can contribute.
  const mounts = [['mount', 'activityId'], ['target', 'activityId'], ['answer', 'target', 'activityId']] as const;
  const matches = await Promise.all(mounts.map(path => listFactIds(readTx, {
    types: [helpExposureType], jsonField: [path, papers], matchHistoricalRevisions: true,
  })));
  const help = await listLiveFactRows(readTx, {
    ids: [...new Set(matches.flat())], types: [helpExposureType], purposes: ['storage'],
  });
  for (const row of help) {
    const tick = bigTick(row.createdTick);
    if (tick > cutoff) continue;
    const data = row.currentRev === 1 ? row.data : (await readFactCommandBirth(readTx, row.id, { rev: 1 }))?.data ?? row.data;
    for (const { activityId, itemId, level } of exposureEventLevels(data)) {
      const key = `${activityId}:${itemId}:${level}`;
      if (tick <= (firstExposure.get(key) ?? tick)) firstExposure.set(key, tick);
    }
  }
  const levels = new Map<string, DualBacktraceHelpExposure>();
  const pending: BacktraceItemRow['input'][] = [];
  const first = new Set<FactId>();
  const originals = new Set<FactId>();
  for (const { input, cutoffTick } of rows) {
    const { attemptId, paperId, itemId } = input;
    const hit = exposurePriority.find(level => (firstExposure.get(`${paperId}:${itemId}:${level}`) ?? cutoffTick) < cutoffTick);
    const proof = evidence?.get(`${attemptId}:${input.attemptRev}:${itemId}`);
    const known = hit ?? (proof && witnessedExposure.get(proof.helpLevel));
    if (known) {
      levels.set(`${attemptId}:${itemId}`, known);
      continue;
    }
    if (!verifyMistakes && input.verdict !== 'correct') continue;
    const submission = snapshots.get(attemptId);
    const paper = snapshots.get(paperId);
    if (submission?.type !== workbookAttemptType || submission.ref.learner !== tx.learner || submission.ref.id !== attemptId ||
        paper?.type !== workbookPaperType || paper.ref.learner !== tx.learner || paper.ref.id !== paperId) continue;
    pending.push(input);
    if (submission.ref.rev === 1) first.add(attemptId);
    originals.add(paperId);
  }
  if (!pending.length) return levels;
  const [births, heads, origins] = await Promise.all([
    firstWorkbookBirths(tx, [...first]),
    listFactsStatus(readTx, [...originals], workbookPaperType),
    listRevisionProvenance(readTx, [...originals].map(id => ({ id, rev: 1 as Revision }))),
  ]);
  const firstPapers = new Set(heads.filter(head => head.currentRev === 1 && head.retractedRev === null).map(head => head.id));
  const starts = new Map(origins.map(row => [row.id, row.tick]));
  const readItem = openMountedWorkbookItems(tx, read, unavailable);
  const openAttempt = memoAsync(async (id: FactId, paperId: FactId) => {
    const submission = snapshots.get(id)!;
    const paper = snapshots.get(paperId)!;
    const attempt = workbookAttempt(submission.value);
    if (!sameWorkbookJson(workbookPaper(paper.value), attempt.paper)) return;
    const birth = submission.ref.rev === 1 ? births.get(id) : await verifiedWorkbookBirth(tx, submission, attempt.submittedAt);
    if (!birth || birth.submittedAt !== attempt.submittedAt) return;
    const start = starts.get(paperId) ?? await factBirthTick(tx, paperId);
    if (!start) return;
    // 单版原卷也必须早于交卷。多版或状态不全时沿用逐版冻结校验。
    const frozen = firstPapers.has(paperId) && starts.has(paperId)
      ? BigInt(start) < BigInt(birth.tick) && { rev: 1 as Revision }
      : await frozenWorkbookRevision(tx, paperId, birth.tick, null);
    if (!frozen) return;
    return (item: string) => readItem(submission.ref, { id: paperId, rev: frozen.rev }, item, birth.tick, start);
  });
  for (const { attemptId, paperId, itemId } of pending) {
    const key = `${attemptId}:${itemId}`;
    const found = await catchUnavailable(async () => (await openAttempt(attemptId, paperId))?.(itemId), unavailable);
    const level = found && witnessedExposure.get(found.process.helpLevel);
    if (level) levels.set(key, level);
  }
  return levels;
}

function rowConceptIds(
  row: BacktraceItemRow['input'],
  edges: readonly DualBacktraceEdgeInput[],
  evidence: FlowGraphSnapshot['workbookEvidence'],
): readonly string[] {
  const cached = evidence?.get(`${row.attemptId}:${row.attemptRev}:${row.itemId}`)?.concepts;
  if (cached?.size) return [...cached];
  return [...new Set([
    ...(row.conceptIds ?? []),
    ...edges.filter(e => e.kind === 'targets_concept' && e.fromId === row.questionId).map(e => e.toId),
    ...edges.filter(e => (e.kind === 'instance_of' || e.kind === 'canonical_archetype') && e.fromId === row.questionId)
      .flatMap(arch => edges.filter(e => e.kind === 'targets_concept' && e.fromId === arch.toId).map(e => e.toId)),
  ])];
}

async function rebuttedBacktraceItems(
  tx: ActivityEvidenceReadScope, read: Pick<ReadContext, 'fact'>, rows: readonly BacktraceItemRow[],
  levels: ReadonlyMap<string, DualBacktraceHelpExposure>, evidence: FlowGraphSnapshot['workbookEvidence'],
  edges: readonly DualBacktraceEdgeInput[],
) {
  const asOf = new Date().toISOString();
  const observations: ActivityEvidenceObservation[] = [];
  for (const { input: row } of rows) {
    const { attemptId, attemptRev, itemId, submittedAt, verdict } = row;
    if (attemptRev === undefined || levels.get(`${attemptId}:${itemId}`) !== 'none' || submittedAt > asOf) continue;
    const concepts = rowConceptIds(row, edges, evidence);
    if (!concepts.length) continue;
    observations.push({
      submission: { id: attemptId, rev: attemptRev }, itemId, occurredAt: submittedAt, concepts,
      novelty: 'same', helpLevel: 'independent', result: verdict,
    });
  }
  if (!observations.length) return new Set<string>();
  const readTx = asReadTx(tx);
  const learner = readTx.learner;
  const clockWatermark = await readLearnerClock(readTx);
  const concepts = new Set(observations.flatMap(row => row.concepts));
  const scope = { learner, recipientId: learner, purpose: 'storage', asOf, clockWatermark };
  const rebuttals = await readMasteryRebuttals(readTx, read, scope, concepts, isFactUnavailable);
  if (!rebuttals.length) return new Set<string>();
  const { events } = activityEvidenceSlice(clockWatermark, asOf, undefined, observations);
  const projected = projectCognitiveRebuttalsIntoEvents(events, rebuttals, asOf);
  return new Set(projected.filter(event => event.claim_ids.length > 0).map(event => event.ref));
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

async function openAuthorizedPaper(read: Pick<ReadContext, 'fact'>, paperId: FactId, frozen = false) {
  const denied = () => new WorkbookEvidenceError('denied', frozen ? '已发放的练习卷当前不可读取。' : '这份试卷当前不可读取。');
  const missing = () => frozen ? denied() : new WorkbookEvidenceError('missing', '这份试卷不存在。');
  let snapshot: FactSnapshot;
  try { snapshot = await read.fact(paperId, { mode: 'following' }); }
  catch (error) {
    if (frozen && !isFactUnavailable(error)) throw error;
    if (isFactReadDenied(error) && !isFactNotFound(error)) throw denied();
    throw missing();
  }
  if (snapshot.type !== workbookPaperType) throw missing();
  const paper = workbookPaper(snapshot.value);
  const opened = await catchUnavailable(() => readFrozenWorkbookBank(read, paper).then(() => true), isWorkbookUnavailable);
  if (!opened) throw denied();
  return { paper, snapshot };
}

export async function readPaperItem(read: Pick<ReadContext, 'fact'>, paperId: FactId, itemId: string) {
  const { paper, snapshot } = await openAuthorizedPaper(read, paperId);
  const question = questionOf(paper, itemId);
  if (!question) throw new WorkbookEvidenceError('missing', '这道题目不在该试卷中。');
  return { paper, snapshot, question };
}

export async function verifyFrozenPaperAccess(read: Pick<ReadContext, 'fact'>, paperId: FactId): Promise<void> {
  await openAuthorizedPaper(read, paperId, true);
}

export async function loadPaperItemBacktrace(input: {
  readonly tx: ActivityEvidenceReadScope; readonly read: Pick<ReadContext, 'fact'>;
  readonly paperId: FactId; readonly itemId: string;
  readonly snap: FlowGraphSnapshot; readonly snapshots: ReadonlyMap<string, FactSnapshot>;
  readonly excludeAttemptId?: FactId; readonly unavailable: (error: unknown) => boolean;
  readonly target: Awaited<ReturnType<typeof readPaperItem>>;
}): Promise<{
  readonly result: DualBacktraceResult;
  readonly review?: { readonly outcome: DualBacktraceAttemptInput['verdict']; readonly submittedAt: string };
}> {
  const { paper, snapshot, question: opened } = input.target;
  const questionId = opened.sourceQuestionRef ? tryFactId(opened.sourceQuestionRef.id) : undefined;
  const canReadBank = memoAsync(async (id: string) => {
    const snap = input.snapshots.get(id);
    if (snap?.type !== workbookAttemptType) return false;
    const { paper: attempted } = workbookAttempt(snap.value);
    if (attempted.materialId !== null && paperMaterial(input.snap, attempted) === undefined) return false;
    return readFrozenWorkbookBank(input.read, attempted).then(() => true, () => false);
  });
  const allRows = collectBacktraceRows(input.snap, input.snapshots);
  const isReviewed = (row: BacktraceItemRow) =>
    row.input.attemptId === input.excludeAttemptId && row.input.paperId === input.paperId && row.input.itemId === input.itemId;
  const submittedRow = allRows.find(isReviewed);
  const submitted = submittedRow && await canReadBank(submittedRow.input.attemptId) ? submittedRow.input : undefined;
  const rows: BacktraceItemRow[] = [];
  for (const row of allRows) {
    if (!submitted && row.input.questionId === row.input.paperId) continue;
    if (await canReadBank(row.input.attemptId)) rows.push(row);
  }
  if (submitted && submittedRow && !rows.includes(submittedRow)) rows.push(submittedRow);
  const levels = await scanBacktraceHelpLevels(
    input.tx, input.read, rows, input.snapshots, input.snap.workbookEvidence, input.unavailable, Boolean(submitted),
  );
  const errorStage = latestItemErrorStage(input.snap, input.paperId, input.itemId);
  const edges = await snapBacktraceEdges(snapshot.ref.learner, input.read, input.snap);
  const targetConceptIds = [...new Set([
    ...(submitted ? questionConceptIds(input.snapshots, opened) : []),
    ...edges.filter(e => e.kind === 'targets_concept' && e.fromId === questionId).map(e => e.toId),
    ...edges.filter(e => (e.kind === 'instance_of' || e.kind === 'canonical_archetype') && e.fromId === questionId)
      .flatMap(arch => edges.filter(e => e.kind === 'targets_concept' && e.fromId === arch.toId).map(e => e.toId)),
  ])].sort();
  const materialId = paperMaterial(input.snap, paper);
  const rebutted = submitted
    ? await rebuttedBacktraceItems(input.tx, input.read, rows, levels, input.snap.workbookEvidence, edges)
    : new Set();
  const independent = submitted && levels.get(`${submitted.attemptId}:${submitted.itemId}`) === 'none' &&
    !rebutted.has(activityEvidenceEventRef(submitted.attemptId, submitted.itemId));
  return {
    result: buildDualBacktrace({
      target: {
        paperId: input.paperId, itemId: input.itemId,
        ...(questionId !== undefined ? { questionId } : {}),
        ...(materialId !== undefined ? { materialId } : {}),
        ...(targetConceptIds.length ? { conceptIds: targetConceptIds } : {}),
        ...(errorStage !== undefined ? { errorStage } : {}), ...(input.excludeAttemptId !== undefined ? { excludeAttemptId: input.excludeAttemptId } : {}),
      },
      attempts: rows.map(({ input: row }) => ({
        ...row,
        helpExposure: levels.get(`${row.attemptId}:${row.itemId}`) ?? 'unknown',
        ...(rebutted.has(activityEvidenceEventRef(row.attemptId, row.itemId)) && { rebutted: true }),
      })),
      edges, requiredPurpose: 'storage', limit: independent ? rows.length : 5,
    }),
    ...(independent ? { review: { outcome: submitted.verdict, submittedAt: submitted.submittedAt } } : {}),
  };
}
