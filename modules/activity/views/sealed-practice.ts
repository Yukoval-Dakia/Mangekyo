import { factId, isFactNotFound, type FactId, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import { independentArithmeticV1, openArithmeticPractice } from '@mangekyo/module-content/views/arithmetic-practice';
import { practiceCustody, practiceCustodyType, sealedPracticePurpose } from './practice-custody-values.ts';
import { openFactOrNull } from './validation.ts';
import { workbookPaper, type WorkbookPaper } from './workbook-values.ts';

type FactReader = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };

async function practiceId(namespace: string, source: FactId) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([namespace, source])));
  return factId(Array.from(new Uint8Array(digest).slice(0, 13), byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase());
}
export const practiceCustodyId = (paper: FactId) => practiceId(practiceCustodyType, paper);
export const arithmeticPracticePaperId = (question: FactId) => practiceId(sealedPracticePurpose, question);

export async function readPracticeCustody(read: FactReader, id: FactId) {
  const fact = await openFactOrNull(read, id, { mode: 'following' }, isFactNotFound);
  return fact?.type === practiceCustodyType ? { fact, value: practiceCustody(fact.value) } : undefined;
}

export async function readIndependentSealedPractice(read: FactReader, id: FactId) {
  const paperId = await arithmeticPracticePaperId(id);
  const custody = await readPracticeCustody(read, await practiceCustodyId(paperId));
  if (custody?.value.kind !== 'sealed' || custody.value.question.id !== id || custody.value.paper.id !== paperId) return;
  const source = await openArithmeticPractice(read, id);
  return source?.practice.generation === independentArithmeticV1 ? { paperId, practice: source.practice } : undefined;
}

export const arithmeticPracticePaper = (
  { source, title, prompt, expected }: NonNullable<Awaited<ReturnType<typeof openArithmeticPractice>>>, savedAt: string,
): WorkbookPaper => workbookPaper({
  title, materialId: null, savedAt,
  questions: [{ id: 'question', kind: 'numeric', prompt, answer: expected, tolerance: 0, unit: null, explanation: null, sourceQuestionRef: { id: source.ref.id, rev: source.ref.rev } }],
});

export async function openSealedPractice(read: FactReader, id: FactId) {
  const custody = await readPracticeCustody(read, await practiceCustodyId(id));
  if (custody?.value.kind !== 'sealed' || custody.value.paper.id !== id) return;
  const { id: sourceId, rev } = custody.value.question;
  const current = await openArithmeticPractice(read, sourceId, undefined, 'storage');
  if (!current) return;
  const pinned = current.source.ref.rev === rev ? current
    : await openArithmeticPractice(read, sourceId, await read.fact(sourceId, { mode: 'pinned', rev }), 'storage');
  return pinned && { custody, paper: arithmeticPracticePaper(pinned, custody.value.savedAt) };
}
