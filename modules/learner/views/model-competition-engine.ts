import type { EvidenceFactRefV2, FactId, ModelCompetitionOutputV1, Revision } from '@mangekyo/kernel';

export type LoadTier = 'low_load' | 'high_load';
export type EvidenceZone = 'camouflage' | 'bifurcation';
export type ModelCompetitionLoadStatus = 'unknown' | 'suppressed_low_load' | 'relapsed_under_load' | 'inhibited_under_load';

export type ModelCompetitionAttemptSample = {
  readonly attemptId: FactId; readonly attemptRev: Revision; readonly itemId: string; readonly submittedAt?: string;
  readonly verdict: 'correct' | 'partial' | 'incorrect'; readonly independent: boolean;
  readonly signature?: string; readonly signatureLabel?: string; readonly zone?: EvidenceZone; readonly loadTier?: LoadTier;
  readonly timed?: boolean; readonly isExam?: boolean; readonly mixedConcepts?: boolean;
  readonly questionCount?: number; readonly durationMs?: number; readonly errorStage?: string;
  readonly distractorMatchesModel?: boolean;
  readonly questionKey?: string;
};

export type ModelCompetitionView = {
  readonly state: 'observed' | 'unknown'; readonly loadStatus: ModelCompetitionLoadStatus;
  readonly competingModels: ModelCompetitionOutputV1['competing_models'];
  readonly activeModel?: ModelCompetitionOutputV1['competing_models'][number];
  readonly camouflageZone: boolean; readonly lowLoadPasses: number; readonly highLoadPasses: number;
  readonly evidenceRefs: readonly EvidenceFactRefV2[]; readonly quietNotice: string; readonly neverProactiveProbe: true;
};

const QUIET_NOTICE_BY_LOAD: Readonly<Record<ModelCompetitionLoadStatus, string>> = {
  inhibited_under_load: '你在高负荷综合情境下也稳住了新模型，旧直觉已能按住。',
  relapsed_under_load: '常规题里你已经能按住旧直觉，只在限时或综合情境下偶尔回潮。',
  suppressed_low_load: '低负荷练习里已经按住旧直觉，后续自然综合练习时顺手留意一下即可。',
  unknown: '自然作答里同一旧直觉重复出现过多次，复盘时留意触发线索即可。',
};

export function projectModelCompetitionView(output: ModelCompetitionOutputV1): ModelCompetitionView {
  const loadStatus: ModelCompetitionLoadStatus =
    output.reason === 'relapsed_under_load' ? 'relapsed_under_load' : output.relapse_state;
  const activeModel = output.competing_models
    .filter(m => m.sprt_state === 'dominant' || m.sprt_state === 'plausible')
    .sort((a, b) => b.log_likelihood_ratio - a.log_likelihood_ratio)[0];
  return {
    state: output.state,
    loadStatus,
    competingModels: output.competing_models,
    ...(activeModel ? { activeModel } : {}),
    camouflageZone: output.camouflage_zone,
    lowLoadPasses: output.low_load_passes,
    highLoadPasses: output.high_load_passes,
    evidenceRefs: output.evidence_refs,
    quietNotice: output.state === 'observed' && activeModel
      ? QUIET_NOTICE_BY_LOAD[loadStatus]
      : '当前自然作答样本还不足以确认稳定的竞争直觉，先按正常节奏练习即可。',
    neverProactiveProbe: true,
  };
}

export type ModelCompetitionAttemptRef = {
  readonly id: FactId; readonly rev?: Revision; readonly itemIds?: readonly string[];
  readonly independentByItem?: Readonly<Record<string, boolean>>;
  readonly questionKeys?: Readonly<Record<string, string>>;
  readonly judgments?: Readonly<Record<string, ModelCompetitionAttemptSample['verdict']>>;
  readonly signatureByItem?: Readonly<Record<string, readonly {
    readonly signature: string; readonly label?: string;
  }[]>>;
  readonly loadTierByItem?: Readonly<Record<string, LoadTier>>;
  readonly zoneByItem?: Readonly<Record<string, EvidenceZone>>;
  readonly loadTier?: LoadTier | 'low' | 'high';
};
export type ModelCompetitionGatherKey = { readonly conceptId: string; readonly attemptRefs?: readonly ModelCompetitionAttemptRef[] };
export type ModelCompetitionGatherData = { readonly conceptId: string; readonly samples: readonly ModelCompetitionAttemptSample[] };

export const competitionSignature = (raw: string | undefined) =>
  raw ? raw.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '_').slice(0, 96) || undefined : undefined;

