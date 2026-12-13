// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness';
import * as transport from '../api';
import { MemoryOverviewPanel } from './MemoryOverviewPanel';
import { normalizeOverview } from './memory-overview-data';

it('按场景展示背景字数，展开说明只列出真正未带入的内容', async () => {
  const api = vi.spyOn(transport, 'api').mockImplementation(async path => {
    if (path === '/me/context-preview?surface=copilot') return {
      surface: 'copilot', totalEstimatedTokens: 211, staleFallbackUsed: true,
      blocks: [{ id: 'B2' }, { id: 'B7' }],
      omissions: [
        { blockId: 'B7', cause: 'stale_fallback', count: 1 },
        { blockId: 'B2', cause: 'held', count: 2, reason: '内部说明' },
      ],
    };
    if (path === '/me/context-preview?surface=classroom') return {
      surface: 'classroom', totalEstimatedTokens: 21, blocks: [{ id: 'B4', renderedText: '牛顿\nNewton 🧲' }], omissions: [],
    };
    throw new Error('未请求的场景');
  });
  const initialOverview = normalizeOverview({ memoryNetwork: { threads: [] } });
  const view = await mountComponent(<MemoryOverviewPanel initialOverview={initialOverview} initialComparisons={null} />);
  try {
    const preview = view.container.querySelector('.mn-preview')!;
    expect(preview.textContent).toContain('同伴当前看到的背景');
    expect(preview.textContent).toContain('带入 2 项背景 · 约 200 字');
    expect(view.container.querySelector('[aria-label="按类型筛选记忆"]')?.textContent).toContain('全部记录');
    const toggle = preview.querySelector<HTMLButtonElement>('.mn-collapse-toggle')!;
    expect(toggle.textContent).toBe('本次未带入说明（2 项）');
    await clickElement(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(preview.textContent).toContain('我的偏好 · 你选择了暂不带入（2 项）');
    expect(preview.textContent).not.toMatch(/tokens|直读|B[27]|内部说明|stale_fallback/);
    const scenes = preview.querySelectorAll<HTMLButtonElement>('[aria-label="切换学习场景"] button');
    expect(scenes).toHaveLength(5);
    await clickElement([...scenes].find(button => button.textContent === '课堂')!);
    expect(preview.textContent).toContain('带入 1 项背景 · 约 9 字');
    expect(preview.textContent).not.toContain('本次未带入说明');
  } finally {
    await view.unmount();
    api.mockRestore();
  }
});
