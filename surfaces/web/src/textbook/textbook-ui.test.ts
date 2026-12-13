import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import katex from 'katex';
import type { TextbookLinkedConcept } from '../api';
import {
  BlockTree,
  BodyView,
  buildThoughtPinEdit,
  extractBlockThoughtPin,
  parsePedagogicalCallout,
} from './blocks.tsx';
import type { Block, Page } from './contract.ts';
import {
  ElasticBlockChrome,
  TEXTBOOK_ZOOM_LEVELS,
  TextbookZoomProvider,
  TextbookZoomRail,
  readingModeCode,
  resolveBlockZoomPresentation,
  type ElasticBlockView,
} from './ElasticTextbookWidgets.tsx';
import { ExamMinefieldPanel } from './ExamMinefieldPanel.tsx';
import { tocEntryText } from './outline.ts';
import type { PulseRows } from './pulse-projection.ts';
import { ReadingTocRail } from './ReadingOrbitRail.tsx';
import { BlockPulseMarks, TextbookPulse } from './TextbookPulse.tsx';
import { CoverConceptStrip } from './TextbookWorkspace.tsx';

const FORBIDDEN_JARGON_RE =
  /\bZ[0-3]\b|Alt\+3\/2\/1\/0|连续变焦|已稳不变量锚点|临近遗忘阈值|收折为不变量|母工作台|数理仿真台|人文对读台|表达精评台|演算台|添加块|data-zoom-level/;

