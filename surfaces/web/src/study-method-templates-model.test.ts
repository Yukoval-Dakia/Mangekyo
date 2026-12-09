import { describe, expect, it } from 'vitest';
import {
  CLASSROOM_DURATION_PRESETS,
  inferDefaultRhythmIntent,
  resolveRhythmPresetTemplate,
  RHYTHM_INTENT_PRESETS,
  snapDurationBudget,
  type StudyMethodTemplate,
} from './study-method-templates-model';

const templates: readonly StudyMethodTemplate[] = [
  {
    templateId: 'predict_counterexample_check',
    version: 2,
    name: '预测-反例-独立检验',
    goal: '直觉优先',
    disciplineTags: ['stem'],
    observationRequirements: [],
    steps: [],
    author: 'co_created',
  },
  {
    templateId: 'worked_faded_independent',
    version: 3,
    name: '样例-渐隐-独立完成',
    goal: '边练边讲',
    disciplineTags: ['stem'],
    observationRequirements: [],
    steps: [],
    author: 'co_created',
  },
  {
    templateId: 'teach_companion_transfer',
    version: 1,
    name: '费曼教导-独立迁移检验',
    goal: '重难点速过',
    disciplineTags: ['general'],
    observationRequirements: [],
    steps: [],
    author: 'co_created',
  },
];

describe('MAN-149 semantic rhythm presets & duration budget snapping', () => {
  it('exposes exactly 3 rhythm intents and 3 duration presets', () => {
    expect(RHYTHM_INTENT_PRESETS.map(p => p.label)).toEqual(['先讲透直觉', '边练边讲', '只抓重难点速过']);
    expect(CLASSROOM_DURATION_PRESETS.map(p => p.label)).toEqual(['10分', '20分', '35分']);
  });

  it('infers default rhythm intent from remembered or Lift-recommended template and resolves matching template', () => {
    expect(inferDefaultRhythmIntent(templates, null, 'worked_faded_independent')).toBe('practice');
    expect(inferDefaultRhythmIntent(templates, 'teach_companion_transfer', 'worked_faded_independent')).toBe('focus');
    expect(inferDefaultRhythmIntent(templates, null, null)).toBe('intuition');
    expect(resolveRhythmPresetTemplate(templates, 'practice')?.templateId).toBe('worked_faded_independent');
    expect(resolveRhythmPresetTemplate(templates, 'practice')?.version).toBe(3);
    expect(resolveRhythmPresetTemplate(undefined, 'focus')).toBeUndefined();
  });

  it('snaps Today budget minutes to 10 / 20 / 35 presets cleanly', () => {
    expect(snapDurationBudget(10)).toBe('10');
    expect(snapDurationBudget(14)).toBe('10');
    expect(snapDurationBudget(15)).toBe('20');
    expect(snapDurationBudget(25)).toBe('20');
    expect(snapDurationBudget(28)).toBe('35');
    expect(snapDurationBudget(45)).toBe('35');
    expect(snapDurationBudget(undefined)).toBe('20');
  });
});
