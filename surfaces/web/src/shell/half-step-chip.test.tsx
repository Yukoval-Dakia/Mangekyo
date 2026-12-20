// @vitest-environment happy-dom
import { act, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped, setInputValue } from '../__tests__/dom-harness.ts';
import { notifyAccessChange } from '../deletion-watermark';
import * as transport from '../api.ts';
import type { Session, Turn } from '../api.ts';
import { providerDisplayName } from './companion-route';
import type { Route } from '../model-route';
import { AppShell, openReferenceWorkslot, type CompanionCitationPayload } from './AppShell';
import { CompanionLensSlot } from './CompanionLensSlot';
import { resetPaperHintWitnesses } from './companion-paper-hints';
import { CompanionCorePane } from './DeskLens.tsx';
import { resolveTurnCitations } from './inline-citations';
import { ClassroomCopilotPane } from '../ClassroomCopilotPane';
import { ClassroomHandoutPane } from '../ClassroomHandoutPane';
import type { Classroom, HandoutBlock } from '../classroom-contract';
import { buildDignityPivotPrompt } from '../workbook-v2/DignityPivotBar';
import { FocusedQuestionCard } from '../workbook-v2/FocusedQuestionCard';
import { settings, turn } from './__tests__/companion-fixtures';

function mount(mode: 'page' | 'lens', turns: Turn[], status: Session['status'] = 'ready') {
  const initial: Session = { id: 'session', currentTurnId: turns.at(-1)!.turnId!, caseId: 'companion', status, turns };
  return mountComponent(<CompanionCorePane mode={mode} settings={settings} initial={initial} active={false} />);
}

it.each(['page', 'lens'] as const)('MAN-429 %s 只给本轮实际引用编号，同名异源可分别打开', async mode => {
  const a = 'A'.repeat(26), b = 'B'.repeat(26), raw = 'C'.repeat(26), prior = 'D'.repeat(26), missing = 'E'.repeat(26);
  const material = { id: a, title: '同名笔记', type: 'activity.textMaterial', rev: 1, epoch: '1' };
  const basis = [material, { ...material, id: b }, { ...material, id: raw, type: 'activity.intakeDocument', materialId: a },
    { ...material, id: prior, title: '仅供参考' }]; const cite = (id: string) => '[[cite:' + id + ']]';
  const first = { ...turn, workspaceBasis: basis, message: [missing, raw, a, b, b].map(cite).join(' ') };
  const second = { ...turn, workspaceBasis: basis, turnId: 't2', message: '新话题 ' + cite(missing) };
  await using view = scoped(await mount(mode, [first, second]));
  const [current, next] = view.container.querySelectorAll('.companion-footnote');
  expect(next!.querySelectorAll('.companion-footnote-entry')).toHaveLength(0);
  const chips = current!.querySelectorAll('.companion-footnote-entry button'); expect(chips).toHaveLength(2);
  for (const [i, id] of [a, b].entries()) {
    await clickElement(chips[i]!); const tabs = current!.querySelectorAll('.companion-footnote-tabs button');
    expect(tabs).toHaveLength(2); expect(tabs[i]!.textContent).toBe(chips[i]!.textContent);
    expect(current!.querySelector('a.companion-footnote-jump')!.getAttribute('href')).toBe('/materials/saved/' + id);
    expect(current!.textContent).not.toContain('仅供参考');
  }
  const mixed = resolveTurnCitations({ ...first, workspaceBasis: [material, { ...material, rev: 2 }] });
  expect([mixed.cited.length, mixed.background.length]).toEqual([0, 2]);
  const repeated = resolveTurnCitations({ ...first, workspaceBasis: [...basis, material] });
  expect(repeated.cited.map(item => item.id)).toEqual([a, b]);
  const revoked = resolveTurnCitations({ ...first, workspaceBasis: [material, { ...material, epoch: '2' }] });
  expect(revoked.cited).toEqual([]);
  expect(resolveTurnCitations({ ...first, carePause: { active: true } }).all).toEqual([]);
  expect(resolveTurnCitations({ ...first, action: 'reply_unavailable' }).all).toEqual([]);
});

afterEach(() => {
  vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); sessionStorage.clear();
  resetPaperHintWitnesses(); history.replaceState(null, '', '/');
});

function mockSessionStream(readyState?: number) {
  const stream = Object.assign(new EventTarget(), { close() {} },
    readyState === undefined ? {} : { readyState }) as unknown as EventSource;
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(stream);
  function emit(type: string, data: object, lastEventId = '') {
    stream.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data), lastEventId }));
  }
  const complete = (session: object) => act(async () => emit('complete', { session }));
  const revoke = (sessionId: string, turnId: Session['currentTurnId']) => act(async () => {
    emit('mount-permissions', { sessionId, authorizedMountIds: [], unavailableTurnIds: [turnId] });
  });
  return { stream, emit, complete, revoke };
}

it('MAN-406 同一末轮复核历史，撤权覆盖迟到读取，失败不恢复旧载荷', async () => {
  vi.stubGlobal('EventSource', { OPEN: 1, CLOSED: 2 }); const { stream, revoke } = mockSessionStream(1);
  const next = { ...turn, turnId: 't2', message: '独立回复' };
  const session: Session = { id: 's', caseId: 'companion', status: 'ready', currentTurnId: 't2', turns: [turn, next],
    interactionReceipts: [{ turnId: 't1', checkId: 'probe', state: 'submitted', promptSummary: '测验', answers: ['答案'] }] };
  const late = Promise.withResolvers<Session>();
  const denied: Turn = { ...turn, action: 'reply_unavailable', message: '撤回占位' };
  const read = vi.fn().mockResolvedValueOnce(session).mockRejectedValueOnce(new Error())
    .mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error()).mockReturnValueOnce(late.promise)
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue({ ...session, turns: [denied, next], interactionReceipts: [] });
  const sent = Promise.withResolvers<Session>();
  const api = vi.spyOn(transport, 'api').mockImplementation(url =>
    url.endsWith('/answers') ? sent.promise : url === '/sessions/s' ? read() : Promise.resolve({}));
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const pane = (active: boolean) => <CompanionCorePane mode="page" settings={settings} initial={session} active={active} />;
  await using view = scoped(await mountComponent(pane(true))); const rows = () => view.container.querySelectorAll('.chat-thread > li');
  const old = [...rows()[0]!.querySelectorAll('button')]; const input = view.container.querySelector('textarea')!;
  await setInputValue(input, '草稿');
  const receipt = rows()[0]!.querySelector<HTMLButtonElement>('.mkx-interaction button')!;
  await clickElement(receipt);
  await act(async () => { window.dispatchEvent(new Event('pageshow')); window.dispatchEvent(new Event('focus')); });
  expect(read).toHaveBeenCalledTimes(1); expect(receipt.isConnected && receipt.getAttribute('aria-expanded') === 'true').toBe(true);
  await revoke('s', 't1');
  expect(rows()[0]!.textContent).not.toContain(turn.message); expect(rows()[1]!.textContent).toContain(next.message);
  await clickElement(view.container.querySelector('.m3-banner-actions button')!);
  expect(rows()[1]!.textContent).toContain(next.message); expect(rows()[0]!.textContent).not.toContain(turn.message);
  await view.rerender(pane(false)); await view.rerender(pane(true));
  expect(rows()[1]!.textContent).toContain(next.message); await clickElement(view.container.querySelector('.m3-banner-actions button')!);
  expect(rows()[1]!.textContent).toContain(next.message); await act(async () => notifyAccessChange());
  expect(view.container.textContent).not.toContain(turn.message);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await act(async () => late.resolve(session)); expect(rows()[0]!.textContent).toContain(denied.message);
  const visibility = vi.spyOn(document, 'visibilityState', 'get'); await act(async () => {
    stream.onerror!(new Event('error'));
    for (const state of ['hidden', 'visible'] as const) {
      visibility.mockReturnValue(state); document.dispatchEvent(new Event('visibilitychange'));
    }
  });
  expect(rows()[0]!.textContent).toContain(denied.message);
  expect(rows()[0]!.querySelector('.companion-turn-audio,.companion-half-step,.mkx-interaction')).toBeNull();
  expect(old.every(b => !b.isConnected)).toBe(true); await act(async () => old.forEach(b => b.click()));
  expect(write).not.toHaveBeenCalled(); await clickElement([...rows()[1]!.querySelectorAll('button')].at(-1)!);
  expect(write).toHaveBeenCalledWith(next.message); expect(input.value).toBe('草稿');
  expect(read).toHaveBeenCalledTimes(8); expect(api.mock.calls.some(([, options]) => options?.method)).toBe(false);
  const copy = [...rows()[1]!.querySelectorAll('button')].at(-1)!; await act(async () => input.form!.requestSubmit());
  expect(api.mock.calls.filter(([url]) => url.endsWith('/answers'))).toHaveLength(1);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await act(async () => sent.resolve({ ...session, turns: [denied, next], status: 'pending', currentTurnId: 't3' }));
  expect(read).toHaveBeenCalledTimes(9); expect(copy.isConnected).toBe(true);
  await view.rerender(pane(false)); await act(async () => notifyAccessChange());
  expect(view.container.textContent).not.toContain(next.message); expect(read).toHaveBeenCalledTimes(9);
});

