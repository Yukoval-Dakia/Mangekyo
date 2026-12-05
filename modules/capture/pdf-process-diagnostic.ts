import { captureObject, captureText } from './parse.ts';
import { paperRedLoss as pdfRedLoss, paperProcessQuestion, type PaperProcessPage, type PaperProcessQuestion } from './paper-process.ts';

export const recordPdfProcessDiagnostic = 'capture.recordPdfProcessDiagnostic';

export { pdfRedLoss };

export function pdfProcessDiagnostic(value: unknown, page: PaperProcessPage) {
  if (!Array.isArray(value)) throw new Error('PDF 题位诊断无效。');
  return value.map(entry => {
    const row = captureObject(entry);
    const observedLoss = pdfRedLoss(row.observedLoss, page.width, page.height);
    return {
      ...(observedLoss ? { observedLoss } : {}),
      itemId: captureText(row.itemId, '题目标识', 200),
      slotId: captureText(row.slotId, '作答位', 200),
      question: paperProcessQuestion(row.question, page),
    };
  });
}

export function projectPdfProcess(page: PaperProcessPage, diagnostic: ReturnType<typeof pdfProcessDiagnostic>): PaperProcessPage {
  const questions = new Map<number, PaperProcessQuestion>();
  for (const { question } of diagnostic) {
    const prior = questions.get(question.index);
    questions.set(question.index, prior ? {
      ...prior,
      steps: [...prior.steps, ...question.steps],
      audits: [...prior.audits, ...question.audits.map(audit => ({ ...audit, step: audit.step + prior.steps.length }))],
    } : { ...question, number: page.items?.find(item => item.index === question.index)?.number ?? question.number });
  }
  const items = page.items?.map(item => {
    if (item.result === 'blank') return item;
    const losses = diagnostic.flatMap(slot => slot.question.index === item.index && slot.observedLoss ? [slot.observedLoss] : []);
    const loss = losses[0];
    if (!loss || losses.some(other => other.points !== loss.points || other.kind !== loss.kind)) return item;
    return { ...item, result: 'incorrect' as const,
      observedLoss: { points: loss.points, kind: loss.kind } };
  });
  return { ...page, ...(items ? { items } : {}), questions: [...questions.values()] };
}
