import type { ConclusionTier, FactId } from '@mangekyo/kernel';
import { parseEnum } from '@mangekyo/module-activity/views/validation';
import { compact } from '@mangekyo/module-content/views/parse';
import {
  parsePlanningPreferenceSignals, type PlanningPreferenceSignals,
} from '@mangekyo/module-learner/views/understanding';
import { claimEvidence, claimExpiry, claimId, ClaimInputError, claimRecord, claimRef, claimText } from '../../views/claim-witness.ts';

export const stateClaimTtlMs = 86_400_000;
const CONCLUSION_TIERS: readonly ConclusionTier[] = ['explicit', 'deductive', 'inductive', 'contradiction'];
const CLAIM_SENSITIVITIES = ['none', 'low', 'normal', 'learning', 'medium', 'high', 'unknown'] as const;
const CLAIM_EMOTIONAL_WEIGHTS = ['none', 'low', 'neutral', 'medium', 'high', 'unknown'] as const;

function refusalTargetIds(input: unknown): readonly FactId[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || !input.length || input.length > 32) {
    throw new ClaimInputError('拒绝对象标识须为 1–32 条有效 ID。');
  }
  const ids = input.map(claimId);
  if (new Set(ids).size !== ids.length) throw new ClaimInputError('拒绝对象标识不能重复。');
  return ids;
}

function refusalBoundary(input: unknown) {
  const f = claimRecord(input);
  const goal = claimText(f.goal, 200).trim();
  const intent_key = claimText(f.intent_key, 160).trim();
  const c = claimRecord(f.reopen_condition);
  const target_ids = refusalTargetIds(f.target_ids);
  if (Object.keys(f).some(k => !['goal', 'intent_key', 'reopen_condition', 'target_ids'].includes(k))) {
    throw new ClaimInputError('拒绝边界含未知字段。');
  }
  const targets = target_ids ? { target_ids } : {};
  if (c.kind === 'learner_request' && Object.keys(c).length === 1) {
    return { goal, intent_key, reopen_condition: { kind: 'learner_request' as const }, ...targets };
  }
  if (c.kind === 'at' && Object.keys(c).length === 2) {
    const at = claimExpiry(c.at);
    if (at) return { goal, intent_key, reopen_condition: { kind: 'at' as const, at }, ...targets };
  }
  throw new ClaimInputError('请指定由本人重新提出，或明确开放时间。');
}

function claimPlanningSignals(input: unknown): PlanningPreferenceSignals | undefined {
  if (input === undefined) return undefined;
  try {
    return parsePlanningPreferenceSignals(input);
  } catch (error) {
    throw new ClaimInputError(error instanceof Error ? error.message : '计划偏好信号无效。');
  }
}

function claimScope(input: unknown) {
  const { kind, object, basis, anchor } = claimRecord(input);
  if (kind === 'general' || kind === 'unknown') return { kind } as const;
  if (kind !== 'object' || !Array.isArray(basis) || !basis.length || basis.length > 48) throw new ClaimInputError('学习对象范围缺少依据。');
  const objectId = claimId(object);
  const witnesses = basis.map(claimRef);
  if (!witnesses.some(ref => ref.id === objectId)) throw new ClaimInputError('缺少当前学习对象版本。');
  const scope = { kind, object: objectId, basis: witnesses } as const;
  if (anchor === undefined) return scope;
  const row = claimRecord(anchor);
  return { ...scope, anchor: { paperId: claimId(row.paperId), itemId: claimText(row.itemId, 120) } };
}

function claimSourceIds(ids: unknown) {
  if (!Array.isArray(ids) || !ids.length || !ids.every((s): s is string => typeof s === 'string' && !!s.trim())) return undefined;
  return [...new Set(ids)];
}

