import {
  CONTEXT_BLOCK_CATALOG, SURFACE_BLOCK_MASKS,
  type AssembledContextBlock, type AssembledLearnerContext, type ConclusionTier, type ContextBlockId,
  type ContextBlockProvenance, type ContextSurface, type ContextWitness, type OmissionCause,
  type OmissionLedgerEntry, type PrivacyProfile, type StalenessWatermarkCheck,
} from '@mangekyo/kernel';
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
  readonly isStyleOnly?: boolean;
  readonly isAntiPattern?: boolean;
  readonly isLocalRubricOverlay?: boolean;
  readonly priority?: number;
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
};

const ALL_SURFACES = Object.keys(SURFACE_BLOCK_MASKS) as readonly ContextSurface[];
const BLOCK_ORDER = Object.keys(CONTEXT_BLOCK_CATALOG) as ContextBlockId[];
const CORE_PROFILE_BLOCKS = new Set<ContextBlockId>(['B0', 'B1', 'B2']);
const TURN_ONLY_KEEP = new Set<ContextBlockId>(['B0', 'B1', 'B4', 'B9']);

const OMISSION_LABELS: Readonly<Record<OmissionCause, string>> = {
  held: '已暂不带入', turn_only: '仅本轮隐私沙箱隔离', save_only: '仅保存未授权教学',
  no_workspace_grant: '未开启工作区授权', budget: '超出上下文预算截断',
  purpose_denied: '用途未授权', stale_fallback: '整合未同步启用原始回退', surface_masked: '当前学习面屏蔽',
};

export function visibleSurfacesForBlock(blockId: ContextBlockId, isStyleOnly = true): readonly ContextSurface[] {
  return ALL_SURFACES.filter(surface => {
    const mask = SURFACE_BLOCK_MASKS[surface];
    if (mask.stripPersona && blockId === 'B1') return false;
    if (!mask.staticBlocks.includes(blockId) && !mask.dynamicBlocks.includes(blockId)) return false;
    return isStyleOnly || blockId !== 'B2' || surface !== 'today' || mask.dynamicBlocks.includes(blockId);
  });
}

export function applyTurnOnlySandbox(
  candidates: readonly ContextCandidateItem[],
): { readonly kept: readonly ContextCandidateItem[]; readonly omissions: readonly OmissionLedgerEntry[] } {
  const kept: ContextCandidateItem[] = [];
  const omitted = new Map<ContextBlockId, number>();
  for (const item of candidates) {
    if (TURN_ONLY_KEEP.has(item.blockId) || (item.blockId === 'B2' && item.isStyleOnly !== false)) kept.push(item);
    else omitted.set(item.blockId, (omitted.get(item.blockId) ?? 0) + 1);
  }
  return {
    kept,
    omissions: [...omitted.entries()].map(([blockId, count]) => ({ cause: 'turn_only', blockId, count, reason: OMISSION_LABELS.turn_only })),
  };
}

function fitLine(item: ContextCandidateItem, remaining: number) {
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
  const guard = persona ? item.text.lastIndexOf('(仅调表达') : -1;
  const suffix = guard < 0 ? '' : item.text.slice(guard);
  const body = guard < 0 ? item.text : item.text.slice(0, guard);
  const note = persona ? body.indexOf('|注:') : -1;
  const head = persona ? body.slice(0, note < 0 ? body.length : note) : '';
  const points = [...body.slice(head.length + (note < 0 ? 0 : 3))];
  const prefix = persona ? `${head}|注:` : '';
  let low = 0, high = points.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measure(`${prefix}${points.slice(0, mid).join('')}…${suffix}`).tokens <= max) low = mid;
    else high = mid - 1;
  }
  if (low) return measure(`${prefix}${points.slice(0, low).join('')}…${suffix}`);
  const base = measure(head + suffix);
  return persona && base.tokens <= max ? base : undefined;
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
  surface: ContextSurface, privacy: PrivacyProfile, candidates: readonly ContextCandidateItem[], options: AssembleBlockOptions,
  omit: (cause: OmissionCause, blockId: ContextBlockId, count?: number, reason?: string) => void,
) {
  const mask = SURFACE_BLOCK_MASKS[surface];
  const sandbox = privacy === 'turn_only' ? applyTurnOnlySandbox(candidates) : undefined;
  for (const o of sandbox?.omissions ?? []) omit(o.cause, o.blockId, o.count, o.reason);
  const admitted: ContextCandidateItem[] = [];
  for (const item of sandbox?.kept ?? candidates) {
    const { blockId, factId } = item;
    const text = item.text.trim();
    if (!text) continue;
    if (blockId === 'B1' && (mask.stripPersona || options.blindRehearsal === true))
      omit('surface_masked', blockId, 1, '盲排/结构化场景屏蔽同伴人格');
    else if (!mask.staticBlocks.includes(blockId) && !mask.dynamicBlocks.includes(blockId))
      omit('surface_masked', blockId, 1, OMISSION_LABELS.surface_masked);
    else if (CORE_PROFILE_BLOCKS.has(blockId) && item.conclusionTier === 'inductive')
      omit('purpose_denied', blockId, 1, '核心画像禁止由跨会话归纳直接覆写');
    else if (CONTEXT_BLOCK_CATALOG[blockId].holdable && factId && options.heldFactIds.has(factId))
      omit('held', blockId, 1, OMISSION_LABELS.held);
    else admitted.push({ ...item, text });
  }
  return Map.groupBy(admitted, item => item.blockId);
}

