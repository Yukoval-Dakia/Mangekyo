import { factId, FactNotFoundError, type BusWitness, type FactId, type FactSnapshot, type ReadContext, type Revision, type Tick } from '@mangekyo/kernel';
import { licensedQuestionCopy, type ActivityEvidenceReadScope, type ActivityFactReader } from './evidence-read.ts';
import { busWitnessOf, catchUnavailable, openFactOrNull, optionalRecord, tryOr, witnessCollector } from './validation.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import {
  normalizeExactWorkbookAnswer, normalizeWorkbookAnswer, sameWorkbookJson, workbookPaper, workbookPaperType, WorkbookSourceMismatch,
  type WorkbookAnswer, type WorkbookAttemptRequest, type WorkbookPaper, type WorkbookQuestion,
} from './workbook-values.ts';

export { busWitnessOf } from './validation.ts';

type PreSubmitPaperTarget = { readonly paperId: FactId; readonly paperRev: Revision; readonly paper: WorkbookPaper };
export type PreSubmitRevisionCheck = PreSubmitPaperTarget & { readonly attemptId: FactId; readonly submittedAt: string; readonly candidateItemIds: readonly string[] };
export type PreSubmitRevisionWitness = { verify(request: PreSubmitRevisionCheck): Promise<readonly string[]> };
const preSubmitRevisionWitnessKey = Symbol('workbookPreSubmitRevisionWitness');

export const bindPreSubmitRevisionWitness = (base: ReadContext, witness: PreSubmitRevisionWitness): ReadContext => Object.assign(base, { [preSubmitRevisionWitnessKey]: witness });
const samePreSubmitAnswer = (question: WorkbookQuestion, original: WorkbookAnswer, submitted: WorkbookAnswer): boolean =>
  question.kind === 'exact' && typeof original === 'string' && typeof submitted === 'string'
    ? normalizeExactWorkbookAnswer(original) === normalizeExactWorkbookAnswer(submitted) : sameWorkbookJson(original, submitted);

export function candidatePreSubmitRevisedItems({ paper, paperRev, data, gradedAnswers }: {
  readonly paper: WorkbookPaper; readonly paperRev: Revision; readonly data: WorkbookAttemptRequest; readonly gradedAnswers: Readonly<Record<string, WorkbookAnswer>>;
}): string[] {
  if (!data.preSubmitRevisions?.length || (data.paperRev !== undefined && data.paperRev !== paperRev)) return [];
  const byId = new Map(paper.questions.map((question, index) => [question.id, { question, index }] as const));
  const candidates: string[] = [];
  for (const click of data.preSubmitRevisions) {
    const matched = click.draftRequestId === data.requestId && click.paperRev === paperRev ? byId.get(click.itemId) : undefined;
    if (!matched) continue;
    const original = tryOr(() => normalizeWorkbookAnswer(paper, matched.question, click.originalAnswer, matched.index));
    const submitted = gradedAnswers[click.itemId] ?? null;
    if (original != null && submitted !== null && !samePreSubmitAnswer(matched.question, original, submitted)) candidates.push(click.itemId);
  }
  return candidates;
}

export async function verifiedRevisions(read: ReadContext, params: PreSubmitPaperTarget & {
  readonly attemptId: FactId; readonly data: WorkbookAttemptRequest; readonly gradedAnswers: Readonly<Record<string, WorkbookAnswer>>; readonly sealed: boolean;
}): Promise<readonly string[]> {
  if (params.sealed) return [];
  const candidateItemIds = candidatePreSubmitRevisedItems(params);
  const witness = candidateItemIds.length ? (read as ReadContext & { [preSubmitRevisionWitnessKey]?: PreSubmitRevisionWitness })[preSubmitRevisionWitnessKey] : undefined;
  return witness ? witness.verify({
    paperId: params.paperId, paperRev: params.paperRev, paper: params.paper,
    attemptId: params.attemptId, submittedAt: params.data.submittedAt, candidateItemIds,
  }) : [];
}

const isUnavailable = (error: unknown, isDenied: (error: unknown) => boolean) => error instanceof FactNotFoundError || error instanceof WorkbookSourceMismatch || isDenied(error);

