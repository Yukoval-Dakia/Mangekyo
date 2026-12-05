import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { QuestionStructureView, ReadingPassage, foldTexEscapes, type SharedMaterialWire } from '../iqdb.tsx';
import { locateAnchor, numberParagraphs, numberPassages, splitForSpan } from './reading-passage.ts';
import { ReadingWorkspace, passageLinksOf, readingGroupOf } from './ReadingWorkspace.tsx';
import type { FocusedQuestion, WorkbookFormalCriterion } from './types.ts';

const passage = '在我的后园，可以看见墙外有两株树，一株是枣树，还有一株也是枣树。'.repeat(6);
const shared = [{ blockId: 'shared-stem', title: '鲁迅《秋夜》', source: { id: '01KFS4AAA00000000000000009', rev: 2, type: 'content.asset', accessEpoch: '1' }, pieces: [{ blockId: 'prompt', text: passage }] }];
const bank = (id: string, prompt: string, materials: typeof shared = shared): FocusedQuestion => ({ id, kind: 'bank', prompt, sharedMaterials: materials, responseSchema: [] });

it('groups consecutive questions that share one material source into a reading workspace', () => {
  const questions: readonly FocusedQuestion[] = [bank('q1', '(1) 概括段意'), { id: 'q2', kind: 'numeric', prompt: '求值', unit: null }, bank('q3', '(2) 简析')];
  const group = readingGroupOf(questions, 'q1');
  expect(group?.key).toBe('01KFS4AAA00000000000000009:2');
  expect(group?.members.map(member => member.question.id)).toEqual(['q1', 'q3']);
  expect(group?.material.title).toBe('鲁迅《秋夜》');
  expect(group?.material.paragraphs.length).toBe(numberParagraphs(passage).length);
  expect(group?.material.paragraphs.map(p => p.text).join('')).toBe(passage);
  expect(group?.material.source).toEqual({ id: '01KFS4AAA00000000000000009', rev: 2, type: 'content.asset' });
  expect(readingGroupOf(questions, 'q2')).toBeNull();
  expect(readingGroupOf(questions, undefined)).toBeNull();
  expect(group?.material.links).toEqual([]);
  expect(group?.material.blocks).toEqual([]);
});

const refrain = '一株是枣树，还有一株也是枣树。';
const linked = () => readingGroupOf([
  bank('q1', '(1) 简析开头两段的重复句', [{ ...shared[0]!, pieces: [{ blockId: 'a', text: `在我的后园，可以看见墙外有两株树，${refrain}\n\n这上面的夜的天空，奇怪而高。\n\n然而现在却非常之蓝。` }, { blockId: 'b', text: `在我的后园，可以看见墙外有两株树，${refrain}\n\n枣树，他们简直落尽了叶子。` }] }]),
  bank('q2', '(2) 夜的天空有何象征意味'),
], 'q1');
const criteria: readonly WorkbookFormalCriterion[] = [
  { itemId: 'q1', criterionId: 'c1', outcome: 'scored', materialAnchors: [{ criterionRef: 'refrain-first', paragraphId: 'author-a', charSpan: [0, 15], excerpt: refrain }] },
  { itemId: 'q1', criterionId: 'c2', outcome: 'scored', materialAnchors: [{ criterionRef: 'refrain-second', paragraphId: 'author-b', charSpan: [0, 15], excerpt: refrain }] },
  { itemId: 'q2', criterionId: 'c3', outcome: 'scored', materialAnchors: [{ criterionRef: 'sky', paragraphId: 'sky', charSpan: [0, 4], excerpt: '奇怪而高' }] },
  { itemId: 'not-in-group', criterionId: 'c4', outcome: 'scored', materialAnchors: [{ criterionRef: 'x', paragraphId: 'x', charSpan: [0, 4], excerpt: '非常之蓝' }] },
];

