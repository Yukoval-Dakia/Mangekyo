import type {
  StudyMethodStepKindWire,
  StudyMethodStepWire,
  StudyMethodTemplateWire,
} from '@mangekyo/kernel';
import { api, remembered, requestId } from './api';
import { observedDeletionWatermark, synchronizeDeletion } from './deletion-watermark';
import { isRecord, safeParseJson } from './shared/safe-values';

export const studyMethodStepKinds = [
  'predict',
  'try_first',
  'worked_example',
  'faded_example',
  'counterexample',
  'teach_companion',
  'independent_check',
  'independent_transfer',
  'self_explanation',
  'reflection_summary',
] as const satisfies readonly StudyMethodStepKindWire[];

export type StudyMethodStepKind = StudyMethodStepKindWire;
export type StudyMethodStep = StudyMethodStepWire;
export type StudyMethodTemplate = StudyMethodTemplateWire;

type AssertAssignable<To, From extends To> = From;
type _StudyMethodTemplateWireChecks = [
  AssertAssignable<(typeof studyMethodStepKinds)[number], StudyMethodStepKindWire>,
];

export type StudyMethodStepPrimitiveMeta = {
  readonly kind: StudyMethodStepKind;
  readonly label: string;
  readonly defaultTitle: string;
  readonly defaultPromptHint: string;
  readonly defaultObservationRequired: boolean;
  readonly defaultBlocksSpoiler: boolean;
  readonly defaultMaxMinutes: number;
};

export type StudyMethodValidationResult = {
  readonly valid: boolean;
  readonly teachCompanionViolation: boolean;
  readonly errors: readonly string[];
};

export const MAX_STUDY_METHOD_STEPS = 8;
export const MAX_STUDY_METHOD_STEP_MINUTES = 120;
function metaOf(
  kind: StudyMethodStepKind,
  label: string,
  defaultTitle: string,
  defaultPromptHint: string,
  defaultObservationRequired: boolean,
  defaultBlocksSpoiler: boolean,
  defaultMaxMinutes: number,
): StudyMethodStepPrimitiveMeta {
  return {
    kind,
    label,
    defaultTitle,
    defaultPromptHint,
    defaultObservationRequired,
    defaultBlocksSpoiler,
    defaultMaxMinutes,
  };
}

export const STUDY_METHOD_STEP_META: Readonly<Record<StudyMethodStepKind, StudyMethodStepPrimitiveMeta>> = {
  predict: metaOf('predict', '先预测', '先做预测', '在看结论前，先写出你预期的结果或变化方向及理由。', true, true, 3),
  try_first: metaOf('try_first', '先自己试', '独立初试', '先不看提示，自己尝试走完核心思路或列式。', true, true, 5),
  worked_example: metaOf('worked_example', '完整例题', '完整示范例题', '逐步拆解一道典型例题，标注每步为何这样选。', false, false, 5),
  faded_example: metaOf('faded_example', '渐退脚手架', '渐退练习', '保留框架提示，由学习者补全关键转折步骤。', true, true, 6),
  counterexample: metaOf('counterexample', '反例辨析', '构造反例辨析', '找一个边界或反例，验证条件缺一不可的原因。', true, true, 4),
  teach_companion: metaOf('teach_companion', '教同伴', '讲给同伴听', '用自己的话把方法讲给同伴听，同伴只追问漏洞不代答。', true, true, 5),
  independent_check: metaOf('independent_check', '独立检查', '无提示独立检查', '合上提示独立作答一道同结构检查题，验证真实掌握。', true, true, 5),
  independent_transfer: metaOf('independent_transfer', '独立迁移', '独立迁移检验', '在新情境或变形条件下独立完成一道迁移题，严禁剧透。', true, true, 6),
  self_explanation: metaOf('self_explanation', '自我解释', '关键步自我解释', '回看刚才的推导，用一句话说明最容易卡住的转折依据。', true, false, 3),
  reflection_summary: metaOf('reflection_summary', '反思总结', '收束与反思', '总结今天确认的规律、易错坑点与下次复习触发条件。', false, false, 3),
};

export type StudyMethodDraft = Omit<StudyMethodTemplate, 'version' | 'replacesVersion' | 'undoToken'>;

export function draftFromTemplate({ version, replacesVersion, undoToken, ...draft }: StudyMethodTemplate): StudyMethodDraft {
  return draft;
}

export function legacyStudyMethodDrafts(generation: string): readonly StudyMethodDraft[] {
  if (generation !== '0') return [];
  const stored = safeParseJson<unknown>(remembered('study-method-templates:v1'));
  if (!Array.isArray(stored)) return [];
  return stored.flatMap(value => {
    if (!isRecord(value) || typeof value.templateId !== 'string' || typeof value.name !== 'string' ||
        typeof value.goal !== 'string' || !Array.isArray(value.steps) ||
        !Array.isArray(value.disciplineTags) || !Array.isArray(value.observationRequirements)) return [];
    if (!value.steps.every(step => isRecord(step) && typeof step.stepId === 'string' &&
      typeof step.title === 'string' && typeof step.promptHint === 'string' &&
      studyMethodStepKinds.includes(step.kind as StudyMethodStepKind))) return [];
    if (value.version === 1 && !value.templateId.startsWith('custom_')) return [];
    return [{
      templateId: value.templateId, name: value.name, goal: value.goal, author: 'co_created',
      disciplineTags: value.disciplineTags.filter((tag): tag is string => typeof tag === 'string'),
      observationRequirements: value.observationRequirements.filter((note): note is string => typeof note === 'string'),
      steps: value.steps as StudyMethodStep[],
    }];
  });
}

