import { factId, stableId, type FactId, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import { buildBlindDiffDuel, evaluateBlindDiffDuel, evaluateFirstStepCommit, type FirstStepTaskSpec } from './first-step-and-blind-diff.ts';
import { evaluatePartialSolutionRelay, type PartialSolutionRelaySpec } from './partial-solution-relay.ts';
import { buildDualSourceCorroboration, evaluateDualSourceCorroboration } from './dual-source-corroboration.ts';
import { evaluatePredictAndVerifyContract, type PredictAndVerifySpec } from './predict-and-verify-contract.ts';
import { buildPersonalMicroDrills, type PersonalMistakeDrillSource } from './dynamic-micro-drill.ts';
import { isoDayAt } from './today-host-extras.ts';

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
  {
    taskId: 'drill-a2-incline-friction',
    promptConditions: [
      { id: 'f1', text: '斜面粗糙且倾角 30°', critical: true },
      { id: 'f2', text: '物块沿斜面向上滑行', critical: true },
      { id: 'f3', text: '重力加速度 g = 10 m/s²', critical: false },
    ],
    options: [
      { id: 'a1', label: '先判断相对运动方向向上，故滑动摩擦力沿斜面向下', status: 'valid', explanation: '先定相对滑动方向再画摩擦力，避免方向画反。' },
      { id: 'a2', label: '默认摩擦力沿斜面向上与重力分力抵消', status: 'distractor', failureStage: 'reading', explanation: '忽略了“沿斜面向上滑行”这一关键条件。' },
      { id: 'a3', label: '先分解重力到平行与垂直斜面方向', status: 'valid', explanation: '建立正交坐标系也是合法首步。' },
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
  {
    taskId: 'drill-a3-induction-step',
    targetConceptId: 'c-math-induction',
    targetFacet: 'inductive_bridge',
    prompt: '已验证 n = 1 成立并假设 n = k 时 1 + 2 + … + k = k(k+1)/2，请承接 n = k + 1 的关键衔接步。',
    givenSteps: [
      { stepId: 'i1', label: '已给步骤 1', body: '左式 = (1 + 2 + … + k) + (k + 1)' },
    ],
    targetSlotPrompt: '选择能严格调用归纳假设的化简步',
    options: [
      { id: 'ok', label: '代入归纳假设得 k(k+1)/2 + (k+1) = (k+1)(k+2)/2', status: 'valid', explanation: '显式调用 n=k 假设并公因式合并，完成闭环。' },
      { id: 'bad', label: '直接用等差数列求和公式写出 (k+1)(k+2)/2', status: 'distractor', explanation: '未使用归纳假设，违背数学归纳法递推要求。' },
      { id: 'amb', label: '将末尾项 (k+1) 提公因式整理', status: 'ambiguous', explanation: '未标明前 k 项替换依据，保守记为 unknown。' },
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
  buildDualSourceCorroboration({
    taskId: 'drill-a5-archive-conflict',
    claim: '核对“摘要 B”引用的条约年份是否与“档案原件 A”一致',
    sourceA: {
      sourceId: 'src-h1', title: '档案原件 A', rev: 1, accessEpoch: '10', purpose: ['storage'],
      spans: [
        { spanId: 'ha1', label: '签署日期', quote: '条约正本于 1648 年 10 月在明斯特与奥斯纳布吕克签署' },
        { spanId: 'ha2', label: '条约主体', quote: '确立各邦国主权平等与领土边界原则' },
      ],
    },
    sourceB: {
      sourceId: 'src-h2', title: '复习摘要 B', rev: 1, accessEpoch: '10', purpose: ['storage'],
      spans: [
        { spanId: 'hb1', label: '时间表述', quote: '该条约于 1689 年签署，标志三十年战争结束' },
        { spanId: 'hb2', label: '影响概括', quote: '对近代欧洲国际关系格局产生深远影响' },
      ],
    },
    expectedAnchorAId: 'ha1',
    expectedAnchorBId: 'hb1',
    expectedRelation: 'contradicts',
    requiredPurpose: 'storage',
    minAccessEpoch: '1',
    explanation: '原件 A 明确记载为 1648 年，摘要 B 误写为 1689 年，两处引文直接矛盾。',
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
  {
    taskId: 'drill-a6-shortcircuit',
    targetConceptId: 'c-code-shortcircuit',
    kliTarget: 'open_construction',
    prompt: '设 count = 0，执行表达式 false && (++count > 0) 后，先锁定副作用预测再填验收值。',
    expectedPredictionId: 'p-skip',
    checks: [
      { checkId: 'chk-count', label: '执行后 count 的值', expectedValue: '0', hidden: true },
      { checkId: 'chk-bool', label: '整个表达式的布尔结果（true/false）', expectedValue: 'false', hidden: true },
    ],
    explanation: '逻辑与左侧为 false 时短路求值，右侧 ++count 不会执行。',
  },
];

const PREDICT_OPTIONS: Readonly<Record<string, readonly { readonly id: string; readonly label: string }[]>> = {
  'drill-a6-clamp': [
    { id: 'p-zero', label: '负数与零均输出 0' },
    { id: 'p-keep', label: '原样返回负数本身' },
    { id: 'p-abs', label: '输出绝对值 |x|' },
  ],
  'drill-a6-shortcircuit': [
    { id: 'p-skip', label: '短路跳过右侧，count 保持 0' },
    { id: 'p-inc', label: '仍会先求值右侧，count 变为 1' },
  ],
};

const SENSORY_TASKS: readonly SensoryDrillServerSpec[] = [
  {
    taskId: 'drill-a7-feoh2',
    prompt: 'FeSO₄ 溶液滴加 NaOH 后静置在空气中，按时间顺序选择 3 帧沉淀色态变化（无文字色名提示）。',
    spec: { kind: 'precipitate_timeline', itemId: 'drill-a7-feoh2', expectedFrames: ['white', 'gray_green', 'red_brown'] },
  },
  {
    taskId: 'drill-a7-biuret',
    prompt: '用双缩脲试剂检验蛋白质：按正确顺序添加试剂并选择是否需要水浴加热（与斐林试剂区分）。',
    spec: { kind: 'reagent_protocol', itemId: 'drill-a7-biuret', expectedOrder: ['NaOH_first', 'CuSO4_second'], requiresHeating: false, orderMatters: true },
  },
  {
    taskId: 'drill-a7-normal-force',
    prompt: '倾角 30°（右上方倾斜）的光滑斜面上静止一物块，请在 2D 方向盘上拨出斜面对物块的支持力方向（0° 为水平向右，逆时针增大）。',
    spec: { kind: 'vector_dial_2d', itemId: 'drill-a7-normal-force', expectedAngleDeg: 120, toleranceDeg: 10 },
  },
];

const BLIND_DIFF_TASKS = [
  buildBlindDiffDuel({
    duelId: 'drill-a8-sqrt-range',
    prompt: '求函数 y = x - 2√x 的最小值',
    leftDraft: {
      draftId: 'd-canonical-flawed', origin: 'canonical_flawed', accessEpoch: '10', purpose: ['storage'],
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
  buildBlindDiffDuel({
    duelId: 'drill-a8-log-ineq',
    prompt: '解对数不等式 log_(1/2)(x - 1) > 1',
    leftDraft: {
      draftId: 'd-log-flawed', origin: 'canonical_flawed', accessEpoch: '10', purpose: ['storage'],
      lines: ['先写定义域 x - 1 > 0 即 x > 1', '去对数得 x - 1 > (1/2)¹ = 1/2', '联立得解集 x > 3/2'],
    },
    rightDraft: {
      draftId: 'd-log-ref', origin: 'reference_solution', accessEpoch: '10', purpose: ['storage'],
      lines: ['先写定义域 x - 1 > 0 即 x > 1', '底数 1/2 ∈ (0, 1) 单调递减，去对数须反号得 x - 1 < 1/2', '联立 x > 1 得解集 1 < x < 3/2'],
    },
    verifiableDivergenceLine: 2,
    correctDraftId: 'd-log-ref',
    expectedSynthesisKeypoints: ['0 < a < 1 反号'],
    requiredPurpose: 'storage',
    minAccessEpoch: '1',
  })!,
];

/** Returns strictly learner-visible drill specs with ZERO answer keys or author mappings. */
export function listMicroDrillCatalog(personalSources: readonly PersonalMistakeDrillSource[] = []) {
  const personal = personalSources.length ? buildPersonalMicroDrills(personalSources) : { firstStep: [], partialRelay: [] };
  const allFirstStep = [...personal.firstStep, ...FIRST_STEP_TASKS];
  const allPartialRelay = [...personal.partialRelay, ...PARTIAL_RELAY_TASKS];
  return {
    firstStep: allFirstStep.map(t => ({
      taskId: t.taskId,
      promptConditions: t.promptConditions.map(({ id, text }) => ({ id, text })),
      options: t.options.map(({ id, label }) => ({ id, label })),
      ...('origin' in t ? { origin: t.origin as 'personal_mistake', sourceConceptTitle: (t as { sourceConceptTitle?: string }).sourceConceptTitle } : {}),
    })),
    partialRelay: allPartialRelay.map(t => ({
      taskId: t.taskId,
      prompt: t.prompt,
      givenSteps: t.givenSteps,
      targetSlotPrompt: t.targetSlotPrompt,
      options: t.options.map(({ id, label }) => ({ id, label })),
      ...('origin' in t ? { origin: t.origin as 'personal_mistake', sourceConceptTitle: (t as { sourceConceptTitle?: string }).sourceConceptTitle } : {}),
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
  personalSources: readonly PersonalMistakeDrillSource[] = [],
): unknown {
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  const taskId = typeof raw.taskId === 'string' ? raw.taskId : '';
  const payload = raw.payload && typeof raw.payload === 'object' ? (raw.payload as Record<string, unknown>) : null;
  if (!kind || !taskId || !payload) throw new MicroDrillInputError(400, '微练核验参数不完整。');
  const personal = personalSources.length && taskId.startsWith('personal:')
    ? buildPersonalMicroDrills(personalSources)
    : { firstStep: [], partialRelay: [] };

  if (kind === 'fault_microcard') {
    if (!taskId.startsWith('drip:') || taskId.length > 200) throw new MicroDrillInputError(400, '错因微卡标识无效。');
    const conceptId = typeof payload.conceptId === 'string' ? payload.conceptId.trim() : '';
    const selfCheck = payload.selfCheck;
    if (!conceptId || conceptId.length > 160 || (selfCheck !== 'recalled' && selfCheck !== 'hesitated' && selfCheck !== 'missed')) {
      throw new MicroDrillInputError(400, '错因微卡回忆自检参数无效。');
    }
    const stabilized = selfCheck === 'recalled';
    return {
      kind: 'fault_microcard' as const,
      taskId,
      conceptId,
      verdict: stabilized ? ('correct' as const) : selfCheck === 'hesitated' ? ('unknown' as const) : ('incorrect' as const),
      stabilized,
      autoWritesMastery: false as const,
      explanation: stabilized
        ? '已记录本次碎片回忆稳固（不自动写入独立掌握度；建议顺势回攻 1 道同构变式完成独立检验）。'
        : '已记录本次碎片回顾，稍后可再次回忆，不锁定任何高阶任务。',
    };
  }
  if (kind === 'first_step') {
    const spec = [...personal.firstStep, ...FIRST_STEP_TASKS].find(t => t.taskId === taskId);
    if (!spec) throw new MicroDrillInputError(404, '找不到指定的首步微练题。');
    if (typeof payload.selectedStepId !== 'string') throw new MicroDrillInputError(400, '缺少首步选项。');
    const highlighted = Array.isArray(payload.highlightedConditionIds)
      ? payload.highlightedConditionIds.filter((v): v is string => typeof v === 'string') : [];
    return evaluateFirstStepCommit(spec, { selectedStepId: payload.selectedStepId, highlightedConditionIds: highlighted });
  }
  if (kind === 'partial_relay') {
    const spec = [...personal.partialRelay, ...PARTIAL_RELAY_TASKS].find(t => t.taskId === taskId);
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

export type MicroDrillKind =
  | 'first_step'
  | 'partial_relay'
  | 'dual_source'
  | 'predict_verify'
  | 'sensory_anchor'
  | 'blind_diff'
  | 'fault_microcard';

export type MicroDrillOutcome = 'correct' | 'partial' | 'incorrect' | 'unknown';

export type MicroDrillProgressRecord = {
  readonly kind: MicroDrillKind;
  readonly taskId: string;
  readonly day: string;
  readonly recordedAt?: string;
  readonly outcome: MicroDrillOutcome;
  readonly diagnosedStage?: string;
  readonly conceptId?: string;
};

export type MicroDrillTodayProgress = {
  readonly day: string;
  readonly completedTaskIds: readonly string[];
  readonly completedCount: number;
  readonly totalTaskCount: number;
  readonly passedTaskIds: readonly string[];
  readonly recentFaultStages: readonly string[];
};

const MICRO_DRILL_MARKER = '[micro-drill:v1] ';
const KIND_LABELS: Readonly<Record<MicroDrillKind, string>> = {
  first_step: 'A2 只做第一步',
  partial_relay: 'A3 半成品接力',
  dual_source: 'A5 双源鉴证',
  predict_verify: 'A6 先锁预测',
  sensory_anchor: 'A7 2D 感官锚点',
  blind_diff: 'A8 双稿盲审',
  fault_microcard: 'N6.2 错因微卡',
};
const OUTCOME_LABELS: Readonly<Record<MicroDrillOutcome, string>> = {
  correct: '通过',
  partial: '部分通过',
  incorrect: '未通过',
  unknown: '待确认',
};
const ALL_CATALOG_TASK_IDS = new Set<string>([
  ...FIRST_STEP_TASKS.map(t => t.taskId),
  ...PARTIAL_RELAY_TASKS.map(t => t.taskId),
  ...DUAL_SOURCE_TASKS.map(t => t.taskId),
  ...PREDICT_VERIFY_TASKS.map(t => t.taskId),
  ...SENSORY_TASKS.map(t => t.taskId),
  ...BLIND_DIFF_TASKS.map(d => d.duelId),
]);
const PERSONAL_TASK_ID_RE = /^personal:(?:a2|a3):[A-Za-z0-9:_-]{3,180}$/;
const DRIP_TASK_ID_RE = /^drip:[A-Za-z0-9:_-]{3,190}$/;

function isRecognizedMicroDrillTaskId(kind: string, taskId: string): boolean {
  if (kind === 'fault_microcard') return DRIP_TASK_ID_RE.test(taskId);
  return ALL_CATALOG_TASK_IDS.has(taskId) || PERSONAL_TASK_ID_RE.test(taskId);
}

export function microDrillDayFor(nowIso: string, rawTimeZone?: string | null): string {
  const tz = typeof rawTimeZone === 'string' && rawTimeZone.trim().length > 0 ? rawTimeZone.trim() : 'Asia/Shanghai';
  return isoDayAt(nowIso, tz) ?? isoDayAt(nowIso, 'Asia/Shanghai') ?? nowIso.slice(0, 10);
}

/**
 * Build a deterministic `activity.studyRecord` payload for a formal micro-drill submission.
 * Strictly returns `null` for `explore` / `draft` / `post_reveal_exploration` probes so trial runs
 * never contaminate persisted learning records or Today progress.
 */
export function buildMicroDrillStudyRecord(
  raw: Record<string, unknown>,
  evaluation: unknown,
  day: string,
  recordedAt?: string,
): { readonly title: string; readonly text: string; readonly record: MicroDrillProgressRecord } | null {
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  const taskId = typeof raw.taskId === 'string' ? raw.taskId : '';
  if (!(kind in KIND_LABELS) || !isRecognizedMicroDrillTaskId(kind, taskId)) return null;
  const payload = raw.payload && typeof raw.payload === 'object' ? (raw.payload as Record<string, unknown>) : {};
  const ev = evaluation && typeof evaluation === 'object' ? (evaluation as Record<string, unknown>) : {};
  if (raw.mode === 'explore' || raw.mode === 'draft') return null;
  if (kind === 'sensory_anchor' && (payload.mode === 'explore' || payload.mode === 'draft' || ev.mode === 'explore')) return null;
  if (kind === 'predict_verify' && payload.phase === 'post_reveal_exploration') return null;

  let outcome: MicroDrillOutcome = 'unknown';
  if (ev.verdict === 'correct' || ev.verdict === 'incorrect' || ev.verdict === 'unknown') {
    outcome = ev.verdict;
  } else if (typeof ev.matched === 'boolean') {
    outcome = ev.matched ? 'correct' : typeof ev.scoreNorm === 'number' && ev.scoreNorm > 0 ? 'partial' : 'incorrect';
  } else if (typeof ev.verdictHit === 'boolean' && typeof ev.divergenceHit === 'boolean') {
    outcome = ev.verdictHit && ev.divergenceHit ? 'correct' : ev.verdictHit || ev.divergenceHit ? 'partial' : 'incorrect';
  }
  const diagnosedStage =
    typeof ev.diagnosedStage === 'string' && ev.diagnosedStage.trim()
      ? ev.diagnosedStage.trim()
      : typeof ev.confusionSignal === 'string' && ev.confusionSignal.trim()
        ? ev.confusionSignal.trim()
        : typeof ev.diagnosis === 'string' && ev.diagnosis !== 'verified_corroboration' && ev.diagnosis.trim()
          ? ev.diagnosis.trim()
          : undefined;
  const conceptId =
    kind === 'fault_microcard' && typeof ev.conceptId === 'string' && ev.conceptId.trim()
      ? ev.conceptId.trim()
      : undefined;
  const typedKind = kind as MicroDrillKind;
  const record: MicroDrillProgressRecord = {
    kind: typedKind,
    taskId,
    day,
    ...(recordedAt ? { recordedAt } : {}),
    outcome,
    ...(diagnosedStage ? { diagnosedStage } : {}),
    ...(conceptId ? { conceptId } : {}),
  };
  const title = `微练 · ${KIND_LABELS[typedKind]} · ${taskId}`;
  const stageSuffix = diagnosedStage ? `（诊断：${diagnosedStage}）` : '';
  const text = `结果：${OUTCOME_LABELS[outcome]}${stageSuffix} · 形态：${KIND_LABELS[typedKind]} · 题目：${taskId}\n${MICRO_DRILL_MARKER}${JSON.stringify(record)}`;
  return { title, text, record };
}

export function parseMicroDrillStudyRecord(text: string): MicroDrillProgressRecord | null {
  const idx = text.lastIndexOf(MICRO_DRILL_MARKER);
  if (idx < 0) return null;
  const line = text.slice(idx + MICRO_DRILL_MARKER.length).split('\n', 1)[0]?.trim();
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (
      typeof parsed.kind !== 'string' ||
      !(parsed.kind in KIND_LABELS) ||
      typeof parsed.taskId !== 'string' ||
      !isRecognizedMicroDrillTaskId(parsed.kind, parsed.taskId) ||
      typeof parsed.day !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(parsed.day) ||
      (parsed.outcome !== 'correct' &&
        parsed.outcome !== 'partial' &&
        parsed.outcome !== 'incorrect' &&
        parsed.outcome !== 'unknown')
    ) {
      return null;
    }
    return {
      kind: parsed.kind as MicroDrillKind,
      taskId: parsed.taskId,
      day: parsed.day,
      ...(typeof parsed.recordedAt === 'string' && parsed.recordedAt.trim()
        ? { recordedAt: parsed.recordedAt.trim() }
        : {}),
      outcome: parsed.outcome,
      ...(typeof parsed.diagnosedStage === 'string' && parsed.diagnosedStage.trim()
        ? { diagnosedStage: parsed.diagnosedStage.trim() }
        : {}),
      ...(typeof parsed.conceptId === 'string' && parsed.conceptId.trim()
        ? { conceptId: parsed.conceptId.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

export function countStabilizedMicrocardsByDrip(
  records: readonly MicroDrillProgressRecord[],
): ReadonlyMap<string, number> {
  const latest = new Map<string, { readonly stamp: string; readonly outcome: MicroDrillOutcome }>();
  for (const record of records) {
    if (record.kind !== 'fault_microcard' || !record.taskId.startsWith('drip:')) continue;
    const stamp = record.recordedAt ?? record.day;
    const prev = latest.get(record.taskId);
    if (!prev || stamp >= prev.stamp) {
      latest.set(record.taskId, { stamp, outcome: record.outcome });
    }
  }
  const counts = new Map<string, number>();
  for (const [dripId, state] of latest) {
    if (state.outcome === 'correct') counts.set(dripId, 1);
  }
  return counts;
}

export function summarizeMicroDrillProgress(
  records: readonly MicroDrillProgressRecord[],
  day: string,
  extraTaskIds: readonly string[] = [],
): MicroDrillTodayProgress {
  const validIds = new Set<string>([...ALL_CATALOG_TASK_IDS, ...extraTaskIds]);
  const completed = new Set<string>();
  const passed = new Set<string>();
  const stages = new Set<string>();
  for (const record of records) {
    if (record.kind === 'fault_microcard') continue;
    if (record.day !== day || !validIds.has(record.taskId)) continue;
    completed.add(record.taskId);
    if (record.outcome === 'correct') passed.add(record.taskId);
    if (record.outcome !== 'correct' && record.diagnosedStage) stages.add(record.diagnosedStage);
  }
  const completedTaskIds = [...completed].sort();
  return {
    day,
    completedTaskIds,
    completedCount: completedTaskIds.length,
    totalTaskCount: validIds.size,
    passedTaskIds: [...passed].sort(),
    recentFaultStages: [...stages].sort(),
  };
}

export function openMicroDrillHost<Tx>(ports: {
  snapshot<T>(run: (tx: Tx) => Promise<T>): Promise<T>;
  clientRequest(value: unknown): string;
  makeError(status: number, message: string): Error;
  read(tx: Tx): Pick<ReadContext, 'fact'>;
  studyRecords(tx: Tx): AsyncIterable<FactSnapshot>;
  studyRecordText(fact: FactSnapshot): string;
  personalSources(tx: Tx, limit?: number): Promise<readonly PersonalMistakeDrillSource[]>;
  sensory: Parameters<typeof evaluateMicroDrillSubmission>[1];
  record: ((requestId: string, id: FactId, data: { title: string; text: string }) => Promise<unknown>) | null;
}) {
  return {
    async catalog(timeZone: string | null) {
      const today = microDrillDayFor(new Date().toISOString(), timeZone);
      const { records, personalSources } = await ports.snapshot(async tx => {
        const records: MicroDrillProgressRecord[] = [];
        for await (const fact of ports.studyRecords(tx)) {
          try {
            const parsed = parseMicroDrillStudyRecord(ports.studyRecordText(fact));
            if (parsed) records.push(parsed);
          } catch { /* ignore non-micro-drill study records */ }
        }
        return { records, personalSources: await ports.personalSources(tx).catch(() => []) };
      });
      const catalog = listMicroDrillCatalog(personalSources);
      const extraTaskIds = [...catalog.firstStep, ...catalog.partialRelay].map(t => t.taskId);
      const todayProgress = summarizeMicroDrillProgress(records, today, extraTaskIds);
      return { ...catalog, completedTaskIds: todayProgress.completedTaskIds, todayProgress };
    },
    async evaluate(raw: Record<string, unknown>) {
      const requestId = raw.requestId === undefined ? null : ports.clientRequest(raw.requestId);
      const personalSources = typeof raw.taskId === 'string' && raw.taskId.startsWith('personal:')
        ? await ports.snapshot(tx => ports.personalSources(tx, 50)).catch(() => []) : [];
      let outcome: unknown;
      try { outcome = evaluateMicroDrillSubmission(raw, ports.sensory, personalSources); }
      catch (error) {
        if (error instanceof MicroDrillInputError) throw ports.makeError(error.status, error.message);
        throw error;
      }
      let recordedAt: string | undefined = new Date().toISOString();
      let day = microDrillDayFor(recordedAt, typeof raw.timeZone === 'string' ? raw.timeZone : null);
      const recordId = requestId ? factId(stableId('micro-drill-evidence', requestId)) : null;
      if (recordId && ports.record) {
        const existing = await ports.snapshot(async tx => {
          try { return parseMicroDrillStudyRecord(ports.studyRecordText(await ports.read(tx).fact(recordId, { mode: 'following' }))); }
          catch { return null; }
        });
        if (existing) {
          day = existing.day;
          recordedAt = existing.recordedAt;
        }
      }
      const record = requestId && ports.record ? buildMicroDrillStudyRecord(raw, outcome, day, recordedAt) : null;
      if (!record || !requestId || !recordId || !ports.record) {
        return outcome && typeof outcome === 'object' ? { ...(outcome as Record<string, unknown>), persisted: false } : outcome;
      }
      await ports.record(requestId, recordId, { title: record.title, text: record.text });
      return { ...(outcome as Record<string, unknown>), persisted: true, recordId };
    },
  };
}
