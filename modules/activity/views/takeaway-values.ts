import { commandId, factId, type CommandId, type FactId, type Tick } from '@mangekyo/kernel';
import { helpRef, type HelpRef } from './help-exposure-values.ts';
import {
  isPositiveRevision, isTick, ITEM_ID_PATTERN, optionalRecord, patternParser, REQUEST_ID_PATTERN, textValue, tryOr, utcTimestamp,
} from './validation.ts';
import { object } from './study-values.ts';

export const saveOwnWordsTakeawayCommand = 'activity.saveOwnWordsTakeaway';
export const withdrawOwnWordsTakeawayCommand = 'activity.withdrawOwnWordsTakeaway';
export const ownWordsClaimType = 'activity.ownWordsTakeaway';
const takeawayTextLimit = 60;

type OwnWordsTakeawayBinding = {
  readonly paperId: FactId; readonly attempt: HelpRef; readonly itemId: string;
  readonly requestId: string; readonly text: string; readonly savedAt?: string;
};
export type OwnWordsConceptWitness = { readonly id: FactId; readonly rev: number; readonly accessEpoch: Tick };

export const text = (value: unknown): string =>
  textValue(value, () => new Error('口诀须为 60 字以内的文字。'), { limit: takeawayTextLimit, preserveWhitespace: true });
export const requestId = patternParser(REQUEST_ID_PATTERN, () => new Error('口诀请求标识无效。'));
export const itemId = patternParser(ITEM_ID_PATTERN, () => new Error('口诀题位无效。'));
const reqFactId = (v: unknown) => factId(typeof v === 'string' ? v : '');

function conceptWitness(value: unknown): OwnWordsConceptWitness {
  const row = object(value);
  const id = typeof row.id === 'string' ? factId(row.id) : undefined;
  if (!id || !isPositiveRevision(row.rev) || !isTick(row.accessEpoch)) throw new Error('口诀概念锚点无效。');
  return { id, rev: row.rev, accessEpoch: row.accessEpoch };
}

function ownWordsTakeawayBinding(input: unknown): OwnWordsTakeawayBinding {
  const row = object(input);
  const savedAt = row.savedAt === undefined ? undefined : utcTimestamp(row.savedAt, () => new Error('口诀保存时间无效。'), true);
  return {
    paperId: reqFactId(row.paperId), attempt: helpRef(row.attempt), itemId: itemId(row.itemId),
    requestId: requestId(row.requestId), text: text(row.text), ...(savedAt ? { savedAt } : {}),
  };
}

export function saveOwnWordsTakeawayInput(input: unknown) {
  const row = object(input);
  return {
    id: reqFactId(row.id), binding: ownWordsTakeawayBinding(row.binding),
    ...(row.concept === undefined ? {} : { concept: conceptWitness(row.concept) }),
  };
}

export function withdrawOwnWordsTakeawayInput(input: unknown) {
  const row = object(input);
  return { id: reqFactId(row.id), token: commandId(typeof row.token === 'string' ? row.token : '') };
}

export function ownWordsClaim(
  binding: OwnWordsTakeawayBinding, concept: OwnWordsConceptWitness | undefined, attemptAccessEpoch: Tick,
) {
  const attemptBasis = { id: binding.attempt.id, rev: binding.attempt.rev, accessEpoch: attemptAccessEpoch };
  return {
    version: 1 as const, authority: 'directive' as const, category: 'claim' as const,
    origin: 'learner' as const, action: 'remember' as const,
    scope: {
      kind: 'object' as const, ...(concept ? { object: concept.id } : {}),
      anchor: { paperId: binding.paperId, itemId: binding.itemId },
      basis: concept ? [{ id: concept.id, rev: concept.rev, accessEpoch: concept.accessEpoch }, attemptBasis] : [attemptBasis],
    },
    evidence_refs: [], supersedes: null, sticky: true as const, text: binding.text, valid_until: null,
    ...(binding.savedAt ? { savedAt: binding.savedAt } : {}),
  };
}

export function isOwnWordsClaim(
  value: unknown, conceptId?: FactId, attemptId?: FactId, paperId?: FactId, targetItemId?: string,
): boolean {
  return tryOr(() => {
    const row = object(value);
    const scope = object(row.scope);
    const basis = Array.isArray(scope.basis) ? scope.basis : [];
    const anchor = optionalRecord(scope.anchor);
    const objectId = scope.object === undefined || typeof scope.object === 'string' ? scope.object as string | undefined : undefined;
    if (scope.object !== undefined && objectId === undefined) return false;
    const validSavedAt = row.savedAt === undefined || Boolean(utcTimestamp(row.savedAt, () => new Error('invalid'), true));
    return validSavedAt && row.version === 1 && row.authority === 'directive' && row.category === 'claim' &&
      row.origin === 'learner' && row.action === 'remember' && row.sticky === true &&
      row.valid_until === null && typeof row.text === 'string' && row.text.trim() !== '' &&
      row.text.length <= takeawayTextLimit && Array.isArray(row.evidence_refs) &&
      row.evidence_refs.length === 0 && row.supersedes === null && scope.kind === 'object' &&
      (!conceptId || objectId === conceptId) &&
      (targetItemId === undefined || (anchor?.itemId === targetItemId && anchor?.paperId === paperId)) &&
      (objectId === undefined || basis.some(item => optionalRecord(item)?.id === objectId)) &&
      (!attemptId || basis.some(item => object(item).id === attemptId));
  }) === true;
}

export function ownWordsTakeawayValue(input: unknown) {
  if (!isOwnWordsClaim(input)) throw new Error('自留口诀记录无效。');
  return input;
}
