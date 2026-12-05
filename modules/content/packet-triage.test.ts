import { describe, expect, it } from 'vitest';
import {
  assessExamSpecFreshness, createUnknownExamSpec, findBuiltinExamSpec,
  isTopicOutOfSyllabus, parseExamSpecProfile, reconcileExamSpecSources,
} from './exam-spec.ts';
import { applyTriageUserOverrides, runPacketTriage, type PacketQuestionItem } from './packet-triage.ts';
import { buildReadingPreflight, verifyVerbatimGrounding } from './reading-preflight.ts';
import { reconcileChapterSources } from './source-reconciler.ts';
import { resolveExamSpecIntel, sanitizePublicQuery } from '../../executors/teaching/skills/exam-spec-intel.ts';
import { composeGroundedReadingQuestion, fetchGroundedPassage, verifyPassageVerbatim } from '../../executors/teaching/skills/grounded-corpus.ts';
import { openPacketTriageService } from '../../runtime/knowledge/packet-triage.ts';

const DISTINCT_BONES: readonly string[] = [
  '带电微粒在正交电磁场复合速度选择器中的临界偏转轨迹分析',
  '双棒切割倾斜导轨匀强磁场的动量守恒与焦耳热分配推导',
  '竖直轻质弹簧连接物块分离瞬间的加速度突变与弹性势能极值',
  '平行板电容器动态改变极板间距伴随二极管单向导电的电势判定',
  '光电效应饱和光电流与遏止电压图像斜率测普朗克常量误差讨论',
  '弹性斜碰叠加传送带摩擦生热的多阶段牛顿定律分段运动求解',
];

