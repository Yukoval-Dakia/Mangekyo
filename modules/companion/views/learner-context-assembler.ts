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
const BLOCK_ORDER: readonly ContextBlockId[] = ['B0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9'];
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

function fitB1Line(item: ContextCandidateItem, maxLineBudget: number): string | null {
  const guardIdx = item.text.lastIndexOf('(仅调表达');
  const suffix = guardIdx >= 0 ? item.text.slice(guardIdx) : '';
  const body = guardIdx >= 0 ? item.text.slice(0, guardIdx) : item.text;
  const noteIdx = body.indexOf('|注:');
  const baseHead = noteIdx >= 0 ? body.slice(0, noteIdx) : body;
  const noteBody = noteIdx >= 0 ? [...body.slice(noteIdx + 3)] : [];
  for (let len = noteBody.length - 1; len >= 1; len -= 1) {
    const candidateText = `${baseHead}|注:${noteBody.slice(0, len).join('')}…${suffix}`;
    if (estimateBlockTokens(`- (${item.sourceLabel}) ${candidateText}`) <= maxLineBudget) return candidateText;
  }
  const baseOnly = `${baseHead}${suffix}`;
  return estimateBlockTokens(`- (${item.sourceLabel}) ${baseOnly}`) <= maxLineBudget ? baseOnly : null;
}

function fitItemLine(item: ContextCandidateItem, maxLineBudget: number): string | null {
  const points = [...item.text];
  let low = 0, high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateBlockTokens(`- (${item.sourceLabel}) ${points.slice(0, mid).join('')}…`) <= maxLineBudget) low = mid;
    else high = mid - 1;
  }
  return low > 0 ? `${points.slice(0, low).join('')}…` : null;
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

