import {
  CONTEXT_BLOCK_CATALOG,
  SURFACE_BLOCK_MASKS,
  type AssembledContextBlock,
  type AssembledLearnerContext,
  type ConclusionTier,
  type ContextBlockId,
  type ContextBlockProvenance,
  type ContextSurface,
  type ContextWitness,
  type OmissionCause,
  type OmissionLedgerEntry,
  type PrivacyProfile,
  type StalenessWatermarkCheck,
} from '@mangekyo/kernel';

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

const OMISSION_LABELS: Readonly<Record<OmissionCause, string>> = {
  held: '已暂不带入',
  turn_only: '仅本轮隐私沙箱隔离',
  save_only: '仅保存未授权教学',
  no_workspace_grant: '未开启工作区授权',
  budget: '超出上下文预算截断',
  purpose_denied: '用途未授权',
  stale_fallback: '整合未同步启用原始回退',
  surface_masked: '当前学习面屏蔽',
};

export function estimateBlockTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let score = 0;
  for (const ch of trimmed) {
    score += ch.charCodeAt(0) > 0x7f ? 1.5 : 0.35;
  }
  return Math.max(1, Math.ceil(score));
}

function fnv1a64(input: string, seedHi: number, seedLo: number): string {
  let hi = seedHi >>> 0;
  let lo = seedLo >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    lo ^= input.charCodeAt(i);
    const tLo = Math.imul(lo, 0x01000193) >>> 0;
    const tHi = (Math.imul(hi, 0x01000193) + Math.imul(lo, 0x00000100)) >>> 0;
    lo = tLo;
    hi = tHi;
  }
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

