// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, pressKey, setInputValue } from './__tests__/dom-harness';
import * as transport from './api';
import { CompanionCorePane } from './shell/DeskLens';
import { WorkspaceAccessPanel } from './workspace-access';
import { WorkspaceLibrary } from './workspace-records';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
});

it('MAN-161 四处不再渲染下拉、查询提交按钮或默认假标题', () => {
  const sources = import.meta.glob([
    './workspace-records.tsx', './workspace-access.tsx', './shell/DeskLens.tsx',
    './shell/CompanionCorePane.tsx', './shell/CompanionMaterialFocus.tsx',
    './studio-critique/StudioCritiqueSurface.tsx', './workspace-filters.tsx',
  ], { query: '?raw', import: 'default', eager: true });
  expect(Object.keys(sources)).toHaveLength(7);
  for (const [file, source] of Object.entries(sources)) {
    expect(source, file).not.toMatch(/<select\b|>\s*(查找|搜索)\s*<|新开放作品/);
    if (file.includes('workspace-')) expect(source, file).not.toMatch(/<form\b|type="submit"/);
  }
});

it('MAN-161 点按或方向键切段会同步摘录、选中态与键盘焦点', async () => {
  vi.spyOn(transport, 'api').mockResolvedValue({});
  const source = { id: 'sample', title: '长文', text: '第一章\n' + '甲'.repeat(1600) + '\n\n第二章\n' + '乙'.repeat(1600) };
  const view = await mountComponent(<CompanionCorePane mode="page" active={false} settings={undefined} source={source} />);
  try {
    const card = view.container.querySelector('.source-focus')!;
    expect(card.querySelector('select')).toBeNull();
    const [first, second] = card.querySelectorAll('button[role=radio]');
    expect(first?.getAttribute('aria-checked')).toBe('true');
    await clickElement(card.querySelector('.material-focus-preview button')!);
    await clickElement(second!);
    expect(second?.getAttribute('aria-checked')).toBe('true');
    expect(card.querySelector('.material-focus-preview p')?.textContent).toContain('第二章');
    await pressKey(second!, 'ArrowLeft');
    expect(document.activeElement).toBe(first);
    expect(card.querySelector('.material-focus-preview p')?.textContent).toContain('第一章');
  } finally {
    await view.unmount();
  }
});

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const categories = [{ id: 'note', label: '笔记' }];
const page = { items: [], nextCursor: 'page2', categories };

it.each(['同伴工作区', '学习记录授权'])('MAN-161 %s 分类、翻页、合成期间取消防抖，清除后忽略迟到的结果', async name => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const library = name === '同伴工作区';
  history.replaceState(null, '', '/materials/workspace?kind=question&from=paper');
  const requests: URLSearchParams[] = [];
  let late!: (result: unknown) => void;
  vi.spyOn(transport, 'api').mockImplementation(async path => {
    const params = new URL(path, location.href).searchParams;
    requests.push(params);
    if (params.get('query') === '方程') return new Promise(resolve => { late = resolve; });
    return page;
  });
  const view = await mountComponent(library ? <WorkspaceLibrary /> : <WorkspaceAccessPanel />);
  const button = (label: string) => [...view.container.querySelectorAll('button')].find(el => el.textContent === label)!;
  try {
    expect(view.container.querySelector('select, form, [type=submit]')).toBeNull();
    expect(button('搜索') ?? button('查找')).toBeUndefined();
    const input = view.container.querySelector('input')!;
    const category = button(library ? '概念' : '笔记');
    if (library) expect(button('题目').getAttribute('aria-checked')).toBe('true');
    await clickElement(category);
    expect(category.getAttribute('aria-checked')).toBe('true');
    expect(requests.at(-1)?.get(library ? 'kind' : 'category')).toBe(library ? 'concept' : 'note');
    await clickElement(button('下一页'));
    expect(requests.at(-1)?.get('cursor')).toBe('page2');
    if (library) expect(location.search).toContain('cursor=page2');
    await clickElement(button(library ? '返回第一页' : '上一页'));
    expect(requests.at(-1)?.get('cursor')).toBeFalsy();
    await clickElement(button('下一页'));
    const count = requests.length;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'fang');
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    });
    await advance(500);
    expect(requests).toHaveLength(count);
    await act(async () => { input.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await setInputValue(input, '方');
    await act(async () => { input.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    await setInputValue(input, '方cheng');
    await pressKey(input, 'Enter', { isComposing: true });
    await advance(500);
    expect(requests).toHaveLength(count);
    await setInputValue(input, '方程');
    await act(async () => { input.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await advance(299);
    expect(requests).toHaveLength(count);
    await advance(1);
    expect(requests).toHaveLength(count + 1);
    expect(requests.at(-1)?.get('query')).toBe('方程');
    expect(requests.at(-1)?.get('cursor')).toBeFalsy();
    if (library) {
      expect(new URLSearchParams(location.search).get('query')).toBe('方程');
      expect(location.search).toContain('from=paper');
      expect(location.search).not.toContain('cursor');
    }
    await clickElement(button('清除搜索'));
    expect(input.value).toBe('');
    expect(requests.at(-1)?.get('query')).toBeFalsy();
    await act(async () => { late({ ...page, items: [{ id: 'old', title: '旧结果', purposes: [] }] }); });
    expect(view.container.textContent).not.toContain('旧结果');
  } finally {
    await view.unmount();
  }
});
