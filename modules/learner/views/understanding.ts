import type { FactId, Revision, Tick } from '@mangekyo/kernel';
import { learnerPreference, type PreferenceScope } from '../facts/preference/values.ts';

const preferredFormats = ['audio', 'reading', 'practice'] as const;
const signalKeys = [
  'preferredFormat', 'preferRoam', 'eveningCutoffHour', 'optimalStopMinutes', 'restWeekdays',
] as const;

export type PreferredLearningFormat = (typeof preferredFormats)[number];
export type PlanningPreferenceSignals = Readonly<{
  preferredFormat?: PreferredLearningFormat;
  preferRoam?: boolean;
  eveningCutoffHour?: number;
  optimalStopMinutes?: number;
  restWeekdays?: readonly number[];
}>;

export function parsePlanningPreferenceSignals(input: unknown): PlanningPreferenceSignals | undefined {
  if (input === undefined || input === null) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('偏好格式无效。');
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!(signalKeys as readonly string[]).includes(key)) {
      throw new Error('偏好结构信号包含未知字段。');
    }
  }
  const out: {
    preferredFormat?: PreferredLearningFormat;
    preferRoam?: boolean;
    eveningCutoffHour?: number;
    optimalStopMinutes?: number;
    restWeekdays?: readonly number[];
  } = {};
  if (raw.preferredFormat !== undefined) {
    if (typeof raw.preferredFormat !== 'string' ||
        !(preferredFormats as readonly string[]).includes(raw.preferredFormat)) {
      throw new Error('学习形式偏好无效。');
    }
    out.preferredFormat = raw.preferredFormat as PreferredLearningFormat;
  }
  if (raw.preferRoam !== undefined) {
    if (typeof raw.preferRoam !== 'boolean') throw new Error('漫游偏好必须为布尔值。');
    out.preferRoam = raw.preferRoam;
  }
  if (raw.eveningCutoffHour !== undefined) {
    const h = raw.eveningCutoffHour;
    if (typeof h !== 'number' || !Number.isSafeInteger(h) || h < 18 || h > 23) {
      throw new Error('晚间截止小时须为 18 到 23 的整数。');
    }
    out.eveningCutoffHour = h;
  }
  if (raw.optimalStopMinutes !== undefined) {
    const m = raw.optimalStopMinutes;
    if (typeof m !== 'number' || !Number.isSafeInteger(m) || m < 15 || m > 120) {
      throw new Error('止损分钟须为 15 到 120 的整数。');
    }
    out.optimalStopMinutes = m;
  }
  if (raw.restWeekdays !== undefined) {
    if (!Array.isArray(raw.restWeekdays) || raw.restWeekdays.length > 7) {
      throw new Error('休息日列表无效。');
    }
    const days: number[] = [];
    for (const d of raw.restWeekdays) {
      if (typeof d !== 'number' || !Number.isSafeInteger(d) || d < 0 || d > 6) {
        throw new Error('休息日须为 0 到 6 的整数。');
      }
      days.push(d);
    }
    const unique = [...new Set(days)].sort((a, b) => a - b);
    if (unique.length !== days.length) throw new Error('休息日不能重复。');
    if (unique.length) out.restWeekdays = unique;
  }
  return Object.keys(out).length ? out : undefined;
}

export const textbookDogEarActivity = 'textbook-dog-ear';
export const learnerPreferenceType = 'learner.preference';
export const declarePreferenceCommand = 'learner.declarePreference';
export const revisePreferenceCommand = 'learner.revisePreference';
export const retractPreferenceCommand = 'learner.retractPreference';
export const setPreferencePurposesCommand = 'learner.setPreferencePurposes';
export const storagePurpose = 'storage';

export type UnderstandingKind = 'preference' | 'claim' | 'state' | 'observation' | 'misconception' | 'playbook';
export type UnderstandingRef = { id: FactId; rev: Revision; accessEpoch: Tick };
export type Understanding<Scope, Evidence> = {
  kind: UnderstandingKind;
  text: string;
  scope: Scope;
  ttl: string | null;
  evidence_refs: readonly Evidence[];
  sticky: boolean;
};

export function isOnboardingMemo(value: unknown): boolean {
  return !!value && typeof value === 'object' && 'tags' in value && Array.isArray(value.tags) &&
    value.tags.includes('onboarding');
}

export function preferenceUnderstanding(value: unknown): Understanding<PreferenceScope, never> {
  const parsed = learnerPreference(value);
  return { kind: 'preference', text: parsed.text, scope: parsed.scope, ttl: null, evidence_refs: [], sticky: !isOnboardingMemo(parsed) };
}
