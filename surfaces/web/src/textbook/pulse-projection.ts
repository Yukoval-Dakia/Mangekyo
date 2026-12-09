import { sourceRefV1 } from '@mangekyo/contracts/source-ref';
import { api } from '../api';
import { isRecord, safeParseJson } from '../shared/safe-values.ts';
import type { Page } from './contract';

export const pulseLabels = { steady: '稳住', decaying: '临近遗忘', fragile: '近错待固', unknown: '暂无独立记录' };
export type PulseConcept = {
  conceptId: string;
  state: keyof typeof pulseLabels;
  history?: { kind: 'recent-error' | 'prior-stable'; href: string };
  candidate?: { key: string; issue: (requestId: string) => Promise<{ id: string }> };
};
export type PulseRows = Map<string, PulseConcept[]>;
export type PulseReader = (signal: AbortSignal) => Promise<PulseRows>;

function fixedHistory(anchor: unknown): PulseConcept['history'] {
  if (
    !isRecord(anchor) ||
    (anchor.kind !== 'recent-error' && anchor.kind !== 'prior-stable') ||
    typeof anchor.href !== 'string' ||
    !anchor.href.startsWith('/materials/records/')
  )
    return undefined;
  try {
    const url = new URL(anchor.href, location.origin);
    const ref = sourceRefV1(safeParseJson(url.searchParams.get('ref')));
    if (
      url.origin === location.origin &&
      ref &&
      (ref.anchor.kind === 'question' || ref.anchor.kind === 'answer-slot') &&
      url.pathname === '/materials/records/' + ref.fact.id
    ) {
      return { kind: anchor.kind, href: url.pathname + url.search + url.hash };
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

export function pulseRows(page: Page, batch: unknown): PulseRows {
  const result: PulseRows = new Map();
  if (
    page.archived ||
    typeof page.accessEpoch !== 'string' ||
    !page.purpose?.some(p => p === 'teaching' || p === 'all') ||
    !isRecord(batch) ||
    typeof batch.asOf !== 'string' ||
    !Number.isFinite(Date.parse(batch.asOf)) ||
    !Array.isArray(batch.blocks)
  )
    return result;
  const knownBlocks = new Set(page.blocks.map(b => b.id));
  for (const entry of batch.blocks) {
    if (!isRecord(entry) || !isRecord(entry.page)) continue;
    const w = entry.page;
    if (
      w.id !== page.id ||
      w.rev !== page.rev ||
      w.accessEpoch !== page.accessEpoch ||
      typeof entry.blockId !== 'string' ||
      !knownBlocks.has(entry.blockId) ||
      !Array.isArray(entry.concepts)
    )
      continue;
    const concepts: PulseConcept[] = [];
    for (const item of entry.concepts) {
      if (
        !isRecord(item) ||
        typeof item.conceptId !== 'string' ||
        !item.conceptId ||
        typeof item.state !== 'string' ||
        !Object.hasOwn(pulseLabels, item.state) ||
        (item.state === 'unknown' && item.reason !== 'no-independent-evidence')
      )
        continue;
      const history = item.state === 'unknown' ? undefined : fixedHistory(item.anchor);
      const key =
        item.state !== 'unknown' && isRecord(item.candidate) && typeof item.candidate.key === 'string' ? item.candidate.key : undefined;
      concepts.push({
        conceptId: item.conceptId,
        state: item.state as PulseConcept['state'],
        ...(history ? { history } : {}),
        ...(key && page.id
          ? {
              candidate: {
                key,
                issue: requestId =>
                  api(`/textbooks/${encodeURIComponent(page.id)}/pulse/questions`, { method: 'POST', body: { requestId, key } }),
              },
            }
          : {}),
      });
    }
    result.set(entry.blockId, concepts);
  }
  return result;
}
