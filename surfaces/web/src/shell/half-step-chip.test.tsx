// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import type { Session, Settings, Turn } from '../api.ts';
import { FacultyDeskCard } from '../me-v2/FacultyDeskCard.tsx';
import { dismissUndoToast, UndoToastHost } from '../ui/UndoToast.tsx';
import { CompanionCorePane } from './DeskLens.tsx';

const paperId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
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
const { hintRung: _legacy, ...reply } = turn;
function mount(mode: 'page' | 'lens', turns: Turn[], status: Session['status'] = 'ready') {
  const initial: Session = { id: 'session', currentTurnId: turns.at(-1)!.turnId!, caseId: 'companion', status, turns };
  return mountComponent(<CompanionCorePane mode={mode} settings={settings} initial={initial} active={false} />);
}

afterEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
  document.querySelector('[data-wbv2-question-id]')?.remove();
  localStorage.clear();
});

it.each(['page', 'lens'] as const)('%s 只有最新受限回复可推进，点击只填草稿，不自动发送', async mode => {
  const api = vi.spyOn(transport, 'api').mockResolvedValue({});
  const view = await mount(mode, [turn]);
  try {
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
  } finally { await view.unmount(); }
});

it.each([1, 2, 3] as const)('试卷上第 %s 阶提示实际展示时即记录发送时绑定题项，切题再点推进不污染新题', async hintRung => {
  history.replaceState(null, '', `/papers/${paperId}`);
  const question = document.createElement('article');
  Object.assign(question.dataset, { wbv2QuestionId: 'q7', wbv2PaperRev: '5', wbv2PaperId: paperId });
  document.body.append(question);
  const replySession: Session = {
    id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'ready',
    turns: [turn, { ...turn, turnId: 't2', hintRung }],
  };
  let resolveSend!: (session: Session) => void;
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(
    { addEventListener() {}, removeEventListener() {}, close() {} } as unknown as EventSource,
  );
  const api = vi.spyOn(transport, 'api').mockImplementation((async (path: string) => {
    if (path === '/sessions/session/answers') return new Promise<Session>(resolve => { resolveSend = resolve; });
    if (path === `/papers/${paperId}/help-exposure`) return { recorded: true };
    return replySession;
  }) as typeof transport.api);
  const initial: Session = { id: 'session', currentTurnId: 't1', caseId: 'companion', status: 'ready', turns: [turn] };
  const view = await mountComponent(<CompanionCorePane mode="lens" settings={settings} initial={initial} active={true} />);
  try {
    expect(api.mock.calls.filter(([p]) => p.endsWith('/help-exposure'))).toHaveLength(0);
    const input = view.container.querySelector('textarea')!;
    await setInputValue(input, hintRung === 1 ? '这题卡住了' : hintRung === 2 ? '再多给半步' : '展开讲透');
    const submitBtn = view.container.querySelector<HTMLButtonElement>('button[type=submit]')!;
    await clickElement(submitBtn);
    question.dataset.wbv2QuestionId = 'q8';
    await act(async () => {
      resolveSend(replySession);
      await Promise.resolve();
      await Promise.resolve();
    });
    const level = hintRung === 1 ? 'hint_l1' : hintRung === 2 ? 'hint_l2' : 'solution';
    const exposures = api.mock.calls.filter(([p]) => p === `/papers/${paperId}/help-exposure`);
    expect(exposures).toHaveLength(1);
    expect(exposures[0]).toEqual([`/papers/${paperId}/help-exposure`, {
      method: 'POST', body: { paperRev: 5, itemId: 'q7', level, companionPrompt: true },
    }]);
    const chips = view.container.querySelectorAll<HTMLButtonElement>('.companion-half-step');
    if (hintRung === 3) {
      expect(chips).toHaveLength(0);
    } else {
      expect(chips).toHaveLength(1);
      await clickElement(chips[0]!);
      expect(view.container.querySelector('textarea')?.value).toBe(hintRung === 1 ? '再多给半步' : '展开讲透');
      expect(api.mock.calls.filter(([p]) => p.endsWith('/help-exposure'))).toHaveLength(1);
    }
  } finally { await view.unmount(); }
});

