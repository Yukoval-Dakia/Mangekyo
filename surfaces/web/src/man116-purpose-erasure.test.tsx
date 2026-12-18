// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, setInputValue, scoped } from './__tests__/dom-harness.ts';
import { notifyAccessChange } from './deletion-watermark';
import { ClassroomPrint } from './classroom-print';
import { ClassroomHandoutPane } from './ClassroomHandoutPane';
import { IntakeLearningConsent } from './IntakeLearningConsent.tsx';
import { EraseOriginal, ErasureProgress } from './erasure.tsx';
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

it.each(['active', 'archived'])('MAN-479 %s 撤权后迟到的读取和 PDF 均失效', async status => {
  const session = { id: 's', turns: [] };
  const classroom = {
    id: MATERIAL, topic: 'private479', status, sessionId: session.id,
    steps: [{ id: 'a', status: 'presented', title: 'alpha' }],
  };
  const pdf = Promise.withResolvers<Response>();
  const late = Promise.withResolvers<Response>();
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const ok = () => json({ classroom, session });
  reply = url => url.endsWith('/export-pdf') ? pdf.promise : ok();
  await using view = scoped(await mountComponent(<ClassroomPrint id={MATERIAL} />));
  expect(view.container.textContent).toContain(classroom.topic);
  await clickElement(view.container.querySelector('.classroom-print-actions button:not(:disabled)')!);
  reply = () => late.promise;
  await act(() => { window.dispatchEvent(new Event('focus')); });
  expect(view.container.querySelector('.print-paper')).toBeNull();
  reply = () => json({}, 403);
  await act(notifyAccessChange);
  await act(async () => {
    late.resolve(ok());
    pdf.resolve(new Response('pdf'));
  });
  expect(download).not.toHaveBeenCalled();
  expect(view.container.textContent).not.toContain(classroom.topic);
  expect(view.container.querySelector('.classroom-print-actions button:not(:disabled)')).toBeNull();
});

it('MAN-456 首段只展示本课精确匹配的错因，换课和撤权后不复用旧结果', async () => {
  const other = MATERIAL.slice(0, -1) + 'X';
  const pattern = (conceptId: string, formatted: string) => ({
    conceptId, conceptTitle: 'alpha', anchor: { formatted }, competition: { loadStatus: 'unknown' },
  });
  const hit = pattern(MATERIAL, 'target456');
  const miss = pattern(other, 'other456');
  const pane = (id: string, conceptId?: string) => <ClassroomHandoutPane
    room={{ id, rev: 1, topic: 'alpha', minutes: 5, status: 'active', sessionId: id, steps: [], activeStepId: null,
      handout: { version: 2, rev: 1, blocks: [{ id: 'b', title: 'alpha', kind: 'explanation',
        markdown: 'body', status: 'presented', ...(conceptId && { conceptId }) }] } }}
    focusedBlockId={null} onFocusBlock={vi.fn()} onRoomUpdated={vi.fn()} onArchive={async () => false} archiving={false} />;
  const patterns = [miss, hit];
  reply = url => url.includes('/fault-patterns') ? json({ patterns }) : json({});
  await using view = scoped(await mountComponent(pane(MATERIAL)));
  const card = () => view.container.querySelector('.classroom-block-anchor');
  expect(card()).toBeNull();
  await view.rerender(pane(MATERIAL, MATERIAL));
  expect(card()?.textContent).toContain(hit.anchor.formatted);
  const late = Promise.withResolvers<Response>();
  reply = () => late.promise;
  await act(notifyAccessChange);
  expect(card()).toBeNull();
  reply = () => json({ patterns: [miss] });
  await view.rerender(pane(other, MATERIAL));
  expect(card()).toBeNull();
  await act(async () => late.resolve(json({ patterns })));
  expect(card()).toBeNull();
});

