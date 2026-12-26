import turnFact from '@mangekyo/module-activity/facts/turn';
import type { StudyObjectWitness } from '@mangekyo/module-activity/views/current-object';
import type { FactId, FactSnapshot, Json, ReadContext, ToolError } from '@mangekyo/kernel';
import { stateClaimTtlMs } from '../facts/memory/claim.ts';
import { activityEvidence } from './activity-evidence.ts';
import {
  claimExpiry, claimId, ClaimConfirmationRequired, ClaimInputError, claimText, claimType,
  claimValue, requirePreservedObjectScope, structuredClaim, type ClaimRef, type SteerLocation,
} from './claim.ts';
import { memoryAssertionType, type memoryAssertion } from './memory-assertion.ts';
import {
  citationExcerpt, extractedUnderstanding, memoryReviewDeriverVersion, opensCitation, reviewMemoryEvidence,
  claimUnderstanding, reviewUnderstanding, understandingCitation, understandingPresentation, workbookUnderstanding,
  type ActivityCitation, type ExtractedUnderstanding,
} from './understanding.ts';

export const saveBeliefCommand = 'companion.saveBelief';
export const undoHypothesisCommand = 'companion.undoHypothesis';
export const archiveHypothesisCommand = 'companion.archiveStaleHypothesis';

export async function inactiveHypothesis(read: Pick<ReadContext, 'fact'>, fact: FactSnapshot, now: number) {
  if (fact.type !== memoryAssertionType || fact.ref.rev !== 1) return;
  const data = extractedUnderstanding(fact.value);
  if (!data.belief || data.sticky || data.belief.forgotten || data.conclusion_tier === 'explicit') return;
  // 最新证据的加入会产生新的假设头。只按这一版的对话时间核定静默期。
  const turn = await read.fact(data.belief.turn, { mode: 'following' });
  if (turn.type !== turnFact.type) return;
  const { submittedAtMs, turnOnly } = turnFact.schema.parse(turn.value);
  if (turnOnly || !submittedAtMs || now - submittedAtMs <= 21 * 86_400_000) return;
  return { ...data, belief: data.belief };
}

export const objectiveBeliefEvidence = (fact: FactSnapshot) =>
  fact.type === 'activity.workbookAttempt' || fact.type === 'activity.retentionPosttestSubmission' ? activityEvidence(fact) : undefined;

export function matchesBeliefEvidence(fact: FactSnapshot, citation: ActivityCitation) {
  const evidence = objectiveBeliefEvidence(fact);
  return evidence && opensCitation({ ...evidence, ref: { ...fact.ref, accessEpoch: fact.accessEpoch } }, citation);
}

export const beliefToolFailure = (tool: string, message: string): ToolError => ({
  ok: false, code: 'invalid_args', message: [...message].slice(0, 60).join(''), next: { tool: 'find_tools', args: { query: tool } },
});

export function beliefFields(args: Record<string, unknown>, fields: string[]) {
  if (Object.keys(args).some(key => !['category', 'action', ...fields].includes(key))) throw new ClaimInputError('使用工具声明中的字段。');
}

export function hypothesisRequest(args: Record<string, unknown>, currentObject: string | undefined, opened: (ref: ActivityCitation) => boolean) {
  const { action, scope, evidence_refs } = args;
  beliefFields(args, action === 'forget' ? ['supersedes', 'quote_excerpt'] : action === 'update' ? ['supersedes', 'evidence_refs', 'text'] : ['text', 'scope', 'evidence_refs']);
  if (action === 'remember' && scope !== 'general' && (scope !== 'current_object' || !currentObject)) {
    throw new ClaimInputError('假设须使用明确通用或本轮对象范围。');
  }
  if (action === 'forget') return [];
  if (!Array.isArray(evidence_refs) || !evidence_refs.length || evidence_refs.length > 6) throw new ClaimInputError('假设须引用 1–6 条实际打开的作答片段。');
  const refs = evidence_refs.map(ref => understandingCitation(ref));
  if (refs.some(ref => !opened(ref))) throw new ClaimInputError('假设须引用本轮实际打开的原始作答片段。');
  if (action === 'remember' && !refs.some(ref => ref.direction === 'support')) throw new ClaimInputError('新假设须有支持证据。');
  return refs;
}

