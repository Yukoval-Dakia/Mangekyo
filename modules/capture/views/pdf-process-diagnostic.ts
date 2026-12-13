import { captureObject, captureText, compact } from './parse.ts';
import { paperRedLoss, paperProcessQuestion, type PaperProcessPage, type PaperProcessQuestion } from './paper-process.ts';

export const recordPdfProcessDiagnostic = 'capture.recordPdfProcessDiagnostic';

// 精读仅接收黑笔图。只有两次识别的步骤能一对一定位时，才沿用整页对照。
export function refinePdfSteps(coarse: PaperProcessQuestion, fine: PaperProcessQuestion) {
  if (coarse.index !== fine.index || !coarse.steps.some(step => step.redCorrectionAlignment)) return fine;
  const matches = fine.steps.map(step => {
    const [l, t, r, b] = step.evidenceCropRef.bbox;
    return coarse.steps.filter(candidate => {
      const [x, y, u, v] = candidate.evidenceCropRef.bbox;
      const width = Math.min(r, u) - Math.max(l, x);
      const height = Math.min(b, v) - Math.max(t, y);
      return width > 0 && height > 0 && width * height >= 0.5 * Math.max((r - l) * (b - t), (u - x) * (v - y));
    });
  });
  const steps = fine.steps.map((step, index) => {
    const candidates = matches[index];
    const source = candidates?.length === 1 ? candidates[0] : undefined;
    if (!source?.redCorrectionAlignment || step.ink !== 'student' || step.trace !== 'clear'
      || matches.some((others, i) => i !== index && others.includes(source))) return step;
    return { ...step, redCorrectionAlignment: source.redCorrectionAlignment };
  });
  return { ...fine, steps };
}

export function pdfProcessDiagnostic(value: unknown, page: PaperProcessPage) {
  if (!Array.isArray(value)) throw new Error('PDF 题位诊断无效。');
  return value.map(entry => {
    const row = captureObject(entry);
    return compact({
      observedLoss: paperRedLoss(row.observedLoss, page.width, page.height),
      itemId: captureText(row.itemId, '题目标识', 200),
      slotId: captureText(row.slotId, '作答位', 200),
      question: paperProcessQuestion(row.question, page),
    });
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
    return { ...item, result: 'incorrect' as const, observedLoss: { points: loss.points, kind: loss.kind } };
  });
  return compact({ ...page, items, questions: [...questions.values()] });
}