it('MAN-408 封存件重试取消后重新核对接收方，不沿用上次勾选', async () => {
  const onConfirm = vi.fn();
  const material = { title: '【考后封存】卷', materialRev: 2,
    original: { name: 'scan.png', mediaType: 'image/png', size: 45, sha256: 'a'.repeat(64) } };
  let token = 'A'.repeat(26);
  reply = () => json({ visionOcr: true, visionRecipient: 'test', visionConsent: token });
  await using view = scoped(await mountComponent(
    <IntakeLearningConsent material={material} busy={false} retry page={1} onConfirm={onConfirm} />,
  ));
  const open = async () => {
    await clickElement(view.container.querySelector('button')!);
    await flushMicrotasks(8);
    const form = document.querySelector('.intake-consent')!;
    expect(form.querySelector<HTMLButtonElement>('.primary-button')!.disabled).toBe(true);
    await clickElement(form.querySelector('input')!);
    return form;
  };
  await clickElement((await open()).querySelector('.text-button')!);
  expect(onConfirm).not.toHaveBeenCalled();
  token = 'B'.repeat(26);
  await clickElement((await open()).querySelector('.primary-button')!);
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith(token);
});

const intakeReplies = (): void => {
  reply = (url, init) => {
    if (url.endsWith('/api/lifecycle')) return json({ watermark: '0', tombstones: [] },
      200, { 'Content-Type': 'application/json', 'X-Deletion-Watermark': '0' });
    if (url.endsWith('/api/intake')) {
      const purposePreset = String((init?.body as FormData).get('purposePreset'));
      const receipt = purposePreset === 'ephemeral_24h'
        ? { purposePreset, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), shredded: true, text: '本机识别出的临时文字' }
        : { id: MATERIAL, examReturn: (init?.body as FormData).get('intent') === 'exam-return' || undefined,
          title: '课后速记', fullText: '这道题我卡在哪一步？', revision: 1, purposePreset, pageCount: 1,
          teaching: false, extraction: { status: 'ok', method: 'utf8' }, original: { mediaType: 'text/plain' } };
      return json(receipt, 201, { 'Content-Type': 'application/json', 'X-Deletion-Watermark': '0' });
    }
    return json({ error: 'unhandled in test' }, 503);
  };
};

async function mountCapture() {
  intakeReplies();
  const saved: UnifiedCaptureResult[] = [];
  const view = await mountComponent(createElement(UnifiedCaptureSheet,
    { embedded: true, draftKey: 'test:man116', onSaved: r => saved.push(r) }));
  return { ...scoped(view), saved };
}

const trigger = (root: ParentNode) => root.querySelector<HTMLButtonElement>('.purpose-capsule-trigger');
const menuItems = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>('.purpose-capsule-menu [role="menuitemradio"]')];
async function choose(root: ParentNode, label: string): Promise<void> {
  await clickElement(trigger(root)!);
  const item = menuItems(root).find(btn => btn.textContent?.includes(label));
  expect(item, `menu item ${label}`).toBeTruthy();
  await clickElement(item!);
}

