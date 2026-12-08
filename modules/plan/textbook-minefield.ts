import type { FactId, Revision, Tick } from '@mangekyo/kernel';

export type MinefieldMistakeCrystal = {
  readonly id: string; readonly conceptId: string; readonly rule: string; readonly sourceCount?: number;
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

export type TextbookMinefieldProjectInput = {
  readonly page: MinefieldPageRef; readonly masteryPulse?: unknown;
  readonly blockEdges: readonly FactId[]; readonly explainsEdges: readonly FactId[];
  readonly readBlockConceptIds: (blockId: string) => Promise<readonly FactId[]>;
  readonly readConceptFact: (conceptId: FactId) => Promise<{
    readonly ref: { readonly id: FactId; readonly rev: Revision }; readonly accessEpoch: Tick; readonly value: unknown;
  }>;
  readonly readThoughtPins: (concept: {
    readonly conceptId: FactId; readonly rev: Revision; readonly accessEpoch: Tick; readonly authorization: string;
  }) => Promise<readonly { readonly ref: { readonly id: string; readonly rev: number }; readonly text: string }[]>;
  readonly readMistakeCrystals?: (conceptIds: readonly FactId[]) => Promise<readonly MinefieldMistakeCrystal[]>;
  readonly isUnavailable: (error: unknown) => boolean;
};

/** Authorized read-only projection for the explicitly opened textbook minefield (<= 6 items each, never writes mastery). */
export async function projectTextbookMinefield(input: TextbookMinefieldProjectInput): Promise<TextbookMinefieldPayload> {
  const pulseBlocks = (input.masteryPulse as PulsePayload | undefined)?.blocks ?? [];
  const conceptIds = new Set<FactId>();
  if (input.blockEdges.length <= 128) {
    for (const block of input.page.blocks) {
      for (const id of await input.readBlockConceptIds(block.id).catch(() => [] as readonly FactId[])) conceptIds.add(id);
    }
  }
  for (const block of pulseBlocks) {
    for (const c of block.concepts ?? []) if (c.conceptId) conceptIds.add(c.conceptId as FactId);
  }
  const topConcepts = [...conceptIds].slice(0, 12);
  const conceptTitles = new Map<string, string>();
  const pinsByKey = new Map<string, { id: string; note: string }>();
  const authorization = `textbook-minefield-l0:${input.page.id}:${input.page.rev}`;
  for (const conceptId of topConcepts) {
    try {
      const fact = await input.readConceptFact(conceptId);
      conceptTitles.set(conceptId, pickMinefieldText(fact.value, ['title', 'name', 'label']) ?? conceptId);
      if (!input.explainsEdges.length || input.explainsEdges.length > 128) continue;
      for (const pin of await input.readThoughtPins({ conceptId, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, authorization })) {
        const k = `${pin.ref.id}:${pin.ref.rev}`;
        if (!pinsByKey.has(k)) pinsByKey.set(k, { id: pin.ref.id, note: pin.text });
      }
    } catch (error) {
      if (!input.isUnavailable(error)) throw error;
    }
  }
  for (const block of input.page.blocks) {
    const note = pickMinefieldText(block.body, ['text'])?.match(INLINE_PIN_RE)?.[1]?.trim();
    if (note && !pinsByKey.has(`inline:${block.id}`)) pinsByKey.set(`inline:${block.id}`, { id: `block-pin-${block.id}`, note });
  }
  const titleOf = (id: string) => conceptTitles.get(id) ?? id;
  const rawCrystals = input.readMistakeCrystals && topConcepts.length
    ? await input.readMistakeCrystals(topConcepts).catch(err => (input.isUnavailable(err) ? [] : Promise.reject(err)))
    : [];
  const crystalsById = new Map<string, { id: string; conceptId: string; conceptTitle: string; rule: string; sourceCount: number }>();
  const crystalRuleByConcept = new Map<string, string>();
  for (const c of rawCrystals) {
    const rule = c.rule.trim();
    if (!rule || crystalsById.has(c.id)) continue;
    crystalsById.set(c.id, { id: c.id, conceptId: c.conceptId, conceptTitle: titleOf(c.conceptId), rule, sourceCount: c.sourceCount ?? 3 });
    if (!crystalRuleByConcept.has(c.conceptId)) crystalRuleByConcept.set(c.conceptId, rule);
  }
  const mistakeCrystals = [...crystalsById.values()];
  const pitfalls = new Map<string, { id: string; title: string; detail: string }>();
  for (const block of pulseBlocks) {
    for (const c of block.concepts ?? []) {
      const isRecentErr = c.anchor?.kind === 'recent-error';
      if (pitfalls.has(c.conceptId) || (!isRecentErr && !WEAK_STATES.has(c.state))) continue;
      const fallback = isRecentErr
        ? '近期存在真实错题记录，考前建议优先核对条件与边界。'
        : c.state === 'decaying' ? '临近遗忘阈值，考前建议先做一次原位抽背巩固。' : '当前处于薄弱/易波动区间，建议先做一次原位抽背。';
      const detail = crystalRuleByConcept.get(c.conceptId) ?? fallback;
      pitfalls.set(c.conceptId, { id: c.conceptId, title: titleOf(c.conceptId), detail });
    }
  }
  for (const c of mistakeCrystals) {
    if (!pitfalls.has(c.conceptId) && !pitfalls.has(c.id)) pitfalls.set(c.id, { id: c.id, title: c.conceptTitle, detail: c.rule });
  }
  return {
    pitfalls: [...pitfalls.values()].slice(0, 6),
    thoughtPins: [...pinsByKey.values()].slice(0, 6),
    mistakeCrystals: mistakeCrystals.slice(0, 6),
  };
}
