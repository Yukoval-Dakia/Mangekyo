// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue, type MountedHarness } from '../__tests__/dom-harness.ts';
import { notifyAccessChange } from '../deletion-watermark';
import * as transport from '../api.ts';
import type { Session, Settings, Turn } from '../api.ts';
import { providerDisplayName } from './companion-route';
import type { Route } from '../model-route';
import { ClassroomCopilotPane } from '../ClassroomCopilotPane';
import { AppShell, openReferenceWorkslot } from './AppShell';
import { CompanionCorePane } from './DeskLens.tsx';

const provider = {
  protocol: 'openai' as const, model: 'gpt-4o', reasoningEffort: 'low' as const, baseUrl: 'http://127.0.0.1/v1',
  hasKey: true, accountRevision: '00000000-0000-4000-8000-000000000001',
};
const settings: Settings = {
  ...provider, activeProviderId: 'p1', allowSearch: false, hasExaKey: false, mcpServers: [],
  providers: [{ ...provider, id: 'p1', label: '测试' }],
};
const turn: Turn = {
  turnId: 't1', action: 'companion_reply', message: '先看单位。', answer: '不会做', hintRung: 1,
  model: 'm', reads: [], evidenceIds: [], rationale: '',
};
function mount(mode: 'page' | 'lens', turns: Turn[], status: Session['status'] = 'ready') {
  const initial: Session = { id: 'session', currentTurnId: turns.at(-1)!.turnId!, caseId: 'companion', status, turns };
  return mountComponent(<CompanionCorePane mode={mode} settings={settings} initial={initial} active={false} />);
}

const scoped = (view: MountedHarness) => ({ ...view, [Symbol.asyncDispose]: view.unmount });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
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
  vi.stubGlobal('EventSource', { OPEN: 1, CLOSED: 2 });
  const { stream, revoke } = mockSessionStream(1);
  const next = { ...turn, turnId: 't2', message: '独立回复' };
  const session: Session = { id: 's', caseId: 'companion', status: 'ready', currentTurnId: 't2', turns: [turn, next],
    interactionReceipts: [{ turnId: 't1', checkId: 'probe', state: 'submitted', promptSummary: '测验', answers: ['答案'] }] };
  const late = Promise.withResolvers<Session>();
  const denied: Turn = { ...turn, action: 'reply_unavailable', message: '撤回占位' };
  const read = vi.fn().mockResolvedValueOnce(session).mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error())
    .mockRejectedValueOnce(new Error()).mockReturnValueOnce(late.promise)
    .mockRejectedValueOnce(new Error()).mockResolvedValue({ ...session, turns: [denied, next], interactionReceipts: [] });
  const sent = Promise.withResolvers<Session>();
  const api = vi.spyOn(transport, 'api').mockImplementation(url =>
    url.endsWith('/answers') ? sent.promise : url === '/sessions/s' ? read() : Promise.resolve({}));
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const pane = (active: boolean) => <CompanionCorePane mode="page" settings={settings} initial={session} active={active} />;
  await using view = scoped(await mountComponent(pane(true)));
  const rows = () => view.container.querySelectorAll('.chat-thread > li');
  const old = [...rows()[0]!.querySelectorAll('button')];
  const input = view.container.querySelector('textarea')!;
  await setInputValue(input, '草稿');
  const receipt = rows()[0]!.querySelector<HTMLButtonElement>('.mkx-interaction button')!;
  await clickElement(receipt);
  await act(async () => {
    window.dispatchEvent(new Event('pageshow'));
    window.dispatchEvent(new Event('focus'));
  });
  expect(read).toHaveBeenCalledTimes(1);
  expect(receipt.isConnected && receipt.getAttribute('aria-expanded') === 'true').toBe(true);
  await revoke('s', 't1');
  expect(rows()[0]!.textContent).not.toContain(turn.message);
  expect(rows()[1]!.textContent).toContain(next.message);
  await clickElement(view.container.querySelector('.m3-banner-actions button')!);
  expect(rows()[1]!.textContent).toContain(next.message);
  expect(rows()[0]!.textContent).not.toContain(turn.message);
  await view.rerender(pane(false));
  await view.rerender(pane(true));
  expect(rows()[1]!.textContent).toContain(next.message);
  await clickElement(view.container.querySelector('.m3-banner-actions button')!);
  expect(rows()[1]!.textContent).toContain(next.message);
  await act(async () => notifyAccessChange());
  expect(view.container.textContent).not.toContain(turn.message);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await act(async () => late.resolve(session));
  expect(rows()[0]!.textContent).toContain(denied.message);
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  await act(async () => {
    stream.onerror!(new Event('error'));
    for (const state of ['hidden', 'visible'] as const) {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event('visibilitychange'));
    }
  });
  expect(rows()[0]!.textContent).toContain(denied.message);
  expect(rows()[0]!.querySelector('.companion-turn-audio,.companion-half-step,.mkx-interaction')).toBeNull();
  expect(old.every(b => !b.isConnected)).toBe(true);
  await act(async () => old.forEach(b => b.click()));
  expect(write).not.toHaveBeenCalled();
  await clickElement([...rows()[1]!.querySelectorAll('button')].at(-1)!);
  expect(write).toHaveBeenCalledWith(next.message);
  expect(input.value).toBe('草稿');
  expect(read).toHaveBeenCalledTimes(8);
  expect(api.mock.calls.some(([, options]) => options?.method)).toBe(false);
  const copy = [...rows()[1]!.querySelectorAll('button')].at(-1)!;
  await act(async () => input.form!.requestSubmit());
  expect(api.mock.calls.filter(([url]) => url.endsWith('/answers'))).toHaveLength(1);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await act(async () => sent.resolve({ ...session, turns: [denied, next], status: 'pending', currentTurnId: 't3' }));
  expect(read).toHaveBeenCalledTimes(9);
  expect(copy.isConnected).toBe(true);
  await view.rerender(pane(false));
  await act(async () => notifyAccessChange());
  expect(view.container.textContent).not.toContain(next.message);
  expect(read).toHaveBeenCalledTimes(9);
});

