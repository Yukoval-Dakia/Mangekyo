import { expect, it } from 'vitest';
import { projectPendingCorrectionCandidates } from './views/today.ts';
import { mergeStableTopics, projectOfflineTopics } from './views/organizer-slice.ts';
import { resolveCampaignState } from './views/campaign-and-micro.ts';
import { buildSteadyStateNote } from './views/transfer-bridge.ts';
import { deriveExamTaper, projectExamReview, stableExamAssetTopics } from './views/exam-taper.ts';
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

it('MAN-353 冲刺说明只在真实考期窗口内标注距考天数', () => {
  const manual: PlanRule = { kind: 'campaign', campaign: 'sprint' };
  const now = '2026-11-18T08:00:00Z';
  for (const [daysToExam, exams] of [[20, rules], [null, []]] as const) {
    const state = resolveCampaignState({ now, rules: [manual, ...exams] });
    expect(state).toMatchObject({ phase: 'sprint', source: 'rule', daysToExam });
    expect(state.description).not.toContain('距考 4–14 天');
  }
  expect(resolveCampaignState({ now: '2026-11-28T08:00:00Z', rules })).toMatchObject({
    source: 'deadline', daysToExam: 10, description: expect.stringContaining('距考 4–14 天'),
  });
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

it.each(['partial', 'incorrect'] as const)('MAN-280 考前三天只投影获准且未订正的 %s，留神盘与防雷卡共用主题', outcome => {
  const policy = deriveExamTaper(rules, '2026-12-05')!;
  const source = {
    paperId: 'p', paperRev: 1, attemptId: 'a', attemptRev: 1, submittedAt: '2026-12-04T08:00:00Z', title: '模拟卷',
    items: [{ itemId: 'q', outcome, corrected: false, source: 'attempt' as const, evidenceRef: 'a@1' }],
  };
  const pending = projectPendingCorrectionCandidates([source]);
  const retry = { ...source, attemptId: 'b', submittedAt: '2026-12-04T09:00:00Z' };
  expect(projectPendingCorrectionCandidates([retry, source], new Set(['b:q']))).toEqual([]);
  const topic = '动量守恒与碰撞模型';
  const graph = [
    { conceptId: 'momentum', title: topic, subject: '物理', state: 'unknown' },
    { conceptId: 'refusal', title: '电场', subject: '物理', state: 'observed', condition: 'shaky' },
    { conceptId: 'other', title: '电解', subject: '化学', state: 'observed', condition: 'shaky' },
    { conceptId: 'prior', title: '折射', subject: '物理', state: 'prior_belief', condition: 'shaky' },
  ] as const;
  const attempt = { conceptId: 'momentum', submission: { id: 'a', rev: 1 }, itemId: 'q', outcome, exposure: 'independent' };
  const review = projectExamReview(policy, pending, ['refusal'], graph, [attempt]);
  expect(review.pocketTopics).toEqual([topic]);
  const note = buildSteadyStateNote(review)!;
  expect(note.lines[1]).toContain(topic);
  expect(note.lines[2]).not.toContain(topic);
  expect(note.lines.join('')).not.toMatch(/电场|电解|模拟卷/);
  const corrected = projectPendingCorrectionCandidates([{ ...source, items: [{ ...source.items[0]!, corrected: true }] }]);
  expect(projectExamReview(policy, corrected, ['refusal'], graph, [attempt]).pocketTopics).toEqual([]);
  for (const mismatch of [{ itemId: 'other' }, { exposure: 'exposed' }, { submission: { id: 'a', rev: 2 } }]) {
    const out = projectExamReview(policy, pending, ['refusal'], graph, [{ ...attempt, ...mismatch }]);
    expect(out.pocketTopics).toEqual([]);
  }
});

it('MAN-378 复学时独立作答仍不足以判断的内容和未测内容均不进入稳固或薄弱项', () => {
  const concepts = [
    { conceptId: 's', title: '相似', subject: '几何', state: 'observed', condition: 'steady' },
    { conceptId: 'w', title: '平行', state: 'observed', condition: 'shaky' },
    { conceptId: 'i', title: '旋转', state: 'observed' },
    { conceptId: 'u', title: '对称', state: 'unknown' },
  ] as const;
  expect(buildSteadyStateNote({ reentry: true, concepts: [] })).toBeNull();
  const quietTopics = mergeStableTopics(['相似'], ['几何 · 相似', '平行', '旋转', '对称', '全等', ' '], [], concepts);
  expect(quietTopics).toEqual(['相似', '全等']);
  expect(mergeStableTopics(['相似'], [], ['几何 · 相似'], concepts)).toEqual([]);
  expect(buildSteadyStateNote({ concepts, pocketTopics: ['几何 · 相似'] })!.lines[0]).toBe('');
  const note = (titles: string[]) => buildSteadyStateNote({ concepts, pocketTopics: [], quietTopics: titles })!;
  expect(note(quietTopics).lines[0]).toContain('全等');
  expect(note([]).lines[0]).toBe('');
  const { lines } = buildSteadyStateNote({ reentry: true, concepts, pocketTopics: [] })!;
  expect(lines.map(line => concepts.filter(c => line.includes(c.title)).map(c => c.conceptId)))
    .toEqual([['s'], ['w'], ['i', 'u']]);
});

it('MAN-378 同名主题按学科区分，薄弱项不覆盖另一学科的稳固项', () => {
  const policy = { ...deriveExamTaper(rules, '2026-12-07')!, scope: [] };
  const math = { conceptId: 'm', title: '函数', subject: '数学', state: 'observed', condition: 'steady' } as const;
  const code = { ...math, conceptId: 'c', subject: '编程' };
  const concepts = [math, { ...code, condition: 'shaky' }] as const;
  const { pocketTopics } = projectExamReview(policy, [], [], concepts, []);
  const subjects = ['数学 · 函数', '编程 · 函数'];
  expect(pocketTopics).toEqual([subjects[1]]);
  const assets = stableExamAssetTopics(policy, concepts);
  expect(mergeStableTopics(assets, [], pocketTopics, concepts)).toEqual([subjects[0]]);
  expect(mergeStableTopics([], subjects, [], [math, code])).toEqual(subjects);
});

it('MAN-378 打印版的防雷主题不重复列为稳固项', () => {
  const concept = { conceptId: 'm', title: '力学', state: 'observed', condition: 'steady' } as const;
  expect(projectOfflineTopics([concept], [], {}, ['力学'])).toEqual([]);
});