it('MAN-406 仅收到当前轮失效帧时，复核返回前即关闭已打开的出处', async () => {
  vi.stubGlobal('EventSource', { OPEN: 1 }); const { revoke } = mockSessionStream(1);
  const session: Session = { id: 's', currentTurnId: 't1', caseId: 'companion', status: 'ready', turns: [turn] };
  const read = Promise.withResolvers<Session>();
  vi.spyOn(transport, 'api').mockImplementation(async url => url === '/sessions/s' ? read.promise : {});
  vi.stubGlobal('fetch', async () => new Response('{}'));
  const view = await mountComponent(<AppShell route="/companion" active="/companion" breadcrumb={[]} settings={settings}
    chats={{ data: [], error: false, reload: vi.fn() }} materials={[]} onNavigate={vi.fn()} onOpenSettings={vi.fn()}
    onSavedMaterial={vi.fn()} running={false}>
    <CompanionCorePane mode="page" settings={settings} initial={session} />
  </AppShell>);
  try {
    await act(async () => { openReferenceWorkslot({ id: 'source', returnAnchor: { route: '/companion', scrollY: 0 } }); });
    const drawer = document.querySelector('.reference-workslot');
    expect(drawer).toBeTruthy(); expect(view.container.textContent).toContain(turn.message);
    await revoke(session.id, session.currentTurnId);
    expect(drawer!.isConnected).toBe(false); expect(view.container.textContent).not.toContain(turn.message);
  } finally { await view.unmount(); read.resolve(session); }
});

it.each([false, true])('MAN-406 停止生成期间聚焦，只在授权变化时拒绝旧响应，撤权 %s', async revoked => {
  const session: Session = { id: 's', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [turn] };
  mockSessionStream(); const stop = Promise.withResolvers<{ cancelled: boolean; session: Session }>();
  const read = vi.fn().mockResolvedValue(session); vi.spyOn(transport, 'api').mockImplementation(url =>
    url.endsWith('/cancel') ? stop.promise : url === '/sessions/s' ? read() : Promise.resolve({}));
  await using view = scoped(await mountComponent(<CompanionCorePane mode="page" settings={settings} initial={session} />));
  const row = view.container.querySelector('.turn-message')!; await clickElement(view.container.querySelector('.m3-btn--danger')!);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  if (revoked) {
    read.mockResolvedValue({ ...session, status: 'failed', interruptedReply: null,
      turns: [{ ...turn, action: 'reply_unavailable', message: '' }] }); await act(async () => notifyAccessChange());
  }
  const interruptedReply = '未完成的推导';
  await act(async () => stop.resolve({ cancelled: true, session: { ...session, status: 'failed', interruptedReply } }));
  expect(row.isConnected).toBe(!revoked); expect(view.container.textContent?.includes(interruptedReply)).toBe(!revoked);
  expect(read).toHaveBeenCalledTimes(revoked ? 3 : 1);
});

it.each(['failed', 'unconfirmed', 'transport', 'workspace', 'model'] as const)('MAN-377 %s 只根据确认分类恢复', async failureKind => {
  const initial: Session = { id: 'session', currentTurnId: 't2', caseId: 'companion', turns: [turn], pendingAnswer: '保留的问题',
    status: failureKind === 'unconfirmed' ? 'unknown' : 'failed', failureKind, error: failureKind === 'failed' ? '' : '权限 超时 private-key' };
  const api = vi.spyOn(transport, 'api').mockResolvedValue({ ...initial, status: 'ready', currentTurnId: 't3', turns: [turn] });
  await using view = scoped(await mountComponent(
    <CompanionCorePane mode="page" settings={settings} initial={initial} active={false} />,
  ));
  const guide = view.container.querySelector('.recovery-guide')!; expect(view.container.textContent).toContain('保留的问题');
  expect(guide.textContent).not.toMatch(/超时|private-key/);
  expect(guide.querySelector('a')?.getAttribute('href')).toBe(failureKind === 'workspace' ? '/me?section=privacy'
    : failureKind === 'model' ? '/me?section=models' : undefined); expect(api).not.toHaveBeenCalled();
  if (failureKind === 'transport') {
    await clickElement(guide.querySelector('button')!);
    expect(api).toHaveBeenCalledWith('/sessions/session/answers', expect.objectContaining({ body: expect.objectContaining({ answer: '保留的问题' }) }));
    expect(view.container.querySelector('.recovery-guide')).toBeNull();
  }
});

