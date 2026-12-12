import { factId, type CommandContext, type ConclusionTier, type FactId, type FactSnapshot, type FactWrite, type Revision, type Tick } from '@mangekyo/kernel';
import { parseEnum } from '@mangekyo/module-activity/views/validation';
import { compact } from '@mangekyo/module-content/views/parse';
import { isUlidToken } from './recall-budget.ts';

export const claimType = 'companion.claim';
export const manageClaimCommand = 'companion.manageMemory';
export const undoClaimCommand = 'companion.undoMemory';
export const STATE_CLAIM_MAX_TTL_MS = 86_400_000;
export class ClaimInputError extends Error {}

const CONCLUSION_TIERS: readonly ConclusionTier[] = ['explicit', 'deductive', 'inductive', 'contradiction'];

export function claimRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ClaimInputError('需要一个记录对象。');
  return value as Record<string, unknown>;
}

export function claimId(value: unknown): FactId {
  if (!isUlidToken(value)) throw new ClaimInputError('记忆引用无效。');
  return factId(value);
}

export function claimRef(value: unknown) {
  const { id, rev, accessEpoch } = claimRecord(value);
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 || rev > 2_147_483_647 ||
      typeof accessEpoch !== 'string' || !/^(0|[1-9][0-9]*)$/.test(accessEpoch)) {
    throw new ClaimInputError('缺少版本与用途见证。');
  }
  return { id: claimId(id), rev: rev as Revision, accessEpoch: accessEpoch as Tick };
}
export type ClaimRef = ReturnType<typeof claimRef>;

export function claimText(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || !value.isWellFormed() || value.includes('\0')) {
    throw new ClaimInputError('文字为空或超出长度限制。');
  }
  return value;
}

export function claimExpiry(value: unknown) {
  if (value == null) return null;
  const date = typeof value === 'string' ? new Date(value) : new Date(NaN);
  if (typeof value !== 'string' || value.length !== 24 || !Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    throw new ClaimInputError('有效期须为完整 UTC 时间。');
  }
  return value;
}

function refusalBoundary(input: unknown) {
  const f = claimRecord(input);
  const goal = claimText(f.goal, 200).trim();
  const intent_key = claimText(f.intent_key, 160).trim();
  const c = claimRecord(f.reopen_condition);
  if (Object.keys(f).some(k => k !== 'goal' && k !== 'intent_key' && k !== 'reopen_condition')) throw new ClaimInputError('拒绝边界含未知字段。');
  if (c.kind === 'learner_request' && Object.keys(c).length === 1) return { goal, intent_key, reopen_condition: { kind: 'learner_request' as const } };
  if (c.kind === 'at' && Object.keys(c).length === 2) {
    const at = claimExpiry(c.at);
    if (at) return { goal, intent_key, reopen_condition: { kind: 'at' as const, at } };
  }
  throw new ClaimInputError('请指定由本人重新提出，或明确开放时间。');
}

function claimScope(input: unknown) {
  const { kind, object, basis } = claimRecord(input);
  if (kind === 'general' || kind === 'unknown') return { kind } as const;
  if (kind !== 'object' || !Array.isArray(basis) || !basis.length || basis.length > 48) throw new ClaimInputError('学习对象范围缺少依据。');
  const objectId = claimId(object);
  const witnesses = basis.map(claimRef);
  if (!witnesses.some(ref => ref.id === objectId)) throw new ClaimInputError('缺少当前学习对象版本。');
  return { kind, object: objectId, basis: witnesses } as const;
}
export type ClaimScope = ReturnType<typeof claimScope>;