it('MAN-406 仅收到当前轮失效帧时，复核返回前即关闭已打开的出处', async () => {
  vi.stubGlobal('EventSource', { OPEN: 1 });
  const { revoke } = mockSessionStream(1);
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
    expect(drawer).toBeTruthy();
    expect(view.container.textContent).toContain(turn.message);
    await revoke(session.id, session.currentTurnId);
    expect(drawer!.isConnected).toBe(false);
    expect(view.container.textContent).not.toContain(turn.message);
  } finally { await view.unmount(); read.resolve(session); }
});

it.each([false, true])('MAN-406 停止生成期间聚焦，只在授权变化时拒绝旧响应，撤权 %s', async revoked => {
  const session: Session = { id: 's', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [turn] };
  mockSessionStream();
  const stop = Promise.withResolvers<{ cancelled: boolean; session: Session }>();
  const read = vi.fn().mockResolvedValue(session);
  vi.spyOn(transport, 'api').mockImplementation(url =>
    url.endsWith('/cancel') ? stop.promise : url === '/sessions/s' ? read() : Promise.resolve({}));
  await using view = scoped(await mountComponent(<CompanionCorePane mode="page" settings={settings} initial={session} />));
  const row = view.container.querySelector('.turn-message')!;
  await clickElement(view.container.querySelector('.m3-btn--danger')!);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  if (revoked) {
    read.mockResolvedValue({ ...session, status: 'failed', interruptedReply: null,
      turns: [{ ...turn, action: 'reply_unavailable', message: '' }] });
    await act(async () => notifyAccessChange());
  }
  const interruptedReply = '未完成的推导';
  await act(async () => stop.resolve({ cancelled: true, session: { ...session, status: 'failed', interruptedReply } }));
  expect(row.isConnected).toBe(!revoked);
  expect(view.container.textContent?.includes(interruptedReply)).toBe(!revoked);
  expect(read).toHaveBeenCalledTimes(revoked ? 3 : 1);
});

