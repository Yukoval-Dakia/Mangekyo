import { expect, it } from 'vitest';
import { epistemicCheckNeeded, type CalibrationInput } from './metacognitive-calibration.ts';

const baseline: CalibrationInput = {
  prematureClosure: true, guard: { localHour: 12 }, topicIds: ['algebra'], masteryIllusionAlerts: [],
  metacognitiveEvents: [], factualConflict: false, independentTransferSolved: false, outcomes: [],
};
const gate = (change: Partial<CalibrationInput>) => epistemicCheckNeeded({ ...baseline, ...change });

it('收口和硬证据缺一不可，只接受当前概念的掌握错觉提醒', () => {
  expect(gate({})).toBe(false);
  expect(gate({ prematureClosure: false, factualConflict: true })).toBe(false);
  expect(gate({ masteryIllusionAlerts: [{ conceptId: 'other' }, {}] })).toBe(false);
  expect(gate({ masteryIllusionAlerts: [{ conceptId: 'algebra' }] })).toBe(true);
  expect(gate({ factualConflict: true })).toBe(true);
  expect(gate({ factualConflict: true, independentTransferSolved: true })).toBe(false);
});

it('复用静默校准样本门槛，跳过不作为失败，确认和卡住分别回流', () => {
  const miss = { claimedMastered: true, nextIndependentCorrect: false };
  const metacognitiveEvents = [miss, { ...miss, nextIndependentCorrect: true }];
  expect(gate({ metacognitiveEvents, outcomes: ['skipped_probe'] })).toBe(false);
  expect(gate({ metacognitiveEvents, outcomes: ['confirmed'] })).toBe(false);
  expect(gate({ metacognitiveEvents, outcomes: ['stuck'] })).toBe(true);
  expect(gate({ metacognitiveEvents: [miss, miss, miss] })).toBe(true);
});

it.each([{ localHour: 12, carePaused: true }, { localHour: 21.5 }, { localHour: 11, hoursToExam: 48 }])(
  '压力信号优先于所有证据 %j', guard => {
    expect(gate({ guard, factualConflict: true, masteryIllusionAlerts: [{ conceptId: 'algebra' }] })).toBe(false);
  },
);