export const hypothesisStatus = (data: ExtractedUnderstanding) =>
  data.evidence_refs.some(ref => ref.direction === 'contradict') ? ('disputed' as const) : ('tentative' as const);

export function quoteFromTurn(
  answer: string, excerptValue: unknown, steers: readonly { text: string; steer: SteerLocation }[] = [],
) {
  const excerpt = claimText(excerptValue, 600);
  const start = answer.indexOf(excerpt);
  if (start >= 0) return { excerpt, start };
  for (const { text, steer } of steers) {
    const offset = text.indexOf(excerpt);
    if (offset >= 0) return { excerpt, start: offset, steer };
  }
  throw new ClaimInputError('请逐字引用本轮学习者的实际消息。');
}

export function openedAnswerCitations(
  source: NonNullable<ReturnType<typeof objectiveBeliefEvidence>>,
  ref: Pick<ActivityCitation, 'id' | 'rev' | 'accessEpoch'>, content: string, itemId?: string,
) {
  return source.fragments.flatMap(f => {
    const excerpt = f.text.slice(0, 360).toWellFormed();
    return (!itemId || f.anchor === itemId) && content.includes(excerpt) ? [{ ...ref, anchor: f.anchor, excerpt }] : [];
  });
}

type TurnObject = { id: string; basis: readonly { id: string; rev: number; epoch: string }[] };
type TurnClaim = ReturnType<typeof structuredClaim>;

export function validateDirectiveScope(scope: unknown, hasObject: boolean) {
  if (scope !== undefined && scope !== 'general' && scope !== 'current_object' && scope !== 'unknown') {
    throw new ClaimInputError('范围可为明确通用、当前对象或未知。');
  }
  if (scope === 'current_object' && !hasObject) throw new ClaimInputError('本轮未绑定学习对象，不能使用当前对象范围。');
}

export type TurnLinkGuardOutcome = { readonly decision: 'create' | 'merge' | 'dispute' | 'supersede_win'; readonly targetId?: string; readonly mergedSourceIds?: readonly string[] };

function directiveScope(scope: unknown, object?: TurnObject, previous?: TurnClaim['scope']) {
  if (scope === undefined && previous) return previous;
  if (scope === 'general' || scope === 'unknown') return { kind: scope };
  if (!object) return { kind: 'unknown' };
  if (scope === 'current_object' && previous?.kind === 'object' && previous.object === object.id) return previous;
  return { kind: 'object', object: object.id, basis: object.basis.map(({ id, rev, epoch }) => ({ id, rev, accessEpoch: epoch })) };
}

function linkedSourceIds(sources: readonly string[], guard?: TurnLinkGuardOutcome) {
  const ids = new Set([...sources, ...(guard?.mergedSourceIds ?? [])]);
  if (guard?.targetId) ids.add(guard.targetId);
  return [...ids];
}