it.each(['failed', 'unconfirmed', 'transport', 'workspace', 'model'] as const)('MAN-377 %s 只根据确认分类恢复', async failureKind => {
  const initial: Session = { id: 'session', currentTurnId: 't2', caseId: 'companion', turns: [turn], pendingAnswer: '保留的问题',
    status: failureKind === 'unconfirmed' ? 'unknown' : 'failed', failureKind, error: failureKind === 'failed' ? '' : '权限 超时 private-key' };
  const api = vi.spyOn(transport, 'api').mockResolvedValue({ ...initial, status: 'ready', currentTurnId: 't3', turns: [turn] });
  await using view = scoped(await mountComponent(<CompanionCorePane mode="page" settings={settings} initial={initial} active={false} />));
  const guide = view.container.querySelector('.recovery-guide')!;
  expect(view.container.textContent).toContain('保留的问题');
  expect(guide.textContent).not.toMatch(/超时|private-key/);
  expect(guide.querySelector('a')?.getAttribute('href')).toBe(failureKind === 'workspace' ? '/me?section=privacy'
    : failureKind === 'model' ? '/me?section=models' : undefined);
  expect(api).not.toHaveBeenCalled();
  if (failureKind === 'transport') {
    await clickElement(guide.querySelector('button')!);
    expect(api).toHaveBeenCalledWith('/sessions/session/answers', expect.objectContaining({ body: expect.objectContaining({ answer: '保留的问题' }) }));
    expect(view.container.querySelector('.recovery-guide')).toBeNull();
  }
});

it.each(['$Q', '$$Q', '\\(Q'] as const)('MAN-377 断流和截断保留正文及未闭合尾部 %s', async tail => {
  vi.stubGlobal('EventSource', { CLOSED: 2 });
  const session: Session = { id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [], pendingAnswer: '原题' };
  const { stream, emit, complete } = mockSessionStream();
  const api = vi.spyOn(transport, 'api').mockResolvedValue(session);
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const view = await mountComponent(<CompanionCorePane mode="lens" settings={settings} initial={session} active />);
  const text = '先看 $x^2$，然后 ' + tail;
  try {
    await act(async () => {
      emit('delta', { turnId: 't2', seq: 0, delta: text });
      stream.onerror!(new Event('error'));
    });
    expect(view.container.textContent).toContain('连接中断');
    await act(async () => { window.dispatchEvent(new Event('pageshow')); });
    const failed: Session = { ...session, status: 'failed', failureKind: 'length', interruptedReply: text };
    api.mockResolvedValue(failed);
    await complete(failed);
    expect(view.container.textContent).not.toMatch(/连接中断|工作区权限/);
    expect(view.container.textContent?.match(/长度上限/g)).toHaveLength(2);
    await vi.waitFor(() => expect(view.container.querySelectorAll('.katex')).toHaveLength(1));
    expect(view.container.querySelector('.turn-message')?.lastElementChild?.textContent).toBe(tail);
    const partialCopy = [...view.container.querySelectorAll('button')].find(b => b.textContent === '复制已生成')!;
    await clickElement(partialCopy);
    expect(write).toHaveBeenCalledWith(text);
    const reopened = await mountComponent(<CompanionCorePane mode="page" settings={settings} initial={failed} active={false} />);
    try {
      expect(reopened.container.textContent).toContain(tail);
      expect(reopened.container.textContent).toContain('复制已生成');
    } finally { await reopened.unmount(); }
    const partial = view.container.querySelector('.turn-message')!;
    api.mockRejectedValueOnce(new Error());
    await act(async () => notifyAccessChange());
    expect(partial.isConnected || partialCopy.isConnected).toBe(false);
    partialCopy.click();
    expect(write).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).not.toContain(tail);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(view.container.textContent).toContain(tail);
    const withdrawn = { ...failed, interruptedReply: null };
    api.mockResolvedValue(withdrawn);
    await complete(withdrawn);
    expect(view.container.textContent).not.toContain('复制已生成');
    expect(view.container.textContent).not.toContain(tail);
  } finally { await view.unmount(); }
});

it.each(['page', 'lens'] as const)('%s 只有最新受限回复可推进，点击只填草稿，不自动发送', async mode => {
  const api = vi.spyOn(transport, 'api').mockResolvedValue({});
  await using view = scoped(await mount(mode, [turn]));
  const buttons = view.container.querySelectorAll<HTMLButtonElement>('.companion-half-step');
  expect(buttons).toHaveLength(1);
  expect(buttons[0]?.textContent).toBe('再多给半步');
  expect(view.container.querySelector('input[type=range], [role=slider]')).toBeNull();
  expect(view.container.textContent).not.toMatch(/回复长度|严厉度/);
  await clickElement(buttons[0]!);
  const input = view.container.querySelector('textarea')!;
  expect(input.value).toBe('再多给半步');
  expect(document.activeElement).toBe(input);
  expect(api).not.toHaveBeenCalled();
  await setInputValue(input, '我的草稿');
  expect(view.container.querySelector('.companion-half-step')).toBeNull();
});

