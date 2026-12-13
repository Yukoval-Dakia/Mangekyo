// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { MarkCorrectedButton } from '../workbook-v2/RubricAssessmentCard.tsx';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import { consumePendingCompanionBacktrace } from '../shell/desk-lens-events';
import * as api from '../api';
import * as navigation from '../shared/safe-navigation';
import { BlockTree } from './blocks.tsx';
import { type Page, type ReflectionPatch } from './contract.ts';
import { WarmStartPractice } from './TextbookWorkspace.tsx';

const patch = {
  sourceId: 'original', kind: 'learner_reflection_pin', blockId: 'b', accessEpoch: '0', sourceRev: 1, conceptId: 'c',
  sourceLabel: '上次做【守恒练习 · 第 1 题】你自己记下了这句', thoughtPin: '先选系统，\n再看外力。', sticky: false,
} as ReflectionPatch;
const page: Page = {
  id: 'p', rev: 1, title: '动量守恒', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '系统受力' } }],
  reflections: { pending: [patch], pinned: [] },
};

it.each([['钉在段旁', 'accept'], ['先不用', 'dismiss']])('段旁静默认领 %s 只提交来源和决定', async (label, decision) => {
  const commit = vi.fn(async () => true);
  const tree = (data: Page) => <BlockTree page={data} editable pinned={false} stage={vi.fn()} onQuickCommit={commit} />;
  const harness = await mountComponent(tree(page));
  try {
    const row = harness.container.querySelector('#tb-b .tb-reflection-row')!;
    expect(row.textContent).toContain(patch.thoughtPin);
    await clickElement([...row.querySelectorAll('button')].find(button => button.textContent === label)!);
    expect(commit).toHaveBeenCalledWith({
      kind: patch.kind, sourceId: patch.sourceId, blockId: 'b', conceptId: 'c', sourceRev: 1, accessEpoch: '0', decision,
    }, null);
    const pinned = decision === 'accept' ? [{ ...patch, sticky: true }] : [];
    await harness.rerender(tree({ ...page, reflections: { pending: [], pinned } }));
    expect(harness.container.querySelector('.tb-reflection-row, [role=dialog]')).toBeNull();
    expect(harness.container.querySelector('.tb-reflection-pin')?.textContent).toBe(pinned[0]?.thoughtPin);
  } finally { await harness.unmount(); }
});

it('打开暖机段不出题，仅主动点击才进入一题复测', async () => {
  const issue = vi.spyOn(api, 'issueGraphQuickPaper').mockResolvedValue({
    kind: 'paper', paperId: 'new', questionCount: 1, href: '/papers/new', title: '随手一题',
  });
  const navigate = vi.spyOn(navigation, 'navigateSpa').mockImplementation(() => {});
  const harness = await mountComponent(<WarmStartPractice conceptId="c" />);
  try {
    expect(issue).not.toHaveBeenCalled();
    const button = harness.container.querySelector('button')!;
    expect(button.textContent).toBe('手热了，做 1 道小题试试');
    await clickElement(button);
    expect(issue).toHaveBeenCalledWith('c', { count: 1 });
    expect(navigate).toHaveBeenCalledWith('/papers/new');
  } finally {
    await harness.unmount();
    vi.restoreAllMocks();
  }
});

it('订正反思默认仅保存，只有勾选学习用途才提交 teaching', async () => {
  const mark = vi.fn();
  const harness = await mountComponent(<MarkCorrectedButton busy={false} recorded={false} onMark={mark} />);
  try {
    const note = '我的反思\n是先找外力';
    await setInputValue(harness.container.querySelector('textarea')!, note);
    const button = harness.container.querySelector('button')!;
    const grant = harness.container.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    expect(grant.checked).toBe(false);
    await clickElement(button);
    expect(mark).toHaveBeenLastCalledWith({ note });
    await clickElement(grant);
    await clickElement(button);
    expect(mark).toHaveBeenLastCalledWith({ note, purpose: 'teaching' });
  } finally { await harness.unmount(); }
});

