import {
  CONTEXT_BLOCK_CATALOG, SURFACE_BLOCK_MASKS,
  type AssembledContextBlock, type AssembledLearnerContext, type ConclusionTier, type ContextBlockId,
  type ContextBlockProvenance, type ContextSurface, type ContextWitness, type OmissionCause,
  type OmissionLedgerEntry, type PrivacyProfile, type StalenessWatermarkCheck,
} from '@mangekyo/kernel';
import { dialoguePacingLabel, type DialoguePacingDecision } from '@mangekyo/module-learner/views/dialogue-pacing';
import { formatPersonaPrompt, PERSONA_REDLINE_SUFFIX } from './persona.ts';
import { computeFnv1aDigest, dedupeByKey, estimateBlockTokens } from './recall-budget.ts';

export { estimateBlockTokens, computeFnv1aDigest as computeContextDigest };

export type ContextCandidateItem = {
  readonly blockId: ContextBlockId;
  readonly provenance: ContextBlockProvenance;
  readonly factId?: string;
  readonly rev?: number;
  readonly epoch?: string;
  readonly factType?: string;
  readonly mode?: 'pinned' | 'following';
  readonly basis?: readonly ContextWitness[];
  readonly text: string;
  readonly sourceLabel: string;
  readonly conclusionTier?: ConclusionTier;
  readonly fatigue_kind?: AssembledContextBlock['items'][number]['fatigue_kind'];
  readonly isStyleOnly?: boolean;
  readonly isAntiPattern?: boolean;
  readonly isLocalRubricOverlay?: boolean;
  readonly priority?: number;
  /** Opaque to the view. Returned only for candidates that survived all masks and budgets. */
  readonly selectionKey?: string;
  readonly regionMaxTokens?: number;
  readonly surfacesVisible?: readonly ContextSurface[];
};

export type AssembleBlockOptions = {
  readonly heldFactIds: ReadonlySet<string>;
  readonly preOmissions?: readonly OmissionLedgerEntry[];
  readonly tokenBudgetOverride?: number;
  readonly blindRehearsal?: boolean;
  readonly watermark?: readonly StalenessWatermarkCheck[];
  readonly staleFallbackUsed?: boolean;
  readonly hashFn?: (canonical: string) => string;
  readonly pacing?: DialoguePacingDecision;
  readonly pacingBasis?: readonly ContextWitness[];
};

const ALL_SURFACES = Object.keys(SURFACE_BLOCK_MASKS) as readonly ContextSurface[];
const BLOCK_ORDER = Object.keys(CONTEXT_BLOCK_CATALOG) as ContextBlockId[];
const CORE_PROFILE_BLOCKS = new Set<ContextBlockId>(['B0', 'B1', 'B2']);
const TURN_ONLY_KEEP = new Set<ContextBlockId>(['B0', 'B1', 'B4', 'B9']);

export const STATIC_BLOCKS: Partial<Record<string, ContextBlockId>> = {
  'companion.persona': 'B1', 'learner.preference': 'B2', 'plan.goal': 'B3', 'activity.studyGoal': 'B3', 'plan.rule': 'B3',
  'content.disciplineContext': 'B3', 'learner.playbook': 'B5', 'content.studyMethodTemplate': 'B5', 'content.externalSource': 'B8',
};
const RAW_EVIDENCE_TYPES = new Set(['activity.studyTurn', 'activity.workbookAttempt']);
export const WATERMARK_RAW_TYPES = new Set([...RAW_EVIDENCE_TYPES, 'learner.preference', 'companion.claim']);
export const WATERMARK_CONSOLIDATED_TYPES = new Set(['companion.memoryAssertion', 'companion.mistakeCrystal', 'learner.misconception']);
export const MEMORY_TYPES = new Set(['companion.claim', ...WATERMARK_CONSOLIDATED_TYPES]);
export const CONTEXT_FACT_TYPES: ReadonlySet<string> = new Set([...Object.keys(STATIC_BLOCKS), 'companion.carePause', ...MEMORY_TYPES]);
export const ASSEMBLY_TYPES: readonly string[] = [...CONTEXT_FACT_TYPES, ...RAW_EVIDENCE_TYPES];

export function claimBlock(data: Record<string, unknown>): ContextBlockId | null {
  if (data.action === 'forget') return null;
  if (data.category === 'refusal') return 'B0';
  return data.authority === 'directive' ? 'B2' : 'B6';
}

const OMISSION_LABELS: Readonly<Record<OmissionCause, string>> = {
  held: '已暂不带入', turn_only: '仅本轮隐私沙箱隔离', save_only: '仅保存未授权教学',
  no_workspace_grant: '未开启工作区授权', budget: '超出上下文预算截断',
  purpose_denied: '用途未授权', stale_fallback: '整合未同步启用原始回退', surface_masked: '当前学习面屏蔽',
};

