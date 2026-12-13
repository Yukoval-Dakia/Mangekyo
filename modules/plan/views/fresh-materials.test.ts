import { describe, expect, it } from 'vitest';
import type { FirstCutProjection, FirstCutSlice } from '@mangekyo/module-content/views/source-gap-cut';
import { planToday } from '../derivers/today/schedule.ts';
import { projectFreshMaterialCandidates, type FreshMaterialSource } from './fresh-materials.ts';

const now = '2026-12-09T08:00:00.000Z';
const slice = (overrides: Partial<FirstCutSlice> = {}): FirstCutSlice => ({
  id: 'm1:p14:ready', materialId: 'm1', materialRev: 1, sourceBlockIds: ['m1:p14'],
  heading: '虚位移边界', pageFrom: 14, pageTo: 15, excerpt: '虚位移是约束允许的无限小位移。',
  matchedConceptId: 'c1', matchedConceptLabel: '虚位移边界',
  anchorReason: '正好补你「虚位移边界」的薄弱缺口，也接上上次「拉格朗日约束漏符号」的错因。',
  estimatedMinutes: 9, status: 'ready', ...overrides,
});
const projection = (overrides: Partial<FirstCutProjection> = {}): FirstCutProjection => ({
  methodVersion: 'source_gap_cut@1', materialId: 'm1', materialRev: 1,
  slices: [slice()], status: 'ready', reason: null, ...overrides,
});
const source = (overrides: Partial<FreshMaterialSource> = {}): FreshMaterialSource => ({
  id: 'm1', rev: 1, title: '分析力学第 2 章', savedAt: now, hasDerivedActivity: false,
  questionCount: 0, firstCut: projection(), ...overrides,
});

describe('MAN-144 fresh material first cut projection', () => {
  it('turns a ready cut into one anchored today card with pages, minutes and reason', () => {
    const [candidate] = projectFreshMaterialCandidates([source()], now);
    expect(candidate?.title).toBe('《分析力学第 2 章》只先看第 14–15 页（虚位移边界）· 约 9 分钟');
    expect(candidate?.reason).toContain('虚位移边界');
    expect(candidate?.minutes).toBe(9);
    expect(candidate?.firstCut?.href).toContain('/materials/saved/m1?');
    expect(candidate?.firstCut?.href).toContain('cut=m1%3Ap14%3Aready');
    expect(candidate?.firstCut?.href).toContain('#:~:text=');
  });

  it('keeps at most one main gap cut per day and leaves other fresh materials generic', () => {
    const second = source({
      id: 'm2', rev: 1, title: '热力学讲义', questionCount: 0,
      firstCut: projection({ materialId: 'm2', slices: [slice({ id: 'm2:ready', materialId: 'm2' })] }),
    });
    const candidates = projectFreshMaterialCandidates([source(), second], now);
    expect(candidates[0]?.firstCut).toBeDefined();
    expect(candidates[1]?.firstCut).toBeUndefined();
    expect(candidates[1]?.title).toBe('梳理刚交入的《热力学讲义》');
  });

  it('uses the backbone wording when the cut has no page range', () => {
    const [candidate] = projectFreshMaterialCandidates([source({
      firstCut: projection({ slices: [slice({ pageFrom: null, pageTo: null, status: 'fallback_backbone', matchedConceptId: 'unknown', estimatedMinutes: 7 })] }),
    })], now);
    expect(candidate?.title).toContain('只先读「虚位移边界」主干段 · 约 7 分钟');
  });

  it('never fabricates a cut for inapplicable projections', () => {
    const [candidate] = projectFreshMaterialCandidates([source({
      firstCut: projection({ status: 'not_applicable', slices: [], reason: '篇幅还不到大块阅读的切口门槛。' }),
    })], now);
    expect(candidate?.firstCut).toBeUndefined();
    expect(candidate?.title).toBe('梳理刚交入的《分析力学第 2 章》');
  });
});

it('首小时的三份笔记给摸底题留位，满一小时后恢复普通排序', () => {
  const run = (savedAt: string, budget: number) => planToday({
    now, timeZone: 'Asia/Shanghai', constraints: { budget_min: budget, locks: [], deadlines: [] },
    candidates: projectFreshMaterialCandidates(['m1', 'm2', 'm3'].map(id =>
      source({ id, title: id, firstCut: null, savedAt })), now),
  }).items.map(i => i.candidate);
  const recent = run('2026-12-09T07:00:01.000Z', 30);
  expect(recent.filter(c => c.freshMaterial).length).toBeLessThanOrEqual(1);
  expect(recent.some(c => c.open?.kind === 'pack')).toBe(true);
  expect(run(now, 6).some(c => c.open?.kind === 'pack')).toBe(true);
  expect(run('2026-12-09T07:00:00.000Z', 30).filter(c => c.freshMaterial)).toHaveLength(3);
});
