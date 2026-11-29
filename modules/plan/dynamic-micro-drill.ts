import type { FirstStepTaskSpec } from './first-step-and-blind-diff.ts';
import type { PartialSolutionRelaySpec } from './partial-solution-relay.ts';

export type PersonalMistakeDrillSource = {
  readonly attemptId: string;
  readonly questionId: string;
  readonly prompt: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly errorStage: 'reading' | 'modeling' | 'strategy' | 'execution' | 'expression';
};

export type PersonalFirstStepTaskSpec = FirstStepTaskSpec & {
  readonly origin: 'personal_mistake';
  readonly sourceConceptId: string;
  readonly sourceConceptTitle: string;
  readonly sourcePrompt: string;
};

export type PersonalPartialRelayTaskSpec = PartialSolutionRelaySpec & {
  readonly origin: 'personal_mistake';
  readonly sourceConceptId: string;
  readonly sourceConceptTitle: string;
};

export type PersonalMicroDrillBundle = {
  readonly firstStep: readonly PersonalFirstStepTaskSpec[];
  readonly partialRelay: readonly PersonalPartialRelayTaskSpec[];
};

const STAGE_COPY: Readonly<Record<
  PersonalMistakeDrillSource['errorStage'],
  {
    readonly validFirst: string;
    readonly validExpl: string;
    readonly flawFirst: string;
    readonly flawStage: 'reading' | 'modeling' | 'strategy';
    readonly flawExpl: string;
    readonly relayGiven: string;
    readonly relayValid: string;
    readonly relayBad: string;
  }
>> = {
  reading: {
    validFirst: '先逐条圈出题干中的隐含限定条件与范围约束，再决定下一步变形',
    validExpl: '你此前在这类题上属于审题漏条件，首步先锁定限定条件能直接堵住复发。',
    flawFirst: '直接按常见套路列式求解，稍后再回头核对题干条件',
    flawStage: 'reading',
    flawExpl: '跳过题干限定条件直接代入套路，极易再次漏掉关键前提。',
    relayGiven: '已抄录题干核心对象，下一步进入条件转化',
    relayValid: '先把隐含约束（定义域、方向或边界条件）写成显式不等式再联立',
    relayBad: '忽略边界约束直接化简主方程',
  },
  modeling: {
    validFirst: '先核对核心概念的适用前提与等价转化边界，再建立关系式',
    validExpl: '你此前在概念建模阶段失分，首步先验适用前提可避免模型套错。',
    flawFirst: '直接套用记忆最深的公式模板，不做前提校验',
    flawStage: 'modeling',
    flawExpl: '未校验概念模型适用条件就套公式，正是建模错步的根源。',
    relayGiven: '已识别本题涉及的核心概念，准备列出定量关系',
    relayValid: '先写明概念成立前提与变量取值范围，再写等价关系式',
    relayBad: '直接写出简化结论而不验证前提是否满足',
  },
  strategy: {
    validFirst: '先对比两种可行切入路径（如正面推导 vs 逆向/特值验证），选定主策略',
    validExpl: '针对思路卡壳，先显式比较路径能减少盲目试错。',
    flawFirst: '想到哪一步算哪一步，不做整体路径预判',
    flawStage: 'strategy',
    flawExpl: '缺乏路径预判容易在中途陷入复杂变形而卡壳。',
    relayGiven: '已完成题目条件整理，处于切入方法选择节点',
    relayValid: '明确目标量与已知量的桥梁变量，选定可收口的转换方向',
    relayBad: '对所有已知式无目标展开消元',
  },
  execution: {
    validFirst: '先列出关键易错符号与分步检查点，再动笔逐步演算',
    validExpl: '针对计算与执行失误，首步预设检查点能显著降低符号和变形翻车率。',
    flawFirst: '跳步心算合并多项变形，追求一次写出最终式',
    flawStage: 'strategy',
    flawExpl: '跳步合并会放大执行环节的符号与系数错误。',
    relayGiven: '已完成正确建模与策略选定，进入关键演算衔接步',
    relayValid: '拆成单步等价变形，并回检每步符号与系数守恒',
    relayBad: '省略中间化简直接写出经验结果',
  },
  expression: {
    validFirst: '先明确最终答案需交代的逻辑依据与规范表述要点，再展开书写',
    validExpl: '针对表达规范丢分，先定表述骨架可避免漏写关键判定依据。',
    flawFirst: '只写核心算式与最终数值，略去判定条件说明',
    flawStage: 'reading',
    flawExpl: '省去必要判定依据会在规范作答中持续失分。',
    relayGiven: '已完成主体推导，准备收尾写出规范结论',
    relayValid: '补齐前提满足说明、单位/区间边界与完整结论句',
    relayBad: '仅保留草稿式数值结果直接交卷',
  },
};

