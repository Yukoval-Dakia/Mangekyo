import { afterEach, expect, it, vi } from 'vitest';
import { factId, type FactSnapshot, type Revision } from '@mangekyo/kernel/host-api';
import { validateArtifact } from '../../../../surfaces/shared/presentation/index.ts';
import {
  calcArtifactFactType,
  calcOutputDigest,
  defaultReadArtifactAssessmentWitness,
  hydrateCalcSnapshots, mountArtifact, qualifyArtifactAssessment, sentenceBreakGoldKey,
} from '../presentation-store.ts';

afterEach(() => vi.unstubAllEnvs());

it('MAN-260 refuses new V2 mounts before authorization, including implicit V2', async () => {
  const authorize = vi.fn();
  const view = {
    id: 'legacy', title: '历史图解', fallback: '摘要', revision: 'r1',
    sections: [{ id: 's1', title: '概念', layout: 'stack', nodes: [{ id: 't1', kind: 'text', text: '说明' }] }],
  };
  for (const candidate of [view, { ...view, version: 2 }]) {
    const result = await mountArtifact({} as never, 'turn', 1, { view: candidate }, authorize);
    expect(result).toMatchObject({ code: 'invalid_args', field: 'view.version' });
  }
  expect(authorize).not.toHaveBeenCalled();
});

it('publishes single and multiple solutions only against separate gold rules and scores', () => {
  const prompt = '哪里停顿？';
  const checked = validateArtifact({
    version: 1, id: 'work-passage', revision: 'passage-r1', title: '断句', fallback: prompt,
    sections: [{ id: 'passage', layout: 'stack', title: '原文', nodes: [
      { kind: 'selection', id: 'breaks', label: '断点', layout: 'passage', selected: [], tail: '而笑',
        items: ['有客', '至门', '主人', '问之'].map((label, i) => ({ id: `gap-${i}`, label })),
          },
      { kind: 'action', id: 'submit', label: '交卷', intent: 'submit', inputs: ['breaks'] },
    ],
      },
    ],
  });
  if (!checked.ok) throw new Error(checked.error);
  const ref = { id: factId('EB6C56C66EEF6233C9F1C989E5'), rev: 1 as Revision };
  const key = sentenceBreakGoldKey(checked.view, prompt);
  const publish = (rules: unknown) => qualifyArtifactAssessment(ref, checked.view, prompt, rules, defaultReadArtifactAssessmentWitness);
  const solutions = [['gap-0', 'gap-1'], ['gap-1', 'gap-2'], ['gap-2', 'gap-3'],
  ];
  for (const count of [1, 3]) {
    const rules = { alternatives: solutions.slice(0, count), maxBreaks: 3 };
    const gold = (earned: number) => JSON.stringify({ [key]: { rules, partial: { ids: ['gap-1'], earned } } });
    vi.stubEnv('MANGEKYO_SENTENCE_BREAK_GOLD', gold(50));
    expect(publish(rules).runs.map(run => run.actual.outcomes[0])).toMatchObject([
      ...rules.alternatives.map(() => ({ earned: 100 })), { earned: 0 }, { earned: 50 }, { earned: 0 },
    ]);
    expect(() => publish(rules.alternatives)).toThrow(/独立核验/);
    vi.stubEnv('MANGEKYO_SENTENCE_BREAK_GOLD', gold(99));
    expect(() => publish(rules)).toThrow(/独立核验/);
  }
});

it('hydrates authorized table_json & series_json calcSnapshots while enforcing spoiler guard and <=64KB cap', async () => {
  const seriesId = factId('01K00000000000000000000010');
  const tableId = factId('01K00000000000000000000011');
  const spoilerId = factId('01K00000000000000000000012');
  const hugeId = factId('01K00000000000000000000013');
  const pngId = factId('01K00000000000000000000014');

  const seriesVal = {
    kind: 'calc_artifact',
    handle: '@calc_fit',
    mediaKind: 'series_json',
    content: JSON.stringify({ x: [0, 1, 2], y: [1, 3, 5] }),
  };
  const tableVal = {
    kind: 'calc_artifact',
    handle: '@calc_tbl',
    mediaKind: 'table_json',
    content: 'x,y\n0,1\n1,3',
    table: [
      ['x', 'y'],
      ['0', '1'],
      ['1', '3'],
    ],
  };
  const spoilerVal = {
    kind: 'calc_artifact',
    handle: '@calc_spoil',
    mediaKind: 'series_json',
    content: JSON.stringify({ answer: '42', points: [1] }),
  };
  const hugePts = Array.from({ length: 8000 }, (_, i) => [i, i * 2]);
  const hugeVal = { kind: 'calc_artifact', handle: '@calc_huge', mediaKind: 'series_json', content: JSON.stringify(hugePts) };
  const pngVal = { kind: 'calc_artifact', handle: '@calc_png', mediaKind: 'png_plot', content: 'AAAA' };

  const mkFact = (id: typeof seriesId, value: unknown): FactSnapshot =>
    ({
      ref: { learner: 'l' as never, id, rev: 1 as Revision },
      type: calcArtifactFactType,
      value,
      accessEpoch: '1',
      purpose: ['teaching'],
    }) as unknown as FactSnapshot;
  const store = new Map<string, FactSnapshot>([
    [seriesId, mkFact(seriesId, seriesVal)],
    [tableId, mkFact(tableId, tableVal)],
    [spoilerId, mkFact(spoilerId, spoilerVal)],
    [hugeId, mkFact(hugeId, hugeVal)],
    [pngId, mkFact(pngId, pngVal)],
  ]);
  const reader = {
    async fact(id: string) {
      const hit = store.get(id);
      if (!hit) {
        const err = new Error('denied');
        err.name = 'FactReadDeniedError';
        throw err;
      }
      return hit;
    },
  };
  const makeBinding = async (handle: string, id: typeof seriesId, mediaKind: 'series_json' | 'table_json' | 'png_plot', val: unknown) => ({
    handle,
    artifactId: id,
    artifactRev: 1 as Revision,
    outputSha256: await calcOutputDigest(val),
    producer: 'python_calculation_sandbox' as const,
    mediaKind,
    frozenAtIso: '2026-12-07T00:00:00.000Z',
  });

  const hydrated = await hydrateCalcSnapshots(reader as never, [
    await makeBinding('@calc_fit', seriesId, 'series_json', seriesVal),
    await makeBinding('@calc_tbl', tableId, 'table_json', tableVal),
    await makeBinding('@calc_spoil', spoilerId, 'series_json', spoilerVal),
    await makeBinding('@calc_png', pngId, 'png_plot', pngVal),
  ]);
  expect(hydrated).toEqual({
    '@calc_fit': { x: [0, 1, 2], y: [1, 3, 5] },
    '@calc_tbl': [
      ['x', 'y'],
      ['0', '1'],
      ['1', '3'],
    ],
  });

  const hugeHydrated = await hydrateCalcSnapshots(reader as never, [await makeBinding('@calc_huge', hugeId, 'series_json', hugeVal)]);
  expect(Array.isArray(hugeHydrated?.['@calc_huge'])).toBe(true);
  expect((hugeHydrated?.['@calc_huge'] as unknown[]).length).toBeGreaterThan(100);
  expect((hugeHydrated?.['@calc_huge'] as unknown[]).length).toBeLessThan(hugePts.length);
  expect(Buffer.byteLength(JSON.stringify(hugeHydrated?.['@calc_huge']), 'utf8')).toBeLessThanOrEqual(65_536);
});
