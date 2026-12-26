import { factId, stableId, type FactId, type Revision } from '@mangekyo/kernel';
import { assetHistory, type AssetRow as Row } from './fixtures/history.ts';
import { expect, it } from 'vitest';
import { AssetBasisError, checkQuestionTeachingSources, type AssetBasis } from '../views/asset-contract.ts';

const rev = 1 as Revision, teaching = ['storage', 'teaching'];
const id = (key: string) => factId(stableId('asset-sources', key));
const witness = (key: string, type: string): AssetBasis => ({ id: id(key), rev, epoch: '0', type });
const member = witness('annotation', 'activity.passageAnnotation');
const material: Row = { type: 'activity.textMaterial', value: { title: 'M', text: 'M' }, purpose: ['storage'] };

const check = (rows: Record<string, Row>, basis: AssetBasis[], held?: FactId) => {
  const read = assetHistory(held ? { ...rows, [stableId('memory-hold', held)]: {
    type: 'companion.memoryHold', value: { target: held, held: true }, purpose: ['storage'],
  } } : rows);
  return checkQuestionTeachingSources(read, { basis });
};
const annotation = (extra: Record<string, unknown> = {}): Row => ({
  type: 'activity.passageAnnotation', purpose: teaching,
  value: { annotationId: id('note'), sourceId: id('material'), kind: 'note',
    basis: [{ id: id('material'), rev: 1, epoch: '0' }], ...extra },
});
const patternRow = (extra: Record<string, unknown> = {}): Row => ({
  type: 'learner.misconceptionPattern', purpose: teaching,
  value: { conceptId: id('concept'), patternKey: 'tag:slip', mergedIntoId: null, withdrawn: false,
    sourceRefs: [{ id: id('check'), rev: 1, accessEpoch: '0', origin: 'activity.interactiveCheck', itemId: 'q1' }],
    ...extra },
});

const publicMaterial = { ...material, purpose: teaching };
it.each([
  ['底层材料仅 storage', material, {}, undefined],
  ['批注已删除', publicMaterial, { deleted: true }, undefined],
  ['批注暂缓', publicMaterial, {}, member.id],
] as const)('教学批注不可穿透%s', async (_, source, change, held) => {
  const rows = { [member.id]: annotation(change), [id('material')]: source };
  await expect(check(rows, [member], held)).rejects.toBeInstanceOf(AssetBasisError);
});

it('批注及底层材料均获授权时允许教学', async () => {
  const rows = { [member.id]: annotation(), [id('material')]: publicMaterial };
  await expect(check(rows, [member])).resolves.toBeUndefined();
});

it('错因模式递归概念依据并拒绝撤回或合并链失效', async () => {
  const patternWitness = witness('pattern', 'learner.misconceptionPattern');
  const build = (pattern: Record<string, unknown>, conceptBasis: AssetBasis[] = []): Record<string, Row> => ({
    [id('concept')]: {
      type: 'content.asset', purpose: teaching,
      value: { kind: 'concept', title: 'C', aliases: [], blocks: [], basis: conceptBasis },
    },
    [id('check')]: { type: 'activity.interactiveCheck', purpose: teaching, value: {} },
    [id('pattern')]: patternRow(pattern),
  });
  const base = build({}, [witness('material', 'activity.textMaterial')]);
  await expect(check({ ...base, [id('material')]: publicMaterial }, [patternWitness]))
    .resolves.toBeUndefined();
  await expect(check({ ...base, [id('material')]: material }, [patternWitness])).rejects.toThrow();
  for (const extra of [{ withdrawn: true }, { mergedIntoId: id('withdrawn') }]) {
    const rows = build(extra);
    if (extra.mergedIntoId) rows[id('withdrawn')] = patternRow({ withdrawn: true });
    await expect(check(rows, [patternWitness])).rejects.toBeInstanceOf(AssetBasisError);
  }
});
