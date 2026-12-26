import { describe, expect, it } from 'vitest';
import { assessmentRef, singleItemAssessment } from './test/fixtures/assessment.ts';
import {
  applyOpenCritiqueRecheck, assertUngradableDimensionsMasteryFree, assessmentResult,
  openCritiqueValue, type OpenCritique,
} from './views/assessment-values.ts';
import { assertNoUngradableScoreLeak } from './views/evidence.ts';
import { workbookAssessmentResult, workbookCritiqueDefinition } from './views/workbook-values.ts';
import {
  formalItemCriteriaV2, eventAttributedKcIds, eventKcOutcome,
} from '@mangekyo/module-learner/views/evidence-slice-v2';
import { critiqueRevision, verifiedWorkbookCritique } from './views/workbook-operations.ts';

const check = (
  checkId: string, label: string, state: 'gap' | 'met' | 'unknown', observation: string,
  quote?: string, followUpPrompt?: string,
) => ({
  checkId, label, state, observation, ...(quote && { anchor: { quote } }), ...(followUpPrompt && { followUpPrompt }),
});
const dimension = (dimension: string, reason: string) => ({
  dimension, state: 'unknown' as const, countsTowardMastery: false as const, reason,
});
const critiqueOf = (value: unknown, draft: string): OpenCritique =>
  openCritiqueValue(JSON.parse(JSON.stringify(value)), draft);

// 长稿保留唯一原文锚点，避免重复段落掩盖引用错位。
const draft = (count: number, body: string) => {
  const extra = Array.from({ length: count }, (_, i) => `补充说明 ${i + 1}：核对依据、材料来源及限制条件。请保留原稿中其余段落的个人表述。`);
  return [body, ...extra].join('\n');
};

const citation = '这一判断主要来自材料中“商贾辐辏”的记载';
const gap = '材料没有提到赋役制度改革，所以我认为赋役制度与市镇兴衰无关';
const humanitiesDraft = draft(17, `商品经济是市镇繁荣的唯一原因。\n${citation}。\n此外，${gap}。\n综上只需经济解释。`);
const humanities = {
  verifiableChecks: [
    check('citation', '材料引用准确性', 'gap', '材料未给出排他性结论。', citation, '如何排除非经济因素？'),
    check('causal-leap', '论证因果跳跃', 'gap', '未提及不等于无关。', gap, '还需要哪条证据？'),
    check('scope', '论点边界一致性', 'met', '结论与首句一致。'),
  ],
  ungradableDimensions: [dimension('行文感染力', '审美无法客观判分'), dimension('立意巧思', '立意没有客观标准')],
};

const labDraft = draft(19, '用伏安法测量电阻，电流表量程为 0-0.6A。\n短接变阻器，并预计电流约为 5A。\n仅测一次，没有设置对照组。');
const lab = {
  verifiableChecks: [
    check('range', '器材量程与安全边界', 'gap', '预期电流超过量程。', '并预计电流约为 5A', '如何限流？'),
    check('control', '对照组缺失', 'gap', '缺少对照。', '没有设置对照组', '如何补充对照？'),
    check('variable', '控制变量冲突', 'unknown', '未记录环境温度。'),
  ],
  ungradableDimensions: [dimension('方案优雅度', '方案优雅度无法客观判分')],
};

