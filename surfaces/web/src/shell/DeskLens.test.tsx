// @vitest-environment happy-dom
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness';
import * as transport from '../api';
import { UnifiedDeskLens, type UnifiedDeskLensProps } from './DeskLens';
import type { DeskLensSlot } from './desk-lens-events';

const evidence = {
  title: '碰撞错题',
  conceptId: 'c/1',
  conceptTitle: '动量守恒',
  paperId: 'p/1',
  mistakeSummary: '没有检查外力',
  anchorText: '合外力为零',
  summary: '先选取系统',
};

function lensProps(): UnifiedDeskLensProps {
  return {
    open: true,
    slot: 'backtrace',
    route: '/today',
    pageLabel: '今天',
    settings: {
      activeProviderId: 'p1', model: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1/v1',
      reasoningEffort: 'low', hasKey: true, hasExaKey: false, allowSearch: false, mcpServers: [], providers: [],
    },
    chats: { data: [], error: false, reload: vi.fn() },
    onSlotChange: vi.fn(),
    onNavigate: vi.fn(),
    onClose: vi.fn(),
    onOpenSettings: vi.fn(),
    onNavigateOriginal: vi.fn(),
    onReturnNavigate: vi.fn(),
    onAskFromBacktrace: vi.fn(),
    onInspectBacktraceReference: vi.fn(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

function button(panel: Element, text: string) {
  return [...panel.querySelectorAll('button')].find(item => item.textContent === text)!;
}

it('双轨溯源从空槽更新为两条证据，跳转编码标识，提问和预览保留完整上下文', async () => {
  vi.spyOn(transport, 'api').mockResolvedValue({});
  const props = lensProps();
  const view = await mountComponent(<UnifiedDeskLens {...props} />);
  try {
    const panel = view.container.querySelector('[role=tabpanel][aria-label="双轨溯源"]')!;
    expect(panel.textContent).toContain('双轨溯源槽');
    expect(panel.querySelector('button')).toBeNull();
    await view.rerender(<UnifiedDeskLens {...props} backtrace={evidence} />);
    expect(panel.querySelector('[aria-label="错题与作答轨"]')?.textContent).toContain(evidence.mistakeSummary);
    expect(panel.querySelector('blockquote')?.textContent).toBe(evidence.anchorText);
    expect(panel.querySelector('[aria-label="教材与概念轨"]')?.textContent).toContain(evidence.summary);
    await clickElement(button(panel, '带着溯源问同伴'));
    await clickElement(button(panel, '在参考槽预览'));
    expect(props.onAskFromBacktrace).toHaveBeenCalledWith(evidence);
    expect(props.onInspectBacktraceReference).toHaveBeenCalledWith(evidence);
    await clickElement(button(panel, '跳至教材概念 ↗'));
    await clickElement(button(panel, '打开原卷'));
    expect(props.onNavigate).toHaveBeenNthCalledWith(1, '/materials?concept=c%2F1');
    expect(props.onNavigate).toHaveBeenNthCalledWith(2, '/papers/p%2F1');
  } finally {
    await view.unmount();
  }
});

it('切槽保留同伴输入，溯源引用可解除聚焦、移除，重复序号不重新插入', async () => {
  const api = vi.spyOn(transport, 'api').mockResolvedValue({});
  const props = lensProps();
  function Lens() {
    const [slot, setSlot] = useState<DeskLensSlot>('companion');
    const [citation, setCitation] = useState<UnifiedDeskLensProps['pendingCitation']>();
    return <UnifiedDeskLens {...props} slot={slot} onSlotChange={setSlot} backtrace={evidence}
      pendingCitation={citation && { ...citation }} onAskFromBacktrace={payload => {
        setCitation({ title: payload.title, text: payload.mistakeSummary!, seq: 1 });
        setSlot('companion');
      }} />;
  }
  const view = await mountComponent(<Lens />);
  try {
    const tabs = view.container.querySelector('[role=tablist][aria-label="同伴侧栏选项"]')!;
    const panel = view.container.querySelector<HTMLElement>('[role=tabpanel][aria-label="同伴"]')!;
    const draft = panel.querySelector('textarea')!;
    await setInputValue(draft, '怎么选系统？');
    await clickElement(button(tabs, '参考材料'));
    expect(panel.hidden).toBe(true);
    expect(button(tabs, '参考材料').getAttribute('aria-selected')).toBe('true');
    await clickElement(button(tabs, '双轨溯源'));
    await clickElement(button(view.container, '带着溯源问同伴'));
    expect(panel.hidden).toBe(false);
    expect(button(tabs, '同伴').getAttribute('aria-selected')).toBe('true');
    expect(panel.querySelector('textarea')).toBe(draft);
    expect(draft.value).toBe('怎么选系统？');
    expect(panel.textContent).toContain('聚焦：碰撞错题');
    expect(panel.querySelector('.companion-quote-chip')?.textContent).toContain(evidence.mistakeSummary);
    await clickElement(panel.querySelector('[aria-label="取消聚焦"]')!);
    expect(panel.textContent).toContain('当前：今天');
    await clickElement(panel.querySelector('[aria-label="移除引用"]')!);
    await clickElement(button(tabs, '双轨溯源'));
    await clickElement(button(tabs, '同伴'));
    expect(panel.querySelector('.companion-quote-chip')).toBeNull();
    expect(draft.value).toBe('怎么选系统？');
    for (const [, options] of api.mock.calls) {
      expect(options?.method ?? 'GET').toBe('GET');
    }
  } finally {
    await view.unmount();
  }
});
