import {
  FactNotFoundError, FactReadDeniedError, factId, learnerId, stableId,
  type FactId, type FactSnapshot, type Revision, type Tick,
} from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import { AssetBasisError, checkQuestionTeachingSources, type AssetBasis } from '../views/asset-contract.ts';

type Row = { type: string; value: unknown; purpose: string[]; rev?: number };
const learner = learnerId('01KFS4AAA00000000000000000'), rev = 1 as Revision, teaching = ['storage', 'teaching'];
const id = (key: string) => factId(stableId('asset-sources', key));
const witness = (key: string, type: string): AssetBasis => ({ id: id(key), rev, epoch: '0', type });
const member = witness('annotation', 'activity.passageAnnotation');
const material: Row = { type: 'activity.textMaterial', value: { title: 'M', text: 'M' }, purpose: ['storage'] };

function reader(rows: Record<string, Row>, held: readonly FactId[] = []) {
  const snap = (raw: FactId, row: Row) => ({
    ref: { learner, id: raw, rev: (row.rev ?? 1) as Revision }, type: row.type, accessEpoch: '0' as Tick,
    value: row.value, purpose: row.purpose,
  }) as FactSnapshot;
  return { async fact(raw: FactId, options: { mode: 'pinned' | 'following'; rev?: number; requirePurpose?: string }) {
    const target = held.find(t => raw === factId(stableId('memory-hold', t)));
    if (target) return snap(raw, { type: 'companion.memoryHold', value: { target, held: true }, purpose: ['storage'] });
    const row = rows[raw];
    if (!row || (options.mode === 'pinned' && options.rev !== (row.rev ?? 1))) throw new FactNotFoundError('missing');
    if (options.requirePurpose && !row.purpose.includes(options.requirePurpose) && !row.purpose.includes('all'))
      throw new FactReadDeniedError('purpose', 'denied');
    return snap(raw, row);
  } };
}

const check = (rows: Record<string, Row>, basis: AssetBasis[], held: readonly FactId[] = []) =>
  checkQuestionTeachingSources(reader(rows, held), { basis });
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

it('teaching 批注不得穿透仅 storage 的底层材料', async () => {
  await expect(check({ [id('annotation')]: annotation(), [id('material')]: material }, [member]))
    .rejects.toBeInstanceOf(AssetBasisError);
  await expect(check({ [id('annotation')]: annotation(), [id('material')]: { ...material, purpose: teaching } }, [member]))
    .resolves.toBeUndefined();
});

it('批注 deleted 或所在来源暂缓时拒绝教学授权', async () => {
  const rows = { [id('annotation')]: annotation({ deleted: true }), [id('material')]: { ...material, purpose: teaching } };
  await expect(check(rows, [member])).rejects.toBeInstanceOf(AssetBasisError);
  rows[id('annotation')] = annotation();
  await expect(check(rows, [member], [id('annotation')])).rejects.toBeInstanceOf(AssetBasisError);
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
  await expect(check({ ...base, [id('material')]: { ...material, purpose: teaching } }, [patternWitness]))
    .resolves.toBeUndefined();
  await expect(check({ ...base, [id('material')]: material }, [patternWitness])).rejects.toThrow();
  for (const extra of [{ withdrawn: true }, { mergedIntoId: id('withdrawn') }]) {
    const rows = build(extra);
    if (extra.mergedIntoId) rows[id('withdrawn')] = patternRow({ withdrawn: true });
    await expect(check(rows, [patternWitness])).rejects.toBeInstanceOf(AssetBasisError);
  }
});
