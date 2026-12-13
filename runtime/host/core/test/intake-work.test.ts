import { expect, it } from 'vitest';
import type { FactSnapshot } from '@mangekyo/kernel/host-api';
import { sameIntakeWorkSnapshot } from '../intake-lifecycle.ts';

const snapshot = (id: string, rev = 1, accessEpoch = '0') => ({ ref: { id, rev }, accessEpoch }) as FactSnapshot;
const frozen = { document: snapshot('document'), material: snapshot('material') };

it.each(['document', 'material'] as const)('stops intake after a %s replacement, edit or authorization change', field => {
  const changed = (next: FactSnapshot) => ({ ...frozen, [field]: next });
  expect(sameIntakeWorkSnapshot(null, frozen, true)).toBe(false);
  expect(sameIntakeWorkSnapshot(frozen, frozen, true)).toBe(true);
  expect(sameIntakeWorkSnapshot(changed(snapshot('other')), frozen)).toBe(false);
  expect(sameIntakeWorkSnapshot(changed(snapshot(field, 2)), frozen)).toBe(false);
  const revoked = changed(snapshot(field, 1, '1'));
  expect(sameIntakeWorkSnapshot(revoked, frozen)).toBe(true);
  expect(sameIntakeWorkSnapshot(revoked, frozen, true)).toBe(false);
});