it('MAN-307 历史微检验只读，手动开练时把引用中的固定题版交给题库', async () => {
  const watermark = await import('../draft-watermark');
  vi.spyOn(watermark, 'useDraftWatermark').mockReturnValue({ ready: true, notice: null });
  const issue = vi.spyOn(api, 'api').mockRejectedValue(new Error('题版已变化'));
  const text = '> [!check] 动量\n> 两杆末速度相同，总动量一定为零吗？\n> - [ ] 是\n> - [x] 否';
  const data: Page = { ...page, blocks: [
    { id: 'check', parentId: null, body: { kind: 'text', text } },
    { id: 'ref', parentId: null, body: {
      kind: 'reference', role: 'question', presentation: 'embed',
      target: { fact: { learner: 'learner', id: 'bank', rev: 3 }, type: 'content.asset', anchor: { kind: 'whole' } },
    } } as Page['blocks'][number],
  ] };
  const view = await mountComponent(<BlockTree page={data} editable={false} pinned={false} stage={vi.fn()} />);
  try {
    expect(view.container.querySelector('a[href="/materials/records/bank"]')).toBeTruthy();
    expect(view.container.querySelector('.tb-callout--check button')).toBeNull();
    expect(view.container.querySelector('.tb-callout--check')?.textContent).toContain('否');
    expect(issue).not.toHaveBeenCalled();
    await clickElement([...view.container.querySelectorAll('button')].find(b => b.textContent === '用这个版本开练')!);
    expect(issue).toHaveBeenCalledWith('/iqdb/papers', {
      method: 'POST', body: { requestId: expect.any(String), sourceRef: { id: 'bank', rev: 3 } },
    });
  } finally {
    await view.unmount();
    vi.restoreAllMocks();
  }
});

it('随读微检验带原段落与列表子项内容及授权页面对象打开同伴，不调用教材写入', async () => {
  const onAssist = vi.fn();
  const longText = '系统在惯性系中受合外力为零时总动量守恒，' + '注意内力成对出现且冲量相互抵消，'.repeat(12) + '尾句必须保留。';
  const data = {
    ...page, id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', accessEpoch: '0', purpose: ['teaching'],
    blocks: [
      { id: 'b', parentId: null, body: { kind: 'text' as const, text: longText } },
      { id: 'list', parentId: null, body: { kind: 'list' as const, order: 'bullet' as const } },
      { id: 'item1', parentId: 'list', body: { kind: 'text' as const, text: '先划定系统边界' } },
      { id: 'item2', parentId: 'list', body: { kind: 'text' as const, text: '再核对合外力是否为零' } },
    ],
  };
  const view = await mountComponent(<BlockTree page={data} editable pinned={false} stage={vi.fn()} onAssist={onAssist} />);
  try {
    const clickInside = (blockId: string, text: string) => clickElement(
      [...view.container.querySelectorAll(`[data-block-id="${blockId}"] button`)].find(b => b.textContent?.includes(text))!,
    );
    await clickInside('b', 'AI 补强');
    await clickInside('b', '出一道随读微检验');
    expect(onAssist).not.toHaveBeenCalled();
    const longPayload = consumePendingCompanionBacktrace();
    expect(longPayload).toMatchObject({
      prompt: expect.stringContaining('随读微检验'),
      currentObject: { kind: 'page', id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 1 },
      textbookAsk: { pageId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', blockId: 'b', rev: 1 },
    });
    expect(longPayload?.anchorText).toContain('尾句必须保留。');

    await clickInside('list', 'AI 补强');
    await clickInside('list', '出一道随读微检验');
    const listPayload = consumePendingCompanionBacktrace();
    expect(listPayload?.anchorText).toContain('先划定系统边界');
    expect(listPayload?.anchorText).toContain('再核对合外力是否为零');
    expect(listPayload?.anchorText).not.toContain('要点列表');
  } finally {
    await view.unmount();
  }
});
