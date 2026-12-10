import { describe, expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel';
import {
  appendDraftRevision,
  applyLayeredCritique,
  attachMentorSpecimen,
  buildStudioSummaryMarkdown,
  computeDraftRevisionDiff,
  createStudioProject,
  isStudioProjectExcludedFromCognition,
  lockStudioSpine,
  markPortfolioSaved,
  noFullRewriteGuard,
  recordPressureTestChallenge,
  recordVoiceHabit,
  setReaderLens,
} from './views/critique-project.ts';
import {
  assertCuriosityWildernessPure,
  CURIOSITY_PURPOSE,
  filterOutCuriosityFacts,
  formatRealityLens,
  isCuriosityIsolated,
  selectCuriosityEcho,
} from '../learner/views/curiosity-isolation.ts';
import { openQuestionType } from '../learner/views/open-question-values.ts';
import openQuestionFact from '../learner/facts/open-question.ts';
import manageOpenQuestionCmd from '../learner/commands/manage-open-question.ts';
import {
  buildCraftFirstHelpSlice,
  calibrateMetacognitionSilently,
  createSoloFlightSession,
  deriveAutonomyReadiness,
  selectSelfCheckLensItems,
} from '../learner/views/autonomy-fading.ts';
import { buildStudioCritiquePrompt, runStudioCritiqueSkill } from '../../executors/teaching/skills/studio-critique-skill.ts';
import { createStudioCritiqueRoutePack } from '../../runtime/host/knowledge/studio-critique-routes.ts';

const T0 = '2026-11-01T10:00:00.000Z';
const T1 = '2026-11-15T10:00:00.000Z';

describe('MAN-20 Studio Critique + Curiosity Wilderness + Autonomy Fading', () => {
  it('runs Brief -> v0-spine -> Draft -> layered critique -> diff -> portfolio with zero cognition pollution', () => {
    let p = createStudioProject({ id: 'proj-1', title: '城市夜行散文', kind: 'essay', goal: '写清楚夜班公交上的疏离感', nowIso: T0 });
    expect(isStudioProjectExcludedFromCognition({ type: 'content.studioProject', value: p })).toBe(true);
    p = recordPressureTestChallenge(p, '如果删掉第一段夜景描写，主冲突还在吗？', T0);
    p = recordPressureTestChallenge(p, '反方视角会如何理解司机的沉默？', T0);
    expect(() => recordPressureTestChallenge(p, '第三刀应被拒绝', T0)).toThrow();
    expect(() => appendDraftRevision(p, { body: '未定骨草稿', nowIso: T0 })).toThrow();

    p = lockStudioSpine(p, { thesisOrGoal: '沉默不是冷漠而是疲惫中的体面', structureNodes: ['上车观察', '转折对话', '下车回望'], nowIso: T0 });
    p = appendDraftRevision(p, { body: '第一段描写站台灯光。\n第二段直接给出结论，缺少过渡。', nowIso: T0 });
    expect(() => applyLayeredCritique(p, { layer: 'micro', annotations: [{ id: 'a1', layer: 'micro', quote: '灯光', observation: '换词', promptQuestion: '能换动词吗？' }], nowIso: T0 })).toThrow();
    expect(noFullRewriteGuard('这是一段需要打磨的原稿内容，用来验证禁止全文代写护栏是否触发。', '以下是为您重写后的完整版本……').allowed).toBe(false);

    p = applyLayeredCritique(p, {
      layer: 'macro',
      annotations: [{ id: 'a1', layer: 'macro', quote: '缺少过渡', observation: '第二段跳步过快。', promptQuestion: '哪一个具体动作能撑起这次转折？' }],
      nowIso: T0,
    });
    expect(p.drafts[0]!.annotations).toHaveLength(1);
    p = appendDraftRevision(p, { body: '第一段描写站台灯光。\n他把找零轻轻放回铁盒。\n第二段自然收束回望。', nowIso: T1 });
    expect(computeDraftRevisionDiff(p.drafts[0]!, p.drafts[1]!).added.length).toBeGreaterThan(0);

    p = attachMentorSpecimen(p, {
      specimenId: 's1', specimenTitle: '鲁迅《野草》切面', mentorExcerpt: '在我的后园……',
      learnerStuckExcerpt: '站台灯光……', structuralContrast: '先立意象节拍再转入内心。', counterfactualPrompt: '若删去抽象总结词会怎样？', tag: 'mentor_specimen',
    }, T1);
    p = setReaderLens(p, 'reviewer', T1);
    p = markPortfolioSaved(p, T1);
    expect(p.portfolioSaved).toBe(true);
    const md = buildStudioSummaryMarkdown(p);
    expect(md).toContain('散文');
    expect(md).toContain('已定主干');
    expect(md).not.toMatch(/\(essay\)|`draft`|v0-spine \(pinned\)|零污染/);
    expect(() => recordVoiceHabit([], { id: 'h1', trait: '结尾偏总结', guardrailNote: '留白', evidenceProjectIds: ['proj-1'], observedAt: T1 })).toThrow();
    expect(recordVoiceHabit([], { id: 'h1', trait: '结尾偏总结', guardrailNote: '留白', evidenceProjectIds: ['proj-1', 'proj-2'], observedAt: T1 })).toHaveLength(1);
  });

  it('isolates curiosity wilderness and open questions from cognition/plan and enforces echo/lens gates', async () => {
    const note = assertCuriosityWildernessPure({ id: 'c1', topic: '鲁迅杂文与电车节奏', excerpt: '城市叙事里的节奏停顿', tags: ['鲁迅', '叙事节奏'], createdAt: T0 });
    expect(isCuriosityIsolated({ purpose: [CURIOSITY_PURPOSE] })).toBe(true);
    expect(isCuriosityIsolated({ type: openQuestionType })).toBe(true);
    expect(() => assertCuriosityWildernessPure({ ...note, score: 90 })).toThrow();
    const filtered = filterOutCuriosityFacts([{ type: 'activity.workbookAttempt', purpose: ['teaching'] }, { type: openQuestionType, purpose: [CURIOSITY_PURPOSE] }]);
    expect(filtered).toHaveLength(1);

    expect(selectCuriosityEcho([note], { keywords: ['鲁迅', '叙事节奏'], nowIso: T1, hoursToNearestExam: 24 })).toBeNull();
    expect(selectCuriosityEcho([note], { keywords: ['鲁迅', '叙事节奏'], nowIso: T1, lastEchoAtIso: '2026-11-10T10:00:00.000Z' })).toBeNull();
    expect(selectCuriosityEcho([note], { keywords: ['鲁迅', '叙事节奏'], nowIso: T1, hoursToNearestExam: 120 })?.noteId).toBe('c1');

    const lens = formatRealityLens({ concept: '多普勒效应', everydayContact: '路过的救护车鸣笛' });
    expect(lens && Array.from(lens.text).length <= 40 && lens.hasDeadline === false).toBe(true);
    expect(formatRealityLens({ concept: '虚数', everydayContact: null })).toBeNull();

    expect(openQuestionFact.type).toBe(openQuestionType);
    const id = factId('01J00000000000000000000001');
    const parsed = manageOpenQuestionCmd.schema.parse({ action: 'add', id, question: '为什么对称性总对应守恒律？', now: T1 });
    const ctx = {
      learner: id as unknown as Parameters<typeof manageOpenQuestionCmd.write>[0]['learner'],
      read: { fact: async () => { throw new Error('unused'); } } as unknown as Parameters<typeof manageOpenQuestionCmd.write>[0]['read'],
    };
    const writes = await manageOpenQuestionCmd.write(ctx, parsed, undefined);
    expect(writes[0]?.kind === 'create' && Boolean(writes[0].purpose?.includes(CURIOSITY_PURPOSE))).toBe(true);
  });

  it('fades tutor scaffolds in mature domains and forces full_support on 21:30+ night or <=48h exam', () => {
    const mature = { domain: 'physics', independentSolveStreak: 4, recentIndependentAccuracy: 0.85, recentAttemptCount: 5, craftCardTactics: ['先画隔离体受力图'] };
    const craft = deriveAutonomyReadiness(mature, { localHour: 15, hoursToExam: 120 });
    expect(craft.readiness).toBe('craft_first');
    expect(craft.scaffoldLevel).toBe('minimal_nudge');
    expect(craft.showNumericScore).toBe(false);
    expect(buildCraftFirstHelpSlice(craft, mature.craftCardTactics).enabled).toBe(true);

    expect(deriveAutonomyReadiness(mature, { localHour: 21.6, hoursToExam: 120 }).readiness).toBe('full_support');
    expect(deriveAutonomyReadiness(mature, { localHour: 14, hoursToExam: 36 }).readiness).toBe('full_support');
    expect(deriveAutonomyReadiness(mature, { localHour: 14, hoursToExam: 120 }, 'full_support').overriddenByLearner).toBe(true);

    const selfChecks = selectSelfCheckLensItems([
      { id: '1', kind: 'unit', location: '式(3)', promptHint: '核对量纲' },
      { id: '2', kind: 'conceptual', location: '式(4)', promptHint: '概念错' },
      { id: '3', kind: 'extreme_case', location: '式(5)', promptHint: '代入 0 看极限' },
      { id: '4', kind: 'sign_check', location: '式(6)', promptHint: '看正负号' },
    ]);
    expect(selfChecks).toHaveLength(2);
    expect(createSoloFlightSession({ domain: 'physics', durationMinutes: 30, nowIso: T1, guard: { localHour: 22 } }).active).toBe(false);
    expect(calibrateMetacognitionSilently([
      { claimedMastered: true, nextIndependentCorrect: false },
      { claimedMastered: true, nextIndependentCorrect: false },
      { claimedMastered: true, nextIndependentCorrect: true },
    ]).bucket).toBe('mild_overconfidence');
  });

  it('builds cached studio-critique skill prompts, rejects ghostwriting, and exports route pack', async () => {
    const prompt = buildStudioCritiquePrompt({ action: 'layered_critique', projectKind: 'code', title: '缓存模块', briefGoal: '拆解 LRU 边界', critiqueLayer: 'macro' });
    expect(prompt.systemMessages.some(m => m.cache === 'static')).toBe(true);
    const out = await runStudioCritiqueSkill(
      { action: 'layered_critique', projectKind: 'code', title: '缓存模块', briefGoal: '拆解 LRU 边界', draftBody: 'function lru() { return 1; }', critiqueLayer: 'macro' },
      {
        provider: { baseUrl: 'https://studio.local/v1', model: 'test', protocol: 'openai' },
        transport: async () => ({
          model: 'test',
          content: JSON.stringify({
            layer: 'macro',
            annotations: [{ id: 'a1', quote: 'return 1', observation: '未定义容量淘汰策略。', promptQuestion: '容量满时谁先淘汰？' }],
            codeSandboxSummary: '3/4 tests passed',
            readabilityNotes: ['拆分双向链表节点操作'],
          }),
        }),
      },
    );
    expect(out.annotations).toHaveLength(1);
    expect(typeof createStudioCritiqueRoutePack).toBe('function');
  });
});