it.each(['page', 'lens'] as const)('MAN-299 %s 追问用 MKX 作答，跳过不伪造聊天消息', async mode => {
  const session: Session = { id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [turn] };
  const { emit, complete } = mockSessionStream();
  const api = vi.spyOn(transport, 'api').mockResolvedValue(session);
  const requests = vi.spyOn(transport, 'apiFetch').mockResolvedValue(new Response('{}'));
  const post = vi.spyOn(transport, 'apiPost').mockResolvedValue({});
  const prompt = {
    checkId: 'probe', promptMkx: '<InputSlot inputKind="text" label="你的判断" bindSlot="s"/>', fallback: '速度减半会怎样？',
    slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }], skippable: mode === 'page',
  };
  localStorage.setItem('mangekyo:visual-mode', mode === 'page' ? 'simple' : 'rich');
  await using view = scoped(await mountComponent(<CompanionCorePane mode={mode} settings={settings} initial={session} active />));
  await act(async () => {
    emit('delta', { turnId: 't2', seq: 0, delta: '先想一下。' });
    for (const name of ['progress', 'interaction_prompt']) {
      emit(name, { session, phase: 'checking', ...(name === 'interaction_prompt' && { prompt }) }, 't2:1');
    }
  });
  const block = view.container.querySelector('.mkx[data-capture="prompt"]');
  expect(block).toBeTruthy();
  expect(view.container.querySelector<HTMLTextAreaElement>('textarea:not(.mkx textarea)')?.disabled).toBe(false);
  const buttons = [...view.container.querySelectorAll<HTMLButtonElement>('.mkx-interaction button')];
  const skip = buttons.find(b => b.textContent === '跳过');
  if (mode === 'page') {
    expect(block?.querySelector('.mkx-fallback')?.textContent).toContain(prompt.fallback);
    await clickElement(skip!);
    expect(post).toHaveBeenCalledWith('/interactions/probe/respond', { skipped: true });
  } else {
    expect(skip).toBeUndefined();
    await setInputValue(block!.querySelector<HTMLInputElement>('[aria-label="你的判断"]')!, '时间翻倍');
    await clickElement(buttons.find(b => b.textContent === '提交回答')!);
    expect(post).toHaveBeenCalledWith('/interactions/probe/respond', {
      answers: [{ slotId: 's', path: '', value: { kind: 'text', value: '时间翻倍' } }],
    });
  }
  expect(api.mock.calls.filter(([url]) => url.endsWith('/answers'))).toHaveLength(0);
  const state = mode === 'page' ? 'skipped' : 'submitted';
  const receipt = () => view.container.querySelector(`.mkx-interaction[data-state="${state}"]`);
  expect(receipt()?.textContent).toContain(mode === 'page' ? '已跳过' : '已提交');
  expect(receipt()?.textContent).not.toMatch(/提交回答/);
  expect(receipt()?.querySelector('.mkx-interaction-actions, .mkx')).toBeNull();
  if (mode === 'lens') {
    await clickElement(receipt()!.querySelector('button')!);
    expect(receipt()?.querySelector('input')?.value).toBe('时间翻倍');
    expect(receipt()?.querySelector('input')?.disabled).toBe(true);
  }
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
  });
  expect(requests.mock.calls.some(([path]) => String(path).endsWith('/abandon'))).toBe(false);
  await act(async () => {
    emit('delta', { turnId: 't2', seq: 0, delta: '续跑结论' });
    await new Promise(resolve => setTimeout(resolve, 25));
  });
  const label = mode === 'page' ? '已跳过' : '已提交';
  expect(view.container.textContent).toContain('续跑结论');
  expect(view.container.textContent!.indexOf(label)).toBeLessThan(view.container.textContent!.indexOf('续跑结论'));
  const ready: Session = { ...session, status: 'ready', turns: [turn, { ...turn, turnId: 't2', answer: '再讲讲', message: '最后结论' }],
    interactionReceipts: [{ turnId: 't2', checkId: prompt.checkId, state, promptSummary: prompt.fallback,
      answers: state === 'submitted' ? ['时间翻倍'] : [] }] };
  api.mockResolvedValue(ready);
  await complete(ready);
  const text = receipt()?.closest('li')?.textContent;
  expect(view.container.querySelectorAll('.mkx-interaction')).toHaveLength(1);
  expect(text).toContain('最后结论');
  expect(text!.indexOf('再讲讲')).toBeLessThan(text!.indexOf(label));
  expect(text!.indexOf(label)).toBeLessThan(text!.indexOf('最后结论'));
  if (mode === 'lens') {
    const next = { ...ready, currentTurnId: 't3', status: 'pending' };
    await act(async () => {
      for (const type of ['progress', 'interaction_prompt']) {
        emit(type, { session: next, prompt: { ...prompt, checkId: 'next' } }, 't3:1');
      }
    });
    const draft = view.container.querySelector<HTMLInputElement>('[data-state="pending"] .mkx input')!;
    await setInputValue(draft, '新想法');
    const scroll = vi.spyOn(window, 'scrollTo');
    await clickElement(receipt()!.querySelector('button')!);
    expect(view.container.querySelector('[data-state="pending"] .mkx input')).toBe(draft);
    expect(draft.value).toBe('新想法');
    expect(scroll).not.toHaveBeenCalled();
  }
  const focus = { label: '教材选段', textbookAsk: {
    kind: 'text_ask' as const, pageId: 'page', blockId: 'block', rev: 1, accessEpoch: '0',
  } };
  const reopened = <CompanionCorePane mode={mode} settings={settings} initial={ready} active={false}
    activeFocus={mode === 'lens' ? focus : undefined} />;
  for (const away of [<div />, <CompanionCorePane key="other" mode={mode} settings={settings} active={false} />]) {
    await view.rerender(away);
    expect(receipt()).toBeNull();
    await view.rerender(reopened);
    expect(view.container.querySelectorAll('.mkx-interaction')).toHaveLength(1);
    expect(receipt()?.closest('li')?.textContent).toBe(text);
    expect(receipt()?.querySelector('.mkx, input, .mkx-interaction-actions, [aria-expanded=true]')).toBeNull();
    if (state === 'submitted') {
      await clickElement(receipt()!.querySelector('button')!);
      expect(receipt()?.textContent).toContain('时间翻倍');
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
  const display = (label: string) => providerDisplayName({ ...settings, providers: [{ ...settings.providers[0]!, label }] }, route);
  expect(display('OpenRouter · anthropic/claude-sonnet')).toBe('OpenRouter · anthropic/claude-sonnet');
  expect(display('DeepSeek · auto-deepseek')).toBe('DeepSeek · auto-deepseek');
  expect(display('auto/group/flash')).toBe('api.openai.example · flash');
});

