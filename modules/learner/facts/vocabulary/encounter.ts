import { vocabStudyKey, type ObjectiveMemorizeSignal, type VocabEncounter } from '../../views/vocab-encounter.ts';
import { record, text } from './fields.ts';

const bad = (label: string): never => { throw new Error(`${label}无效。`); };
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], label: string): T =>
  allowed.includes(value as T) ? (value as T) : bad(label);
const langOf = (value: unknown): 'en' | 'zh' => oneOf(value, ['en', 'zh'] as const, '词条语言');
const dayOf = (value: unknown): string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value
    ? value
    : bad('记忆日期');
const stamped = (value: unknown, label: string): string => (typeof value === 'string' && value.length <= 40 ? value : bad(label));
const DRIP_ID_RE = /^drip:[A-Za-z0-9:_-]{3,190}$/;
function objectiveMemorizeSignal(input: unknown): ObjectiveMemorizeSignal {
  const value = record(input, '记忆信号');
  const latency = value.latencyMs;
  if (typeof latency !== 'number' || !Number.isFinite(latency) || latency < 0) throw bad('作答时长');
  return {
    outcome: oneOf(value.outcome, ['correct', 'incorrect', 'revealed'] as const, '作答结果'),
    hintUsed: value.hintUsed === true, latencyMs: Math.min(30_000, Math.round(latency)),
    taskMode: oneOf(value.taskMode, ['recognize', 'cloze', 'shadow', 'transfer', 'recall'] as const, '任务形态'),
    sourceOrigin: oneOf(value.sourceOrigin, ['personal', 'imported'] as const, '词条来源'),
  };
}
export function vocabEncounter(input: unknown): VocabEncounter {
  const value = record(input, '记忆记录');
  const lang = langOf(value.lang);
  const { deckId, conceptId, dripId } = value;
  if (deckId !== undefined && (typeof deckId !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(deckId))) bad('词书标识');
  const cleanConcept = conceptId === undefined ? undefined : text(conceptId, '概念标识', 120);
  if (dripId !== undefined && (typeof dripId !== 'string' || !DRIP_ID_RE.test(dripId))) bad('错因微卡标识');
  const { opportunity, requestId } = value;
  if (opportunity !== undefined && (typeof opportunity !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(opportunity)))
    bad('复习机会标识');
  const cleanRequest = typeof requestId === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(requestId)
    ? requestId : undefined;
  return {
    key: vocabStudyKey(lang, text(value.key, '记忆词头', 400)),
    lang,
    ...(typeof deckId === 'string' ? { deckId } : {}),
    ...(cleanConcept ? { conceptId: cleanConcept } : {}),
    ...(typeof dripId === 'string' ? { dripId } : {}),
    ...(typeof opportunity === 'string' ? { opportunity } : {}),
    ...(cleanRequest ? { requestId: cleanRequest } : {}),
    signal: objectiveMemorizeSignal(value.signal), day: dayOf(value.day), createdAt: stamped(value.createdAt, '记录时间'),
  };
}
