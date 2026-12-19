import {
  FactNotFoundError, FactReadDeniedError, factId, learnerId, stableId,
  type FactId, type FactSnapshot, type Revision, type Tick,
} from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import { AssetBasisError, checkQuestionTeachingSources, type AssetBasis } from '../views/asset-contract.ts';

type Row = { type: string; value: unknown; purpose: string[]; rev?: number };
const learner = learnerId('01KFS4AAA00000000000000000');
const id = (key: string) => factId(stableId('asset-sources', key));
const rev = 1 as Revision;
const member: AssetBasis = { id: id('annotation'), rev, epoch: '0', type: 'activity.passageAnnotation' };

function reader(rows: Record<string, Row>, held: readonly FactId[] = []) {
  return { async fact(raw: FactId, options: { mode: 'pinned' | 'following'; rev?: number; requirePurpose?: string }) {
    for (const target of held) {
      if (raw === factId(stableId('memory-hold', target))) {
        return {
          ref: { learner, id: raw, rev: 1 as Revision }, type: 'companion.memoryHold', accessEpoch: '0' as Tick,
          value: { target, held: true }, purpose: ['storage'],
        } as FactSnapshot;
      }
    }
    const row = rows[raw];
    if (!row || (options.mode === 'pinned' && options.rev !== (row.rev ?? 1))) throw new FactNotFoundError('missing');
    if (options.requirePurpose && !row.purpose.includes(options.requirePurpose) && !row.purpose.includes('all')) {
      throw new FactReadDeniedError('purpose', 'denied');
    }
    return {
      ref: { learner, id: raw, rev: (row.rev ?? 1) as Revision }, type: row.type, accessEpoch: '0' as Tick,
      value: row.value, purpose: row.purpose,
    } as FactSnapshot;
  } };
}

const check = (rows: Record<string, Row>, basis: AssetBasis[], held: readonly FactId[] = []) =>
  checkQuestionTeachingSources(reader(rows, held), { basis });
const teaching = ['storage', 'teaching'];
const material = { type: 'activity.textMaterial', value: { title: 'M', text: 'M' }, purpose: ['storage'] };

function annotation(extra: Record<string, unknown> = {}) {
  return {
    type: 'activity.passageAnnotation', purpose: teaching,
    value: {
      annotationId: id('note'), sourceId: id('material'), kind: 'note', basis: [{ id: id('material'), rev: 1, epoch: '0' }],
      ...extra,
    },
  } satisfies Row;
}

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

function patternFixture(pattern: Record<string, unknown>, conceptBasis: AssetBasis[] = []) {
  const conceptId = id('concept');
  const checkId = id('check');
  const patternId = id('pattern');
  const patternWitness: AssetBasis = { id: patternId, rev, epoch: '0', type: 'learner.misconceptionPattern' };
  const rows: Record<string, Row> = {
    [conceptId]: {
      type: 'content.asset', purpose: teaching,
      value: { kind: 'concept', title: 'C', aliases: [], blocks: [], basis: conceptBasis },
    },
    [checkId]: { type: 'activity.interactiveCheck', purpose: teaching, value: {} },
    [patternId]: {
      type: 'learner.misconceptionPattern', purpose: teaching,
      value: {
        conceptId, patternKey: 'tag:slip', mergedIntoId: null, withdrawn: false,
        sourceRefs: [{ id: checkId, rev: 1, accessEpoch: '0', origin: 'activity.interactiveCheck', itemId: 'q1' }],
        ...pattern,
      },
    },
  };
  return { rows, patternWitness };
}

it('错因模式递归概念依据并拒绝撤回或合并链失效', async () => {
  const materialWitness: AssetBasis = { id: id('material'), rev, epoch: '0', type: 'activity.textMaterial' };
  const base = patternFixture({}, [materialWitness]);
  await expect(check({ ...base.rows, [id('material')]: { ...material, purpose: teaching } }, [base.patternWitness]))
    .resolves.toBeUndefined();
  await expect(check({ ...base.rows, [id('material')]: material }, [base.patternWitness]))
    .rejects.toThrow();
  for (const extra of [{ withdrawn: true }, { mergedIntoId: id('withdrawn') }]) {
    const fixture = patternFixture(extra);
    if (extra.mergedIntoId) {
      fixture.rows[id('withdrawn')] = {
        type: 'learner.misconceptionPattern', purpose: teaching,
        value: {
          conceptId: id('concept'), patternKey: 'tag:slip', mergedIntoId: null, withdrawn: true,
          sourceRefs: [{ id: id('check'), rev: 1, accessEpoch: '0', origin: 'activity.interactiveCheck', itemId: 'q1' }],
        },
      };
    }
    await expect(check(fixture.rows, [fixture.patternWitness])).rejects.toBeInstanceOf(AssetBasisError);
  }
});