it.each(['$Q', '$$Q', '\\(Q'] as const)('MAN-377 断流和截断保留正文及未闭合尾部 %s', async tail => {
  vi.stubGlobal('EventSource', { CLOSED: 2 });
  const session: Session = { id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [], pendingAnswer: '原题' };
  const { stream, emit, complete } = mockSessionStream(); const api = vi.spyOn(transport, 'api').mockResolvedValue(session);
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(); await using view = scoped(await mountComponent(
    <CompanionCorePane mode="lens" settings={settings} initial={session} active />,
  ));
  const text = '先看 $x^2$，然后 ' + tail; await act(async () => {
    emit('delta', { turnId: 't2', seq: 0, delta: text }); stream.onerror!(new Event('error'));
  });
  expect(view.container.textContent).toContain('连接中断'); await act(async () => { window.dispatchEvent(new Event('pageshow')); });
  const failed: Session = { ...session, status: 'failed', failureKind: 'length', interruptedReply: text };
  api.mockResolvedValue(failed); await complete(failed);
  expect(view.container.textContent).not.toMatch(/连接中断|工作区权限/); expect(view.container.textContent?.match(/长度上限/g)).toHaveLength(2);
  await vi.waitFor(() => expect(view.container.querySelectorAll('.katex')).toHaveLength(1));
  expect(view.container.querySelector('.turn-message')?.lastElementChild?.textContent).toBe(tail);
  const partialCopy = [...view.container.querySelectorAll('button')].find(b => b.textContent === '复制已生成')!;
  await clickElement(partialCopy); expect(write).toHaveBeenCalledWith(text);
  {
    await using reopened = scoped(await mountComponent(
      <CompanionCorePane mode="page" settings={settings} initial={failed} active={false} />,
    ));
    expect(reopened.container.textContent).toContain(tail); expect(reopened.container.textContent).toContain('复制已生成');
  }
  const partial = view.container.querySelector('.turn-message')!;
  api.mockRejectedValueOnce(new Error()); await act(async () => notifyAccessChange());
  expect(partial.isConnected || partialCopy.isConnected).toBe(false);
  partialCopy.click(); expect(write).toHaveBeenCalledTimes(1); expect(view.container.textContent).not.toContain(tail);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(view.container.textContent).toContain(tail); const withdrawn = { ...failed, interruptedReply: null };
  api.mockResolvedValue(withdrawn); await complete(withdrawn);
  expect(view.container.textContent).not.toContain('复制已生成'); expect(view.container.textContent).not.toContain(tail);
});

it.each(['page', 'lens'] as const)('%s 只有最新受限回复可推进，点击只填草稿，不自动发送', async mode => {
  const api = vi.spyOn(transport, 'api').mockResolvedValue({}); await using view = scoped(await mount(mode, [turn]));
  const buttons = view.container.querySelectorAll<HTMLButtonElement>('.companion-half-step');
  expect(buttons).toHaveLength(1); await clickElement(buttons[0]!);
  const input = view.container.querySelector('textarea')!;
  expect(input.value).toBe('再多给半步'); expect(document.activeElement).toBe(input);
  expect(api).not.toHaveBeenCalled();
  await setInputValue(input, '我的草稿'); expect(view.container.querySelector('.companion-half-step')).toBeNull();
});

it.each(['page', 'lens'] as const)('MAN-299 %s 追问用 MKX 作答，跳过不伪造聊天消息', async mode => {
  const session: Session = { id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [turn] };
  const { emit, complete } = mockSessionStream(); const api = vi.spyOn(transport, 'api').mockResolvedValue(session);
  const requests = vi.spyOn(transport, 'apiFetch').mockResolvedValue(new Response('{}'));
  const post = vi.spyOn(transport, 'apiPost').mockResolvedValue({}); const prompt = {
    checkId: 'probe', promptMkx: '<InputSlot inputKind="text" label="你的判断" bindSlot="s"/>', fallback: '速度减半会怎样？',
    slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }], skippable: mode === 'page',
  };
  localStorage.setItem('mangekyo:visual-mode', mode === 'page' ? 'simple' : 'rich'); await using view = scoped(await mountComponent(
    <CompanionCorePane mode={mode} settings={settings} initial={session} active />,
  ));
  await act(async () => {
    emit('delta', { turnId: 't2', seq: 0, delta: '先想一下。' });
    for (const name of ['progress', 'interaction_prompt']) {
      emit(name, { session, phase: 'checking', ...(name === 'interaction_prompt' && { prompt }) }, 't2:1');
    }
  });
  const block = view.container.querySelector('.mkx[data-capture="prompt"]');
  expect(block).toBeTruthy(); expect(view.container.querySelector<HTMLTextAreaElement>('textarea:not(.mkx textarea)')?.disabled).toBe(false);
  const buttons = [...view.container.querySelectorAll<HTMLButtonElement>('.mkx-interaction button')];
  const skip = buttons.find(b => b.textContent === '跳过');
  if (mode === 'page') {
    expect(block?.querySelector('.mkx-fallback')?.textContent).toContain(prompt.fallback); await clickElement(skip!);
    expect(post).toHaveBeenCalledWith('/interactions/probe/respond', { skipped: true });
  } else {
    expect(skip).toBeUndefined();
    await setInputValue(block!.querySelector<HTMLInputElement>('[aria-label="你的判断"]')!, '时间翻倍');
    await clickElement(buttons.find(b => b.textContent === '提交回答')!); expect(post).toHaveBeenCalledWith('/interactions/probe/respond', {
      answers: [{ slotId: 's', path: '', value: { kind: 'text', value: '时间翻倍' } }],
    });
  }
  expect(api.mock.calls.filter(([url]) => url.endsWith('/answers'))).toHaveLength(0);
  const state = mode === 'page' ? 'skipped' : 'submitted';
  const receipt = () => view.container.querySelector(`.mkx-interaction[data-state="${state}"]`);
  expect(receipt()?.textContent).toContain(mode === 'page' ? '已跳过' : '已提交'); expect(receipt()?.textContent).not.toMatch(/提交回答/);
  expect(receipt()?.querySelector('.mkx-interaction-actions, .mkx')).toBeNull();
  if (mode === 'lens') {
    await clickElement(receipt()!.querySelector('button')!);
    expect(receipt()?.querySelector('input')?.value).toBe('时间翻倍'); expect(receipt()?.querySelector('input')?.disabled).toBe(true);
  }
  await act(async () => { window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('pageshow')); });
  expect(requests.mock.calls.some(([path]) => String(path).endsWith('/abandon'))).toBe(false); await act(async () => {
    emit('delta', { turnId: 't2', seq: 0, delta: '续跑结论' }); await new Promise(resolve => setTimeout(resolve, 25));
  });
  const label = mode === 'page' ? '已跳过' : '已提交'; expect(view.container.textContent).toContain('续跑结论');
  expect(view.container.textContent!.indexOf(label)).toBeLessThan(view.container.textContent!.indexOf('续跑结论'));
  const ready: Session = { ...session, status: 'ready', turns: [turn, { ...turn, turnId: 't2', answer: '再讲讲', message: '最后结论' }],
    interactionReceipts: [{ turnId: 't2', checkId: prompt.checkId, state, promptSummary: prompt.fallback,
      answers: state === 'submitted' ? ['时间翻倍'] : [] }] };
  api.mockResolvedValue(ready); await complete(ready);
  const text = receipt()?.closest('li')?.textContent; expect(view.container.querySelectorAll('.mkx-interaction')).toHaveLength(1);
  expect(text).toContain('最后结论'); expect(text!.indexOf('再讲讲')).toBeLessThan(text!.indexOf(label));
  expect(text!.indexOf(label)).toBeLessThan(text!.indexOf('最后结论'));
  if (mode === 'lens') {
    const next = { ...ready, currentTurnId: 't3', status: 'pending' }; await act(async () => {
      for (const type of ['progress', 'interaction_prompt']) emit(type, { session: next, prompt: { ...prompt, checkId: 'next' } }, 't3:1');
    });
    const draft = view.container.querySelector<HTMLInputElement>('[data-state="pending"] .mkx input')!;
    await setInputValue(draft, '新想法'); const scroll = vi.spyOn(window, 'scrollTo');
    await clickElement(receipt()!.querySelector('button')!);
    expect(view.container.querySelector('[data-state="pending"] .mkx input')).toBe(draft); expect(draft.value).toBe('新想法');
    expect(scroll).not.toHaveBeenCalled();
  }
  const focus = { label: '教材选段', textbookAsk: {
    kind: 'text_ask' as const, pageId: 'page', blockId: 'block', rev: 1, accessEpoch: '0',
  } };
  const reopened = <CompanionCorePane mode={mode} settings={settings} initial={ready} active={false}
    activeFocus={mode === 'lens' ? focus : undefined} />;
  for (const away of [<div />, <CompanionCorePane key="other" mode={mode} settings={settings} active={false} />]) {
    await view.rerender(away); expect(receipt()).toBeNull(); await view.rerender(reopened);
    expect(view.container.querySelectorAll('.mkx-interaction')).toHaveLength(1); expect(receipt()?.closest('li')?.textContent).toBe(text);
    expect(receipt()?.querySelector('.mkx, input, .mkx-interaction-actions, [aria-expanded=true]')).toBeNull();
    if (state === 'submitted') {
      await clickElement(receipt()!.querySelector('button')!); expect(receipt()?.textContent).toContain('时间翻倍');
    }
  }
  expect(post).toHaveBeenCalledTimes(1);
});

