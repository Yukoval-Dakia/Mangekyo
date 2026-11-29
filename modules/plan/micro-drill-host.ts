import { buildBlindDiffDuel, evaluateBlindDiffDuel, evaluateFirstStepCommit, type FirstStepTaskSpec } from './first-step-and-blind-diff.ts';
import { evaluatePartialSolutionRelay, type PartialSolutionRelaySpec } from './partial-solution-relay.ts';
import { buildDualSourceCorroboration, evaluateDualSourceCorroboration } from './dual-source-corroboration.ts';
import { evaluatePredictAndVerifyContract, type PredictAndVerifySpec } from './predict-and-verify-contract.ts';

export class MicroDrillInputError extends Error {
  constructor(readonly status: 400 | 404, message: string) {
    super(message);
    this.name = 'MicroDrillInputError';
  }
}

export type SensoryDrillServerSpec =
  | { readonly taskId: string; readonly prompt: string; readonly spec: { readonly kind: 'precipitate_timeline'; readonly itemId: string; readonly expectedFrames: readonly string[] } }
  | { readonly taskId: string; readonly prompt: string; readonly spec: { readonly kind: 'reagent_protocol'; readonly itemId: string; readonly expectedOrder: readonly string[]; readonly requiresHeating: boolean; readonly orderMatters: boolean } }
  | { readonly taskId: string; readonly prompt: string; readonly spec: { readonly kind: 'vector_dial_2d'; readonly itemId: string; readonly expectedAngleDeg: number; readonly toleranceDeg: number } };

const FIRST_STEP_TASKS: readonly FirstStepTaskSpec[] = [
  {
    taskId: 'drill-a2-domain',
    promptConditions: [
      { id: 'c1', text: '定义域 x > 0', critical: true },
      { id: 'c2', text: '令 t = ln x', critical: false },
      { id: 'c3', text: '参数 a ∈ R', critical: false },
    ],
    options: [
      { id: 's1', label: '先锁定 x > 0，再换元 t = ln x ∈ R', status: 'valid', explanation: '完整保留定义域约束并正确转换值域。' },
      { id: 's2', label: '在 x > 0 上直接求导讨论单调性', status: 'valid', explanation: '直接求导同样是合法首步入口。' },
      { id: 's3', label: '直接两边平方消去对数项', status: 'distractor', failureStage: 'strategy', explanation: '对数方程平方无法消元，策略路径偏离。' },
      { id: 's4', label: '先画示意图估测极值区间', status: 'ambiguous', explanation: '草图探索不构成错误，保守记为 unknown。' },
    ],
  },
];

const PARTIAL_RELAY_TASKS: readonly PartialSolutionRelaySpec[] = [
  {
    taskId: 'drill-a3-charge',
    targetConceptId: 'c-chem-charge-balance',
    targetFacet: 'charge_balance',
    prompt: '已完成 NaHCO₃ 溶液离子列举，请承接补全电荷守恒方程。',
    givenSteps: [
      { stepId: 'g1', label: '已给步骤 1', body: '溶液中存在 Na⁺、H⁺、OH⁻、HCO₃⁻、CO₃²⁻ 五种离子' },
    ],
    targetSlotPrompt: '选择正确的电荷守恒方程',
    options: [
      { id: 'ok', label: 'c(Na⁺) + c(H⁺) = c(OH⁻) + c(HCO₃⁻) + 2c(CO₃²⁻)', status: 'valid', explanation: '二价碳酸根带 2 个单位负电荷，系数为 2。' },
      { id: 'bad', label: 'c(Na⁺) + c(H⁺) = c(OH⁻) + c(HCO₃⁻) + c(CO₃²⁻)', status: 'distractor', explanation: '漏写了 CO₃²⁻ 的 2 倍电荷系数。' },
      { id: 'amb', label: '按总正电荷等于总负电荷改写', status: 'ambiguous', explanation: '仅给原则未展开具体项，保守记为 unknown。' },
    ],
  },
];

const DUAL_SOURCE_TASKS = [
  buildDualSourceCorroboration({
    taskId: 'drill-a5-temp-scope',
    claim: '核对“结论 B”是否严格符合“实验记录 A”的温度适用边界',
    sourceA: {
      sourceId: 'src-a', title: '实验记录 A', rev: 1, accessEpoch: '10', purpose: ['storage'],
      spans: [
        { spanId: 'a1', label: '反应条件', quote: '25℃ 恒温水浴下静置 10 分钟' },
        { spanId: 'a2', label: '观察现象', quote: '溶液澄清，未见沉淀析出' },
      ],
    },
    sourceB: {
      sourceId: 'src-b', title: '结论摘要 B', rev: 1, accessEpoch: '10', purpose: ['storage'],
      spans: [
        { spanId: 'b1', label: '推论句', quote: '由此可知该混合液在任意温度下均不生成沉淀' },
        { spanId: 'b2', label: '附注', quote: '未进行加热对比实验' },
      ],
    },
    expectedAnchorAId: 'a1',
    expectedAnchorBId: 'b1',
    expectedRelation: 'scope_mismatch',
    requiredPurpose: 'storage',
    minAccessEpoch: '1',
    explanation: '原件 A 仅测了 25℃ 恒温，原件 B 推论外推到“任意温度”，属于适用边界不一致。',
  })!,
];