export function applySurfaceMask(
  surface: ContextSurface,
  privacyProfile: PrivacyProfile,
  candidates: readonly ContextCandidateItem[],
  options: AssembleBlockOptions,
): AssembledLearnerContext {
  const mask = SURFACE_BLOCK_MASKS[surface];
  const omissionCounts = new Map<string, OmissionLedgerEntry>();
  const recordOmission = (cause: OmissionCause, blockId: ContextBlockId, count = 1, reason?: string) => {
    if (count <= 0) return;
    const key = `${cause}:${blockId}`;
    const existing = omissionCounts.get(key);
    const nextReason = reason ?? existing?.reason;
    omissionCounts.set(key, {
      cause, blockId, count: (existing?.count ?? 0) + count, ...(nextReason !== undefined ? { reason: nextReason } : {}),
    });
  };
  for (const pre of options.preOmissions ?? []) recordOmission(pre.cause, pre.blockId, pre.count, pre.reason);
  const grouped = groupCandidates(surface, privacyProfile, candidates, options, recordOmission);
  const total = options.tokenBudgetOverride ?? mask.totalTokenBudget;
  const hasLedger = mask.dynamicBlocks.includes('B9') || mask.staticBlocks.includes('B9');
  const b9Reserve = hasLedger ? Math.min(mask.blockBudgets.B9 ?? total, total) : 0;
  let remainingTotal = Math.max(0, total - b9Reserve);
  const blocks: AssembledContextBlock[] = [];
  const witnessMap = new Map<string, ContextWitness>();

  for (const blockId of BLOCK_ORDER) {
    if (blockId === 'B9') continue;
    const rawItems = grouped.get(blockId);
    if (!rawItems?.length) continue;
    rawItems.sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50)
      || (a.factId ?? '').localeCompare(b.factId ?? '') || a.text.localeCompare(b.text));
    const deduped = dedupeByKey(rawItems, item => item.text);
    const header = `[${blockId}:${CONTEXT_BLOCK_CATALOG[blockId].name}]`;
    const kept: ContextCandidateItem[] = total === 0 ? deduped : [];
    const lines: string[] = [];
    let usedTokens = 0;
    if (total !== 0) {
      const budget = Math.min(mask.blockBudgets[blockId] ?? remainingTotal, remainingTotal);
      usedTokens = estimateBlockTokens(header);
      for (const item of deduped) {
        const fitted = fitLine(item, budget - usedTokens);
        if (!fitted) continue;
        usedTokens += fitted.tokens;
        lines.push(fitted.line);
        kept.push({ ...item, text: fitted.text });
      }
      recordOmission('budget', blockId, deduped.length - kept.length, OMISSION_LABELS.budget);
      if (!kept.length) continue;
      remainingTotal -= usedTokens;
    }

    for (const item of kept) {
      for (const ref of item.basis ?? []) witnessMap.set(`${ref.id}:${ref.rev}:${ref.epoch}`, ref);
      if (item.factId && item.rev !== undefined && item.epoch !== undefined && item.factType) {
        const key = `${item.factId}:${item.rev}:${item.epoch}`;
        if (!witnessMap.has(key)) {
          witnessMap.set(key, { id: item.factId, rev: item.rev, epoch: item.epoch, type: item.factType, mode: item.mode ?? 'following' });
        }
      }
    }
    blocks.push({
      id: blockId,
      cache: mask.staticBlocks.includes(blockId) ? 'static' : 'dynamic',
      provenance: kept[0]!.provenance,
      items: kept.map(item => ({
        ...(item.factId ? { factId: item.factId } : {}),
        ...(item.rev !== undefined ? { rev: item.rev } : {}),
        text: item.text,
        sourceLabel: item.sourceLabel,
        ...(item.conclusionTier ? { conclusionTier: item.conclusionTier } : {}),
        surfacesVisible: item.surfacesVisible ?? visibleSurfacesForBlock(blockId, item.isStyleOnly),
      })),
      renderedText: total === 0 ? '' : `${header}\n${lines.join('\n')}`,
      estimatedTokens: usedTokens,
    });
  }

  if (options.staleFallbackUsed) recordOmission('stale_fallback', 'B7', 1, OMISSION_LABELS.stale_fallback);
  const omissions = [...omissionCounts.values()].sort((a, b) => a.blockId.localeCompare(b.blockId) || a.cause.localeCompare(b.cause));

  if (omissions.length > 0 && hasLedger) {
    const ledger = renderOmissionLedger(omissions, b9Reserve);
    blocks.push({
      id: 'B9', cache: 'dynamic', provenance: 'system_guard',
      items: omissions.map(e => ({ text: `${e.blockId}:${e.cause}=${e.count}`, sourceLabel: '系统省略账本', surfacesVisible: visibleSurfacesForBlock('B9') })),
      renderedText: ledger.text,
      estimatedTokens: ledger.tokens,
    });
  }

  const watermark = options.watermark ?? [];
  return {
    version: 1, surface, privacyProfile, blocks, witnesses: [...witnessMap.values()], omissions,
    staleFallbackUsed: options.staleFallbackUsed === true, watermark,
    digest: computeFnv1aDigest(
      {
        version: 1, surface, privacyProfile, omissions, watermark,
        blocks: blocks.map(b => ({ id: b.id, cache: b.cache, renderedText: b.renderedText, items: b.items.map(i => [i.factId ?? '', i.rev ?? 0, i.text]) })),
      },
      options.hashFn,
    ),
    totalEstimatedTokens: blocks.reduce((sum, b) => sum + b.estimatedTokens, 0),
  };
}

export const assembleLearnerContextBlocks = applySurfaceMask;
