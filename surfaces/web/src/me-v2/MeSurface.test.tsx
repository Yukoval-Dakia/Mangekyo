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

const personaState: { persona: Record<string, unknown>; temporaryFullSupportActive: boolean; puts: Record<string, unknown>[] } = {
  persona: { addressAs: '你' }, temporaryFullSupportActive: false, puts: [],
};

beforeAll(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/api/me/persona')) {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if ((init?.method ?? 'GET') === 'PUT') {
        const sent = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        personaState.puts.push(sent);
        if (typeof sent.temporaryFullSupport === 'boolean') {
          personaState.persona = { ...personaState.persona, ...(sent.temporaryFullSupport ? { temporaryFullSupportUntil: new Date(Date.now() + 86_400_000).toISOString() } : { temporaryFullSupportUntil: undefined }) };
          personaState.temporaryFullSupportActive = sent.temporaryFullSupport;
        } else {
          personaState.persona = { ...personaState.persona, ...sent };
        }
        return json({ ok: true, persona: personaState.persona, temporaryFullSupportActive: personaState.temporaryFullSupportActive });
      }
      return json({ persona: personaState.persona, temporaryFullSupportActive: personaState.temporaryFullSupportActive });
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
    expect(text).toContain('同伴怎么陪你');
    expect(text).toContain('自然拿捏');
    expect(text).not.toContain('称呼:你|');
    expect(text).not.toContain('|温和');
    expect(text).not.toContain('双模型同上下文试驾');
    expect(text).not.toContain('季节蜕皮');
    expect(text).not.toContain('Notion 连接');
    expect(text).not.toContain('后台主动整理');
    expect(countOccurrences(text, '自动备课、整理频率与分析资料保留期')).toBe(1);
    await view.unmount();
  });

  it('MAN-146：同伴卡零 <select>、零 localStorage 键，只剩称呼与两个无表单控件', async () => {
    window.localStorage.removeItem('mangekyo.autonomyOverride');
    personaState.persona = { addressAs: '你' };
    personaState.temporaryFullSupportActive = false;
    personaState.puts = [];
    const view = await mountComponent(meSurface('privacy'));
    expect(view.container.querySelectorAll('select')).toHaveLength(0);
    expect(view.container.querySelectorAll('input[type="range"]')).toHaveLength(0);
    expect(view.container.textContent).not.toContain('语气');
    expect(view.container.textContent).not.toContain('严格度');
    expect(view.container.textContent).not.toContain('提示节奏');
    expect(view.container.textContent).not.toContain('温暖平等');
    expect(view.container.querySelectorAll('input')).toHaveLength(1);
    expect(window.localStorage.getItem('mangekyo.autonomyOverride')).toBeNull();
    expect(Object.keys(window.localStorage).some(key => key.includes('autonomyOverride'))).toBe(false);
    await view.unmount();
  });

  it('personaSummaryText 用自然中文描述，不含任何管道拼接语法', () => {
    const summary = personaSummaryText({ addressAs: '小林' });
    expect(summary).toContain('「小林」');
    expect(summary).toContain('自然调节');
    expect(summary).not.toContain('|');
    expect(personaSummaryText({ addressAs: '小林', tone: 'warm' })).toContain('改为自己拿捏分寸');
    expect(personaSummaryText({ addressAs: '小林', tone: 'warm' })).not.toContain('|');
  });

  it('「今天累了，多托我一点」服务端持久化，可一键回到平常节奏；零 localStorage 写入', async () => {
    window.localStorage.removeItem('mangekyo.autonomyOverride');
    personaState.persona = { addressAs: '你' };
    personaState.temporaryFullSupportActive = false;
    personaState.puts = [];
    const view = await mountComponent(meSurface('privacy'));
    const on = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes('今天累了，多托我一点'));
    expect(on).toBeTruthy();
    await clickElement(on!);
    expect(personaState.puts).toEqual([{ temporaryFullSupport: true }]);
    expect(personaState.persona.temporaryFullSupportUntil).toBeTruthy();
    expect(Date.parse(String(personaState.persona.temporaryFullSupportUntil)) - Date.now()).toBeGreaterThan(23 * 3600_000);
    expect(view.container.textContent).toContain('回到平常节奏');
    expect(view.container.textContent).toContain('24 小时');
    expect(window.localStorage.getItem('mangekyo.autonomyOverride')).toBeNull();
    const off = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes('回到平常节奏'));
    expect(off).toBeTruthy();
    await clickElement(off!);
    expect(personaState.puts).toEqual([{ temporaryFullSupport: true }, { temporaryFullSupport: false }]);
    expect(personaState.persona.temporaryFullSupportUntil).toBeUndefined();
    expect(view.container.textContent).toContain('今天累了，多托我一点');
    await view.unmount();
  });

  it('旧风格字段存在时给出「不对？恢复自然基线」轻撤销，走同一服务端写入口', async () => {
    personaState.persona = { addressAs: '小林', tone: 'warm', strictness: 'balanced', hintPacing: 'gradual' };
    personaState.temporaryFullSupportActive = false;
    personaState.puts = [];
    const view = await mountComponent(meSurface('privacy'));
    expect(view.container.querySelectorAll('select')).toHaveLength(0);
    const restore = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes('不对？恢复自然基线'));
    expect(restore).toBeTruthy();
    await clickElement(restore!);
    expect(personaState.puts).toEqual([{ addressAs: '小林' }]);
    expect(view.container.textContent).toContain('已恢复自然基线');
    await view.unmount();
    personaState.persona = { addressAs: '你' };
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