export function claimEvidence(input: unknown) {
  const value = claimRecord(input);
  if (typeof value.start !== 'number' || !Number.isSafeInteger(value.start) || value.start < 0 || value.start > 4000) {
    throw new ClaimInputError('原话位置无效。');
  }
  return { ...claimRef(value), start: value.start, excerpt: claimText(value.excerpt, 600) };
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
  const refusal = category === 'refusal' ? refusalBoundary(v.refusal) : undefined;
  const managed_at = origin === 'learner' && action !== 'remember' ? claimExpiry(v.managed_at) : null;
  const sticky = typeof v.sticky === 'boolean' ? v.sticky : origin === 'learner' || action !== 'remember';
  const conclusion_tier = CONCLUSION_TIERS.find(tier => tier === v.conclusion_tier);
  const source_ids = claimSourceIds(v.source_ids);
  const common = compact({
    authority: v.authority, refusal, version: 1, category, origin, scope: claimScope(v.scope),
    evidence_refs: v.evidence_refs.map(claimEvidence), supersedes, sticky,
    conclusion_tier, source_ids, managed_at: managed_at ?? undefined,
  } as const);
  return { action, common };
}

export function structuredClaim(input: unknown) {
  const v = claimRecord(input);
  const { action, common } = claimContext(v);
  if (action === 'forget') return { ...common, action, text: null, valid_until: null } as const;
  const { category, authority, origin, managed_at } = common;
  const valid_until = claimExpiry(v.valid_until);
  if (category === 'state') {
    if (!valid_until) throw new ClaimInputError('短期状态必须提供明确有效期（<= 24 小时）。');
    if (Date.parse(valid_until) - (managed_at ? Date.parse(managed_at) : Date.now()) > STATE_CLAIM_MAX_TTL_MS + 60_000) {
      throw new ClaimInputError('短期状态有效期不能超过 24 小时，禁止泄漏进长期记忆。');
    }
  }
  const inputText = claimText(v.text, 600);
  const excerpt = common.evidence_refs[0]?.excerpt;
  const text = authority && inputText === excerpt ? inputText : inputText.trim();
  if (authority && origin === 'turn' && text.trim() !== excerpt?.trim()) throw new ClaimInputError('主权规则须保留学习者本轮逐字原话。');
  if (authority && category !== 'state' && valid_until !== null) throw new ClaimInputError('只有短期状态可设置有效期。限时拒绝请填写重新开放条件。');
  return { ...common, action, text, valid_until } as const;
}

const legacyRef = (input: unknown) => {
  try { return claimRef(input); } catch (e) { if (e instanceof ClaimInputError) return null; throw e; }
};

export function claimValue(input: unknown) {
  const value = claimRecord(input);
  if (value.version !== undefined && value.version !== 0) return structuredClaim(value);
  return { version: 0 as const, quote: claimText(value.quote, 4000), source: legacyRef(value.source), supersedes: legacyRef(value.supersedes) };
}

export function editableTurnDirective(value: unknown, kind: unknown) {
  const data = structuredClaim(value);
  if (data.sticky) throw new ClaimInputError('请在「我 → 记忆」确认更正或撤回这条规则。');
  if (data.authority !== 'directive' || data.action === 'forget' || (kind !== undefined && kind !== data.category)) {
    throw new ClaimInputError('请选择同类、仍生效的主权规则。');
  }
  return data;
}

export function requirePreservedObjectScope(previous: ClaimScope, next: ClaimScope) {
  if (previous.kind !== 'object') return;
  if (next.kind !== 'object' || next.object !== previous.object || next.basis.length !== previous.basis.length ||
      previous.basis.some(({ id, rev, accessEpoch }, idx) => {
        const ref = next.basis[idx];
        return ref?.id !== id || ref.rev !== rev || ref.accessEpoch !== accessEpoch;
      })) {
    throw new ClaimInputError('对象记忆须保留原学习对象范围和版本依据。');
  }
}

