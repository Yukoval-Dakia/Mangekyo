import type { FactId, Revision, Tick } from '@mangekyo/kernel';

export type TextbookMinefieldPayload = {
  readonly pitfalls: readonly { readonly id: string; readonly title: string; readonly detail: string }[];
  readonly thoughtPins: readonly { readonly id: string; readonly note: string }[];
};

export type MinefieldPageRef = {
  readonly id: string;
  readonly rev: number;
  readonly accessEpoch: string;
  readonly blocks: readonly { readonly id: string }[];
};

type PulseConceptEntry = {
  readonly conceptId: string;
  readonly state: string;
  readonly anchor?: { readonly kind: string; readonly href: string };
};
type PulsePayload = { readonly blocks?: readonly { readonly concepts?: readonly PulseConceptEntry[] }[] };

export function pickMinefieldText(value: unknown, keys: readonly string[]): string | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  for (const key of keys) {
    if (typeof v[key] === 'string' && v[key].trim()) return v[key].trim();
  }
  return null;
}

export function deterministicMinefieldCreatedAt(value: Record<string, unknown>): string {
  for (const key of ['createdAt', 'recordedAt', 'updatedAt']) {
    const raw = value[key];
    if (typeof raw === 'string' && !Number.isNaN(Date.parse(raw))) return raw;
  }
  return '1970-01-01T00:00:00.000Z';
}

export type TextbookMinefieldProjectInput = {
  readonly page: MinefieldPageRef;
  readonly masteryPulse?: unknown;
  readonly blockEdges: readonly FactId[];
  readonly explainsEdges: readonly FactId[];
  readonly readBlockConceptIds: (blockId: string) => Promise<readonly FactId[]>;
  readonly readConceptFact: (conceptId: FactId) => Promise<{
    readonly ref: { readonly id: FactId; readonly rev: Revision };
    readonly accessEpoch: Tick;
    readonly value: unknown;
  }>;
  readonly readThoughtPins: (concept: {
    readonly conceptId: FactId;
    readonly rev: Revision;
    readonly accessEpoch: Tick;
    readonly authorization: string;
  }) => Promise<readonly { readonly ref: { readonly id: string; readonly rev: number }; readonly text: string }[]>;
  readonly isUnavailable: (error: unknown) => boolean;
};

/**
 * Pure authorized projection for explicit-L0 Textbook Minefield (`GET /api/textbooks/:ulid/minefield`).
 * Strictly read-only, capped to 6 pitfalls + 6 thought pins, never writes `observed` mastery.
 */
export async function projectTextbookMinefield(
  input: TextbookMinefieldProjectInput,
): Promise<TextbookMinefieldPayload> {
  const conceptIds = new Set<FactId>();
  if (input.blockEdges.length <= 128) {
    for (const block of input.page.blocks) {
      const ids = await input.readBlockConceptIds(block.id).catch(() => [] as readonly FactId[]);
      for (const id of ids) conceptIds.add(id);
    }
  }

  const conceptTitles = new Map<string, string>();
  const thoughtPins: { id: string; note: string }[] = [];
  const seenPins = new Set<string>();
  const authorization = `textbook-minefield-l0:${input.page.id}:${input.page.rev}`;

  for (const conceptId of [...conceptIds].slice(0, 12)) {
    try {
      const conceptFact = await input.readConceptFact(conceptId);
      conceptTitles.set(conceptId, pickMinefieldText(conceptFact.value, ['title', 'name', 'label']) ?? conceptId);
      if (!input.explainsEdges.length || input.explainsEdges.length > 128) continue;
      const pins = await input.readThoughtPins({
        conceptId,
        rev: conceptFact.ref.rev,
        accessEpoch: conceptFact.accessEpoch,
        authorization,
      });
      for (const pin of pins) {
        const key = `${pin.ref.id}:${pin.ref.rev}`;
        if (seenPins.has(key)) continue;
        seenPins.add(key);
        thoughtPins.push({ id: pin.ref.id, note: pin.text });
      }
    } catch (error) {
      if (!input.isUnavailable(error)) throw error;
    }
  }

  const pitfalls: { id: string; title: string; detail: string }[] = [];
  const seenPitfalls = new Set<string>();
  for (const block of (input.masteryPulse as PulsePayload | undefined)?.blocks ?? []) {
    for (const c of block.concepts ?? []) {
      if (seenPitfalls.has(c.conceptId)) continue;
      const isRecentErr = c.anchor?.kind === 'recent-error';
      if (!isRecentErr && c.state !== 'weak' && c.state !== 'fragile') continue;
      seenPitfalls.add(c.conceptId);
      pitfalls.push({
        id: c.conceptId,
        title: conceptTitles.get(c.conceptId) ?? c.conceptId,
        detail: isRecentErr
          ? '近期存在真实错题记录，考前建议优先核对条件与边界。'
          : '当前处于薄弱/易波动区间，建议先做一次原位抽背。',
      });
    }
  }

  return { pitfalls: pitfalls.slice(0, 6), thoughtPins: thoughtPins.slice(0, 6) };
}