type SurfaceMask = typeof SURFACE_BLOCK_MASKS[ContextSurface];
const includesBlock = (mask: SurfaceMask, id: ContextBlockId) =>
  mask.staticBlocks.includes(id) || mask.dynamicBlocks.includes(id);

export function createOmissionLedger() {
  const counts = new Map<string, OmissionLedgerEntry>();
  const recordOmission = (cause: OmissionCause, blockId: ContextBlockId, count = 1, reason?: string) => {
    if (count <= 0) return;
    const key = `${cause}:${blockId}`;
    const existing = counts.get(key);
    const nextReason = reason ?? existing?.reason;
    counts.set(key, {
      cause, blockId, count: (existing?.count ?? 0) + count, ...(nextReason !== undefined ? { reason: nextReason } : {}),
    });
  };
  return { counts, recordOmission };
}

export function visibleSurfacesForBlock(blockId: ContextBlockId, isStyleOnly = true): readonly ContextSurface[] {
  return ALL_SURFACES.filter(surface => {
    const mask = SURFACE_BLOCK_MASKS[surface];
    if (mask.stripPersona && blockId === 'B1') return false;
    if (!includesBlock(mask, blockId)) return false;
    return isStyleOnly || blockId !== 'B2' || surface !== 'today' || mask.dynamicBlocks.includes(blockId);
  });
}

export function applyTurnOnlySandbox(
  candidates: readonly ContextCandidateItem[],
): { readonly kept: readonly ContextCandidateItem[]; readonly omissions: readonly OmissionLedgerEntry[] } {
  const kept: ContextCandidateItem[] = [];
  const { counts, recordOmission } = createOmissionLedger();
  for (const item of candidates) {
    if (TURN_ONLY_KEEP.has(item.blockId) || (item.blockId === 'B2' && item.isStyleOnly !== false)) kept.push(item);
    else recordOmission('turn_only', item.blockId, 1, OMISSION_LABELS.turn_only);
  }
  return { kept, omissions: [...counts.values()] };
}

function fitLine(item: ContextCandidateItem, remaining: number, decision?: DialoguePacingDecision) {
  const max = Math.min(remaining, item.regionMaxTokens ?? Infinity);
  const measure = (text: string) => {
    const line = `- (${item.sourceLabel}) ${text}`;
    return { text, line, tokens: estimateBlockTokens(line) };
  };
  const full = measure(item.text);
  if (!(full.tokens > max)) return full;
  const persona = item.blockId === 'B1';
  if (max <= 0 || (!persona && item.regionMaxTokens === undefined)) return;

  // Only the persona note is optional. Its safety suffix must survive every cut.
  const guard = persona ? item.text.lastIndexOf(PERSONA_REDLINE_SUFFIX) : -1;
  const body = guard < 0 ? item.text : item.text.slice(0, guard);
  const suffix = item.text.slice(body.length);
  const pace = persona && decision ? body.lastIndexOf('|节拍:') : -1;
  const beforePace = pace < 0 ? body : body.slice(0, pace);
  const pacing = pace < 0 ? '' : body.slice(pace);
  const head = persona ? beforePace.split('|注:', 1)[0]! : '';
  const prefix = persona && beforePace.includes('|注:') ? `${head}|注:` : '';
  const points = persona && !prefix ? [] : [...beforePace.slice(prefix.length)];
  const cut = (n: number) => measure(`${prefix}${points.slice(0, n).join('')}…${pacing}${suffix}`);
  let low = 0, high = points.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (cut(mid).tokens <= max) low = mid;
    else high = mid - 1;
  }
  if (low) return cut(low);
  const base = measure(head + pacing + suffix);
  if (persona && base.tokens <= max) return base;
  if (persona && decision) {
    const labelled = measure(`${head}|节拍:${dialoguePacingLabel(decision.mode)}${suffix}`);
    if (labelled.tokens <= max) return labelled;
  }
  return undefined;
}

export function withPacingDirective(personaLine: string, decision: Pick<DialoguePacingDecision, 'pacingDirective'>): string {
  if (!decision.pacingDirective.trim()) return personaLine;
  const input = personaLine.trim();
  const guardIdx = input.lastIndexOf(PERSONA_REDLINE_SUFFIX);
  const suffix = guardIdx >= 0 ? input.slice(guardIdx) : PERSONA_REDLINE_SUFFIX;
  const body = guardIdx >= 0 ? input.slice(0, guardIdx) : input;
  const paceIdx = body.lastIndexOf('|节拍:');
  const head = paceIdx >= 0 ? body.slice(0, paceIdx) : body;
  return `${head}|节拍:${decision.pacingDirective.trim()}${suffix}`;
}

