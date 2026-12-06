import { factId } from '@mangekyo/kernel';
import { captureInt, captureObject, captureText } from './parse.ts';
import { neutralPaperChoices, type PaperChoice, type PaperProcessPage } from './paper-process.ts';

export const recordPaperProcessReview = 'capture.recordPaperProcessReview';
export const recordIntakePaperReview = 'capture.recordIntakePaperReview';

const choiceIdPattern = /^[0-9a-f]{64}\.\d{1,16}\.\d{1,6}$/;

export function paperRunReview(value: unknown) {
  const row = captureObject(value);
  const choices: Record<string, PaperChoice> = {};
  for (const [key, answer] of Object.entries(captureObject(row.choices ?? {}))) {
    if (!choiceIdPattern.test(key)) throw new Error('纸面读法位置无效。');
    if (answer !== 'first' && answer !== 'second' && answer !== 'insufficient-evidence') throw new Error('纸面读法无效。');
    choices[key] = answer;
  }
  const { tailReason: rawTailReason, examAt } = row;
  if (rawTailReason !== undefined && rawTailReason !== 'no_time' && rawTailReason !== 'calculation') throw new Error('卷尾记录无效。');
  const tailReason: 'no_time' | 'calculation' | undefined = rawTailReason;
  const parsedExamAt = examAt === undefined ? undefined : captureInt(examAt, 1, 8.64e15, '考试时间');
  return {
    realExam: row.realExam === true, choices,
    ...(parsedExamAt === undefined ? {} : { examAt: parsedExamAt }),
    ...(tailReason === undefined ? {} : { tailReason }),
  };
}

export function intakePaperReviewInput(value: unknown) {
  const row = captureObject(value);
  return {
    intakeId: factId(captureText(row.intakeId, '交入记录标识', 26)),
    review: paperRunReview(row.review),
    revision: captureInt(row.revision, 1, Number.MAX_SAFE_INTEGER, '交入版本'),
  };
}

export function checkPaperReview(
  view: { readonly pages: readonly { readonly process: PaperProcessPage }[]; readonly expected: readonly number[]; readonly complete: boolean },
  review: ReturnType<typeof paperRunReview>,
) {
  const choices = new Set(view.pages.flatMap(page => neutralPaperChoices(page.process).map(c => c.id)));
  if (Object.keys(review.choices).some(id => !choices.has(id))) throw new Error('读法见证已改变。');
  if (!review.tailReason) return;
  const seen = view.pages.flatMap(({ process }) => process.items ?? []);
  const tail = view.expected.slice(-2);
  if (!review.realExam || !view.complete || tail.length < 2 ||
      tail.some(index => !seen.some(item => item.index === index) || seen.some(item => item.index === index && item.result !== 'blank'))) {
    throw new Error('这一卷没有可核对的卷尾连续空白。');
  }
}

export function paperProcessReviewInput(value: unknown) {
  const row = captureObject(value);
  const runId = row.runId === undefined ? undefined : factId(captureText(row.runId, '作答标识', 26));
  return { issuanceId: factId(captureText(row.issuanceId, '发卷标识', 26)), ...(runId === undefined ? {} : { runId }) };
}
