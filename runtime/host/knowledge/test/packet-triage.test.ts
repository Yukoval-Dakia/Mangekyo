import { describe, expect, it } from 'vitest';
import {
  assessExamSpecFreshness, BUILTIN_EXAM_SPEC_PROFILES, createUnknownExamSpec, findBuiltinExamSpec,
  parseExamSpecProfile, reconcileExamSpecSources,
} from '../../../../modules/content/views/exam-spec.ts';
import { runPacketTriage, type PacketQuestionItem } from '@mangekyo/module-content/views/packet-triage';
import { buildReadingPreflight, verifyVerbatimGrounding } from '../../../../modules/content/views/reading-preflight.ts';
import { reconcileChapterSources } from '../../../../modules/content/views/source-reconciler.ts';
import { resolveExamSpecIntel, sanitizePublicQuery } from '../../../../executors/teaching/skills/exam-spec-intel.ts';
import { composeGroundedReadingQuestion, fetchGroundedPassage, verifyPassageVerbatim } from '../../../../executors/teaching/skills/grounded-corpus.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { studioLearner } from '../../core/identity.ts';
import { openPacketTriageService } from '../packet-triage.ts';

describe('MAN-18: ExamSpecProfile, Grounding, Reconciler, Preflight & 40-Page Packet Triage', () => {
  it('enforces ExamSpecProfile provenance, hierarchy reconciliation, stale warnings, and honest unknown', async () => {
    expect(()=>parseExamSpecProfile({region:'浙江',examType:'选考',subject:'语文',status:'verified',syllabusInScope:['现代文阅读'],syllabusExcluded:[],questionStructure:[],promptConventions:[],localRubricRules:[],sources:[],verifiedAt:'2026-09-01',})).toThrow(/权威来源/);

    const official = findBuiltinExamSpec('浙江', '学考', '语文')!;
    const coaching=parseExamSpecProfile({region:'浙江',examType:'学考/选考',subject:'语文',status:'verified',syllabusInScope:['纯文学史年份填空','散文结构分析'],syllabusExcluded:[],questionStructure:[{kind:'reading_mcq',label:'机构模拟',count:3,points:9}],promptConventions:['机构押题'],localRubricRules:['机构模板'],sources:[{url:'https://coach.example.org/guide',title:'机构讲义',verifiedAt:'2026-10-01',authorityTier:'coaching_handout'}],verifiedAt:'2026-10-01',});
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

    const intel = await resolveExamSpecIntel({ region: '浙江', examType: '学考', subject: '语文' }, { registry: BUILTIN_EXAM_SPEC_PROFILES });
    const composite=composeGroundedReadingQuestion(passage!,intel.profile,[{label:'1',kind:'reading_mcq',points:3,answer:'C',prompt:'下列对文本相关内容和艺术特色的分析鉴赏，不正确的一项是',rubric:['紧扣原文细节判断'],explanation:'结合深冬荒村环境描写分析。',quotedSnippets:['苍黄的天底下，远近横着几个萧索的荒村，没有一些活气。'],},{label:'2',kind:'reading_short_answer',points:6,answer:'揭示等级隔阂与精神悲凉',prompt:'结合全文，简要分析中年闰土叫出“老爷！……”这一细节的深层意蕴。',rubric:['点出欢喜与凄凉交织的神情','紧扣“厚障壁”概括主旨'],explanation:'体现封建等级观念隔膜。',quotedSnippets:['我们之间已经隔了一层可悲的厚障壁了。'],},]);
    expect(composite.sharedMaterial.kind).toBe('sharedMaterial');
    expect(composite.sharedMaterial.sha256).toBe(passage!.sha256);
    expect(composite.parts).toHaveLength(2);
    expect(composite.examSpecRef.sourceUrls.length).toBeGreaterThan(0);
  });

  it('reconciles multi-source conflicts and builds zero-quiz collapsible reading preflight (<= 2 observed weak patches)', () => {
    const rec=reconcileChapterSources('牛顿运动定律',[{id:'ppt-1',title:'课堂PPT',kind:'teacher_ppt',sections:[{heading:'牛顿第二定律',summary:'PPT口诀',terms:[{term:'合外力',symbol:'F_net',definition:'矢量和'}],scopeStatus:'optional'}]},{id:'tb-1',title:'统编教材',kind:'textbook',sections:[{heading:'牛顿第二定律',summary:'教材表述',terms:[{term:'合外力',symbol:'F合',definition:'各力矢量合成'}],scopeStatus:'required'}]},]);
    expect(rec.status).toBe('reconciled');
    expect(rec.notationDiffs[0]?.recommendedSymbol).toBe('F合');
    expect(rec.scopeDiffs).toHaveLength(1);

    const preflight=buildReadingPreflight({materialId:'mat-1',title:'分析力学第一章',sections:[{id:'s1',heading:'虚功原理',density:'high',coreClaim:'理想约束下虚功为零',jumpStep:{from:'δW=0',to:'广义力方程',bridge:'代入广义坐标链式法则展开'},terms:[{term:'虚位移',symbol:'δr',plainMeaning:'固定时刻满足约束的假想微小位移'}],prereqIds:['p-weak-1','p-shaky-2','p-weak-3','p-unknown','p-steady'],},{id:'s2',heading:'历史附录',density:'low',coreClaim:'背景补充',optionalDetail:true},],learnerMastery:{'p-weak-1':{state:'observed',status:'weak',label:'全微分'},'p-shaky-2':{state:'observed',status:'shaky',label:'约束方程'},'p-weak-3':{state:'observed',status:'weak',label:'矢量点积'},'p-unknown':{state:'unknown',status:'weak',label:'未观测先修'},'p-steady':{state:'observed',status:'steady',label:'已稳先修'},},});
    expect(preflight.hasPreReadingQuiz).toBe(false);
    expect(preflight.prereqMicroPatches).toHaveLength(2);
    expect(preflight.prereqMicroPatches.map(p => p.prereqId)).not.toContain('p-unknown');
    expect(preflight.stepBridgeTape).toHaveLength(1);
  });

  it('suggests exact duplicates and preserves manual choices across a service reopen and re-triage', async () => {
    const physicsSpec = findBuiltinExamSpec('浙江', '选考', '物理')!;
    const items: PacketQuestionItem[] = [
      { id: 'minus', stem: '求 x²-4=0 的实根' },
      { id: 'plus', stem: '求 x²+4=0 的实根', kcIds: ['unknown'] },
      { id: 'five', stem: '求 x²-5=0 的实根' },
      { id: 'copy', stem: '求 x²-4=0 的实根' },
      { id: 'wrong', stem: '求 x+1=2 的解', referenceAnswer: '2' },
      { id: 'off-syllabus', stem: '利用非惯性系科里奥利力定量求解地球自转偏转位移', topicTags: ['非惯性系科里奥利力定量求解'] },
    ];
    await withLearnerDatabase(studioLearner, async db => {
      const svc = openPacketTriageService({ db });
      const input = {
        packetId: 'pack', title: '复习包', items, examSpec: physicsSpec,
        kcMastery: { unknown: { kcId: 'unknown', state: 'unknown' as const } },
        verifierResults: { wrong: { verifiedAnswer: '1', matchesReference: false, evidenceTrace: '代入原式' } },
      };
      const out = (await svc.triagePacket(input))!;
      expect(out.triage.selective.map(item => [item.id, item.duplicateOfId])).toEqual([
        ['minus', null], ['plus', null], ['five', null], ['copy', 'minus'],
      ]);
      expect(out.triage.selective.every(item => item.keepReason?.includes('保持率未知'))).toBe(true);
      expect(out.triage.struckOut).toEqual([]);
      expect(out.triage.errataMines.map(item => [item.id, item.errataFlags[0]?.kind])).toEqual([
        ['wrong', 'wrong_reference_answer'], ['off-syllabus', 'out_of_syllabus'],
      ]);
      await Promise.all([
        svc.restorePacketItem(out.id, { itemId: 'copy' }),
        svc.restorePacketItem(out.id, { itemId: 'plus', decision: 'skip' }),
      ]);
      const reopened = openPacketTriageService({ db });
      expect((await reopened.getPacketTriage(out.id))?.triage.struckOut.map(item => item.id)).toEqual(['plus']);
      expect((await reopened.triagePacket(input))?.triage.mustDo.map(item => item.id)).toEqual(['copy']);
      expect((await reopened.restorePacketItem(out.id, { itemId: 'removed' }))?.id).toBe(out.id);
    }, { postgres: false });
  }, 20_000);

  it('MAN-55: auto-mounts exam-spec, source-reconciler, and reading-preflight inside PacketTriage & service', async () => {
    const officialPhysics = findBuiltinExamSpec('浙江', '选考', '物理')!;
    const coachingSpec = parseExamSpecProfile({
      region: '浙江',
      examType: '选考',
      subject: '物理',
      status: 'verified',
      verifiedAt: '2026-10-01',
      syllabusInScope: ['非惯性系科里奥利力定量求解', '牛顿运动定律与曲线运动'],
      syllabusExcluded: [],
      questionStructure: [],
      promptConventions: [],
      localRubricRules: [],
      sources: [{ url: 'https://coach.example.org/phy', title: '机构押题纲要', verifiedAt: '2026-10-01', authorityTier: 'coaching_handout' }],
    });
    const triageInput = {
      packetId: 'packet-40p-physics',
      title: '浙江选考物理 40 页冲刺大包',
      nowIso: '2026-11-01T00:00:00.000Z',
      examSpecCandidates: [coachingSpec, officialPhysics],
      sourceMaterials: [
        {
          id: 'handout-1',
          title: '机构冲刺讲义',
          kind: 'coaching_handout' as const,
          sections: [
            {
              heading: '牛顿运动定律与曲线运动',
              summary: '讲义套路速解',
              terms: [{ term: '合外力', symbol: 'F_net', definition: '外力代数和' }],
              scopeStatus: 'optional' as const,
            },
            {
              heading: '非惯性系科里奥利力定量求解',
              summary: '讲义超纲拓展',
              scopeStatus: 'required' as const,
            },
          ],
        },
        {
          id: 'textbook-1',
          title: '统编高中物理教材',
          kind: 'textbook' as const,
          sections: [
            {
              heading: '牛顿运动定律与曲线运动',
              summary: '教材矢量合成主干',
              terms: [{ term: '合外力', symbol: 'F合', definition: '各分力的矢量合成' }],
              scopeStatus: 'required' as const,
            },
          ],
        },
      ],
      items: [
        { id: 'q1', numberLabel: '第1题', stem: '求滑块沿斜面下滑时的加速度大小', kcIds: ['kc-newton', 'kc-unknown'], faultPatternMatched: true },
        { id: 'q2', numberLabel: '第2题', stem: '利用非惯性系科里奥利力定量求解偏转角', topicTags: ['非惯性系科里奥利力定量求解'] },
      ],
      kcMastery: {
        'kc-newton': { kcId: 'kc-newton', state: 'observed' as const, r_now: 0.38, n_indep: 3 },
        'kc-unknown': { kcId: 'kc-unknown', state: 'unknown' as const },
      },
    };

    const pure = runPacketTriage(triageInput);
    expect(pure.examSpecFreshness?.status).toBe('fresh');
    expect(pure.errataMines.map(m => m.id)).toEqual(['q2']);
    expect(pure.reconciliation?.status).toBe('reconciled');
    expect(pure.reconciliation?.sourceOrder.map(s => s.kind)).toEqual(['official_syllabus', 'textbook', 'coaching_handout']);
    expect(pure.reconciliation?.notationDiffs[0]?.recommendedSymbol).toBe('F合');
    expect(pure.reconciliation?.scopeDiffs.some(d => d.heading.includes('科里奥利力') && d.authoritativeScope === 'excluded')).toBe(true);
    expect(pure.preflight?.hasPreReadingQuiz).toBe(false);
    expect(pure.preflight?.collapsible).toBe(true);
    expect(pure.preflight?.skimRoute.some(s => s.action === 'read_carefully')).toBe(true);
    expect(pure.preflight?.skimRoute.some(s => s.action === 'reference_only')).toBe(true);
    expect(pure.preflight?.termDecoder.some(t => t.term === '合外力' && t.symbol === 'F合')).toBe(true);
    expect(pure.preflight?.prereqMicroPatches.map(p => p.prereqId)).toEqual(['kc-newton']);

    const byQuery = runPacketTriage({
      packetId: 'packet-query-1',
      title: '浙江语文阅读包',
      examSpecQuery: { region: '浙江', examType: '学考', subject: '语文' },
      items: [{ id: 'y1', stem: '纯文学史年份填空测试', topicTags: ['纯文学史年份填空'] }],
    });
    expect(byQuery.errataMines.map(m => m.id)).toEqual(['y1']);
    expect(byQuery.reconciliation?.scopeDiffs.length).toBeGreaterThan(0);

    await withLearnerDatabase(studioLearner, async db => {
      const svc = openPacketTriageService({ db, now: () => '2026-11-01T00:00:00.000Z' });
      const saved = (await svc.triagePacket(triageInput))!;
      expect(saved.reconciliation?.notationDiffs[0]?.recommendedSymbol).toBe('F合');
      expect(saved.preflight?.skimRoute.length).toBeGreaterThan(0);
      expect(saved.freshness?.status).toBe('fresh');
      const reloaded = (await svc.getPacketTriage(saved.id))!;
      expect(reloaded.reconciliation?.status).toBe('reconciled');
      expect(reloaded.preflight?.prereqMicroPatches.map(p => p.prereqId)).toEqual(['kc-newton']);
    }, { postgres: false });
  }, 20_000);
});
