// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from './__tests__/dom-harness';
import type { Settings } from './api';
import { OriginalsOverview } from './materials-page';
import { CompanionCorePane, providerDisplayName, UnifiedDeskLens } from './shell/DeskLens';
import { clearPendingCompanionBacktrace, OPEN_DESK_LENS_EVENT } from './shell/desk-lens-events';
import { SavedMaterial } from './workspace';

const id = '01KF0000000000000000000147';
const quote = '温度不变，压强增大。';
const table = '常用单位换算表。';
const text = `# 气体\n\n${quote}接着查表。\n\n## 附录\n${table}`;
const material = { id, title: '旧讲义', text, learningUse: true, borrowedSliceCount: 2, lastOpenedAt: '2024-01-03T02:00:00Z' };
const noop = () => {};
const route = {
  protocol: 'openai' as const, baseUrl: 'http://127.0.0.1:11434/v1', model: 'test', reasoningEffort: 'low',
  accountRevision: '00000000-0000-4000-8000-000000000001',
};
const settings = { ...route, activeProviderId: 'p', providers: [{ ...route, id: 'p', label: '本机', hasKey: true }] } as Settings;
const button = (label: string) => [...document.querySelectorAll('button')].find(el => el.textContent?.trim() === label)!;
const blocked = /未读|剩余待学|逾期|积压|清理提醒|总结全文|思维导图|全书制卡/u;

afterEach(() => {
  clearPendingCompanionBacktrace();
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const flash = 'deepseek-v4.1-flash';
const companion = `当前已配置的同伴模型（${flash}）`;

it.each([
  ['http://127.0.0.1:3425', '本地代理', `auto/${flash}`, companion],
  ['http://localhost:3425', '已配置服务', `group/${flash}`, companion],
  ['http://host.docker.internal:3425', '已配置服务', `auto/group/${flash}`, companion],
  ['https://api.deepseek.com', 'DeepSeek', `auto/${flash}`, `DeepSeek · ${flash}`],
  ['https://api.openai.com', 'OpenAI', 'group/gpt-4o', 'OpenAI · gpt-4o'],
])('MAN-341 在追问、材料摘录和引用中说明 %s 的接收方', async (host, vendorName, model, expected) => {
  const target = { ...route, baseUrl: `${host}/v1`, model };
  const provider = { ...settings.providers[0]!, ...target, vendorName, label: `${vendorName} · ${model}` };
  const configured = { ...settings, ...target, providers: [provider] };
  expect(providerDisplayName(configured, { ...target, providerId: provider.id })).toBe(expected);
  const sourceAsk = { id, materialRev: 2, start: text.indexOf(quote), quote };
  const view = await mountComponent(<>
    <CompanionCorePane mode="lens" active={false} settings={configured} activeFocus={{ label: material.title, sourceAsk }}
      attachment={{ id, title: material.title, text: quote, mode: 'ask' }} />
    <CompanionCorePane mode="page" active={false} settings={configured} source={material} />
  </>);
  try {
    const content = view.container.textContent;
    expect(content).toContain(`追问前提时，仅将这段原话随问题发送给${expected}。`);
    expect(content).toContain(`摘录会发送给${expected}并保存在这次对话中。`);
    expect(content).toContain(`接收方 ${expected}`);
    expect(content).not.toMatch(/本地代理|auto\/|group\/|3425|host\.docker\.internal/);
  } finally { await view.unmount(); }
});

it('旧原件在书架可搜索，只有借用次数和上次翻阅时间', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ notes: [] }));
  const materials = [{ ...material, text: text.repeat(80) }, { ...material, id: 'other', title: '新讲义' }];
  const view = await mountComponent(<OriginalsOverview materials={materials} onNavigate={noop} vocabCues={undefined} />);
  try {
    const shelf = view.container.querySelector('[aria-label="已交入原件"]')!;
    expect(shelf.textContent).toContain('旧讲义已借用 2 处 · 上次翻阅 2024');
    expect(shelf.textContent).not.toMatch(blocked);
    expect(shelf.querySelector('progress, [role=progressbar], .badge, select')).toBeNull();
    await setInputValue(shelf.querySelector('input')!, '旧');
    expect(shelf.querySelectorAll('a')).toHaveLength(1);
    expect(shelf.querySelector('a')?.getAttribute('href')).toBe('/materials/saved/' + id);
  } finally { await view.unmount(); }
});

