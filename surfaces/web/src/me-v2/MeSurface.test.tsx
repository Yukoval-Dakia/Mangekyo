// @vitest-environment happy-dom
import { createElement, type ReactElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { MeSurface } from './MeSurface.tsx';
import { personaSummaryText } from './CompanionPersonaCard.tsx';

const library = { data: { goal: '月考前弄懂电磁感应', materials: [] }, error: false, reload() {}, replace() {} };

function meSurface(section: 'memory' | 'goals' | 'privacy'): ReactElement {
  return createElement(MeSurface, {
    section,
    library: library as never,
    renderMemoryOverview: () => createElement('div', { 'data-testid': 'memory-overview-slot' }, '记忆网络占位'),
    renderErasure: () => createElement('div', null, '删除请求占位'),
    onNavigate() {},
    onOpenGoalEditor() {},
    onOpenSettings() {},
  });
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

beforeAll(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/api/me/persona')) {
      return new Response(
        JSON.stringify({
          persona: { addressAs: '你', tone: 'warm', strictness: 'balanced', hintPacing: 'gradual' },
          promptPreview: '称呼:你|温和/适中/引导(内部语法)',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ error: 'unavailable in test' }), {
      status: 503, headers: { 'Content-Type': 'application/json' },
    });
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/me');
});

describe('MeSurface 三栏信息架构（MAN-80）', () => {
  it('学情进展：不再有同伴风格卡，保留记忆概览挂载位', async () => {
    const view = await mountComponent(meSurface('memory'));
    expect(view.container.querySelector('[data-testid="memory-overview-slot"]')).toBeTruthy();
    expect(view.container.textContent).not.toContain('同伴表达风格');
    expect(view.container.textContent).toContain('学情进展');
    await view.unmount();
  });

  it('目标与教研团：教研团工作台顶置、节奏合并为单卡', async () => {
    const view = await mountComponent(meSurface('goals'));
    const text = view.container.textContent ?? '';
    expect(text).toContain('教研团工作台');
    expect(text).toContain('学习节奏与备考安排');
    expect(text).not.toContain('教研团自动节奏');
    expect(text.indexOf('教研团工作台')).toBeLessThan(text.indexOf('当前学习目标'));
    expect(countOccurrences(text, '对我有用的讲法')).toBe(0);
    await view.unmount();
  });

  it('偏好与隐私：同伴风格人话化展示，无原始管道语法，研发工具与硬编码卡片默认隐藏', async () => {
    const view = await mountComponent(meSurface('privacy'));
    const text = view.container.textContent ?? '';
    expect(text).toContain('同伴表达风格');
    expect(text).toContain('温暖平等');
    expect(text).not.toContain('称呼:你|');
    expect(text).not.toContain('|温和');
    expect(text).not.toContain('双模型同上下文试驾');
    expect(text).not.toContain('季节蜕皮');
    expect(text).not.toContain('Notion 连接');
    expect(text).not.toContain('后台主动整理');
    expect(countOccurrences(text, '自动备课、整理频率与分析资料保留期')).toBe(1);
    await view.unmount();
  });

  it('personaSummaryText 用自然中文描述，不含任何管道拼接语法', () => {
    const summary = personaSummaryText({ addressAs: '小林', tone: 'warm', strictness: 'balanced', hintPacing: 'gradual' });
    expect(summary).toContain('「小林」');
    expect(summary).toContain('温暖平等');
    expect(summary).toContain('阶梯渐进');
    expect(summary).not.toContain('|');
  });

  it('支持零表单即时切换「需要完整帮助 / 恢复自动放手」', async () => {
    window.localStorage.removeItem('mangekyo.autonomyOverride');
    const view = await mountComponent(meSurface('privacy'));
    const btn = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes('需要完整帮助'));
    expect(btn).toBeTruthy();
    await clickElement(btn!);
    expect(view.container.textContent).toContain('恢复自动放手');
    expect(window.localStorage.getItem('mangekyo.autonomyOverride')).toBe('full_support');
    await view.unmount();
    window.localStorage.removeItem('mangekyo.autonomyOverride');
  });

  it('后台整理 Disclosure 可交互展开，含保留期与频率控制', async () => {
    const view = await mountComponent(meSurface('privacy'));
    const trigger = [...view.container.querySelectorAll('button')]
      .find(btn => btn.textContent?.includes('后台整理') && btn.textContent?.includes('自动备课'));
    expect(trigger).toBeTruthy();
    expect(trigger!.getAttribute('aria-expanded')).toBe('false');
    await clickElement(trigger!);
    expect(trigger!.getAttribute('aria-expanded')).toBe('true');
    await view.unmount();
  });
});
