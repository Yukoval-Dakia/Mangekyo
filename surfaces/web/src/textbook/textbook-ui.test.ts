import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BlockTree, buildThoughtPinEdit, extractBlockThoughtPin } from './blocks.tsx';
import type { Block, Page } from './contract.ts';
import {
  ElasticBlockChrome,
  TextbookZoomProvider,
  TextbookZoomRail,
  resolveBlockZoomPresentation,
  type ElasticBlockView,
} from './ElasticTextbookWidgets.tsx';
import { ExamMinefieldPanel } from './ExamMinefieldPanel.tsx';

const samplePage: Page = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5TB1',
  rev: 3,
  title: '动量守恒与弹性碰撞',
  blocks: [
    { id: 'b1', parentId: null, body: { kind: 'formula', latex: 'p_1 + p_2 = p_1\' + p_2\'' } },
    { id: 'b2', parentId: null, body: { kind: 'text', text: '[pin:先判合外力为零再列式] 动量守恒条件推导' } },
    { id: 'b3', parentId: null, body: { kind: 'text', text: '完全非弹性碰撞动能损失说明' } },
  ],
  minefield: {
    pitfalls: [
      { id: 'c1', title: '动量守恒条件', detail: '容易忽略桌面摩擦外力导致误用守恒。' },
      { id: 'c2', title: '临界碰撞', detail: '临近遗忘阈值，考前建议先做一次原位抽背巩固。' },
    ],
    mistakeCrystals: [
      {
        id: 'cr1',
        conceptId: 'c1',
        conceptTitle: '动量守恒条件',
        rule: '容易忽略桌面摩擦外力导致误用守恒。',
        sourceCount: 4,
      },
    ],
    thoughtPins: [{ id: 'p1', note: '先判合外力为零再列式' }],
  },
};

describe('MAN-55 Living Textbook UI: 5-second minefield crystals & 1-click thought pin', () => {
  it('renders real mistake crystals with source count and deduplicates pitfalls/pins in ExamMinefieldPanel', () => {
    const html = renderToStaticMarkup(createElement(ExamMinefieldPanel, { page: samplePage }));
    expect(html).toContain('错因晶体 · 动量守恒条件');
    expect(html).toContain('容易忽略桌面摩擦外力导致误用守恒。');
    expect(html).toContain('4 次真实错题沉淀');
    expect(html).toContain('临界碰撞');
    expect(html).toContain('思维图钉');
    expect(html).toContain('先判合外力为零再列式');
    // Deduplicated crystal rule appears once
    expect(html.match(/容易忽略桌面摩擦外力导致误用守恒。/g)).toHaveLength(1);
    // Deduplicated inline/server thought pin appears once
    expect(html.match(/先判合外力为零再列式/g)).toHaveLength(1);
  });

  it('provides 1-click thought pin controls on editable blocks and builds sticky pin edits', () => {
    const textBlock: Block = samplePage.blocks[2]!;
    const pinnedBlock: Block = samplePage.blocks[1]!;
    const formulaBlock: Block = samplePage.blocks[0]!;

    expect(extractBlockThoughtPin(pinnedBlock.body)).toBe('先判合外力为零再列式');
    expect(extractBlockThoughtPin(textBlock.body)).toBeNull();

    const addPin = buildThoughtPinEdit(textBlock, '共速时动能损失最大');
    expect(addPin).toEqual({
      kind: 'rewrite',
      blockId: 'b3',
      body: { kind: 'text', text: '[pin:共速时动能损失最大] 完全非弹性碰撞动能损失说明' },
    });

    const unpin = buildThoughtPinEdit(pinnedBlock, null);
    expect(unpin).toEqual({
      kind: 'rewrite',
      blockId: 'b2',
      body: { kind: 'text', text: '动量守恒条件推导' },
    });

    const formulaPin = buildThoughtPinEdit(formulaBlock, '动量是矢量注意正方向', () => 'pin-child-1');
    expect(formulaPin).toEqual({
      kind: 'insert',
      blockId: 'pin-child-1',
      parentId: 'b1',
      beforeId: null,
      body: { kind: 'text', text: '[pin:动量是矢量注意正方向]' },
    });

    const html = renderToStaticMarkup(
      createElement(BlockTree, {
        page: samplePage,
        editable: true,
        pinned: false,
        stage: () => undefined,
        onQuickCommit: async () => true,
      }),
    );
    expect(html).toContain('📌 已钉住');
    expect(html).toContain('📌 思维图钉');
    expect(html).toContain('data-thought-pinned="true"');
  });
});

