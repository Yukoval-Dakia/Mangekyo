import { factId, snapshotFactReaders, type FactId, type ReadTransaction, type Revision, type Tick } from '../../kernel/src/index.ts';
import {
  bindPulseReader, isTextbookPulseUnavailable, textbookPulseKnowledgeEdges,
} from '../../modules/activity/textbook-pulse-evidence.ts';
import { readTextbookBlockConcepts } from '../../modules/content/textbook-mastery-pulse.ts';
import { readThoughtPinsByConcept, thoughtPinPurpose } from '../../modules/content/thought-pin.ts';
import { checkStudioNotionFact, type CheckNotionRead } from './notion.ts';

type PulseConceptEntry = {
  readonly conceptId: string;
  readonly state: string;
  readonly anchor?: { readonly kind: string; readonly href: string };
};
type PulsePayload = { readonly blocks?: readonly { readonly concepts?: readonly PulseConceptEntry[] }[] };

export type TextbookMinefieldPayload = {
  readonly pitfalls: readonly { readonly id: string; readonly title: string; readonly detail: string }[];
  readonly thoughtPins: readonly { readonly id: string; readonly note: string }[];
};

function pickText(value: unknown, keys: readonly string[]): string | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  for (const key of keys) {
    if (typeof v[key] === 'string' && v[key].trim()) return v[key].trim();
  }
  return null;
}

function deterministicCreatedAt(value: Record<string, unknown>): string {
  for (const key of ['createdAt', 'recordedAt', 'updatedAt']) {
    const raw = value[key];
    if (typeof raw === 'string' && !Number.isNaN(Date.parse(raw))) return raw;
  }
  return '1970-01-01T00:00:00.000Z';
}

/**
 * Authorized runtime projection feeding `Page.minefield` (`ExamMinefieldPanel`) with real
 * learner thought pins (`readThoughtPinsByConcept`) and recent-error/fragile concept pitfalls.
 * Strictly read-only, storage-authorized (including remote Notion confirmation), never writes `observed`.
 */
export async function readTextbookMinefield(
  tx: ReadTransaction,
  check: CheckNotionRead,
  page: {
    readonly id: string; readonly rev: number; readonly accessEpoch: string;
    readonly purpose: readonly string[]; readonly blocks: readonly { readonly id: string }[];
    readonly archived?: boolean;
  },
  masteryPulse?: unknown,
): Promise<{ readonly minefield: TextbookMinefieldPayload } | Record<string, never>> {
  if (page.archived || !page.purpose.some(p => p === thoughtPinPurpose || p === 'all')) return {};
  const snapshot = snapshotFactReaders(tx);
  const own = (fact: { ref: { learner: string } }) => fact.ref.learner === tx.learner;
  const read = bindPulseReader(snapshot(thoughtPinPurpose, own), async fact => {
    await checkStudioNotionFact(tx, fact, thoughtPinPurpose, 'learner', async source => (await check(source), fact));
  });
  const baseAccess = {
    learner: tx.learner, purpose: thoughtPinPurpose, recipient: tx.learner, read,
    isUnavailable: isTextbookPulseUnavailable,
    preloadFollowingEdges: (ids: readonly FactId[]) => read.preloadFollowing(ids),
  };

  const edgeRows = await textbookPulseKnowledgeEdges(tx, thoughtPinPurpose);
  const allBlockEdges = edgeRows.filter(r => r.kind === 'explains' || r.kind === 'maps_to_chapter').map(r => r.id);
  const allExplainsEdges = edgeRows.filter(r => r.kind === 'explains').map(r => r.id);

  const conceptIds = new Set<FactId>();
  const pagePin = { id: factId(page.id), rev: page.rev as Revision, accessEpoch: page.accessEpoch as Tick };
  if (allBlockEdges.length <= 128) {
    for (const block of page.blocks) {
      await readTextbookBlockConcepts(baseAccess as never, {
        block: { ...pagePin, blockId: block.id },
        edges: { complete: true, edgeIds: allBlockEdges },
      }, proof => {
        for (const link of proof.concepts) conceptIds.add(link.conceptId);
      }).catch(() => undefined);
    }
  }

  const conceptTitles = new Map<string, string>();
  const thoughtPins: { id: string; note: string }[] = [];
  const seenPins = new Set<string>();
  const gate = { kind: 'explicit-l0' as const, authorization: `textbook-minefield:${page.id}:${page.rev}` };

  for (const conceptId of [...conceptIds].slice(0, 12)) {
    try {
      const conceptFact = await read.fact(conceptId, { mode: 'following' });
      conceptTitles.set(conceptId, pickText(conceptFact.value, ['title', 'name', 'label']) ?? conceptId);
      if (!allExplainsEdges.length || allExplainsEdges.length > 128) continue;
      const pins = await readThoughtPinsByConcept(
        {
          ...baseAccess,
          read: read as never,
          authorize: async () => true,
          readNote: async ({ source }) => {
            const noteFact = await read.fact(source.id, { mode: 'pinned', rev: source.rev });
            const { rows: [meta] } = await tx.query<{ sticky: boolean }>(
              `SELECT sticky FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=$3 AND kind='value'`,
              [tx.learner, source.id, source.rev],
            );
            const text = pickText(noteFact.value, ['text', 'markdown', 'title']);
            if (!meta?.sticky || !text) return undefined;
            const raw = noteFact.value as Record<string, unknown>;
            return {
              ref: noteFact.ref, text, sticky: true, purpose: noteFact.purpose,
              accessEpoch: noteFact.accessEpoch, createdAt: deterministicCreatedAt(raw),
              ...(raw.source !== undefined ? { source: raw.source as never } : {}),
            };
          },
        },
        {
          conceptId,
          concept: { id: conceptFact.ref.id, rev: conceptFact.ref.rev, accessEpoch: conceptFact.accessEpoch },
          edgeIds: allExplainsEdges,
          gate,
        },
      );
      for (const pin of pins) {
        const key = `${pin.ref.id}:${pin.ref.rev}`;
        if (seenPins.has(key)) continue;
        seenPins.add(key);
        thoughtPins.push({ id: pin.ref.id, note: pin.text });
      }
    } catch (error) {
      if (!isTextbookPulseUnavailable(error)) throw error;
    }
  }

  const pitfalls: { id: string; title: string; detail: string }[] = [];
  const seenPitfalls = new Set<string>();
  for (const block of (masteryPulse as PulsePayload | undefined)?.blocks ?? []) {
    for (const c of block.concepts ?? []) {
      if (seenPitfalls.has(c.conceptId)) continue;
      const isRecentErr = c.anchor?.kind === 'recent-error';
      if (!isRecentErr && c.state !== 'weak' && c.state !== 'fragile') continue;
      seenPitfalls.add(c.conceptId);
      pitfalls.push({
        id: c.conceptId,
        title: conceptTitles.get(c.conceptId) ?? c.conceptId,
        detail: isRecentErr ? '近期存在真实错题记录，考前建议优先核对条件与边界。' : '当前处于薄弱/易波动区间，建议先做一次原位抽背。',
      });
    }
  }

  if (!pitfalls.length && !thoughtPins.length) return {};
  return { minefield: { pitfalls: pitfalls.slice(0, 6), thoughtPins: thoughtPins.slice(0, 6) } };
}