describe('MAN-116 四档用途', () => {
  it.each([
    ['只我自己存着', 'save_only'], ['交给教研团一起学', 'learning'],
    ['只聊这一轮', 'turn_only'], ['阅后即焚（≤24h）', 'ephemeral_24h'],
  ])('交入：%s 按实际用途提交并核验回执', async (label, purpose) => {
    await using view = await mountCapture();
    await setInputValue(view.container.querySelector('textarea')!, '速记');
    if (purpose !== 'save_only') await choose(view.container, label);
    await clickElement(view.container.querySelector('button[type="submit"]')!);
    await flushMicrotasks(12);
    const posted = fetchLog.find(call => call.url.endsWith('/api/intake'));
    expect((posted?.init?.body as FormData).get('purposePreset')).toBe(purpose);
    expect(view.saved.at(-1)).toMatchObject(purpose === 'ephemeral_24h'
      ? { temporary: { purposePreset: purpose, shredded: true } } : { metadata: { purposePreset: purpose } });
  });

  it('交入：切至阅后即焚清除本机草稿，后续编辑只存在内存中', async () => {
    await using view = await mountCapture();
    const textarea = view.container.querySelector('textarea')!;
    await setInputValue(textarea, '普通草稿');
    expect(localStorage.getItem('mangekyo:test:man116')).toBe('普通草稿');
    await choose(view.container, '阅后即焚');
    expect(textarea.value).toBe('普通草稿');
    expect(localStorage.getItem('mangekyo:test:man116')).toBeNull();
    await setInputValue(textarea, '临时文字');
    expect(localStorage.getItem('mangekyo:test:man116')).toBeNull();
  });

  it('同伴：默认仅存储，只聊这一轮不授予工具权限', async () => {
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
    await using view = scoped(await mountComponent(createElement(CompanionCorePane, { mode: 'page', settings })));
    await setInputValue(view.container.querySelector('textarea')!, '这道题我卡在哪一步？');
    expect(posted).toHaveLength(0);
    await clickElement(trigger(view.container)!);
    const ephemeral = menuItems(view.container).find(b => b.textContent?.includes('阅后即焚'))!;
    expect(ephemeral.getAttribute('aria-disabled')).toBe('true');
    await clickElement(ephemeral);
    expect(trigger(view.container)!.textContent).toContain('只我自己存着');

    await choose(view.container, '只聊这一轮');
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
  });

  it('同伴：仅本轮材料回执用途不符时不启动会话，重试沿用原交入标识', async () => {
    intakeReplies();
    const intake = reply;
    reply = (url, init) => url.endsWith('/api/intake')
      ? json({ id: MATERIAL, purposePreset: 'learning' }, 201, { 'X-Deletion-Watermark': '0' })
      : intake(url, init);
    await using view = scoped(await mountComponent(createElement(CompanionCorePane, { mode: 'lens', settings })));
    await choose(view.container, '只聊这一轮');
    const field = view.container.querySelector('textarea')!;
    await setInputValue(field, '只讨论这一步');
    const submit = view.container.querySelector('button[type="submit"]')!;
    await clickElement(submit);
    await flushMicrotasks(12);
    expect(field.value).toBe('只讨论这一步');
    await clickElement(submit);
    await flushMicrotasks(12);
    const uploads = fetchLog.filter(call => call.url.endsWith('/api/intake'));
    expect(uploads).toHaveLength(2);
    expect(new Set(uploads.map(call => (call.init!.body as FormData).get('requestId'))).size).toBe(1);
    expect(fetchLog.some(call => call.url.includes('/sessions'))).toBe(false);
  });

  it('同伴：带「仅本轮」材料附件时锁定为 turn_only，胶囊只读呈现', async () => {
    const attachment: StudyAttachment = { id: MATERIAL, title: '私密卷', text: '某段原文',
      mode: 'ask', selection: { materialRev: 1, intakeRev: 1, once: true } };
    await using view = scoped(await mountComponent(createElement(CompanionCorePane, { mode: 'page', settings, attachment, onClearQuote() {} })));
    expect(view.container.querySelector('form')!.getAttribute('data-purpose-mode')).toBe('turn_only');
    expect(trigger(view.container)!.disabled).toBe(true);
  });
});

async function openConfirmation(revision: number) {
  const confirmed = vi.fn();
  const view = await mountComponent(createElement(EraseOriginal, { id: MATERIAL, revision, onConfirmed: confirmed }));
  await clickElement(view.container.querySelector('.erasure-trigger')!);
  const dialog = view.container.querySelector('dialog')!;
  return { view, confirmed, btn: dialog.querySelector<HTMLButtonElement>('.erasure-hold-button')! };
}
const pointer = (el: Element, type: string) => act(async () => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0 })); });
const key = (el: Element, type: 'keydown' | 'keyup', k: string) =>
  act(async () => { el.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true })); });

