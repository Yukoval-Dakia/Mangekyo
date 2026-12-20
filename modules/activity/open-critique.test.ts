import { describe, expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import {
  applyOpenCritiqueRecheck,
  assertUngradableDimensionsMasteryFree,
  assessmentRelease,
  assessmentResult,
  assessmentSubmission,
  openCritiqueValue,
  type OpenCritique,
} from './views/assessment-values.ts';
import { assertNoUngradableScoreLeak } from './views/evidence.ts';
import { workbookAssessmentResult, workbookCritiqueDefinition } from './views/workbook-values.ts';
import { formalItemCriteriaV2, eventAttributedKcIds, eventKcOutcome } from '@mangekyo/module-learner/views/evidence-slice-v2';
import { critiqueRevision, verifiedWorkbookCritique } from './views/workbook-operations.ts';

const ref = (suffix: number, rev = 1) => ({ id: factId(`01ARZ3NDEKTSV4RRFFQ69G5F${suffix}`), rev: rev as Revision });
const releaseRef = ref(30);
const submissionRef = ref(31);
const source = { kind: 'product-rubric' as const, ref: ref(32), path: '/rubric' };

const check = (checkId: string, label: string, state: 'gap' | 'met' | 'unknown', observation: string,
  anchor?: { quote: string }, followUpPrompt?: string) => ({
  checkId, label, state, observation, ...(anchor && { anchor }), ...(followUpPrompt && { followUpPrompt }),
});
const dimension = (dimension: string, reason: string) => ({
  dimension, state: 'unknown', countsTowardMastery: false, reason,
});
const critiqueOf = (value: unknown, draft: string) => openCritiqueValue(JSON.parse(JSON.stringify(value)), draft);

// 用编号段落保留长稿和多段定位场景，锚点只出现一次。
const supplement = (count: number, body: string) =>
  Array.from({ length: count }, (_, i) => `补充说明 ${i + 1}：${body}`);

// 人文史论开放论述（数据驱动，0 行学科硬编码）
const humanitiesDraft = [
  '材料指出江南市镇在明代后期迅速兴起。我据此认为商品经济的发展是市镇繁荣的唯一原因，因为商人聚居于市镇。',
  '这一判断主要来自材料中“商贾辐辏”的记载，我认为它足以证明经济因素压倒了政治与文化因素。',
  '此外，材料没有提到赋役制度改革，所以我认为赋役制度与市镇兴衰无关，这一点不需要再论证。',
  '综上，市镇的兴起完全可以用商品经济单线解释，行文力求铺陈华丽，立意追求翻案出奇。',
  ...supplement(10, '补充论据时应核对材料年代与口径，区分材料未涉及和事实上不存在，保留其余段落的个人表述。'),
].join('\n');
const humanities = {
  verifiableChecks: [
    check('citation', '材料引用准确性', 'gap',
      '原稿把“商贾辐辏”直接当作“唯一原因”的证据，材料并未给出排他性结论。',
      { quote: '这一判断主要来自材料中“商贾辐辏”的记载' },
      '你能否补一条材料中同样存在的非经济因素，并说明为何它不足以推翻你的主线？'),
    check('causal-leap', '论证因果跳跃', 'gap',
      '“材料没有提到”被直接等同于“与市镇兴衰无关”，属于由缺证推出否定结论。',
      { quote: '材料没有提到赋役制度改革，所以我认为赋役制度与市镇兴衰无关' },
      '把这句改写成“材料未涉及”而不是“无关”，你还缺哪一条证据才能下否定结论？'),
    check('scope', '论点边界一致性', 'met',
      '结尾与首句的“唯一原因”表述一致，没有出现自相矛盾的收缩或扩张。'),
  ],
  ungradableDimensions: [
    dimension('行文感染力', '行文感染力属于审美判断，无法客观判分，保持 unknown，不计入掌握度。'),
    dimension('立意巧思', '立意巧思与翻案出奇没有可证伪的客观标准，保持 unknown，不计入掌握度。'),
  ],
};

// 理化实验设计开放任务（同一条代码路径，仅数据不同）
const labDraft = [
  '我设计用伏安法测定未知电阻的阻值。器材为 3V 电源、量程 0-0.6A 电流表、量程 0-3V 电压表、滑动变阻器与开关。',
  '电路中我把滑动变阻器全部短接，直接让电流通过未知电阻，并预计电流约为 5A。',
  '实验只设置待测电阻一个组别，没有设置对照组，也没有记录环境温度。',
  '我认为一次读数即可得出结论，方案尽量追求器材组合的优雅与简洁。',
  ...supplement(12, '补充实验时逐项检查仪表量程、接法和安全边界，记录温度、对照组与重复测量的误差。'),
].join('\n');
const lab = {
  verifiableChecks: [
    check('range', '器材量程与安全边界', 'gap',
      '3V 电源下预计 5A 电流已超出 0-0.6A 电流表量程，且滑动变阻器被短接缺少限流保护。',
      { quote: '并预计电流约为 5A' },
      '你打算把滑动变阻器接成限流还是分压？请给出使电流落回量程内的具体接法。'),
    check('control', '对照组缺失', 'gap',
      '方案只设置待测电阻一个组别，缺少可比较的对照或重复测量安排。',
      { quote: '实验只设置待测电阻一个组别，没有设置对照组' },
      '你准备增加哪一组对照或几次重复测量来排除偶然误差？'),
    check('variable', '控制变量冲突', 'unknown',
      '原稿未记录环境温度，温度对电阻的影响无法从文本中核验，保持 unknown。'),
  ],
  ungradableDimensions: [
    dimension('方案优雅度', '方案优雅度属于主观审美判断，无法客观判分，保持 unknown，不计入掌握度。'),
  ],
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
    expect(() => assertUngradableDimensionsMasteryFree([
      { dimension: '行文感染力', state: 'unknown', countsTowardMastery: false, reason: '审美无法客观判分' },
    ])).not.toThrow();
    expect(() => assertUngradableDimensionsMasteryFree([
      { dimension: '行文感染力', state: 'unknown', countsTowardMastery: true as unknown as false, reason: '伪装' },
    ])).toThrow('cognition@6.1');
  });

  it('硬上限：每轮最多 3 处原稿锚点，且锚点必须是原稿逐字句段并带 1 个改法追问', () => {
    const many = Array.from({ length: 4 }, (_, index) => ({
      checkId: `c${index}`, label: `核查 ${index}`, state: 'gap', observation: `观察 ${index}`,
      anchor: { quote: '并预计电流约为 5A' }, followUpPrompt: '你打算怎么改？',
    }));
    const checkDraft = (verifiableChecks: unknown[]) => critiqueOf({ verifiableChecks, ungradableDimensions: [] }, labDraft);
    expect(() => checkDraft(many)).toThrow('最多 3 处原稿锚点');
    expect(checkDraft(many.slice(0, 3)).verifiableChecks).toHaveLength(3);
    const withAnchor = (patch: object) => checkDraft([{ ...lab.verifiableChecks[0]!, ...patch }]);
    expect(() => withAnchor({ anchor: { quote: '材料中不存在的句子' } })).toThrow('逐字句段');
    expect(() => withAnchor({ followUpPrompt: undefined })).toThrow('1 个指向具体改法的追问');
    // 无锚点的客观核查不受 3 处上限约束
    const noAnchor = Array.from({ length: 5 }, (_, index) => ({
      checkId: `n${index}`, label: `无锚点核查 ${index}`, state: 'unknown', observation: `观察 ${index}`,
    }));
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
    // 对 ungradable 维度伪造分数必须被硬阻断
    expect(() => formalItemCriteriaV2([{ criterionId: 'prose', state: 'scored', earned: 1, maximum: 2, ungradable: true }]))
      .toThrow('cognition@6.1');
    expect(() => formalItemCriteriaV2([{ criterionId: 'prose', state: 'qualitative', earned: 1, ungradable: true }]))
      .toThrow('cognition@6.1');
    expect(formalItemCriteriaV2([{ criterionId: 'prose', state: 'qualitative', ungradable: true }]).criteria).toEqual([]);
    const checkScore = (score: { score_norm?: number }) => assertNoUngradableScoreLeak([
      {
        ref: 'r1', rev: 1, occurred_at: '2026-01-01T00:00:00.000Z', concept_ids: [], item_novelty: 'same', help_level: 'independent',
        outcome: 'unknown', claim_ids: [], attribution_status: 'criterion',
        criteria: [{ criterion_id: 'prose', input_refs: [], earned: 0, maximum: null, outcome: 'unknown', ...score,
          kc_links: [], evaluator: { id: 'e', version: '1' } }],
      },
    ] as never);
    expect(() => checkScore({})).not.toThrow();
    expect(() => checkScore({ score_norm: 0.8 })).toThrow('cognition@6.1');
  });

  it('无冻结满分的条目禁止 scored，双轨批注也不得携带 score', () => {
    const release = assessmentRelease({
      releaseRef,
      items: [{
        itemId: 'essay', promptRef: releaseRef,
        slots: [{ slotId: 'draft', schemaVersion: 'v1', fields: [{ path: '', kind: 'text' }] }],
        criteria: [{
          criterionId: 'prose', inputs: [{ slotId: 'draft', path: '' }], maximum: null,
          evaluator: { id: 'workbook-text-rubric', version: '1' }, source, missingEvidence: 'allow-qualitative', parameters: {},
        }],
      }],
    });
    const submission = assessmentSubmission({
      releaseRef, submissionRef,
      answers: [{ itemId: 'essay', slotId: 'draft', path: '', schemaVersion: 'v1', value: { kind: 'text', value: humanitiesDraft } }],
    }, release);
    const result = (outcome: object) => assessmentResult({
      releaseRef, submissionRef,
      outcomes: [{ itemId: 'essay', criterionId: 'prose', evidence: [{ slotId: 'draft', path: '' }], ...outcome }],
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
    expect(() => verifiedWorkbookCritique({ ...definition, ungradableDimensions: ['其他'] }, raw, labDraft)).toThrow('题面声明');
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

// 保持 OpenCritique 类型在编译期参与校验（防导出漂移）
const typeProbe: OpenCritique = { verifiableChecks: [], ungradableDimensions: [] };
void typeProbe;