function fitBlock(
  blockId: ContextBlockId, items: ContextCandidateItem[], budget: number | undefined, decision?: DialoguePacingDecision,
) {
  if (budget === undefined) return { kept: items, renderedText: '', estimatedTokens: 0 };
  const lines = [`[${blockId}:${CONTEXT_BLOCK_CATALOG[blockId].name}]`];
  let estimatedTokens = estimateBlockTokens(lines[0]!);
  const kept: ContextCandidateItem[] = [];
  for (const item of items) {
    const fitted = fitLine(item, budget - estimatedTokens, decision);
    if (!fitted) continue;
    estimatedTokens += fitted.tokens;
    lines.push(fitted.line);
    kept.push({ ...item, text: fitted.text });
  }
  return { kept, renderedText: lines.join('\n'), estimatedTokens };
}

function renderOmissionLedger(omissions: readonly OmissionLedgerEntry[], budget: number) {
  if (budget <= 0) return { text: '', tokens: 0 };
  const header = `[B9:${CONTEXT_BLOCK_CATALOG.B9.name}]`;
  const byCause = new Map<OmissionCause, number>();
  for (const entry of omissions) byCause.set(entry.cause, (byCause.get(entry.cause) ?? 0) + entry.count);
  const total = omissions.reduce((sum, entry) => sum + entry.count, 0);
  const levels = [
    `${header}\n已省略（勿猜测）: ${omissions.map(e => `${e.blockId}/${e.cause}×${e.count}`).join(' ')}`,
    `${header}\n已省略（勿猜测）: ${[...byCause].map(([cause, count]) => `${cause}×${count}`).join(' ')}`,
    `[B9]已省略（勿猜测）: 共${total}项`,
    '[B9]',
  ];
  for (const text of levels) {
    const tokens = estimateBlockTokens(text);
    if (tokens <= budget) return { text, tokens };
  }
  return { text: '', tokens: 0 };
}

function groupCandidates(
  mask: SurfaceMask, candidates: readonly ContextCandidateItem[], options: AssembleBlockOptions,
  omit: (cause: OmissionCause, blockId: ContextBlockId, count?: number, reason?: string) => void,
) {
  const stripPersona = mask.stripPersona || options.blindRehearsal === true;
  const admitted: ContextCandidateItem[] = [];
  for (const item of candidates) {
    const { blockId, factId } = item;
    const text = item.text.trim();
    if (!text) continue;
    if (blockId === 'B1' && stripPersona)
      omit('surface_masked', blockId, 1, '盲排/结构化场景屏蔽同伴人格');
    else if (!includesBlock(mask, blockId))
      omit('surface_masked', blockId, 1, OMISSION_LABELS.surface_masked);
    else if (CORE_PROFILE_BLOCKS.has(blockId) && item.conclusionTier === 'inductive')
      omit('purpose_denied', blockId, 1, '核心画像禁止由跨会话归纳直接覆写');
    else if (CONTEXT_BLOCK_CATALOG[blockId].holdable && factId && options.heldFactIds.has(factId))
      omit('held', blockId, 1, OMISSION_LABELS.held);
    else admitted.push({ ...item, text });
  }
  return Map.groupBy(admitted, item => item.blockId);
}

