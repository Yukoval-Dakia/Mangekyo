import { defineFact } from '@mangekyo/kernel';
import { ridingPracticeType } from '../views/practice.ts';
import { textValue } from '../views/validation.ts';
import { quantity, record, resultOf } from './practice/riding.ts';

const text = (value: unknown): string => textValue(value, () => new Error('练习记录缺少文字字段。'), { preserveWhitespace: true, storable: false });

function practiceSubmission(value: unknown) {
  const { paper: saved, feedback: entries } = record(value);
  const { version, title, questions } = record(saved);
  if (!Array.isArray(questions) || !questions.length || !Array.isArray(entries) || entries.length !== questions.length) {
    throw new Error('练习归档与题目不匹配。');
  }
  const paper = {
    version: text(version), title: text(title),
    questions: questions.map((entry: unknown) => {
      const { id, prompt, unit } = record(entry);
      return { id: text(id), prompt: text(prompt), unit: text(unit) };
    }),
  };
  const feedback = entries.map((entry: unknown, index) => {
    const row = record(entry);
    const questionId = text(row.questionId);
    const answer = row.answer === null ? null : quantity(row.answer);
    const expected = quantity(row.expected);
    const result = resultOf(answer, expected);
    if (questionId !== paper.questions[index]?.id || row.result !== result) throw new Error('练习反馈与题目不匹配。');
    return { questionId, answer, expected, result, explanation: text(row.explanation) };
  });
  return { paper, feedback };
}

export default defineFact({ type: ridingPracticeType, schema: { parse: practiceSubmission } });
