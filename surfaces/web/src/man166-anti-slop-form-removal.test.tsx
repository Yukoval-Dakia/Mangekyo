// @vitest-environment happy-dom
import { createElement, type ReactElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, setInputValue } from './__tests__/dom-harness.ts';
import { Organizer, type OrganizerMaterial } from './organizer.tsx';
import { SealedPracticeAuthor } from './sealed-practice.tsx';
import { ResearchSettings } from './research.tsx';

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });

const materials: OrganizerMaterial[] = [
  { id: '01MATERIALALPHA0000000000', title: '二次函数图像讲义', text: '' },
  { id: '01MATERIALBETA00000000000', title: '电磁感应笔记', text: '' },
];
const note = {
  id: '01NOTE00000000000000000', rev: 1, title: '已有笔记', markdown: '正文',
  source: { id: materials[0]!.id, title: materials[0]!.title }, versions: [],
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeAll(() => {
  localStorage.setItem('mangekyo:lifecycle-watermark', '0');
  fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    void init;
    if (url.endsWith('/api/lifecycle')) {
      return json({ watermark: '0', tombstones: [] }, { 'X-Deletion-Watermark': '0' });
    }
    if (url.endsWith('/api/research/settings')) {
      return json({ enabled: true, revision: 1, jitPrep: true, pace: 'standard', retentionDays: 30 });
    }
    if (url.endsWith('/api/care/support')) return json({ pause: { active: false, expiresAt: null } });
    if (url.endsWith('/api/review')) return json([{ prompt: '计算 12 × 7。' }]);
    if (url.endsWith('/api/organizer')) return json({ notes: [] });
    if (url.includes('/api/organizer?')) return json({ notes: [note] });
    if (url.includes('/api/bus/query')) return json({ items: [] });
    if (url.endsWith('/api/papers/sealed-practice')) {
      return json({ id: '01PAPER000000000000000', path: '/papers/01PAPER000000000000000' }, { 'X-Deletion-Watermark': '0' });
    }
    return json({ error: 'unavailable in test' }, { 'X-Deletion-Watermark': '0' });
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

function sealedAuthor(): ReactElement {
  return createElement(SealedPracticeAuthor);
}

function organizer(materialList: readonly OrganizerMaterial[], search = ''): ReactElement {
  window.history.replaceState(null, '', '/notes' + search);
  return createElement(Organizer, { materials: materialList });
}

describe('MAN-166 拔除三处工程表单', () => {
  it('research 设置：无 select，保留安心暂停单键与一行只读现状', async () => {
    const view = await mountComponent(createElement(ResearchSettings));
    await flush();
    expect(view.container.querySelectorAll('select')).toHaveLength(0);
    const text = view.container.textContent ?? '';
    expect(text).toContain('安心暂停 24 小时');
    expect(text).toContain('自动调整');
    expect(text).not.toContain('轻柔');
    expect(text).not.toContain('保留期');
    await view.unmount();
  });

  it('organizer 关联材料：无 select，用单行即时过滤的选择器并自动预选来源材料', async () => {
    const view = await mountComponent(organizer(materials, '?material=' + materials[1]!.id));
    await flush();
    expect(view.container.querySelectorAll('select')).toHaveLength(0);
    const text = view.container.textContent ?? '';
    expect(text).toContain(materials[1]!.title);
    expect(text).not.toContain('不链接');
    const trigger = view.container.querySelector<HTMLButtonElement>('.sop-trigger');
    expect(trigger).toBeTruthy();
    expect(trigger!.textContent).toContain(materials[1]!.title);
    await clickElement(trigger!);
    await flush();
    const search = view.container.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search).toBeTruthy();
    await setInputValue(search!, '电磁');
    // Drain the picker's 140ms search debounce, then its catalog-loading microtask chain.
    await new Promise(resolve => setTimeout(resolve, 220));
    await flushMicrotasks(8);
    // The picker shows exactly the one material whose title matches the instant filter.
    const rows = [...view.container.querySelectorAll<HTMLButtonElement>('.sop-row')];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('电磁感应笔记');
    await view.unmount();
  });

  it('organizer 无材料来源时不静默丢弃：选择器可用且不预选「不链接」占位', async () => {
    const view = await mountComponent(organizer(materials));
    await flush();
    expect(view.container.textContent).not.toContain('不链接');
    const trigger = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes('选择材料'));
    expect(trigger).toBeTruthy();
    await view.unmount();
  });

  it('整数练习：单键零表单，无 number 输入与 allowTeaching 复选框', async () => {
    const view = await mountComponent(sealedAuthor());
    await flush();
    const disclosure = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes('新建整数练习'));
    expect(disclosure).toBeTruthy();
    await clickElement(disclosure!);
    await flush();
    expect(view.container.querySelectorAll('select')).toHaveLength(0);
    expect(view.container.querySelectorAll('input')).toHaveLength(0);
    expect(view.container.textContent).not.toContain('allowTeaching');
    expect(view.container.textContent).not.toContain('出题方式');
    const button = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes('来一道整数练习'));
    expect(button).toBeTruthy();
    fetchMock.mockClear();
    await clickElement(button!);
    await flush();
    const post = fetchMock.mock.calls.find(c => String(c[0]).endsWith('/api/papers/sealed-practice'));
    expect(post).toBeTruthy();
    const init = post![1] as { body: string };
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(body.generate).toBe(true);
    expect(['add', 'subtract', 'multiply']).toContain(body.operation);
    expect(body).not.toHaveProperty('left');
    expect(body).not.toHaveProperty('allowTeaching');
    await view.unmount();
  });
});

async function flush(turns = 6, ms = 0): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise(resolve => setTimeout(resolve, ms));
  }
}