function claimContext(v: Record<string, unknown>) {
  if (v.version !== undefined && v.version !== 1) throw new ClaimInputError('记忆版本无效。');
  const action = parseEnum(v.action, ['remember', 'correct', 'forget'], () => new ClaimInputError('记忆操作无效。'));
  const category = parseEnum(v.category, ['preference', 'claim', 'state', 'refusal'], () => new ClaimInputError('记忆类别无效。'));
  const origin = parseEnum(v.origin, ['turn', 'learner'], () => new ClaimInputError('记忆来源无效。'));
  const supersedes = v.supersedes === null ? null : claimRef(v.supersedes);
  if (Boolean(supersedes) !== (action !== 'remember')) throw new ClaimInputError('更正或遗忘须引用前驱。');
  const requiredQuotes = origin === 'turn' ? 1 : 0;
  if (!Array.isArray(v.evidence_refs) || v.evidence_refs.length !== requiredQuotes) throw new ClaimInputError('每项须绑定本轮实际原话。');
  if (v.authority !== undefined && v.authority !== 'directive') throw new ClaimInputError('主权规则只接受 directive。');
  if (category === 'refusal' ? !v.authority : v.refusal !== undefined) throw new ClaimInputError('拒绝须作为主权规则保存。');
  if (v.signals !== undefined && (!v.authority || category !== 'preference')) {
    throw new ClaimInputError('计划偏好信号仅用于主权偏好规则。');
  }
  const refusal = category === 'refusal' ? refusalBoundary(v.refusal) : undefined;
  const signals = category === 'preference' ? claimPlanningSignals(v.signals) : undefined;
  const managed_at = origin === 'learner' && action !== 'remember' ? claimExpiry(v.managed_at) : null;
  const sticky = typeof v.sticky === 'boolean' ? v.sticky : origin === 'learner' || action !== 'remember';
  const conclusion_tier = CONCLUSION_TIERS.find(tier => tier === v.conclusion_tier);
  const source_ids = claimSourceIds(v.source_ids);
  const sensitivity = v.sensitivity === undefined
    ? undefined
    : parseEnum(v.sensitivity, CLAIM_SENSITIVITIES, () => new ClaimInputError('记忆敏感度无效。'));
  const emotionalWeight = v.emotionalWeight === undefined
    ? undefined
    : parseEnum(v.emotionalWeight, CLAIM_EMOTIONAL_WEIGHTS, () => new ClaimInputError('记忆情绪权重无效。'));
  const common = compact({
    authority: v.authority, refusal, signals, version: 1, category, origin, scope: claimScope(v.scope),
    evidence_refs: v.evidence_refs.map(claimEvidence), supersedes, sticky,
    conclusion_tier, source_ids, sensitivity, emotionalWeight, managed_at: managed_at ?? undefined,
  } as const);
  return { action, common };
}

export function parseStructuredClaim(v: Record<string, unknown>) {
  const { action, common } = claimContext(v);
  if (action === 'forget') return { ...common, action, text: null, valid_until: null } as const;
  const { category, authority, origin, managed_at } = common;
  const valid_until = claimExpiry(v.valid_until);
  if (category === 'state') {
    if (!valid_until) throw new ClaimInputError('短期状态必须提供明确有效期（<= 24 小时）。');
    if (Date.parse(valid_until) - (managed_at ? Date.parse(managed_at) : Date.now()) > stateClaimTtlMs + 60_000) {
      throw new ClaimInputError('短期状态有效期不能超过 24 小时，禁止泄漏进长期记忆。');
    }
  }
  const inputText = claimText(v.text, 600);
  const anchored = common.scope.kind === 'object' && 'anchor' in common.scope && origin === 'learner' && action === 'remember';
  const savedAt = anchored ? claimExpiry(v.savedAt ?? null) : null;
  const excerpt = common.evidence_refs[0]?.excerpt;
  const text = anchored || (authority && inputText === excerpt) ? inputText : inputText.trim();
  if (authority && origin === 'turn' && text.trim() !== excerpt?.trim()) throw new ClaimInputError('主权规则须保留学习者本轮逐字原话。');
  if (authority && category !== 'state' && valid_until !== null) throw new ClaimInputError('只有短期状态可设置有效期。限时拒绝请填写重新开放条件。');
  return { ...common, action, text, valid_until, ...(savedAt ? { savedAt } : {}) } as const;
}

const legacyRef = (input: unknown) => {
  try { return claimRef(input); } catch (e) { if (e instanceof ClaimInputError) return null; throw e; }
};

export function claimValue(input: unknown) {
  const value = claimRecord(input);
  if (value.version !== undefined && value.version !== 0) return parseStructuredClaim(value);
  return {
    version: 0 as const,
    quote: claimText(value.quote, 4000),
    source: legacyRef(value.source),
    supersedes: legacyRef(value.supersedes),
  };
}
