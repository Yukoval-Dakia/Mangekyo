import { describe, expect, it } from 'vitest';
import type { Db } from '../../../../kernel/src/host-api.ts';
import { queryBusSurface, rankBusItems, resolveBusPreview, stripSpoilerFields } from '../bus-surface.ts';

type StoredFact = { id: string; type: string; rev: number; retracted?: boolean; data: Record<string, unknown> };
const FORBIDDEN = ['expected', 'gradingKey', 'rubric', 'solution', 'assessment_contract', 'masterFirst30s'] as const;
const Q_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const REV_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const ARCH_TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const PHANTOM_TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const LIVE_BASIS_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const VALID_TB_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const MERGED_CONCEPT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB2';

function fakeDb(facts: readonly StoredFact[]): Db {
  const byId = new Map(facts.map(f => [f.id, f]));
  const row = (f: StoredFact) => ({
    id: f.id, type: f.type, current_rev: f.rev, access_epoch: '1', purpose: ['all'],
    retracted_rev: f.retracted ? f.rev : null, rev: f.rev, kind: 'value',
    revision_purpose: ['all'], data: f.data, equivalent_rev: f.rev,
  });
  const snapshot: Db['snapshot'] = async ({ learner }, run) => run({
    learner,
    query: async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes('SELECT f.id FROM facts')) {
        const types = new Set(params[1] as string[]);
        const needle = sql.includes('jsonb_path_query') ? String(params[3]) : '';
        return { rows: facts.filter(f => !f.retracted && types.has(f.type) &&
          (!needle || JSON.stringify(f.data).toLowerCase().includes(needle))).map(f => ({ id: f.id })) };
      }
      if (sql.includes('f.id=ANY($2')) {
        return { rows: (params[1] as string[]).map(id => byId.get(id)).filter((f): f is StoredFact => Boolean(f)).map(row) };
      }
      const hit = byId.get(String(params[1] ?? ''));
      return { rows: hit ? [row(hit)] : [] };
    },
  } as unknown as Parameters<typeof run>[0]);
  return { snapshot } as unknown as Db;
}

describe('bus-surface spoiler stripping & query ranking', () => {
  it('strips all spoiler fields recursively from payloads', () => {
    const clean = stripSpoilerFields({
      prompt: '求导数 f(x)=x^2', expected: '2x', gradingKey: 'power-rule', rubric: [{ step: '2x' }],
      solution: '2x', assessment_contract: { pass: true }, masterFirst30s: 'secret',
      nested: { answer: '42', hints: ['power'], title: 'safe' },
    });
    const wire = JSON.stringify(clean);
    for (const k of [...FORBIDDEN, 'answer', 'hints']) expect(wire).not.toContain(k);
    expect(clean.prompt).toBe('求导数 f(x)=x^2');
    expect((clean.nested as { title: string }).title).toBe('safe');
  });

  it('resolveBusPreview enforces spoiler-safe output and hides revoked facts', async () => {
    const db = fakeDb([
      { id: Q_ID, type: 'content.asset', rev: 2, data: { kind: 'question', title: '导数基础题', prompt: '求 x^2 导数', expected: '2x', gradingKey: 'k1', rubric: 'r1', solution: '2x', assessment_contract: {}, masterFirst30s: 'm1' } },
      { id: REV_ID, type: 'content.textbookPage', rev: 1, retracted: true, data: { title: '已撤回章节' } },
    ]);
    const preview = await resolveBusPreview(db, Q_ID);
    expect(preview.hidden).toBe(false);
    if (!preview.hidden) {
      expect(preview.spoilerProtected).toBe(true);
      for (const k of FORBIDDEN) expect(JSON.stringify(preview)).not.toContain(k);
    }
    expect(await resolveBusPreview(db, REV_ID)).toEqual({ hidden: true, reason: 'revoked' });
    expect(await resolveBusPreview(db, 'bad-id')).toEqual({ hidden: true, reason: 'not_found' });
  });

  it('queryBusSurface & rankBusItems prioritize exact and prefix matches', async () => {
    const db = fakeDb([
      { id: TB_ID, type: 'content.textbookPage', rev: 3, data: { title: '导数与微分', summary: '高数核心章节' } },
      { id: Q_ID, type: 'content.asset', rev: 1, data: { kind: 'concept', title: '链式法则与导数', summary: '复合函数求导' } },
    ]);
    const res = await queryBusSurface(db, '导数', 10);
    expect(res.items[0]?.title).toBe('导数与微分');
    expect(res.items.some(i => i.kind === 'concept')).toBe(true);
    const listenRes = await queryBusSurface(db, '只听', 10);
    expect(listenRes.items.find(i => i.id === 'action:listen-only')?.href).toBe('/today?mode=roam');
    const ranked = rankBusItems([
      { id: '1', kind: 'concept', title: '微积分导数', subtitle: '', href: '/a', score: 1 },
      { id: '2', kind: 'textbook', title: '导数', subtitle: '', href: '/b', score: 1 },
    ], '导数');
    expect(ranked[0]?.id).toBe('2');
  });

  it('filters archived textbooks, broken-basis phantom textbooks, and merged concepts from bus query & preview', async () => {
    const db = fakeDb([
      { id: LIVE_BASIS_ID, type: 'activity.textMaterial', rev: 1, data: { title: '力学原件' } },
      { id: REV_ID, type: 'activity.textMaterial', rev: 1, retracted: true, data: { title: '已撤回原件' } },
      {
        id: VALID_TB_ID,
        type: 'content.textbookPage',
        rev: 1,
        data: {
          title: '牛顿力学活教材',
          summary: '有效依据的教材',
          basis: [{ id: LIVE_BASIS_ID, rev: 1, epoch: '1', type: 'activity.textMaterial' }],
        },
      },
      {
        id: ARCH_TB_ID,
        type: 'content.textbookPage',
        rev: 2,
        data: { title: '牛顿力学归档旧章', summary: '已归档', archived: true },
      },
      {
        id: PHANTOM_TB_ID,
        type: 'content.textbookPage',
        rev: 1,
        data: {
          title: '牛顿力学幻影教材',
          summary: '依据已撤回',
          basis: [{ id: REV_ID, rev: 1, epoch: '1', type: 'activity.textMaterial' }],
        },
      },
      {
        id: MERGED_CONCEPT_ID,
        type: 'content.asset',
        rev: 1,
        data: { kind: 'concept', title: '牛顿力学旧概念', merged_into: Q_ID },
      },
    ]);

    const res = await queryBusSurface(db, '牛顿力学', 16);
    expect(res.items.map(i => i.id)).toEqual([VALID_TB_ID]);
    expect(await resolveBusPreview(db, ARCH_TB_ID)).toEqual({ hidden: true, reason: 'not_found' });
    expect(await resolveBusPreview(db, PHANTOM_TB_ID)).toEqual({ hidden: true, reason: 'not_found' });
    expect((await resolveBusPreview(db, VALID_TB_ID)).hidden).toBe(false);
  });
});
