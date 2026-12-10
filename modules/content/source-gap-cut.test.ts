import { describe, expect, it } from 'vitest';
import {
  projectFirstCut, sourceGapCutInputForMaterial, type SourceGapCutInput, type SourceGapCutPage,
} from './views/source-gap-cut.ts';

const chapter = [
  '第二章 虚位移原理',
  '虚位移边界是约束允许的无限小位移，理想约束下约束力不做功。',
  ...Array.from({ length: 30 }, () => '广义坐标与广义力把约束系统化为独立自由度，虚功方程给出平衡条件。'),
  '第三章 拉格朗日方程',
  '拉格朗日函数等于动能减势能，约束反力在理想约束下不进入方程。',
  ...Array.from({ length: 24 }, () => '拉格朗日乘子法用于处理非完整约束，符号约定必须与广义坐标一致。'),
].join('\n');
const page = (n: number, body: string): SourceGapCutPage => ({ page: n, text: body });

function input(overrides: Partial<SourceGapCutInput> = {}): SourceGapCutInput {
  return {
    materialId: '01ARZ3NDEKTSV4RRFFQ69G5FA0', materialRev: 3, title: '分析力学第 2 章',
    learningAuthorized: true, questionCount: 0, proseBlockRatio: 1, text: chapter,
    ...overrides,
  };
}
const weak = {
  conceptId: '01ARZ3NDEKTSV4RRFFQ69G5FA1', label: '虚位移边界', state: 'observed' as const, status: 'weak' as const,
  mistakeLabel: '拉格朗日约束漏符号',
};

describe('MAN-144 gap-anchored first cut', () => {
  it('cuts only big non-question prose and ignores question packets or thin text', () => {
    expect(projectFirstCut(input({ questionCount: 12, proseBlockRatio: 0.2 })).status).toBe('not_applicable');
    expect(projectFirstCut(input({ text: '很短的一页。' })).status).toBe('not_applicable');
    expect(projectFirstCut(input({ pages: [page(1, '四页短讲义'), page(2, '第二页'), page(3, '第三页'), page(4, '第四页')] })).status)
      .not.toBe('not_applicable');
  });

  it('aligns weak concepts and active mistakes with a hard cap of two cuts in the 8–12 minute band', () => {
    const result = projectFirstCut(input({
      signals: [weak, { ...weak, conceptId: 'c2', label: '拉格朗日方程', status: 'shaky' }, { ...weak, conceptId: 'c3', label: '广义力' }],
    }));
    expect(result.status).toBe('ready');
    expect(result.slices.length).toBeLessThanOrEqual(2);
    expect(result.slices[0]?.matchedConceptId).not.toBe('unknown');
    expect(result.slices[0]?.anchorReason).toContain('虚位移边界');
    expect(result.slices[0]?.estimatedMinutes).toBeGreaterThanOrEqual(8);
    expect(result.slices[0]?.estimatedMinutes).toBeLessThanOrEqual(12);
    expect(result.slices[0]?.sourceBlockIds.length).toBeGreaterThan(0);
    expect(result.slices[0]?.excerpt.length).toBeLessThanOrEqual(120);
  });

  it('honestly falls back to the reading preflight backbone skim route when no weak point intersects', () => {
    const result = projectFirstCut(input({ signals: [{ ...weak, label: '量子纠缠退相干' }] }));
    expect(result.status).toBe('fallback_backbone');
    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]?.matchedConceptId).toBe('unknown');
    expect(result.slices[0]?.status).toBe('fallback_backbone');
    expect(result.slices[0]?.estimatedMinutes).toBeLessThanOrEqual(8);
    expect(result.slices[0]?.anchorReason).toContain('主干定义段');
  });

  it('keeps a learner-marked cut first and never jumps away from sticky reading', () => {
    const result = projectFirstCut(input({
      signals: [weak], stickyQuotes: ['拉格朗日函数等于动能减势能'],
    }));
    expect(result.slices[0]?.anchorReason).toContain('已亲手标注');
    expect(result.slices.length).toBeLessThanOrEqual(2);
    expect(result.slices[0]?.excerpt).toContain('拉格朗日函数');
  });

  it('keeps {storage}-only originals at zero extraction', () => {
    const result = projectFirstCut(sourceGapCutInputForMaterial({
      materialId: 'm1', materialRev: 1, title: '仅保存的讲义', purpose: ['storage'],
      text: chapter, questionCount: 0, questionChars: 0,
    }, [weak]));
    expect(result.status).toBe('not_applicable');
    expect(result.slices).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('虚位移');
  });

  it('host direct call keeps the retired lazy deriver value and attachment contract', () => {
    const material = {
      materialId: 'm2', materialRev: 4, title: '分析力学第 2 章', purpose: ['teaching'],
      text: chapter, questionCount: 0, questionChars: 0,
    };
    const project = (source: typeof material) => projectFirstCut(sourceGapCutInputForMaterial(source, [weak]));
    const retiredOutcome = (source: typeof material) => ({ kind: 'value' as const, value: project(source) });
    const attachRetired = (source: typeof material, outcome: ReturnType<typeof retiredOutcome>) =>
      outcome.value.status === 'not_applicable' ? source : { ...source, firstCut: outcome.value };
    const attachDirect = (source: typeof material, value: ReturnType<typeof project>) =>
      value.status === 'not_applicable' ? source : { ...source, firstCut: value };
    const storageOnly = { ...material, purpose: ['storage'] };

    expect(attachDirect(material, project(material))).toEqual(attachRetired(material, retiredOutcome(material)));
    expect(attachDirect(storageOnly, project(storageOnly))).toEqual(storageOnly);
  });
});
