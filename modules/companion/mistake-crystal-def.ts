import { factId, type FactId, type Revision, type Tick } from '@mangekyo/kernel';

/** Rebuildable misconception rule distilled from at least three independently graded attempts; never a second truth store. */
export const mistakeCrystalType = 'companion.mistakeCrystal';
export const publishMistakeCrystalCommand = 'companion.publishMistakeCrystal';
export const CRYSTAL_RULE_CHARS = 90;
export const CRYSTAL_MIN_SOURCES = 3;

export type CrystalSourceRef = { readonly id: FactId; readonly rev: Revision; readonly accessEpoch: Tick; readonly itemId: string };
export type MistakeCrystal = {
  readonly conceptId: FactId;
  readonly patternKey: string;
  readonly rule: string;
  readonly sourceRefs: readonly CrystalSourceRef[];
  readonly supersedes: Revision | null;
  readonly withdrawn?: 'learner' | 'revoked';
};

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}格式无效。`);
  return value as Record<string, unknown>;
};
const idOf = (value: unknown, label: string): FactId => {
  if (typeof value !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) throw new Error(`${label}无效。`);
  return factId(value);
};
const revision = (value: unknown, label: string): Revision => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(`${label}无效。`);
  return value as Revision;
};
const tick = (value: unknown): Tick => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error('错因规律来源代次无效。');
  return value as Tick;
};

export function crystalSourceRefs(value: unknown): readonly CrystalSourceRef[] {
  if (!Array.isArray(value) || value.length < CRYSTAL_MIN_SOURCES || value.length > 12) throw new Error('错因规律须绑定三至十二条原始作答。');
  const refs = value.map(item => {
    const ref = record(item, '错因规律来源');
    // Normalized storage omits direction (always support); the write path carries it explicitly.
    if (typeof ref.itemId !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(ref.itemId) || (ref.direction !== undefined && ref.direction !== 'support'))
      throw new Error('错因规律来源须指向支持它的作答题位。');
    return { id: idOf(ref.id, '错因规律来源'), rev: revision(ref.rev, '错因规律来源版本'), accessEpoch: tick(ref.accessEpoch), itemId: ref.itemId };
  });
  if (new Set(refs.map(ref => ref.id)).size < CRYSTAL_MIN_SOURCES) throw new Error('错因规律至少需要三次不同作答。');
  return refs;
}

export function patternKeyOf(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '').slice(0, 120);
}

export function mistakeCrystal(value: unknown): MistakeCrystal {
  const input = record(value, '错因规律');
  if (Object.keys(input).some(key => !['conceptId', 'patternKey', 'rule', 'sourceRefs', 'supersedes', 'withdrawn'].includes(key)))
    throw new Error('错因规律含未知字段。');
  const withdrawn = input.withdrawn === undefined ? undefined : input.withdrawn === 'learner' || input.withdrawn === 'revoked' ? input.withdrawn : undefined;
  if (input.withdrawn !== undefined && withdrawn === undefined) throw new Error('错因规律退库状态无效。');
  const rule = typeof input.rule === 'string' ? ruleText(input.rule) : '';
  if (typeof input.patternKey !== 'string' || !input.patternKey || input.patternKey.length > 120) throw new Error('错因规律模式键无效。');
  if (withdrawn === 'revoked') {
    if (rule !== '' || (input.sourceRefs !== undefined && (!Array.isArray(input.sourceRefs) || input.sourceRefs.length)))
      throw new Error('因来源撤权退库的错因规律不得保留正文。');
    return { conceptId: idOf(input.conceptId, '概念'), patternKey: input.patternKey, rule: '', sourceRefs: [], supersedes: null, withdrawn };
  }
  if (!rule.trim()) throw new Error('错因规律缺少正文。');
  return {
    conceptId: idOf(input.conceptId, '概念'), patternKey: input.patternKey, rule,
    sourceRefs: crystalSourceRefs(input.sourceRefs),
    supersedes: input.supersedes == null ? null : revision(input.supersedes, '错因规律前序版本'),
    ...(withdrawn ? { withdrawn } : {}),
  };
}

function ruleText(value: string) {
  const text = value.trim();
  if ([...text].length > CRYSTAL_RULE_CHARS || !text.isWellFormed() || text.includes('\0')) throw new Error('错因规律须不超过 90 字。');
  return text;
}

export function crystalInput(value: unknown) {
  const input = record(value, '错因规律写入');
  const id = idOf(input.id, '错因规律');
  if (input.action === 'publish') {
    const data = mistakeCrystal(input.data);
    if (data.withdrawn) throw new Error('不能以退库状态发布错因规律。');
    return { action: 'publish' as const, id, data, expectedRev: input.expectedRev === undefined ? undefined : revision(input.expectedRev, '错因规律版本') };
  }
  if (input.action === 'withdraw') {
    if (input.by !== 'learner' && input.by !== 'revoked') throw new Error('错因规律退库方式无效。');
    return { action: 'withdraw' as const, id, by: input.by, expectedRev: revision(input.expectedRev, '错因规律版本') };
  }
  if (input.action === 'restore') return { action: 'restore' as const, id, expectedRev: revision(input.expectedRev, '错因规律版本'), priorRev: revision(input.priorRev, '错因规律前序版本') };
  throw new Error('错因规律操作无效。');
}

