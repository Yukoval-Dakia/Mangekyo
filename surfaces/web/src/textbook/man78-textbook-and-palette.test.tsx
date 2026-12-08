// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { MaterialsSurface } from '../materials-v2/MaterialsSurface.tsx';
import {
  CommandPalette,
  dedupeCommandPaletteItems,
  KIND_LABELS,
  sanitizePaletteLatex,
  type CommandPaletteItem,
} from '../shell/CommandPalette.tsx';
import StudioTextbooks from './StudioTextbooks.tsx';

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

describe('MAN-78 living textbook polling & CommandPalette fixes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not show fake preparing skeleton or run idle setInterval when no active job or preparing task exists', async () => {
    let shelfFetches = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/textbooks?shelf=1')) {
          shelfFetches += 1;
          return jsonResponse({
            pages: [{ id: 'tb-1', title: '动量守恒', rev: 1, form: 'full' }],
            enabled: true,
            hasLearningBasis: true,
            preparing: null,
          });
        }
        if (url.includes('/api/jobs')) {
          // Stale finished job must not trigger the "后台正在撰写" notice.
          return jsonResponse({
            jobs: [{ id: 'job-done', kind: 'textbook_generate', status: 'done', input: { topic: '旧章节' } }],
          });
        }
        return jsonResponse({});
      }),
    );

    const view = await mountComponent(<StudioTextbooks editor={false} />);
    await flushMicrotasks(6);

    expect(shelfFetches).toBe(1);
    expect(view.container.textContent).toContain('动量守恒');
    expect(view.container.textContent).not.toContain('正在整理「');
    expect(view.container.textContent).not.toContain('后台正在撰写');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(shelfFetches).toBe(1);

    await view.unmount();
  });

  it('stops StudioTextbooks polling immediately when switching away from the textbooks tab in MaterialsSurface', async () => {
    let shelfFetches = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/textbooks?shelf=1')) {
          shelfFetches += 1;
          return jsonResponse({
            pages: [{ id: 'tb-1', title: '电磁感应', rev: 1, form: 'full' }],
            enabled: true,
            hasLearningBasis: true,
            preparing: { title: '楞次定律', reason: 'goal' },
          });
        }
        if (url.includes('/api/jobs')) return jsonResponse({ jobs: [] });
        return jsonResponse({});
      }),
    );

    const view = await mountComponent(
      <MaterialsSurface
        defaultTab="textbooks"
        syncUrl={false}
        renderTextbooks={() => <StudioTextbooks editor={false} />}
        renderBundle={() => <div data-testid="bundle-pane">概念打包</div>}
      />,
    );
    await flushMicrotasks(6);

    expect(view.container.textContent).toContain('正在整理「楞次定律」');
    expect(shelfFetches).toBe(1);

    // While textbooks tab is active with real preparing state, 2s poll ticks.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    await flushMicrotasks(4);
    expect(shelfFetches).toBeGreaterThanOrEqual(2);
    const fetchesBeforeSwitch = shelfFetches;

    // Switching away to another tab unmounts StudioTextbooks and stops all intervals.
    const bundleTab = Array.from(view.container.querySelectorAll('[role="tab"]')).find(t => t.textContent?.includes('概念打包'))!;
    await clickElement(bundleTab);
    expect(view.container.querySelector('[data-testid="bundle-pane"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await flushMicrotasks(4);
    expect(shelfFetches).toBe(fetchesBeforeSwitch);

    await view.unmount();
  });

  it('localizes note badge to Chinese, deduplicates concept titles, and safely cleans LaTeX in CommandPalette', async () => {
    expect(KIND_LABELS.note).toBe('笔记');
    expect(sanitizePaletteLatex('已知 $\\frac{x^2}{2} + \\sqrt{x} \\le \\pi$ 且 $a + b')).toBe('已知 x^2/2 + √(x) ≤ π 且');
    expect(sanitizePaletteLatex('$$E = mc^2$$')).toBe('E = mc^2');

    const rawItems: CommandPaletteItem[] = [
      { id: 'n1', kind: 'note', title: '课堂笔记', subtitle: '动量守恒笔记', href: '/materials/records/n1' },
      { id: 'c1', kind: 'concept', title: '动量守恒', subtitle: '合外力为零时守恒', href: '/materials?tab=graph&focus=c1' },
      { id: 'c2', kind: 'concept', title: ' 动量守恒 ', subtitle: '重复概念项', href: '/materials?tab=graph&focus=c2' },
      { id: 'q1', kind: 'question', title: '求 $\\frac{1}{2}mv^2$', subtitle: '已知 $v \\le 3$ 和 $\\sqrt{2}$', href: '/papers/p1' },
    ];
    expect(dedupeCommandPaletteItems(rawItems).map(i => i.id)).toEqual(['n1', 'c1', 'q1']);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ items: rawItems })),
    );

    const view = await mountComponent(<CommandPalette open onClose={() => {}} onNavigate={() => {}} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    await flushMicrotasks(6);

    const options = Array.from(view.container.querySelectorAll('[role="option"]'));
    expect(options).toHaveLength(3);
    const badges = options.map(opt => opt.querySelector('.cmd-palette-kind')?.textContent);
    expect(badges).toEqual(['笔记', '概念', '题目']);
    expect(view.container.textContent).not.toContain('重复概念项');
    expect(options[2]?.textContent).toContain('求 1/2mv^2');
    expect(options[2]?.textContent).toContain('已知 v ≤ 3 和 √(2)');
    expect(options[2]?.textContent).not.toContain('\\frac');
    expect(options[2]?.textContent).not.toContain('$');

    await view.unmount();
  });
});
