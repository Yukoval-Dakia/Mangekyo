import { expect, it } from 'vitest';
import { deriveLocalPacing, LEAVE_SPACE_HINT, pacingWire } from './dialogue-pacing';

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
  const wire = pacingWire({ isScratching: true, draftRevisionCount: 9, thinkingPauseMs: 8000 });
  expect(Object.keys(wire).sort()).toEqual(['draftRevisionCount', 'isScratching', 'thinkingPauseMs']);
  expect(wire).toEqual({ isScratching: true, draftRevisionCount: 9, thinkingPauseMs: 8000 });
  const wireJson = JSON.stringify(wire);
  for (const forbidden of ['keystroke', 'mg sin', '未提交', 'draftText', 'keystrokes']) expect(wireJson).not.toContain(forbidden);
  expect(pacingWire({ isScratching: false, draftRevisionCount: -3, thinkingPauseMs: -100 })).toEqual({ isScratching: false, draftRevisionCount: 0, thinkingPauseMs: 0 });
  expect(pacingWire({ isScratching: false, draftRevisionCount: 99_999_999, thinkingPauseMs: 99_999_999 }).draftRevisionCount).toBe(10_000);
  expect(pacingWire({ isScratching: false, draftRevisionCount: 1, thinkingPauseMs: 99_999_999 }).thinkingPauseMs).toBe(3_600_000);
  expect(pacingWire({ isScratching: false, draftRevisionCount: 3.9, thinkingPauseMs: 100.9 })).toEqual({ isScratching: false, draftRevisionCount: 3, thinkingPauseMs: 100 });
});