describe('MAN-58 Living Textbook Z3→Z0 continuous zoom', () => {
  it('resolves block presentation across all 4 zoom levels Z3 → Z2 → Z1 → Z0', () => {
    const z3 = resolveBlockZoomPresentation(3, 'expanded', 'formula');
    expect(z3).toMatchObject({
      zoomLevel: 3,
      mode: 'minefield_only',
      showBody: false,
      showCollapsedInvariant: true,
      showAnchorsAndPins: true,
      showProvenanceAndDiffs: false,
      enableInlineDeepPractice: false,
    });

    const z2Formula = resolveBlockZoomPresentation(2, 'collapsed', 'formula');
    expect(z2Formula).toMatchObject({
      zoomLevel: 2,
      mode: 'skeleton_anchor',
      showBody: true,
      showCollapsedInvariant: false,
      showAnchorsAndPins: true,
    });
    expect(resolveBlockZoomPresentation(2, 'expanded', 'heading').showBody).toBe(true);
    const z2Prose = resolveBlockZoomPresentation(2, 'expanded', 'text');
    expect(z2Prose).toMatchObject({
      zoomLevel: 2,
      mode: 'skeleton_collapsed',
      showBody: false,
      showCollapsedInvariant: true,
      showAnchorsAndPins: true,
    });

    const z1Collapsed = resolveBlockZoomPresentation(1, 'collapsed', 'text');
    expect(z1Collapsed).toMatchObject({
      zoomLevel: 1,
      mode: 'elastic_collapsed',
      showBody: false,
      showCollapsedInvariant: true,
      showProvenanceAndDiffs: false,
    });
    const z1Rethickening = resolveBlockZoomPresentation(1, 'rethickening', 'text');
    expect(z1Rethickening).toMatchObject({
      zoomLevel: 1,
      mode: 'elastic_expanded',
      showBody: true,
      showCollapsedInvariant: false,
    });

    const z0 = resolveBlockZoomPresentation(0, 'collapsed', 'text');
    expect(z0).toMatchObject({
      zoomLevel: 0,
      mode: 'deep_expanded',
      showBody: true,
      showCollapsedInvariant: false,
      showAnchorsAndPins: true,
      showProvenanceAndDiffs: true,
      enableInlineDeepPractice: true,
    });
  });

  it('renders Z3→Z0 zoom rail detents and applies Z2 skeleton collapse & Z0 provenance chrome', () => {
    const railHtml = renderToStaticMarkup(
      createElement(TextbookZoomRail, { zoomLevel: 2, onZoomChange: () => undefined }),
    );
    expect(railHtml).toContain('Z3 雷区');
    expect(railHtml).toContain('Z2 骨架');
    expect(railHtml).toContain('Z1 弹性');
    expect(railHtml).toContain('Z0 深究');
    expect(railHtml).toContain('Alt+3/2/1/0');

    const elasticBlock: ElasticBlockView = {
      blockId: 'b2',
      parentId: null,
      outlineIndex: 1,
      layer: 'skill_scaffold',
      depth: 'expanded',
      collapsedInvariantLine: '合外力为零时系统总动量守恒',
      derivationBadgeLabel: '母源',
      rethickenedByClock: false,
      inlineMeta: {
        thoughtPin: '先判合外力为零再列式',
        faultInhibitionAnchor: { trigger: '碰撞题', trap: '漏掉桌面摩擦', check: '画系统隔离受力图' },
      },
      tripwireMaskCount: 0,
    };
    const meta = new Map([['b2', { kind: 'text', summary: '动量守恒条件推导' }]]);

    const z2Html = renderToStaticMarkup(
      createElement(TextbookZoomProvider, {
        value: { zoomLevel: 2, pageId: samplePage.id, pageTitle: samplePage.title, blockMeta: meta },
        children: createElement(ElasticBlockChrome, {
          block: elasticBlock,
          children: createElement('p', null, '冗长正文推导段落'),
        }),
      }),
    );
    expect(z2Html).toContain('合外力为零时系统总动量守恒');
    expect(z2Html).toContain('先判合外力为零再列式');
    expect(z2Html).toContain('漏掉桌面摩擦');
    expect(z2Html).not.toContain('冗长正文推导段落');

    const z0Html = renderToStaticMarkup(
      createElement(TextbookZoomProvider, {
        value: { zoomLevel: 0, pageId: samplePage.id, pageTitle: samplePage.title, blockMeta: meta },
        children: createElement(ElasticBlockChrome, {
          block: { ...elasticBlock, depth: 'collapsed' },
          children: createElement('p', null, '完整深究推导与反例'),
        }),
      }),
    );
    expect(z0Html).toContain('完整深究推导与反例');
    expect(z0Html).toContain('查看出处与反链');
    expect(z0Html).toContain('透镜溯源');
  });
});