export function claimInput(input: unknown) {
  const { entries } = claimRecord(input);
  if (!Array.isArray(entries) || !entries.length || entries.length > 12) throw new ClaimInputError('每轮可保存 1–12 项记忆。');
  const parsed = entries.map(entry => {
    const { id, data } = claimRecord(entry);
    const value = structuredClaim(data);
    if (value.origin !== 'turn') throw new ClaimInputError('仅接受对话证据。');
    return { id: claimId(id), data: value };
  });
  if (new Set(parsed.map(e => e.data.evidence_refs[0]!.id)).size !== 1) throw new ClaimInputError('一次记忆命令只能引用一个回合。');
  const predecessors = parsed.flatMap(e => e.data.supersedes ? [e.data.supersedes.id] : []);
  if (new Set(predecessors).size !== predecessors.length) throw new ClaimInputError('同轮只能变更该记忆一次。');
  return parsed;
}

export async function readClaimPredecessor(ctx: CommandContext, expected: ClaimRef) {
  const target = await ctx.read.fact(expected.id, { mode: 'following' });
  if (target.type !== claimType || target.ref.rev !== expected.rev || target.accessEpoch !== expected.accessEpoch) {
    throw new ClaimInputError('目标记忆的版本或用途已变更。');
  }
  return target;
}

export function turnClaimWitness(fact: FactSnapshot) {
  const floor = fact.equivalentSince;
  const rev = floor?.purpose === 'teaching' ? floor.rev : fact.ref.rev;
  return { rev, accessEpoch: String(BigInt(fact.accessEpoch) - BigInt(fact.ref.rev - rev)) };
}

export function matchesClaimEvidence(fact: FactSnapshot, ref: ClaimRef, excerpt: string, start: number) {
  if (fact.type !== 'activity.studyTurn' || fact.ref.id !== ref.id) return false;
  const revisions = fact.ref.rev - ref.rev;
  const floor = fact.equivalentSince;
  if (revisions < 0 || (revisions > 0 && (floor?.purpose !== 'teaching' || ref.rev < floor.rev)) ||
      BigInt(fact.accessEpoch) - BigInt(ref.accessEpoch) !== BigInt(revisions)) return false;
  if (!fact.value || typeof fact.value !== 'object' || Array.isArray(fact.value)) return false;
  const { answer, caseId, memoryVersion, workspaceRevision } = claimRecord(fact.value);
  return caseId === 'companion' && typeof answer === 'string' && memoryVersion === 1 &&
    typeof workspaceRevision === 'string' && answer.slice(start, start + excerpt.length) === excerpt;
}

const allowsTeaching = (fact: FactSnapshot) => fact.purpose.includes('teaching') || fact.purpose.includes('all');

export async function writeTurnClaims(ctx: CommandContext, entries: ReturnType<typeof claimInput>): Promise<readonly FactWrite[]> {
  const writes: FactWrite[] = [];
  for (const { id, data } of entries) {
    if (data.authority !== 'directive') throw new ClaimInputError('对话记忆仅接受主权规则 directive。');
    const ev = data.evidence_refs[0]!;
    const source = await ctx.read.fact(ev.id, { mode: 'following' });
    if (!allowsTeaching(source) || !matchesClaimEvidence(source, ev, ev.excerpt, ev.start)) throw new ClaimInputError('本轮教学用途或原话已变化。');
    if (data.supersedes) {
      const target = await readClaimPredecessor(ctx, data.supersedes);
      if (!allowsTeaching(target)) throw new ClaimInputError('目标记忆不允许教学用途。');
      requirePreservedObjectScope(editableTurnDirective(target.value, data.category).scope, data.scope);
    }
    if (data.scope.kind === 'object') {
      for (const ref of data.scope.basis) {
        const obj = await ctx.read.fact(ref.id, { mode: 'following' });
        if (!allowsTeaching(obj) || obj.ref.rev !== ref.rev || obj.accessEpoch !== ref.accessEpoch) throw new ClaimInputError('学习对象范围已变化。');
      }
    }
    writes.push({ kind: 'create', id, factType: claimType, data, purpose: ['storage', 'teaching'] });
  }
  return writes;
}