function setup() {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const path = '/api/materials/' + id;
  const start = text.indexOf(quote);
  const second = text.indexOf(table);
  vi.stubGlobal('EventSource', class { addEventListener() {} removeEventListener() {} close() {} });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (request, init) => {
    const url = String(request);
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      posts.push({ url, body });
      if (url === path + '/interrogate') {
        if (body.action === 'quote') return Response.json({ kind: 'proposed', title: '气体', pageId: 'book', proposalId: 'proposal' });
        if (body.action === 'compare') return Response.json({ kind: 'compare', title: '气体', passage: '压强减小。' });
        return Response.json({ kind: 'premise', attachment: { id, title: material.title, text: body.quote, mode: 'ask' } });
      }
      return Response.json({ id: 'chat', caseId: 'companion', status: 'pending', turns: [] });
    }
    if (url === path + '/reading') return Response.json({
      ...material, sourceRef: { fact: { rev: 2 }, textFact: { rev: 3 } },
      interrogation: {
        paragraphs: [{ start, end: text.indexOf('\n', start) }, { start: second, end: text.length }],
        skimRoute: [{ heading: '气体', start, label: '主干' }, { heading: '附录', start: second, label: '细节查表' }],
      },
    });
    if (url === path + '/reading-position') return Response.json({ position: null, canSave: false });
    if (url === path) return Response.json({
      ...material, fullText: text, revision: 3, purposePreset: 'learning', teaching: true, characterCount: 4500,
      extraction: { status: 'ok', method: 'utf8', warnings: [], error: null }, intakeStatus: 'ready',
      original: { name: '讲义.txt', mediaType: 'text/plain', size: 4500 },
    });
    return Response.json({}, { status: 404 });
  });
  return posts;
}

it('目录跳到原段，章节和选段都在同一个同伴槽追问，只提交所选原话', async () => {
  const posts = setup();
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(noop);
  const opened = vi.fn();
  window.addEventListener(OPEN_DESK_LENS_EVENT, opened);
  const view = await mountComponent(<>
    <SavedMaterial id={id} library={{ data: { materials: [material], goal: null }, error: false, reload: noop }} />
    <UnifiedDeskLens open slot="companion" onSlotChange={noop} onClose={noop} route={'/materials/saved/' + id} pageLabel="材料"
      settings={settings} chats={{ data: [], error: false, reload: noop }} onNavigate={noop} onOpenSettings={noop}
      onNavigateOriginal={noop} onReturnNavigate={noop} onAskFromBacktrace={noop} />
  </>);
  try {
    await vi.waitFor(() => expect(button('目录骨架')).toBeDefined());
    expect(button('目录骨架').getAttribute('aria-expanded')).toBe('false');
    await clickElement(button('目录骨架'));
    expect(button('主干气体')).toBeDefined();
    await clickElement(button('细节查表附录'));
    await vi.waitFor(() => {
      expect(scroll.mock.instances.some(node => node instanceof Element && node.textContent === table)).toBe(true);
    });
    await clickElement(button('追问这段'));
    expect(opened).toHaveBeenCalledOnce();
    const slot = document.querySelector('[role=tabpanel][aria-label=同伴]')!;
    expect(slot.querySelector('blockquote')?.textContent).toBe(quote + '接着查表。');
    expect(slot.textContent).not.toMatch(blocked);
    await clickElement(button('这段和我的活教材哪里不一样？'));
    expect(slot.textContent).toContain('压强减小。');
    const paragraph = [...view.container.querySelectorAll('[data-reading-paragraph]')].find(node => node.textContent?.startsWith(quote))!;
    const child = paragraph.querySelector('p')!.firstChild!;
    await act(async () => {
      const range = document.createRange();
      range.setStart(child, 0);
      range.setEnd(child, quote.length);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise(resolve => setTimeout(resolve, 270));
    });
    expect(opened).toHaveBeenCalledTimes(2);
    expect(slot.querySelector('blockquote')?.textContent).toBe(quote);
    await clickElement(button('只把这句原话收进我的活教材'));
    expect(posts.at(-1)?.body).toMatchObject({ action: 'quote', start: text.indexOf(quote), quote, materialRev: 2, intakeRev: 3 });
    expect(slot.textContent).toContain('黄灯待审');
    await clickElement(button('这里暗含了什么没明说的前提？'));
    expect(posts.at(-1)).toMatchObject({
      url: '/api/sessions', body: { question: '这里暗含了什么没明说的前提？', attachment: { id, text: quote }, allowBackgroundUnderstanding: false },
    });
    expect(posts.map(p => p.body.action)).toEqual(['compare', 'quote', 'premise', undefined]);
  } finally {
    window.removeEventListener(OPEN_DESK_LENS_EVENT, opened);
    await view.unmount();
  }
});