const route = {
  providerId: 'p1', model: 'm', protocol: 'openai', baseUrl: 'https://api.openai.example/v1', reasoningEffort: 'low',
} as const satisfies Route;

it.each(['[::1]', '[fd01::1]', '10.1.2.3', '172.31.1.2', '192.168.1.3', 'gateway.local', 'gateway', 'relay.example:3425'])(
  'MAN-341 内网或转发入口 %s 只展示可读模型名', host => {
    const target = { ...route, baseUrl: `http://${host}/v1`, model: 'auto/group/flash' };
    expect(providerDisplayName(undefined, target)).toBe('当前已配置的同伴模型（flash）');
    expect(providerDisplayName(undefined, { ...target, model: 'm' })).toBe('当前已配置的同伴模型');
  },
);

it.each([':3425', '127.0.0.1:3425/v1', 'localhost', '[::1]', 'host.docker.internal'])(
  'MAN-341 简写的服务地址 %s 也不显示内部路由', baseUrl => {
    expect(providerDisplayName(undefined, { ...route, baseUrl, model: 'group/flash' })).toBe('当前已配置的同伴模型（flash）');
  },
);

it('MAN-341 历史代理依次采用当前模型、已存模型、标签中的模型', () => {
  const provider = { ...settings.providers[0]!, vendorName: '本地代理', label: '旧服务 · group/flash', model: 'auto/pro' };
  const saved = { ...settings, providers: [provider] };
  expect(providerDisplayName(saved, { ...route, model: 'qwen2.5:14b' })).toBe('当前已配置的同伴模型（qwen2.5:14b）');
  expect(providerDisplayName(saved, route)).toBe('当前已配置的同伴模型（pro）');
  const legacy = { ...provider, vendorName: '', label: '本地代理 · group/flash', model: '' };
  expect(providerDisplayName({ ...settings, providers: [legacy] }, route)).toBe('当前已配置的同伴模型（flash）');
});

it('MAN-341 公网模型保留名称和服务商命名空间，只有模型标识时补上域名', () => {
  const display = (label: string) =>
    providerDisplayName({ ...settings, providers: [{ ...settings.providers[0]!, label }] }, route);
  expect(display('OpenRouter · anthropic/claude-sonnet')).toBe('OpenRouter · anthropic/claude-sonnet');
  expect(display('DeepSeek · auto-deepseek')).toBe('DeepSeek · auto-deepseek');
  expect(display('auto/group/flash')).toBe('api.openai.example · flash');
});

function classroomFixture() {
  mockSessionStream(); const block: HandoutBlock = {
    id: 'b1', kind: 'question', title: '斜面受力', status: 'unpresented',
    questionRef: { id: 'q1', rev: 1, source: 'inline' },
    snapshot: { prompt: '质量 $m_1=2\\,\\text{kg}$ 的木块沿斜面下滑。', kind: 'short-answer' },
  };
  const other: HandoutBlock = {
    id: 'b2', kind: 'explanation', title: '受力分析', status: 'presented', markdown: '先画图。',
  };
  const room: Classroom = {
    id: 'CLASSROOM', sessionId: 'session', topic: '力学', status: 'active', rev: 1, minutes: 10, activeStepId: null,
    steps: [], handout: { version: 2, rev: 1, blocks: [block, other] },
  };
  const chat = vi.fn().mockResolvedValue({ classroom: room, turnId: 't1' });
  const api = vi.spyOn(transport, 'api').mockImplementation(async url => (
    String(url).endsWith('/chat') ? chat() : { id: room.sessionId, status: 'ready', turns: [] }
  ));
  const pane = (focused: HandoutBlock = block, prefillPrompt?: string) =>
    <ClassroomCopilotPane room={room}
      focusedBlock={focused} prefillPrompt={prefillPrompt} onClearPrefill={vi.fn()} onClearFocus={vi.fn()}
      onHandoutUpdated={vi.fn()} />;
  return { block, other, api, chat, pane };
}

