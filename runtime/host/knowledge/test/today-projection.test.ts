import { beforeEach, expect, it, vi } from 'vitest';
import type { Db, GatherContext, ReadTransaction } from '@mangekyo/kernel/host-api';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import {
  gradeWorkbook, workbookAttemptType, workbookGradingVersion, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openOrganizer } from '../organizer.ts';

const now = '2026-12-11T09:00:00.000Z';
const params = new URLSearchParams({ timeZone: 'UTC' });
const tx = { learner: studioLearner, query: async () => ({ rows: [], rowCount: 0 }) } as ReadTransaction;
const snapshot = vi.fn((_scope: unknown, fn: (inner: ReadTransaction) => unknown) => fn(tx));
const reads: string[][] = [];
const facts: { type: string; value: unknown; ref: { id: string; rev: number }; purpose: string[] }[] = [];
const add = (type: string, value: unknown) => {
  const id = stableId('today-host', String(facts.length));
  facts.push({ type, value, ref: { id, rev: 1 }, purpose: ['storage'] });
  return id;
};
const exam = (date: string) => add(planRuleType, { kind: 'exam', date, scope: ['微分', '积分'], weights: [] });
const paper = (title: string) => add(workbookPaperType, {
  title, materialId: null, savedAt: now,
  questions: [{ id: 'q', kind: 'numeric', prompt: '1+1', answer: 2, tolerance: 0, unit: null, explanation: null }],
});
const assemble = vi.fn(async () => ({
  digest: 'digest', omissions: [], totalEstimatedTokens: 7, blocks: [{ id: 'B0', items: [{ text: '拒绝微分' }] }],
}));
const flow = vi.fn(async () => indexRecordFlowSnapshot([], []));
const retrieval = vi.fn(async (_tx: unknown, _request: unknown) => ({ keypoints: [] }));
const goal = vi.fn(async () => ({ state: 'unset' }));
const gather = vi.fn(async (db: Db, scope: { learner: typeof studioLearner }, run: (ctx: GatherContext) => unknown) =>
  db.snapshot(scope, async inner => {
    expect(inner).toBe(tx);
    return { plan: await run({ read: {}, snapshotTick: '27' } as GatherContext) };
  }));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  gatherSnapshot: (...args: Parameters<typeof gather>) => gather(...args),
  readFactCollection: async function* (inner: unknown, _read: unknown, types: string[], options?: { pinTypes: string[] }) {
    expect(inner).toBe(tx);
    if (types.includes(workbookPaperType)) expect(options?.pinTypes).toEqual([workbookPaperType]);
    reads.push(types);
    yield* facts.filter(f => types.includes(f.type));
  },
}));
vi.mock('@mangekyo/module-learner/views/workbook-appeal-grade', async original => ({
  ...await original<typeof import('@mangekyo/module-learner/views/workbook-appeal-grade')>(),
  readWorkbookAppealGrades: async () => new Map(),
}));
vi.mock('../learner-context.ts', () => ({ createLearnerContextAssembler: () => ({ assemble }) }));
vi.mock('../../core/record-flow.ts', () => ({ loadRecordFlowSnapshot: () => flow() }));
vi.mock('../strategic-alignment.ts', () => ({ openStrategicAlignment: () => ({ getAlignmentInTx: async () => null }) }));
vi.mock('../studio-retrieval.ts', () => ({
  retrieveStudioContext: (...args: Parameters<typeof retrieval>) => retrieval(...args), retrievalContentOrder: () => [],
}));
vi.mock('@mangekyo/module-activity/views/learning-overview', () => ({ readGoal: () => goal() }));
vi.mock('@mangekyo/module-activity/views/learning-attempt-read', () => ({ allAssessments: async () => new Map() }));
const practiceWords = vi.fn<() => Promise<unknown[]>>(async () => []);
vi.mock('@mangekyo/module-learner/views/memorize-read', () => ({ readVocabPracticeWords: () => practiceWords() }));
vi.mock('@mangekyo/module-learner/views/vocab-rehearsal', () => ({ nextVocabRehearsal: async () => null }));

