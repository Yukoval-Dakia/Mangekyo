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
  readonly signatureByItem?: Readonly<Record<string, { readonly signature: string; readonly label?: string }>>;
  readonly zoneByItem?: Readonly<Record<string, EvidenceZone>>;
  readonly loadTier?: LoadTier | 'low' | 'high';
};
export type ModelCompetitionGatherKey = { readonly conceptId: string; readonly attemptRefs?: readonly ModelCompetitionAttemptRef[] };
export type ModelCompetitionGatherData = { readonly conceptId: string; readonly samples: readonly ModelCompetitionAttemptSample[] };
