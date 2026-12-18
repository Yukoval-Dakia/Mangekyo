// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped, setInputValue } from '../__tests__/dom-harness.ts';
import { notifyAccessChange } from '../deletion-watermark';
import * as transport from '../api.ts';
import type { Session, Settings, Turn } from '../api.ts';
import { AppShell, openReferenceWorkslot } from './AppShell';
import { CompanionCorePane } from './DeskLens.tsx';
import { resolveTurnCitations } from './inline-citations';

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

it.each(['page', 'lens'] as const)('MAN-429 %s 只给本轮实际引用编号，同名异源可分别打开', async mode => {
  const a = 'A'.repeat(26), b = 'B'.repeat(26), raw = 'C'.repeat(26), prior = 'D'.repeat(26), missing = 'E'.repeat(26);
  const material = { id: a, title: '同名笔记', type: 'activity.textMaterial', rev: 1, epoch: '1' };
  const basis = [material, { ...material, id: b }, { ...material, id: raw, type: 'activity.intakeDocument', materialId: a },
    { ...material, id: prior, title: '仅供参考' }];
  const cite = (id: string) => '[[cite:' + id + ']]';
  const first = { ...turn, workspaceBasis: basis, message: [missing, raw, a, b, b].map(cite).join(' ') };
  const second = { ...turn, workspaceBasis: basis, turnId: 't2', message: '新话题 ' + cite(missing) };
  await using view = scoped(await mount(mode, [first, second]));
  const [current, next] = view.container.querySelectorAll('.companion-footnote');
  expect(next!.querySelectorAll('.companion-footnote-entry')).toHaveLength(0);
  const chips = current!.querySelectorAll('.companion-footnote-entry button');
  expect(chips).toHaveLength(2);
  for (const [i, id] of [a, b].entries()) {
    await clickElement(chips[i]!);
    const tabs = current!.querySelectorAll('.companion-footnote-tabs button');
    expect(tabs).toHaveLength(2);
    expect(tabs[i]!.textContent).toBe(chips[i]!.textContent);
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
  const revoke = (sessionId: string, turnId: Session['currentTurnId']) => act(async () => {
    emit('mount-permissions', { sessionId, authorizedMountIds: [], unavailableTurnIds: [turnId] });
  });
  return { emit, revoke };
}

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

it.each(['page', 'lens'] as const)('MAN-299 %s 追问用 MKX 作答，跳过不伪造聊天消息', async mode => {
  const session: Session = { id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [turn] };
  const { emit } = mockSessionStream();
  const api = vi.spyOn(transport, 'api').mockResolvedValue(session);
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
  expect(receipt()?.querySelector('.mkx-interaction-actions, .mkx')).toBeNull();
  if (mode === 'lens') {
    await clickElement(receipt()!.querySelector('button')!);
    expect(receipt()?.querySelector('input')?.value).toBe('时间翻倍');
    expect(receipt()?.querySelector('input')?.disabled).toBe(true);
  }
  expect(post).toHaveBeenCalledTimes(1);
});