it.each(['one_step_scaffold', 'lateral_angle'] as const)(
  'MAN-534 %s 引用预览显示目的与题目演算并渲染数学，发送仍用原始提示', async action => {
    const { block, api, pane } = classroomFixture(); const title = '斜面受力';
    const stem = '质量 $m_1=2\\,\\text{kg}$ 的木块沿倾角 $\\theta$ 的斜面下滑，求 $a=\\frac{F_1-F_2}{m_1+m_2}$。';
    const draft = '我先写 $F_1=m_1 g\\sin\\theta$，速度 $v_0=3\\,\\text{m/s}$。';
    const raw = buildDignityPivotPrompt(action, { title, prompt: stem, draft });
    await using view = scoped(await mountComponent(pane())); await view.rerender(pane(block, raw));
    const quote = view.container.querySelector('.classroom-copilot-quote blockquote')!; const internalHead = raw.split('\n')[0]!;
    expect(quote.textContent).not.toContain(internalHead);
    expect(quote.textContent).not.toContain(internalHead.replace(`「${title}」`, ''));
    expect(quote.textContent).toContain(title);
    await vi.waitFor(() => expect(quote.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(3));
    const tex = [...quote.querySelectorAll('.katex annotation')].map(node => node.textContent).join('\n');
    expect(tex).toContain('m_1=2'); expect(tex).toContain('\\text{kg}');
    expect(tex).toContain('\\frac{F_1-F_2}{m_1+m_2}'); expect(tex).toContain('v_0=3'); expect(tex).toContain('\\text{m/s}');
    expect(quote.querySelector('.katex .mfrac')).toBeTruthy(); expect(quote.querySelector('.katex .msupsub')).toBeTruthy();
    expect(quote.querySelectorAll('p').length).toBeGreaterThanOrEqual(3); expect(quote.textContent).not.toContain('$');
    const own = '换个视角，只提示这一步：$x_2=\\frac{1}{2}$'; const input = view.container.querySelector('textarea')!;
    await setInputValue(input, own); expect(input.value).toBe(own);
    await clickElement(view.container.querySelector('button[type=submit]')!);
    const call = api.mock.calls.find(([url]) => String(url).endsWith('/chat'))!;
    expect(call[1]?.body).toEqual(expect.objectContaining({ blockId: block.id, message: '引用提示：' + raw + '\n\n' + own }));
  },
);

it('MAN-534 移除引用、换段与失败恢复保留原始载荷和草稿隔离', async () => {
  const { block, other, api, chat, pane } = classroomFixture();
  const rawA = buildDignityPivotPrompt('one_step_scaffold', { title: block.title, prompt: '$a=\\frac{1}{2}$', draft: '我的草稿' });
  const rawB = buildDignityPivotPrompt('lateral_angle', { title: other.title, prompt: '受力 $F=ma$' });
  chat.mockRejectedValueOnce(new transport.ApiError(503)); await using view = scoped(await mountComponent(pane(block)));
  await view.rerender(pane(block, rawA)); const input = () => view.container.querySelector('textarea')!;
  const preview = () => view.container.querySelector('.classroom-copilot-quote');
  await setInputValue(input(), '我的草稿'); await view.rerender(pane(other));
  expect(input().value).toBe(''); expect(preview()).toBeNull();
  await view.rerender(pane(other, rawB));
  expect(preview()?.textContent).toContain(other.title); expect(preview()?.textContent).not.toContain(block.title);
  await clickElement(preview()!.querySelector('button')!); expect(preview()).toBeNull();
  await view.rerender(pane(block));
  expect(input().value).toBe('我的草稿'); expect(preview()?.textContent).toContain(block.title);
  await clickElement(view.container.querySelector('button[type=submit]')!);
  expect(view.container.querySelector('.m3-banner[data-tone="danger"]')).toBeTruthy();
  expect(input().value).toBe('我的草稿'); expect(preview()?.textContent).toContain('我的草稿');
  await clickElement(view.container.querySelector('button[type=submit]')!);
  const calls = api.mock.calls.filter(([url]) => String(url).endsWith('/chat')); expect(calls).toHaveLength(2);
  for (const call of calls) expect(call[1]?.body).toEqual(expect.objectContaining({
    blockId: block.id, message: '引用提示：' + rawA + '\n\n我的草稿',
  }));
  expect(preview()).toBeNull();
});

it('MAN-534 异常公式安全回退，依据失效清空引用但保留本人文字', async () => {
  const { block, pane } = classroomFixture(); const raw = buildDignityPivotPrompt('one_step_scaffold', {
    title: block.title, prompt: '坏公式 $\\frac{1}{$ 与 <img src="x" onerror="alert(1)">', draft: '先代 $x_1=2$',
  });
  await using view = scoped(await mountComponent(pane())); await view.rerender(pane(block, raw));
  const quote = view.container.querySelector('.classroom-copilot-quote blockquote')!;
  expect(quote.textContent).toContain('坏公式'); expect(quote.querySelector('.katex-error')).toBeTruthy();
  expect(quote.querySelector('img, script')).toBeNull(); const input = view.container.querySelector('textarea')!;
  await setInputValue(input, '保留我的字'); await act(async () => notifyAccessChange());
  expect(view.container.querySelector('.classroom-copilot-quote')).toBeNull(); expect(input.value).toBe('保留我的字');
});

it('MAN-670 40A/40B 快捷求助仅预填草稿，梯级提示先验回执，两段见证防流片泄露并支持同步重试', async () => {
  const paperId = '01KFS4AAA00000000000000001', E = transport.ApiError, wmKey = 'mangekyo:lifecycle-watermark';
  const nav = (u: string) => history.replaceState(null, '', u);
  nav(`/papers/${paperId}`);
  const { emit, complete } = mockSessionStream(1);
  const exposures: Array<Record<string, unknown>> = [];
  let sessionReq = 0, ladderReq = 0, failOpen = false, failDisplay = false, notReadyOnce = false;
  let nextTurn: Turn = { ...turn, turnId: 't-care', carePause: { triggered: true }, message: '先暂停' };
  const base: Session = { id: 's1', caseId: 'companion', status: 'ready', currentTurnId: 't1',
    turns: [{ ...turn, action: 'reply_unavailable', message: '' }] };
  const sNew = (status: Session['status'], currentTurnId: string, extra?: Partial<Session>): Session =>
    ({ id: 's-new', caseId: 'companion', status, currentTurnId, turns: [], ...extra });
  const submit = (el: HTMLElement) => act(async () => el.querySelector('form')!.requestSubmit());
  const ask = async (el: HTMLElement, text: string) => {
    await setInputValue(el.querySelector('textarea')!, text); await submit(el);
  };
  const q = (el: HTMLElement, sel: string) => el.querySelector<HTMLButtonElement>(sel);
  const click = (el: HTMLElement, sel: string) => clickElement(q(el, sel)!);
  const page = (initial: Session) =>
    mountComponent(<CompanionCorePane mode="page" active settings={settings} initial={initial} />);
  const exp = (k: 'level' | 'itemId' | 'turnId') => exposures.map(e => [e[k], e.phase]);
  const delta = (turnId: string, d: string, seq = 0) => act(async () => emit('delta', { turnId, seq, delta: d }));
  vi.spyOn(transport, 'api').mockImplementation(async (path, init) => {
    const body = (init?.body ?? {}) as Record<string, unknown>;
    if (path === `/papers/${paperId}/help-exposure`) {
      exposures.push(body);
      if (!body.companionPrompt) return { recorded: true, paperRev: 1, itemId: 'q1', level: 'hint_l1',
        ...(++ladderReq > 1 && { text: '静态方向' }) };
      if (body.phase === 'opened' && notReadyOnce) {
        notReadyOnce = false; throw new E(409, '尚未生成', 'hint_not_ready');
      }
      if ((body.phase === 'opened' && failOpen) || (body.phase === 'displayed' && failDisplay)) throw new E(503);
      return { recorded: true, id: 'e1', paperRev: 1, itemId: body.itemId ?? 'q1',
        level: body.level, phase: body.phase, displayRef: 'ref-1' };
    }
    if (path === '/sessions') {
      if (++sessionReq === 1) throw new E(500);
      return sNew('pending', nextTurn.turnId!);
    }
    if (path.startsWith('/sessions/s1')) return { ...base, status: 'pending', currentTurnId: 't2' };
    return path === '/sessions/s-new/answers'
      ? sNew('pending', nextTurn.turnId!) : sNew('ready', nextTurn.turnId!, { turns: [nextTurn] });
  });
  function Desk({ qid = 'q1' }: { qid?: string }) {
    const [cite, setCite] = useState<(CompanionCitationPayload & { seq: number }) | undefined>();
    return (<>
      <FocusedQuestionCard paperId={paperId} paperRev={1} index={0} total={2} submitted={false}
        question={{ id: qid, kind: 'exact', prompt: '求 x', selfCheck: false }} answer="" onAnswer={vi.fn()}
        hintLadder={{ l1: '静态方向', available: ['l2', 'solution'] }}
        onCite={c => c.kind === 'question' && setCite({ title: c.title, text: c.excerpt,
          paperId: c.paperId, paperRev: c.paperRev, itemId: c.itemId, seq: Date.now() })} />
      <CompanionLensSlot open route={`/papers/${paperId}`} pageLabel="试卷" settings={settings}
        chats={{ data: [], error: false, reload: vi.fn() }} onOpenCompanion={vi.fn()}
        onOpenSettings={vi.fn()} pendingCitation={cite} />
    </>);
  }
  const a = await mountComponent(<Desk />);
  const chips = [...a.container.querySelectorAll<HTMLButtonElement>('.wbv2-pivot-row button')];
  for (const idx of [0, 1, 3]) {
    await clickElement(chips[idx]!); expect(q(a.container, '.companion-quote-chip')).toBeTruthy();
  }
  await click(a.container, '[aria-label="移除引用"]');
  expect([q(a.container, '.companion-quote-chip'), exposures]).toEqual([null, []]);
  await clickElement(chips[3]!); await submit(a.container);
  await click(a.container, '.m3-banner-actions button');
  await complete(sNew('ready', 't-care')); expect(exposures).toEqual([]);
  nextTurn = { ...turn, turnId: 't-l1', hintRung: 1, message: '只提示第一步' };
  await clickElement(chips[3]!); await ask(a.container, '只要第一步');
  await complete(sNew('ready', 't-l1'));
  await vi.waitFor(() => expect(exp('level')).toEqual([['hint_l1', 'opened'], ['hint_l1', 'displayed']]));
  await click(a.container, '.wbv2-hint-ladder-actions button');
  expect(q(a.container, '.wbv2-hint-rung')).toBeNull();
  await click(a.container, '.wbv2-hint-ladder-actions button');
  expect(q(a.container, '.wbv2-hint-rung')?.textContent).toContain('静态方向');
  await a.rerender(<Desk qid="q2" />);
  await clickElement([...a.container.querySelectorAll('button')].find(b => b.textContent === '完整页')!);
  await a.unmount(); exposures.length = 0;
  nav('/companion?session=s-new');
  const settledQ1 = sNew('ready', 't-l1', { turns: [nextTurn] });
  nextTurn = { ...turn, turnId: 't-q2', hintRung: 1, message: '第二题提示' };
  const q2 = await page(settledQ1);
  await ask(q2.container, '问第二题'); await complete(sNew('ready', 't-q2'));
  await vi.waitFor(() => expect(exp('itemId')).toEqual([['q2', 'opened'], ['q2', 'displayed']]));
  await q2.unmount(); exposures.length = 0;
  failOpen = true; failDisplay = true;
  act(() => resetPaperHintWitnesses()); nav(`/papers/${paperId}`);
  const card = (id: string) => <FocusedQuestionCard paperId={paperId} paperRev={1} index={0} total={2} submitted={false}
    question={{ id, kind: 'numeric', prompt: id, unit: null }} answer="" onAnswer={vi.fn()} />;
  const pair = (id: string, initial?: Session, curiosity?: boolean) => (
    <>{card(id)}<CompanionCorePane mode="lens" active settings={settings} initial={initial} curiosity={curiosity} /></>
  );
  const b = await mountComponent(pair('q1', base));
  await ask(b.container, '直接问本题'); expect(exposures).toEqual([]);
  await delta('t2', '秘密提示', 0); await delta('t2', '二段', 1);
  await vi.waitFor(() => expect(q(b.container, '.companion-hint-gate button')).toBeTruthy());
  expect([exposures.length, b.container.textContent?.includes('秘密提示'), q(b.container, '.wbv2-hint-sync')])
    .toEqual([1, false, null]);
  failOpen = false; await click(b.container, '.companion-hint-gate button');
  await vi.waitFor(() => expect(b.container.textContent).toContain('秘密提示'));
  await vi.waitFor(() => expect(q(b.container, '.wbv2-hint-sync button')).toBeTruthy());
  await b.rerender(pair('q2', base)); expect(q(b.container, '.wbv2-hint-sync')).toBeNull();
  await act(async () => resetPaperHintWitnesses({ keepStorage: true }));
  await b.rerender(pair('q1', base, true)); expect(q(b.container, '.wbv2-hint-sync button')).toBeTruthy();
  failDisplay = false; await click(b.container, '.wbv2-hint-sync button');
  await vi.waitFor(() => expect(q(b.container, '.wbv2-hint-sync')).toBeNull());
  expect(exposures.filter(e => e.phase === 'displayed').map(e => [e.itemId, e.level, e.turnId, e.displayRef]))
    .toEqual([['q1', 'hint', 't2', 'ref-1'], ['q1', 'hint', 't2', 'ref-1']]);
  await b.unmount(); exposures.length = 0;
  notReadyOnce = true;
  const { hintRung: _r, ...baseTurn } = turn;
  const plain = (turnId: string, message: string): Turn => ({ ...baseTurn, turnId, message });
  nextTurn = plain('t-keep', '完整页提示');
  const d = await mountComponent(pair('q1'));
  await ask(d.container, '问本题'); await d.unmount();
  await act(async () => resetPaperHintWitnesses({ keepStorage: true })); nav('/companion?session=s-new');
  const p = await page(sNew('pending', 't-keep'));
  await delta('t-keep', '流式片');
  await vi.waitFor(() => expect(q(p.container, '.companion-hint-gate button')).toBeTruthy());
  expect(p.container.textContent).not.toContain('流式片');
  await complete(sNew('ready', 't-keep'));
  await vi.waitFor(() => expect(p.container.textContent).toContain('完整页提示'));
  await vi.waitFor(() => expect(exposures.map(e => e.phase)).toEqual(['opened', 'opened', 'displayed']));
  await p.unmount(); exposures.length = 0;
  const r = await page(sNew('failed', 't-fail',
    { failureKind: 'transport', pendingAnswer: '重发问题', interruptedReply: '中断片' }));
  await vi.waitFor(() => expect(exp('turnId')).toEqual([['t-fail', 'opened'], ['t-fail', 'displayed']]));
  exposures.length = 0; failOpen = true;
  nextTurn = plain('t-resend', '重发提示');
  await click(r.container, '.recovery-guide button'); await delta('t-resend', '重发流片');
  await vi.waitFor(() => expect(q(r.container, '.companion-hint-gate button')).toBeTruthy());
  expect(r.container.textContent).not.toContain('重发流片');
  failOpen = false; await click(r.container, '.companion-hint-gate button');
  await complete(sNew('ready', 't-resend'));
  await vi.waitFor(() => expect(r.container.textContent).toContain('重发提示'));
  await vi.waitFor(() => expect(exp('itemId')).toEqual([['q1', 'opened'], ['q1', 'opened'], ['q1', 'displayed']]));
  await r.unmount(); exposures.length = 0;
  nextTurn = { ...turn, turnId: 't-wm', message: '新水位提示' }; nav(`/papers/${paperId}`);
  await using wm = scoped(await mountComponent(pair('q1')));
  await ask(wm.container, '水位测试');
  await act(async () => { localStorage.setItem(wmKey, '1'); window.dispatchEvent(new Event(wmKey)); });
  await complete(sNew('ready', 't-wm'));
  await vi.waitFor(() => expect(wm.container.textContent).toContain('新水位提示'));
  expect(exposures.some(e => e.phase === 'opened' && e.deletionWatermark === '1')).toBe(true);
});

it('MAN-402 续讲后历史保留可折叠未完成原问与截断片段，撤权立即隐藏且无草稿不编造', async () => {
  mockSessionStream();
  const interrupted: Turn = {
    ...turn, turnId: 't1', action: 'reply_unavailable', message: '', answer: '求斜面加速度',
    interrupted: true, failureKind: 'length', interruptedReply: '先画受力图 $x^2$ 与 $Q',
    writes: [{ id: 'W'.repeat(26), rev: 1, title: '机密笔记回执' }],
    backgroundUnderstanding: { allowed: true, rev: 1, accessEpoch: '1' },
  };
  const resumed: Turn = { ...turn, turnId: 't2', answer: '继续算', message: '最终结论' };
  const session: Session = {
    id: 's-402', currentTurnId: 't2', caseId: 'companion', status: 'ready', turns: [interrupted, resumed],
  };
  const read = vi.spyOn(transport, 'api').mockResolvedValue(session);
  await using view = scoped(await mountComponent(
    <CompanionCorePane mode="page" settings={settings} initial={session} active />,
  ));
  expect(view.container.querySelector('.recovery-guide')).toBeNull();
  const row = view.container.querySelector('li[data-interrupted="true"]')!;
  expect(row.textContent).toContain('求斜面加速度');
  const details = row.querySelector<HTMLDetailsElement>('details.companion-interrupted-history')!;
  expect(details.open).toBe(false);
  expect(row.querySelector('.companion-footnote')).toBeNull();
  await clickElement(details.querySelector('summary')!);
  await vi.waitFor(() => expect(details.querySelectorAll('.katex')).toHaveLength(1));
  expect(details.textContent).toContain('$Q');
  expect(row.textContent).toContain('机密笔记回执');
  read.mockRejectedValueOnce(new Error());
  await act(async () => notifyAccessChange());
  expect(view.container.textContent).not.toMatch(/先画受力图|机密笔记回执/);
  expect(view.container.querySelector('.read-list')).toBeNull();
  const noDraft: Session = {
    ...session, turns: [{ ...interrupted, interruptedReply: undefined }, resumed],
  };
  await using clean = scoped(await mountComponent(
    <CompanionCorePane mode="lens" settings={settings} initial={noDraft} active={false} />,
  ));
  const emptyRow = clean.container.querySelector('li[data-interrupted="true"]')!;
  expect(emptyRow.textContent).toContain('求斜面加速度');
  expect(emptyRow.textContent).toContain('机密笔记回执');
  expect(emptyRow.querySelector('details')).toBeNull();
  await act(async () => notifyAccessChange());
  expect(clean.container.textContent).not.toContain('机密笔记回执');
  expect(clean.container.querySelector('.read-list')).toBeNull();
});

it('MAN-532 课堂首条与后续普通追问按显式身份展示，与互动回执交替无串轮且种子不冒充发问', async () => {
  const { block, pane } = classroomFixture();
  const roomSession: Session = {
    id: 'session', caseId: 'companion', status: 'ready', currentTurnId: 'c3',
    interactionReceipts: [{
      turnId: 'c2', checkId: 'chk-1', promptSummary: '小测', state: 'submitted', answers: ['4'],
    }],
    turns: [
      { ...turn, turnId: 'c1', answer: '第一条手写追问', message: '讲师首答' },
      { ...turn, turnId: 'c2', answer: '第二条互动追问', message: '讲师二答' },
      { ...turn, turnId: 'c3', answer: '第三条普通追问', message: '讲师三答' },
    ],
  };
  vi.spyOn(transport, 'api').mockResolvedValue(roomSession);
  await using view = scoped(await mountComponent(pane(block)));
  await vi.waitFor(() =>
    expect(view.container.querySelectorAll('.companion-drawer-user')).toHaveLength(3),
  );
  const bubbles = [...view.container.querySelectorAll('.companion-drawer-user')].map(n => n.textContent);
  expect(bubbles).toEqual(['第一条手写追问', '第二条互动追问', '第三条普通追问']);
  expect(view.container.querySelectorAll('.mkx-interaction')).toHaveLength(1);
  vi.spyOn(transport, 'api').mockResolvedValue({
    ...roomSession, interactionReceipts: [],
    turns: [
      { ...turn, turnId: 'session', answer: '开课指令', message: '开场讲解' },
      { ...turn, turnId: undefined, answer: '缺标识旧提示', message: '旧缓存回复' },
      { ...turn, turnId: 'c1', answer: '真正追问', message: '讲师答复' },
    ],
  });
  await using opened = scoped(await mountComponent(pane(block)));
  await vi.waitFor(() => expect(opened.container.textContent).toContain('开场讲解'));
  expect(opened.container.textContent).toContain('旧缓存回复');
  expect(opened.container.textContent).not.toContain('缺标识旧提示');
  expect([...opened.container.querySelectorAll('.companion-drawer-user')].map(n => n.textContent))
    .toEqual(['真正追问']);
});

it('MAN-482 随堂草稿刷新恢复、隔离、局部清理、防丢提醒与存储失败兜底', async () => {
  const q1: HandoutBlock = {
    id: 'q1', kind: 'question', title: '位移计算', status: 'unpresented',
    questionRef: { id: 'ref1', rev: 1, source: 'inline' },
    snapshot: { prompt: '求位移', kind: 'short-answer' },
  };
  const q2: HandoutBlock = {
    id: 'q2', kind: 'question', title: '方向判断', status: 'unpresented',
    questionRef: { id: 'ref2', rev: 1, source: 'inline' },
    snapshot: { prompt: '选方向', kind: 'choice', choices: ['A. 向左', 'B. 向右'] },
  };
  const makeRoom = (overrides: Partial<Classroom> = {}, blocks: HandoutBlock[] = [q1, q2]): Classroom => ({
    id: 'ROOM1', sessionId: 'SESS1', topic: '运动学', status: 'active', rev: 1, minutes: 10,
    activeStepId: null, steps: [], handoutDegraded: true,
    handout: { version: 2, rev: 1, preparedByJobId: 'job1', blocks }, ...overrides,
  });
  const submit = vi.spyOn(transport, 'api').mockResolvedValue({});
  const writeCalls = () => submit.mock.calls.filter(([u]) =>
    String(u).includes('/submit') || String(u).includes('/chat'));
  const onUpdate = vi.fn();
  const renderPane = (room: Classroom) => (
    <ClassroomHandoutPane room={room} focusedBlockId={null} onFocusBlock={vi.fn()}
      onRoomUpdated={onUpdate} onArchive={vi.fn(async () => true)} archiving={false} />
  );
  const v1 = await mountComponent(renderPane(makeRoom()));
  await setInputValue(v1.container.querySelector('textarea')!, '24 m 演算');
  await clickElement(v1.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!);
  expect(writeCalls()).toHaveLength(0);
  const reprepare = () => [...v1.container.querySelectorAll<HTMLButtonElement>('button')]
    .find(b => b.textContent?.includes('重新备好讲义'))!;
  expect(reprepare().disabled).toBe(true);
  const leave = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leave);
  expect(leave.defaultPrevented).toBe(true);
  await v1.unmount();

  const polled = makeRoom({ rev: 5 }, [q1, q2]);
  polled.handout!.rev = 4;
  await using v2 = scoped(await mountComponent(renderPane(polled)));
  expect(v2.container.querySelector('textarea')!.value).toBe('24 m 演算');
  expect(v2.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.checked).toBe(true);
  expect(v2.container.querySelectorAll('[data-restored-draft="true"]')).toHaveLength(2);
  expect(writeCalls()).toHaveLength(0);

  submit.mockImplementationOnce(async u => {
    if (String(u).includes('/submit')) throw new transport.ApiError(503);
    return {};
  });
  submit.mockImplementation(async u => {
    if (String(u).includes('/submit')) throw new transport.ApiError(503);
    return {};
  });
  const submitBtns = () => [...v2.container.querySelectorAll<HTMLButtonElement>('button')]
    .filter(b => b.textContent === '提交作答');
  await clickElement(submitBtns()[0]!);
  expect(v2.container.querySelector('textarea')!.value).toBe('24 m 演算');

  const answeredQ1: HandoutBlock = {
    ...q1, status: 'answered', answerState: { answer: '24 m 演算', result: 'correct', submittedAt: '2026-01-01' },
  };
  const nextRoom = makeRoom({ rev: 6 }, [answeredQ1, q2]);
  submit.mockImplementation(async u =>
    (String(u).includes('/submit') ? { classroom: nextRoom, checkId: 'chk' } : {}));
  await clickElement(submitBtns()[0]!);
  await v2.rerender(renderPane(nextRoom));
  expect(v2.container.querySelector('textarea')).toBeNull();
  expect(v2.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.checked).toBe(true);

  await using other = scoped(await mountComponent(renderPane(makeRoom({ id: 'ROOM2', sessionId: 'SESS2' }))));
  expect(other.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.checked).toBe(false);

  const revisedQ2: HandoutBlock = { ...q2, snapshot: { ...q2.snapshot, prompt: '新版题干' } };
  await using revised = scoped(await mountComponent(renderPane(makeRoom({}, [answeredQ1, revisedQ2]))));
  expect(revised.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.checked).toBe(false);
  expect(revised.container.querySelector('[data-restored-draft="true"]')).toBeNull();

  await using archived = scoped(await mountComponent(renderPane(makeRoom({ status: 'archived' }))));
  expect(archived.container.querySelector('textarea')).toBeNull();

  await using authView = scoped(await mountComponent(renderPane(makeRoom())));
  await setInputValue(authView.container.querySelector('textarea')!, '待撤权草稿');
  await act(async () => { window.dispatchEvent(new Event(transport.AUTH_REQUIRED_EVENT)); });
  expect(authView.container.querySelector('textarea')!.value).toBe('');
  expect(sessionStorage.length).toBe(0);

  await setInputValue(authView.container.querySelector('textarea')!, '删除代次前草稿');
  await act(async () => {
    localStorage.setItem('mangekyo:lifecycle-watermark', '2');
    window.dispatchEvent(new Event('mangekyo:lifecycle-watermark'));
  });
  expect(authView.container.querySelector('textarea')!.value).toBe('');
  expect(sessionStorage.length).toBe(0);

  await setInputValue(authView.container.querySelector('textarea')!, '同帧不复活草稿');
  const authRadios = () => authView.container.querySelectorAll<HTMLInputElement>('input[type="radio"]');
  await clickElement(authRadios()[1]!);
  await act(async () => {
    localStorage.setItem('mangekyo:lifecycle-watermark', '3');
    window.dispatchEvent(new Event('mangekyo:lifecycle-watermark'));
    authRadios()[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  expect(authRadios()[0]!.checked).toBe(true);
  expect(authView.container.querySelector('textarea')!.value).toBe('');
  const stored = Array.from({ length: sessionStorage.length }, (_, i) =>
    sessionStorage.getItem(sessionStorage.key(i)!) ?? '').join('');
  expect(stored).not.toContain('同帧不复活草稿');

  vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
  await using failView = scoped(await mountComponent(renderPane(makeRoom())));
  await setInputValue(failView.container.querySelector('textarea')!, '离线暂存失败');
  expect(failView.container.querySelector('.m3-banner[data-tone="amber"]')).toBeTruthy();
  const unload = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
});

it('MAN-579 自动解挂区分 pagehide 与切换会话，流断连不主动取消且不重复发请求', async () => {
  vi.stubGlobal('EventSource', { CLOSED: 2 });
  const session: Session = { id: 's-579', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [turn] };
  const prompt = {
    checkId: 'probe-579', promptMkx: '<InputSlot inputKind="text" label="作答" bindSlot="s"/>',
    fallback: '写答案', slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
  };
  const { stream, emit } = mockSessionStream();
  vi.spyOn(transport, 'api').mockResolvedValue(session);
  const fetchSpy = vi.spyOn(transport, 'apiFetch').mockResolvedValue(new Response('{}'));
  const view1 = await mountComponent(<CompanionCorePane mode="page" settings={settings} initial={session} active />);
  await act(async () => {
    emit('progress', { session, phase: 'checking' }, 't2:1');
    emit('interaction_prompt', { session, phase: 'checking', prompt }, 't2:1');
  });
  await act(async () => { stream.onerror!(new Event('error')); });
  expect(fetchSpy).not.toHaveBeenCalled();
  await act(async () => { window.dispatchEvent(new Event('pagehide')); });
  await view1.unmount();
  await Promise.resolve();
  const abandonCalls = () => fetchSpy.mock.calls.filter(([p]) => String(p).endsWith('/abandon'));
  expect(abandonCalls()).toHaveLength(1);
  expect(JSON.parse(String(abandonCalls()[0]![1]?.body))).toEqual({ turnId: 't2', reason: 'pagehide' });

  fetchSpy.mockClear();
  const s2 = mockSessionStream();
  const view2 = await mountComponent(<CompanionCorePane mode="page" settings={settings} initial={session} active />);
  await act(async () => {
    s2.emit('progress', { session, phase: 'checking' }, 't2:2');
    s2.emit('interaction_prompt', { session, phase: 'checking', prompt }, 't2:2');
  });
  await view2.unmount();
  await Promise.resolve();
  expect(abandonCalls()).toHaveLength(1);
  expect(JSON.parse(String(abandonCalls()[0]![1]?.body))).toEqual({ turnId: 't2', reason: 'switch_session' });
});
