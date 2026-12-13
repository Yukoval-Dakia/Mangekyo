import type { FactId } from '@mangekyo/kernel';

export type MinefieldMistakeCrystal = {
  readonly id: string; readonly conceptId: string; readonly rule: string; readonly sourceCount?: number;
};
export type MinefieldThoughtPin = {
  readonly id: string; readonly rev?: number; readonly note: string;
};
export type TextbookMinefieldPayload = {
  readonly pitfalls: readonly { readonly id: string; readonly title: string; readonly detail: string }[];
  readonly thoughtPins: readonly { readonly id: string; readonly note: string }[];
  readonly mistakeCrystals: readonly {
    readonly id: string; readonly conceptId: string; readonly conceptTitle: string;
    readonly rule: string; readonly sourceCount: number;
  }[];
};
export type MinefieldPageRef = {
  readonly id: string; readonly rev: number; readonly accessEpoch: string;
  readonly blocks: readonly { readonly id: string; readonly body?: unknown }[];
};
type PulseConceptEntry = {
  readonly conceptId: string; readonly state: string; readonly anchor?: { readonly kind: string; readonly href: string };
};
type PulsePayload = { readonly blocks?: readonly { readonly concepts?: readonly PulseConceptEntry[] }[] };

const INLINE_PIN_RE = /\[pin:([^\]]+)\]/u;
const WEAK_STATES = new Set(['decaying', 'fragile', 'weak']);

export function pickMinefieldText(value: unknown, keys: readonly string[]): string | null {
  const v = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  for (const key of keys) if (v && typeof v[key] === 'string' && v[key].trim()) return v[key].trim();
  return null;
}

export function deterministicMinefieldCreatedAt(value: Record<string, unknown>): string {
  for (const key of ['createdAt', 'recordedAt', 'updatedAt']) {
    if (typeof value[key] === 'string' && !Number.isNaN(Date.parse(value[key]))) return value[key];
  }
  return '1970-01-01T00:00:00.000Z';
}

export function collectMinefieldConceptIds(
  blockConceptIds: readonly FactId[],
  masteryPulse?: unknown,
  limit = 12,
): readonly FactId[] {
  const pulseBlocks = (masteryPulse as PulsePayload | undefined)?.blocks ?? [];
  const conceptIds = new Set<FactId>(blockConceptIds);
  for (const block of pulseBlocks) {
    for (const c of block.concepts ?? []) if (c.conceptId) conceptIds.add(c.conceptId as FactId);
  }
  return [...conceptIds].slice(0, limit);
}

export type TextbookMinefieldInput = {
  readonly page: MinefieldPageRef;
  readonly masteryPulse?: unknown;
  readonly conceptTitles?: ReadonlyMap<string, string>;
  readonly thoughtPins?: readonly MinefieldThoughtPin[];
  readonly mistakeCrystals?: readonly MinefieldMistakeCrystal[];
};

/** Pure projection for the explicitly opened textbook minefield (<= 6 items each, never writes mastery). */
export function projectTextbookMinefield(input: TextbookMinefieldInput): TextbookMinefieldPayload {
  const pulseBlocks = (input.masteryPulse as PulsePayload | undefined)?.blocks ?? [];
  const conceptTitles = input.conceptTitles ?? new Map<string, string>();
  const pinsByKey = new Map<string, { id: string; note: string }>();
  for (const pin of input.thoughtPins ?? []) {
    const k = pin.rev === undefined ? `pin:${pin.id}` : `${pin.id}:${pin.rev}`;
    if (!pinsByKey.has(k)) pinsByKey.set(k, { id: pin.id, note: pin.note });
  }
  for (const block of input.page.blocks) {
    const note = pickMinefieldText(block.body, ['text'])?.match(INLINE_PIN_RE)?.[1]?.trim();
    if (note && !pinsByKey.has(`inline:${block.id}`)) pinsByKey.set(`inline:${block.id}`, { id: `block-pin-${block.id}`, note });
  }
  const titleOf = (id: string) => conceptTitles.get(id) ?? id;
  const mistakeCrystals = (input.mistakeCrystals ?? []).map(c => ({
    ...c, conceptTitle: titleOf(c.conceptId), sourceCount: c.sourceCount ?? 0,
  }));
  const pitfalls = new Map<string, { id: string; title: string; detail: string }>();
  for (const block of pulseBlocks) {
    for (const c of block.concepts ?? []) {
      const isRecentErr = c.anchor?.kind === 'recent-error';
      if (pitfalls.has(c.conceptId) || (!isRecentErr && !WEAK_STATES.has(c.state))) continue;
      if (mistakeCrystals.some(m => m.conceptId === c.conceptId)) continue;
      const detail = isRecentErr
        ? '近期存在真实错题记录，考前建议优先核对条件与边界。'
        : c.state === 'decaying' ? '临近遗忘阈值，考前建议先做一次原位抽背巩固。' : '当前处于薄弱/易波动区间，建议先做一次原位抽背。';
      pitfalls.set(c.conceptId, { id: c.conceptId, title: titleOf(c.conceptId), detail });
    }
  }
  return {
    pitfalls: [...pitfalls.values()].slice(0, 6),
    thoughtPins: [...pinsByKey.values()].slice(0, 6),
    mistakeCrystals: mistakeCrystals.slice(0, 6),
  };
}