const PREDICT_VERIFY_TASKS: readonly PredictAndVerifySpec[] = [
  {
    taskId: 'drill-a6-clamp',
    targetConceptId: 'c-code-boundary',
    kliTarget: 'open_construction',
    prompt: '对非负截断函数 relu(x) = max(0, x) 先锁定负输入预测，再填边界验收输出。',
    expectedPredictionId: 'p-zero',
    checks: [
      { checkId: 'chk-zero', label: '输入 x = 0 的输出', expectedValue: '0', hidden: true },
      { checkId: 'chk-neg', label: '输入 x = -7 的输出', expectedValue: '0', hidden: true },
    ],
    explanation: '负数输入应被截断为 0，零值保持 0。',
  },
];

const PREDICT_OPTIONS: Readonly<Record<string, readonly { readonly id: string; readonly label: string }[]>> = {
  'drill-a6-clamp': [
    { id: 'p-zero', label: '负数与零均输出 0' },
    { id: 'p-keep', label: '原样返回负数本身' },
    { id: 'p-abs', label: '输出绝对值 |x|' },
  ],
};

const SENSORY_TASKS: readonly SensoryDrillServerSpec[] = [
  {
    taskId: 'drill-a7-feoh2',
    prompt: 'FeSO₄ 溶液滴加 NaOH 后静置在空气中，按时间顺序选择 3 帧沉淀色态变化（无文字色名提示）。',
    spec: { kind: 'precipitate_timeline', itemId: 'drill-a7-feoh2', expectedFrames: ['white', 'gray_green', 'red_brown'] },
  },
];

const BLIND_DIFF_TASKS = [
  buildBlindDiffDuel({
    duelId: 'drill-a8-sqrt-range',
    prompt: '求函数 y = x - 2√x 的最小值',
    leftDraft: {
      draftId: 'd-past', origin: 'learner_past_mistake', daysAgo: 14, accessEpoch: '10', purpose: ['storage'],
      lines: ['设 t = √x（未写范围）', 'y = (t - 1)² - 1，令 t = 1 得 y = -1', '若改题为 y = x + 2√x 则仍取顶点 t = -1'],
    },
    rightDraft: {
      draftId: 'd-ref', origin: 'reference_solution', accessEpoch: '10', purpose: ['storage'],
      lines: ['设 t = √x ≥ 0（显式锁定非负定义域）', 'y = (t - 1)² - 1，在 t ≥ 0 上 t = 1 合法得 y = -1', '换元后任何极值点必须回检 t ≥ 0 约束'],
    },
    verifiableDivergenceLine: 1,
    correctDraftId: 'd-ref',
    expectedSynthesisKeypoints: ['t >= 0'],
    requiredPurpose: 'storage',
    minAccessEpoch: '1',
  })!,
];

/** Returns strictly learner-visible drill specs with ZERO answer keys or author mappings. */
export function listMicroDrillCatalog() {
  return {
    firstStep: FIRST_STEP_TASKS.map(t => ({
      taskId: t.taskId,
      promptConditions: t.promptConditions.map(({ id, text }) => ({ id, text })),
      options: t.options.map(({ id, label }) => ({ id, label })),
    })),
    partialRelay: PARTIAL_RELAY_TASKS.map(t => ({
      taskId: t.taskId,
      prompt: t.prompt,
      givenSteps: t.givenSteps,
      targetSlotPrompt: t.targetSlotPrompt,
      options: t.options.map(({ id, label }) => ({ id, label })),
    })),
    dualSource: DUAL_SOURCE_TASKS.map(t => ({
      taskId: t.taskId,
      claim: t.claim,
      sourceA: t.sourceA,
      sourceB: t.sourceB,
    })),
    predictVerify: PREDICT_VERIFY_TASKS.map(t => ({
      taskId: t.taskId,
      prompt: t.prompt,
      predictionOptions: PREDICT_OPTIONS[t.taskId] ?? [],
      outputFields: t.checks.map(({ checkId, label }) => ({ checkId, label })),
    })),
    sensoryAnchor: SENSORY_TASKS.map(t => ({
      taskId: t.taskId,
      prompt: t.prompt,
      task:
        t.spec.kind === 'precipitate_timeline'
          ? { kind: 'precipitate_timeline' as const, frameCount: t.spec.expectedFrames.length }
          : { kind: t.spec.kind },
    })),
    blindDiff: BLIND_DIFF_TASKS.map(d => ({
      duelId: d.duelId,
      prompt: d.prompt,
      slots: d.slots,
    })),
  };
}

