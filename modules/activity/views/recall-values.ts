import { derivationId, factId } from '@mangekyo/kernel';
import type { HelpRef } from './help-exposure-values.ts';
import { factIdParser, isTick, positiveRevision, recordParser, textValue } from './validation.ts';

export const recallIssuanceType = 'activity.recallIssuance';
export const recallSubmissionType = 'activity.recallSubmission';
export const issueRecallCommand = 'activity.issueRecall';
export const submitRecallCommand = 'activity.submitRecall';
export const recallResponseId = 'answer';

const record = recordParser(() => new Error('回忆题记录格式无效。'));
const id = factIdParser(() => new Error('回忆题缺少标识。'));
export const recallText = (value: unknown, limit: number): string => textValue(value, () => new Error('回忆题文本无效。'), { limit, preserveWhitespace: true });
const ref = (value: unknown): HelpRef => {
  const row = record(value);
  return { id: id(row.id), rev: positiveRevision(row.rev, () => new Error('回忆题引用版本无效。')) };
};

export function recallIssuance(value: unknown) {
  const { turn, version, materials, items } = record(value);
  if (!Array.isArray(materials) || materials.length > 2 || !Array.isArray(items) || items.length < 2 || items.length > 4 || typeof version !== 'string') throw new Error('回忆题发放记录无效。');
  const questions = items.map((item: unknown) => {
    const row = record(item);
    return { itemId: id(row.itemId), prompt: recallText(row.prompt, 500), answer: recallText(row.answer, 600), ...(row.rubric === undefined ? {} : { rubric: recallText(row.rubric, 2000) }) };
  });
  if (new Set(questions.map(q => q.itemId)).size !== questions.length) throw new Error('回忆题题项重复。');
  return {
    turn: ref(turn), version: derivationId(version),
    materials: materials.map((material: unknown) => {
      const row = record(material);
      if (!isTick(row.accessEpoch)) throw new Error('回忆题授权见证无效。');
      return { ref: ref(row.ref), accessEpoch: row.accessEpoch };
    }),
    items: questions,
  };
}

export function recallSubmission(value: unknown) {
  const { issuance, itemId, responseId, answer, observation } = record(value);
  if (responseId !== recallResponseId || (observation !== 'complete' && observation !== 'unknown')) throw new Error('回忆题作答位或观测状态无效。');
  return { issuance: ref(issuance), itemId: id(itemId), responseId, answer: recallText(answer, 4000), observation };
}
