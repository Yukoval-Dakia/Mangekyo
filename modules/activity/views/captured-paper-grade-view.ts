import type { IntakeQuestionCard } from '@mangekyo/module-capture/views/intake-question-cards';
import type { CapturedPaperGrades } from './captured-paper-grade.ts';

export function cardsWithCapturedGrades<T extends { questionCards: readonly IntakeQuestionCard[] }>(
  view: T, grades: CapturedPaperGrades | undefined,
): T {
  if (!grades) return view;
  const byDraft = new Map(grades.items.map(grade => [grade.draftId, grade]));
  const references = new Map(grades.references.map(reference => [reference.draftId, reference.rev]));
  return { ...view, ...(grades.process ? { paperProcess: grades.process } : {}), questionCards: view.questionCards.map(card => {
    const grade = byDraft.get(card.draftId);
    const referenceRev = references.get(card.draftId);
    return { ...card, ...(referenceRev === undefined ? {} : { referenceRev }),
      ...(grade === undefined ? {} : { historicalGrade: { verdict: grade.verdict, basis: grade.basis },
        defaultSelected: grade.verdict === 'incorrect' }) };
  }) };
}