it('讲透、静默、危机、空回复和待机中的轮次不提供推进', async () => {
  const { hintRung: _, ...quiet } = turn;
  for (const last of [quiet, { ...turn, hintRung: 3 as const }, { ...turn, carePause: { triggered: true } }, { ...turn, message: '' }]) {
    const view = await mount('page', [turn, { ...last, turnId: 't2' }]);
    try { expect(view.container.querySelector('.companion-half-step')).toBeNull(); }
    finally { await view.unmount(); }
  }
  const pending = await mount('lens', [turn], 'pending');
  try { expect(pending.container.querySelector('.companion-half-step')).toBeNull(); }
  finally { await pending.unmount(); }
});

it('草稿提问切题后再发送，按草稿捕获的原题项记录提示曝光而非当前题目', async () => {
  history.replaceState(null, '', `/papers/${paperId}`);
  const question = document.createElement('article');
  Object.assign(question.dataset, { wbv2QuestionId: 'q8', wbv2PaperRev: '5', wbv2PaperId: paperId });
  document.body.append(question);
  const replySession: Session = {
    id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'ready',
    turns: [turn, { ...reply, turnId: 't2' }],
  };
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(
    { addEventListener() {}, removeEventListener() {}, close() {} } as unknown as EventSource,
  );
  const api = vi.spyOn(transport, 'api').mockImplementation((async (path: string) => {
    if (path === `/papers/${paperId}/help-exposure`) return { recorded: true };
    return replySession;
  }) as typeof transport.api);
  const scratchAsk = {
    id: 'sc1', cropMode: 'lasso' as const, strokeCount: 4, mimeType: 'image/png' as const, persisted: false as const,
    imageDataUrl: 'data:image/png;base64,AA==', bounds: { x: 0, y: 0, width: 100, height: 80 },
    userBubble: '看下这一步', context: { route: `/papers/${paperId}`, title: '第 1 题', paperId, questionId: 'q7' },
  };
  const initial: Session = { id: 'session', currentTurnId: 't1', caseId: 'companion', status: 'ready', turns: [turn] };
  const view = await mountComponent(
    <CompanionCorePane mode="lens" settings={settings} initial={initial} scratchAsk={scratchAsk} active={true} />,
  );
  try {
    const submitBtn = view.container.querySelector<HTMLButtonElement>('button[type=submit]')!;
    await clickElement(submitBtn);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const exposures = api.mock.calls.filter(([p]) => p === `/papers/${paperId}/help-exposure`);
    expect(exposures).toHaveLength(1);
    expect(exposures[0]).toEqual([`/papers/${paperId}/help-exposure`, {
      method: 'POST', body: { paperRev: 5, itemId: 'q7', level: 'hint_l1', companionPrompt: true },
    }]);
  } finally { await view.unmount(); }
});

it('普通题目引用切题后再发送，按被引用题项记录提示曝光而非当前题目', async () => {
  history.replaceState(null, '', `/papers/${paperId}`);
  const question = document.createElement('article');
  Object.assign(question.dataset, { wbv2QuestionId: 'q8', wbv2PaperRev: '5', wbv2PaperId: paperId });
  document.body.append(question);
  const replySession: Session = {
    id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'ready',
    turns: [turn, { ...reply, turnId: 't2' }],
  };
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(
    { addEventListener() {}, removeEventListener() {}, close() {} } as unknown as EventSource,
  );
  const api = vi.spyOn(transport, 'api').mockImplementation((async (path: string) => {
    if (path === `/papers/${paperId}/help-exposure`) return { recorded: true };
    return replySession;
  }) as typeof transport.api);
  const initial: Session = { id: 'session', currentTurnId: 't1', caseId: 'companion', status: 'ready', turns: [turn] };
  const view = await mountComponent(
    <CompanionCorePane mode="lens" settings={settings} initial={initial} active={true}
      quote="【引用学习项：第 1 题】求速度" quoteHintItem={{ paperId, itemId: 'q7' }} />,
  );
  try {
    const input = view.container.querySelector('textarea')!;
    await setInputValue(input, '这题怎么做');
    const submitBtn = view.container.querySelector<HTMLButtonElement>('button[type=submit]')!;
    await clickElement(submitBtn);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const exposures = api.mock.calls.filter(([p]) => p === `/papers/${paperId}/help-exposure`);
    expect(exposures).toHaveLength(1);
    expect(exposures[0]).toEqual([`/papers/${paperId}/help-exposure`, {
      method: 'POST', body: { paperRev: 5, itemId: 'q7', level: 'hint_l1', companionPrompt: true },
    }]);
  } finally { await view.unmount(); }
});

