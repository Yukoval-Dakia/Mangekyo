import type { FactSnapshot } from '@mangekyo/kernel';
import { intakeDocumentPages, type IntakeDocument } from './views/intake-document.ts';
import { neutralPaperChoices } from './paper-process.ts';

export function capturedPaperProcessRun(document: IntakeDocument, fact: FactSnapshot) {
  const originals = intakeDocumentPages(document);
  const stages = fact.purpose.some(purpose => purpose === 'teaching' || purpose === 'learning' || purpose === 'all')
    ? (document.extraction.paperProcess ?? []) : [];
  const byNumber = new Map<string, number>();
  const drafts = document.extraction.drafts?.questions ?? [];
  const keyFor = (page: number, number: string) => `${page}:${number.normalize('NFKC')}`;
  for (const question of drafts) {
    const key = keyFor(question.pageNumber ?? 1, question.questionNumber);
    if (!byNumber.has(key)) byNumber.set(key, byNumber.size + 1);
  }
  for (const stage of stages) for (const row of stage.items ?? stage.questions) {
    const key = keyFor(stage.page, row.number);
    if (!byNumber.has(key)) byNumber.set(key, byNumber.size + 1);
  }
  const pages = stages.flatMap(stage => {
    const original = document.original.mediaType === 'application/pdf' && stage.originalSha256 === document.original.sha256
      ? originals[0]
      : originals.find(original => original.page === stage.page && original.sha256 === stage.sha256);
    if (!original) return [];
    const items = (stage.items ?? []).flatMap(item => {
      const index = byNumber.get(keyFor(stage.page, item.number));
      return index === undefined ? [] : [{ ...item, index }];
    });
    const questions = stage.questions.flatMap(question => {
      const index = byNumber.get(keyFor(stage.page, question.number));
      return index === undefined ? [] : [{ ...question, index }];
    });
    return [{ process: { ...stage, items, questions }, original, sourceId: document.materialId }];
  });
  const choices = new Set(pages.flatMap(item => neutralPaperChoices(item.process).map(choice => choice.id)));
  const prior = document.paperReview;
  const expected = [...byNumber.values()];
  const pageCount = document.original.mediaType === 'application/pdf' ? document.extraction.pages : originals.length;
  const complete = document.extraction.status !== 'pending' && pages.length === pageCount &&
    pages.every(page => page.process.state === 'ready');
  const review = prior ? { realExam: prior.realExam,
    choices: Object.fromEntries(Object.entries(prior.choices).filter(([id]) => choices.has(id))),
    ...(prior.examAt === undefined ? {} : { examAt: prior.examAt }),
    ...(complete && prior.tailReason ? { tailReason: prior.tailReason } : {}),
  } : undefined;
  return { runId: document.materialId, revision: fact.ref.rev, pages, complete, expected, review };
}
