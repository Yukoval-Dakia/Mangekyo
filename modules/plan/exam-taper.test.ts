import { expect, it } from 'vitest';
import { projectPendingCorrectionCandidates } from './views/today.ts';
import { buildSteadyStateNote } from './views/transfer-bridge.ts';
import { deriveExamTaper, examTaperReviewTopics, projectExamReview, stableExamAssetTopics } from './views/exam-taper.ts';
import { filterCandidatesByC5Refusals, type TodayC5Signals } from './views/today-c5-signals.ts';
import type { PlanRule } from './views/rules.ts';
import { planToday } from './derivers/today/schedule.ts';
import type { PlanCandidate } from './views/today.ts';

const aid: PlanCandidate = {
  id: 'old-aid', title: '回看漏项', topic: '物理', kind: 'review', minutes: 3, input: 'tap',
  open: { kind: 'material', id: 'old', rev: 1 }, reason: '上次遗漏', evidence: ['old@1'],
  durationBasis: '三分钟', delayImpact: '遗漏会再次出现', examPrep: { kind: 'first-aid' },
};
const novel: PlanCandidate = { ...aid, id: 'new-drill', kind: 'probe', examPrep: { kind: 'timed' } };
const inProgress: PlanCandidate = { ...novel, id: 'ongoing', state: 'in-progress' };
const stable: PlanCandidate = { ...aid, id: 'stable', topic: '力学', retention: 0.91 };
const rules: PlanRule[] = [
  { kind: 'exam', date: '2026-12-08', title: '选考', scope: ['物理', '力学'], weights: [] },
  { kind: 'lock', date: '2026-12-05', activityId: novel.id },
  { kind: 'lock', date: '2026-12-07', activityId: novel.id },
  { kind: 'defer', activityId: novel.id, until: '2026-12-08' },
  { kind: 'schoolwork', date: '2026-12-08', minutes: 60, topic: '校内任务' },
];
const plan = (now: string) => planToday({
  now, timeZone: 'Asia/Shanghai', rules, candidates: [aid, novel, stable, inProgress],
  lastOpenedAt: '2026-11-01T08:00:00Z',
  constraints: { budget_min: null, deadlines: [], locks: [] },
});

it('only offers witnessed old review at T-72, even after a long break and with a new drill locked', () => {
  const result = plan('2026-12-04T16:00:00Z');
  expect(result.examTaper?.stage).toBe('steady');
  expect(result.shortlist.sort()).toEqual(['old-aid', 'stable']);
  expect(result.protectedItems.map(item => item.id)).toEqual([novel.id, inProgress.id]);
  expect(result.conflicts[0]?.constraints).toContain(novel.id);
});

it('at T-24 preserves protected work and only offers stable topics', () => {
  const result = plan('2026-12-06T16:00:00Z');
  expect(result.examTaper).toMatchObject({ stage: 'quiet', stableTopics: ['力学'] });
  expect([result.items, result.shortlist, result.actions]).toEqual([[], [], []]);
  expect(result.protectedItems.map(item => item.id)).toEqual([novel.id, inProgress.id]);
  expect(result.conflicts[0]?.constraints).toContain(novel.id);
});

it('exam day admits no new practice and keeps in-progress work', () => {
  expect(plan('2026-12-07T16:00:00Z')).toMatchObject({
    examTaper: { stage: 'exam_day', pocketTopics: [], stableTopics: [] },
    protectedItems: [inProgress], items: [], schoolMinutes: 0, totalMinutes: 3, actions: [],
  });
  expect(plan('2026-12-08T16:00:00Z').examTaper).toBeUndefined();
  expect(plan('2026-12-04T15:59:59Z').examTaper).toBeUndefined();
});