it('links every cited paragraph back to the subquestion whose criterion cited it, including repeated sentences', () => {
  const group = linked();
  expect(group?.material.paragraphs.map(paragraph => paragraph.anchor)).toEqual(['01KFS4AAA00000000000000009:2:p01', '01KFS4AAA00000000000000009:2:p02', '01KFS4AAA00000000000000009:2:p03', '01KFS4AAA00000000000000009:2:p04', '01KFS4AAA00000000000000009:2:p05', '01KFS4AAA00000000000000009:2:p06']);
  const links = passageLinksOf(group!.material.paragraphs, group!.members, criteria);
  expect(links.map(link => [link.anchor.slice(-3), link.itemId, link.criterionRef])).toEqual([
    ['p01', 'q1', 'refrain-first'],
    ['p04', 'q1', 'refrain-second'],
    ['p02', 'q2', 'sky'],
  ]);
  expect(links.map(link => link.label)).toEqual(['(1) 简析开头两段的重复句', '(1) 简析开头两段的重复句', '(2) 夜的天空有何象征意味']);
  expect(passageLinksOf(group!.material.paragraphs, group!.members, undefined)).toEqual([]);
  expect(readingGroupOf(linked()!.members.map(member => member.question), 'q1', criteria)?.material.links).toEqual(links);
});

it('renders persistent reverse links under each cited paragraph and marks the current question', () => {
  const group = { ...linked()!, material: { ...linked()!.material, links: passageLinksOf(linked()!.material.paragraphs, linked()!.members, criteria) } };
  const html = renderToStaticMarkup(createElement(ReadingPassage, { material: group.material, currentItemId: 'q1', onOpenQuestion: () => {} }));
  expect(html).toContain('aria-label="引用本段的题目"');
  expect(html.match(/data-open-question="q1"/g)).toHaveLength(2);
  expect(html.match(/data-open-question="q2"/g)).toHaveLength(1);
  expect(html).not.toContain('data-open-question="not-in-group"');
  expect(html).toContain('aria-current="true"');
  expect(html).toContain('(2) 夜的天空有何象征意味');
  expect(html).toContain('data-linked="q1"');
  expect(html).toContain('data-linked="q2"');
  const current = html.slice(html.indexOf('data-anchor="01KFS4AAA00000000000000009:2:p01"'), html.indexOf('data-anchor="01KFS4AAA00000000000000009:2:p02"'));
  expect(current).toContain('aria-current="true"');
  expect(current).toContain('disabled=""');
  const other = html.slice(html.indexOf('data-anchor="01KFS4AAA00000000000000009:2:p02"'), html.indexOf('data-anchor="01KFS4AAA00000000000000009:2:p03"'));
  expect(other).not.toContain('aria-current');
  expect(other).not.toContain('disabled');
  const unlinked = renderToStaticMarkup(createElement(ReadingPassage, { material: linked()!.material }));
  expect(unlinked).not.toContain('iqdb-passage-links');
  const workspace = renderToStaticMarkup(createElement(ReadingWorkspace, {
    group, currentId: 'q1', submitted: true, verdictOf: (): 'correct' => 'correct', answered: new Set(['q1']), onJump: () => {}, focus: null,
    children: createElement('article', { 'data-card': 'q1' }, 'card'),
  }));
  expect(workspace.match(/data-open-question="q2"/g)).toHaveLength(2);
});

it('keeps supplementary shared parent blocks on the material even when the card hides its own shared aside', () => {
  const withBlocks = [{ ...shared[0]!, blocks: [{ kind: 'formula', id: 'f1', latex: '\\frac{a}{b}' }, { kind: 'text', id: 't1', text: '阅读下面的文字，完成 1～3 题。' }] }];
  const group = readingGroupOf([bank('q1', '(1) 概括段意', withBlocks), bank('q3', '(2) 简析', withBlocks)], 'q1')!;
  expect(group.material.blocks?.map(block => block.id)).toEqual(['f1', 't1']);
  const html = renderToStaticMarkup(createElement(ReadingPassage, { material: group.material }));
  expect(html).toContain('iqdb-passage-blocks');
  expect(html).toContain('class="katex"');
  expect(html).toContain('阅读下面的文字，完成 1～3 题。');
  expect(html.indexOf('iqdb-passage-blocks')).toBeLessThan(html.indexOf('iqdb-passage-paragraphs'));
  const blocksOnly = readingGroupOf([bank('q1', '(1) 概括段意', [{ ...withBlocks[0]!, pieces: [] }])], 'q1');
  expect(blocksOnly?.material.paragraphs).toEqual([]);
  expect(blocksOnly?.material.blocks?.length).toBe(2);
});

it('numbers paragraphs with stable anchors for highlight linking', () => {
  const paragraphs = numberParagraphs('一。\n\n二！\n\n\n三？');
  expect(paragraphs.map(paragraph => [paragraph.anchor, paragraph.text])).toEqual([['p01', '一。'], ['p02', '二！'], ['p03', '三？']]);
  expect(paragraphs[0]?.sentences).toEqual([{ anchor: 'p01s1', text: '一。' }]);
});

