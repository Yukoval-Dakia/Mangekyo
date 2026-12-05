import { factId } from '@mangekyo/kernel';
import { captureObject, captureText } from './parse.ts';
import { paperInteger } from './paper-anchor.ts';
import { neutralPaperChoices, type PaperChoice, type PaperProcessPage } from './paper-process.ts';

const choiceIdPattern = /^[0-9a-f]{64}\.\d{1,16}\.\d{1,6}$/;

function choice(value: unknown): PaperChoice {
  if (value !== 'first' && value !== 'second' && value !== 'insufficient-evidence')
    throw new Error('纸面读法无效。');
  return value;
}

export function paperRunReview(value: unknown) {
  const row = captureObject(value);
  const choices: Record<string, PaperChoice> = {};
  for (const [key, answer] of Object.entries(captureObject(row.choices ?? {}))) {
    if (!choiceIdPattern.test(key)) throw new Error('纸面读法位置无效。');
    choices[key] = choice(answer);
  }
  const { tailReason } = row;
  if (tailReason !== undefined && tailReason !== 'no_time' && tailReason !== 'calculation')
    throw new Error('卷尾记录无效。');
  const examAt = row.examAt;
  if (examAt !== undefined && (typeof examAt !== 'number' || !Number.isSafeInteger(examAt) || examAt <= 0 || examAt > 8.64e15))
    throw new Error('考试时间无效。');
  return { realExam: row.realExam === true, choices,
    ...(examAt === undefined ? {} : { examAt }),
    ...(tailReason === undefined ? {} : { tailReason } satisfies { tailReason: 'no_time' | 'calculation' }),
  };
}

export const recordPaperProcessReview = 'capture.recordPaperProcessReview';
export const recordIntakePaperReview = 'capture.recordIntakePaperReview';

export function intakePaperReviewInput(value: unknown) {
  const row = captureObject(value);
  return { intakeId: factId(captureText(row.intakeId, '交入记录标识', 26)), review: paperRunReview(row.review),
    revision: paperInteger(row.revision, 1, Number.MAX_SAFE_INTEGER, '交入版本') };
}

export function checkPaperReview(view: {
  readonly pages: readonly { readonly process: PaperProcessPage }[];
  readonly expected: readonly number[];
  readonly complete: boolean;
}, review: ReturnType<typeof paperRunReview>) {
  const choices = new Set(view.pages.flatMap(page => neutralPaperChoices(page.process).map(choice => choice.id)));
  if (Object.keys(review.choices).some(id => !choices.has(id))) throw new Error('读法见证已改变。');
  if (!review.tailReason) return;
  const seen = view.pages.flatMap(({ process }) => process.items ?? []);
  const tail = view.expected.slice(-2);
  if (!review.realExam || !view.complete || tail.length < 2 || tail.some(index =>
    !seen.some(item => item.index === index) || seen.some(item => item.index === index && item.result !== 'blank')))
    throw new Error('这一卷没有可核对的卷尾连续空白。');
}

export function paperProcessReviewInput(value: unknown) {
  const row = captureObject(value);
  const issuanceId = factId(captureText(row.issuanceId, '发卷标识', 26));
  const runId = row.runId === undefined ? undefined : factId(captureText(row.runId, '作答标识', 26));
  return { issuanceId, ...(runId === undefined ? {} : { runId }) };
}