export function turnClaimData(args: Record<string, unknown>, input: {
  explicit: boolean; now: string; object?: TurnObject;
  quote: { id: string; rev: number; accessEpoch: string; excerpt: string; start: number; steer?: SteerLocation };
  previous?: TurnClaim; supersedes: ClaimRef | null; linkGuard?: TurnLinkGuardOutcome;
}) {
  const { object, now, quote, previous, supersedes, linkGuard } = input;
  const { action, scope, valid_until: expiry } = args;
  const scopeInput = directiveScope(scope, object, previous?.scope);
  const valid_until = action === 'forget' ? null : expiry === undefined && previous ? previous.valid_until : claimExpiry(expiry);
  if (valid_until && valid_until <= now) throw new ClaimInputError('有效期须晚于当前时刻。');
  if (action === 'remember' && args.kind === undefined) throw new ClaimInputError('新主权规则须指定 kind。');
  const category = args.kind ?? previous?.category ?? 'preference';
  const boundary = ['goal', 'intent_key', 'reopen_condition', 'target_ids'].some(k => Object.hasOwn(args, k));
  if (boundary && category !== 'refusal') throw new ClaimInputError('拒绝边界仅用于 refusal。');
  if (Object.hasOwn(args, 'signals') && category !== 'preference') {
    throw new ClaimInputError('计划偏好信号仅用于 preference。');
  }
  if (args.text !== undefined && args.text !== quote.excerpt) throw new ClaimInputError('主权规则须保留逐字原话。');
  const targetIds = Object.hasOwn(args, 'target_ids') ? args.target_ids : previous?.refusal?.target_ids;
  const refusal = boundary
    ? {
        goal: args.goal, intent_key: args.intent_key, reopen_condition: args.reopen_condition,
        ...(targetIds !== undefined ? { target_ids: targetIds } : {}),
      }
    : previous?.refusal;
  const signals = Object.hasOwn(args, 'signals') ? args.signals : previous?.signals;
  if (category === 'state' && valid_until && Date.parse(valid_until) - Date.parse(now) > stateClaimTtlMs) {
    throw new ClaimInputError('短期状态有效期不能超过 24 小时。');
  }
  const data = structuredClaim({
    action: action === 'update' || (action === 'remember' && supersedes) ? 'correct' : action,
    category, text: quote.excerpt, authority: 'directive', refusal, ...(signals !== undefined ? { signals } : {}),
    origin: 'turn', scope: scopeInput, valid_until, evidence_refs: [quote], supersedes,
    conclusion_tier: linkGuard?.decision === 'dispute' ? 'contradiction' : 'explicit',
    source_ids: linkedSourceIds([quote.id], linkGuard),
  });
  if (previous) requirePreservedObjectScope(previous.scope, data.scope);
  return data;
}

export function turnHypothesisData(args: Record<string, unknown>, input: {
  turn: string; object?: { id: string; basis: StudyObjectWitness[] }; refs: readonly ActivityCitation[]; undoToken: string;
  previous?: ExtractedUnderstanding; supersedes: ClaimRef | null; linkGuard?: TurnLinkGuardOutcome;
}) {
  const { turn, object, refs, undoToken, previous, supersedes, linkGuard } = input;
  const objectBasis = previous ? previous.belief?.objectBasis : args.scope === 'current_object' ? object?.basis : undefined;
  const refsAll = [...(previous?.evidence_refs ?? []), ...refs];
  const isDispute = linkGuard?.decision === 'dispute' || refsAll.some(r => r.direction === 'contradict');
  const data = extractedUnderstanding({
    version: 2, kind: 'observation', ttl: null, sticky: false,
    text: previous?.text ?? args.text,
    scope: previous?.scope ?? (args.scope === 'general' ? { kind: 'general' } : { kind: 'object', object: object?.id }),
    evidence_refs: refsAll,
    conclusion_tier: isDispute ? 'contradiction' : 'deductive',
    ...(isDispute ? { cognitive_state: 'disputed' as const } : {}),
    source_ids: linkedSourceIds(refsAll.map(r => r.id), linkGuard),
    undo_token: undoToken,
    belief: { turn, forgotten: args.action === 'forget', supersedes, ...(objectBasis && { objectBasis }) },
  });
  return { ...data, belief: data.belief! };
}

export async function originalHypothesisObject(read: ReadContext, data: ExtractedUnderstanding) {
  if (data.scope.kind !== 'object') return;
  const objectId = data.scope.object;
  const seen = new Set<string>();
  let prior = data;
  while (prior.belief?.supersedes) {
    const ref = prior.belief.supersedes;
    if (seen.has(ref.id)) return;
    seen.add(ref.id);
    const fact = await read.fact(ref.id, { mode: 'pinned', rev: ref.rev });
    if (fact.type !== memoryAssertionType || fact.accessEpoch !== ref.accessEpoch) return;
    prior = extractedUnderstanding(fact.value);
    if (prior.scope.kind !== 'object' || prior.scope.object !== objectId) return;
  }
  if (!prior.belief) return;
  const turn = await read.fact(prior.belief.turn, { mode: 'pinned', rev: 1 as ClaimRef['rev'] });
  if (turn.type !== turnFact.type) return;
  const object = turnFact.schema.parse(turn.value).currentObject;
  return object?.id === objectId ? object : undefined;
}

