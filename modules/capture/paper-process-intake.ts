import type { FactSnapshot } from '@mangekyo/kernel';
import { intakeDocumentPages, type IntakeDocument } from './views/intake-document.ts';
import { neutralPaperChoices } from './paper-process.ts';
import { compact } from './parse.ts';

const normalizedNumber = (row: { readonly number: string }) => row.number.normalize('NFKC');

export function capturedPaperProcessRun(document: IntakeDocument, fact: FactSnapshot) {
  const originals = intakeDocumentPages(document);
  const stages = fact.purpose.some(purpose => purpose === 'teaching' || purpose === 'learning' || purpose === 'all')
    ? (document.extraction.paperProcess ?? []) : [];
  const drafts = (document.extraction.drafts?.questions ?? []).map(q => ({ page: q.pageNumber ?? 1, number: q.questionNumber, index: q.index }));
  const rowsOf = (stage: typeof stages[number]) => [...(stage.items ?? []), ...stage.questions];
  const draftsByPage = Map.groupBy(drafts, row => row.page);
  const processByPage = new Map(stages.map(stage => [stage.page, Map.groupBy(rowsOf(stage), normalizedNumber)]));
  const ambiguous = new Set<string>();
  for (const groups of [...processByPage.values(), ...[...draftsByPage.values()].map(rows => Map.groupBy(rows, normalizedNumber))]) {
    for (const [number, rows] of groups) if (new Set(rows.map(row => row.index)).size > 1) ambiguous.add(number);
  }
  const indices = new Map<string, number>();
  const indexOf = (page: number, number: string, index: number) => {
    const key = JSON.stringify(ambiguous.has(number) ? [number, page, index] : [number]);
    if (!indices.has(key)) indices.set(key, indices.size + 1);
    return indices.get(key)!;
  };
  for (const [page, rows] of draftsByPage) for (const [number, group] of Map.groupBy(rows, normalizedNumber)) {
    const processIndices = [...new Set(processByPage.get(page)?.get(number)?.map(row => row.index))].sort((a, b) => a - b);
    group.forEach((_, ordinal) => indexOf(page, number, processIndices[ordinal] ?? -(ordinal + 1)));
  }
  const reindex = <T extends { readonly number: string; readonly index: number }>(page: number, list: readonly T[]) =>
    list.map(entry => ({ ...entry, index: indexOf(page, normalizedNumber(entry), entry.index) }));
  for (const stage of stages) for (const row of rowsOf(stage)) indexOf(stage.page, normalizedNumber(row), row.index);
  const pages = stages.flatMap(stage => {
    const original = document.original.mediaType === 'application/pdf' && stage.originalSha256 === document.original.sha256
      ? originals[0] : originals.find(entry => entry.page === stage.page && entry.sha256 === stage.sha256);
    if (!original) return [];
    return [{ process: { ...stage, items: reindex(stage.page, stage.items ?? []), questions: reindex(stage.page, stage.questions) }, original, sourceId: document.materialId }];
  });
  const choices = new Set(pages.flatMap(item => neutralPaperChoices(item.process).map(choice => choice.id)));
  const prior = document.paperReview;
  const expected = [...indices.values()];
  const pageCount = document.original.mediaType === 'application/pdf' ? document.extraction.pages : originals.length;
  const complete = document.extraction.status !== 'pending' && pages.length === pageCount && pages.every(page => page.process.state === 'ready');
  const review = prior ? compact({
    realExam: prior.realExam,
    choices: Object.fromEntries(Object.entries(prior.choices).filter(([id]) => choices.has(id))),
    examAt: prior.examAt, tailReason: complete ? prior.tailReason : undefined,
  }) : undefined;
  return { runId: document.materialId, revision: fact.ref.rev, pages, complete, expected, review };
}
