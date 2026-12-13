import { describe, expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import {
  applyOpenCritiqueRecheck, assertUngradableDimensionsMasteryFree, assessmentRelease, assessmentResult, assessmentSubmission,
  critiqueAnchorCap, openCritiqueValue, type OpenCritique,
} from './views/assessment-values.ts';
import { assertNoUngradableScoreLeak, activityEvidenceSlice } from './views/evidence.ts';
import { workbookAssessmentResult, workbookCritiqueDefinition } from './views/workbook-values.ts';
import { formalItemCriteriaV2, eventAttributedKcIds, eventKcOutcome } from '@mangekyo/module-learner/views/evidence-slice-v2';
import { critiqueRevision, mergeWorkbookCritiqueRecheck, verifiedWorkbookCritique } from './views/workbook-operations.ts';

const ref = (suffix: number, rev = 1) => ({ id: factId(`01ARZ3NDEKTSV4RRFFQ69G5F${suffix}`), rev: rev as Revision });
const releaseRef = ref(30);
const submissionRef = ref(31);
const source = { kind: 'product-rubric' as const, ref: ref(32), path: '/rubric' };

// 人文史论开放论述（数据驱动，0 行学科硬编码）
const humanitiesDraft = [
  '材料指出江南市镇在明代后期迅速兴起。我据此认为商品经济的发展是市镇繁荣的唯一原因，因为商人聚居于市镇。',
  '这一判断主要来自材料中“商贾辐辏”的记载，我认为它足以证明经济因素压倒了政治与文化因素。',
  '此外，材料没有提到赋役制度改革，所以我认为赋役制度与市镇兴衰无关，这一点不需要再论证。',
  '综上，市镇的兴起完全可以用商品经济单线解释，行文力求铺陈华丽，立意追求翻案出奇。',
  '补充说明一：材料同时记载了市镇学塾、祠庙与漕运码头的设置，这些内容在我的论证中只被一笔带过，尚未展开为有效论据。',
  '补充说明二：我在第二段曾经暗示交通便利也可能是因素之一，但没有继续追问它与商品经济之间的因果关系，留下了逻辑空档。',
  '补充说明三：我还引用了地方志中关于市镇人口增长的数字，却没有说明数字的年代与口径，因此证据的可比性仍然存疑。',
  '补充说明四：若要把“唯一原因”这一强命题立住，我需要逐一排除政治、文化与制度因素，而不是仅凭一条经济记载就完成排他论证。',
  '补充说明五：这一段刻意保留我原本的语气与判断，不做任何整段代写，只供后续逐句锚点批注与单点复核使用。',
  '补充说明六：我还要区分“材料没有提到”与“事实上不存在”这两种完全不同的论断，前者只反映材料边界，后者需要额外证据支持。',
  '补充说明七：在第三段我原本想用赋役制度作为反例，但因为没有核对史料出处，只能暂时标注为待核实，而不是直接写成定论。',
  '补充说明八：我计划在修改时只针对被批注的那一句下手，保留其余段落的个人语气，避免整篇被改写成统一模板腔。',
  '补充说明九：对于行文是否华丽、立意是否新奇，我不打算接受任何分数，因为这些判断没有可证伪的客观标准。',
  '补充说明十：这段留白用于容纳更多原稿句段，保证每处锚点批注都只针对局部，而不是把全文重写一遍。',
].join('\n');
const humanities = {
  verifiableChecks: [
    {
      checkId: 'citation', label: '材料引用准确性', state: 'gap',
      observation: '原稿把“商贾辐辏”直接当作“唯一原因”的证据，材料并未给出排他性结论。',
      anchor: { quote: '这一判断主要来自材料中“商贾辐辏”的记载' },
      followUpPrompt: '你能否补一条材料中同样存在的非经济因素，并说明为何它不足以推翻你的主线？',
    },
    {
      checkId: 'causal-leap', label: '论证因果跳跃', state: 'gap',
      observation: '“材料没有提到”被直接等同于“与市镇兴衰无关”，属于由缺证推出否定结论。',
      anchor: { quote: '材料没有提到赋役制度改革，所以我认为赋役制度与市镇兴衰无关' },
      followUpPrompt: '把这句改写成“材料未涉及”而不是“无关”，你还缺哪一条证据才能下否定结论？',
    },
    {
      checkId: 'scope', label: '论点边界一致性', state: 'met',
      observation: '结尾与首句的“唯一原因”表述一致，没有出现自相矛盾的收缩或扩张。',
    },
  ],
  ungradableDimensions: [
    { dimension: '行文感染力', state: 'unknown', countsTowardMastery: false, reason: '行文感染力属于审美判断，无法客观判分，保持 unknown，不计入掌握度。' },
    { dimension: '立意巧思', state: 'unknown', countsTowardMastery: false, reason: '立意巧思与翻案出奇没有可证伪的客观标准，保持 unknown，不计入掌握度。' },
  ],
};

// 理化实验设计开放任务（同一条代码路径，仅数据不同）
const labDraft = [
  '我设计用伏安法测定未知电阻的阻值。器材为 3V 电源、量程 0-0.6A 电流表、量程 0-3V 电压表、滑动变阻器与开关。',
  '电路中我把滑动变阻器全部短接，直接让电流通过未知电阻，并预计电流约为 5A。',
  '实验只设置待测电阻一个组别，没有设置对照组，也没有记录环境温度。',
  '我认为一次读数即可得出结论，方案尽量追求器材组合的优雅与简洁。',
  '补充说明一：我打算先闭合开关再调节滑片，但没有说明闭合前滑片应置于阻值最大处，这一步对电表安全至关重要。',
  '补充说明二：我只记录了电压与电流各一次读数，没有设计多次测量取平均值的步骤，也没有给出数据记录表格。',
  '补充说明三：我没有说明导线接触电阻与电表内阻对测量结果的影响，系统误差的来源尚未被识别。',
  '补充说明四：如果要比较不同温度下的阻值变化，我还需要补充恒温装置与温度计，否则温度仍是未受控制的变量。',
  '补充说明五：这一段刻意保留我原本的方案表述，不做任何整段代写，只供后续逐句锚点批注与单点复核使用。',
  '补充说明六：我计划把“量程是否安全”“是否有对照”“是否控制变量”分开核查，而不是用一个总分掩盖每一项的具体缺口。',
  '补充说明七：对于器材搭配是否优雅、电路布局是否美观，我不打算给出分数，因为这些判断没有可证伪的客观标准。',
  '补充说明八：我还需要说明读数时视线应与表盘垂直，否则视差会引入额外误差，这一点在原方案里完全没有提到。',
  '补充说明九：我计划在修改时只针对被批注的那一句下手，保留其余步骤的原始表述，避免整套方案被替换成标准答案。',
  '补充说明十：对于方案是否优雅、布局是否美观，我不打算接受任何分数，因为这些判断同样没有可证伪的客观标准。',
  '补充说明十一：这段留白用于容纳更多原稿句段，保证每处锚点批注都只针对局部，而不是把整套方案重写一遍。',
  '补充说明十二：我还需要补充器材清单的规格核对，确保每一件器材的量程与安全边界都能被逐条客观核验。',
].join('\n');
const lab = {
  verifiableChecks: [
    {
      checkId: 'range', label: '器材量程与安全边界', state: 'gap',
      observation: '3V 电源下预计 5A 电流已超出 0-0.6A 电流表量程，且滑动变阻器被短接缺少限流保护。',
      anchor: { quote: '并预计电流约为 5A' },
      followUpPrompt: '你打算把滑动变阻器接成限流还是分压？请给出使电流落回量程内的具体接法。',
    },
    {
      checkId: 'control', label: '对照组缺失', state: 'gap',
      observation: '方案只设置待测电阻一个组别，缺少可比较的对照或重复测量安排。',
      anchor: { quote: '实验只设置待测电阻一个组别，没有设置对照组' },
      followUpPrompt: '你准备增加哪一组对照或几次重复测量来排除偶然误差？',
    },
    {
      checkId: 'variable', label: '控制变量冲突', state: 'unknown',
      observation: '原稿未记录环境温度，温度对电阻的影响无法从文本中核验，保持 unknown。',
    },
  ],
  ungradableDimensions: [
    { dimension: '方案优雅度', state: 'unknown', countsTowardMastery: false, reason: '方案优雅度属于主观审美判断，无法客观判分，保持 unknown，不计入掌握度。' },
  ],
};

const critiqueOf = (value: unknown, draft: string) => openCritiqueValue(JSON.parse(JSON.stringify(value)), draft);

describe('MAN-107 开放作答「可核验事实 × unknown 诚实分轨」契约', () => {
  it('严格分离 verifiableChecks 与 ungradableDimensions，且不携带任何伪总分', () => {
    for (const [raw, draft] of [[humanities, humanitiesDraft], [lab, labDraft]] as const) {
      const critique = critiqueOf(raw, draft);
      expect(critique.verifiableChecks).toHaveLength(raw.verifiableChecks.length);
      expect(critique.ungradableDimensions).toHaveLength(raw.ungradableDimensions.length);
      for (const dimension of critique.ungradableDimensions) {
        expect(dimension.state).toBe('unknown');
        expect(dimension.countsTowardMastery).toBe(false);
        expect(Object.keys(dimension).sort()).toEqual(['countsTowardMastery', 'dimension', 'reason', 'state']);
      }
      expect(JSON.stringify(critique)).not.toMatch(/"earned"|"maximum"|"score"/);
      expect(critique.rechecks).toBeUndefined();
      // 序列化往返稳定
      expect(critiqueOf(critique, draft)).toEqual(critique);
    }
  });

  it('主观维度若被写成可判分状态或计入掌握度则直接拒绝', () => {
    expect(() => critiqueOf({
      verifiableChecks: humanities.verifiableChecks,
      ungradableDimensions: [{ ...humanities.ungradableDimensions[0]!, state: 'met' }],
    }, humanitiesDraft)).toThrow('保持 unknown');
    expect(() => critiqueOf({
      verifiableChecks: humanities.verifiableChecks,
      ungradableDimensions: [{ ...humanities.ungradableDimensions[0]!, countsTowardMastery: true }],
    }, humanitiesDraft)).toThrow('永不计入掌握度');
    expect(() => critiqueOf({
      verifiableChecks: humanities.verifiableChecks,
      ungradableDimensions: [{ ...humanities.ungradableDimensions[0]!, earned: 3 }],
    }, humanitiesDraft)).toThrow('字段无效');
    expect(() => assertUngradableDimensionsMasteryFree([
      { dimension: '行文感染力', state: 'unknown', countsTowardMastery: false, reason: '审美无法客观判分' },
    ])).not.toThrow();
    expect(() => assertUngradableDimensionsMasteryFree([
      { dimension: '行文感染力', state: 'unknown', countsTowardMastery: true as unknown as false, reason: '伪装' },
    ])).toThrow('cognition@6.1');
  });

  it('硬上限：每轮最多 3 处原稿锚点，且锚点必须是原稿逐字句段并带 1 个改法追问', () => {
    expect(critiqueAnchorCap).toBe(3);
    const many = Array.from({ length: 4 }, (_, index) => ({
      checkId: `c${index}`, label: `核查 ${index}`, state: 'gap', observation: `观察 ${index}`,
      anchor: { quote: '并预计电流约为 5A' }, followUpPrompt: '你打算怎么改？',
    }));
    expect(() => critiqueOf({ verifiableChecks: many, ungradableDimensions: [] }, labDraft)).toThrow('最多 3 处原稿锚点');
    expect(critiqueOf({ verifiableChecks: many.slice(0, 3), ungradableDimensions: [] }, labDraft).verifiableChecks).toHaveLength(3);
    expect(() => critiqueOf({
      verifiableChecks: [{ ...lab.verifiableChecks[0]!, anchor: { quote: '材料中不存在的句子' } }], ungradableDimensions: [],
    }, labDraft)).toThrow('逐字句段');
    expect(() => critiqueOf({
      verifiableChecks: [{ ...lab.verifiableChecks[0]!, followUpPrompt: undefined }], ungradableDimensions: [],
    }, labDraft)).toThrow('1 个指向具体改法的追问');
    // 无锚点的客观核查不受 3 处上限约束
    const noAnchor = Array.from({ length: 5 }, (_, index) => ({
      checkId: `n${index}`, label: `无锚点核查 ${index}`, state: 'unknown', observation: `观察 ${index}`,
    }));
    expect(critiqueOf({ verifiableChecks: noAnchor, ungradableDimensions: [] }, labDraft).verifiableChecks).toHaveLength(5);
  });

  it('防代写硬守卫：超过原稿 25% 的批注与全文改写范文一律拒绝', () => {
    const longDraft = '原'.repeat(400);
    const verbose = [{
      checkId: 'c1', label: '核查', state: 'gap', observation: '观'.repeat(120), followUpPrompt: '改？',
    }];
    expect(() => critiqueOf({ verifiableChecks: verbose, ungradableDimensions: [] }, longDraft)).toThrow('25%');
    expect(() => critiqueOf({ verifiableChecks: verbose, ungradableDimensions: [] }, '短原稿')).toThrow('25%');
    for (const phrase of ['以下是为您重写', '修改后的完整版本', '完整改写稿', 'here is the rewritten']) {
      expect(() => critiqueOf({
        verifiableChecks: [{ checkId: 'c1', label: '核查', state: 'gap', observation: phrase, followUpPrompt: '改？' }],
        ungradableDimensions: [],
      }, longDraft)).toThrow('全文代写');
    }
    expect(() => critiqueOf({
      verifiableChecks: [{ checkId: 'c1', label: '核查', state: 'gap', observation: `${'段'.repeat(40)}\n\n${'段'.repeat(40)}` }],
      ungradableDimensions: [],
    }, longDraft)).toThrow('一个自然段');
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
    expect(() => assertNoUngradableScoreLeak([
      {
        ref: 'r1', rev: 1, occurred_at: '2026-01-01T00:00:00.000Z', concept_ids: [], item_novelty: 'same', help_level: 'independent',
        outcome: 'unknown', claim_ids: [], attribution_status: 'criterion',
        criteria: [{ criterion_id: 'prose', input_refs: [], earned: 0, maximum: null, outcome: 'unknown',
          kc_links: [], evaluator: { id: 'e', version: '1' } }],
      },
    ] as never)).not.toThrow();
    expect(() => assertNoUngradableScoreLeak([
      {
        ref: 'r1', rev: 1, occurred_at: '2026-01-01T00:00:00.000Z', concept_ids: [], item_novelty: 'same', help_level: 'independent',
        outcome: 'unknown', claim_ids: [], attribution_status: 'criterion',
        criteria: [{ criterion_id: 'prose', input_refs: [], earned: 0, maximum: null, outcome: 'unknown', score_norm: 0.8,
          kc_links: [], evaluator: { id: 'e', version: '1' } }],
      },
    ] as never)).toThrow('cognition@6.1');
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
    expect(() => assessmentResult({
      releaseRef, submissionRef,
      outcomes: [{ itemId: 'essay', criterionId: 'prose', state: 'scored', earned: 0, evidence: [{ slotId: 'draft', path: '' }] }],
    }, release, submission)).toThrow('保持 unknown');
    expect(assessmentResult({
      releaseRef, submissionRef,
      outcomes: [{ itemId: 'essay', criterionId: 'prose', state: 'qualitative', feedback: '仅客观核查',
        evidence: [{ slotId: 'draft', path: '' }] }],
    }, release, submission).outcomes[0]).toMatchObject({ state: 'qualitative' });
    expect(workbookAssessmentResult({
      verdict: 'partial', feedback: '双轨批注', evidence: ['商贾辐辏'], trace: [], critique: humanities,
    }, humanitiesDraft).critique?.ungradableDimensions).toHaveLength(2);
    expect(() => workbookAssessmentResult({
      verdict: 'partial', score: { earned: 1, maximum: 4 }, feedback: '伪总分', evidence: ['商贾辐辏'], trace: [], critique: humanities,
    }, humanitiesDraft)).toThrow('伪总分');
  });

  it('activityEvidenceSlice 在出口处拒绝无满分却带分的核查条目', () => {
    const base = {
      submission: { id: submissionRef.id, rev: submissionRef.rev }, occurredAt: '2026-01-01T00:00:00.000Z',
      concepts: [], novelty: 'same' as const, helpLevel: 'independent' as const, result: 'unknown' as const,
    };
    expect(activityEvidenceSlice(1 as never, '2026-01-02T00:00:00.000Z', undefined, [base]).events).toHaveLength(1);
    expect(() => activityEvidenceSlice(1 as never, '2026-01-02T00:00:00.000Z', undefined, [{
      ...base,
      criteria: [{ criterion_id: 'prose', input_refs: [], earned: 3, maximum: null, outcome: 'unknown',
          kc_links: [], evaluator: { id: 'e', version: '1' } }],
    }])).toThrow('cognition@6.1');
  });

  it('单句修改「只复核这处修改」仅更新被复核的核查并留存修订轨迹', () => {
    const critique = critiqueOf(lab, labDraft);
    const once = applyOpenCritiqueRecheck(critique, {
      checkId: 'range', revisedQuote: '并预计电流约为 0.3A', state: 'met',
      observation: '修改后预计电流 0.3A 已回落到 0-0.6A 量程内。', followUpPrompt: '还需补上限流接法吗？', checkedAt: '2026-01-03T00:00:00.000Z',
    });
    const updated = once.verifiableChecks.find(check => check.checkId === 'range')!;
    expect(updated.state).toBe('met');
    expect(updated.anchor?.quote).toBe('并预计电流约为 0.3A');
    expect(once.verifiableChecks.find(check => check.checkId === 'control'))
      .toEqual(critique.verifiableChecks.find(check => check.checkId === 'control'));
    expect(once.ungradableDimensions).toEqual(critique.ungradableDimensions);
    expect(once.rechecks).toHaveLength(1);
    const twice = applyOpenCritiqueRecheck(once, {
      checkId: 'control', revisedQuote: '增加一组相同阻值的标准电阻作对照', state: 'met', observation: '已补对照组。',
      checkedAt: '2026-01-04T00:00:00.000Z',
    });
    expect(twice.rechecks).toHaveLength(2);
    expect(twice.verifiableChecks.map(check => check.checkId)).toEqual(critique.verifiableChecks.map(check => check.checkId));
    expect(() => applyOpenCritiqueRecheck(critique, {
      checkId: 'ghost', revisedQuote: 'x', state: 'met', observation: 'y', checkedAt: '2026-01-03T00:00:00.000Z',
    })).toThrow('已声明的核查项');
    expect(() => applyOpenCritiqueRecheck(critique, {
      checkId: 'range', revisedQuote: 'x', state: 'met', observation: 'y', checkedAt: '不是时间',
    })).toThrow('复核时间无效');
    // 合并后的值仍可通过完整契约校验（含原有锚点逐字核对）
    expect(openCritiqueValue(JSON.parse(JSON.stringify({ ...once, rechecks: undefined }))).verifiableChecks).toHaveLength(3);
  });

  it('核查维度完全由题目配置数据驱动（人文史论 + 理化实验设计共用同一解析器）', () => {
    expect(workbookCritiqueDefinition('普通评分标准，没有声明')).toBeUndefined();
    const declared = workbookCritiqueDefinition([
      '请结合材料论述。',
      '@check citation | 材料引用准确性',
      '@check causal-leap | 论证因果跳跃',
      '@unknown 行文感染力',
      '@unknown 立意巧思',
    ].join('\n'));
    expect(declared).toEqual({
      verifiableChecks: [{ checkId: 'citation', label: '材料引用准确性' }, { checkId: 'causal-leap', label: '论证因果跳跃' }],
      ungradableDimensions: ['行文感染力', '立意巧思'],
    });
    const labDeclared = workbookCritiqueDefinition('@check range | 器材量程与安全边界\n@unknown 方案优雅度');
    expect(labDeclared).toEqual({ verifiableChecks: [{ checkId: 'range', label: '器材量程与安全边界' }], ungradableDimensions: ['方案优雅度'] });
    expect(() => workbookCritiqueDefinition('@check a | 甲\n@check a | 乙')).toThrow('重复');
    expect(() => workbookCritiqueDefinition('@unknown 甲\n@unknown 甲')).toThrow('重复');
    // 同一批声明进入同一契约，无学科分支
    for (const definition of [declared, labDeclared]) {
      const payload = {
        verifiableChecks: definition!.verifiableChecks.map(check => ({ ...check, state: 'unknown', observation: '待核验' })),
        ungradableDimensions: definition!.ungradableDimensions.map(dimension => ({
          dimension, state: 'unknown', countsTowardMastery: false, reason: `${dimension}无法客观判分（保持 unknown，不计入掌握度）`,
        })),
      };
      const parsed = openCritiqueValue(payload);
      expect(parsed.verifiableChecks.map(check => check.checkId)).toEqual(definition!.verifiableChecks.map(check => check.checkId));
      expect(parsed.ungradableDimensions.every(dimension => dimension.state === 'unknown' && !dimension.countsTowardMastery)).toBe(true);
    }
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

  it('宿主单点复核合并只接受被复核的那一条核查', () => {
    const prior = workbookAssessmentResult({
      verdict: 'partial', feedback: '双轨批注', evidence: ['并预计电流约为 5A'], trace: [], critique: lab,
    }, labDraft);
    const merged = mergeWorkbookCritiqueRecheck(
      prior,
      'range',
      { verifiableChecks: [{ ...lab.verifiableChecks[0]!, state: 'met', anchor: { quote: '并预计电流约为 0.3A' } }], ungradableDimensions: [] },
      labDraft.replace('并预计电流约为 5A', '并预计电流约为 0.3A'),
      '2026-01-05T00:00:00.000Z',
    );
    expect(merged.critique?.rechecks).toHaveLength(1);
    expect(merged.critique?.verifiableChecks.find(check => check.checkId === 'range')?.state).toBe('met');
    expect(merged.critique?.verifiableChecks.find(check => check.checkId === 'control')?.state).toBe('gap');
    expect(merged.critique?.ungradableDimensions[0]?.state).toBe('unknown');
    expect(merged.verdict).toBe(prior.verdict);
    expect(merged.feedback).toBe(prior.feedback);
    expect(() => mergeWorkbookCritiqueRecheck(
      prior, 'range', { verifiableChecks: [], ungradableDimensions: [] }, 'x', '2026-01-05T00:00:00.000Z',
    )).toThrow();
    expect(() => mergeWorkbookCritiqueRecheck(
      prior, 'ghost', { verifiableChecks: [], ungradableDimensions: [] }, 'x', '2026-01-05T00:00:00.000Z',
    )).toThrow('找不到这条可核验硬核查');
    expect(() => mergeWorkbookCritiqueRecheck(
      workbookAssessmentResult({ ...prior, critique: undefined }), 'range', {}, 'x', '2026-01-05T00:00:00.000Z',
    )).toThrow('请先完成整题批改');
  });
});

// 保持 OpenCritique 类型在编译期参与校验（防导出漂移）
const typeProbe: OpenCritique = { verifiableChecks: [], ungradableDimensions: [] };
void typeProbe;
