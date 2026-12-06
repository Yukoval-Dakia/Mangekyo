import type { FactSnapshot } from '@mangekyo/kernel';
import { intakeDocumentPages, type IntakeDocument } from './views/intake-document.ts';
import { neutralPaperChoices } from './paper-process.ts';
import { compact } from './parse.ts';

export function capturedPaperProcessRun(document: IntakeDocument, fact: FactSnapshot) {
  const originals = intakeDocumentPages(document);
  const stages = fact.purpose.some(purpose => purpose === 'teaching' || purpose === 'learning' || purpose === 'all')
    ? (document.extraction.paperProcess ?? []) : [];
  const byNumber = new Map<string, number>();
  const keyFor = (page: number, number: string) => `${page}:${number.normalize('NFKC')}`;
  const register = (page: number, number: string) => {
    const key = keyFor(page, number);
    if (!byNumber.has(key)) byNumber.set(key, byNumber.size + 1);
  };
  for (const question of document.extraction.drafts?.questions ?? []) register(question.pageNumber ?? 1, question.questionNumber);
  for (const stage of stages) for (const row of stage.items ?? stage.questions) register(stage.page, row.number);
  const reindex = <T extends { readonly number: string }>(page: number, list: readonly T[]) =>
    list.flatMap(entry => {
      const index = byNumber.get(keyFor(page, entry.number));
      return index === undefined ? [] : [{ ...entry, index }];
    });
  const pages = stages.flatMap(stage => {
    const original = document.original.mediaType === 'application/pdf' && stage.originalSha256 === document.original.sha256
      ? originals[0] : originals.find(entry => entry.page === stage.page && entry.sha256 === stage.sha256);
    if (!original) return [];
    return [{ process: { ...stage, items: reindex(stage.page, stage.items ?? []), questions: reindex(stage.page, stage.questions) }, original, sourceId: document.materialId }];
  });
  const choices = new Set(pages.flatMap(item => neutralPaperChoices(item.process).map(choice => choice.id)));
  const prior = document.paperReview;
  const expected = [...byNumber.values()];
  const pageCount = document.original.mediaType === 'application/pdf' ? document.extraction.pages : originals.length;
  const complete = document.extraction.status !== 'pending' && pages.length === pageCount && pages.every(page => page.process.state === 'ready');
  const review = prior ? compact({
    realExam: prior.realExam,
    choices: Object.fromEntries(Object.entries(prior.choices).filter(([id]) => choices.has(id))),
    examAt: prior.examAt, tailReason: complete ? prior.tailReason : undefined,
  }) : undefined;
  return { runId: document.materialId, revision: fact.ref.rev, pages, complete, expected, review };
}