function clipPrompt(prompt: string, max = 96): string {
  const clean = prompt.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * Deterministically builds zero-spoiler A2 (first-step) and A3 (partial-relay) micro-drills
 * from the learner's own recent mistake witnesses so Today's workbench trains real sticking points.
 */
export function buildPersonalMicroDrills(
  sources: readonly PersonalMistakeDrillSource[],
): PersonalMicroDrillBundle {
  const firstStep: PersonalFirstStepTaskSpec[] = [];
  const partialRelay: PersonalPartialRelayTaskSpec[] = [];
  const seenKeys = new Set<string>();

  for (const src of sources) {
    const key = `${src.attemptId}:${src.questionId}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const copy = STAGE_COPY[src.errorStage] ?? STAGE_COPY.modeling;
    const summary = clipPrompt(src.prompt, 84);
    const shortTitle = src.conceptTitle.trim() || '近期错题';

    firstStep.push({
      taskId: `personal:a2:${src.attemptId}:${src.questionId}`,
      origin: 'personal_mistake',
      sourceConceptId: src.conceptId,
      sourceConceptTitle: shortTitle,
      sourcePrompt: summary,
      promptConditions: [
        { id: 'pc-topic', text: `核心概念：${shortTitle}`, critical: true },
        { id: 'pc-prompt', text: `原题切面：${summary}`, critical: true },
        { id: 'pc-stage', text: '注意先排除上次踩坑的动作惯性', critical: false },
      ],
      options: [
        { id: 'p-valid', label: copy.validFirst, status: 'valid', explanation: copy.validExpl },
        {
          id: 'p-flaw',
          label: copy.flawFirst,
          status: 'distractor',
          failureStage: copy.flawStage,
          explanation: copy.flawExpl,
        },
        {
          id: 'p-sketch',
          label: '先用特例/草图试探边界再决定切入方向',
          status: 'ambiguous',
          explanation: '草图探索不构成错误，保守记为待确认（unknown）。',
        },
      ],
    });

    partialRelay.push({
      taskId: `personal:a3:${src.attemptId}:${src.questionId}`,
      origin: 'personal_mistake',
      sourceConceptId: src.conceptId,
      sourceConceptTitle: shortTitle,
      targetConceptId: src.conceptId,
      targetFacet: `personal_${src.errorStage}`,
      prompt: `围绕你的近期错题「${shortTitle}」（${summary}），完成关键易错衔接步。`,
      givenSteps: [{ stepId: 'pg1', label: '已稳住前序步骤', body: copy.relayGiven }],
      targetSlotPrompt: '选择能避开上次错步的关键衔接动作',
      options: [
        { id: 'pr-valid', label: copy.relayValid, status: 'valid', explanation: copy.validExpl },
        { id: 'pr-bad', label: copy.relayBad, status: 'distractor', explanation: copy.flawExpl },
        { id: 'pr-amb', label: '先口头复述思路方向，暂不落笔展开', status: 'ambiguous', explanation: '未展开具体承接动作，保守记为 unknown。' },
      ],
    });
  }

  return { firstStep, partialRelay };
}