export const competitionLoadTier = (
  s: Pick<ModelCompetitionAttemptSample, 'loadTier' | 'isExam' | 'timed' | 'mixedConcepts' | 'questionCount'> & { multiStep?: boolean },
): LoadTier =>
  s.loadTier === 'high_load' || s.loadTier === 'low_load'
    ? s.loadTier
    : s.isExam || s.timed || s.mixedConcepts || s.multiStep || (typeof s.questionCount === 'number' && s.questionCount >= 4)
      ? 'high_load' : 'low_load';

type LoadEvidence = Pick<ModelCompetitionView, 'lowLoadPasses' | 'highLoadPasses' | 'loadStatus'>;

// The submit receipt and the background replay use the same transition for a scored, independent sample.
export function advanceCompetitionLoad(previous: LoadEvidence, result: 'pass' | 'error', highLoad: boolean): LoadEvidence {
  const { lowLoadPasses, highLoadPasses } = previous;
  if (result === 'error') {
    return highLoad && lowLoadPasses + highLoadPasses > 0 ? { ...previous, loadStatus: 'relapsed_under_load' } : previous;
  }
  if (highLoad) return { lowLoadPasses, highLoadPasses: highLoadPasses + 1, loadStatus: 'inhibited_under_load' };
  return {
    ...previous, lowLoadPasses: lowLoadPasses + 1,
    loadStatus: previous.loadStatus === 'unknown' ? 'suppressed_low_load' : previous.loadStatus,
  };
}

type InhibitionOptions = {
  readonly tenSecondCheck?: string | undefined;
  readonly isHighLoad: boolean;
  readonly examMode: boolean;
  readonly calmShieldActive: boolean;
  readonly carePaused: boolean;
  readonly previous?: Pick<ModelCompetitionView, 'state' | 'loadStatus' | 'highLoadPasses'>;
  readonly independentPass?: boolean;
};

const pausePrefix = '交卷前停 2 秒：';

// A check may name a process or quantity, never a proposed value or a conclusion.
const checkAction = /^(?:先|再|请|重新|回头)?(?:看一眼|检查|核对|确认|检验|复查|自查|留意|看看|对照|想想|验证)/u;
const checkTerms = [
  '这一步', '这步', '这里', '题干', '题目', '题设', '已知', '所求', '条件', '限制', '前提', '假设', '边界', '极端', '特例', '情形',
  '参考系', '受力', '合力', '速度', '加速度', '位移', '方向', '大小', '运动', '状态', '对象', '系统', '守恒', '适用', '范围',
  '正负号', '正负', '符号', '单位', '量纲', '数量级', '精度', '定义域', '值域', '分母', '变量', '端点', '取值', '顺序', '步骤',
  '主语', '时态', '语境', '指代', '逻辑', '关系', '依据', '是否', '一致', '匹配', '遗漏', '完整', '清楚', '了吗', '吗', '的', '与', '和', '、',
];

export function inhibitionCheck(raw: string) {
  const text = raw.normalize('NFKC').replace(/\s+/gu, '').replace(/[。?]$/u, '');
  const action = checkAction.exec(text)?.[0];
  if (!action || text.length === action.length) return;
  let rest = text.slice(action.length);
  while (rest) {
    const term = checkTerms.find(word => rest.startsWith(word));
    if (!term) return;
    rest = rest.slice(term.length);
  }
  return text;
}

export function projectPreSubmitInhibitionCue(
  view: Pick<ModelCompetitionView, 'state' | 'loadStatus'>, options: InhibitionOptions,
) {
  const { previous, isHighLoad, examMode, calmShieldActive, carePaused } = options;
  const check = options.tenSecondCheck && inhibitionCheck(options.tenSecondCheck);
  if (view.state !== 'observed' || examMode || calmShieldActive || carePaused || !check) return null;
  if (view.loadStatus === 'inhibited_under_load') {
    if (!isHighLoad || !options.independentPass || previous?.state !== 'observed' ||
        previous.loadStatus === 'inhibited_under_load' || previous.highLoadPasses !== 0) return null;
    return { justGraduated: true, text: '以前在综合题里容易拉偏的旧直觉，这次高负荷下你自己按住了。' } as const;
  }
  if (view.loadStatus !== 'relapsed_under_load' && !(isHighLoad && view.loadStatus === 'suppressed_low_load')) return null;
  const text = [...pausePrefix + check].slice(0, 32).join('').trimEnd();
  return { justGraduated: false, text } as const;
}