export function checkedHypothesis(value: unknown, text: unknown) {
  const data = extractedUnderstanding(value);
  if (data.sticky) throw new ClaimConfirmationRequired();
  if (!data.belief || data.belief.forgotten || (text !== undefined && text !== data.text)) {
    throw new ClaimInputError('核验只能追加证据，原假设文字保持不变。');
  }
  return data;
}

export function claimRecallValue(fact: FactSnapshot, claim: ReturnType<typeof claimValue>, tick: string, excerpt: string, explicit: boolean) {
  const legacy = claim.version === 0;
  const u = claimUnderstanding(claim);
  return {
    id: fact.ref.id, rev: fact.ref.rev, text: legacy ? null : claim.text,
    ...(explicit && u.sticky && { edit: 'learner_only' }),
    ...(!legacy && claim.authority && { authority: claim.authority, ...(explicit && { category: claim.authority }), ...(claim.refusal && { refusal: claim.refusal }) }),
    quote_excerpt: excerpt, kind: legacy ? 'legacy' : claim.category,
    scope: legacy ? { kind: 'unknown' } : claim.scope.kind === 'object' ? { kind: 'object', id: claim.scope.object } : claim.scope,
    valid_until: legacy ? null : claim.valid_until, recordedTick: tick, ttl: u.ttl, sticky: u.sticky, evidence_refs: u.evidence_refs,
  };
}

export function managedUnderstanding(id: FactId, data: ExtractedUnderstanding, sources: Parameters<typeof reviewUnderstanding>[2]) {
  const evidenceState = sources.length === data.evidence_refs.length ? 'current' : 'unavailable';
  const pub = data.belief ? { ...data, belief: { turn: data.belief.turn, supersedes: data.belief.supersedes, forgotten: data.belief.forgotten } } : data;
  return {
    evidenceState,
    ...(data.evidence_refs.some(ref => ref.span) ? { status: data.sticky ? 'learner-corrected' : 'tentative' } : {}),
    understanding: evidenceState === 'current' && !data.belief?.forgotten
      ? {
        ...pub, kind: understandingPresentation(data, sources),
        ...(data.belief ? { category: 'hypothesis', status: hypothesisStatus(data) } : {}),
        review: reviewUnderstanding(id, data, sources),
        evidence_refs: data.evidence_refs.map((ref, idx) => ({ ...ref, excerpt: citationExcerpt(sources[idx]!, ref) })),
      }
      : { ...pub, text: null, scope: null, evidence_refs: [] },
  };
}

export const memoryReceipt = (id: string, rev: number, action: TurnClaim['action'], undo_token: string) => ({
  id, rev, title: action === 'forget' ? '已忘掉记忆' : action === 'correct' ? '已更新记忆' : '已记住',
  memory: { status: 'saved' as const, action, undo_token },
});

export const beliefReceiptAction = ({ belief }: ReturnType<typeof turnHypothesisData>): TurnClaim['action'] =>
  belief.forgotten ? 'forget' : belief.supersedes ? 'correct' : 'remember';

export function recallClaimEvidence(claim: ReturnType<typeof claimValue>) {
  return claim.version === 0
    ? { legacy: true, evidence: claim.source, excerpt: claim.quote, start: 0 }
    : { legacy: false, evidence: claim.evidence_refs[0], excerpt: claim.evidence_refs[0]?.excerpt, start: claim.evidence_refs[0]?.start ?? 0 };
}

