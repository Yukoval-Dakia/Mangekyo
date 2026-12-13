import { expect, it } from 'vitest';
import { epistemicCheckNeeded, type CalibrationInput } from './metacognitive-calibration.ts';

const baseline: CalibrationInput = {
  guard: { localHour: 12 }, topicIds: ['algebra'], masteryIllusionAlerts: [],
  metacognitiveEvents: [], independentTransferSolved: false,
};
const gate = (change: Partial<CalibrationInput>) => epistemicCheckNeeded({ ...baseline, ...change });

it('只接受当前概念的掌握错觉提醒', () => {
  expect(gate({})).toBe(false);
  expect(gate({ masteryIllusionAlerts: [{ conceptId: 'other' }, {}] })).toBe(false);
  expect(gate({ masteryIllusionAlerts: [{ conceptId: 'algebra' }] })).toBe(true);
  expect(gate({ masteryIllusionAlerts: [{ conceptId: 'algebra' }], independentTransferSolved: true })).toBe(false);
});

it('只根据自评后的独立作答校准', () => {
  const miss = { claimedMastered: true, nextIndependentCorrect: false };
  expect(gate({ metacognitiveEvents: [miss] })).toBe(false);
  expect(gate({ metacognitiveEvents: [miss, miss, miss] })).toBe(true);
});

it.each([{ localHour: 12, carePaused: true }, { localHour: 21.5 }, { localHour: 11, hoursToExam: 48 }])(
  '压力信号优先于所有证据 %j', guard => {
    expect(gate({ guard, masteryIllusionAlerts: [{ conceptId: 'algebra' }] })).toBe(false);
  },
);
