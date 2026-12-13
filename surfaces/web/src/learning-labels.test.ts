import { expect, it } from 'vitest';
import { ERROR_STAGE_META, ERROR_STAGE_ORDER, formatErrorStageLabel } from '../../../modules/learner/views/mastery.ts';
import { assessmentNote, errorStageLabel } from './learning-labels.ts';

it.each([
  ['独立验算：尚未执行独立验算', '尚未核对'],
  ['独立验算：已通过独立验算', '答案已核对'],
  ['独立验算：已通过独立双解验算', '答案已核对'],
  ['已通过独立双解与 Python 验算', '答案已核对'],
  ['独立盲解完成 1/2 路；Python 验算通过。待人工核验。', '已完成 1/2 次答案核对。待人工核验。'],
  ['参考答案与独立盲解存在实质冲突', '答案核对存在冲突'],
  ['Python 验算未完成', '数值验算未完成'],
  ['Python 验算结果为假', '数值验算未通过'],
  ['请用 Python 计算平均值。', '请用 Python 计算平均值。'],
])('MAN-324 兼容历史核对摘要 %s', (legacy, expected) => {
  expect(assessmentNote(legacy)).toBe(expected);
});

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