const samplePage: Page = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5TB1',
  rev: 3,
  title: '动量守恒与弹性碰撞',
  blocks: [
    { id: 'b1', parentId: null, body: { kind: 'formula', latex: "p_1 + p_2 = p_1' + p_2'" } },
    { id: 'b2', parentId: null, body: { kind: 'text', text: '[pin:先判合外力为零再列式] 动量守恒条件推导' } },
    { id: 'b3', parentId: null, body: { kind: 'text', text: '完全非弹性碰撞动能损失说明' } },
  ],
  minefield: {
    pitfalls: [
      { id: 'c2', title: '临界碰撞', detail: '近期易忘，考前建议先遮盖抽背一次巩固。' },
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

describe('MAN-61 Living Textbook 2.0: Exam scan panel & 1-click thought pin', () => {
  it('renders warm exam scan headings, mistake crystals, renders separate pitfalls and deduplicates pins, and purges jargon', () => {
    const html = renderToStaticMarkup(createElement(ExamMinefieldPanel, { page: samplePage }));
    expect(html).toContain('考前速览 · 动量守恒与弹性碰撞');
    expect(html).toContain('一眼过核心结论与你的易错点，随时开启遮盖抽背。');
    expect(html).toContain('核心结论与公式');
    expect(html).toContain('个人易错与思维图钉');
    expect(html).toContain('易错点 · 动量守恒条件');
    expect(html).toContain('来自 4 条记录');
    expect(html).toContain('临界碰撞');
    expect(html).toContain('思维图钉');
    expect(html.match(/容易忽略桌面摩擦外力导致误用守恒。/g)).toHaveLength(1);
    expect(html.match(/先判合外力为零再列式/g)).toHaveLength(1);
    expect(html).not.toMatch(FORBIDDEN_JARGON_RE);
  });

  it('provides whisper-quiet floating margin tools, AI assist trigger, and 1-click thought pins', () => {
    const textBlock: Block = samplePage.blocks[2]!;
    const pinnedBlock: Block = samplePage.blocks[1]!;
    const formulaBlock: Block = samplePage.blocks[0]!;

    expect(extractBlockThoughtPin(pinnedBlock.body)).toBe('先判合外力为零再列式');
    expect(extractBlockThoughtPin(textBlock.body)).toBeNull();
    expect(buildThoughtPinEdit(textBlock, '共速时动能损失最大')).toEqual({
      kind: 'rewrite',
      blockId: 'b3',
      body: { kind: 'text', text: '[pin:共速时动能损失最大] 完全非弹性碰撞动能损失说明' },
    });
    expect(buildThoughtPinEdit(pinnedBlock, null)).toEqual({
      kind: 'rewrite',
      blockId: 'b2',
      body: { kind: 'text', text: '动量守恒条件推导' },
    });
    expect(buildThoughtPinEdit(formulaBlock, '动量是矢量注意正方向', () => 'pin-child-1')).toEqual({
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
        onAssist: async () => undefined,
      }),
    );
    expect(html).toContain('tb-margin-tools');
    expect(html).toContain('问同伴');
    expect(html).toContain('AI 补强');
    expect(html).toContain('data-thought-pinned="true"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('📌 先判合外力为零再列式');
    expect(html).not.toContain('tb-blockhead');
    expect(html).not.toMatch(FORBIDDEN_JARGON_RE);
  });
});

describe('MAN-61 Living Textbook 2.0: Human-language reading modes & elastic chrome', () => {
  it('resolves all 4 reading modes with semantic codes and zero internal jargon', () => {
    expect(TEXTBOOK_ZOOM_LEVELS.map(m => [m.level, m.code, m.label])).toEqual([
      [3, 'scan', '考前速览'],
      [2, 'outline', '脉络骨架'],
      [1, 'guided', '顺手精读'],
      [0, 'full', '全部展开'],
    ]);
    expect(readingModeCode(3)).toBe('scan');
    expect(readingModeCode(2)).toBe('outline');
    expect(readingModeCode(1)).toBe('guided');
    expect(readingModeCode(0)).toBe('full');

    expect(resolveBlockZoomPresentation(3, 'expanded', 'formula')).toMatchObject({
      zoomLevel: 3, mode: 'minefield_only', showBody: false, showCollapsedInvariant: true,
    });
    expect(resolveBlockZoomPresentation(2, 'collapsed', 'formula')).toMatchObject({
      zoomLevel: 2, mode: 'skeleton_anchor', showBody: true, showCollapsedInvariant: false,
    });
    expect(resolveBlockZoomPresentation(2, 'expanded', 'heading').showBody).toBe(true);
    expect(resolveBlockZoomPresentation(2, 'expanded', 'text')).toMatchObject({
      zoomLevel: 2, mode: 'skeleton_collapsed', showBody: false, showCollapsedInvariant: true,
    });
    expect(resolveBlockZoomPresentation(1, 'collapsed', 'text')).toMatchObject({
      zoomLevel: 1, mode: 'elastic_collapsed', showBody: false, showCollapsedInvariant: true,
    });
    expect(resolveBlockZoomPresentation(1, 'rethickening', 'text')).toMatchObject({
      zoomLevel: 1, mode: 'elastic_expanded', showBody: true, showCollapsedInvariant: false,
    });
    expect(resolveBlockZoomPresentation(0, 'collapsed', 'text')).toMatchObject({
      zoomLevel: 0, mode: 'deep_expanded', showBody: true, showProvenanceAndDiffs: true, enableInlineDeepPractice: true,
    });
  });

  it('renders sleek segmented mode pill and clean elastic chrome without internal codes', () => {
    const railHtml = renderToStaticMarkup(createElement(TextbookZoomRail, { zoomLevel: 2, onZoomChange: () => undefined }));
    expect(railHtml).toContain('考前速览');
    expect(railHtml).toContain('脉络骨架');
    expect(railHtml).toContain('顺手精读');
    expect(railHtml).toContain('全部展开');
    expect(railHtml).not.toContain('type="range"');
    expect(railHtml).not.toMatch(FORBIDDEN_JARGON_RE);

    const elasticBlock: ElasticBlockView = {
      blockId: 'b2',
      parentId: null,
      outlineIndex: 1,
      layer: 'skill_scaffold',
      depth: 'rethickening',
      collapsedInvariantLine: '合外力为零时系统总动量守恒',
      derivationBadgeLabel: '母源',
      rethickenedByClock: true,
      inlineMeta: {
        thoughtPin: '先判合外力为零再列式',
        faultInhibitionAnchor: { trigger: '碰撞题', trap: '漏掉桌面摩擦', check: '画系统隔离受力图' },
      },
      tripwireMaskCount: 0,
    };
    const meta = new Map([['b2', { kind: 'text', summary: '动量守恒条件推导' }]]);

    const outlineHtml = renderToStaticMarkup(
      createElement(TextbookZoomProvider, {
        value: { zoomLevel: 2, pageId: samplePage.id, pageTitle: samplePage.title, blockMeta: meta },
        children: createElement(ElasticBlockChrome, {
          block: elasticBlock,
          children: createElement('p', null, '冗长正文推导段落'),
        }),
      }),
    );
    expect(outlineHtml).toContain('data-reading-mode="outline"');
    expect(outlineHtml).toContain('合外力为零时系统总动量守恒');
    expect(outlineHtml).toContain('先判合外力为零再列式');
    expect(outlineHtml).toContain('漏掉桌面摩擦');
    expect(outlineHtml).not.toContain('冗长正文推导段落');
    expect(outlineHtml).not.toMatch(FORBIDDEN_JARGON_RE);

    const guidedHtml = renderToStaticMarkup(
      createElement(TextbookZoomProvider, {
        value: { zoomLevel: 1, pageId: samplePage.id, pageTitle: samplePage.title, blockMeta: meta },
        children: createElement(ElasticBlockChrome, {
          block: elasticBlock,
          children: createElement('p', null, '重点展开推导'),
        }),
      }),
    );
    expect(guidedHtml).toContain('近期易忘 · 已展开细节');
    expect(guidedHtml).toContain('重点展开推导');
    expect(guidedHtml).not.toMatch(FORBIDDEN_JARGON_RE);

    const fullHtml = renderToStaticMarkup(
      createElement(TextbookZoomProvider, {
        value: { zoomLevel: 0, pageId: samplePage.id, pageTitle: samplePage.title, blockMeta: meta },
        children: createElement(ElasticBlockChrome, {
          block: { ...elasticBlock, depth: 'collapsed' },
          children: createElement('p', null, '完整深究推导与反例'),
        }),
      }),
    );
    expect(fullHtml).toContain('data-reading-mode="full"');
    expect(fullHtml).toContain('完整深究推导与反例');
    expect(fullHtml).toContain('aria-label="查看来源"');
    expect(fullHtml).toContain('>查看来源</a>');
    expect(fullHtml).toContain('侧栏对读');
    expect(fullHtml).not.toMatch(FORBIDDEN_JARGON_RE);
  });
});

describe('MAN-61 Living Textbook 2.0: Pedagogical callout parser & renderers', () => {
  it('parses and renders intuition callouts even with inline thought pins, and cleans TOC titles', () => {
    const raw = '[pin:抓内力抵消] > [!intuition] 冰面滑车直觉\n> 两辆滑车互相推开时，内力成对抵消。';
    const parsed = parsePedagogicalCallout(raw);
    expect(parsed).toEqual({
      kind: 'intuition',
      title: '冰面滑车直觉',
      body: '两辆滑车互相推开时，内力成对抵消。',
    });
    const html = renderToStaticMarkup(createElement(BodyView, { body: { kind: 'text', text: raw } }));
    expect(html).toContain('tb-callout--intuition');
    expect(html).toContain('直觉锚点');
    expect(html).toContain('冰面滑车直觉');
    expect(html).toContain('两辆滑车互相推开时，内力成对抵消。');

    expect(tocEntryText({ kind: 'text', text: raw }).title).toBe('冰面滑车直觉');
    expect(tocEntryText({ kind: 'text', text: '   ' }).title).toBe('段落');
  });

  it('parses and renders non-spoiler progressive worked examples with steps hidden initially', () => {
    const raw = [
      '> [!example] 光滑轨道弹性碰撞',
      '> 质量 m 的小球以 v0 撞向静止的 2m 小球。',
      '> ---step---',
      '> 第一步：列动量守恒方程。',
      '> ---step---',
      '> 第二步：联立动能守恒解得反弹速度。',
    ].join('\n');
    const parsed = parsePedagogicalCallout(raw);
    expect(parsed?.kind).toBe('example');
    expect(parsed?.steps).toHaveLength(2);

    const html = renderToStaticMarkup(createElement(BodyView, { body: { kind: 'text', text: raw } }));
    expect(html).toContain('tb-callout--example');
    expect(html).toContain('光滑轨道弹性碰撞');
    expect(html).toContain('质量 m 的小球以 v0 撞向静止的 2m 小球。');
    expect(html).toContain('看第 1 步（共 2 步）');
    expect(html).not.toContain('先想 3 秒');
    // Non-spoiler: step answers must NOT appear before learner reveals them
    expect(html).not.toContain('列动量守恒方程');
    expect(html).not.toContain('联立动能守恒解得反弹速度');
  });

  it('MAN-308 keeps the judgment before a semantic definition list and preserves alternate labels', () => {
    const body = '安培力仍向左。';
    const rows = [
      ['触发', '只反转磁场', 'trigger'], ['误区', '电流反向，力也反向', 'misconception'],
      ['原因', '磁场同时反向', 'reason'], ['判据', '比较两个因子的符号', 'criterion'], ['核对', '磁场为零时力为零', 'criterion'],
    ] as const;
    const text = ['> [!pitfall] 安培力的方向', '> ' + body, ...rows.map(([label, value]) => `> ${label}：${value}`)].join('\n');
    expect(parsePedagogicalCallout(text)).toEqual({
      kind: 'pitfall', title: '安培力的方向', body, pitfallRows: rows.map(([label, value]) => ({ label, value })),
    });
    const html = renderToStaticMarkup(createElement(BodyView, { body: { kind: 'text', text } }));
    expect(html.indexOf(body)).toBeGreaterThan(0);
    expect(html.indexOf(body)).toBeLessThan(html.indexOf('<dl class="tb-pitfall-rows">'));
    for (const [label, value, role] of rows) {
      expect(html).toContain(`data-role="${role}"><dt>${label}</dt><dd>`);
      expect(html.split(value)).toHaveLength(2);
    }
    for (const label of ['陷阱', '本质原因', '正解', '正确判据', '核查']) {
      const raw = `> [!pitfall] 方向\n> - ${label}: 两个因子同时反向`;
      expect(parsePedagogicalCallout(raw)).toMatchObject({ body: '', pitfallRows: [{ label, value: '两个因子同时反向' }] });
    }
  });

  it('parses and renders structured pitfall alerts and 1-tap micro-checks without spoiling answers', () => {
    const pitfallRaw = [
      '> [!pitfall] 桌面摩擦外力陷阱',
      '> 触发：题目写着粗糙桌面',
      '> 陷阱：直接套用动量守恒',
      '> 核对：先画隔离受力图检查合外力',
    ].join('\n');
    const pitfall = parsePedagogicalCallout(pitfallRaw);
    expect(pitfall?.pitfallRows).toHaveLength(3);
    const pitfallHtml = renderToStaticMarkup(createElement(BodyView, { body: { kind: 'text', text: pitfallRaw } }));
    expect(pitfallHtml).toContain('tb-callout--pitfall');
    expect(pitfallHtml).toContain('易错提醒');
    expect(pitfallHtml).toContain('先画隔离受力图检查合外力');

    const checkRaw = [
      '> [!check] 合外力不为零时的近似',
      '> 碰撞瞬间存在微小摩擦时能否近似守恒？',
      '> - [x] 内力远大于外力且时间极短时可近似守恒',
      '> - [ ] 只要有摩擦就绝不能用',
      '> 解析：比较冲量大小即可判断近似条件。',
    ].join('\n');
    const check = parsePedagogicalCallout(checkRaw);
    expect(check?.options).toHaveLength(2);
    expect(check?.options?.[0]).toMatchObject({ label: 'A', correct: true });
    expect(check?.options?.[1]).toMatchObject({ label: 'B', correct: false });
    expect(check?.explanation).toBe('比较冲量大小即可判断近似条件。');

    const checkHtml = renderToStaticMarkup(createElement(BodyView, { body: { kind: 'text', text: checkRaw } }));
    expect(checkHtml).toContain('tb-callout--check');
    expect(checkHtml).toContain('随读微检验');
    expect(checkHtml).toContain('内力远大于外力且时间极短时可近似守恒');
    expect(checkHtml).toContain('只要有摩擦就绝不能用');
    // Non-spoiler: explanation stays hidden until learner taps an option
    expect(checkHtml).not.toContain('比较冲量大小即可判断近似条件。');

    const openCheckRaw = '> [!check] 思考题\n> 为什么完全非弹性碰撞损失的动能最大？\n> 解析：共速时相对速度为零。';
    const openCheckHtml = renderToStaticMarkup(createElement(BodyView, { body: { kind: 'text', text: openCheckRaw } }));
    expect(openCheckHtml).toContain('查看要点解析');
    expect(openCheckHtml).not.toContain('共速时相对速度为零');

    const headingStep = parsePedagogicalCallout('> [!example] 分步拆解\n> 题干\n> ### 第 1 步：画受力图\n> 标出内力与外力');
    expect(headingStep?.steps).toEqual([{ title: '第 1 步：画受力图', content: '标出内力与外力' }]);

    const tocHtml = renderToStaticMarkup(
      createElement(ReadingTocRail, {
        items: [
          { id: 'tb-b1', title: '动量守恒', state: 'steady' },
          { id: 'tb-b2', title: '碰撞', state: 'decaying' },
          { id: 'tb-b3', title: '冲量', state: 'fragile' },
          { id: 'tb-b4', title: '反冲' },
        ],
        fontSize: 'md',
        narrow: false,
        onFontSize: () => undefined,
        onNarrowChange: () => undefined,
      }),
    );
    expect(tocHtml).toContain('本章脉络');
    for (const state of ['steady', 'decaying', 'fragile', 'unknown']) expect(tocHtml).toContain('ro-dot is-' + state);
    expect(tocHtml).toContain('掌握度未知');
    expect(tocHtml).toContain('A-');
    expect(tocHtml).toContain('A+');
    expect(tocHtml).toContain('窄栏');
    expect(tocHtml).not.toMatch(FORBIDDEN_JARGON_RE);
  });
});

describe('MAN-62 Bidirectional Living Textbook <-> Knowledge Graph Concept Linking', () => {
  const ulidA = '01ARZ3NDEKTSV4RRFFQ69G5C01';
  const ulidB = '01ARZ3NDEKTSV4RRFFQ69G5C02';
  const linkedConcepts: readonly TextbookLinkedConcept[] = [
    { id: ulidA, title: '动量守恒条件', edgeId: 'e1', edgeRev: 1, blockId: 'b2', masteryState: 'decaying' },
    { id: ulidA, title: '动量守恒条件', edgeId: 'e2', edgeRev: 1, masteryState: 'decaying' },
    { id: ulidB, title: '弹性碰撞能量守恒', edgeId: 'e3', edgeRev: 1, masteryState: 'steady' },
  ];

  it('renders block-anchored concept badge with human title and deep-link to concept bundle', () => {
    const html = renderToStaticMarkup(
      createElement(BlockTree, {
        page: samplePage,
        editable: true,
        pinned: false,
        stage: () => undefined,
        linkedConcepts,
        onLinkBlockConcept: () => undefined,
      }),
    );
    expect(html).toContain('tb-block-concept-tag');
    expect(html).toContain('🔗 动量守恒条件');
    expect(html).toContain(`/materials?tab=concepts&amp;concept=${ulidA}`);
    expect(html).not.toContain(`>${ulidA}<`);
    expect(html).not.toContain('🔗 弹性碰撞能量守恒');
    expect(html).not.toMatch(FORBIDDEN_JARGON_RE);
  });

  it('renders TextbookPulse with human concept title and never leaks raw ULIDs in visible or aria labels', () => {
    const rows: PulseRows = new Map([
      ['b2', [{ conceptId: ulidA, state: 'decaying' }, { conceptId: ulidB, state: 'fragile' }]],
    ]);
    const html = renderToStaticMarkup(
      createElement(TextbookPulse, {
        initial: rows,
        read: async () => rows,
        conceptTitles: new Map([[ulidA, '动量守恒条件']]),
        children: createElement(BlockPulseMarks, { blockId: 'b2' }),
      }),
    );
    expect(html).toContain('aria-label="动量守恒条件 · 临近遗忘"');
    expect(html).toContain('动量守恒条件 · 临近遗忘');
    expect(html).toContain('aria-label="相关知识点 · 近错待固"');
    expect(html).toContain('title="相关知识点"');
    expect(html).not.toContain(ulidA);
    expect(html).not.toContain(ulidB);
    expect(html).not.toMatch(FORBIDDEN_JARGON_RE);
  });

  it('renders deduplicated cover concept pills with vitality dots and add trigger without leaking ULIDs or jargon', () => {
    const html = renderToStaticMarkup(
      createElement(CoverConceptStrip, {
        page: samplePage,
        concepts: linkedConcepts,
        editable: true,
        pickerAnchor: undefined,
        blockLabel: id => id,
        onOpenPicker: () => undefined,
        onConceptsChange: () => undefined,
      }),
    );
    expect(html).toContain('aria-label="关联知识点"');
    expect(html.match(/tb-concept-dot is-decaying/g)).toHaveLength(1);
    expect(html).toContain('tb-concept-dot is-steady');
    expect(html).toContain('动量守恒条件');
    expect(html).toContain('弹性碰撞能量守恒');
    expect(html).toContain('＋ 关联知识点');
    expect(html).not.toContain(ulidA);
    expect(html).not.toContain(ulidB);
    expect(html).not.toMatch(FORBIDDEN_JARGON_RE);
  });
});

describe('MAN-174 Top10#7: textbook formulas render through the single MathText/KaTeX path', () => {
  const formulas = [
    "p_1 + p_2 = p_1' + p_2'",
    'r=\\frac{mv}{|q|B}',
    '\\text{当 } a < b \\text{ 且 } b > c',
    '\\begin{aligned} a &= b + c \\\\ d &= e \\end{aligned}',
    '\\rule{20em}{1em}',
  ];
  const normalizedKatex = (latex: string, display: boolean) =>
    katex.renderToString(latex, { displayMode: display, trust: false, throwOnError: false, maxSize: 10 })
      .replace(/;"/g, '"');

  it('uses the first row as column headers and keeps mathematical cells in the body', () => {
    const body = { kind: 'table' as const, rows: [['物理量', '符号'], ['速度', '$v$']] };
    const html = renderToStaticMarkup(createElement(BodyView, { body }));
    expect(html).toContain('<thead><tr><th scope="col">');
    expect(html).toContain('</thead><tbody><tr><td>');
    expect(html).toContain('katex');
  });

  it('renders formula blocks with the former display KaTeX markup and no raw HTML injection', () => {
    for (const latex of formulas) {
      const html = renderToStaticMarkup(createElement(BodyView, { body: { kind: 'formula', latex } }));
      expect(html, latex).toBe(`<div class="tb-formula">${normalizedKatex(latex, true)}</div>`);
      expect(html, latex).not.toContain('$$');
    }
  });

  it('renders TOC formula titles with the former inline KaTeX markup inside the shared paragraph shell', () => {
    for (const latex of formulas) {
      const html = renderToStaticMarkup(
        createElement(ReadingTocRail, {
          items: [{ id: 'tb-b1', title: latex, isFormula: true }],
          fontSize: 'md',
          narrow: false,
          onFontSize: () => undefined,
          onNarrowChange: () => undefined,
        }),
      );
      const formula = normalizedKatex(latex, false);
      expect(html, latex).toContain(`<div class="ro-toc-title"><p data-standalone-math="true">${formula}</p></div>`);
      expect(html, latex).not.toContain('katex-display');
    }
  });
});
