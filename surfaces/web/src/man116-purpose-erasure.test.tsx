// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, setInputValue, type MountedHarness } from './__tests__/dom-harness.ts';
import { EraseOriginal, ErasureProgress } from './erasure.tsx';
import { isTransientPurpose, purposeCapsuleLabel, transientRibbonLabel } from './intake-purpose.ts';
import { Companion } from './companion.tsx';
import { CompanionCorePane } from './shell/DeskLens.tsx';
import { UnifiedCaptureSheet, type UnifiedCaptureResult } from './ui/UnifiedCaptureSheet.tsx';
import type { Settings, StudyAttachment } from './api.ts';

const MATERIAL = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const json = (body: unknown, status = 200, headers: Record<string, string> = { 'Content-Type': 'application/json' }) =>
  new Response(JSON.stringify(body), { status, headers });

const settings = {
  activeProviderId: 'p1', accountRevision: '00000000-0000-4000-8000-000000000001', protocol: 'openai',
  baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', reasoningEffort: 'low',
  providers: [{ id: 'p1', label: '本机模型', protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', reasoningEffort: 'low',
    hasKey: true, accountRevision: '00000000-0000-4000-8000-000000000001' }],
  mcpServers: [{ id: 'tools', label: '学习工具', url: 'https://tools.example/mcp', allowedTools: ['search'], enabled: true, hasToken: true }],
  hasExaKey: false, allowSearch: false,
} as unknown as Settings;

const fetchLog: { url: string; init?: RequestInit | undefined }[] = [];
let reply: (url: string, init: RequestInit | undefined) => Response | Promise<Response> = () => json({ error: 'unhandled in test' }, 503);

