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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  resetPaperHintWitnesses();
  history.replaceState(null, '', '/');
});

function createStream() {
  const stream = Object.assign(new EventTarget(), {
    close() {},
    readyState: 1,
  }) as unknown as EventSource & { onerror?: ((ev: Event) => void) | null };
  function emit(type: string, data: object, lastEventId = '') {
    stream.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data), lastEventId }));
  }
  return { stream, emit };
}

it('MAN-382 R31-7 进度摘要与展开明细共用稳定工具映射，覆盖带空格/空/未知/内部标签且不泄参数', async () => {
  expect(resolveAgentStepLabel({ name: 'find_tools', label: 'Find tools', status: 'running' }))
    .toBe(humanizeAgentStepLabel('find_tools'));
  expect(resolveAgentStepLabel({ tool: 'open_tool_result', label: 'Open result', status: 'running' }))
    .toBe(humanizeAgentStepLabel('open_tool_result'));
  expect(resolveAgentStepLabel({ name: 'unknown_tool', label: 'Find tools', status: 'running' }))
    .toBe(humanizeAgentStepLabel('find_tools'));
  expect(resolveAgentStepLabel({ name: 'custom_step', label: '自定义核对步骤', status: 'running' }))
    .toBe('自定义核对步骤');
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
  expect(items).toHaveLength(3);
  expect(items[0]!.getAttribute('data-status')).toBe('running');
  expect(items[1]!.getAttribute('data-status')).toBe('done');
  expect(items[2]!.getAttribute('data-status')).toBe('done');
  expect(view.container.textContent).not.toMatch(/Find tools|Found 2 tools|secret_fn|hidden_val|token/);

  const finishedSteps = steps.map(step => ({ ...step, status: 'done' as const }));
  await view.rerender(<AgentThinkingSteps chat={{ liveToolSteps: finishedSteps, progressLabel: '同伴正在回复…' }} />);
  expect(capsule()).toBe('同伴正在回复…');
  expect(view.container.querySelector('.agent-capsule-count')?.textContent).toBe('3/3');
});

