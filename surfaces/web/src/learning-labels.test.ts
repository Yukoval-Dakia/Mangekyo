import { expect, it } from 'vitest';
import { ERROR_STAGE_META, ERROR_STAGE_ORDER, formatErrorStageLabel } from '../../../modules/learner/views/mastery.ts';
import { errorStageLabel } from './learning-labels.ts';

it('MAN-243 Web 显示的每个错因阶段短名与 learner 权威表一致', () => {
  for (const stage of ERROR_STAGE_ORDER) {
    const { shortLabel } = ERROR_STAGE_META[stage];
    expect(formatErrorStageLabel(stage)).toBe(shortLabel);
    expect(errorStageLabel(stage)).toBe(shortLabel);
  }
  expect(formatErrorStageLabel(' Comprehension ')).toBe(ERROR_STAGE_META.reading.shortLabel);
  expect(errorStageLabel(' Comprehension ')).toBe(ERROR_STAGE_META.reading.shortLabel);
});

it('MAN-243 两端对缺失、未知和畸形阶段省略标签', () => {
  for (const stage of ['unknown_slug', '', undefined, null, 'constructor', '__proto__', '错因未知', 'execution（未知）', {}]) {
    expect(formatErrorStageLabel(stage)).toBeNull();
    expect(errorStageLabel(stage)).toBeNull();
  }
});
