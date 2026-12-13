// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import type { Session, Settings, Turn } from '../api.ts';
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
    turns: [turn, { ...turn, turnId: 't2', hintRung: 1 }],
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
    turns: [turn, { ...turn, turnId: 't2', hintRung: 1 }],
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

it.each(['page', 'lens'] as const)('%s 微验只挂一枚跳过胶囊，点击直接提交且不要求评分', async mode => {
  const probe: Turn = { ...turn, turnId: 't2', epistemicProbe: true, message: '如果速度减半，时间如何变化？' };
  vi.spyOn(transport, 'sessionEvents').mockReturnValue(
    { addEventListener() {}, removeEventListener() {}, close() {} } as unknown as EventSource,
  );
  const api = vi.spyOn(transport, 'api').mockResolvedValue({
    id: 'session', currentTurnId: 't3', caseId: 'companion', status: 'ready',
    turns: [probe, { ...turn, turnId: 't3', message: '好，先跳过。', hintRung: undefined }],
  });
  const view = await mount(mode, [{ ...probe, turnId: 't1' }, probe]);
  try {
    const chips = view.container.querySelectorAll<HTMLButtonElement>('.companion-half-step');
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toBe('真懂了，先跳过');
    expect(view.container.querySelector('input[type=range], [role=slider]')).toBeNull();
    expect(view.container.textContent).not.toMatch(/overconfidence|理解度|掌握错觉/);
    await clickElement(chips[0]!);
    const sent = api.mock.calls.filter(([url]) => url.endsWith('/answers'));
    expect(sent).toHaveLength(1);
    expect(sent[0]![1]).toMatchObject({ body: { parentId: 't2', answer: '真懂了，先跳过' } });
  } finally { await view.unmount(); }
});