it('MAN-363 随堂讲师在回执晚于续讲时仍按轮次留存，切换会话后清空', async () => {
  const { emit, complete } = mockSessionStream();
  const first = { turnId: 't1', checkId: 'first', promptSummary: '猜一猜', state: 'submitted',
    answers: ['已选：否、向右', '排序：读题 → 写式', '已选 1 项'] };
  const session = { id: 'first', currentTurnId: 't1', status: 'pending', turns: [], interactionReceipts: [first] };
  const api = vi.spyOn(transport, 'api').mockResolvedValue(session);
  let resolve!: () => void;
  vi.spyOn(transport, 'apiPost').mockReturnValue(new Promise<void>(done => { resolve = done; }));
  const pane = (sessionId: string) => <ClassroomCopilotPane focusedBlock={null} onClearFocus={vi.fn()} onHandoutUpdated={vi.fn()}
    room={{ id: 'room', rev: 1, topic: '力学', minutes: 5, steps: [], activeStepId: null, sessionId, status: 'active' }} />;
  await using view = scoped(await mountComponent(pane('first')));
  const prompt = { checkId: 'p', skippable: true, fallback: '猜一猜', promptMkx: '<InputSlot inputKind="text" bindSlot="s"/>',
    slots: [{ slotId: 's', fields: [{ path: '', kind: 'text' }] }] };
  const show = (checkId: string) => act(async () => {
    for (const type of ['progress', 'interaction_prompt']) {
      emit(type, { session, prompt: { ...prompt, checkId }, phase: 'checking' });
    }
  });
  await show(first.checkId);
  expect(view.container.querySelector('.mkx-interaction-actions')).toBeNull();
  await show(prompt.checkId);
  expect(view.container.querySelectorAll('.mkx-interaction')).toHaveLength(2);
  await clickElement(view.container.querySelector('.mkx-interaction-actions button')!);
  const ready = { ...session, status: 'ready', turns: [turn], interactionReceipts: [
    first,
    { turnId: 't1', checkId: 'p', promptSummary: prompt.fallback, state: 'skipped', answers: [] },
  ] };
  api.mockResolvedValue(ready);
  await complete(ready);
  await act(async () => resolve());
  expect(view.container.querySelector('[data-state="skipped"]')?.closest('li')?.textContent).toContain(turn.message);
  await view.rerender(pane('second'));
  expect(view.container.querySelector('.mkx-interaction')).toBeNull();
  await view.rerender(pane('first'));
  const cards = [...view.container.querySelectorAll<HTMLElement>('.mkx-interaction')];
  expect(cards.map(card => card.dataset.state)).toEqual(['submitted', 'skipped']);
  await clickElement(cards[0]!.querySelector('button')!);
  expect(cards[0]!.textContent).toContain(first.answers.join('\n'));
  expect(view.container.querySelector('.mkx-interaction-actions, .mkx-interaction input')).toBeNull();
  expect(transport.apiPost).toHaveBeenCalledTimes(1);
  const text = cards[0]!.closest('li')!.textContent!;
  expect(text.indexOf(turn.answer!)).toBeLessThan(text.indexOf(prompt.fallback));
  expect(text.lastIndexOf(prompt.fallback)).toBeLessThan(text.indexOf(turn.message));
});