export function evaluateMicroDrillSubmission(
  raw: Record<string, unknown>,
  evaluateSensory: (spec: SensoryDrillServerSpec['spec'], submission: unknown, mode: 'formal' | 'explore') => unknown,
): unknown {
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  const taskId = typeof raw.taskId === 'string' ? raw.taskId : '';
  const payload = raw.payload && typeof raw.payload === 'object' ? (raw.payload as Record<string, unknown>) : null;
  if (!kind || !taskId || !payload) throw new MicroDrillInputError(400, '微练核验参数不完整。');

  if (kind === 'first_step') {
    const spec = FIRST_STEP_TASKS.find(t => t.taskId === taskId);
    if (!spec) throw new MicroDrillInputError(404, '找不到指定的首步微练题。');
    if (typeof payload.selectedStepId !== 'string') throw new MicroDrillInputError(400, '缺少首步选项。');
    const highlighted = Array.isArray(payload.highlightedConditionIds)
      ? payload.highlightedConditionIds.filter((v): v is string => typeof v === 'string') : [];
    return evaluateFirstStepCommit(spec, { selectedStepId: payload.selectedStepId, highlightedConditionIds: highlighted });
  }
  if (kind === 'partial_relay') {
    const spec = PARTIAL_RELAY_TASKS.find(t => t.taskId === taskId);
    if (!spec) throw new MicroDrillInputError(404, '找不到指定的半成品接力题。');
    if (typeof payload.selectedOptionId !== 'string') throw new MicroDrillInputError(400, '缺少接力步骤选项。');
    return evaluatePartialSolutionRelay(spec, { selectedOptionId: payload.selectedOptionId });
  }
  if (kind === 'dual_source') {
    const task = DUAL_SOURCE_TASKS.find(t => t.taskId === taskId);
    if (!task) throw new MicroDrillInputError(404, '找不到指定的双源鉴证题。');
    const rel = payload.selectedRelation;
    if (typeof payload.selectedAnchorAId !== 'string' || typeof payload.selectedAnchorBId !== 'string' ||
      (rel !== 'supports' && rel !== 'contradicts' && rel !== 'scope_mismatch' && rel !== 'insufficient'))
      throw new MicroDrillInputError(400, '双源引文或关系判定格式无效。');
    return evaluateDualSourceCorroboration(task, {
      selectedAnchorAId: payload.selectedAnchorAId, selectedAnchorBId: payload.selectedAnchorBId, selectedRelation: rel,
    });
  }
  if (kind === 'predict_verify') {
    const spec = PREDICT_VERIFY_TASKS.find(t => t.taskId === taskId);
    if (!spec) throw new MicroDrillInputError(404, '找不到指定的先锁预测题。');
    const phase = payload.phase === 'post_reveal_exploration' ? 'post_reveal_exploration' : 'initial_locked_commit';
    if (typeof payload.lockedPredictionId !== 'string' || !payload.observedOutputs || typeof payload.observedOutputs !== 'object')
      throw new MicroDrillInputError(400, '预测项或待验收输出无效。');
    const outputs: Record<string, string> = {};
    for (const [k, v] of Object.entries(payload.observedOutputs as Record<string, unknown>)) {
      if (typeof v === 'string') outputs[k] = v;
    }
    return evaluatePredictAndVerifyContract(spec, { phase, lockedPredictionId: payload.lockedPredictionId, observedOutputs: outputs });
  }
  if (kind === 'sensory_anchor') {
    const item = SENSORY_TASKS.find(t => t.taskId === taskId);
    if (!item) throw new MicroDrillInputError(404, '找不到指定的 2D 感官锚点题。');
    const mode = payload.mode === 'draft' || payload.mode === 'explore' ? 'explore' : 'formal';
    if (!payload.submission || typeof payload.submission !== 'object') throw new MicroDrillInputError(400, '缺少感官提交载荷。');
    return evaluateSensory(item.spec, payload.submission, mode);
  }
  if (kind === 'blind_diff') {
    const duel = BLIND_DIFF_TASKS.find(d => d.duelId === taskId);
    if (!duel) throw new MicroDrillInputError(404, '找不到指定的盲审对决题。');
    const line = payload.selectedDivergenceLine, slot = payload.chosenValidSlot;
    if (typeof line !== 'number' || !Number.isInteger(line) || (slot !== 'A' && slot !== 'B'))
      throw new MicroDrillInputError(400, '分歧行号或裁决方案无效。');
    return evaluateBlindDiffDuel(duel, { selectedDivergenceLine: line, chosenValidSlot: slot });
  }
  throw new MicroDrillInputError(400, '不支持的微练类型。');
}
