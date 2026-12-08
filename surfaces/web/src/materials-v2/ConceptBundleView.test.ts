import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { KnowledgeGraphNode } from '../knowledge-graph/types';
import { MOTHER_WORKBENCHES, inferMotherWorkbench } from '../workbook-v2/DisciplineWorkbenchHost';
import {
  ConceptBundleView,
  buildConceptBundles,
  filterConceptBundles,
  type BundleQuestionInput,
  type BundleReviewInput,
  type BundleTextbookInput,
} from './ConceptBundleView';
import { MATERIALS_TABS, readMaterialsTabFromSearch } from './MaterialsSurface';

const sampleNodes: readonly KnowledgeGraphNode[] = [
  {
    id: 'c-momentum',
    rev: 2,
    title: '动量守恒',
    kind: 'concept',
    mastery: {
      status: 'fragile',
      retrievability: 0.35,
      independentCount: 1,
      basisRefs: [{ id: 'tb-physics-1' }],
      recentPaperReview: { correct: 0, incorrect: 2, basisRefs: [] },
    },
    counts: { questions: 4, textbooks: 1, notes: 2, notionBlocks: 1 },
  },
  {
    id: 'c-history',
    rev: 1,
    title: '文艺复兴史料对读',
    kind: 'concept',
    mastery: {
      status: 'unknown',
      retrievability: null,
      independentCount: 0,
      basisRefs: [],
    },
    counts: { questions: 1, textbooks: 1, notes: 3, notionBlocks: 0 },
  },
  {
    id: 'c-essay',
    rev: 3,
    title: '议论文立意与修辞写作',
    kind: 'concept',
    mastery: {
      status: 'steady',
      retrievability: 0.91,
      independentCount: 5,
      basisRefs: [],
    },
    counts: { questions: 2, textbooks: 0, notes: 1, notionBlocks: 2 },
  },
];

const sampleTextbooks: readonly BundleTextbookInput[] = [
  { id: 'tb-physics-1', title: '碰撞与动量守恒精讲', subject: '物理' },
  { id: 'tb-history-1', title: '欧洲近代史料精读', subject: '历史', conceptIds: ['c-history'] },
];

const sampleQuestions: readonly BundleQuestionInput[] = [
  {
    id: 'q-1',
    title: '光滑斜面滑块弹性碰撞',
    conceptIds: ['c-momentum'],
    archetypeTitle: '一维弹性碰撞母题',
  },
  {
    id: 'q-2',
    title: '动量守恒系统内力判断',
    archetypeTitle: '系统合外力判定母题',
  },
  {
    id: 'q-3',
    title: '议论文分论点递进写作练习',
    conceptIds: ['c-essay'],
    archetypeTitle: '递进式结构母题',
  },
];

const sampleReviews: readonly BundleReviewInput[] = [
  {
    paperId: 'p-1',
    questionId: 'q-1',
    title: '动量守恒月考卷',
    prompt: '忽略桌面摩擦力导致错用动量守恒',
  },
];

