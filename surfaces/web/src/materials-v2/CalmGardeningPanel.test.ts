import { describe, expect, it } from 'vitest';
import { buildSplitConceptChildren, defaultSplitChildren } from './CalmGardeningPanel.tsx';

describe('CalmGardeningPanel split concept children builder', () => {
  it('splits compound concept titles naturally and falls back to two canonical children', () => {
    expect(defaultSplitChildren({ title: '拆分粗粒度概念：函数与导数' })).toEqual([{ name: '函数' }, { name: '导数' }]);
    expect(defaultSplitChildren({ title: '拆分粗粒度概念：圆锥曲线' })).toEqual([
      { name: '圆锥曲线·基础概念' },
      { name: '圆锥曲线·综合应用' },
    ]);
  });

  it('parses custom user input with Chinese/ASCII separators, deduplicates, and caps at 16', () => {
    expect(buildSplitConceptChildren({ title: '拆分粗粒度概念：力学' }, '受力分析、牛顿定律，动量守恒, 受力分析')).toEqual([
      { name: '受力分析' },
      { name: '牛顿定律' },
      { name: '动量守恒' },
    ]);
    expect(buildSplitConceptChildren({ title: '拆分粗粒度概念：力学' }, '只有一个')).toHaveLength(1);
    const twenty = Array.from({ length: 20 }, (_, i) => `子概念${i + 1}`).join('、');
    expect(buildSplitConceptChildren({ title: '拆分粗粒度概念：综合' }, twenty)).toHaveLength(16);
  });
});