describe('MAN-116 永久删除「3 行直白后果 + 三步实态回执」', () => {
  function holdClock() {
    vi.useFakeTimers();
    return { [Symbol.dispose]: () => vi.useRealTimers() };
  }
  it('长按满 1.5s 才落删除意图并切换到回执；提前松手一律取消', async () => {
    using clock = holdClock();
    const { view, confirmed, btn } = await openConfirmation(2);
    await clickElement(btn);
    expect(confirmed).not.toHaveBeenCalled();
    await pointer(btn, 'pointerdown');
    expect(btn.hasAttribute('data-armed')).toBe(true);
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
  });

  it('键盘可达：按住空格满 1.5s 确认，Escape 取消，松键不重复触发', async () => {
    using clock = holdClock();
    const { view, confirmed, btn } = await openConfirmation(1);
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
  });

  it('删除：非主键、指针取消、失焦及卸载都不会留下计时器', async () => {
    using clock = holdClock();
    const { view, confirmed, btn } = await openConfirmation(1);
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
  });

  const receiptDone = { id: MATERIAL, generation: '7', blocked: true, original: 'removed',
    copies: 'unverified', backups: 'unverified', devices: 'unverified',
    stage: 'offline_backup_notice', stages: { accessBlocked: true, onlinePurged: true, offlineBackupsUnverified: true } };
  const receiptPending = { ...receiptDone, original: 'pending', stage: 'blocked',
    stages: { accessBlocked: true, onlinePurged: false, offlineBackupsUnverified: true } };
  const steps = (root: ParentNode) =>
    [...root.querySelectorAll('.erasure-receipt li')].map(li => li.getAttribute('data-state'));
  const intent = { requestId: 'erase-1', expectedRev: 1 };
  const mountReceipt = () => mountComponent(createElement(ErasureProgress, {
    id: MATERIAL, initial: intent, start: true, onReset() {},
  }));

  it('回执：确认后先如实显示等待，绝不伪造完成', async () => {
    reply = () => new Promise<Response>(() => {});
    await using view = scoped(await mountReceipt());
    expect(steps(view.container)).toEqual(['waiting', 'waiting', 'waiting']);
    expect(view.container.textContent).not.toContain('✓');
  });

  it('回执：服务端回执 original=pending 时 ② 保持待核对并给出「继续核对删除进度」', async () => {
    reply = () => json(receiptPending);
    await using view = scoped(await mountReceipt());
    await flushMicrotasks(12);
    expect(steps(view.container)).toEqual(['done', 'pending', 'done']);
    expect(view.container.textContent).toContain('继续核对删除进度');
  });

  it('回执：阶段与原件状态冲突时不标完成，可以沿用同一请求重试', async () => {
    reply = () => json({ ...receiptDone, stages: receiptPending.stages });
    await using view = scoped(await mountReceipt());
    await flushMicrotasks(12);
    expect(view.container.querySelector('[data-state="done"]')).toBeNull();
    expect(view.container.querySelector('[role="alert"]')).toBeTruthy();
    reply = () => json(receiptDone);
    await clickElement(view.container.querySelector('button')!);
    await flushMicrotasks(12);
    const posts = fetchLog.filter(call => call.url.endsWith('/erasure'));
    expect(posts.map(post => JSON.parse(String(post.init?.body)).requestId)).toEqual(['erase-1', 'erase-1']);
    expect(view.container.querySelectorAll('[data-state="done"]')).toHaveLength(3);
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
    await using view = scoped(await mountReceipt());
    await flushMicrotasks(12);
    expect(steps(view.container)).toEqual(['done', 'done', 'done']);
    expect(view.container.textContent).not.toContain('继续核对删除进度');
    expect(view.container.textContent).toContain('离线备份、其他设备与外部副本无法远端核实');
    const saved = JSON.parse(localStorage.getItem('mangekyo:erase-original:' + MATERIAL)!) as { receipt: typeof receiptDone };
    expect(saved.receipt).toMatchObject({ generation: '7', original: 'removed' });
  });
});
