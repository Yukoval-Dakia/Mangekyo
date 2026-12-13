// @vitest-environment happy-dom
import * as contracts from '@mangekyo/contracts';
import { deriveDialoguePacingMode } from '../../../../modules/learner/views/dialogue-pacing.ts';
import { act, createElement } from 'react';
import { mountComponent } from '../__tests__/dom-harness';
import { notifyPenScratchState } from './desk-lens-events';
import { expect, it, vi } from 'vitest';
import { deriveLocalPacing, LEAVE_SPACE_HINT, pacingWire, useLeaveSpaceGate } from './dialogue-pacing';

it('Web 与 learner 都通过契约的同一书写判定决定留白', () => {
  const calm = { safetyFallbackReason: null, overriddenByLearner: false };
  const shared = vi.spyOn(contracts, 'isDialogueWritingActive');
  try {
    for (const [thinkingPauseMs, draftRevisionCount, muted] of [
      [2_499, 0, false], [2_500, 0, true], [89_999, 0, true], [90_000, 0, false],
      [0, 2, false], [0, 3, true], [0, 4, true],
    ] as const) {
      const signals = { thinkingPauseMs, draftRevisionCount, isScratching: false };
      shared.mockClear();
      expect(deriveLocalPacing(signals)).toBe(muted ? 'leave_space' : 'active');
      expect(shared).toHaveBeenCalledWith(signals);
      shared.mockClear();
      expect(deriveDialoguePacingMode(calm, signals).muteThisTurn).toBe(muted);
      expect(shared).toHaveBeenCalledWith(signals);
    }
  } finally {
    shared.mockRestore();
  }
});

it('leave_space gates productive silence: pen scratching, draft bursts, or short thinking pauses', () => {
  expect(deriveLocalPacing({ isScratching: true, draftRevisionCount: 0, thinkingPauseMs: 0 })).toBe('leave_space');
  expect(deriveLocalPacing({ isScratching: false, draftRevisionCount: 3, thinkingPauseMs: 0 })).toBe('leave_space');
  expect(deriveLocalPacing({ isScratching: false, draftRevisionCount: 0, thinkingPauseMs: 2500 })).toBe('leave_space');
  expect(deriveLocalPacing({ isScratching: false, draftRevisionCount: 2, thinkingPauseMs: 1200 })).toBe('active');
  expect(deriveLocalPacing({ isScratching: false, draftRevisionCount: 0, thinkingPauseMs: 0 })).toBe('active');
  expect(deriveLocalPacing({ isScratching: false, draftRevisionCount: 0, thinkingPauseMs: 120_000 })).toBe('active');
  expect(LEAVE_SPACE_HINT).toBe('等你写完，随时叫我');
  expect(LEAVE_SPACE_HINT).not.toContain('还在吗');
});

it('pacingWire only carries the three scalar fields and clamps them; no draft text or keystrokes', () => {
  const input = {
    isScratching: true, draftRevisionCount: 9, thinkingPauseMs: 8000, draftText: '未提交 mg sin', keystrokes: ['x'],
  };
  const wire = pacingWire(input);
  expect(Object.keys(wire).sort()).toEqual(['draftRevisionCount', 'isScratching', 'thinkingPauseMs']);
  expect(wire).toEqual({ isScratching: true, draftRevisionCount: 9, thinkingPauseMs: 8000 });
  const wireJson = JSON.stringify(wire);
  for (const forbidden of ['keystroke', 'mg sin', '未提交', 'draftText', 'keystrokes']) expect(wireJson).not.toContain(forbidden);
  expect(pacingWire({ isScratching: false, draftRevisionCount: -3, thinkingPauseMs: -100 })).toEqual({
    isScratching: false,
    draftRevisionCount: 0,
    thinkingPauseMs: 0,
  });
  expect(pacingWire({ isScratching: false, draftRevisionCount: 99_999_999, thinkingPauseMs: 99_999_999 }).draftRevisionCount).toBe(10_000);
  expect(pacingWire({ isScratching: false, draftRevisionCount: 1, thinkingPauseMs: 99_999_999 }).thinkingPauseMs).toBe(3_600_000);
  expect(pacingWire({ isScratching: false, draftRevisionCount: 3.9, thinkingPauseMs: 100.9 })).toEqual({
    isScratching: false,
    draftRevisionCount: 3,
    thinkingPauseMs: 100,
  });
});

it('只在书写与短暂停顿时本地留白，不把正常输入当成连续删改', async () => {
  const { pauseStartMs, pauseEndMs, revisionBurst } = contracts.DIALOGUE_PACING;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let gate!: ReturnType<typeof useLeaveSpaceGate>;
  function Probe() {
    gate = useLeaveSpaceGate('q1', true);
    return null;
  }
  const view = await mountComponent(createElement(Probe));
  try {
    expect(gate.metadata()).toBeUndefined();
    await act(async () => { notifyPenScratchState(true, true); });
    expect(gate.muted).toBe(true);
    await act(async () => { notifyPenScratchState(true, false); });
    expect(gate.muted).toBe(false);
    await act(async () => { gate.recordEdit(false); });
    await act(async () => { await vi.advanceTimersByTimeAsync(pauseStartMs - 1); });
    expect(gate.muted).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(gate.muted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(pauseEndMs - pauseStartMs - 1);
    });
    expect(gate.muted).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(gate.muted).toBe(false);
    await act(async () => {
      for (let i = 1; i < revisionBurst; i++) gate.recordEdit(false);
    });
    expect(gate.muted).toBe(false);
    await act(async () => { gate.recordEdit(false); });
    expect(gate.muted).toBe(true);
    expect(gate.metadata()?.draftRevisionCount).toBe(0);
    await act(async () => { for (const deleting of [true, true, false, true]) gate.recordEdit(deleting); });
    expect(gate.metadata()?.draftRevisionCount).toBe(2);
    await act(async () => { gate.reset(); });
    expect(gate.metadata()).toBeUndefined();
    expect(gate.muted).toBe(false);
  } finally {
    await view.unmount();
    vi.useRealTimers();
  }
});