export function applySurfaceMask(
  surface: ContextSurface,
  privacyProfile: PrivacyProfile,
  candidates: readonly ContextCandidateItem[],
  options: AssembleBlockOptions,
): AssembledLearnerContext {
  const mask = SURFACE_BLOCK_MASKS[surface];
  const effectiveStripPersona = mask.stripPersona || options.blindRehearsal === true;
  const staticSet = new Set<ContextBlockId>(mask.staticBlocks);
  const allowed = new Set<ContextBlockId>([...mask.staticBlocks, ...mask.dynamicBlocks]);

  const omissionCounts = new Map<string, OmissionLedgerEntry>();
  const recordOmission = (cause: OmissionCause, blockId: ContextBlockId, count = 1, reason?: string) => {
    if (count <= 0) return;
    const key = `${cause}:${blockId}`;
    const existing = omissionCounts.get(key);
    const nextReason = reason ?? existing?.reason;
    omissionCounts.set(key, { cause, blockId, count: (existing?.count ?? 0) + count, ...(nextReason !== undefined ? { reason: nextReason } : {}) });
  };
  for (const pre of options.preOmissions ?? []) recordOmission(pre.cause, pre.blockId, pre.count, pre.reason);

  let working = candidates;
  if (privacyProfile === 'turn_only') {
    const sandboxed = applyTurnOnlySandbox(candidates);
    working = sandboxed.kept;
    for (const o of sandboxed.omissions) recordOmission(o.cause, o.blockId, o.count, o.reason);
  }

  const grouped = new Map<ContextBlockId, ContextCandidateItem[]>();
  for (const item of working) {
    const text = item.text.trim();
    if (!text) continue;
    if (effectiveStripPersona && item.blockId === 'B1') {
      recordOmission('surface_masked', 'B1', 1, '盲排/结构化场景屏蔽同伴人格');
      continue;
    }
    if (!allowed.has(item.blockId)) {
      recordOmission('surface_masked', item.blockId, 1, OMISSION_LABELS.surface_masked);
      continue;
    }
    if (CORE_PROFILE_BLOCKS.has(item.blockId) && item.conclusionTier === 'inductive') {
      recordOmission('purpose_denied', item.blockId, 1, '核心画像禁止由跨会话归纳直接覆写');
      continue;
    }
    if (CONTEXT_BLOCK_CATALOG[item.blockId].holdable && item.factId && options.heldFactIds.has(item.factId)) {
      recordOmission('held', item.blockId, 1, OMISSION_LABELS.held);
      continue;
    }
    const list = grouped.get(item.blockId) ?? [];
    list.push({ ...item, text });
    grouped.set(item.blockId, list);
  }

  const totalBudget = options.tokenBudgetOverride ?? mask.totalTokenBudget;
  const zeroTokenStructured = totalBudget === 0;
  let remainingTotal = zeroTokenStructured ? 0 : totalBudget;
  const b9Reserve = zeroTokenStructured || !allowed.has('B9') ? 0 : Math.min(mask.blockBudgets.B9 ?? remainingTotal, remainingTotal);
  remainingTotal = Math.max(0, remainingTotal - b9Reserve);
  const blocks: AssembledContextBlock[] = [];
  const witnessMap = new Map<string, ContextWitness>();

  for (const blockId of BLOCK_ORDER) {
    if (blockId === 'B9') continue;
    const rawItems = grouped.get(blockId);
    if (!rawItems?.length) continue;
    const deduped = dedupeByKey(
      [...rawItems].sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50) || (a.factId ?? '').localeCompare(b.factId ?? '') || a.text.localeCompare(b.text)),
      item => item.text,
    );
    const blockBudget = mask.blockBudgets[blockId] ?? remainingTotal;
    const kept: ContextCandidateItem[] = [];
    const lines: string[] = [];
    const header = `[${blockId}:${CONTEXT_BLOCK_CATALOG[blockId].name}]`;
    let usedTokens = zeroTokenStructured ? 0 : estimateBlockTokens(header);

    for (const item of deduped) {
      if (zeroTokenStructured) {
        kept.push(item);
        continue;
      }
      let effectiveItem = item;
      let line = `- (${item.sourceLabel}) ${item.text}`;
      let lineTokens = estimateBlockTokens(line);
      const maxLineBudget = Math.min(blockBudget, remainingTotal) - usedTokens;
      const itemMax = item.regionMaxTokens === undefined ? maxLineBudget : Math.min(maxLineBudget, item.regionMaxTokens);
      if (lineTokens > itemMax && itemMax > 0) {
        const fitted = blockId === 'B1' ? fitB1Line(item, itemMax)
          : item.regionMaxTokens === undefined ? null : fitItemLine(item, itemMax);
        if (fitted) {
          effectiveItem = { ...item, text: fitted };
          line = `- (${item.sourceLabel}) ${fitted}`;
          lineTokens = estimateBlockTokens(line);
        }
      }
      if (lineTokens > itemMax) {
        recordOmission('budget', blockId, 1, OMISSION_LABELS.budget);
        continue;
      }
      usedTokens += lineTokens;
      lines.push(line);
      kept.push(effectiveItem);
    }
    if (!kept.length) continue;
    if (!zeroTokenStructured) remainingTotal = Math.max(0, remainingTotal - usedTokens);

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
      cache: staticSet.has(blockId) ? 'static' : 'dynamic',
      provenance: kept[0]!.provenance,
      items: kept.map(item => ({
        ...(item.factId ? { factId: item.factId } : {}),
        ...(item.rev !== undefined ? { rev: item.rev } : {}),
        text: item.text,
        sourceLabel: item.sourceLabel,
        ...(item.conclusionTier ? { conclusionTier: item.conclusionTier } : {}),
        surfacesVisible: item.surfacesVisible ?? visibleSurfacesForBlock(blockId, item.isStyleOnly),
      })),
      renderedText: zeroTokenStructured ? '' : `${header}\n${lines.join('\n')}`,
      estimatedTokens: zeroTokenStructured ? 0 : usedTokens,
    });
  }

  if (options.staleFallbackUsed) recordOmission('stale_fallback', 'B7', 1, OMISSION_LABELS.stale_fallback);
  const omissions = [...omissionCounts.values()].sort((a, b) => a.blockId.localeCompare(b.blockId) || a.cause.localeCompare(b.cause));

  if (omissions.length > 0 && allowed.has('B9')) {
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
