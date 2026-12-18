import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { DAY_MS, arr, rec } from '@mangekyo/module-learner/views/mastery';
import { trySync } from '../core/read-support.ts';

const privatePresets = new Set(['save_only', 'turn_only', 'ephemeral_24h']);
const personalDistress = [
  /情绪低谷|情绪失控|崩溃|抑郁|绝望|撑不住|活不下去|不想活|自残|自杀|恐慌|焦虑发作|羞耻|哭了|大哭|哭个不停|彻夜未眠|厌学/u,
  /不想见人|不敢跟别人说|喘不过气|很难受|心里很累|觉得自己(?:没用|没救)|情绪(?:很差|很糟)|害怕回家|被(?:打骂|霸凌|欺负)/u,
  /家庭压力|父母压力|亲子冲突|家里.{0,10}(?:施压|压力|逼|吵|闹)|考前.{0,12}(?:失眠|焦虑|紧张|害怕|喘不过气)/u,
  /(?:爸妈|父母|家长|妈妈|爸爸|母亲|父亲).{0,18}(?:施压|逼|骂|责备|吵架|失望|不允许|要求.{0,8}(?:分|名|考))/u,
  /\b(?:burn(?:ed|t) out|depress(?:ed|ion)|panic attack|breakdown|self[- ]harm|suicid\w*|family pressure|parental pressure)\b/iu,
];
const affectKinds = new Set(['state', 'emotion', 'affect', 'distress', 'crisis', 'vulnerability', 'emotional_state']);
const isoDate = /\b\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?(?!\d)/g;
const ulid = /\b[0-7][0-9A-HJKMNP-TV-Z]{25}(?:@v\d+)?\b/gi;
const factNamespace = /\b(?:activity|capture|companion|content|learner|plan|predict)\.[a-z][a-z\d_.-]*\b/gi;
const storageNames = /\b(?:learner_error_crystallization|fact_revs|fact_rows|memory_assertion|mistake_crystal|study_turn)\b/gi;
const recordFields = /\b(?:evidence_refs|sourceRefs|accessEpoch|createdTick|recordedTick|valid_until|factType|factId)\s*[:=]?/g;

export const recallText = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export function permitsCompanionRecall(type: string, value: unknown, purpose: readonly string[], text = ''): boolean {
  const data = rec(value);
  if (type === 'companion.carePause' || data.turnOnly === true) return false;
  if ([data.ttl, data.valid_until, data.expiresAt].some(value => value != null)) return false;
  if ([data.purposePreset, data.privacyProfile, data.privacyScope, data.retention, ...purpose].some(value =>
    typeof value === 'string' && (privatePresets.has(value.replaceAll('-', '_')) || value.startsWith('turn-only:')),
  )) return false;
  if ([data.kind, data.category, data.sensitivity, data.emotionalWeight].some(value =>
    typeof value === 'string' && (affectKinds.has(value) || value === 'high'),
  )) return false;
  const excerpts = arr(data.evidence_refs).map(ref => rec(ref).excerpt);
  const answers = type === 'activity.workbookAttempt' ? Object.values(rec(data.answers)) : [];
  const notes = arr(data.feedback).map(entry => rec(entry).note);
  const fields = [text, data.answer, data.text, data.quote, data.rule, data.summary, data.reason, ...excerpts, ...answers, ...notes];
  return !fields.some(value => personalDistress.some(pattern => pattern.test(recallText(value))));
}

// A topical word cannot make an ordinary chat a learning record. A quotation
// from an opted-in page discussion still needs the same live object and basis.
export function studyRecollection(value: unknown) {
  const turn = trySync(() => studyTurn(value));
  if (!turn?.answer?.trim() || turn.turnOnly || turn.attachment || turn.classroom || turn.textbookAsk) return;
  if (turn.caseId === 'companion') {
    if (turn.allowBackgroundUnderstanding && turn.currentObject) {
      return { text: turn.answer, object: turn.currentObject, sessionId: turn.sessionId };
    }
  } else if ((turn.caseId === 'independent' || turn.caseId === 'workedExample') && !turn.currentObject) {
    return { text: turn.answer };
  }
  return;
}

export const permitsRecallFact = (fact: { type: string; value: unknown; purpose: readonly string[] }) =>
  permitsCompanionRecall(fact.type, fact.value, fact.purpose);

export function workbookRecallItemId(value: unknown, itemId?: string): string | undefined {
  if (typeof itemId === 'string' && itemId) return itemId;
  const feedback = arr(rec(value).feedback).map(rec);
  const hit = feedback.find(row => row.result === 'incorrect' || row.result === 'partial')?.questionId;
  return typeof hit === 'string' && hit ? hit : undefined;
}

export function workbookRecallExcerpt(value: unknown, itemId?: string): string {
  const data = rec(value);
  const item = workbookRecallItemId(data, itemId);
  if (!item) return '';
  const answer = rec(data.answers)[item];
  const question = arr(rec(data.paper).questions).map(rec).find(question => question.id === item);
  return recallText(question?.prompt) || (typeof answer === 'number' ? String(answer) : recallText(answer));
}

export function recallDate(value: unknown): string | number | undefined {
  const data = rec(value);
  if (typeof data.submittedAtMs === 'number' && Number.isFinite(data.submittedAtMs)) return data.submittedAtMs;
  return [data.occurredAt, data.submittedAt, data.createdAt, data.recordedAt].find(v =>
    typeof v === 'string' && Number.isFinite(Date.parse(v)),
  ) as string | undefined;
}

export function cleanRecallExcerpt(text: string): string {
  if (/^\s*(?:\{\s*"|\[\s*(?:\{|"))/.test(text)) return '';
  return text.replace(/\[\[cite:[^\]]*\]\]/g, '').replace(ulid, '那条记录')
    .replace(factNamespace, '学习记录').replace(storageNames, '学习记录').replace(recordFields, '').trim();
}

export function createRecallTimeHorizon(nowMs: number, timeZone: string) {
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const today = Date.parse(date.format(nowMs));
  const months = (ms: number) => {
    const d = new Date(ms);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  };
  const horizon = (value: string | number): string => {
    const at = typeof value === 'string' ? Date.parse(value) : value;
    if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) return '先前';
    const day = typeof value === 'string' && value.length === 10 ? at : Date.parse(date.format(at));
    const days = (today - day) / DAY_MS;
    if (days < 0) return '之后';
    if (days === 0) return '今天';
    if (days < 7) return '前几天';
    if (days < 11) return '约一周前';
    if (days < 18) return '约两周前';
    if (days < 25) return '约三周前';
    if (months(today) - months(day) === 1) return '上个月';
    if (days < 32) return '几周前';
    if (days >= 366) return '一年多前';
    if (days >= 330) return '约一年前';
    return '几个月前';
  };
  return Object.assign((input: string) => cleanRecallExcerpt(input).replace(isoDate, horizon), { occurred: horizon });
}

export function conversationOrigin(
  current: { sessionId?: string; turnId?: string } | undefined, turns: readonly { id: string; sessionId: unknown }[],
) {
  if (!current?.sessionId) return;
  if (turns.some(t => t.id === current.turnId)) return '本轮提及';
  if (turns.some(t => t.sessionId === current.sessionId)) return '当前会话';
  if (turns.some(t => typeof t.sessionId === 'string' && t.sessionId)) return '历史会话';
  return undefined;
}