it('MAN-382 R31-4/7 仅真实待答显等候，失败可重试，提交/跳过后保留已办不残留，二次追问与重连防复活', async () => {
  vi.stubGlobal('EventSource', { OPEN: 1, CLOSED: 2 });
  const session: Session = { id: 's-382', currentTurnId: 't2', caseId: 'companion', status: 'pending', turns: [turn] };
  const s1 = createStream();
  const s2 = createStream();
  vi.spyOn(transport, 'sessionEvents').mockReturnValueOnce(s1.stream).mockReturnValue(s2.stream);
  vi.spyOn(transport, 'api').mockResolvedValue(session);
  const post = vi.spyOn(transport, 'apiPost')
    .mockRejectedValueOnce(new Error('network'))
    .mockResolvedValue({});

  const prompt1 = {
    checkId: 'c1',
    promptMkx: '<InputSlot inputKind="text" label="作答1" bindSlot="s"/>',
    fallback: '第一问',
    slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
    skippable: true,
  };
  const prompt2 = {
    checkId: 'c2',
    promptMkx: '<InputSlot inputKind="text" label="作答2" bindSlot="s"/>',
    fallback: '第二问',
    slots: [{ slotId: 's', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
    skippable: true,
  };

  await using direct = scoped(await mountComponent(
    <AgentThinkingSteps chat={{
      liveToolSteps: [{ id: '0:a1', name: 'ask_learner', label: '等你回答', status: 'running' }],
      prompt: prompt1,
    }} />,
  ));
  expect(direct.container.querySelector('.agent-live')?.getAttribute('data-state')).toBe('awaiting');
  expect(direct.container.querySelector('.agent-capsule-text')?.textContent).toBe('等你回答');
  await direct.rerender(
    <AgentThinkingSteps chat={{
      liveToolSteps: [{ id: '0:a1', name: 'ask_learner', label: '等你回答', status: 'done' }],
      prompt: prompt1,
      interactions: { waiting: [{ checkId: 'c1', state: 'submitted' }] },
      streamingReply: '续讲中',
    }} />,
  );
  expect(direct.container.querySelector('.agent-live')?.getAttribute('data-state')).toBe('continuing');
  expect(direct.container.querySelector('.agent-capsule-text')?.textContent).not.toContain('等你回答');
  await direct.rerender(
    <AgentThinkingSteps chat={{
      liveToolSteps: [
        { id: '0:a1', name: 'ask_learner', label: '互动追问', status: 'done' },
        { id: '1:a2', name: 'ask_learner', label: '互动追问', status: 'running' },
      ],
      prompt: prompt2,
      interactions: { waiting: [{ checkId: 'c1', state: 'submitted' }] },
    }} />,
  );
  expect(direct.container.querySelector('.agent-live')?.getAttribute('data-state')).toBe('awaiting');
  expect(direct.container.querySelector('.agent-capsule-count')?.textContent).toBe('1/2');

  await using view = scoped(await mountComponent(
    <CompanionCorePane mode="page" settings={settings} initial={session} active />,
  ));
  const capsuleText = () => view.container.querySelector('.agent-capsule-text')?.textContent ?? '';
  const capsuleCount = () => view.container.querySelector('.agent-capsule-count')?.textContent ?? '';

  await act(async () => {
    s1.emit('progress', { session, phase: 'reading' }, 't2:0');
    s1.emit('activity', {
      turnId: 't2', kind: 'tool',
      step: { id: '0:f1', name: 'find_tools', label: 'Find tools', status: 'running' },
    });
  });
  expect(capsuleText()).toBe(humanizeAgentStepLabel('find_tools'));
  expect(capsuleCount()).toBe('0/1');
  expect(view.container.textContent).not.toContain('Find tools');

  await act(async () => {
    s1.emit('activity', {
      turnId: 't2', kind: 'tool',
      step: { id: '0:f1', name: 'find_tools', label: 'Find tools', summary: 'Found 1 tools', status: 'done' },
    });
    s1.emit('activity', {
      turnId: 't2', kind: 'tool',
      step: { id: '0:a1', name: 'ask_learner', label: '等你回答', status: 'running' },
    });
  });
  // interaction_prompt 到达前尚未处于待答态，不能提前显示「等你回答」。
  expect(capsuleText()).not.toContain('等你回答');
  expect(capsuleCount()).toBe('1/2');

  await act(async () => {
    s1.emit('progress', { session, phase: 'checking' }, 't2:1');
    s1.emit('interaction_prompt', { session, phase: 'checking', prompt: prompt1 }, 't2:1');
  });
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
  expect(view.container.querySelector('[data-state="pending"]')).toBeNull();
  expect(view.container.querySelector('.agent-live')?.getAttribute('role')).toBe('status');
  expect(capsuleText()).not.toContain('等你回答');
  expect(capsuleCount()).toBe('2/2');

  await clickElement(view.container.querySelector<HTMLButtonElement>('.agent-capsule-toggle')!);
  const afterSubmitSteps = [...view.container.querySelectorAll('.agent-steps > li')];
  expect(afterSubmitSteps).toHaveLength(2);
  expect(afterSubmitSteps.every(li => li.getAttribute('data-status') === 'done')).toBe(true);
  expect(view.container.querySelector('.agent-steps')?.textContent).not.toMatch(/等你回答|Find tools|Found 1 tools/);

  await act(async () => {
    s1.emit('activity', {
      turnId: 't2', kind: 'tool',
      step: { id: '0:a1', name: 'ask_learner', label: '等你回答', summary: '等你回答', status: 'done', durationMs: 90 },
    });
    s1.emit('delta', { turnId: 't2', seq: 0, delta: '第一段续讲。' });
    await new Promise(resolve => setTimeout(resolve, 25));
  });
  expect(capsuleText()).not.toContain('等你回答');
  expect(view.container.textContent).toContain('第一段续讲。');

  // 二次追问按新 checkId 切换，跳过后不再催答并保留全部历史步骤。
  await act(async () => {
    s1.emit('activity', {
      turnId: 't2', kind: 'tool',
      step: { id: '1:a2', name: 'ask_learner', label: '互动追问', status: 'running' },
    });
    s1.emit('progress', { session, phase: 'checking' }, 't2:2');
    s1.emit('interaction_prompt', { session, phase: 'checking', prompt: prompt2 }, 't2:2');
  });
  expect(view.container.querySelector('[data-state="pending"] [aria-label="作答2"]')).toBeTruthy();
  const skipBtn = [...view.container.querySelectorAll<HTMLButtonElement>('.mkx-interaction button')]
    .find(btn => btn.textContent === '跳过')!;
  await clickElement(skipBtn);
  expect(post).toHaveBeenLastCalledWith('/interactions/c2/respond', { skipped: true });
  expect(view.container.querySelector('[data-state="pending"]')).toBeNull();
  expect(capsuleText()).not.toContain('等你回答');
  expect(capsuleCount()).toBe('3/3');

  // 重连后回放旧 interaction_prompt 与旧 running 步骤，绝不复活等待提示。
  vi.useFakeTimers();
  try {
    await act(async () => {
      s1.stream.onerror?.(new Event('error'));
      vi.advanceTimersByTime(1100);
    });
  } finally {
    vi.useRealTimers();
  }
  await act(async () => {
    s2.emit('progress', { session, phase: 'checking' }, 't2:1');
    s2.emit('interaction_prompt', { session, phase: 'checking', prompt: prompt1 }, 't2:1');
    s2.emit('progress', { session, phase: 'checking' }, 't2:2');
    s2.emit('interaction_prompt', { session, phase: 'checking', prompt: prompt2 }, 't2:2');
    s2.emit('activity', {
      turnId: 't2', kind: 'tool',
      step: { id: '0:a1', name: 'ask_learner', label: '等你回答', status: 'running' },
    });
    s2.emit('activity', {
      turnId: 't2', kind: 'tool',
      step: { id: '1:a2', name: 'ask_learner', label: '等你回答', status: 'running' },
    });
    s2.emit('delta', { turnId: 't2', seq: 0, delta: '最终续讲结论。' });
    await new Promise(resolve => setTimeout(resolve, 25));
  });
  expect(view.container.querySelector('[data-state="pending"]')).toBeNull();
  expect(capsuleText()).not.toContain('等你回答');
  expect(capsuleCount()).toBe('3/3');
  expect(view.container.textContent).toContain('最终续讲结论。');
});
