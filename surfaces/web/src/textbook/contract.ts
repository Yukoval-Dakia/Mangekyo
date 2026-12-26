import type { ExampleContrasts } from '@mangekyo/presentation-runtime/worked-example';
import type { TextbookBlock, TextbookBlockBody, TextbookPage } from '../../../../modules/content/views/textbook-page.ts';
import type { TextbookEdit } from '../../../../modules/content/views/textbook-edits.ts';
import type { ElasticBlockView, TextbookZoomLevel } from './ElasticTextbookWidgets.tsx';
import type { TextbookLinkedConcept } from '../api';
import type { PulseReader, PulseRows } from './pulse-projection.ts';

export type { TextbookBlock as Block, TextbookBlockBody as Body };
export type Edit = Extract<TextbookEdit, { kind: 'rewrite' | 'insert' | 'move' | 'delete_block' }>;
export type QuickEdit = Edit | Extract<TextbookEdit, { kind: 'learner_reflection_pin' }>;
export type ReflectionPatch = Omit<Extract<QuickEdit, { kind: 'learner_reflection_pin' }>, 'decision'> & {
  readonly thoughtPin: string; readonly sourceLabel: string; readonly sticky: boolean;
};
export type PageMinefieldCrystal = {
  readonly id: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly rule: string;
  readonly sourceCount: number;
};
export type PageMinefieldInput = {
  readonly pitfalls?: readonly { readonly id: string; readonly title: string; readonly detail: string }[];
  readonly thoughtPins?: readonly { readonly id: string; readonly note: string }[];
  readonly mistakeCrystals?: readonly PageMinefieldCrystal[];
};
export type DogEarRef = { readonly id: string; readonly rev: number };
export type Page = TextbookPage & {
  readonly exampleContrasts?: ExampleContrasts;
  reflections?: { pending: readonly ReflectionPatch[]; pinned: readonly ReflectionPatch[] };
  id: string;
  rev: number;
  purpose?: readonly string[];
  accessEpoch?: string;
  minefield?: PageMinefieldInput;
  preExamCalmShield?: boolean;
  dogEaredMap?: Readonly<Record<string, DogEarRef>>;
  elastic?: {
    blocks?: readonly ElasticBlockView[]; suppressDiffs?: boolean;
    recommendedZoom?: TextbookZoomLevel; autoThinnedCount?: number; autoThinSummary?: string;
  };
  pulse?: { initial: PulseRows; read: PulseReader };
  linkedConcepts?: readonly TextbookLinkedConcept[];
  curiosityEcho?: import('../CuriosityEcho').Echo | null;
  transitionPrimer?: import('./TransitionPrimerStrip.tsx').TransitionPrimerView | null;
};
export type Address = { id: string; rev?: number; block?: string; warmStart?: string; warmRev?: number };
export const seenKey = (id: string) => `mangekyo-textbook-seen:${id}`;

export function link(address: Address) {
  const parts = new URLSearchParams({ textbook: address.id });
  if (address.rev !== undefined) parts.set('rev', String(address.rev));
  if (address.block) parts.set('block', address.block);
  if (address.warmStart) parts.set('warmStart', address.warmStart);
  if (address.warmRev) parts.set('warmRev', String(address.warmRev));
  return '#' + parts.toString();
}

export function fromHash(defaultId: string): Address {
  const parts = new URLSearchParams(location.hash.slice(1));
  const query = new URLSearchParams(location.search);
  const legacy = !parts.has('textbook');
  const rev = parts.get('rev') ?? (legacy ? query.get('rev') : null);
  const block = parts.get('block') ?? (legacy ? query.get('block') : null);
  const warmStart = parts.get('warmStart');
  return {
    id: parts.get('textbook') ?? query.get('id') ?? defaultId,
    ...(warmStart ? { warmStart } : {}),
    ...(warmStart && parts.has('warmRev') ? { warmRev: Number(parts.get('warmRev')) } : {}),
    ...(rev === null ? {} : { rev: Number(rev) }), ...(block ? { block } : {}),
  };
}