export function validateStudyMethodTemplate(template: StudyMethodDraft): StudyMethodValidationResult {
  const errors: string[] = [];
  if (!template.name.trim()) errors.push('请填写学法模板名称。');
  if (!template.goal.trim()) errors.push('请填写该模板的教学目标。');
  if (template.steps.length < 2) {
    errors.push('至少需要编排 2 个教学步骤。');
  } else if (template.steps.length > MAX_STUDY_METHOD_STEPS) {
    errors.push(`学法模板步骤数量须在 2..${MAX_STUDY_METHOD_STEPS} 之间。`);
  }

  let teachCompanionViolation = false;
  for (let i = 0; i < template.steps.length; i += 1) {
    const step = template.steps[i]!;
    if (!step.title.trim()) errors.push(`第 ${i + 1} 步缺少步骤标题。`);
    if (!step.promptHint.trim()) errors.push(`第 ${i + 1} 步缺少引导提示语（promptHint）。`);
    if (
      step.maxMinutes !== undefined &&
      (!Number.isInteger(step.maxMinutes) ||
        step.maxMinutes < 1 ||
        step.maxMinutes > MAX_STUDY_METHOD_STEP_MINUTES)
    ) {
      errors.push(`第 ${i + 1} 步时长上限必须是 1..${MAX_STUDY_METHOD_STEP_MINUTES} 内的整数分钟。`);
    }
    if (step.kind === 'teach_companion') {
      const hasIndependentFollowup = template.steps
        .slice(i + 1)
        .some(
          (later) =>
            (later.kind === 'independent_transfer' || later.kind === 'independent_check') &&
            later.blocksSpoiler === true,
        );
      if (!hasIndependentFollowup) teachCompanionViolation = true;
    }
  }

  if (teachCompanionViolation) {
    errors.push(
      '包含「教同伴」步骤时，其后必须至少有 1 步开启防剧透（blocksSpoiler）的「独立迁移」或「独立检查」，以防止将口头复述误判为独立掌握。',
    );
  }

  return { valid: errors.length === 0, teachCompanionViolation, errors };
}

export function createStudyMethodStep(kind: StudyMethodStepKind): StudyMethodStep {
  const meta = STUDY_METHOD_STEP_META[kind];
  const suffix = Math.random().toString(36).slice(2, 7);
  return {
    stepId: `step-${kind}-${suffix}`,
    kind,
    title: meta.defaultTitle,
    promptHint: meta.defaultPromptHint,
    observationRequired: meta.defaultObservationRequired,
    blocksSpoiler: meta.defaultBlocksSpoiler,
    maxMinutes: meta.defaultMaxMinutes,
  };
}

export const studyMethodPath = '/study-method-templates';

async function submitStudyMethod<T>(path: string, body: object, generation: string) {
  if (await synchronizeDeletion() !== generation || observedDeletionWatermark() !== generation)
    throw new Error('删除水位已变化，请重新确认。');
  return api<T>(path, { method: 'POST', body: { ...body, deletionWatermark: generation } });
}

export async function saveStudyMethod(draft: StudyMethodDraft, baseVersion: number | undefined, generation: string) {
  // The save wire requires a proposed next revision and the base revision it replaces.
  const receipt = await submitStudyMethod<{ template: StudyMethodTemplate; undoToken: StudyMethodTemplateWire['undoToken'] }>(
    studyMethodPath, {
      ...draft,
      disciplineTags: draft.disciplineTags.map(tag => tag.trim()).filter(Boolean),
      observationRequirements: draft.observationRequirements.map(requirement => requirement.trim()).filter(Boolean),
      version: baseVersion === undefined ? 1 : baseVersion + 1,
      ...(baseVersion === undefined ? {} : { replacesVersion: baseVersion }),
      requestId: requestId(),
    }, generation,
  );
  if (receipt.template?.templateId !== draft.templateId || !Number.isSafeInteger(receipt.template.version) ||
      receipt.template.version < 1 || typeof receipt.undoToken !== 'string' || !receipt.undoToken)
    throw new Error('未收到可核对的模板保存回执，请刷新模板库。');
  return { ...receipt.template, undoToken: receipt.undoToken };
}

export async function undoStudyMethod(template: StudyMethodTemplate, generation: string, id: string) {
  const receipt = await submitStudyMethod<{ status: 'undone'; templateId: string; template: StudyMethodTemplate | null }>(
    studyMethodPath + '/undo', { undoToken: template.undoToken, requestId: id }, generation,
  );
  if (receipt.status !== 'undone' || receipt.templateId !== template.templateId ||
      (receipt.template !== null && receipt.template?.templateId !== template.templateId))
    throw new Error('未收到可核对的撤回回执，请刷新模板库。');
  return receipt.template;
}
