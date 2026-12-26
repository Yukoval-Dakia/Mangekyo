// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import type { Session } from '../api.ts';
import { humanizeAgentStepLabel, resolveAgentStepLabel } from '../learning-labels';
import { AgentThinkingSteps } from './AgentThinkingSteps';
import { CompanionCorePane } from './DeskLens.tsx';
import { resetPaperHintWitnesses } from './companion-paper-hints';
import { settings, turn } from './__tests__/companion-fixtures';
import { sessionStream } from './__tests__/session-stream';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  resetPaperHintWitnesses();
  history.replaceState(null, '', '/');
});

const findTools = { id: '0:f1', name: 'find_tools', label: 'Find tools', status: 'running' } as const;
const firstAsk = { id: '0:a1', name: 'ask_learner', label: '等你回答', status: 'running' } as const;
const nextAsk = { ...firstAsk, id: '1:a2', label: '互动追问' };
const question = (number: number, fallback: string) => ({
  checkId: 'c' + number, fallback, skippable: true,
  promptMkx: `<InputSlot inputKind="text" label="作答${number}" bindSlot="s"/>`,
  slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
});
const prompt1 = question(1, '第一问');
const prompt2 = question(2, '第二问');

function checkingStream(session: Session) {
  const { stream, emit } = sessionStream(1);
  const activity = (step: object) => emit('activity', { turnId: 't2', kind: 'tool', step });
  const ask = (prompt: typeof prompt1) => {
    const id = 't2:' + prompt.checkId.slice(1);
    const progress = { session, phase: 'checking' };
    emit('progress', progress, id);
    emit('interaction_prompt', { ...progress, prompt }, id);
  };
  return { stream, emit, activity, ask };
}

it('MAN-382 R31-7 进度摘要与展开明细共用稳定工具映射，覆盖带空格/空/未知/内部标签且不泄参数', async () => {
  for (const [step, expected] of [
    [{ name: 'find_tools', label: 'Find tools' }, humanizeAgentStepLabel('find_tools')],
    [{ tool: 'open_tool_result', label: 'Open result' }, humanizeAgentStepLabel('open_tool_result')],
    [{ name: 'unknown_tool', label: 'Find tools' }, humanizeAgentStepLabel('find_tools')],
    [{ name: 'custom_step', label: '自定义核对步骤' }, '自定义核对步骤'],
  ] as const) {
    expect(resolveAgentStepLabel({ ...step, status: 'running' }), step.label).toBe(expected);
  }
  for (const noisy of [
    { name: 'unknown_tool', label: 'Tool · secret_tool', status: 'running' as const },
    { name: 'unknown_tool', label: 'Some English Label', status: 'running' as const },
    { name: 'unknown_tool', label: 'find_tools(query="secret_param")', status: 'running' as const },
    { name: '', label: '   ', status: 'running' as const },
  ]) {
    const out = resolveAgentStepLabel(noisy, { fallback: '处理相关步骤' });
    expect(out).not.toMatch(/secret_tool|Some English Label|secret_param|Find tools|Tool ·/);
    expect(out.trim().length).toBeGreaterThan(0);
  }
  const traceOut = [
    humanizeAgentStepLabel('Find tools'),
    humanizeAgentStepLabel('find_tools {"query":"secret_arg"}'),
    humanizeAgentStepLabel('MCP · notion / secret_search'),
    humanizeAgentStepLabel('等你回答'),
  ].join(' | ');
  expect(traceOut).not.toMatch(/Find tools|find_tools|secret_arg|notion|secret_search|等你回答/);

  const steps = [
    { id: 's1', name: 'find_tools', label: 'Find tools', summary: 'Found 2 tools', status: 'running' as const },
    {
      id: 's2', name: 'mcp_srv_abcdef123456', label: 'MCP · srv / secret_fn',
      summary: '{"token":"x"}', status: 'done' as const,
    },
    { id: 's3', name: 'unknown_x', label: '   ', summary: 'query=hidden_val', status: 'done' as const },
  ];
  await using view = scoped(await mountComponent(<AgentThinkingSteps chat={{ liveToolSteps: steps }} />));
  const capsule = () => view.container.querySelector('.agent-capsule-text')?.textContent ?? '';
  expect(capsule()).toBe(humanizeAgentStepLabel('find_tools'));
  expect(view.container.textContent).not.toMatch(/Find tools|find_tools|secret_fn|hidden_val|token/);
  expect(view.container.querySelector('.agent-capsule-count')?.textContent).toBe('2/3');

  await clickElement(view.container.querySelector<HTMLButtonElement>('.agent-capsule-toggle')!);
  const items = [...view.container.querySelectorAll('.agent-steps > li')];
  expect(items.map(item => item.getAttribute('data-status'))).toEqual(['running', 'done', 'done']);
  expect(view.container.textContent).not.toMatch(/Find tools|Found 2 tools|secret_fn|hidden_val|token/);

  const finishedSteps = steps.map(step => ({ ...step, status: 'done' as const }));
  await view.rerender(<AgentThinkingSteps chat={{ liveToolSteps: finishedSteps, progressLabel: '同伴正在回复…' }} />);
  expect(capsule()).toBe('同伴正在回复…');
  expect(view.container.querySelector('.agent-capsule-count')?.textContent).toBe('3/3');
});