it('numbers every piece of a material continuously instead of restarting at 01', () => {
  const paragraphs = numberPassages(['第一段。\n\n第二段。', '第三段。\n\n第四段。'], 'm1:');
  expect(paragraphs.map(paragraph => [paragraph.anchor, paragraph.number])).toEqual([
    ['m1:p01', 1], ['m1:p02', 2], ['m1:p03', 3], ['m1:p04', 4],
  ]);
  const group = readingGroupOf([bank('q1', '(1)', [{ ...shared[0]!, pieces: [{ blockId: 'a', text: '甲一。\n\n甲二。' }, { blockId: 'b', text: '乙一。\n\n乙二。' }] }])], 'q1')!;
  expect(group.material.paragraphs.map(paragraph => paragraph.number)).toEqual([1, 2, 3, 4]);
  expect(new Set(group.material.paragraphs.map(paragraph => paragraph.anchor)).size).toBe(4);
});

it('resolves a formal-assessment material anchor to the rendered paragraph by its excerpt', () => {
  const paragraphs = numberParagraphs('在我的后园，可以看见墙外有两株树。\n\n一株是枣树，还有一株也是枣树。');
  expect(locateAnchor(paragraphs, '墙外有两株树')?.paragraph.anchor).toBe('p01');
  expect(locateAnchor(paragraphs, '还有一株也是枣树。')?.paragraph.anchor).toBe('p02');
  expect(locateAnchor(paragraphs, '原文里没有的句子')).toBeNull();
  expect(locateAnchor(paragraphs, '   ')).toBeNull();
});

it('highlights the exact charSpan of a paragraphId target and ignores a span whose text disagrees', () => {
  const paragraphs = numberParagraphs('一株是枣树，还有一株也是枣树。\n\n这上面的夜的天空，奇怪而高。');
  const target = { paragraphId: 'author-para-1', charSpan: [6, 15] as const, excerpt: '还有一株也是枣树。' };
  const hit = locateAnchor(paragraphs, target)!;
  expect(hit.paragraph.anchor).toBe('p01');
  expect(hit.span).toEqual([6, 15]);
  expect(splitForSpan(hit.paragraph.text, hit.span)).toEqual({ before: '一株是枣树，', mark: '还有一株也是枣树。', after: '' });
  const wrongSpan = locateAnchor(paragraphs, { ...target, charSpan: [0, 4] as const, excerpt: '夜的天空' })!;
  expect(wrongSpan.paragraph.anchor).toBe('p02');
  expect(wrongSpan.span).toEqual([4, 8]);
  expect(locateAnchor(paragraphs, { paragraphId: 'author-para-2', charSpan: [0, 3] as const, excerpt: '不存在' })).toBeNull();
});

it('maps a charSpan authored against text with soft line breaks onto the rendered paragraph', () => {
  const paragraphs = numberParagraphs('我家门前有两棵树，\n一棵是枣树，\n另一棵也是枣树。');
  const hit = locateAnchor(paragraphs, { paragraphId: 'p', charSpan: [9, 15] as const, excerpt: '一棵是枣树，' })!;
  expect(hit.paragraph.text).toBe('我家门前有两棵树，一棵是枣树，另一棵也是枣树。');
  expect(hit.span).toEqual([9, 15]);
});

it('lands repeated excerpts on different paragraphs by their ordinal among same-text anchors', () => {
  const paragraphs = numberParagraphs('重复的句子。\n\n中间一段。\n\n重复的句子。');
  expect(locateAnchor(paragraphs, '重复的句子。')?.paragraph.anchor).toBe('p01');
  expect(locateAnchor(paragraphs, '重复的句子。', { sameExcerptIndex: 1, sameExcerptCount: 2 })?.paragraph.anchor).toBe('p03');
  expect(locateAnchor(paragraphs, '重复的句子。', { sameExcerptIndex: 0, sameExcerptCount: 2 })?.paragraph.anchor).toBe('p01');
  expect(locateAnchor(paragraphs, '中间一段。', { sameExcerptIndex: 1, sameExcerptCount: 2 })?.paragraph.anchor).toBe('p02');
});

