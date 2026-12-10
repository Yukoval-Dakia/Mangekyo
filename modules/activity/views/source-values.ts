import {
  isSourceFactId,
  sourceRefV1,
  type SourceAnchorV1,
  type SourceFactRef,
  type SourceRefV1,
} from '@mangekyo/contracts/source-ref';
import type { FactSnapshot } from '@mangekyo/kernel';
import { tryOr } from './validation.ts';

export { isSourceFactId, sourceRefV1, type SourceAnchorV1, type SourceFactRef, type SourceRefV1 };

export const sourceReference = (fact: FactSnapshot, anchor: SourceAnchorV1): SourceRefV1 => ({
  v: 1,
  fact: { id: fact.ref.id, rev: fact.ref.rev, type: fact.type },
  anchor,
});

export const parseLearningReference = (input: string): string | SourceRefV1 | undefined =>
  isSourceFactId(input) ? input : tryOr(() => sourceRefV1(JSON.parse(input)));
