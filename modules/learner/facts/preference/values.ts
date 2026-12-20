import { parsePlanningPreferenceSignals, type PlanningPreferenceSignals } from '../../views/understanding.ts';

const textLimit = 4000;
const tagLimit = 40;
const scopeLimit = 240;
const scopeKeys = ['subject', 'activity', 'context'] as const;

export type PreferenceScope = {
  readonly subject?: string;
  readonly activity?: string;
  readonly context?: string;
};

export type LearnerPreference = {
  readonly text: string;
  readonly tags: readonly string[];
  readonly scope: PreferenceScope;
  readonly signals?: PlanningPreferenceSignals;
};

export function preferenceRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('偏好格式无效。');
  return input as Record<string, unknown>;
}

function storable(value: string): boolean {
  return value.isWellFormed() && !value.includes('\0');
}

function optionalText(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > scopeLimit || !storable(value)) {
    throw new Error(`偏好范围${key}无效。`);
  }
  return value.trim();
}

function preferenceScope(input: unknown): PreferenceScope {
  if (input === undefined || input === null) return {};
  const value = preferenceRecord(input);
  for (const key of Object.keys(value)) {
    if (!(scopeKeys as readonly string[]).includes(key)) {
      throw new Error('偏好范围只支持学科、活动或本人自定语境。');
    }
  }
  const scope: { subject?: string; activity?: string; context?: string } = {};
  for (const key of scopeKeys) {
    const parsed = optionalText(value, key);
    if (parsed !== undefined) scope[key] = parsed;
  }
  return scope;
}

export function learnerPreference(input: unknown): LearnerPreference {
  const value = preferenceRecord(input);
  const text = value.text;
  if (typeof text !== 'string' || !text.trim() || text.length > textLimit || !storable(text)) {
    throw new Error('偏好内容无效。');
  }
  const signals = parsePlanningPreferenceSignals(value.signals);
  const rawTags = value.tags;
  if (rawTags === undefined) {
    return { text: text.trim(), tags: [], scope: preferenceScope(value.scope), ...(signals ? { signals } : {}) };
  }
  if (!Array.isArray(rawTags) || rawTags.length > 20) throw new Error('偏好标签无效。');
  const tags = rawTags.map((tag) => {
    if (typeof tag !== 'string' || !tag.trim() || tag.length > tagLimit || !storable(tag)) {
      throw new Error('偏好标签无效。');
    }
    return tag.trim();
  });
  if (new Set(tags).size !== tags.length) throw new Error('偏好标签不能重复。');
  return { text: text.trim(), tags, scope: preferenceScope(value.scope), ...(signals ? { signals } : {}) };
}