export async function collectPreSubmitRuleBasis(params: {
  readonly read: ActivityFactReader; readonly isDenied: (error: unknown) => boolean;
  readonly kind: 'sticky' | 'misconception' | 'metacognitive_habit'; readonly id: FactId; readonly extraBasis?: readonly BusWitness[];
}): Promise<{ readonly ref: BusWitness; readonly basis: readonly BusWitness[] } | undefined> {
  const skip = (error: unknown) => isUnavailable(error, params.isDenied);
  const fact = await openFactOrNull(params.read, params.id, { mode: 'following' }, skip);
  if (!fact) return undefined;
  const basis = witnessCollector();
  const value = optionalRecord(fact.value);
  if (params.kind === 'sticky' && value?.origin === 'turn' && value.action === 'correct' && Array.isArray(value.evidence_refs) && value.evidence_refs.length === 1) {
    const quoteId = optionalRecord(value.evidence_refs[0])?.id;
    const turn = typeof quoteId === 'string' ? await openFactOrNull(params.read, factId(quoteId), { mode: 'following' }, skip) : undefined;
    if (turn?.type === 'activity.studyTurn') basis.track(turn);
  } else if (params.kind !== 'sticky' && Array.isArray(value?.evidence_refs)) {
    for (const entry of value.evidence_refs) {
      const ref = optionalRecord(entry);
      if (typeof ref?.id !== 'string' || typeof ref.rev !== 'number' || typeof ref.accessEpoch !== 'string') continue;
      const id = factId(ref.id);
      const current = await openFactOrNull(params.read, id, { mode: 'following' }, skip);
      if (current && current.ref.rev === ref.rev && current.accessEpoch === ref.accessEpoch) {
        basis.track(current);
        continue;
      }
      const pinned = await openFactOrNull(params.read, id, { mode: 'pinned', rev: ref.rev as Revision }, skip);
      if (pinned && pinned.accessEpoch === ref.accessEpoch) basis.track(pinned, 'pinned');
    }
  }
  for (const extra of params.extraBasis ?? []) basis.add(extra);
  return { ref: busWitnessOf(fact), basis: basis.values() };
}

export async function openFrozenPreSubmitPaper(params: {
  readonly tx: ActivityEvidenceReadScope; readonly read: ActivityFactReader; readonly purpose: string; readonly observedThrough: Tick;
  readonly witness: BusWitness; readonly isDenied: (error: unknown) => boolean;
  readonly readConceptLinks: (source: WorkbookPaper['questions'][number]['sourceQuestionRef']) =>
    Promise<readonly { conceptId: string; opened: readonly (readonly [FactSnapshot, ('pinned' | 'following' | undefined)?, (true | undefined)?])[] }[]>;
}, openDirect?: (id: FactId) => Promise<FactSnapshot | undefined>) {
  const skip = (error: unknown) => isUnavailable(error, params.isDenied);
  const opened = await openFactOrNull(params.read, params.witness.id, { mode: 'following' }, skip);
  if (!opened || opened.type !== workbookPaperType || opened.ref.rev !== params.witness.rev || opened.accessEpoch !== params.witness.accessEpoch) return undefined;
  const paper = workbookPaper(opened.value);
  const basis = witnessCollector();
  return catchUnavailable(async () => {
    if (paper.materialId !== null) basis.track(await params.read.fact(factId(paper.materialId), { mode: 'following' }));
    await readFrozenWorkbookBank(params.read as Pick<ReadContext, 'fact'>, paper, basis.track);
    const items = [];
    for (const [index, question] of paper.questions.entries()) {
      if (question.kind !== 'bank' && question.sourceQuestionRef) {
        const copy = await licensedQuestionCopy(params.tx, question.sourceQuestionRef, params.purpose);
        basis.track(await params.read.fact(factId(copy.id), { mode: 'pinned', rev: copy.rev }), 'pinned');
      }
      const links = await params.readConceptLinks(question.sourceQuestionRef);
      for (const link of links) {
        for (const [dep, mode] of link.opened) basis.track(dep, mode ?? 'following');
      }
      const concepts = new Set(links.map(link => link.conceptId));
      if (openDirect && question.kind !== 'bank') {
        for (const id of question.conceptIds ?? []) {
          if (concepts.has(id)) continue;
          const concept = await openDirect(id);
          if (concept?.ref.id !== id) continue;
          basis.track(concept);
          concepts.add(id);
        }
      }
      items.push({ itemId: question.id, number: index + 1, conceptIds: [...concepts] });
    }
    return { ref: params.witness, items, basis: basis.values() };
  }, skip);
}
