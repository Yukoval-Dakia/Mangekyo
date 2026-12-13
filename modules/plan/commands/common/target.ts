import { factId, type Revision } from '@mangekyo/kernel';
import { text } from '../../facts/common/fields.ts';
import { integer } from '../../views/validation.ts';

export function target(input: Record<string, unknown>) {
  return { id: factId(text(input.id)), expectedRev: integer(input.expectedRev, 1, 2147483647) as Revision };
}
