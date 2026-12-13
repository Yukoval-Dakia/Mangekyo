import { expect, it } from 'vitest';
import { factId, type ModelCompetitionOutputV1, type Revision } from '@mangekyo/kernel';
import { competingIntuition, projectExampleContrast } from './misconception.ts';

const check = '先核对合外力是否为零。';
const cause = {
  patternKey: 'Force Balance', errorStage: 'modeling' as const, status: 'active' as const,
  inhibitionAnchor: { trigger: '碰撞', check, trap: check },
};
const model = {
  model_id: 'force_balance', label: check, evidence_count: 3,
  sprt_state: 'dominant' as const, log_likelihood_ratio: 3,
};
const competition: ModelCompetitionOutputV1 = {
  state: 'observed', competing_models: [model], camouflage_zone: false,
  low_load_passes: 0, high_load_passes: 0, relapse_state: 'unknown',
  evidence_refs: [{ id: factId('00000000000000000000000001'), rev: 1 as Revision }],
};

it('MAN-97 缺少竞争信号、无证据、已解除或仅其他模式活跃时不生成对照', () => {
  expect(competingIntuition(cause)).toBeUndefined();
  expect(competingIntuition({ ...cause, competition, status: 'resolved' })).toBeUndefined();
  const read = (patch: Partial<ModelCompetitionOutputV1>) =>
    competingIntuition({ ...cause, competition: { ...competition, ...patch } });
  expect(read({ state: 'unknown' })).toBeUndefined();
  expect(read({ evidence_refs: [] })).toBeUndefined();
  expect(read({ competing_models: [] })).toBeUndefined();
  expect(read({ competing_models: [
    { ...model, model_id: 'other' }, { ...model, sprt_state: 'unsupported' },
  ] })).toBeUndefined();
});

it('MAN-97 竞争标签与原判据相同时保留判据，推导展示跳过核对的后果', () => {
  const cue = competingIntuition({ ...cause, competition })!;
  const example = { title: '碰撞', body: '两车碰撞，初动量为 $p$。', steps: [{ content: '先取两辆车为系统。' }] };
  const view = projectExampleContrast(example, cue);
  expect(view.lines).toHaveLength(3);
  expect(view.lines[0]).toBe(example.body);
  expect(view.lines[view.slipIndex]).not.toContain(check);
  expect(view.lines.at(-1)).toContain('省去「先核对合外力是否为零」');
  expect(view.check).toBe(check);
  expect(view.intuition).not.toBe(check);
});