describe('MAN-58 ConceptBundleView & buildConceptBundles', () => {
  it('groups concepts with mastery state badges, textbooks, archetypes, mistakes, notes, and mother workbench', () => {
    const bundles = buildConceptBundles({
      nodes: sampleNodes,
      textbooks: sampleTextbooks,
      questions: sampleQuestions,
      reviewItems: sampleReviews,
    });

    expect(bundles.map(b => b.id)).toEqual(['c-momentum', 'c-history', 'c-essay']);

    const momentum = bundles[0]!;
    expect(momentum.masteryState).toBe('fragile');
    expect(momentum.textbooks.map(t => t.id)).toEqual(['tb-physics-1']);
    expect(momentum.archetypeTitles).toEqual(['一维弹性碰撞母题', '系统合外力判定母题']);
    expect(momentum.mistakeCount).toBe(2);
    expect(momentum.originalsAndNotesCount).toBe(3);
    expect(momentum.workbenchKind).toBe('stem_lab');

    const history = bundles[1]!;
    expect(history.masteryState).toBe('inferred');
    expect(history.textbooks.map(t => t.id)).toEqual(['tb-history-1']);
    expect(history.mistakeCount).toBe(0);
    expect(history.workbenchKind).toBe('humanities_reading');

    const essay = bundles[2]!;
    expect(essay.masteryState).toBe('observed');
    expect(essay.textbookCount).toBe(0);
    expect(essay.originalsAndNotesCount).toBe(3);
    expect(essay.workbenchKind).toBe('studio_expression');
  });

  it('filters bundles by instant filter chips and search query', () => {
    const bundles = buildConceptBundles({
      nodes: sampleNodes,
      textbooks: sampleTextbooks,
      questions: sampleQuestions,
      reviewItems: sampleReviews,
    });

    expect(filterConceptBundles(bundles, 'all', '').map(b => b.id)).toEqual(['c-momentum', 'c-history', 'c-essay']);
    expect(filterConceptBundles(bundles, 'fragile', '').map(b => b.id)).toEqual(['c-momentum']);
    expect(filterConceptBundles(bundles, 'has_textbook', '').map(b => b.id)).toEqual(['c-momentum', 'c-history']);
    expect(filterConceptBundles(bundles, 'has_mistakes', '').map(b => b.id)).toEqual(['c-momentum']);
    expect(filterConceptBundles(bundles, 'all', '弹性碰撞母题').map(b => b.id)).toEqual(['c-momentum']);
    expect(filterConceptBundles(bundles, 'all', '欧洲近代').map(b => b.id)).toEqual(['c-history']);
  });

  it('renders a single flat master-detail bundle surface without nested tablists', () => {
    const html = renderToStaticMarkup(
      createElement(ConceptBundleView, {
        initialData: {
          nodes: sampleNodes,
          textbooks: sampleTextbooks,
          questions: sampleQuestions,
          reviewItems: sampleReviews,
        },
      }),
    );
    expect(html).toContain('全部概念');
    expect(html).toContain('薄弱待修');
    expect(html).toContain('已有活教材');
    expect(html).toContain('含错题');
    expect(html).toContain('开活教材');
    expect(html).toContain('抽题巩固');
    expect(html).toContain('开 10 分钟微课');
    expect(html).toContain('引用到透镜');
    expect(html).not.toContain('role="tablist"');
  });

  it('preserves all existing MaterialsSurface tab aliases while exposing bundle as primary tab', () => {
    expect(MATERIALS_TABS[0]?.id).toBe('bundle');
    expect(readMaterialsTabFromSearch('?tab=bundle')).toBe('bundle');
    expect(readMaterialsTabFromSearch('?tab=papers')).toBe('papers');
    expect(readMaterialsTabFromSearch('?tab=bank')).toBe('papers');
    expect(readMaterialsTabFromSearch('?tab=textbooks')).toBe('textbooks');
    expect(readMaterialsTabFromSearch('?tab=originals')).toBe('textbooks');
    expect(readMaterialsTabFromSearch('?tab=memorize')).toBe('memorize');
    expect(readMaterialsTabFromSearch('?tab=graph')).toBe('graph');
  });
});

describe('MAN-58 Three Cross-Discipline Mother Workbenches', () => {
  it('defines all three mother workbenches and classifies subjects accurately', () => {
    expect(MOTHER_WORKBENCHES.stem_lab.label).toBe('数理推导与仿真代码台');
    expect(MOTHER_WORKBENCHES.humanities_reading.label).toBe('人文精读与多源对读台');
    expect(MOTHER_WORKBENCHES.studio_expression.label).toBe('开放表达与精评工作台');

    expect(inferMotherWorkbench('高中物理 · 电磁感应')).toBe('stem_lab');
    expect(inferMotherWorkbench('Python 算法仿真')).toBe('stem_lab');
    expect(inferMotherWorkbench('formula')).toBe('stem_lab');

    expect(inferMotherWorkbench('世界近代史料对读')).toBe('humanities_reading');
    expect(inferMotherWorkbench('English Literature Reading')).toBe('humanities_reading');
    expect(inferMotherWorkbench('哲学文献精读')).toBe('humanities_reading');

    expect(inferMotherWorkbench('议论文写作与修辞')).toBe('studio_expression');
    expect(inferMotherWorkbench('Studio Critique & Design Portfolio')).toBe('studio_expression');
    expect(inferMotherWorkbench('开放演讲与作品精评')).toBe('studio_expression');
  });
});