it('renders the structured passage with paragraph numbers, source attribution and ordered parts', () => {
  const html = renderToStaticMarkup(createElement(QuestionStructureView, { structure: {
    version: 'question-structure@1', summary: '', prompt: '阅读下面的文字。',
    material: { kind: 'sharedMaterial', id: 'shared', title: '鲁迅《秋夜》', paragraphs: numberParagraphs(passage), source: { id: '01KFS4AAA00000000000000009', rev: 2, type: 'content.asset' } },
    blocks: [{ kind: 'formula', id: 'f', latex: '\\frac{a}{b}' }, { kind: 'table', id: 't', rows: [['x', 'y'], ['1', '2']] }],
    parts: [
      { id: 'p1', rev: 1, label: '(1)', order: 1, title: '秋夜 (1)', prompt: '(1) 概括段意', blocks: [] },
      { id: 'p2', rev: 1, label: '(2)', order: 2, title: '秋夜 (2)', prompt: '(2) 简析', blocks: [], status: 'release_ready' },
    ],
  } }));
  expect(html).toContain('iqdb-passage-source');
  expect(html).toContain('第 2 版');
  expect(html).toContain('class="iqdb-passage-number"');
  expect(html).toContain('class="katex"');
  expect(html).toContain('<table class="iqdb-table"');
  expect(html.match(/iqdb-part"/g)).toHaveLength(2);
  expect(html.indexOf('id="part-p1"')).toBeLessThan(html.indexOf('id="part-p2"'));
});

it('renders the workspace with a jump list of sibling questions and a mobile drawer trigger', () => {
  const group = readingGroupOf([bank('q1', '(1) 概括段意'), bank('q3', '(2) 简析')], 'q1')!;
  const html = renderToStaticMarkup(createElement(ReadingWorkspace, {
    group, currentId: 'q1', submitted: false, verdictOf: () => undefined, answered: new Set(['q3']), onJump: () => {}, focus: null,
    children: createElement('article', { 'data-card': 'q1' }, 'card'),
  }));
  expect(html).toContain('data-card="q1"');
  expect(html).toContain('阅读大题 · 共 2 小问');
  expect(html).toContain('同篇小问');
  expect(html).toContain('查看原文');
  expect(html).toContain('is-answered');
  expect(html).not.toContain('(1) 概括段意</span>');
  expect(html.match(/data-anchor="01KFS4AAA00000000000000009:2:p01"/g)).toHaveLength(2);
  expect(html.match(/id="01KFS4AAA00000000000000009:2:p01"/g)).toHaveLength(1);
});

it('marks exactly the anchor sentence inside the passage and exposes the paragraph anchor for scrolling', () => {
  const material: SharedMaterialWire = { kind: 'sharedMaterial', id: 'shared', title: null, source: null, paragraphs: numberParagraphs('一株是枣树，还有一株也是枣树。\n\n这上面的夜的天空，奇怪而高。') };
  const html = renderToStaticMarkup(createElement(ReadingPassage, { material, highlight: { anchor: 'p02', span: [4, 8] } }));
  expect(html).toContain('data-anchor="p02"');
  expect(html).toContain('data-highlight="span"');
  expect(html).toContain('<mark class="iqdb-passage-mark">夜的天空</mark>');
  expect(html).not.toContain('<mark class="iqdb-passage-mark">这上面的');
  const paragraphOnly = renderToStaticMarkup(createElement(ReadingPassage, { material, highlight: { anchor: 'p01', span: null } }));
  expect(paragraphOnly).toContain('data-highlight="paragraph"');
  expect(paragraphOnly).not.toContain('<mark');
  const badSpan = renderToStaticMarkup(createElement(ReadingPassage, { material, highlight: { anchor: 'p01', span: [3, 99] } }));
  expect(badSpan).not.toContain('<mark');
});

it('folds doubled TeX escapes on the client and renders a clean formula', () => {
  expect(foldTexEscapes('\\\\frac{a}{b} + \\\\(x\\\\)')).toBe('\\frac{a}{b} + \\(x\\)');
  expect(foldTexEscapes('\\frac{a}{b}')).toBe('\\frac{a}{b}');
  const html = renderToStaticMarkup(createElement(QuestionStructureView, { structure: {
    version: 'question-structure@1', summary: '', prompt: '', material: null,
    blocks: [{ kind: 'formula', id: 'f', latex: '\\\\frac{v}{t}' }], parts: [],
  } }));
  expect(html).toContain('class="katex"');
  expect(html).not.toContain('fracvt');
});
