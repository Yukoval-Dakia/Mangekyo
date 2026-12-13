// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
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
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/api/learner/autonomy-readiness')) {
      return Response.json({ decision: { readiness: 'guided_fade' } });
    }
    if (url.includes('/api/me/persona')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        const until = new Date(Date.now() + 86_400_000).toISOString();
        return Response.json({ persona: {
          addressAs: body.updateAddress ?? '你', ...(body.temporaryFullSupport && { temporaryFullSupportUntil: until }),
        } });
      }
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

  it('MAN-136：门槛跃迁实证录不新增第 4 个 Tab，/me 严格保持 3 个分区', async () => {
    const view = await mountComponent(meSurface('memory'));
    const tabs = view.container.querySelectorAll('.me-v2-tabs .m3-connected-item');
    expect(tabs).toHaveLength(3);
    expect([...tabs].map(t => t.textContent?.trim())).toEqual(['学情进展', '目标与教研团', '偏好与隐私']);
    expect(view.container.querySelectorAll('.me-v2-tabs').length).toBe(1);
    expect(view.container.querySelector('[aria-label="学情进展"]')).toBeTruthy();
    await view.unmount();
  });

  it('目标与教研团：教研团工作台顶置、节奏合并为单卡', async () => {
    const view = await mountComponent(meSurface('goals'));
    const text = view.container.textContent ?? '';
    expect(text).toContain('教研团工作台');
    expect(text).toContain('到「学情进展」可以查看掌握情况');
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
    expect(text).toContain('我会少提示一点');
    expect(text).not.toContain('称呼:你|');
    expect(text).not.toContain('|温和');
    expect(text).not.toContain('双模型同上下文试驾');
    expect(text).not.toContain('季节蜕皮');
    expect(text).not.toContain('Notion 连接');
    expect(text).not.toContain('后台主动整理');
    expect(countOccurrences(text, '自动备课与即时备课的开关')).toBe(1);
    await view.unmount();
  });

  it('MAN-138 同一张卡一键下载手账，打印前重新核对授权，打印区域只含手账正文', async () => {
    const view = await mountComponent(meSurface('privacy'));
    const cards = view.container.querySelectorAll('.me-v2-card').length;
    const card = view.container.querySelector('article[aria-labelledby="me-v2-export"]')!;
    const filename = '学习手账-2026-03-01.md';
    const markdown = (body: string) => new Response(body, { headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    } });
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:folio');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const downloads: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    let printed: Element | null = null;
    const print = vi.fn(() => { printed = document.querySelector('.study-folio-print'); });
    vi.stubGlobal('print', print);
    try {
      expect(card.querySelectorAll('input, form, select, textarea, .m3-card')).toHaveLength(0);
      const buttons = [...card.querySelectorAll('button')];
      expect(buttons.map(b => b.textContent?.trim())).toEqual(['下载个人归档', '导出可读学习手账（Markdown / 打印）']);
      const request = vi.mocked(globalThis.fetch);
      request.mockResolvedValueOnce(markdown('# 学习手账\n\n> 下载时的批注'));
      await clickElement(buttons[1]!);
      expect(request).toHaveBeenLastCalledWith('/api/export?format=folio', expect.objectContaining({ cache: 'no-store' }));
      expect(downloads).toEqual([filename]);
      expect(await (create.mock.calls[0]![0] as Blob).text()).toContain('下载时的批注');
      expect(revoke).toHaveBeenCalledWith('blob:folio');
      expect(card.textContent).not.toMatch(/蜕皮|胶囊|水位|SHA-256/);
      request.mockResolvedValueOnce(markdown('# 学习手账\n\n> 当前批注\n\n<script>bad()</script>\n\n![图](https://bad.example)'));
      await clickElement([...card.querySelectorAll('button')].find(b => b.textContent?.includes('打印或存为'))!);
      expect(print).toHaveBeenCalledTimes(1);
      expect(printed!.querySelector('blockquote')?.textContent).toContain('当前批注');
      expect(printed!.textContent).not.toContain('下载时的批注');
      expect(printed!.querySelectorAll('script, img, a, input')).toHaveLength(0);
      expect(document.querySelector('.study-folio-print')).toBeNull();
      expect(view.container.querySelectorAll('.me-v2-card')).toHaveLength(cards);
      expect(downloads).toHaveLength(1);
      request.mockResolvedValueOnce(Response.json({ exportedAt: '2026-03-01T00:00:00Z' }));
      await clickElement(buttons[0]!);
      expect(request).toHaveBeenLastCalledWith('/api/data/export', expect.anything());
      expect(downloads[1]).toBe('mangekyo-export-2026-03-01.json');
    } finally {
      vi.unstubAllGlobals();
      click.mockRestore();
      create.mockRestore();
      revoke.mockRestore();
      await view.unmount();
    }
  });

  it('只显示一个可选称呼，不暴露旧风格选项和提示词', async () => {
    const view = await mountComponent(meSurface('privacy'));
    const card = view.container.querySelector('[aria-labelledby="persona-card-title"]')!;
    expect(card.querySelectorAll('select, form')).toHaveLength(0);
    expect(card.querySelectorAll('input')).toHaveLength(1);
    expect(personaSummaryText('solo_ready')).toContain('自己核对');
    await setInputValue(card.querySelector('input')!, '小林');
    const save = [...card.querySelectorAll('button')].find(b => b.textContent?.includes('保存称呼'))!;
    await clickElement(save);
    expect(card.querySelector('input')!.value).toBe('小林');
    expect(save.disabled).toBe(true);
    await view.unmount();
  });

  it('服务端临时支持可撤销，24 小时回弹，不写本地覆盖键', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const view = await mountComponent(meSurface('privacy'));
    try {
      const buttons = [...view.container.querySelectorAll('button')];
      const toggle = buttons.find(b => b.textContent?.includes('今天累了，多托我一点'))!;
      const reset = buttons.find(b => b.textContent?.includes('不对？恢复自然基线'))!;
      await clickElement(toggle);
      expect(toggle.getAttribute('aria-pressed')).toBe('true');
      await clickElement(reset);
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      await clickElement(toggle);
      await act(async () => { await vi.advanceTimersByTimeAsync(86_399_999); });
      expect(toggle.getAttribute('aria-pressed')).toBe('true');
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      expect(view.container.textContent).toContain('我会少提示一点');
      expect(window.localStorage.getItem('mangekyo.autonomyOverride')).toBeNull();
    } finally {
      await view.unmount();
      vi.useRealTimers();
    }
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

  it('MAN-283 显示本机和零额度状态，确认每日上限后立即显示已开启深度整理', async () => {
    const fetch = vi.mocked(globalThis.fetch);
    const previous = fetch.getMockImplementation()!;
    const writes: unknown[] = [];
    let status = 'local_free';
    let dailyBudgetUsd = 0;
    let revision = 2;
    fetch.mockImplementation(async (input, init) => {
      if (!String(input).endsWith('/api/research/settings')) return previous(input, init);
      if (init?.method === 'PUT') {
        writes.push(JSON.parse(String(init.body)));
        status = 'cloud_budget_active';
        dailyBudgetUsd = 0.1;
        revision = 3;
      }
      return Response.json({ enabled: true, jitPrep: true, revision, status, dailyBudgetUsd });
    });
    const panel = async () => {
      const view = await mountComponent(meSurface('privacy'));
      const trigger = [...view.container.querySelectorAll('button')]
        .find(button => button.textContent?.includes('后台整理') && button.textContent?.includes('自动备课'));
      await clickElement(trigger!);
      return view;
    };
    try {
      const local = await panel();
      expect(local.container.textContent).toContain('后台整理可以在本机自动进行，不产生模型费用');
      await local.unmount();

      status = 'cloud_budget_zero';
      const cloud = await panel();
      try {
        expect(cloud.container.textContent).toContain('深度整理和自动备课已暂停');
        const input = cloud.container.querySelector<HTMLInputElement>('input[step="0.0001"]')!;
        expect(input.value).toBe('0');
        const confirm = [...cloud.container.querySelectorAll('button')]
          .find(button => button.textContent?.includes('确认并保存上限'))!;
        expect(confirm.disabled).toBe(true);
        await setInputValue(input, '0.1');
        expect(writes).toEqual([]);
        expect(confirm.disabled).toBe(false);
        await clickElement(confirm);
        expect(writes).toEqual([expect.objectContaining({
          enabled: true, revision: 2, dailyBudgetUsd: 0.1, confirmPaidResearch: true,
        })]);
        expect(cloud.container.textContent).toContain('深度整理和自动备课可在空闲时运行');
        expect(input.value).toBe('0.1');
      } finally {
        await cloud.unmount();
      }
    } finally {
      fetch.mockImplementation(previous);
    }
  });
});
