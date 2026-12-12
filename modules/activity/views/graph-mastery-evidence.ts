import { isFactUnavailable, listFactIds, type BusWitness, type CanonicalEvidenceSliceV2, type FactId, type ReadContext, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import type { KnowledgeGraphMastery } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { projectGraphConceptMastery, type GraphConceptMasteryView } from '@mangekyo/module-learner/views/graph-mastery';
import { summarizeCorrectionMastery } from '@mangekyo/module-learner/views/mastery';
import type { CognitionOutput, PythonRetentionMethod } from '@mangekyo/module-learner/views/retention';
import type {
  TextbookMasteryEvaluator, TextbookMasteryEvidenceBatch, TextbookMasteryScope,
} from '@mangekyo/module-learner/views/textbook-mastery';
import { readCapturedPaperGrades } from './captured-paper-grade.ts';
import { readConceptAttemptEvidence, type ConceptEvidenceRow } from './concept-evidence.ts';
import { posttestSubmissionType } from './retention-posttest.ts';
import { busWitnessOf } from './validation.ts';
import { activityEvidenceSlice } from './evidence.ts';

type EvidenceRead = Parameters<typeof readConceptAttemptEvidence>[1];
type PythonHost = { derive(deriver: string, payload: unknown): Promise<unknown> };
type ConceptEvidence = Awaited<ReturnType<typeof readConceptAttemptEvidence>>;
export type GraphMasteryEvidenceInput = {
  readonly tx: Parameters<typeof readConceptAttemptEvidence>[0]; readonly links: Parameters<typeof readConceptAttemptEvidence>[2];
  readonly read: EvidenceRead; readonly python: PythonHost; readonly reopen: (refs: readonly BusWitness[]) => Promise<readonly BusWitness[]>;
  readonly isUnavailable: (error: unknown) => boolean; readonly evidence?: ConceptEvidence; readonly conceptGraph?: CanonicalEvidenceSliceV2['concept_graph'];
};

export async function withCapturedPaperReview(
  tx: ReadTransaction, read: ReadContext, purpose: string, links: GraphMasteryEvidenceInput['links'], mastery: ReadonlyMap<FactId, KnowledgeGraphMastery>,
) {
  if (!links.length) return mastery;
  const documents = await listFactIds(tx, { types: [intakeFactType], purpose, order: 'changed_desc', limit: 100 });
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
  input: Pick<GraphMasteryEvidenceInput, 'tx' | 'links' | 'read' | 'isUnavailable' | 'evidence' | 'conceptGraph'>,
  scope: TextbookMasteryScope,
  conceptIds: readonly string[],
): Promise<TextbookMasteryEvidenceBatch> {
  const requested = new Set(conceptIds);
  const qKeys = new Set(input.links.filter(l => requested.has(l.conceptId)).map(l => `${l.questionId}:${l.questionRev}`));
  const links = input.links.filter(l => qKeys.has(`${l.questionId}:${l.questionRev}`));
  const { attempts, incompleteConceptIds } = input.evidence ?? await readConceptAttemptEvidence(input.tx, input.read, links, input.isUnavailable);
  const grouped = new Map<string, { attempt: ConceptEvidenceRow; concepts: string[] }>();
  for (const attempt of attempts) {
    const key = `${attempt.submission.id}:${attempt.submission.rev}:${attempt.itemId ?? attempt.questionId}`;
    const row = grouped.get(key) ?? { attempt, concepts: [] };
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
  const observations = anchored.map(({ row }) => ({
    submission: row.attempt.submission, occurredAt: row.attempt.occurredAt, concepts: row.concepts, novelty: 'same' as const,
    helpLevel: row.attempt.helpLevel, result: row.attempt.outcome, ...(row.attempt.itemId ? { itemId: row.attempt.itemId } : {}),
    ...(row.attempt.scoreNorm !== undefined ? { score: row.attempt.scoreNorm } : {}), ...(row.attempt.errorStage !== undefined ? { errorStage: row.attempt.errorStage } : {}),
    ...(row.attempt.criteria?.length ? { criteria: row.attempt.criteria } : {}),
  }));
  const conceptGraph: CanonicalEvidenceSliceV2['concept_graph'] = input.conceptGraph ?? {
    nodes: conceptIds.map(kc_id => ({ kc_id, kli_profile: 'procedural_fluency' as const })), edges: [],
  };
  return {
    slice: activityEvidenceSlice(scope.clockWatermark, scope.asOf, undefined, observations, {
      conceptGraph, authorization: { purpose: [scope.purpose], recipient_id: scope.recipientId, inputs: [] },
    }),
    anchors: anchored.map(({ anchor }) => anchor),
    completeConceptIds: conceptIds.filter(id => !incomplete.has(id)),
  };
}

export function graphMasteryEvaluator(input: Pick<GraphMasteryEvidenceInput, 'python' | 'reopen'>): TextbookMasteryEvaluator {
  return {
    methodVersion: 'cognition@6.1',
    async derive(_scope: TextbookMasteryScope, method: PythonRetentionMethod, payload: unknown, refs: readonly BusWitness[]) {
      if ((await input.reopen(refs)).length !== refs.length) return null;
      const result = await input.python.derive(method.deriver, payload) as { kind: 'ok'; outcome: { kind: 'value'; value: unknown } | { kind: 'error' } } | { kind: 'failed' };
      return result.kind === 'ok' && result.outcome.kind === 'value' ? result.outcome.value as CognitionOutput : null;
    },
    reopen: (_scope, refs) => input.reopen(refs),
  };
}

export async function projectGraphMastery(input: GraphMasteryEvidenceInput & {
  readonly scope: Omit<Parameters<typeof projectGraphConceptMastery>[0], 'concepts'>;
  readonly concepts: readonly FactId[]; readonly activeMisconceptionConceptIds?: ReadonlySet<string>;
}) {
  const evidence = input.evidence ?? await readConceptAttemptEvidence(input.tx, input.read, input.links, input.isUnavailable);
  const batch = await buildGraphMasteryBatch({ ...input, evidence }, input.scope, input.concepts);
  const view = await projectGraphConceptMastery(
    { ...input.scope, concepts: input.concepts.map(conceptId => ({ conceptId })) },
    batch,
    graphMasteryEvaluator(input),
  );
  const corrWitnesses = batch.anchors.filter(a => a.submission.type === 'activity.workbookCorrection').map(a => a.submission);
  const verifiedCorrIds = corrWitnesses.length
    ? new Set((await input.reopen(corrWitnesses)).map(w => `${w.id}:${w.rev}`))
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
    const baseRefs = node.recentEvidenceRefs.map(ref => ({ id: ref.id, rev: ref.rev, type: types.get(`${ref.id}:${ref.rev}`) ?? posttestSubmissionType }));
    const corrRefs = baseStatus === 'unknown' ? [] : conceptCorrections.map(c => c.submission);
    const seen = new Map([...baseRefs, ...corrRefs].map(r => [`${r.id}:${r.rev}:${r.type}`, r] as const));
    return [node.conceptId as FactId, {
      status: corr.status, retrievability: node.retrievability, independentCount: node.independentAttempts,
      ...(node.masteryCrossingAt ? { masteryCrossingAt: node.masteryCrossingAt } : {}),
      ...(corr.correctionCount > 0 && baseStatus !== 'unknown' ? { correctionCount: corr.correctionCount } : {}),
      ...(corr.lastCorrectionAt && baseStatus !== 'unknown' ? { lastCorrectionAt: corr.lastCorrectionAt } : {}),
      basisRefs: [...seen.values()], ...(corr.status === 'unknown' ? { reason: 'no-independent-evidence' as const } : {}),
    }];
  }));
}
