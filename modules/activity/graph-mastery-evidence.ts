import { isFactUnavailable, listFactIds,
  type BusWitness, type CanonicalEvidenceSliceV2, type FactId, type ReadContext, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import { intakeFactType } from '@mangekyo/module-capture/facts/intake-document';
import { activityEvidenceSlice } from './evidence-slice.ts';
import { readConceptAttemptEvidence, type ConceptEvidenceRow } from './concept-evidence.ts';
import type { KnowledgeGraphMastery } from '@mangekyo/module-content/facts/knowledge-graph-overview';
import { posttestSubmissionType } from './retention-posttest.ts';
import { projectGraphConceptMastery, type GraphConceptMasteryView } from '@mangekyo/module-learner/facts/graph-mastery';
import type { CognitionOutput, PythonRetentionMethod } from '@mangekyo/module-learner/facts/retention';
import type { TextbookMasteryScope, TextbookMasterySources } from '@mangekyo/module-learner/facts/textbook-mastery';
import { readCapturedPaperGrades } from './captured-paper-grade.ts';

type EvidenceRead = Parameters<typeof readConceptAttemptEvidence>[1];
type PythonHost = { derive(deriver: string, payload: unknown): Promise<unknown> };
type ConceptEvidence = Awaited<ReturnType<typeof readConceptAttemptEvidence>>;

/** Paper outcomes remain observable without entering the independent memory estimate. */
export async function withCapturedPaperReview(
  tx: ReadTransaction, read: ReadContext, purpose: string, links: GraphMasteryEvidenceInput['links'],
  mastery: ReadonlyMap<FactId, KnowledgeGraphMastery>,
) {
  if (links.length === 0) return mastery;
  const documents = await listFactIds(tx, { types: [intakeFactType], purpose, order: 'changed_desc', limit: 100 });
  const byQuestion = new Map<string, Set<FactId>>();
  const questionIds = new Set<FactId>();
  for (const { conceptId, questionId, questionRev } of links) {
    questionIds.add(questionId);
    const key = questionId + '@' + questionRev;
    const concepts = byQuestion.get(key) ?? new Set<FactId>();
    concepts.add(conceptId);
    byQuestion.set(key, concepts);
  }
  const reviews = new Map<FactId, { correct: number; incorrect: number; refs: Map<string, KnowledgeGraphMastery['basisRefs'][number]> }>();
  for (const id of documents) {
    const grades = await readCapturedPaperGrades(read, id, questionIds).catch(error => {
      if (!isFactUnavailable(error)) throw error;
    });
    if (!grades) continue;
    for (const item of grades.items) {
      const ref = { ...grades.intake, type: intakeFactType };
      for (const conceptId of byQuestion.get(item.question.id + '@' + item.question.rev) ?? []) {
        const review = reviews.get(conceptId) ?? { correct: 0, incorrect: 0, refs: new Map() };
        review[item.verdict]++;
        review.refs.set(ref.id + '@' + ref.rev, ref);
        reviews.set(conceptId, review);
      }
    }
  }
  return new Map([...mastery].map(([id, view]) => {
    const review = reviews.get(id);
    return [id, review ? { ...view, recentPaperReview: { correct: review.correct, incorrect: review.incorrect,
      independence: 'unknown' as const, basisRefs: [...review.refs.values()] } } : view];
  }));
}

export type GraphMasteryEvidenceInput = {
  readonly tx: Parameters<typeof readConceptAttemptEvidence>[0];
  readonly links: Parameters<typeof readConceptAttemptEvidence>[2]; readonly read: EvidenceRead;
  readonly python: PythonHost; readonly reopen: (refs: readonly BusWitness[]) => Promise<readonly BusWitness[]>;
  readonly isUnavailable: (error: unknown) => boolean; readonly evidence?: ConceptEvidence;
  readonly conceptGraph?: CanonicalEvidenceSliceV2['concept_graph'];
};

const href = (question: FactId) => `/materials/records/${question}?ref=${encodeURIComponent(JSON.stringify({
  v: 1, fact: {id: question, type: 'content.asset'}, anchor: {kind: 'question', itemId: 'question'},
}))}`;

async function pinnedWitness(read: EvidenceRead, ref: {id: FactId; rev: Revision}, mode: BusWitness['mode']) {
  const fact = await read.fact(ref.id, {mode: 'pinned', rev: ref.rev});
  return {...fact.ref, type: fact.type, accessEpoch: fact.accessEpoch, mode} satisfies BusWitness;
}

async function anchorFor(read: EvidenceRead, attempt: ConceptEvidenceRow) {
  const submission = await pinnedWitness(read, attempt.submission, 'following');
  const question = await pinnedWitness(read, {id: attempt.questionId, rev: attempt.questionRev}, 'pinned');
  const basis: BusWitness[] = [];
  for (const ref of attempt.basisRefs) basis.push(await pinnedWitness(read, ref, 'pinned'));
  return {
    submission, question, itemId: attempt.itemId ?? attempt.questionId, href: href(attempt.questionId),
    recordedAt: attempt.recordedTick, basis: [...basis, question],
  };
}

export function graphMasterySources(input: GraphMasteryEvidenceInput): TextbookMasterySources {
  return {
    methodVersion: 'cognition@6.1',
    async readEvidence(scope: TextbookMasteryScope, conceptIds: readonly string[]) {
      const requested = new Set(conceptIds);
      const qKeys = new Set(input.links.filter(l => requested.has(l.conceptId)).map(l => `${l.questionId}:${l.questionRev}`)), links = input.links.filter(l => qKeys.has(`${l.questionId}:${l.questionRev}`));
      const {attempts, incompleteConceptIds} = input.evidence ?? await readConceptAttemptEvidence(
        input.tx, input.read, links, input.isUnavailable);
      const grouped = new Map<string, {attempt: ConceptEvidenceRow; concepts: string[]}>();
      for (const attempt of attempts) {
        const key = `${attempt.submission.id}:${attempt.submission.rev}:${attempt.itemId ?? attempt.questionId}`;
        const row = grouped.get(key) ?? {attempt, concepts: []};
        if (!row.concepts.includes(attempt.conceptId)) row.concepts.push(attempt.conceptId);
        grouped.set(key, row);
      }
      const rows = [...grouped.values()];
      const anchored: {row: typeof rows[number]; anchor: Awaited<ReturnType<typeof anchorFor>>}[] = [];
      const incomplete = new Set(incompleteConceptIds);
      for (const row of rows) {
        if (row.attempt.exposure === 'unknown' || row.attempt.helpLevel === 'unknown')
          row.concepts.forEach(id => incomplete.add(id));
      }
      for (const row of rows) {
        try {
          anchored.push({row, anchor: await anchorFor(input.read, row.attempt)});
        } catch (error) {
          if (!input.isUnavailable(error)) throw error;
          row.concepts.forEach(id => incomplete.add(id));
        }
      }
      const observations = anchored.map(({row}) => ({
        submission: row.attempt.submission, occurredAt: row.attempt.occurredAt, concepts: row.concepts,
        novelty: 'same' as const, helpLevel: row.attempt.helpLevel, result: row.attempt.outcome,
        ...(row.attempt.itemId ? { itemId: row.attempt.itemId } : {}),
        ...(row.attempt.scoreNorm !== undefined ? { score: row.attempt.scoreNorm } : {}),
        ...(row.attempt.errorStage !== undefined ? { errorStage: row.attempt.errorStage } : {}),
        ...(row.attempt.criteria?.length ? { criteria: row.attempt.criteria } : {}),
      }));
      const conceptGraph: CanonicalEvidenceSliceV2['concept_graph'] = input.conceptGraph ?? {
        nodes: conceptIds.map(kc_id => ({ kc_id, kli_profile: 'procedural_fluency' as const })),
        edges: [],
      };
      return {
        slice: activityEvidenceSlice(scope.clockWatermark, scope.asOf, undefined, observations, {
          conceptGraph,
          authorization: { purpose: [scope.purpose], recipient_id: scope.recipientId, inputs: [] },
        }),
        anchors: anchored.map(({anchor}) => anchor),
        completeConceptIds: conceptIds.filter(id => !incomplete.has(id)),
      };
    },
    async derive(_scope: TextbookMasteryScope, method: PythonRetentionMethod, payload: unknown, refs: readonly BusWitness[]) {
      if ((await input.reopen(refs)).length !== refs.length) return null;
      const result = await input.python.derive(method.deriver, payload) as
        {kind: 'ok'; outcome: {kind: 'value'; value: unknown}} | {kind: 'ok'; outcome: {kind: 'error'}} | {kind: 'failed'};
      return result.kind === 'ok' && result.outcome.kind === 'value' ? result.outcome.value as CognitionOutput : null;
    },
    reopen: (_scope, refs) => input.reopen(refs),
  };
}

export async function projectGraphMastery(input: GraphMasteryEvidenceInput & {
  readonly scope: Omit<Parameters<typeof projectGraphConceptMastery>[0], 'concepts'>;
  readonly concepts: readonly FactId[]; readonly activeMisconceptionConceptIds?: ReadonlySet<string>;
}) {
  const evidence = await readConceptAttemptEvidence(input.tx, input.read, input.links, input.isUnavailable);
  const view = await projectGraphConceptMastery({...input.scope, concepts: input.concepts.map(conceptId => ({conceptId}))},
    graphMasterySources({...input, evidence}));
  return {view, mastery: mapGraphConceptMastery(view, evidence.attempts, input.activeMisconceptionConceptIds)};
}

export function mapGraphConceptMastery(
  view: GraphConceptMasteryView, attempts: readonly ConceptEvidenceRow[], activeMisconceptionConceptIds?: ReadonlySet<string>,
) {
  const types = new Map(attempts.map(attempt => [`${attempt.submission.id}:${attempt.submission.rev}`, attempt.submission.type]));
  const statuses = {solid: 'steady', fading: 'fading', weak: 'fragile'} as const;
  return new Map<FactId, KnowledgeGraphMastery>(view.concepts.map(node => [node.conceptId as FactId, {
    status: node.status === 'unknown' ? 'unknown' as const
      : activeMisconceptionConceptIds?.has(node.conceptId) ? 'fragile' as const : statuses[node.status],
    retrievability: node.retrievability, independentCount: node.independentAttempts,
    basisRefs: node.recentEvidenceRefs.map(ref => ({
      id: ref.id, rev: ref.rev, type: types.get(`${ref.id}:${ref.rev}`) ?? posttestSubmissionType,
    })),
    ...(node.status === 'unknown' ? {reason: 'no-independent-evidence' as const} : {}),
  }]));
}