it('MAN-301 试卷页直接输入求助且回复无旧 hintRung 时仍记录当前题项的帮助曝光', async () => {
  history.replaceState(null, '', `/papers/${paperId}`);
  const question = document.createElement('article');
  Object.assign(question.dataset, { wbv2QuestionId: 'q7', wbv2PaperRev: '5', wbv2PaperId: paperId });
  document.body.append(question);
  const replySession: Session = {
    id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'ready',
    turns: [turn, { ...reply, turnId: 't2' }],
  };
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(
    { addEventListener() {}, removeEventListener() {}, close() {} } as unknown as EventSource,
  );
  const api = vi.spyOn(transport, 'api').mockImplementation((async (path: string) => {
    if (path === `/papers/${paperId}/help-exposure`) return { recorded: true };
    return replySession;
  }) as typeof transport.api);
  const initial: Session = { id: 'session', currentTurnId: 't1', caseId: 'companion', status: 'ready', turns: [turn] };
  const view = await mountComponent(<CompanionCorePane mode="lens" settings={settings} initial={initial} active={true} />);
  try {
    await setInputValue(view.container.querySelector('textarea')!, '给我提示');
    await clickElement(view.container.querySelector<HTMLButtonElement>('button[type=submit]')!);
    question.dataset.wbv2QuestionId = 'q8';
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const exposures = api.mock.calls.filter(([p]) => p === `/papers/${paperId}/help-exposure`);
    expect(exposures).toHaveLength(1);
    expect(exposures[0]).toEqual([`/papers/${paperId}/help-exposure`, {
      method: 'POST', body: { paperRev: 5, itemId: 'q7', level: 'hint_l1', companionPrompt: true },
    }]);
  } finally { await view.unmount(); }
});

it.each(['page', 'lens'] as const)('MAN-299 %s 追问用 MKX 作答，跳过不伪造聊天消息', async mode => {
  const session: Session = { id: 'session', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [turn] };
  const stream = Object.assign(new EventTarget(), { close() {} });
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(stream as unknown as EventSource);
  const api = vi.spyOn(transport, 'api').mockResolvedValue(session);
  vi.spyOn(transport, 'apiFetch').mockResolvedValue(new Response('{}'));
  const post = vi.spyOn(transport, 'apiPost').mockResolvedValue({});
  const prompt = {
    checkId: 'probe', promptMkx: '<InputSlot inputKind="text" label="你的判断" bindSlot="s"/>', fallback: '速度减半会怎样？',
    slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }], skippable: mode === 'page',
  };
  localStorage.setItem('mangekyo:visual-mode', mode === 'page' ? 'simple' : 'rich');
  const view = await mountComponent(<CompanionCorePane mode={mode} settings={settings} initial={session} active />);
  try {
    await act(async () => {
      stream.dispatchEvent(new MessageEvent('delta', { data: JSON.stringify({ turnId: 't2', seq: 0, delta: '先想一下。' }) }));
      for (const name of ['progress', 'interaction_prompt']) stream.dispatchEvent(new MessageEvent(name, {
        lastEventId: 't2:1', data: JSON.stringify({ session, phase: 'checking', ...(name === 'interaction_prompt' && { prompt }) }),
      }));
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
    expect(view.container.querySelector('.mkx-interaction')).toBeNull();
    await act(async () => {
      stream.dispatchEvent(new MessageEvent('delta', { data: JSON.stringify({ turnId: 't2', seq: 0, delta: '续跑结论' }) }));
      await new Promise(resolve => setTimeout(resolve, 25));
    });
    expect(view.container.textContent).toContain('续跑结论');
  } finally { await view.unmount(); }
});

const draftTurn = (): Turn => ({
  ...turn, standingDirectiveDraft: {
    draftId: 'draft-1', text: '今后受力分析出错时，后台帮你复核符号。', expiresAtMs: Date.now() + 86_400_000,
    match: { kind: 'concept_mistake', domain: '受力分析' },
  },
});

