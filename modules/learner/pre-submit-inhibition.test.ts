import { expect, it } from 'vitest';
import {
  competitionLoadTier, projectPreSubmitInhibitionCue as project, type ModelCompetitionLoadStatus,
} from './views/model-competition-engine.ts';

const observed = (loadStatus: ModelCompetitionLoadStatus) => ({ state: 'observed' as const, loadStatus });
const relapsed = observed('relapsed_under_load');
const stable = observed('inhibited_under_load');
const options = {
  isHighLoad: false, examMode: false, calmShieldActive: false, carePaused: false,
  tenSecondCheck: '看一眼这步受力方向和参考系',
};

it('MAN-247 多步推导和综合题单题也属于高负荷', () => {
  expect(competitionLoadTier({ questionCount: 1, multiStep: true })).toBe('high_load');
  expect(competitionLoadTier({ questionCount: 1, mixedConcepts: true })).toBe('high_load');
  expect(competitionLoadTier({ questionCount: 1 })).toBe('low_load');
});

it('MAN-247 回潮时提示，低负荷压住后只在高负荷时提示', () => {
  const cue = { text: '交卷前停 2 秒：看一眼这步受力方向和参考系', justGraduated: false };
  expect(project(relapsed, options)).toEqual(cue);
  expect(project(observed('suppressed_low_load'), options)).toBeNull();
  expect(project(observed('suppressed_low_load'), { ...options, isHighLoad: true })).toEqual(cue);
  expect(project(observed('unknown'), options)).toBeNull();
  expect(project({ ...relapsed, state: 'unknown' }, options)).toBeNull();
  expect(project(stable, options)).toBeNull();
});

const passing = { ...options, isHighLoad: true, previous: { ...relapsed, highLoadPasses: 0 }, independentPass: true };
it.each([{ examMode: true }, { calmShieldActive: true }, { carePaused: true }, { tenSecondCheck: ' ' }, { tenSecondCheck: undefined }])(
  'MAN-247 缺检查词或需静默时两端都退避 %j', gate => {
    expect(project(relapsed, { ...options, ...gate })).toBeNull();
    expect(project(stable, { ...passing, ...gate })).toBeNull();
  },
);

it('MAN-247 只认首次独立高负荷通过，不重复庆祝', () => {
  expect(project(stable, passing)).toMatchObject({ justGraduated: true, text: expect.stringContaining('你自己按住了') });
  expect(project(stable, { ...passing, independentPass: false })).toBeNull();
  expect(project(stable, { ...passing, isHighLoad: false })).toBeNull();
  expect(project(stable, { ...passing, previous: { ...relapsed, highLoadPasses: 1 } })).toBeNull();
  expect(project(stable, { ...passing, previous: { ...stable, highLoadPasses: 1 } })).toBeNull();
});

it('MAN-247 按码点限制整行长度，拒绝选项、公式和答案', () => {
  const cue = project(relapsed, { ...options, tenSecondCheck: '  检查\n' + '方向和单位'.repeat(10) });
  expect([...cue!.text]).toHaveLength(32);
  expect(cue!.text.isWellFormed()).toBe(true);
  for (const tenSecondCheck of [
    '检查Ａ项', '核对答案是零', '看一眼 F = ma', '核对速度＝零', '选乙', '检查选项乙', '核对受力方向向左', '检查质量乘以加速度',
    '先核对条件，再检验自己的判断',
  ]) {
    expect(project(relapsed, { ...options, tenSecondCheck })).toBeNull();
  }
});