it('MAN-382 收到追问才等待，已提交时续讲，下一问按独立步骤计数', async () => {
  const interactions = { waiting: [{ checkId: 'c1', state: 'submitted' as const }] };
  const done = { ...firstAsk, status: 'done' as const };
  await using direct = scoped(await mountComponent(
    <AgentThinkingSteps chat={{ liveToolSteps: [firstAsk], prompt: prompt1 }} />,
  ));
  const state = () => direct.container.querySelector('.agent-live')?.getAttribute('data-state');
  const text = () => direct.container.querySelector('.agent-capsule-text')!.textContent;
  expect(state()).toBe('awaiting');
  expect(text()).toBe('等你回答');
  await direct.rerender(<AgentThinkingSteps chat={{
    liveToolSteps: [done], prompt: prompt1, interactions, streamingReply: '续讲中',
  }} />);
  expect(state()).toBe('continuing');
  expect(text()).not.toContain('等你回答');
  await direct.rerender(<AgentThinkingSteps chat={{
    liveToolSteps: [{ ...done, label: '互动追问' }, nextAsk], prompt: prompt2, interactions,
  }} />);
  expect(state()).toBe('awaiting');
  expect(direct.container.querySelector('.agent-capsule-count')?.textContent).toBe('1/2');
});

it('MAN-382 R31-4/7 仅真实待答显等候，失败可重试，提交/跳过后保留已办不残留，二次追问与重连防复活', async () => {
  vi.stubGlobal('EventSource', { OPEN: 1, CLOSED: 2 });
  const session: Session = { id: 's-382', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [turn] };
  const s1 = checkingStream(session);
  const s2 = checkingStream(session);
  const connect = vi.spyOn(transport, 'sessionEvents').mockReturnValueOnce(s1.stream).mockReturnValue(s2.stream);
  vi.spyOn(transport, 'api').mockResolvedValue(session);
  const post = vi.spyOn(transport, 'apiPost')
    .mockRejectedValueOnce(new Error('network'))
    .mockResolvedValue({});
  await using view = scoped(await mountComponent(
    <CompanionCorePane mode="page" settings={settings} initial={session} active />,
  ));
  const capsuleText = () => view.container.querySelector('.agent-capsule-text')!.textContent;
  const capsuleCount = () => view.container.querySelector('.agent-capsule-count')!.textContent;
  const expectContinued = (count: string) => {
    expect(view.container.querySelector('[data-state="pending"]')).toBeNull();
    expect(capsuleText()).not.toContain('等你回答');
    expect(capsuleCount()).toBe(count);
  };

  await act(async () => {
    s1.emit('progress', { session, phase: 'reading' }, 't2:0');
    s1.activity(findTools);
  });
  expect(capsuleText()).toBe(humanizeAgentStepLabel('find_tools'));
  expect(capsuleCount()).toBe('0/1');
  expect(view.container.textContent).not.toContain('Find tools');

  await act(async () => {
    s1.activity({ ...findTools, status: 'done', summary: 'Found 1 tools' });
    s1.activity(firstAsk);
  });
  // interaction_prompt 到达前尚未处于待答态，不能提前显示「等你回答」。
  expect(capsuleText()).not.toContain('等你回答');
  expect(capsuleCount()).toBe('1/2');

  await act(() => s1.ask(prompt1));
  const pendingInput = () => view.container.querySelector<HTMLInputElement>('[data-state="pending"] input');
  expect(pendingInput()).toBeTruthy();

  await setInputValue(pendingInput()!, '答案A');
  const submitBtn = () => [...view.container.querySelectorAll<HTMLButtonElement>('.mkx-interaction button')]
    .find(btn => btn.textContent === '提交回答')!;
  await clickElement(submitBtn());
  expect(view.container.querySelector('.mkx-interaction [role="alert"]')).toBeTruthy();
  expect(pendingInput()).toBeTruthy();
  expect(submitBtn().disabled).toBe(false);

  await clickElement(submitBtn());
  expect(post).toHaveBeenCalledTimes(2);
  expectContinued('2/2');
  expect(view.container.querySelector('.agent-live')?.getAttribute('role')).toBe('status');

  await clickElement(view.container.querySelector<HTMLButtonElement>('.agent-capsule-toggle')!);
  const afterSubmitSteps = [...view.container.querySelectorAll('.agent-steps > li')];
  expect(afterSubmitSteps.map(li => li.getAttribute('data-status'))).toEqual(['done', 'done']);
  expect(view.container.querySelector('.agent-steps')?.textContent).not.toMatch(/等你回答|Find tools|Found 1 tools/);

  await act(async () => {
    s1.activity({ ...firstAsk, summary: '等你回答', status: 'done', durationMs: 90 });
    s1.emit('delta', { turnId: 't2', seq: 0, delta: '第一段续讲。' });
    await new Promise(resolve => setTimeout(resolve, 25));
  });
  expect(capsuleText()).not.toContain('等你回答');
  expect(view.container.textContent).toContain('第一段续讲。');

  // 二次追问按新 checkId 切换，跳过后不再催答并保留全部历史步骤。
  await act(async () => {
    s1.activity(nextAsk);
    s1.ask(prompt2);
  });
  expect(view.container.querySelector('[data-state="pending"] [aria-label="作答2"]')).toBeTruthy();
  const skipBtn = [...view.container.querySelectorAll<HTMLButtonElement>('.mkx-interaction button')]
    .find(btn => btn.textContent === '跳过')!;
  await clickElement(skipBtn);
  expect(post).toHaveBeenLastCalledWith('/interactions/c2/respond', { skipped: true });
  expectContinued('3/3');

  // 重连后回放旧 interaction_prompt 与旧 running 步骤，绝不复活等待提示。
  vi.useFakeTimers();
  try {
    await act(async () => {
      s1.stream.onerror!(new Event('error'));
      vi.advanceTimersByTime(1100);
    });
  } finally {
    vi.useRealTimers();
  }
  expect(connect).toHaveBeenCalledTimes(2);
  await act(async () => {
    s2.ask(prompt1);
    s2.ask(prompt2);
    s2.activity(firstAsk);
    s2.activity({ ...nextAsk, label: '等你回答' });
    s2.emit('delta', { turnId: 't2', seq: 0, delta: '最终续讲结论。' });
    await new Promise(resolve => setTimeout(resolve, 25));
  });
  expectContinued('3/3');
  expect(view.container.textContent).toContain('最终续讲结论。');
});