it.each(['page', 'lens'] as const)('MAN-245 %s 回复尾只用两行展示条件与选择，确认后可以撤回', async mode => {
  const api = vi.spyOn(transport, 'api').mockResolvedValue({ undo_token: 'receipt' });
  const toast = await mountComponent(<UndoToastHost />);
  const view = await mount(mode, [draftTurn()]);
  try {
    const cards = view.container.querySelectorAll('.standing-directive-card');
    expect(cards).toHaveLength(1);
    const body = cards[0]!.querySelector('.m3-banner-body')!;
    expect(body.children).toHaveLength(2);
    expect(body.children[0]?.textContent).toMatch(/长期嘱托草案.*受力分析/);
    expect(body.querySelector('select, form, input, textarea')).toBeNull();
    const choices = body.children[1]!.querySelectorAll('button');
    expect([...choices].map(item => item.textContent)).toEqual(['生效这条嘱托', '只当这轮聊聊']);
    expect(api).not.toHaveBeenCalled();
    await clickElement(choices[0]!);
    expect(api).toHaveBeenCalledWith('/research/standing-directives', { method: 'POST', body: {
      action: 'create', draftId: 'draft-1', sessionId: 'session', turnId: 't1', requestId: expect.any(String),
    } });
    expect(view.container.querySelector('.standing-directive-card')).toBeNull();
    expect(toast.container.textContent).toContain('长期嘱托已生效');
    await clickElement(toast.container.querySelector<HTMLButtonElement>('.m3-toast-undo')!);
    expect(api).toHaveBeenLastCalledWith('/research/standing-directives', { method: 'POST', body: {
      action: 'undo', undo_token: 'receipt', requestId: expect.any(String),
    } });
    expect(toast.container.textContent).toContain('已撤回');
  } finally { await view.unmount(); await toast.unmount(); dismissUndoToast(); }
});

it.each(['dismiss', 'expire'])('MAN-245 只聊本轮或等满 24 小时静默消散，绝不创建嘱托（%s）', async action => {
  vi.useFakeTimers();
  const api = vi.spyOn(transport, 'api').mockResolvedValue({});
  const view = await mount('lens', [draftTurn()]);
  const card = () => view.container.querySelector('.standing-directive-card');
  try {
    expect(card()).not.toBeNull();
    if (action === 'dismiss') {
      await clickElement(card()!.querySelectorAll('button')[1]!);
      expect(api).toHaveBeenCalledTimes(1);
      expect(api).toHaveBeenCalledWith('/research/standing-directives', expect.objectContaining({
        body: expect.objectContaining({ action: 'dismiss', draftId: 'draft-1' }),
      }));
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(86_399_999); });
      expect(card()).not.toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(api).not.toHaveBeenCalled();
    }
    expect(card()).toBeNull();
  } finally { await view.unmount(); vi.useRealTimers(); }
});

it('MAN-245 工作台随侧栏确认、暂停、停用与撤回刷新，使用服务端触发次数和版本', async () => {
  let state = '';
  let rev = 0;
  const path = '/research/standing-directives';
  const actions: string[] = [];
  vi.spyOn(transport, 'api').mockImplementation(async (url, options) => {
    if (url !== path) return {};
    if (options?.method === 'POST') {
      const { action, expectedRev } = options.body as { action: string; expectedRev?: number };
      if (action === 'pause' || action === 'cancel') expect(expectedRev).toBe(rev);
      actions.push(action);
      state = action === 'cancel' ? '' : action === 'pause' || action === 'undo' ? 'paused' : 'active';
      rev++;
      return { undo_token: 'receipt' };
    }
    return state ? [{ id: 'm', rev, directive: { text: '复核受力分析', status: state, fireCount: 3 } }] : [];
  });
  const desk = await mountComponent(<><FacultyDeskCard /><UndoToastHost /></>);
  const lens = await mount('lens', [draftTurn()]);
  const click = async (label: string) =>
    clickElement([...desk.container.querySelectorAll('button')].find(button => button.textContent === label)!);
  try {
    expect(desk.container.textContent).toContain('暂无长期嘱托');
    await clickElement(lens.container.querySelector<HTMLButtonElement>('.standing-directive-actions button')!);
    expect(desk.container.textContent).toContain('生效中 · 已触发 3 次');
    await click('暂停');
    expect(desk.container.textContent).toContain('已暂停 · 已触发 3 次');
    await click('停用');
    expect(desk.container.textContent).toContain('暂无长期嘱托');
    await click('撤回');
    expect(desk.container.textContent).toContain('已暂停 · 已触发 3 次');
    expect(actions).toEqual(['create', 'pause', 'cancel', 'undo']);
  } finally { await lens.unmount(); await desk.unmount(); dismissUndoToast(); }
});
