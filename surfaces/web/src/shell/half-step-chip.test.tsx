// @vitest-environment happy-dom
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

it.each([1, 2] as const)('试卷上点击第 %s 阶按实际题项和版本记录已展示提示', async hintRung => {
  history.replaceState(null, '', `/papers/${paperId}`);
  const question = document.createElement('article');
  Object.assign(question.dataset, { wbv2QuestionId: 'q7', wbv2PaperRev: '5', wbv2PaperId: paperId });
  document.body.append(question);
  const api = vi.spyOn(transport, 'api').mockResolvedValue({ recorded: true });
  const view = await mount('lens', [turn, { ...turn, turnId: 't2', hintRung }]);
  try {
    const chips = view.container.querySelectorAll<HTMLButtonElement>('.companion-half-step');
    expect(chips).toHaveLength(1);
    await clickElement(chips[0]!);
    expect(view.container.querySelector('textarea')?.value).toBe(hintRung === 1 ? '再多给半步' : '展开讲透');
    expect(api).toHaveBeenCalledExactlyOnceWith(`/papers/${paperId}/help-exposure`, {
      method: 'POST', body: { paperRev: 5, itemId: 'q7', level: hintRung === 1 ? 'hint_l1' : 'hint_l2', companionPrompt: true },
    });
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