it('MAN-233 keeps the same ordered topics when the offline reader stops before planning', () => {
  const scope = ['电场', '折射', '全反射', '力学', '静电', '光学', '电路', '热学', '波动'];
  const pending = (topic: string, extra: Partial<PlanCandidate> = {}): PlanCandidate => ({
    ...stable, topic, title: topic, id: topic,
    pendingCorrection: { incorrectCount: 1, partialCount: 0, itemIds: ['q'], attemptId: topic, attemptRev: 1 },
    ...extra,
  });
  const signals: TodayC5Signals = {
    carePaused: false, refusedTopics: ['静电'], refusalNotices: ['今天不看静电'],
    preferredFormat: null, preferRoam: false, eveningCutoffHour: null, goalText: null,
    ruleDirectives: [], rubricTopics: [], mistakeCrystals: [], cognitionCues: [],
    optimalStopMinutes: null, fatigue: null, totalEstimatedTokens: 0,
  };
  const candidates = filterCandidatesByC5Refusals([
    pending('静电'),
    pending('全反射', { refused: true }),
    pending('电场', { evidence: [] }),
    pending('核物理'),
    pending('力学'),
    pending('力学', { id: '第二份力学订正' }),
    pending('折射', { retention: 0.1 }),
    pending('热学'),
    pending('电路'),
    pending('波动'),
  ], signals);
  const localRules: PlanRule[] = [
    { kind: 'exam', date: '2026-12-08', scope, weights: [] },
    { kind: 'lock', date: '2026-12-07', activityId: '热学' },
  ];
  const today = planToday({
    now: '2026-12-06T16:00:00Z', timeZone: 'Asia/Shanghai',
    rules: localRules, candidates, c5Signals: signals,
    constraints: { budget_min: null, deadlines: [], locks: [] },
  });
  const topics = examTaperReviewTopics(deriveExamTaper(localRules, '2026-12-07')!, candidates);
  expect(today.protectedItems.map(item => item.id)).toEqual(['热学']);
  expect(topics).toEqual({ pocketTopics: ['力学', '折射', '热学'], stableTopics: ['力学', '热学', '电路'] });
  expect(today.examTaper).toMatchObject(topics);
  expect(examTaperReviewTopics(deriveExamTaper(localRules, '2026-12-08')!, candidates))
    .toEqual({ pocketTopics: [], stableTopics: [] });
});

it('MAN-233 limits fallback to witnessed solid topics in the nearest exam scope', () => {
  const quiet = deriveExamTaper(rules, '2026-12-07')!;
  const topic = { masteryLevel: 'solid', retrievability: 0.9, subject: '物理' };
  const assets = [
    { ...topic, title: '不相关', subject: '化学' },
    { ...topic, title: '缺掌握证据', masteryLevel: 'unknown' },
    { ...topic, title: '力学', subject: '综合' },
    { ...topic, title: '力学' },
    { ...topic, title: '折射' },
    { ...topic, title: '干涉' },
    { ...topic, title: '衍射' },
  ];
  expect(stableExamAssetTopics(quiet, assets)).toEqual(['力学', '折射', '干涉']);
  expect(stableExamAssetTopics(quiet, [])).toEqual([]);
  expect(stableExamAssetTopics(quiet, assets, ['力学'])).not.toContain('力学');
});

it.each(['partial', 'incorrect'] as const)('MAN-280 考前三天只投影获准且未订正的 %s，留神盘与防雷卡共用主题', outcome => {
  const policy = deriveExamTaper(rules, '2026-12-05')!;
  const source = {
    paperId: 'p', paperRev: 1, attemptId: 'a', attemptRev: 1, submittedAt: '2026-12-04T08:00:00Z', title: '模拟卷',
    items: [{ itemId: 'q', outcome, corrected: false, source: 'attempt' as const, evidenceRef: 'a@1' }],
  };
  const pending = projectPendingCorrectionCandidates([source]);
  const topic = '动量守恒与碰撞模型';
  const graph = [
    { conceptId: 'momentum', title: topic, subject: '物理', state: 'unknown' },
    { conceptId: 'refusal', title: '电场', subject: '物理', state: 'observed', condition: 'shaky' },
    { conceptId: 'other', title: '电解', subject: '化学', state: 'observed', condition: 'shaky' },
    { conceptId: 'prior', title: '折射', subject: '物理', state: 'prior_belief', condition: 'shaky' },
  ] as const;
  const attempt = { conceptId: 'momentum', submission: { id: 'a', rev: 1 }, itemId: 'q', outcome, exposure: 'independent' };
  const review = projectExamReview(policy, pending, ['电场'], graph, [attempt]);
  expect(review.pocketTopics).toEqual([topic]);
  const note = buildSteadyStateNote(review)!;
  expect(note.lines[1]).toContain('留神盘：' + topic);
  expect(note.lines[2]).not.toContain(topic);
  expect(note.lines.join('')).not.toMatch(/电场|电解|模拟卷/);
  const corrected = projectPendingCorrectionCandidates([{ ...source, items: [{ ...source.items[0]!, corrected: true }] }]);
  expect(projectExamReview(policy, corrected, ['电场'], graph, [attempt]).pocketTopics).toEqual([]);
  for (const mismatch of [{ itemId: 'other' }, { exposure: 'exposed' }, { submission: { id: 'a', rev: 2 } }]) {
    expect(projectExamReview(policy, pending, ['电场'], graph, [{ ...attempt, ...mismatch }]).pocketTopics).toEqual([]);
  }
});

