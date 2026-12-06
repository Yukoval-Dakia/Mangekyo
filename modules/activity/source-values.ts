import type { FactSnapshot } from '@mangekyo/kernel';
import { isInt32Revision, isUlid, ITEM_ID_PATTERN, optionalRecord, tryOr } from './validation.ts';

export type SourceAnchorV1 =
  | { readonly kind: 'whole' }
  | { readonly kind: 'question'; readonly itemId: string }
  | { readonly kind: 'block'; readonly blockId: string }
  | { readonly kind: 'text'; readonly field: string; readonly start: number; readonly end: number }
  | { readonly kind: 'answer-slot'; readonly itemId: string; readonly slotId: string; readonly path?: readonly (string | number)[] };

type SourceFactRef = { readonly id: string; readonly rev: number; readonly type: string };
export type SourceRefV1 = { readonly v: 1; readonly fact: SourceFactRef; readonly textFact?: SourceFactRef; readonly anchor: SourceAnchorV1 };

export const sourceReference = (fact: FactSnapshot, anchor: SourceAnchorV1): SourceRefV1 =>
  ({ v: 1, fact: { id: fact.ref.id, rev: fact.ref.rev, type: fact.type }, anchor });
export const isSourceFactId = isUlid;

const offset = (input: unknown): input is number => typeof input === 'number' && Number.isSafeInteger(input) && input >= 0;
const identifier = (input: unknown): input is string => typeof input === 'string' && ITEM_ID_PATTERN.test(input);

function sourceFactRef(input: unknown): SourceFactRef | undefined {
  const value = optionalRecord(input);
  return value && isSourceFactId(value.id) && isInt32Revision(value.rev) && identifier(value.type)
    ? { id: value.id, rev: value.rev, type: value.type } : undefined;
}

export function sourceRefV1(input: unknown): SourceRefV1 | undefined {
  const value = optionalRecord(input);
  if (value?.v !== 1) return;
  const fact = sourceFactRef(value.fact);
  const textFact = sourceFactRef(value.textFact);
  const anchor = optionalRecord(value.anchor);
  if (!fact || !anchor || ('textFact' in value && !textFact)) return;
  const header = { v: 1 as const, fact, ...(textFact ? { textFact } : {}) };
  if (anchor.kind === 'whole') return { ...header, anchor: { kind: 'whole' } };
  if (anchor.kind === 'question' && identifier(anchor.itemId)) return { ...header, anchor: { kind: 'question', itemId: anchor.itemId } };
  if (anchor.kind === 'block' && identifier(anchor.blockId)) return { ...header, anchor: { kind: 'block', blockId: anchor.blockId } };
  if (anchor.kind === 'text' && identifier(anchor.field) && offset(anchor.start) && offset(anchor.end) && anchor.start <= anchor.end) {
    return { ...header, anchor: { kind: 'text', field: anchor.field, start: anchor.start, end: anchor.end } };
  }
  if (anchor.kind === 'answer-slot' && identifier(anchor.itemId) && identifier(anchor.slotId)) {
    const { path } = anchor;
    if (path !== undefined && (!Array.isArray(path) || [...path].some(part => typeof part !== 'string' && !offset(part)))) return;
    return { ...header, anchor: { kind: 'answer-slot', itemId: anchor.itemId, slotId: anchor.slotId, ...(path === undefined ? {} : { path: [...path] }) } };
  }
  return undefined;
}

export const parseLearningReference = (input: string): string | SourceRefV1 | undefined =>
  isSourceFactId(input) ? input : tryOr(() => sourceRefV1(JSON.parse(input)));
