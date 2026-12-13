import type { CapturedPaperGradeInput, CapturedPaperGrades } from '../../views/captured-paper-grade.ts';
import { evaluateBankCriterion } from '../../views/question-assessment.ts';

export function decimalValue(raw: string) {
  if (raw.length > 32 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || raw.replace(/\D/g, '').replace(/^0+|0+$/g, '').length > 15) return;
  const value = Number(raw);
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? value : undefined;
}

export function scoreCapturedPaper(input: CapturedPaperGradeInput): CapturedPaperGrades {
  const items: CapturedPaperGrades['items'][number][] = [];
  const references: CapturedPaperGrades['references'][number][] = [];
  for (const ev of input.evidence) {
    const { draftId, number, question, basis } = ev;
    let correct: boolean;
    if (basis === 'confirmed-reference') {
      references.push({ draftId, rev: ev.referenceRev });
      if (ev.answer === null) continue;
      const exact = ev.choice || ev.answer === ev.reference;
      const answer = exact ? ev.answer : decimalValue(ev.answer);
      const reference = exact ? ev.reference : decimalValue(ev.reference);
      if (answer === undefined || reference === undefined) continue;
      correct = answer === reference;
    } else {
      const item = ev.release.items[0]!;
      const values = item.criteria.map(c => evaluateBankCriterion(item, c, ev.submission));
      if (values.some(v => v.state !== 'scored')) continue;
      correct = values.every((v, i) => v.state === 'scored' && v.earned === item.criteria[i]!.maximum);
    }
    items.push({ draftId, number, question, basis, verdict: correct ? 'correct' : 'incorrect' });
  }
  return { intake: input.intake, references, items, ...(input.process === undefined ? {} : { process: input.process }) };
}
