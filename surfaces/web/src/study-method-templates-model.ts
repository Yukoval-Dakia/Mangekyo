import type { StudyMethodTemplateWire } from '@mangekyo/kernel';

export type StudyMethodTemplate = StudyMethodTemplateWire;
export type RhythmIntentId = 'intuition' | 'practice' | 'focus';
export type ClassroomDurationValue = '10' | '20' | '35';

export const studyMethodPath = '/study-method-templates';

export const RHYTHM_INTENT_PRESETS: readonly {
  readonly value: RhythmIntentId;
  readonly label: string;
  readonly templateId: string;
}[] = [
  { value: 'intuition', label: '先讲透直觉', templateId: 'predict_counterexample_check' },
  { value: 'practice', label: '边练边讲', templateId: 'worked_faded_independent' },
  { value: 'focus', label: '只抓重难点速过', templateId: 'teach_companion_transfer' },
];

export const CLASSROOM_DURATION_PRESETS: readonly {
  readonly value: ClassroomDurationValue;
  readonly label: string;
}[] = [
  { value: '10', label: '10分' },
  { value: '20', label: '20分' },
  { value: '35', label: '35分' },
];

export function inferDefaultRhythmIntent(
  templates: readonly StudyMethodTemplate[] | undefined,
  rememberedTemplateId: string | null,
  recommendedTemplateId?: string | null,
): RhythmIntentId {
  const preferredId = rememberedTemplateId || recommendedTemplateId || templates?.[0]?.templateId;
  const match = RHYTHM_INTENT_PRESETS.find(preset => preset.templateId === preferredId);
  return match?.value ?? 'intuition';
}

export function resolveRhythmPresetTemplate(
  templates: readonly StudyMethodTemplate[] | undefined,
  intent: RhythmIntentId,
): StudyMethodTemplate | undefined {
  if (!templates?.length) return undefined;
  const preset = RHYTHM_INTENT_PRESETS.find(item => item.value === intent);
  return templates.find(item => item.templateId === preset?.templateId) ?? templates[0];
}

export function snapDurationBudget(budgetMinutes?: number | null): ClassroomDurationValue {
  if (typeof budgetMinutes !== 'number' || !Number.isFinite(budgetMinutes) || budgetMinutes <= 0) return '20';
  if (budgetMinutes <= 14) return '10';
  if (budgetMinutes >= 28) return '35';
  return '20';
}