describe('MAN-107 开放作答「可核验事实 × unknown 诚实分轨」契约', () => {
  it('主观维度若被写成可判分状态或计入掌握度则直接拒绝', () => {
    const withDimension = (patch: object) => critiqueOf({
      verifiableChecks: humanities.verifiableChecks,
      ungradableDimensions: [{ ...humanities.ungradableDimensions[0]!, ...patch }],
    }, humanitiesDraft);
    expect(() => withDimension({ state: 'met' })).toThrow('保持 unknown');
    expect(() => withDimension({ countsTowardMastery: true })).toThrow('永不计入掌握度');
    expect(() => withDimension({ earned: 3 })).toThrow('字段无效');
    const subjective = humanities.ungradableDimensions[0]!;
    expect(() => assertUngradableDimensionsMasteryFree([subjective])).not.toThrow();
    const forged = { ...subjective, countsTowardMastery: true as unknown as false };
    expect(() => assertUngradableDimensionsMasteryFree([forged])).toThrow('cognition@6.1');
  });

  it('硬上限：每轮最多 3 处原稿锚点，且锚点必须是原稿逐字句段并带 1 个改法追问', () => {
    const many = Array.from({ length: 4 }, (_, i) => ({ ...lab.verifiableChecks[0]!, checkId: `c${i}` }));
    const checkDraft = (verifiableChecks: unknown[]) =>
      critiqueOf({ verifiableChecks, ungradableDimensions: [] }, labDraft);
    expect(() => checkDraft(many)).toThrow('最多 3 处原稿锚点');
    expect(checkDraft(many.slice(0, 3)).verifiableChecks).toHaveLength(3);
    const withAnchor = (patch: object) => checkDraft([{ ...lab.verifiableChecks[0]!, ...patch }]);
    expect(() => withAnchor({ anchor: { quote: '材料中不存在的句子' } })).toThrow('逐字句段');
    expect(() => withAnchor({ followUpPrompt: undefined })).toThrow('1 个指向具体改法的追问');
    // 无锚点的客观核查不受 3 处上限约束
    const noAnchor = Array.from({ length: 5 }, (_, i) => ({ ...lab.verifiableChecks[2]!, checkId: `n${i}` }));
    expect(checkDraft(noAnchor).verifiableChecks).toHaveLength(5);
  });

  it('防代写硬守卫：允许短稿批注，拒绝全文改写范文', () => {
    const longDraft = '原'.repeat(400);
    const review = (observation: string, draft = longDraft, followUp?: string) => critiqueOf({
      verifiableChecks: [check('c1', '核查', 'gap', observation, undefined, followUp)],
      ungradableDimensions: [],
    }, draft);
    for (const draft of [longDraft, '短原稿']) {
      expect(() => review('观'.repeat(120), draft, '改？')).not.toThrow();
    }
    for (const phrase of ['以下是为您重写', '修改后的完整版本', '完整改写稿', 'here is the rewritten']) {
      expect(() => review(phrase, longDraft, '改？')).toThrow('全文代写');
    }
    const paragraph = '段'.repeat(40);
    expect(() => review([paragraph, paragraph].join('\n\n'))).toThrow('一个自然段');
  });

  it('ungradable 维度永不进入 cognition@6.1 掌握度折算（投影层硬守卫）', () => {
    const projected = formalItemCriteriaV2([
      { criterionId: 'citation', state: 'scored', earned: 2, maximum: 2,
        kcLinks: [{ kcId: 'kc1', weight: 1, role: 'target', source: 'authored' }] },
      { criterionId: 'prose', state: 'qualitative', ungradable: true,
        kcLinks: [{ kcId: 'kc2', weight: 1, role: 'target', source: 'authored' }] },
    ]);
    expect(projected.criteria.map(criterion => criterion.criterion_id)).toEqual(['citation']);
    expect(projected.scoreNorm).toBe(1);
    expect(projected.outcome).toBe('correct');
    expect(eventAttributedKcIds({ criteria: projected.criteria })).toEqual(['kc1']);
    expect(eventKcOutcome({ criteria: projected.criteria }, 'kc2')).toBe('unknown');
    const prose = { criterionId: 'prose', state: 'qualitative', ungradable: true } as const;
    for (const forged of [prose, { ...prose, state: 'scored' as const, maximum: 2 }]) {
      expect(() => formalItemCriteriaV2([{ ...forged, earned: 1 }]), forged.state).toThrow('cognition@6.1');
    }
    expect(formalItemCriteriaV2([prose]).criteria).toEqual([]);
    const checkScore = (score: { score_norm?: number }) => assertNoUngradableScoreLeak([
      {
        ref: 'r1', rev: 1, occurred_at: '2026-01-01T00:00:00.000Z', concept_ids: [],
        item_novelty: 'same', help_level: 'independent',
        outcome: 'unknown', claim_ids: [], attribution_status: 'criterion',
        criteria: [{ criterion_id: 'prose', input_refs: [], earned: 0, maximum: null, outcome: 'unknown', ...score,
          kc_links: [], evaluator: { id: 'e', version: '1' } }],
      },
    ] as never);
    expect(() => checkScore({})).not.toThrow();
    expect(() => checkScore({ score_norm: 0.8 })).toThrow('cognition@6.1');
  });

  it('无冻结满分的条目禁止 scored，双轨批注也不得携带 score', () => {
    const input = { slotId: 'draft', path: '' };
    const source = { kind: 'product-rubric' as const, ref: assessmentRef(32), path: '/rubric' };
    const { release, refs, submitText } = singleItemAssessment('essay', [{
      criterionId: 'prose', inputs: [input], maximum: null, source, missingEvidence: 'allow-qualitative',
      evaluator: { id: 'workbook-text-rubric', version: '1' }, parameters: {},
    }], { promptRef: true });
    const submission = submitText(humanitiesDraft);
    const result = (outcome: object) => assessmentResult({
      ...refs, outcomes: [{ itemId: 'essay', criterionId: 'prose', evidence: [input], ...outcome }],
    }, release, submission);
    expect(() => result({ state: 'scored', earned: 0 })).toThrow('保持 unknown');
    expect(result({ state: 'qualitative', feedback: '仅客观核查' }).outcomes[0]?.state).toBe('qualitative');
    const review = { verdict: 'partial', feedback: '双轨批注', evidence: ['商贾辐辏'], trace: [], critique: humanities };
    expect(workbookAssessmentResult(review, humanitiesDraft).critique?.ungradableDimensions).toHaveLength(2);
    const scored = { ...review, score: { earned: 1, maximum: 4 }, feedback: '伪总分' };
    expect(() => workbookAssessmentResult(scored, humanitiesDraft)).toThrow('伪总分');
  });

  it('拒绝模型擅自替换题面维度、伪造修订历史或修改锚点外的原文', () => {
    const definition = workbookCritiqueDefinition('@check range | 器材量程与安全边界\n@unknown 方案优雅度')!;
    const raw = { ...lab, verifiableChecks: lab.verifiableChecks.slice(0, 1) };
    const critique = verifiedWorkbookCritique(definition, raw, labDraft);
    expect(() => verifiedWorkbookCritique(definition, lab, labDraft)).toThrow('题面声明');
    const replaced = { ...definition, ungradableDimensions: ['其他'] };
    expect(() => verifiedWorkbookCritique(replaced, raw, labDraft)).toThrow('题面声明');
    const revised = labDraft.replace('5A', '0.3A');
    const revision = critiqueRevision(critique, 'range', labDraft, revised);
    expect(revision.replacement).toBe('并预计电流约为 0.3A');
    expect(() => critiqueRevision(critique, 'range', labDraft, revised + '另改一段')).toThrow('只修改');
    const once = applyOpenCritiqueRecheck(critique, {
      checkId: 'range', previousQuote: '并预计电流约为 5A', revisedQuote: revision.replacement,
      state: 'met', observation: '已修改', checkedAt: '2026-01-03T00:00:00.000Z',
    });
    expect(() => verifiedWorkbookCritique(definition, once, revised)).toThrow('题面声明');
    expect(critiqueRevision(once, 'range', labDraft, revised.replace('0.3A', '0.2A')).replacement).toBe('并预计电流约为 0.2A');
  });
});