it('MAN-481 本人追问与提示分开，换段后迟到的失败只留在原段', async () => {
  mockSessionStream();
  const late = Promise.withResolvers<never>();
  const api = vi.spyOn(transport, 'api').mockImplementation(url =>
    url.endsWith('/chat') ? late.promise : Promise.resolve({ id: 's', status: 'ready', turns: [] }));
  const blocks = ['a', 'b'].map(id => ({ id, kind: 'explanation', title: id, status: 'presented', markdown: id } as const));
  const room = { id: 'r', sessionId: 's', topic: 't', status: 'active' as const, rev: 1, minutes: 5, activeStepId: null,
    steps: [], handout: { version: 2 as const, rev: 1, blocks } };
  const pane = (index: number, prefillPrompt?: string) => <ClassroomCopilotPane room={room} focusedBlock={blocks[index] ?? null}
    prefillPrompt={prefillPrompt} onClearFocus={vi.fn()} onHandoutUpdated={vi.fn()} />;
  await using view = scoped(await mountComponent(pane(1)));
  const input = view.container.querySelector('textarea')!;
  const click = (selector: string) => clickElement(view.container.querySelector(selector)!);
  const original = 'QA-481', cited = 'blk-B 24 m';
  await setInputValue(input, original);
  await click('.classroom-quick button');
  await view.rerender(pane(1, cited));
  expect(input.value).toBe(original);
  await click('button[type=submit]');
  expect(api).toHaveBeenCalledWith('/classrooms/r/chat', expect.objectContaining({
    body: expect.objectContaining({ blockId: 'b', message: expect.stringContaining(cited + '\n\n' + original) }),
  }));
  await view.rerender(pane(0));
  expect(input.value).toBe('');
  await setInputValue(input, 'A');
  await act(async () => late.reject(new transport.ApiError(503)));
  expect(input.value).toBe('A');
  expect(view.container.querySelector('blockquote')).toBeNull();
  await view.rerender(pane(-1));
  expect(input.value).toBe('');
  await view.rerender(pane(1));
  expect(view.container.querySelector('blockquote')?.textContent).toBe(cited);
  await click('.classroom-copilot-quote button');
  expect(input.value).toBe(original);
});