it('MAN-280 有独立观测的薄弱点即使没有订正任务也能进防雷卡，考试日收起', () => {
  const concept = { conceptId: 'a', title: '电磁感应双杆模型', subject: '物理', state: 'observed', condition: 'shaky' } as const;
  const topics = (day: string) => projectExamReview(deriveExamTaper(rules, day)!, [], [], [concept, concept], []).pocketTopics;
  expect(topics('2026-12-05')).toEqual([concept.title]);
  expect(topics('2026-12-08')).toEqual([]);
});

it('MAN-280 同一题册跨多次作答的待订正题分别按各自作答关联概念', () => {
  const policy = deriveExamTaper(rules, '2026-12-05')!;
  const pending = projectPendingCorrectionCandidates([
    {
      paperId: 'p-multi', paperRev: 1, attemptId: 'a1', attemptRev: 1,
      submittedAt: '2026-12-03T08:00:00Z', title: '分次模拟卷',
      items: [{ itemId: 'q1', outcome: 'incorrect', corrected: false, source: 'attempt', evidenceRef: 'a1@1' }],
    },
    {
      paperId: 'p-multi', paperRev: 1, attemptId: 'a2', attemptRev: 2,
      submittedAt: '2026-12-04T08:00:00Z', title: '分次模拟卷',
      items: [{ itemId: 'q2', outcome: 'partial', corrected: false, source: 'rubric', evidenceRef: 'a2@2' }],
    },
  ]);
  expect(pending[0]?.pendingCorrection?.itemAttempts).toEqual([
    { itemId: 'q1', attemptId: 'a1', attemptRev: 1 },
    { itemId: 'q2', attemptId: 'a2', attemptRev: 2 },
  ]);
  const graph = [
    { conceptId: 'mech', title: '牛顿运动定律', subject: '物理', state: 'unknown' },
    { conceptId: 'field', title: '带电粒子在电场中的偏转', subject: '物理', state: 'unknown' },
  ] as const;
  const attempts = [
    { conceptId: 'mech', submission: { id: 'a1', rev: 1 }, itemId: 'q1', outcome: 'incorrect', exposure: 'independent' },
    { conceptId: 'field', submission: { id: 'a2', rev: 2 }, itemId: 'q2', outcome: 'partial', exposure: 'independent' },
  ];
  const review = projectExamReview(policy, pending, [], graph, attempts);
  expect(review.pocketTopics).toEqual(['牛顿运动定律', '带电粒子在电场中的偏转']);
  const note = buildSteadyStateNote(review)!;
  expect(note.lines[1]).toContain('牛顿运动定律');
  expect(note.lines[1]).toContain('带电粒子在电场中的偏转');
});

it.each(['2026-12-05', '2026-12-07'])('MAN-334 %s 双向匹配学科，限制稳拿盘和留神盘范围', day => {
  const scope = ['physics', 'CHEMISTRY', 'biology', '数学'];
  const policy = deriveExamTaper([{ kind: 'exam', date: '2026-12-08', scope, weights: [] }], day)!;
  const graph = [
    { subject: '物理', title: '动量守恒' }, { subject: '化学', title: '盐类水解' },
    { subject: '生物', title: '细胞分裂' }, { subject: 'mathematics', title: '函数' },
    { subject: '历史', title: '商鞅变法' },
  ].map(c => ({ ...c, conceptId: c.title, state: 'observed' as const, condition: 'shaky' as const }));
  const review = projectExamReview(policy, [], ['biology'], graph, []);
  expect(review.pocketTopics).toEqual(['动量守恒', '盐类水解', '函数']);
  expect(review.concepts.map(c => c.title)).toEqual(review.pocketTopics);
  const assets = graph.map(c => ({ ...c, masteryLevel: 'solid', retrievability: 0.9 })).reverse();
  expect(stableExamAssetTopics(policy, assets)).toEqual(['函数', '细胞分裂', '盐类水解']);
});
