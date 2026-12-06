import {
  factId, FactNotFoundError,
  type BusWitness, type FactId, type FactSnapshot, type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import { licensedQuestionCopy, type ActivityEvidenceReadScope, type ActivityFactReader } from './evidence-read.ts';
import { busWitnessOf, openFactOrNull, optionalRecord, tryOr } from './validation.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import {
  normalizeExactWorkbookAnswer, normalizeWorkbookAnswer, sameWorkbookJson,
  workbookPaper, workbookPaperType, WorkbookSourceMismatch,
  type WorkbookAnswer, type WorkbookAttemptRequest, type WorkbookPaper, type WorkbookQuestion,
} from './views/workbook-values.ts';

export { busWitnessOf } from './validation.ts';

type PreSubmitPaperTarget = { readonly paperId: FactId; readonly paperRev: Revision; readonly paper: WorkbookPaper };
export type PreSubmitRevisionCheck = PreSubmitPaperTarget & {
  readonly attemptId: FactId; readonly submittedAt: string; readonly candidateItemIds: readonly string[];
};
export type PreSubmitRevisionWitness = { verify(request: PreSubmitRevisionCheck): Promise<boolean> };

const preSubmitRevisionWitnessKey = Symbol('workbookPreSubmitRevisionWitness');

export const bindPreSubmitRevisionWitness = (base: ReadContext, witness: PreSubmitRevisionWitness): ReadContext =>
  Object.assign(base, { [preSubmitRevisionWitnessKey]: witness });

const samePreSubmitAnswer = (question: WorkbookQuestion, original: WorkbookAnswer, submitted: WorkbookAnswer): boolean =>
  question.kind === 'exact' && typeof original === 'string' && typeof submitted === 'string'
    ? normalizeExactWorkbookAnswer(original) === normalizeExactWorkbookAnswer(submitted)
    : sameWorkbookJson(original, submitted);

export function candidatePreSubmitRevisedItems(params: {
  readonly paper: WorkbookPaper; readonly paperRev: Revision;
  readonly data: WorkbookAttemptRequest; readonly gradedAnswers: Readonly<Record<string, WorkbookAnswer>>;
}): string[] {
  const { paper, paperRev, data, gradedAnswers } = params;
  if (!data.preSubmitRevisions?.length || (data.paperRev !== undefined && data.paperRev !== paperRev)) return [];
  const byId = new Map(paper.questions.map((question, index) => [question.id, { question, index }] as const));
  const candidates: string[] = [];
  for (const click of data.preSubmitRevisions) {
    if (click.draftRequestId !== data.requestId || click.paperRev !== paperRev) continue;
    const matched = byId.get(click.itemId);
    if (!matched) continue;
    const original = tryOr(() => normalizeWorkbookAnswer(paper, matched.question, click.originalAnswer, matched.index));
    const submitted = gradedAnswers[click.itemId] ?? null;
    if (original !== undefined && original !== null && submitted !== null && !samePreSubmitAnswer(matched.question, original, submitted)) {
      candidates.push(click.itemId);
    }
  }
  return candidates;
}

export async function resolveWorkbookPreSubmitRevised(read: ReadContext, params: PreSubmitPaperTarget & {
  readonly attemptId: FactId; readonly data: WorkbookAttemptRequest;
  readonly gradedAnswers: Readonly<Record<string, WorkbookAnswer>>; readonly sealed: boolean;
}): Promise<boolean> {
  if (params.sealed) return false;
  const candidateItemIds = candidatePreSubmitRevisedItems(params);
  if (!candidateItemIds.length) return false;
  const witness = (read as ReadContext & { [preSubmitRevisionWitnessKey]?: PreSubmitRevisionWitness })[preSubmitRevisionWitnessKey];
  if (!witness) return false;
  return Boolean(await witness.verify({
    paperId: params.paperId, paperRev: params.paperRev, paper: params.paper,
    attemptId: params.attemptId, submittedAt: params.data.submittedAt, candidateItemIds,
  }));
}

const isUnavailable = (error: unknown, isDenied: (error: unknown) => boolean) =>
  error instanceof FactNotFoundError || error instanceof WorkbookSourceMismatch || isDenied(error);

function witnessCollector() {
  const map = new Map<string, BusWitness>();
  const add = (w: BusWitness) => map.set(JSON.stringify([w.learner, w.id, w.rev, w.accessEpoch, w.type, w.mode]), w);
  const track = (dep: FactSnapshot, mode: 'pinned' | 'following' = 'following') => add(busWitnessOf(dep, mode));
  return { add, track, values: () => [...map.values()] };
}

export async function collectPreSubmitRuleBasis(params: {
  readonly read: ActivityFactReader; readonly isDenied: (error: unknown) => boolean;
  readonly kind: 'sticky' | 'misconception' | 'metacognitive_habit'; readonly id: FactId;
  readonly extraBasis?: readonly BusWitness[];
}): Promise<{ readonly ref: BusWitness; readonly basis: readonly BusWitness[] } | undefined> {
  const skip = (error: unknown) => isUnavailable(error, params.isDenied);
  const fact = await openFactOrNull(params.read, params.id, { mode: 'following' }, skip);
  if (!fact) return undefined;
  const basis = witnessCollector();
  const value = optionalRecord(fact.value);
  if (params.kind === 'sticky' && value?.origin === 'turn' && value.action === 'correct' &&
      Array.isArray(value.evidence_refs) && value.evidence_refs.length === 1) {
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
  readonly tx: ActivityEvidenceReadScope; readonly read: ActivityFactReader;
  readonly purpose: string; readonly observedThrough: Tick; readonly witness: BusWitness;
  readonly isDenied: (error: unknown) => boolean;
  readonly readConceptLinks: (
    source: WorkbookPaper['questions'][number]['sourceQuestionRef'],
  ) => Promise<readonly { conceptId: string; opened: readonly (readonly [FactSnapshot, ('pinned' | 'following' | undefined)?])[] }[]>;
}) {
  const skip = (error: unknown) => isUnavailable(error, params.isDenied);
  const opened = await openFactOrNull(params.read, params.witness.id, { mode: 'following' }, skip);
  if (!opened || opened.type !== workbookPaperType || opened.ref.rev !== params.witness.rev ||
      opened.accessEpoch !== params.witness.accessEpoch) return undefined;
  const paper = workbookPaper(opened.value);
  const basis = witnessCollector();
  try {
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
      items.push({ itemId: question.id, number: index + 1, conceptIds: [...new Set(links.map(link => link.conceptId))] });
    }
    return { ref: params.witness, items, basis: basis.values() };
  } catch (error) {
    if (skip(error)) return undefined;
    throw error;
  }
}
