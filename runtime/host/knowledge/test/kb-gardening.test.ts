import { expect, test } from 'vitest';
import { buildKbGardeningPlan } from '@mangekyo/module-companion/views/kb-gardening';
import { mergeGardeningInbox } from '@mangekyo/module-companion/views/kb-gardening-view';
import { a, b, c, e, edge, key, question, restoredRelationship, snapshot } from './fixtures/kb-gardening.ts';

test('MAN-462/605 只对可执行的直接边发一次动作，引用投影不占名额', () => {
  const aux = key('aux');
  const revoke = (id: typeof a, toId = a) =>
    buildKbGardeningPlan({ ...snapshot, edges: [{ ...edge, toId }], revokedIds: new Set([id]) }).green;
  for (const [id, target] of [[b, a], [c, a], [aux, aux]] as const)
    expect(revoke(id, target)).toEqual([]);
  for (const item of [{ sticky: true }, { blockEndpoints: ['toId'] as const }, { fromId: c }])
    expect(buildKbGardeningPlan({ ...snapshot, edges: [{ ...edge, ...item }] }).green).toEqual([]);
  expect(revoke(a)).toMatchObject([{ targetId: e, preview: { goneTargetId: a } }]);
  const textbookPages = [{ id: key('page'), title: '讲义', referencedIds: [a], conceptIds: [a] }];
  expect(buildKbGardeningPlan({ ...snapshot, textbookPages, revokedIds: new Set([a]) }).yellow).toHaveLength(2);
  expect(buildKbGardeningPlan(snapshot).green).toMatchObject([{ targetId: e, preview: { toTargetId: c } }]);
});

test('MAN-602/604 旧回执按现名展示，撤回只抑制原版本的还原边', () => {
  const { action, scan, row, entries, restored, other } = restoredRelationship();
  const plan = buildKbGardeningPlan(scan);
  const read = () => mergeGardeningInbox(plan, { decisions: [], green: [row] }, entries, [], scan).green;
  const { title, reason, undo_token } = read().find(x => x.executed)!;
  expect([title.includes(question), reason.includes('edge.toId'), undo_token]).toEqual([true, false, 'undo']);
  row.result.action.preview = { redirectChain: action.preview.redirectChain! };
  expect(read().find(x => x.executed)?.title).toBe(title);
  entries.get(b)!.revoked = true;
  expect(read().some(x => x.executed)).toBe(false);
  for (const id of [action.actionId, action.actionId.split(':peer:')[0]!]) {
    const effects = { green: [], decisions: [], restoredEdges: new Map([[restored, id]]) };
    expect(mergeGardeningInbox(plan, effects, entries).green.map(x => x.targetId)).toEqual([other]);
    const changed = { ...scan, referenceVersions: new Map(scan.referenceVersions).set(b, '2@1') };
    expect(mergeGardeningInbox(buildKbGardeningPlan(changed), effects, entries).green).toHaveLength(2);
  }
});