async function organizer(paused = false) {
  const [activity, plan] = await loadStudioTestModules('activity', 'plan');
  const hooks = { onFactsChanged: async () => {} };
  return openOrganizer({ snapshot } as unknown as Db, activity, plan, hooks, { paused: async () => paused }, undefined, () => now);
}
beforeEach(() => {
  reads.length = 0;
  facts.length = 0;
  vi.clearAllMocks();
});

it.each(['2026-12-11', '2026-12-19'])('考日或窗口外 %s 直接出卡，不采集候选', async date => {
  exam(date);
  const sheet = await (await organizer()).pocketCheatsheet(params);
  expect(sheet.data.panels[2]?.items).toEqual([]);
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(gather).not.toHaveBeenCalled();
  expect(goal).not.toHaveBeenCalled();
});

it('考前出卡只采集一次，复用同一份 C5 和图谱，缺订正时保留范围顺序', async () => {
  exam('2026-12-12');
  paper('微分');
  assemble.mockResolvedValueOnce({ digest: 'digest', omissions: [], totalEstimatedTokens: 7, blocks: [] });
  const sheet = await (await organizer()).pocketCheatsheet(params);
  expect(sheet.data.panels[2]?.items.map(item => item.title)).toEqual(['微分', '积分']);
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(gather).toHaveBeenCalledTimes(1);
  expect(goal).toHaveBeenCalledTimes(1);
  expect(assemble).toHaveBeenCalledTimes(1);
  expect(flow).toHaveBeenCalledTimes(1);
  expect(reads.flat().filter(type => type === planRuleType)).toHaveLength(1);
  expect(reads.flat()).not.toContain(captureSourceType);
  expect(retrieval).not.toHaveBeenCalled();
});

it('完整今天先滤拒绝，保留锁定和原顺序，仅用类别召回，透传快照水位', async () => {
  paper('微分');
  const first = paper('积分');
  const locked = paper('几何');
  add(planRuleType, { kind: 'lock', date: '2026-12-11', activityId: locked + '@1' });
  const today = await (await organizer()).today(params);
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(retrieval.mock.calls).toEqual([[tx, { scene: 'today_plan', query: '复习巩固', anchors: [first, locked] },
    'learner', expect.any(Function), undefined, new Date(now)]]);
  expect(today).toMatchObject({ observedThrough: '27', contextMeta: { activeRefusalCount: 1, digest: 'digest' } });
  expect(reads.flat()).toContain(captureSourceType);
  expect(today.protectedItems.map(c => c.id)).toContain(locked + '@1');
});

it.each([false, true])('图谱标题激活未到期词需要教学用途 · %s', async teaching => {
  const concept = {
    id: stableId('today-concept'), type: 'content.asset', rev: 1, author: 'learner', createdTick: '1',
    data: { kind: 'concept', title: 'mitigate flood risk' }, purpose: teaching ? ['storage', 'teaching'] : ['storage'],
  };
  flow.mockResolvedValueOnce(indexRecordFlowSnapshot([concept], []));
  await expectWordActivation(teaching);
});

it.each(['仅保存', '上游材料不可读', '允许教学'])('题干用于激活未到期词前核对教学授权 · %s', async mode => {
  add(workbookPaperType, {
    title: '材料练习', materialId: mode === '上游材料不可读' ? stableId('withdrawn') : null, savedAt: now,
    questions: [{ id: 'q', kind: 'numeric', prompt: 'mitigate flood risk', answer: 2, tolerance: 0, unit: null, explanation: null }],
  });
  if (mode !== '仅保存') facts.at(-1)!.purpose.push('teaching');
  await expectWordActivation(mode === '允许教学');
});

async function expectWordActivation(teaching: boolean) {
  practiceWords.mockResolvedValueOnce(['mitigate', 'flood', 'risk'].map(key => ({
    key, head: key, lang: 'en', origin: 'imported', schedule: { level: 2, dueDay: '2026-12-12' },
  })));
  await (await organizer()).today(params);
  const { plan } = await gather.mock.results[0]!.value;
  const vocab = plan.data.candidates.find((c: { id: string }) => c.id.startsWith('vocab-deck:'));
  expect(vocab?.evidence).toEqual(teaching ? ['mitigate', 'flood', 'risk'] : undefined);
}

