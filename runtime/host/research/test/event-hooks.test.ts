import { expect, it, vi } from 'vitest';
import { evaluateEventHook, type EventHook } from '@mangekyo/kernel/host-api';
import { hooks } from '../event-hooks.ts';

const input = { event: hooks.prep.event, count: 2, carePause: false, examTaper: false, now: 20_000_000 };

it.each(Object.values(hooks))('MAN-300 声明求值 $event', rule => {
  expect(evaluateEventHook(rule, { ...input, event: rule.event })).toEqual(rule.action);
  expect(evaluateEventHook(rule, { ...input, event: rule.event, lastAt: input.now - 1 })).toBeUndefined();
  expect(evaluateEventHook(rule, { ...input, event: rule.event, carePause: true })).toBeUndefined();
  expect(evaluateEventHook(rule, { ...input, event: rule.event, examTaper: true }))
    .toEqual(rule.quietDuringExamTaper ? undefined : rule.action);
});

it('只接受匹配的事件、阈值和冷却边界，可投影或产生黄灯待审意图', () => {
  expect(evaluateEventHook(hooks.prep, { ...input, count: 1 })).toBeUndefined();
  expect(evaluateEventHook(hooks.source, input)).toBeUndefined();
  expect(evaluateEventHook(hooks.prep, { ...input, lastAt: input.now - 4 * 3_600_000 })).toEqual(hooks.prep.action);
  const proposal = { kind: 'proposal', level: 2, topic: 'review' } as const;
  expect(evaluateEventHook({ ...hooks.prep, quietDuringCarePause: false, action: proposal }, { ...input, carePause: true }))
    .toEqual(proposal);
});

it('类型和运行时同时拒绝写事实、弹窗、任意技能、伪装成只读的回调和非黄灯提议', () => {
  // @ts-expect-error Hooks cannot execute a command.
  const write: EventHook['action'] = { kind: 'write_fact', command: 'content.createTextbookPage' };
  // @ts-expect-error Hooks cannot interrupt the learner.
  const popup: EventHook['action'] = { kind: 'popup' };
  // @ts-expect-error Only L2 is admitted.
  const direct: EventHook['action'] = { kind: 'proposal', level: 1, topic: 'review' };
  const spy = vi.fn();
  for (const action of [write, popup, direct, { kind: 'schedule_agent_job', skillId: 'write_fact' },
    { ...hooks.taper.action, execute: spy }, { ...hooks.prep.action, popup: true }, { get kind() { return spy(); } }]) {
    expect(evaluateEventHook({ ...hooks.prep, action } as EventHook, input)).toBeUndefined();
  }
  expect(evaluateEventHook({ ...hooks.prep, when: spy } as unknown as EventHook, input)).toBeUndefined();
  expect(spy).not.toHaveBeenCalled();
});
