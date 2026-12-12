import { expect, it } from 'vitest';
import { turnClaimData } from './belief.ts';
import { claimRef } from './claim.ts';

it('preserves the original object witnesses and verbatim quote when a turn merges a directive', () => {
  const id = (n: number) => String(n).padStart(26, '0');
  const quote = { id: id(1), rev: 1, accessEpoch: '0', excerpt: ' 先别提示 ', start: 0 };
  const object = { id: id(2), basis: [{ id: id(2), rev: 3, epoch: '7' }] };
  const input = { explicit: true, now: '2026-01-02T03:04:05.000Z', object, quote, supersedes: null };
  const args = { action: 'remember', kind: 'preference', scope: 'current_object' };
  const previous = turnClaimData(args, input);
  const supersedes = claimRef({ id: id(3), rev: 2, accessEpoch: '1' });
  const next = {
    ...input, previous, supersedes, object: { ...object, basis: [{ id: id(2), rev: 4, epoch: '8' }] },
    linkGuard: { decision: 'merge' as const, mergedSourceIds: [id(4), quote.id], targetId: supersedes.id },
  };
  expect(turnClaimData(args, next)).toMatchObject({
    action: 'correct', text: quote.excerpt, source_ids: [quote.id, id(4), supersedes.id],
    scope: { kind: 'object', object: object.id, basis: [{ id: object.id, rev: 3, accessEpoch: '7' }] },
  });
  expect(() => turnClaimData({ ...args, scope: 'general' }, next)).toThrow('对象记忆须保留原学习对象范围和版本依据。');
});
