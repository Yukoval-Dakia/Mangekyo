import { isFactUnavailable, listFactIds, type BusWitness, type CanonicalEvidenceSliceV2, type FactId, type ReadContext, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import type { KnowledgeGraphMastery } from '@mangekyo/module-content/views/knowledge-graph-overview';
import {
  graphMasteryConceptGraph, projectGraphConceptMastery, type GraphConceptMasteryEvaluator, type GraphConceptMasteryView,
} from '@mangekyo/module-learner/views/graph-mastery';
import { trimConceptGraphNodes } from '@mangekyo/module-learner/views/evidence-slice-v2';
import type { ConceptForecastSignal } from '@mangekyo/module-learner/views/knowledge-mastery';
import { summarizeCorrectionMastery } from '@mangekyo/module-learner/views/mastery';
import type { TextbookMasteryEvidenceBatch, TextbookMasteryScope } from '@mangekyo/module-learner/views/textbook-mastery';
import { readCapturedPaperGrades } from './captured-paper-grade.ts';
import { readConceptAttemptEvidence, type ConceptEvidenceRow } from './concept-evidence.ts';
import { posttestSubmissionType } from './retention-posttest.ts';
import { asReadTx, busWitnessOf } from './validation.ts';
import { activityEvidenceSlice, classifyEvidenceNovelty } from './evidence.ts';
import { readMasteryRebuttals } from './mastery-rebuttals.ts';

type EvidenceRead = Parameters<typeof readConceptAttemptEvidence>[1];
type ConceptEvidence = Awaited<ReturnType<typeof readConceptAttemptEvidence>>;
export type GraphMasteryEvidenceInput = {
  readonly tx: Parameters<typeof readConceptAttemptEvidence>[0]; readonly links: Parameters<typeof readConceptAttemptEvidence>[2];
  readonly read: EvidenceRead;
  readonly isUnavailable: (error: unknown) => boolean; readonly evidence?: ConceptEvidence; readonly conceptGraph?: CanonicalEvidenceSliceV2['concept_graph'];
  readonly auxiliaryEvidence?: TextbookMasteryEvidenceBatch['auxiliaryEvidence'];
  readonly forecasts?: readonly ConceptForecastSignal[];
};

export async function withCapturedPaperReview(
  tx: ReadTransaction, read: ReadContext, purpose: string, links: GraphMasteryEvidenceInput['links'], mastery: ReadonlyMap<FactId, KnowledgeGraphMastery>,
) {
  if (!links.length) return mastery;
  const documents = await listFactIds(tx, { types: [intakeFactType], purpose, order: 'changed_desc' });
  const byQuestion = new Map<string, Set<FactId>>();
  const questionIds = new Set<FactId>();
  for (const { conceptId, questionId, questionRev } of links) {
    questionIds.add(questionId);
    const key = `${questionId}@${questionRev}`;
    const set = byQuestion.get(key) ?? new Set<FactId>();
    set.add(conceptId);
    byQuestion.set(key, set);
  }
  const reviews = new Map<FactId, { correct: number; incorrect: number; refs: Map<string, KnowledgeGraphMastery['basisRefs'][number]> }>();
  for (const id of documents) {
    const grades = await readCapturedPaperGrades(read, id, questionIds).catch(error => { if (!isFactUnavailable(error)) throw error; });
    if (!grades) continue;
    const ref = { ...grades.intake, type: intakeFactType };
    for (const item of grades.items) {
      for (const conceptId of byQuestion.get(`${item.question.id}@${item.question.rev}`) ?? []) {
        const review = reviews.get(conceptId) ?? { correct: 0, incorrect: 0, refs: new Map() };
        review[item.verdict]++;
        review.refs.set(`${ref.id}@${ref.rev}`, ref);
        reviews.set(conceptId, review);
      }
    }
  }
  return new Map([...mastery].map(([id, view]) => {
    const review = reviews.get(id);
    return [id, review ? { ...view, recentPaperReview: { correct: review.correct, incorrect: review.incorrect, independence: 'unknown' as const, basisRefs: [...review.refs.values()] } } : view];
  }));
}

const href = (question: FactId, type?: string) =>
  type === 'activity.workbookPaper'
    ? `/papers/${question}`
    : `/materials/records/${question}?ref=${encodeURIComponent(JSON.stringify({ v: 1, fact: { id: question, type: 'content.asset' }, anchor: { kind: 'question', itemId: 'question' } }))}`;
const pinnedWitness = async (read: EvidenceRead, ref: { id: FactId; rev: Revision }, mode: BusWitness['mode']) => busWitnessOf(await read.fact(ref.id, { mode: 'pinned', rev: ref.rev }), mode);

async function anchorFor(read: EvidenceRead, attempt: ConceptEvidenceRow) {
  const [submission, question, basis] = await Promise.all([
    pinnedWitness(read, attempt.submission, 'following'),
    pinnedWitness(read, { id: attempt.questionId, rev: attempt.questionRev }, 'pinned'),
    Promise.all(attempt.basisRefs.map(ref => pinnedWitness(read, ref, 'pinned'))),
  ]);
  return { submission, question, itemId: attempt.itemId ?? attempt.questionId, href: href(attempt.questionId, question.type), recordedAt: attempt.recordedTick, basis: [...basis, question] };
}

export async function buildGraphMasteryBatch(
  input: GraphMasteryEvidenceInput,
  scope: TextbookMasteryScope,
  conceptIds: readonly string[],
): Promise<TextbookMasteryEvidenceBatch> {
  const requested = new Set(conceptIds);
  const qKeys = new Set(input.links.filter(l => requested.has(l.conceptId)).map(l => `${l.questionId}:${l.questionRev}`));
  const links = input.links.filter(l => qKeys.has(`${l.questionId}:${l.questionRev}`));
  const { attempts, incompleteConceptIds, windowTruncated } = input.evidence ??
    await readConceptAttemptEvidence(input.tx, input.read, links, input.isUnavailable);
  const grouped = new Map<string, { attempt: ConceptEvidenceRow; concepts: string[] }>();
  for (const attempt of attempts) {
    const key = `${attempt.submission.id}:${attempt.submission.rev}:${attempt.itemId ?? attempt.questionId}`;
    const row = grouped.get(key) ?? { attempt, concepts: [] };
    if (attempt.uncertainNovelty && !row.attempt.uncertainNovelty) {
      row.attempt = { ...row.attempt, uncertainNovelty: true };
    }
    if (!row.concepts.includes(attempt.conceptId)) row.concepts.push(attempt.conceptId);
    grouped.set(key, row);
  }
  const anchored: { row: { attempt: ConceptEvidenceRow; concepts: string[] }; anchor: Awaited<ReturnType<typeof anchorFor>> }[] = [];
  const incomplete = new Set(incompleteConceptIds);
  for (const row of grouped.values()) {
    if (row.attempt.exposure === 'unknown' || row.attempt.helpLevel === 'unknown') row.concepts.forEach(id => incomplete.add(id));
    try { anchored.push({ row, anchor: await anchorFor(input.read, row.attempt) }); }
    catch (error) {
      if (!input.isUnavailable(error)) throw error;
      if (row.attempt.evidenceKind !== 'correction') row.concepts.forEach(id => incomplete.add(id));
    }
  }
  const observations = classifyEvidenceNovelty(anchored.map(({ row: { attempt, concepts }, anchor }) => ({
    submission: attempt.submission, occurredAt: attempt.occurredAt, concepts,
    uncertainNovelty: !!windowTruncated || !!attempt.uncertainNovelty || concepts.some(c => incomplete.has(c)),
    itemId: attempt.itemId ?? '', paperId: attempt.questionId,
    ...(anchor.question.type === 'content.asset' && { sourceQuestionId: attempt.questionId }),
    ...(attempt.promptKey && { promptKey: attempt.promptKey }),
    helpLevel: attempt.helpLevel, result: attempt.outcome,
    ...(attempt.scoreNorm !== undefined && { score: attempt.scoreNorm }),
    ...(attempt.confidence !== undefined && { confidence: attempt.confidence }),
    ...(attempt.errorStage && { errorStage: attempt.errorStage }),
    ...(attempt.criteria?.length && { criteria: attempt.criteria }),
  })));
  const rawGraph = input.conceptGraph ?? graphMasteryConceptGraph(conceptIds, []);
  const rebuttals = await readMasteryRebuttals(asReadTx(input.tx), input.read, scope, requested, input.isUnavailable);
  const evidenceConcepts = new Set<string>();
  for (const observation of observations) for (const id of observation.concepts) evidenceConcepts.add(id);
  for (const attempt of attempts) evidenceConcepts.add(attempt.conceptId);
  for (const id of incomplete) evidenceConcepts.add(id);
  for (const { data } of rebuttals) evidenceConcepts.add(data.conceptId);
  for (const { event } of input.auxiliaryEvidence ?? []) for (const id of event.concept_ids) evidenceConcepts.add(id);
  const conceptGraph = trimConceptGraphNodes(rawGraph, evidenceConcepts);
  // Only equality within this batch is relevant. Never put a frozen prompt or its hash on the wire.
  const promptGroups = new Map<string, number>();
  return {
    slice: activityEvidenceSlice(scope.clockWatermark, scope.asOf, undefined, observations, {
      conceptGraph, authorization: { purpose: [scope.purpose], recipient_id: scope.recipientId, inputs: [] },
    }),
    anchors: anchored.map(({ anchor, row: { attempt: { promptKey } } }) => {
      if (!promptKey) return anchor;
      const promptGroup = promptGroups.get(promptKey) ?? promptGroups.size;
      promptGroups.set(promptKey, promptGroup);
      return { ...anchor, promptGroup };
    }),
    rebuttals, ...(input.auxiliaryEvidence?.length ? { auxiliaryEvidence: input.auxiliaryEvidence } : {}),
    completeConceptIds: conceptIds.filter(id => !incomplete.has(id)),
  };
}

export async function projectGraphMastery(input: GraphMasteryEvidenceInput & {
  readonly scope: TextbookMasteryScope;
  readonly concepts: readonly FactId[]; readonly activeMisconceptionConceptIds?: ReadonlySet<string>;
}, evaluator: GraphConceptMasteryEvaluator) {
  const evidence = input.evidence ?? await readConceptAttemptEvidence(input.tx, input.read, input.links, input.isUnavailable);
  const batch = await buildGraphMasteryBatch({ ...input, evidence }, input.scope, input.concepts);
  const fallback = {
    ...(input.forecasts ? { forecasts: input.forecasts } : {}),
    ...(input.activeMisconceptionConceptIds
      ? { activeMisconceptionConceptIds: input.activeMisconceptionConceptIds } : {}),
  };
  const view = await projectGraphConceptMastery(
    { ...input.scope, concepts: input.concepts.map(conceptId => ({ conceptId })), ...(Object.keys(fallback).length ? { fallback } : {}) },
    batch,
    evaluator,
  );
  const corrWitnesses = batch.anchors.filter(a => a.submission.type === 'activity.workbookCorrection').map(a => a.submission);
  const verifiedCorrIds = corrWitnesses.length
    ? new Set((await evaluator.reopen(corrWitnesses)).map(w => `${w.id}:${w.rev}`))
    : new Set<string>();
  const verifiedAttempts = evidence.attempts.filter(
    a => a.evidenceKind !== 'correction' || verifiedCorrIds.has(`${a.submission.id}:${a.submission.rev}`),
  );
  return { view, mastery: mapGraphConceptMastery(view, verifiedAttempts, input.activeMisconceptionConceptIds) };
}

export function mapGraphConceptMastery(view: GraphConceptMasteryView, attempts: readonly ConceptEvidenceRow[], activeMisconceptionConceptIds?: ReadonlySet<string>) {
  const types = new Map(attempts.map(a => [`${a.submission.id}:${a.submission.rev}`, a.submission.type]));
  const statuses = { solid: 'steady', fading: 'fading', weak: 'fragile' } as const;
  const asOfMs = Date.parse(view.asOf);
  return new Map<FactId, KnowledgeGraphMastery>(view.concepts.map(node => {
    const hasMisconception = Boolean(activeMisconceptionConceptIds?.has(node.conceptId));
    const baseStatus = node.status === 'unknown' ? 'unknown' as const : hasMisconception ? 'fragile' as const : statuses[node.status];
    const conceptCorrections = attempts.filter(a => a.conceptId === node.conceptId && a.evidenceKind === 'correction');
    const corr = summarizeCorrectionMastery({
      baseStatus, latestIndependentAt: node.lastEvidenceAt, hasActiveMisconception: hasMisconception,
      corrections: conceptCorrections, asOfMs: Number.isFinite(asOfMs) ? asOfMs : Date.now(),
    });
    const baseRefs = node.recentEvidenceRefs.map(ref => ({
      id: ref.id, rev: ref.rev, type: types.get(`${ref.id}:${ref.rev}`) ?? ref.type ?? posttestSubmissionType,
    }));
    const corrRefs = baseStatus === 'unknown' ? [] : conceptCorrections.map(c => c.submission);
    const seen = new Map([...baseRefs, ...corrRefs].map(r => [`${r.id}:${r.rev}:${r.type}`, r] as const));
    return [node.conceptId as FactId, {
      status: corr.status, retrievability: node.retrievability, independentCount: node.independentAttempts,
      ...(corr.status !== 'unknown' && node.crammingRisk === true ? { crammingRisk: true } : {}),
      ...(node.beliefState ? { beliefState: node.beliefState } : {}),
      ...(corr.status !== 'unknown' && node.beliefState === 'observed' && node.interferenceKind
        ? { interferenceKind: node.interferenceKind } : {}),
      ...(node.masteryCrossingAt ? { masteryCrossingAt: node.masteryCrossingAt } : {}),
      ...(node.masteryInterval ? { masteryInterval: node.masteryInterval } : {}),
      ...(node.masteryProbability !== undefined && { masteryProbability: node.masteryProbability }),
      ...(node.fitStatus ? { fitStatus: node.fitStatus } : {}),
      ...(corr.correctionCount > 0 && baseStatus !== 'unknown' ? { correctionCount: corr.correctionCount } : {}),
      ...(corr.lastCorrectionAt && baseStatus !== 'unknown' ? { lastCorrectionAt: corr.lastCorrectionAt } : {}),
      basisRefs: [...seen.values()],
      ...(corr.status === 'unknown' ? { reason: node.reason ?? 'no-independent-evidence' as const } : {}),
    }];
  }));
}
