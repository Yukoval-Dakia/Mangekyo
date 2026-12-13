import { isJson, type Json } from '@mangekyo/kernel';
import { QUESTION_ID_PATTERN, recordParser, textValue, utcTimestamp } from '../../views/validation.ts';

export const isRubricVersion = (value: unknown): value is string => typeof value === 'string' && /^rubric-v[1-9][0-9]{0,3}$/.test(value);
export const maxQuestions = 100;
export const assessmentVerdicts = ['correct', 'partial', 'incorrect', 'pending'] as const;
export const feedbackResults = [...assessmentVerdicts, 'unanswered', 'self-check'] as const;
export const record = recordParser(() => new Error('试卷记录格式无效。'));
export const text = (value: unknown, label: string, limit: number, preserveWhitespace = false): string =>
  textValue(value, reason => new Error(reason === 'type' ? `${label}必须是文字。` : `${label}长度无效。`), { limit, preserveWhitespace, trimBeforeStorage: !preserveWhitespace });
export const optionalText = (value: unknown, label: string, limit: number): string | null =>
  value == null || (typeof value === 'string' && !value.trim()) ? null : text(value, label, limit);
export const timestamp = (value: unknown, label: string): string => utcTimestamp(value, () => new Error(`${label}格式无效。`), true);
export const isRawAnswer = (value: unknown): value is string | readonly Json[] | null =>
  value === null || typeof value === 'string' || (Array.isArray(value) && isJson(value));
export const isQuestionId = (value: unknown): value is string => typeof value === 'string' && QUESTION_ID_PATTERN.test(value);