export function selectSurfaceContext(
  surface: ContextSurface,
  privacyProfile: PrivacyProfile,
  candidates: readonly ContextCandidateItem[],
  options: AssembleBlockOptions,
): { context: AssembledLearnerContext; selected: readonly string[]; recalledIds: readonly string[] } {
  const mask = SURFACE_BLOCK_MASKS[surface];
  const stripPersona = mask.stripPersona || options.blindRehearsal === true;
  const pacing = stripPersona ? undefined : options.pacing;
  const { counts, recordOmission } = createOmissionLedger();
  const sandbox = privacyProfile === 'turn_only' ? applyTurnOnlySandbox(candidates) : { kept: candidates, omissions: [] };
  for (const o of [...options.preOmissions ?? [], ...sandbox.omissions]) recordOmission(o.cause, o.blockId, o.count, o.reason);
  const grouped = groupCandidates(mask, sandbox.kept, options, recordOmission);
  if (pacing && includesBlock(mask, 'B1')) {
    const lines: ContextCandidateItem[] = grouped.get('B1') ?? [{
      blockId: 'B1', provenance: 'system_guard', text: formatPersonaPrompt(), sourceLabel: '同伴人格',
    }];
    grouped.set('B1', lines.map(item => ({
      ...item, text: withPacingDirective(item.text, pacing), basis: [...item.basis ?? [], ...options.pacingBasis ?? []],
    })));
  }
  const total = options.tokenBudgetOverride ?? mask.totalTokenBudget;
  const hasLedger = includesBlock(mask, 'B9');
  const b9Reserve = hasLedger ? Math.min(mask.blockBudgets.B9 ?? total, total) : 0;
  let remainingTotal = Math.max(0, total - b9Reserve);
  const blocks: AssembledContextBlock[] = [];
  const selected: string[] = [];
  const recalledIds = new Set<string>();
  const witnessMap = new Map<string, ContextWitness>();
  const include = (ref: ContextWitness) => {
    const key = JSON.stringify([ref.id, ref.rev, ref.epoch, ref.mode]);
    witnessMap.set(key, ref);
  };
  const assembleItem = (item: ContextCandidateItem) => {
    const { factId, rev, epoch, factType, text, sourceLabel, conclusionTier, fatigue_kind } = item;
    if (item.selectionKey) selected.push(item.selectionKey);
    if (item.blockId === 'B5' || item.blockId === 'B6' || item.blockId === 'B7') {
      if (factId) recalledIds.add(factId);
      for (const ref of item.basis ?? []) recalledIds.add(ref.id);
    }
    for (const ref of item.basis ?? []) include(ref);
    if (factId && rev !== undefined && epoch !== undefined && factType) {
      include({ id: factId, rev, epoch, type: factType, mode: item.mode ?? 'following' });
    }
    return {
      ...(factId ? { factId } : {}),
      ...(rev !== undefined ? { rev } : {}),
      text, sourceLabel,
      ...(conclusionTier ? { conclusionTier } : {}),
      ...(fatigue_kind !== undefined ? { fatigue_kind } : {}),
      surfacesVisible: item.surfacesVisible ?? visibleSurfacesForBlock(item.blockId, item.isStyleOnly),
    };
  };

  for (const blockId of BLOCK_ORDER) {
    if (blockId === 'B9') continue;
    const rawItems = grouped.get(blockId);
    if (!rawItems?.length) continue;
    rawItems.sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50)
      || (a.factId ?? '').localeCompare(b.factId ?? '') || a.text.localeCompare(b.text));
    const deduped = dedupeByKey(rawItems, item => (
      blockId === 'B0' || blockId === 'B2' || blockId === 'B6' || blockId === 'B7'
        ? JSON.stringify([item.factId, item.rev, item.selectionKey, item.text]) : item.text
    ));
    const budget = total === 0 ? undefined : Math.min(mask.blockBudgets[blockId] ?? remainingTotal, remainingTotal);
    const { kept, renderedText, estimatedTokens } = fitBlock(blockId, deduped, budget, pacing);
    recordOmission('budget', blockId, deduped.length - kept.length, OMISSION_LABELS.budget);
    if (!kept.length) continue;
    remainingTotal -= estimatedTokens;
    blocks.push({
      id: blockId,
      cache: mask.staticBlocks.includes(blockId) && !(blockId === 'B1' && pacing) ? 'static' : 'dynamic',
      provenance: kept[0]!.provenance,
      items: kept.map(assembleItem),
      renderedText,
      estimatedTokens,
    });
  }

  if (options.staleFallbackUsed) recordOmission('stale_fallback', 'B7', 1, OMISSION_LABELS.stale_fallback);
  const omissions = [...counts.values()].sort((a, b) => a.blockId.localeCompare(b.blockId) || a.cause.localeCompare(b.cause));

  if (omissions.length > 0 && hasLedger) {
    const ledger = renderOmissionLedger(omissions, b9Reserve);
    blocks.push({
      id: 'B9', cache: 'dynamic', provenance: 'system_guard',
      items: omissions.map(e => ({
        text: `${e.blockId}:${e.cause}=${e.count}`, sourceLabel: '系统省略账本',
        surfacesVisible: visibleSurfacesForBlock('B9'),
      })),
      renderedText: ledger.text,
      estimatedTokens: ledger.tokens,
    });
  }

  const watermark = options.watermark ?? [];
  const context: AssembledLearnerContext = {
    version: 1, surface, privacyProfile, blocks, witnesses: [...witnessMap.values()], omissions,
    staleFallbackUsed: options.staleFallbackUsed === true, watermark,
    digest: computeFnv1aDigest(
      {
        version: 1, surface, privacyProfile, omissions, watermark,
        blocks: blocks.map(b => ({
          id: b.id, cache: b.cache, renderedText: b.renderedText,
          items: b.items.map(i => [i.factId ?? '', i.rev ?? 0, i.text, ...(i.fatigue_kind ? [i.fatigue_kind] : [])]),
        })),
      },
      options.hashFn,
    ),
    totalEstimatedTokens: blocks.reduce((sum, b) => sum + b.estimatedTokens, 0),
  };
  return { context, selected, recalledIds: [...recalledIds] };
}

export function applySurfaceMask(...args: Parameters<typeof selectSurfaceContext>): AssembledLearnerContext {
  return selectSurfaceContext(...args).context;
}

export const assembleLearnerContextBlocks = applySurfaceMask;
