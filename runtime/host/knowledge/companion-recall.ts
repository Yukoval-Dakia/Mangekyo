import { listLiveFactRows, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { isOnboardingMemo } from '@mangekyo/module-learner/views/understanding';
import { DAY_MS, arr, rec } from '@mangekyo/module-learner/views/mastery';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { purposeAllows, trySync } from '../core/read-support.ts';

const blockedPurposeTokens = new Set([
  'save_only', 'turn_only', 'ephemeral_24h', 'curiosity', 'private', 'restricted',
]);
const allowedPurposePresets = new Set(['learning']);
const allowedPrivacyProfiles = new Set(['standard']);
const allowedPrivacyScopes = new Set(['learning', 'standard']);
const allowedRetentions = new Set(['retained', 'standard', 'learning']);
const safeSensitivities = new Set(['none', 'low', 'normal', 'learning']);
const safeEmotionalWeights = new Set(['none', 'low', 'neutral']);
const affectKinds = new Set([
  'state', 'emotion', 'affect', 'distress', 'crisis', 'vulnerability',
  'emotional_state', 'mental_health', 'personal_distress', 'private', 'sensitive', 'unknown',
]);
const denyBooleanKeys = [
  'turnOnly', 'turn_only', 'ephemeral', 'private', 'sensitive', 'restricted', 'crisis', 'isCrisis', 'is_crisis',
  'blindDrop', 'blind_drop', 'withdrawn', 'deleted', 'erased', 'held', 'excludeFromRecall', 'exclude_from_recall',
] as const;
const recallEligiblePurposes = new Set(['teaching', 'background-research']);
const isoDate = /\b\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?(?!\d)/g;
const ulid = /\b[0-7][0-9A-HJKMNP-TV-Z]{25}(?:@v\d+)?\b/gi;
const factNamespace = /\b(?:activity|capture|companion|content|learner|plan|predict)\.[a-z][a-z\d_.-]*\b/gi;
const storageNames = /\b(?:learner_error_crystallization|fact_revs|fact_rows|memory_assertion|mistake_crystal|study_turn)\b/gi;
const recordFields = /\b(?:evidence_refs|sourceRefs|accessEpoch|createdTick|recordedTick|valid_until|factType|factId)\s*[:=]?/g;

export type CompanionRecallOptions = {
  readonly allowShortTermState?: boolean;
  readonly requiredPurposes?: readonly string[];
  readonly allowCitedTurnSource?: boolean;
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const normalizeToken = (value: string) => value.trim().toLowerCase().replaceAll('-', '_');

function hasAllowedToken(value: unknown, allowlist: ReadonlySet<string>): boolean {
  return typeof value === 'string' && allowlist.has(normalizeToken(value));
}

const hasSafeSensitivity = (record: Record<string, unknown>): boolean =>
  hasAllowedToken(record.sensitivity, safeSensitivities);

function hasStructuredTurnBasis(value: Record<string, unknown>): boolean {
  const turn = trySync(() => studyTurn(value));
  if (!turn) return false;
  if (turn.caseId === 'independent' || turn.caseId === 'workedExample') return true;
  if (turn.classroom || turn.textbookAsk) return true;
  return turn.allowBackgroundUnderstanding === true && Boolean(turn.currentObject || hasSafeSensitivity(value));
}

function hasStructuredClaimBasis(value: Record<string, unknown>): boolean {
  const safe = hasSafeSensitivity(value);
  if (value.version !== 1) return safe;
  const scope = isPlainRecord(value.scope) ? value.scope : undefined;
  if (scope?.kind === 'unknown' && value.category !== 'refusal' && !safe) return false;
  return value.authority === 'directive' || scope?.kind === 'object' || safe;
}

function hasStructuredAssertionBasis(value: Record<string, unknown>): boolean {
  if (hasSafeSensitivity(value)) return true;
  const scope = isPlainRecord(value.scope) ? value.scope : undefined;
  if (scope?.kind === 'unknown') return false;
  if (typeof scope?.object === 'string' && scope.object.trim().length > 0) return true;
  return [value.evidence_refs, value.evidence, value.links, value.sourceRefs, value.source_ids]
    .some(list => Array.isArray(list) && list.length > 0);
}

export function collectCitedEvidenceIds(value: unknown): string[] {
  if (!isPlainRecord(value)) return [];
  const ids = new Set<string>();
  const addRef = (entry: unknown) => {
    if (isPlainRecord(entry) && typeof entry.id === 'string' && entry.id.trim()) ids.add(entry.id);
  };
  for (const list of [value.evidence_refs, value.evidence, value.sourceRefs, value.sources]) {
    for (const entry of arr(list)) addRef(entry);
  }
  const reflection = isPlainRecord(value.reflection) ? value.reflection : undefined;
  for (const entry of arr(reflection?.evidence_refs)) addRef(entry);
  addRef(value.source);
  const belief = isPlainRecord(value.belief) ? value.belief : undefined;
  if (typeof belief?.turn === 'string' && belief.turn.trim()) ids.add(belief.turn);
  return [...ids];
}

function presentDisallowed(record: Record<string, unknown>, keys: readonly string[], allowlist: ReadonlySet<string>) {
  return keys.some(key => Object.hasOwn(record, key) && record[key] !== undefined &&
    !hasAllowedToken(record[key], allowlist));
}

function hasRestrictedMetadata(record: Record<string, unknown>, allowShortTermState: boolean): boolean {
  if (denyBooleanKeys.some(key => record[key] === true)) return true;
  if (record.recallable === false || record.allowRecall === false || record.allow_recall === false) return true;
  if ([record.carePause, record.care_pause].some(v => v !== undefined && v !== false && v !== null)) return true;
  if (!allowShortTermState &&
      [record.ttl, record.valid_until, record.expiresAt, record.expires_at].some(value => value != null)) {
    return true;
  }
  if (presentDisallowed(record, ['purposePreset', 'purpose_preset'], allowedPurposePresets)) return true;
  if (presentDisallowed(record, ['privacyProfile', 'privacy_profile'], allowedPrivacyProfiles)) return true;
  if (presentDisallowed(record, ['privacyScope', 'privacy_scope'], allowedPrivacyScopes)) return true;
  if (presentDisallowed(record, ['retentionPolicy', 'retention_policy'], new Set(['retained']))) return true;
  if (Object.hasOwn(record, 'retention') && record.retention !== undefined &&
      typeof record.retention === 'string' && !hasAllowedToken(record.retention, allowedRetentions)) return true;
  if (presentDisallowed(record, ['sensitivity'], safeSensitivities)) return true;
  for (const key of ['emotionalWeight', 'emotional_weight'] as const) {
    if (Object.hasOwn(record, key) && record[key] !== undefined &&
        record[key] !== 0 && !hasAllowedToken(record[key], safeEmotionalWeights)) return true;
  }
  for (const field of [record.kind, record.category, record.classification]) {
    if (typeof field !== 'string') continue;
    const token = normalizeToken(field);
    if (token === 'state' && allowShortTermState) continue;
    if (affectKinds.has(token)) return true;
  }
  return false;
}

export const recallText = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export function carePauseRowActive(data: unknown, nowMs: number): boolean {
  const raw = isPlainRecord(data) ? data : {};
  if (raw.active === false) return false;
  if (typeof raw.resumedAt === 'string' && raw.resumedAt.trim().length > 0) return false;
  const until = typeof raw.expiresAt === 'string'
    ? raw.expiresAt
    : typeof raw.valid_until === 'string'
      ? raw.valid_until
      : typeof raw.ttl === 'string' ? raw.ttl : undefined;
  if (until !== undefined) {
    const parsed = Date.parse(until);
    if (Number.isFinite(parsed) && parsed <= nowMs) return false;
  }
  return true;
}

export async function isRecallCarePaused(tx: ReadTransaction, nowMs = Date.now()): Promise<boolean> {
  if ((await readCarePauseStatus(tx, nowMs)).active) return true;
  const rows = await listLiveFactRows(tx, { types: ['companion.carePause'], limit: 8 });
  return rows.some(row => carePauseRowActive(row.data, nowMs));
}

export function permitsCompanionRecall(
  type: string,
  value: unknown,
  purpose: readonly string[],
  options: CompanionRecallOptions = {},
): boolean {
  if (typeof type !== 'string' || !type.trim() || type === 'companion.carePause') return false;
  if (!isPlainRecord(value) || !Array.isArray(purpose) || purpose.length === 0) return false;
  if (isCuriosityIsolated({ type, purpose, value })) return false;
  if (type === 'learner.preference' && isOnboardingMemo(value)) return false;
  for (const entry of purpose) {
    if (typeof entry !== 'string' || !entry.trim()) return false;
    const token = normalizeToken(entry);
    if (blockedPurposeTokens.has(token) || token.startsWith('turn_only:')) return false;
  }
  const required = (options.requiredPurposes ?? ['teaching']).filter(p => recallEligiblePurposes.has(p));
  if (!required.length || !required.some(req => purposeAllows(purpose, req))) return false;
  const allowShortTermState = options.allowShortTermState === true;
  if (hasRestrictedMetadata(value, allowShortTermState)) return false;
  if (type === 'activity.studyTurn') {
    const attachment = isPlainRecord(value.attachment) ? value.attachment : undefined;
    const selection = attachment && isPlainRecord(attachment.selection) ? attachment.selection : undefined;
    const inquiry = attachment && isPlainRecord(attachment.inquiry) ? attachment.inquiry : undefined;
    if (attachment?.exploration === true || selection?.once === true || inquiry?.scope === 'selection-only') {
      return false;
    }
    if (!options.allowCitedTurnSource && !hasStructuredTurnBasis(value)) return false;
  }
  if (type === 'companion.claim' && !hasStructuredClaimBasis(value)) return false;
  if (type === 'companion.memoryAssertion' && !hasStructuredAssertionBasis(value)) return false;
  for (const nested of [value.governance, value.metadata, value.meta, value.classification]) {
    if (isPlainRecord(nested) && hasRestrictedMetadata(nested, false)) return false;
  }
  for (const entry of [
    ...arr(value.evidence_refs), ...arr(value.evidence), ...arr(value.sourceRefs),
    ...arr(value.sources), ...arr(value.feedback),
  ]) {
    if (isPlainRecord(entry) && hasRestrictedMetadata(entry, false)) return false;
  }
  return true;
}

// A topical word cannot make an ordinary chat a learning record. A quotation
// from an opted-in page discussion still needs the same live object and basis.
export function studyRecollection(value: unknown) {
  if (!isPlainRecord(value) || hasRestrictedMetadata(value, false)) return;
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

export const permitsRecallFact = (
  fact: { type: string; value: unknown; purpose: readonly string[] },
  options?: CompanionRecallOptions,
) => permitsCompanionRecall(fact.type, fact.value, fact.purpose, options);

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