export function workbookRecallValue(
  fact: FactSnapshot, memory: ReturnType<typeof memoryAssertion>,
  originals: readonly { fact: FactSnapshot; ref: Json; content: Json; submittedAt: string; gradingVersion: string }[],
  provenance: readonly { fact_id: string; author: string; tick: string }[],
) {
  const { id } = fact.ref;
  const u = workbookUnderstanding(memory);
  const evidence = originals.flatMap((item, i) => {
    const origin = provenance.find(row => row.fact_id === item.fact.ref.id);
    if (origin?.author !== 'learner') return [];
    return [{
      eventId: item.fact.ref.id, assertionId: id, scope: memory.scope,
      witness: { factId: item.fact.ref.id, revision: item.fact.ref.rev, accessEpoch: item.fact.accessEpoch, sourceVersion: `${item.fact.type}/${item.gradingVersion}`, authorRole: 'learner' as const },
      occurredAt: item.submittedAt, recordedAt: 'unknown', help: { exposed: 'unknown' as const, order: 'unknown' as const }, direction: memory.evidence[i]!.direction,
    }];
  });
  if (evidence.length !== originals.length) return;
  const review = reviewMemoryEvidence({ requestId: id, assertion: { id, text: memory.text, scope: memory.scope }, evidence });
  if (review.kind !== 'value') return;
  const { assertion, outcome, findings, nextEvidence } = review.value;
  return {
    id, rev: fact.ref.rev, kind: u.kind, ttl: u.ttl, sticky: u.sticky, evidence_refs: u.evidence_refs,
    method: memoryReviewDeriverVersion, assertion, outcome, findings, nextEvidence: [...nextEvidence],
    sources: review.value.sources.map(source => {
      const item = originals.find(o => o.fact.ref.id === source.eventId)!;
      return { ...source, recordedTick: provenance.find(r => r.fact_id === source.eventId)!.tick, sourceRef: item.ref, content: item.content };
    }),
  };
}

export function turnMemoryAction(name: string, args: Record<string, unknown>, _explicit: boolean, count: number) {
  if (name !== 'save_belief') throw new ClaimInputError('旧版 save_memory 已退役，请使用 save_belief。');
  const { action, category } = args;
  if (action !== 'remember' && action !== 'update' && action !== 'forget') throw new ClaimInputError('记忆操作无效。');
  if (category !== 'directive' && category !== 'hypothesis') throw new ClaimInputError('category 须为 directive 或 hypothesis。');
  if (count >= 12) throw new ClaimInputError('每轮最多保存 12 项 Belief。');
  if (category !== 'hypothesis') {
    beliefFields(args, [
      'text', 'scope', 'valid_until', 'quote_excerpt', 'supersedes', 'kind',
      'goal', 'intent_key', 'reopen_condition', 'target_ids', 'signals',
    ]);
  }
  return { action, hypothesis: category === 'hypothesis' };
}

export function memoryRetrieveQuery(args: Record<string, unknown>) {
  if (Object.keys(args).some(key => key !== 'query')) throw new ClaimInputError('检索只接受可选的原文字词。');
  return args.query === undefined ? undefined : claimText(args.query, 120).trim();
}

export class ClaimLookupRequired extends ClaimInputError {
  constructor() {
    super('先通过 read_context 的 management 读取本轮可修改的条目，再用该条目的 id。');
  }
}

export function directiveTarget<Witness extends { id: string; type: string }>(
  args: Record<string, unknown>, candidates: ReadonlyMap<string, Witness>, staged: ReadonlySet<string>,
) {
  if (args.supersedes === undefined) {
    if (args.action !== 'remember') throw new ClaimLookupRequired();
    return;
  }
  const target = candidates.get(claimId(args.supersedes));
  if (!target) throw new ClaimLookupRequired();
  if (target.type !== claimType || staged.has(target.id) || args.action === 'remember') {
    throw new ClaimInputError('使用本轮检索到且尚未变更的记忆。');
  }
  return target;
}

export const pendingMemoryReply = (action: string) =>
  JSON.stringify({ ok: true, status: 'pending', action, message: '已记录本轮拟保存的操作。以本轮结束时的回执为准。' });