export function computeContextDigest(payload: unknown, hashFn?: (canonical: string) => string): string {
  const canonical = JSON.stringify(payload);
  if (hashFn) return hashFn(canonical);
  return (
    fnv1a64(canonical, 0xcbf29ce4, 0x84222325)
    + fnv1a64(canonical.split('').reverse().join(''), 0x84222325, 0xcbf29ce4)
  );
}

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
    if (item.blockId === 'B0' || item.blockId === 'B1' || item.blockId === 'B4' || item.blockId === 'B9') {
      kept.push(item);
      continue;
    }
    if (item.blockId === 'B2' && item.isStyleOnly !== false) {
      kept.push(item);
      continue;
    }
    omitted.set(item.blockId, (omitted.get(item.blockId) ?? 0) + 1);
  }
  const omissions: OmissionLedgerEntry[] = [...omitted.entries()].map(([blockId, count]) => ({
    cause: 'turn_only',
    blockId,
    count,
    reason: OMISSION_LABELS.turn_only,
  }));
  return { kept, omissions };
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
  const dynamicSet = new Set<ContextBlockId>(mask.dynamicBlocks);
  const allowed = new Set<ContextBlockId>([...mask.staticBlocks, ...mask.dynamicBlocks]);

  const omissionCounts = new Map<string, OmissionLedgerEntry>();
  const recordOmission = (cause: OmissionCause, blockId: ContextBlockId, count = 1, reason?: string) => {
    if (count <= 0) return;
    const key = `${cause}:${blockId}`;
    const existing = omissionCounts.get(key);
    const nextReason = reason ?? existing?.reason;
    omissionCounts.set(key, {
      cause,
      blockId,
      count: (existing?.count ?? 0) + count,
      ...(nextReason !== undefined ? { reason: nextReason } : {}),
    });
  };

  for (const pre of options.preOmissions ?? []) {
    recordOmission(pre.cause, pre.blockId, pre.count, pre.reason);
  }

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
    const spec = CONTEXT_BLOCK_CATALOG[item.blockId];
    if (spec.holdable && item.factId && options.heldFactIds.has(item.factId)) {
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

  const blocks: AssembledContextBlock[] = [];
  const witnessMap = new Map<string, ContextWitness>();

  for (const blockId of BLOCK_ORDER) {
    if (blockId === 'B9') continue;
    const rawItems = grouped.get(blockId);
    if (!rawItems?.length) continue;

    const sorted = [...rawItems].sort((a, b) =>
      (a.priority ?? 50) - (b.priority ?? 50)
      || (a.factId ?? '').localeCompare(b.factId ?? '')
      || a.text.localeCompare(b.text),
    );
    const seenTexts = new Set<string>();
    const deduped: ContextCandidateItem[] = [];
    for (const item of sorted) {
      if (seenTexts.has(item.text)) continue;
      seenTexts.add(item.text);
      deduped.push(item);
    }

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
      if (blockId === 'B1' && lineTokens > maxLineBudget && maxLineBudget > 0) {
        const guardIdx = item.text.lastIndexOf('(仅调表达');
        const suffix = guardIdx >= 0 ? item.text.slice(guardIdx) : '';
        const body = guardIdx >= 0 ? item.text.slice(0, guardIdx) : item.text;
        const noteIdx = body.indexOf('|注:');
        const baseHead = noteIdx >= 0 ? body.slice(0, noteIdx) : body;
        const noteBody = noteIdx >= 0 ? [...body.slice(noteIdx + 3)] : [];
        let fitted: string | null = null;
        for (let len = noteBody.length - 1; len >= 1; len -= 1) {
          const candidateText = `${baseHead}|注:${noteBody.slice(0, len).join('')}…${suffix}`;
          const candidateLine = `- (${item.sourceLabel}) ${candidateText}`;
          if (estimateBlockTokens(candidateLine) <= maxLineBudget) {
            fitted = candidateText;
            break;
          }
        }
        if (!fitted) {
          const baseOnly = `${baseHead}${suffix}`;
          if (estimateBlockTokens(`- (${item.sourceLabel}) ${baseOnly}`) <= maxLineBudget) {
            fitted = baseOnly;
          }
        }
        if (fitted) {
          effectiveItem = { ...item, text: fitted };
          line = `- (${item.sourceLabel}) ${fitted}`;
          lineTokens = estimateBlockTokens(line);
        }
      }
      if (usedTokens + lineTokens > blockBudget || usedTokens + lineTokens > remainingTotal) {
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
          witnessMap.set(key, {
            id: item.factId,
            rev: item.rev,
            epoch: item.epoch,
            type: item.factType,
            mode: item.mode ?? 'following',
          });
        }
      }
    }

    const renderedText = zeroTokenStructured ? '' : `${header}\n${lines.join('\n')}`;
    blocks.push({
      id: blockId,
      cache: staticSet.has(blockId) ? 'static' : (dynamicSet.has(blockId) ? 'dynamic' : 'dynamic'),
      provenance: kept[0]!.provenance,
      items: kept.map(item => ({
        ...(item.factId ? { factId: item.factId } : {}),
        ...(item.rev !== undefined ? { rev: item.rev } : {}),
        text: item.text,
        sourceLabel: item.sourceLabel,
        ...(item.conclusionTier ? { conclusionTier: item.conclusionTier } : {}),
        surfacesVisible: item.surfacesVisible ?? visibleSurfacesForBlock(blockId, item.isStyleOnly),
      })),
      renderedText,
      estimatedTokens: zeroTokenStructured ? 0 : usedTokens,
    });
  }

  if (options.staleFallbackUsed) {
    recordOmission('stale_fallback', 'B7', 1, OMISSION_LABELS.stale_fallback);
  }

  const omissions = [...omissionCounts.values()].sort((a, b) =>
    a.blockId.localeCompare(b.blockId) || a.cause.localeCompare(b.cause),
  );

  if (omissions.length > 0 && allowed.has('B9')) {
    const ledgerLines = omissions.map(entry =>
      `- ${entry.blockId} (${OMISSION_LABELS[entry.cause]}): ${entry.count} 项${entry.reason ? ` — ${entry.reason}` : ''}`,
    );
    const renderedText = zeroTokenStructured
      ? ''
      : `[B9:${CONTEXT_BLOCK_CATALOG.B9.name}]\n以下上下文项已被诚实省略（不得猜测或编造未提供的内容）：\n${ledgerLines.join('\n')}`;
    const estimatedTokens = zeroTokenStructured ? 0 : estimateBlockTokens(renderedText);
    blocks.push({
      id: 'B9',
      cache: 'dynamic',
      provenance: 'system_guard',
      items: omissions.map(entry => ({
        text: `${entry.blockId}:${entry.cause}=${entry.count}`,
        sourceLabel: '系统省略账本',
        surfacesVisible: visibleSurfacesForBlock('B9'),
      })),
      renderedText,
      estimatedTokens,
    });
  }

  const watermark = options.watermark ?? [];
  const totalEstimatedTokens = blocks.reduce((sum, b) => sum + b.estimatedTokens, 0);
  const digest = computeContextDigest(
    {
      version: 1,
      surface,
      privacyProfile,
      blocks: blocks.map(b => ({ id: b.id, cache: b.cache, renderedText: b.renderedText, items: b.items.map(i => [i.factId ?? '', i.rev ?? 0, i.text]) })),
      omissions,
      watermark,
    },
    options.hashFn,
  );

  return {
    version: 1,
    surface,
    privacyProfile,
    blocks,
    witnesses: [...witnessMap.values()],
    omissions,
    staleFallbackUsed: options.staleFallbackUsed === true,
    watermark,
    digest,
    totalEstimatedTokens,
  };
}

export const assembleLearnerContextBlocks = applySurfaceMask;