beforeEach(() => {
  localStorage.clear();
  fetchLog.length = 0;
  vi.stubGlobal('EventSource', class { constructor(public url: string) {} addEventListener() {} removeEventListener() {} close() {} });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    fetchLog.push({ url, init });
    return reply(url, init);
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const intakeReplies = (): void => {
  reply = (url, init) => {
    if (url.endsWith('/api/lifecycle')) return json({ watermark: '0', tombstones: [] },
      200, { 'Content-Type': 'application/json', 'X-Deletion-Watermark': '0' });
    if (url.endsWith('/api/intake')) {
      const purposePreset = String((init?.body as FormData).get('purposePreset'));
      const receipt = purposePreset === 'ephemeral_24h'
        ? { purposePreset, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shredded: true, text: '本机识别出的临时文字' }
        : { id: MATERIAL, title: '课后速记', fullText: '这道题我卡在哪一步？', revision: 1, purposePreset, pageCount: 1,
          teaching: false, extraction: { status: 'ok', method: 'utf8' }, original: { mediaType: 'text/plain' } };
      return json(receipt, 201, { 'Content-Type': 'application/json', 'X-Deletion-Watermark': '0' });
    }
    return json({ error: 'unhandled in test' }, 503);
  };
};

async function mountCapture(): Promise<{ view: MountedHarness; saved: UnifiedCaptureResult[] }> {
  intakeReplies();
  const saved: UnifiedCaptureResult[] = [];
  const view = await mountComponent(createElement(UnifiedCaptureSheet,
    { embedded: true, draftKey: 'test:man116', onSaved: r => saved.push(r) }));
  return { view, saved };
}

const capsule = (root: ParentNode) => root.querySelector<HTMLElement>('.purpose-capsule');
const trigger = (root: ParentNode) => root.querySelector<HTMLButtonElement>('.purpose-capsule-trigger');
const menuItems = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>('.purpose-capsule-menu [role="menuitemradio"]')];
async function choose(root: ParentNode, label: string): Promise<void> {
  await clickElement(trigger(root)!);
  const item = menuItems(root).find(btn => btn.textContent?.includes(label));
  expect(item, `menu item ${label}`).toBeTruthy();
  await clickElement(item!);
}

describe('MAN-116 四档用途「现场物理隐喻胶囊」', () => {
  it('用 4 句大白话替换策略腔，保留原 preset id，并提供瞬态判定与单行轻标', () => {
    expect(purposeCapsuleLabel('save_only')).toBe('只我自己存着');
    expect(purposeCapsuleLabel('learning')).toBe('交给教研团一起学');
    expect(purposeCapsuleLabel('turn_only')).toBe('只聊这一轮');
    expect(purposeCapsuleLabel('ephemeral_24h')).toBe('阅后即焚（≤24h）');
    expect([isTransientPurpose('turn_only'), isTransientPurpose('ephemeral_24h'),
      isTransientPurpose('save_only'), isTransientPurpose('learning')])
      .toEqual([true, true, false, false]);
    expect(transientRibbonLabel('turn_only')).toBe('「仅本轮 · 不入记忆」');
    expect(transientRibbonLabel('ephemeral_24h')).toBe('「临时便笺 · 用完即焚」');
    expect(transientRibbonLabel('save_only')).toBe('');
  });

  it('交入：零 <select>，默认严守 save_only（只我自己存着），1 点切换四档', async () => {
    const { view } = await mountCapture();
    const root = view.container;
    expect(root.querySelector('select')).toBeNull();
    expect(trigger(root)!.textContent).toContain('只我自己存着');
    expect(root.querySelector('[data-purpose-mode]')).toBeNull();
    await clickElement(trigger(root)!);
    expect(menuItems(root).map(b => b.textContent)).toEqual([
      expect.stringContaining('只我自己存着'), expect.stringContaining('交给教研团一起学'),
      expect.stringContaining('只聊这一轮'), expect.stringContaining('阅后即焚（≤24h）'),
    ]);
    expect(menuItems(root)[0]!.getAttribute('aria-checked')).toBe('true');
    await view.unmount();
  });

  it.each([
    ['只我自己存着', 'save_only'], ['交给教研团一起学', 'learning'],
  ])('交入：%s 以实际用途提交，不显示临时标记', async (label, purpose) => {
    const { view, saved } = await mountCapture();
    if (purpose !== 'save_only') await choose(view.container, label);
    await setInputValue(view.container.querySelector('textarea')!, '速记');
    await clickElement(view.container.querySelector('button[type="submit"]')!);
    await flushMicrotasks(12);
    expect(saved.at(-1)?.metadata?.purposePreset).toBe(purpose);
    expect(view.container.querySelector('[data-purpose-mode]')).toBeNull();
    await view.unmount();
  });

  it('交入：胶囊支持方向键及 Escape，返回触发器且不改用途', async () => {
    const { view } = await mountCapture();
    const button = trigger(view.container)!;
    await key(button, 'keydown', 'ArrowDown');
    const items = menuItems(view.container);
    expect(document.activeElement).toBe(items[0]);
    await key(items[0]!, 'keydown', 'ArrowDown');
    expect(document.activeElement).toBe(items[1]);
    await key(items[1]!, 'keydown', 'Escape');
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.textContent).toContain('只我自己存着');
    await view.unmount();
  });

  it('交入：切至阅后即焚清除本机草稿，后续编辑只存在内存中', async () => {
    const { view } = await mountCapture();
    const textarea = view.container.querySelector('textarea')!;
    await setInputValue(textarea, '普通草稿');
    expect(localStorage.getItem('mangekyo:test:man116')).toBe('普通草稿');
    await choose(view.container, '阅后即焚');
    expect(textarea.value).toBe('普通草稿');
    expect(localStorage.getItem('mangekyo:test:man116')).toBeNull();
    await setInputValue(textarea, '临时文字');
    expect(localStorage.getItem('mangekyo:test:man116')).toBeNull();
    await view.unmount();
  });

  it.each([
    ['只聊这一轮', 'turn_only', '「仅本轮 · 不入记忆」'],
    ['阅后即焚（≤24h）', 'ephemeral_24h', '「临时便笺 · 用完即焚」'],
  ])('交入：切到 %s 激活虚线纸笺态与轻标，并按 %s 真实提交', async (label, purpose, ribbon) => {
    const { view, saved } = await mountCapture();
    await setInputValue(view.container.querySelector('textarea')!, '这是课后速记');
    await choose(view.container, label);
    expect(view.container.querySelector('form')!.getAttribute('data-purpose-mode')).toBe(purpose);
    expect(capsule(view.container)!.textContent).toContain(ribbon);
    const submit = view.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await clickElement(submit);
    await flushMicrotasks(12);
    const posted = fetchLog.find(call => call.url.endsWith('/api/intake'));
    expect(posted).toBeTruthy();
    expect(String((posted!.init!.body as FormData).get('purposePreset'))).toBe(purpose);
    expect(saved.at(-1)).toMatchObject(purpose === 'ephemeral_24h'
      ? { temporary: { purposePreset: 'ephemeral_24h', shredded: true } } : { metadata: { purposePreset: 'turn_only' } });
    await view.unmount();
  });

  it('同伴：零 <select>，默认 save_only；只聊这一轮激活虚线态并以 mcpGrants=[] 真实发送', async () => {
    intakeReplies();
    const intake = reply;
    const posted: Record<string, unknown>[] = [];
    reply = (url, init) => {
      if (url.endsWith('/api/sessions')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        posted.push(body);
        return json({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAX', caseId: 'companion', status: 'pending',
          currentTurnId: null, turns: [], privacyProfile: 'turn_only' }, 202);
      }
      return intake(url, init);
    };
    const view = await mountComponent(createElement(CompanionCorePane, { mode: 'page', settings }));
    const form = () => view.container.querySelector('form')!;
    expect(view.container.querySelector('select')).toBeNull();
    expect(trigger(view.container)!.textContent).toContain('只我自己存着');
    expect(form().getAttribute('data-purpose-mode')).toBeNull();

    await setInputValue(view.container.querySelector('textarea')!, '这道题我卡在哪一步？');
    await clickElement(trigger(view.container)!);
    const ephemeral = menuItems(view.container).find(b => b.textContent?.includes('阅后即焚'))!;
    expect(ephemeral.getAttribute('aria-disabled')).toBe('true');
    expect(ephemeral.textContent).toContain('同伴对话暂不支持阅后即焚');
    await clickElement(ephemeral);
    expect(trigger(view.container)!.textContent).toContain('只我自己存着');

    await clickElement(trigger(view.container)!);
    await clickElement(menuItems(view.container).find(b => b.textContent?.includes('只聊这一轮'))!);
    expect(form().getAttribute('data-purpose-mode')).toBe('turn_only');
    expect(capsule(view.container)!.textContent).toContain('「仅本轮 · 不入记忆」');
    expect(view.container.querySelector('[aria-label="选要带给同伴的学习项"]')).toBeNull();

    await clickElement(view.container.querySelector('button[type="submit"]')!);
    await flushMicrotasks(12);
    expect(posted).toHaveLength(1);
    const upload = fetchLog.find(call => call.url.endsWith('/api/intake'))?.init?.body as FormData;
    expect(upload.get('purposePreset')).toBe('turn_only');
    expect(await (upload.get('file') as File).text()).toBe('这道题我卡在哪一步？');
    expect(posted[0]).toMatchObject({
      caseId: 'companion', question: '这道题我卡在哪一步？', mcpGrants: [],
      attachment: { id: MATERIAL, mode: 'ask', text: '这道题我卡在哪一步？' },
    });
    expect(posted[0]!.allowBackgroundUnderstanding).toBeUndefined();
    expect(form().getAttribute('data-purpose-mode')).toBe('turn_only');
    await view.unmount();
  });

  it('同伴：仅本轮材料回执用途不符时不启动会话，重试沿用原交入标识', async () => {
    intakeReplies();
    const intake = reply;
    reply = (url, init) => url.endsWith('/api/intake')
      ? json({ id: MATERIAL, purposePreset: 'learning' }, 201, { 'X-Deletion-Watermark': '0' })
      : intake(url, init);
    const view = await mountComponent(createElement(CompanionCorePane, { mode: 'lens', settings }));
    await choose(view.container, '只聊这一轮');
    const field = view.container.querySelector('textarea')!;
    await setInputValue(field, '只讨论这一步');
    const submit = view.container.querySelector('button[type="submit"]')!;
    await clickElement(submit);
    await flushMicrotasks(12);
    expect(field.value).toBe('只讨论这一步');
    expect(view.container.textContent).toContain('还不能确认这次交入是否成功');
    await clickElement(submit);
    await flushMicrotasks(12);
    const uploads = fetchLog.filter(call => call.url.endsWith('/api/intake'));
    expect(uploads).toHaveLength(2);
    expect(new Set(uploads.map(call => (call.init!.body as FormData).get('requestId'))).size).toBe(1);
    expect(fetchLog.some(call => call.url.includes('/sessions'))).toBe(false);
    await view.unmount();
  });

  it.each([
    ['voice_ask', false], ['voice_ask', true], ['text_ask', false], ['text_ask', true],
  ] as const)('教材追问 %s 仅在明确学习授权后发送教材位置，授权为 %s', async (kind, allowed) => {
    const textbookAsk = { kind, pageId: MATERIAL, rev: 1, blockId: 'b1', accessEpoch: '0' };
    const view = await mountComponent(createElement(CompanionCorePane, {
      mode: 'page', settings, quote: '教材引用', activeFocus: { label: '动量守恒', textbookAsk },
    }));
    if (allowed) await choose(view.container, '交给教研团一起学');
    await setInputValue(view.container.querySelector('textarea')!, '为什么可以忽略摩擦力？\n\n我觉得它会改变总动量。');
    await clickElement(view.container.querySelector('button[type="submit"]')!);
    await flushMicrotasks(12);
    const call = fetchLog.find(item => item.url.endsWith('/api/sessions'));
    const body = JSON.parse(String(call?.init?.body));
    expect(body.textbookAsk).toEqual(
      allowed ? { ...textbookAsk, purpose: 'learning', question: '为什么可以忽略摩擦力？\n\n我觉得它会改变总动量。' } : undefined,
    );
    await view.unmount();
  });

  it('新对话能直接输入和发送，也能一键选择允许同伴阅读', async () => {
    reply = () => json({ id: MATERIAL, caseId: 'companion', status: 'pending', currentTurnId: null, turns: [] }, 202);
    const view = await mountComponent(createElement(Companion, {
      settings, search: '', chats: { data: [], error: false, reload() {} }, onNavigate: vi.fn(),
    }));
    const button = (label: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent.includes(label))!;
    await choose(view.container, '只我自己存着');
    await clickElement(button('新对话'));
    expect(trigger(view.container)!.textContent).toContain('交给教研团一起学');
    expect(button('选学习项').disabled).toBe(false);
    const input = view.container.querySelector('textarea')!;
    expect(input.disabled).toBe(false);
    await setInputValue(input, '我的复习大纲里有哪些科目？');
    const send = view.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(send.disabled).toBe(false);
    await choose(view.container, '只我自己存着');
    await clickElement(button('允许同伴阅读本对话'));
    expect(trigger(view.container)!.textContent).toContain('交给教研团一起学');
    await clickElement(send);
    await flushMicrotasks(12);
    expect(fetchLog.some(item => item.url.endsWith('/api/sessions') && item.init?.method === 'POST')).toBe(true);
    await view.unmount();
  });

  it('同伴：默认 save_only 仍照常带上已授权工具，不受本轮档位影响', async () => {
    const posted: Record<string, unknown>[] = [];
    reply = (url, init) => {
      if (url.endsWith('/api/sessions')) {
        posted.push(JSON.parse(String(init?.body)));
        return json({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAX', caseId: 'companion', status: 'pending', currentTurnId: null, turns: [] }, 202);
      }
      return json({ error: 'unhandled in test' }, 503);
    };
    const view = await mountComponent(createElement(CompanionCorePane, { mode: 'page', settings }));
    expect(view.container.textContent).toContain('草稿只保存在本地，发送后同伴会结合你授权的学习资料来回答。');
    await setInputValue(view.container.querySelector('textarea')!, '普通学习对话');
    await clickElement(view.container.querySelector('button[type="submit"]')!);
    await flushMicrotasks(12);
    expect(posted[0]!.mcpGrants).toEqual([{ id: 'tools', url: 'https://tools.example/mcp', allowedTools: ['search'] }]);
    expect(posted[0]!.allowBackgroundUnderstanding).toBe(true);
    await view.unmount();
  });

  it('同伴：带「仅本轮」材料附件时锁定为 turn_only，胶囊只读呈现', async () => {
    const attachment: StudyAttachment = { id: MATERIAL, title: '私密卷', text: '某段原文',
      mode: 'ask', selection: { materialRev: 1, intakeRev: 1, once: true } };
    const view = await mountComponent(createElement(CompanionCorePane, { mode: 'page', settings, attachment, onClearQuote() {} }));
    expect(view.container.querySelector('form')!.getAttribute('data-purpose-mode')).toBe('turn_only');
    expect(trigger(view.container)!.textContent).toContain('只聊这一轮');
    expect(view.container.textContent).toContain('仅本轮隐私模式');
    expect(trigger(view.container)!.disabled).toBe(true);
    await view.unmount();
  });
});

const holdButton = (root: ParentNode) => root.querySelector<HTMLButtonElement>('.erasure-hold-button');
const openDialog = async (view: MountedHarness) => {
  await clickElement(view.container.querySelector('.erasure-trigger')!);
  return view.container.querySelector('dialog')!;
};
const pointer = (el: Element, type: string) => act(async () => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0 })); });
const key = (el: Element, type: 'keydown' | 'keyup', k: string) =>
  act(async () => { el.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true })); });