it('暂停时不召回，保留暂停标记并关闭考后复盘', async () => {
  paper('积分');
  const today = await (await organizer(true)).today(params);
  expect(today).toMatchObject({ paused: true, postExamAutopsy: null, items: [] });
  expect(retrieval).not.toHaveBeenCalled();
});

function submit(title: string, answer: string) {
  const paperId = paper(title);
  const value = workbookPaper(facts.at(-1)?.value);
  const { answers, feedback } = gradeWorkbook(value, { q: answer });
  add(workbookAttemptType, {
    paperId, requestId: 'attempt-' + paperId, gradingVersion: workbookGradingVersion,
    submittedAt: '2026-12-10T16:00:00.000Z', answers, feedback, paper: value,
  });
  return paperId;
}

it('考前两卷均有未订正题，取主题时仍排除 C5 拒绝项', async () => {
  exam('2026-12-13');
  submit('微分', '3');
  submit('积分', '3');
  const sheet = await (await organizer()).pocketCheatsheet(params);
  expect(sheet.data.panels[2]?.items.map(item => item.title)).toEqual(['积分']);
  expect(retrieval).not.toHaveBeenCalled();
});

it('同一次作答按本地日计入今天，明日热身仍能使用同卷', async () => {
  const paperId = submit('积分', '2');
  const today = await (await organizer()).today(new URLSearchParams({ timeZone: 'Asia/Tokyo' }));
  expect(today.protectedItems).toMatchObject([{ id: paperId + '@1', state: 'completed', date: '2026-12-11' }]);
  expect(today.tomorrowWarmup).toMatchObject({ day: '2026-12-12', state: 'suggested', activityId: paperId + '@1' });
});

it('缺订正时口袋卡与通勤音频均不回填已拒绝的主题，先过滤再截取', async () => {
  add(planRuleType, { kind: 'exam', date: '2026-12-12', scope: ['微分', '积分', '数列', '几何'], weights: [] });
  const api = await organizer();
  const sheet = await api.pocketCheatsheet(params);
  expect(sheet.data.panels[2]?.items.map(item => item.title)).toEqual(['积分', '数列', '几何']);
  const script = (await api.commuteAudio(params)).segments.map(segment => segment.spokenText).join('');
  expect(script).not.toContain('微分');
  expect(script).toContain('几何');
});

it('候选采集失败时口袋卡回退到考试范围，完整今天仍抛出原错误', async () => {
  exam('2026-12-13');
  const error = new Error('无法读取目标');
  goal.mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockRejectedValueOnce(error);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const api = await organizer();
    const sheet = await api.pocketCheatsheet(params);
    expect(sheet.data.panels[2]?.items.map(item => item.title)).toEqual(['积分']);
    const script = (await api.commuteAudio(params)).segments.map(segment => segment.spokenText).join('');
    expect(script).not.toContain('微分');
    expect(script).toContain('积分');
    expect(warn).toHaveBeenCalledWith('离线复习主题无法筛选，采用考试范围。', 'unavailable');
    await expect(api.today(params)).rejects.toBe(error);
  } finally {
    warn.mockRestore();
  }
});

it('离线筛选复用规则快照时仍隔离好奇心规则', async () => {
  exam('2026-12-13');
  submit('积分', '3');
  add(planRuleType, { kind: 'roam', date: '2026-12-11', curiosityWilderness: true });
  const api = await organizer();
  const sheet = await api.pocketCheatsheet(params);
  expect(sheet.data.panels[2]?.items.map(item => item.title)).toEqual(['积分']);
  expect(await gather.mock.results[0]?.value).toMatchObject({ plan: { data: { roamMode: false } } });
  expect(reads.flat().filter(type => type === planRuleType)).toHaveLength(1);
});