describe('MAN-18: ExamSpecProfile, Grounding, Reconciler, Preflight & 40-Page Packet Triage', () => {
  it('enforces ExamSpecProfile provenance, hierarchy reconciliation, stale warnings, and honest unknown', async () => {
    expect(() => parseExamSpecProfile({
      region: '浙江', examType: '选考', subject: '语文', status: 'verified',
      syllabusInScope: ['现代文阅读'], syllabusExcluded: [], questionStructure: [],
      promptConventions: [], localRubricRules: [], sources: [], verifiedAt: '2026-09-01',
    })).toThrow(/权威来源/);

    const official = findBuiltinExamSpec('浙江', '学考', '语文')!;
    const coaching = parseExamSpecProfile({
      region: '浙江', examType: '学考/选考', subject: '语文', status: 'verified',
      syllabusInScope: ['纯文学史年份填空', '散文结构分析'], syllabusExcluded: [],
      questionStructure: [{ kind: 'reading_mcq', label: '机构模拟', count: 3, points: 9 }],
      promptConventions: ['机构押题'], localRubricRules: ['机构模板'],
      sources: [{ url: 'https://coach.example.org/guide', title: '机构讲义', verifiedAt: '2026-10-01', authorityTier: 'coaching_handout' }],
      verifiedAt: '2026-10-01',
    });
    const merged = reconcileExamSpecSources([coaching, official]);
    expect(merged.sources[0]?.authorityTier).toBe('official_syllabus');
    expect(merged.syllabusInScope).not.toContain('纯文学史年份填空');
    expect(assessExamSpecFreshness(official, '2028-01-01', 180).status).toBe('stale');
    expect(createUnknownExamSpec({ region: '未知', examType: '统考', subject: '语文' }).status).toBe('unknown');

    const cleaned = sanitizePublicQuery('学生张三 learner_01ARZ3NDEKTSV4RRFFQ69G5FAV test@a.com 13800138000 浙江 选考 语文 考纲');
    expect(cleaned).not.toMatch(/张三|learner|test@a\.com|13800138000|01ARZ3NDEKTSV4RRFFQ69G5FAV/);
    const unknownIntel = await resolveExamSpecIntel({ region: '未知省', examType: '联考', subject: '历史' }, { allowBuiltinRegistry: false });
    expect(unknownIntel.profile.status).toBe('unknown');
    expect(unknownIntel.profile.sources).toHaveLength(0);
  });

  it('grounds Lu Xun public-domain passage verbatim, rejects fabricated quotes, and emits Zhejiang reading question', async () => {
    const passage = await fetchGroundedPassage({ author: '鲁迅', workTitle: '故乡' });
    expect(passage).not.toBeNull();
    expect(verifyVerbatimGrounding('我冒了严寒，回到相隔二千余里，别了二十余年的故乡去。', passage!.text).grounded).toBe(true);
    const badCheck = verifyPassageVerbatim('闰土在村口笑着递给我一杯热咖啡。', passage!);
    expect(badCheck.ok).toBe(false);
    expect(badCheck.ungroundedSentences).toHaveLength(1);

    const intel = await resolveExamSpecIntel({ region: '浙江', examType: '学考', subject: '语文' });
    const composite = composeGroundedReadingQuestion(passage!, intel.profile, [
      {
        label: '1', kind: 'reading_mcq', points: 3, answer: 'C',
        prompt: '下列对文本相关内容和艺术特色的分析鉴赏，不正确的一项是',
        rubric: ['紧扣原文细节判断'], explanation: '结合深冬荒村环境描写分析。',
        quotedSnippets: ['苍黄的天底下，远近横着几个萧索的荒村，没有一些活气。'],
      },
      {
        label: '2', kind: 'reading_short_answer', points: 6, answer: '揭示等级隔阂与精神悲凉',
        prompt: '结合全文，简要分析中年闰土叫出“老爷！……”这一细节的深层意蕴。',
        rubric: ['点出欢喜与凄凉交织的神情', '紧扣“厚障壁”概括主旨'], explanation: '体现封建等级观念隔膜。',
        quotedSnippets: ['我们之间已经隔了一层可悲的厚障壁了。'],
      },
    ]);
    expect(composite.sharedMaterial.kind).toBe('sharedMaterial');
    expect(composite.sharedMaterial.sha256).toBe(passage!.sha256);
    expect(composite.parts).toHaveLength(2);
    expect(composite.examSpecRef.sourceUrls.length).toBeGreaterThan(0);
  });

  it('reconciles multi-source conflicts and builds zero-quiz collapsible reading preflight (<= 2 observed weak patches)', () => {
    const rec = reconcileChapterSources('牛顿运动定律', [
      { id: 'ppt-1', title: '课堂PPT', kind: 'teacher_ppt', sections: [{ heading: '牛顿第二定律', summary: 'PPT口诀', terms: [{ term: '合外力', symbol: 'F_net', definition: '矢量和' }], scopeStatus: 'optional' }] },
      { id: 'tb-1', title: '统编教材', kind: 'textbook', sections: [{ heading: '牛顿第二定律', summary: '教材表述', terms: [{ term: '合外力', symbol: 'F合', definition: '各力矢量合成' }], scopeStatus: 'required' }] },
    ]);
    expect(rec.status).toBe('reconciled');
    expect(rec.notationDiffs[0]?.recommendedSymbol).toBe('F合');
    expect(rec.scopeDiffs).toHaveLength(1);

    const preflight = buildReadingPreflight({
      materialId: 'mat-1', title: '分析力学第一章',
      sections: [
        {
          id: 's1', heading: '虚功原理', density: 'high', coreClaim: '理想约束下虚功为零',
          jumpStep: { from: 'δW=0', to: '广义力方程', bridge: '代入广义坐标链式法则展开' },
          terms: [{ term: '虚位移', symbol: 'δr', plainMeaning: '固定时刻满足约束的假想微小位移' }],
          prereqIds: ['p-weak-1', 'p-shaky-2', 'p-weak-3', 'p-unknown', 'p-steady'],
        },
        { id: 's2', heading: '历史附录', density: 'low', coreClaim: '背景补充', optionalDetail: true },
      ],
      learnerMastery: {
        'p-weak-1': { state: 'observed', status: 'weak', label: '全微分' },
        'p-shaky-2': { state: 'observed', status: 'shaky', label: '约束方程' },
        'p-weak-3': { state: 'observed', status: 'weak', label: '矢量点积' },
        'p-unknown': { state: 'unknown', status: 'weak', label: '未观测先修' },
        'p-steady': { state: 'observed', status: 'steady', label: '已稳先修' },
      },
    });
    expect(preflight.hasPreReadingQuiz).toBe(false);
    expect(preflight.prereqMicroPatches).toHaveLength(2);
    expect(preflight.prereqMicroPatches.map(p => p.prereqId)).not.toContain('p-unknown');
    expect(preflight.stepBridgeTape).toHaveLength(1);
  });

  it('triages a 40-question mixed packet (>= 65% cut), flags wrong answer + out-of-syllabus mines, and restores in 1 click', async () => {
    const physicsSpec = findBuiltinExamSpec('浙江', '选考', '物理')!;
    const items: PacketQuestionItem[] = [];
    for (let i = 1; i <= 14; i += 1) {
      items.push({ id: `dup-${i}`, pageNumber: i, numberLabel: `第${i}题`, stem: `质量为${i}千克的滑块沿光滑斜面由静止下滑求到达底端时的速度大小与机械能变化`, kcIds: ['kc-weak'], difficulty: 'standard', faultPatternMatched: i === 1 });
    }
    for (let i = 15; i <= 32; i += 1) {
      items.push({ id: `steady-${i}`, pageNumber: i, numberLabel: `第${i}题`, stem: `独立基础题型编号${i}在匀强电场中计算正电荷移动位移后的电势差数值`, kcIds: ['kc-steady'], difficulty: 'foundation' });
    }
    DISTINCT_BONES.forEach((stem, idx) => {
      items.push({ id: `bone-${idx + 33}`, pageNumber: idx + 33, numberLabel: `第${idx + 33}题`, stem, kcIds: [`kc-gap-${idx}`], topicTags: ['磁场与电磁感应'], difficulty: 'challenge', faultPatternMatched: idx < 3 });
    });
    items.push({ id: 'mine-wrong-ans', pageNumber: 39, numberLabel: '第39题', stem: '带电粒子在匀强磁场中做圆周运动求轨迹半径表达式与周期', referenceAnswer: '42', kcIds: ['kc-gap-39'] });
    items.push({ id: 'mine-out-spec', pageNumber: 40, numberLabel: '第40题', stem: '利用非惯性系科里奥利力定量求解地球自转偏转位移', topicTags: ['非惯性系科里奥利力定量求解'], kcIds: ['kc-gap-40'] });
    expect(isTopicOutOfSyllabus(physicsSpec, ['非惯性系科里奥利力定量求解']).outOfSyllabus).toBe(true);

    const svc = openPacketTriageService({
      errataVerifier: async () => new Map([['mine-wrong-ans', { verifiedAnswer: '21', matchesReference: false, evidenceTrace: 'python:r=mv/qB=>21' }]]),
      now: () => '2026-12-05T00:00:00Z',
    });
    const out = await svc.triagePacket({
      packetId: 'pack-40p', title: '40页期中物理综合复习包', items, examSpec: physicsSpec,
      kcMastery: { 'kc-steady': { kcId: 'kc-steady', state: 'observed', r_now: 0.92, n_indep: 4 }, 'kc-weak': { kcId: 'kc-weak', state: 'observed', r_now: 0.52, n_indep: 2 } },
    });
    expect(out.triage.totalCount).toBe(40);
    expect(out.triage.cutRatio).toBeGreaterThanOrEqual(0.65);
    expect(out.triage.mustDo.length).toBeGreaterThanOrEqual(5);
    expect(out.triage.mustDo.length).toBeLessThanOrEqual(8);
    expect(out.triage.mustDo.every(item => Boolean(item.keepReason))).toBe(true);
    expect(out.triage.errataMines.map(m => m.id).sort()).toEqual(['mine-out-spec', 'mine-wrong-ans']);
    expect(out.triage.errataAudit.byItemId['mine-wrong-ans']?.[0]?.kind).toBe('wrong_reference_answer');
    expect(out.triage.errataAudit.byItemId['mine-out-spec']?.[0]?.kind).toBe('out_of_syllabus');
    expect(svc.restorePacketItem(out.id, { itemId: out.triage.struckOut[0]!.id, decision: 'keep' })!.triage.keptCount).toBe(out.triage.keptCount + 1);
    expect(applyTriageUserOverrides(runPacketTriage({ packetId: 'p2', title: 't', items: items.slice(0, 4) }), { 'dup-2': 'keep' }).mustDo.some(i => i.id === 'dup-2')).toBe(true);
  });
});