describe('MAN-116 永久删除「3 行直白后果 + 三步实态回执」', () => {
  it('确认卡：零 "DELETE" 输入框、零 <input>，仅 3 行直白后果；轻点不删除', async () => {
    const confirmed = vi.fn();
    const view = await mountComponent(createElement(EraseOriginal, { id: MATERIAL, revision: 3, onConfirmed: confirmed }));
    const dialog = await openDialog(view);
    const lines = [...dialog.querySelectorAll('.erasure-consequences li')].map(li => li.textContent);
    expect(lines).toEqual([
      '删除原件、历史版本和相关错因，从搜索结果中移除，并防止从备份恢复。',
      '不影响无关记录。已发给外部模型的请求无法撤回。',
      '确认后不可撤销。',
    ]);
    expect(dialog.querySelector('input')).toBeNull();
    expect(dialog.textContent).not.toMatch(/DELETE|输入.*删除/);
    expect(confirmed).not.toHaveBeenCalled();
    await clickElement(holdButton(dialog)!);
    expect(confirmed).not.toHaveBeenCalled();
    expect(localStorage.getItem('mangekyo:erase-original:' + MATERIAL)).toBeNull();
    await view.unmount();
  });

  it('长按满 1.5s 才落删除意图并切换到回执；提前松手一律取消', async () => {
    vi.useFakeTimers();
    try {
      const confirmed = vi.fn();
      const view = await mountComponent(createElement(EraseOriginal, { id: MATERIAL, revision: 2, onConfirmed: confirmed }));
      const dialog = await openDialog(view);
      const btn = holdButton(dialog)!;
      await pointer(btn, 'pointerdown');
      expect(btn.hasAttribute('data-armed')).toBe(true);
      expect(btn.textContent).toContain('继续按住');
      vi.advanceTimersByTime(1000);
      await pointer(btn, 'pointerup');
      vi.advanceTimersByTime(2000);
      expect(confirmed).not.toHaveBeenCalled();
      expect(btn.hasAttribute('data-armed')).toBe(false);
      await pointer(btn, 'pointerdown');
      vi.advanceTimersByTime(1499);
      expect(confirmed).not.toHaveBeenCalled();
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(confirmed).toHaveBeenCalledTimes(1);
      const intent = JSON.parse(localStorage.getItem('mangekyo:erase-original:' + MATERIAL)!) as { expectedRev: number; requestId: string };
      expect(intent.expectedRev).toBe(2);
      expect(typeof intent.requestId).toBe('string');
      await view.unmount();
    } finally { vi.useRealTimers(); }
  });

  it('键盘可达：按住空格满 1.5s 确认，Escape 取消，松键不重复触发', async () => {
    vi.useFakeTimers();
    try {
      const confirmed = vi.fn();
      const view = await mountComponent(createElement(EraseOriginal, { id: MATERIAL, revision: 1, onConfirmed: confirmed }));
      const dialog = await openDialog(view);
      const btn = holdButton(dialog)!;
      await key(btn, 'keydown', ' ');
      await key(btn, 'keydown', ' ');
      await key(btn, 'keydown', 'Escape');
      vi.advanceTimersByTime(3000);
      expect(confirmed).not.toHaveBeenCalled();
      await key(btn, 'keydown', ' ');
      await act(async () => { vi.advanceTimersByTime(1500); });
      await key(btn, 'keyup', ' ');
      expect(confirmed).toHaveBeenCalledTimes(1);
      await view.unmount();
    } finally { vi.useRealTimers(); }
  });

  it('删除：非主键、指针取消、失焦及卸载都不会留下计时器', async () => {
    vi.useFakeTimers();
    try {
      const confirmed = vi.fn();
      const view = await mountComponent(createElement(EraseOriginal, { id: MATERIAL, revision: 1, onConfirmed: confirmed }));
      const btn = holdButton(await openDialog(view))!;
      await act(async () => { btn.dispatchEvent(new PointerEvent('pointerdown', { button: 2, bubbles: true })); });
      vi.advanceTimersByTime(1500);
      await pointer(btn, 'pointerdown');
      await pointer(btn, 'pointercancel');
      vi.advanceTimersByTime(1500);
      btn.focus();
      await key(btn, 'keydown', 'Enter');
      await act(async () => btn.blur());
      vi.advanceTimersByTime(1500);
      await key(btn, 'keydown', 'Enter');
      await view.unmount();
      vi.advanceTimersByTime(1500);
      expect(confirmed).not.toHaveBeenCalled();
      expect(localStorage.getItem('mangekyo:erase-original:' + MATERIAL)).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  const receiptDone = { id: MATERIAL, generation: '7', blocked: true, original: 'removed',
    copies: 'unverified', backups: 'unverified', devices: 'unverified',
    stage: 'offline_backup_notice', stages: { accessBlocked: true, onlinePurged: true, offlineBackupsUnverified: true } };
  const receiptPending = { ...receiptDone, original: 'pending', stage: 'blocked',
    stages: { accessBlocked: true, onlinePurged: false, offlineBackupsUnverified: true } };
  const steps = (root: ParentNode) => [...root.querySelectorAll('.erasure-receipt li')].map(li =>
    [li.getAttribute('data-state'), li.textContent?.replace(/^[✓…○]\s*/, '')]);
  const intent = { requestId: 'erase-1', expectedRev: 1 };

  it('回执：确认后先如实显示等待，绝不伪造完成', async () => {
    reply = () => new Promise<Response>(() => {});
    const view = await mountComponent(createElement(ErasureProgress, { id: MATERIAL, initial: intent, start: true, onReset() {} }));
    expect(steps(view.container)).toEqual([
      ['waiting', '等待确认：停止访问原件'], ['waiting', '等待确认：清理原件和相关记录'], ['waiting', '等待确认：防止原件从备份恢复'],
    ]);
    expect(view.container.textContent).not.toContain('✓');
    await view.unmount();
  });

  it('回执：服务端回执 original=pending 时 ② 保持待核对并给出「继续核对删除进度」', async () => {
    reply = () => json(receiptPending);
    const view = await mountComponent(createElement(ErasureProgress, { id: MATERIAL, initial: intent, start: true, onReset() {} }));
    await flushMicrotasks(12);
    expect(steps(view.container)).toEqual([
      ['done', '已停止访问原件'], ['pending', '待重试：清理原件和相关记录'], ['done', '已设置为不从备份恢复'],
    ]);
    expect(view.container.textContent).toContain('继续核对删除进度');
    await view.unmount();
  });

  it('回执：阶段与原件状态冲突时不标完成，可以沿用同一请求重试', async () => {
    reply = () => json({ ...receiptDone, stages: receiptPending.stages });
    const view = await mountComponent(createElement(ErasureProgress, { id: MATERIAL, initial: intent, start: true, onReset() {} }));
    await flushMicrotasks(12);
    expect(view.container.querySelector('[data-state="done"]')).toBeNull();
    expect(view.container.querySelector('[role="alert"]')).toBeTruthy();
    reply = () => json(receiptDone);
    await clickElement(view.container.querySelector('button')!);
    await flushMicrotasks(12);
    const posts = fetchLog.filter(call => call.url.endsWith('/erasure'));
    expect(posts.map(post => JSON.parse(String(post.init?.body)).requestId)).toEqual(['erase-1', 'erase-1']);
    expect(view.container.querySelectorAll('[data-state="done"]')).toHaveLength(3);
    await view.unmount();
  });

  it('回执：服务端确认 onlinePurged 后三步全部实态完成，并如实保留离线副本未核实声明', async () => {
    reply = (url, init) => {
      if (url.endsWith('/erasure')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ requestId: 'erase-1',
          expectedRev: 1, confirmation: 'permanently-delete-original' });
        return json(receiptDone);
      }
      return json({ watermark: '7', tombstones: [] }, 200, { 'Content-Type': 'application/json', 'X-Deletion-Watermark': '7' });
    };
    const view = await mountComponent(createElement(ErasureProgress, { id: MATERIAL, initial: intent, start: true, onReset() {} }));
    await flushMicrotasks(12);
    expect(steps(view.container)).toEqual([
      ['done', '已停止访问原件'], ['done', '已清理原件和相关记录'], ['done', '已设置为不从备份恢复'],
    ]);
    expect(view.container.textContent).not.toContain('继续核对删除进度');
    expect(view.container.textContent).toContain('离线备份、其他设备与外部副本无法远端核实');
    const saved = JSON.parse(localStorage.getItem('mangekyo:erase-original:' + MATERIAL)!) as { receipt: typeof receiptDone };
    expect(saved.receipt).toMatchObject({ generation: '7', original: 'removed' });
    await view.unmount();
  });
});
