import { beforeEach, expect, it, vi } from 'vitest';
import type { Db, GatherContext, ReadTransaction } from '@mangekyo/kernel/host-api';
import { materialType } from '@mangekyo/module-activity/views/library-values';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import {
  gradeWorkbook, workbookAttemptType, workbookGradingVersion, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import { projectStrategicAlignment, type StrategicAlignmentSnapshot } from '@mangekyo/module-plan/views/strategic-alignment';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { nodePracticeRequest, openOrganizer } from '../organizer.ts';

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
const mutate = vi.fn(async (command: { input: { id: string } }) => ({ wrote: [{ id: command.input.id, rev: 1 }] }));
const gather = vi.fn(async (db: Db, scope: { learner: typeof studioLearner }, run: (ctx: GatherContext) => unknown) =>
  db.snapshot(scope, async inner => {
    expect(inner).toBe(tx);
    return { plan: await run({ read: {}, snapshotTick: '27' } as GatherContext) };
  }));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  createBusScope: () => ({ mutate }),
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
const alignment = vi.fn<() => Promise<StrategicAlignmentSnapshot | null>>(async () => null);
vi.mock('../strategic-alignment.ts', () => ({ openStrategicAlignment: () => ({ getAlignmentInTx: alignment }) }));
vi.mock('../studio-retrieval.ts', () => ({
  retrieveStudioContext: (...args: Parameters<typeof retrieval>) => retrieval(...args), retrievalContentOrder: () => [],
}));
vi.mock('@mangekyo/module-activity/views/learning-overview', () => ({ readGoal: () => goal() }));
vi.mock('@mangekyo/module-activity/views/learning-attempt-read', () => ({ allAssessments: async () => new Map() }));
const practiceWords = vi.fn<() => Promise<unknown[]>>(async () => []);
vi.mock('@mangekyo/module-learner/views/memorize-read', async original => ({
  ...await original<object>(),
  readVocabPracticeWords: () => practiceWords(),
}));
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

it('任务请求按已加载的历史命令校验，兼容旧 rev 且不让新任务直接变为已完成', async () => {
  const api = await organizer();
  const requestId = 'task-create';
  const id = stableId('organizer-task', requestId);
  const draft = { requestId, title: '  整理讲义  ', date: '2026-02-28', done: true };
  await api.task(draft);
  await api.task({ requestId: 'task-done', id, rev: 7, done: true });
  await api.task({ requestId: 'task-redo', id, rev: 7, expectedRev: 8, done: false });
  expect(mutate.mock.calls.map(([command]) => command)).toMatchObject([
    { type: 'activity.organizerCreateTask', input: { id, data: { title: '整理讲义', date: draft.date, done: false } } },
    { type: 'activity.organizerSetTaskDone', input: { id, expectedRev: 7, done: true } },
    { type: 'activity.organizerSetTaskDone', input: { id, expectedRev: 8, done: false } },
  ]);
  await expect(api.task({ ...draft, date: '2026-02-29' })).rejects.toMatchObject({ status: 400, message: '请选择有效日期。' });
  await expect(api.task({ requestId, id, rev: 0, done: true })).rejects.toMatchObject({ status: 400, message: '版本号无效。' });
  await expect(api.task({ requestId, id, rev: 1, done: 1 })).rejects.toMatchObject({ status: 400, message: '完成状态无效。' });
  expect(mutate).toHaveBeenCalledTimes(3);
});

it('旧笔记 body 经 activity 命令规范化，显式 markdown 优先', async () => {
  const api = await organizer();
  const requestId = 'note-create';
  const id = stableId('organizer-note', requestId);
  const draft = { requestId, title: '  讲义  ', body: '  原文  ' };
  await api.note(draft);
  await api.note({ ...draft, requestId: 'note-save', id, rev: 7, markdown: '新正文' });
  expect(mutate.mock.calls.map(([command]) => command)).toMatchObject([
    { type: 'activity.organizerCreateNote', input: { id, title: '讲义', markdown: draft.body } },
    { type: 'activity.organizerSaveNote', input: { id, expectedRev: 7, markdown: '新正文' } },
  ]);
});

it('内置包要求明确教学授权，不能代填 actor 或越过版本和选项校验', async () => {
  const api = await organizer();
  const input = { requestId: 'submit-pack', id: 'pack/reading', rev: 1, choice: 1, consent: 'teaching' };
  await expect(api.open(new URLSearchParams({ kind: 'pack', id: input.id, rev: '0' }))).rejects.toMatchObject({ status: 400 });
  await expect(api.open(new URLSearchParams({ kind: 'pack', id: input.id, rev: '1' }))).resolves.toMatchObject({ rev: 1 });
  for (const change of [{ consent: 'storage' }, { actor: 'learner' }, { rev: '1' }, { choice: -1 }]) {
    await expect(api.submit({ ...input, ...change })).rejects.toMatchObject({ status: 400 });
  }
  expect(mutate).not.toHaveBeenCalled();
  await expect(api.submit(input)).resolves.toMatchObject({ result: 'correct' });
  expect(mutate).toHaveBeenCalledTimes(1);
});

it('节点练习保留规范与旧请求的两种回放 ID，先校验请求再组卷', () => {
  const requestId = 'practice-123';
  const canonicalId = stableId('graph-quick-paper', 'node', requestId, '2', '15');
  expect(nodePracticeRequest({ requestId, count: 2, durationMinutes: 15 }, 'node')).toEqual({
    canonicalId, count: 2, durationMinutes: 15, paperIds: [canonicalId, requestId].map(key => stableId('workbook-paper', key)),
  });
  expect(nodePracticeRequest({ requestId: 'short' }, 'node')).toEqual({ error: '这次没能抽题，请重新试一次。' });
  expect(nodePracticeRequest({ requestId, count: 6 }, 'node')).toEqual({ error: '抽题数量须为 1 到 5。' });
  expect(nodePracticeRequest({ requestId, durationMinutes: 241 }, 'node')).toEqual({ error: '练习时长无效。' });
});

it('连交三份笔记时仍能做原先的摸底题', async () => {
  const api = await organizer();
  const options = new URLSearchParams({ timeZone: 'UTC', debugPack: '1' });
  const before = (await api.today(options)).items.map(item => item.candidate.id);
  for (const title of ['生物', '物理', '化学']) add(materialType, { title, text: title, savedAt: now });
  const after = (await api.today(options)).items.map(item => item.candidate);
  expect(after.filter(item => item.freshMaterial)).toHaveLength(1);
  expect(after.some(item => before.includes(item.id))).toBe(true);
});

it('45 分钟筛选后不再补入短内容包，已锁项目仍受保护', async () => {
  const api = await organizer();
  const options = { timeZone: 'UTC', debugPack: '1' };
  const brief = await api.today(new URLSearchParams({ ...options, mode: 'one-hand' }));
  const locked = brief.items[0]!.candidate;
  add(planRuleType, { kind: 'lock', date: brief.day, activityId: locked.id });
  const longer = await api.today(new URLSearchParams({ ...options, duration: '45min+' }));
  expect(longer.protectedItems).toEqual([locked]);
  expect(longer.items).toEqual([]);
});

it('长假摸底只在显式选择后启用，真实练习到达后不混排内置包', async () => {
  const api = await organizer();
  const options = { timeZone: 'UTC', debugPack: '1' };
  const today = (extra = {}) => api.today(new URLSearchParams({ ...options, ...extra }));
  const cold = await today();
  expect(cold.items).toHaveLength(2);
  expect(cold.assumedMinutes).toBe(15);
  const date = cold.day;
  const locked = 'pack/reflection';
  const lock = add(planRuleType, { kind: 'lock', date, activityId: locked });
  add(planRuleType, { kind: 'schoolwork', date, minutes: 7, topic: '校内作业' });
  exam('2026-12-18');
  const returning = { lastOpenedAt: '2026-11-18T05:00:00Z' };
  expect((await today(returning)).items).toEqual([]);
  const optIn = { ...returning, probe: '1' };
  const first = await today(optIn);
  expect(first).toMatchObject({ returning: true, campaign: 'sprint', schoolMinutes: 7, protectedItems: [{ id: locked }] });
  expect(first.items).toHaveLength(1);
  expect(first.items[0]?.candidate.open?.kind).toBe('pack');
  const id = paper('接着练');
  const conflict = await today(returning);
  expect(conflict.items).toEqual([]);
  expect(conflict.conflicts[0]?.constraints).toContain(locked);
  facts.splice(facts.findIndex(f => f.ref.id === lock), 1);
  expect((await today(returning)).items.map(item => item.candidate.id)).toEqual([id + '@1']);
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

it('MAN-212 召回前按微时段保护顺序筛选，锁定不绕过拒绝、休眠、分诊和校内减免', async () => {
  const first = paper('几何');
  const refused = paper('微分');
  const dormant = paper('矩阵');
  const parked = paper('数列');
  const school = paper('三角');
  const locked = paper('积分');
  const last = paper('向量');
  for (const id of [locked, refused, dormant, parked, school]) {
    add(planRuleType, { kind: 'lock', date: '2026-12-11', activityId: id + '@1' });
  }
  alignment.mockResolvedValueOnce(projectStrategicAlignment({
    now, campaign: { manualOverride: 'converge', dormantScopes: [{ scopeId: dormant }] },
    triagePolicy: { entries: [{ scopeId: parked, tier: 'parked', updatedAt: now }], maxFocusFronts: 3 },
    schoolPulse: { recentIngests10d: [{ id: 'notes', sourceKind: 'notes', chapterId: '三角', ingestedAt: now, itemCount: 6 }] },
    capacity: { subjects: [] },
  }));
  const result = await (await organizer()).today(new URLSearchParams({ timeZone: 'UTC', duration: '3min', mode: 'roam' }));
  expect(result.roamMode).toMatchObject({ active: true, source: 'query' });
  expect(result.protectedItems.map(item => item.id)).toEqual([locked + '@1']);
  expect(retrieval.mock.calls[0]?.[1]).toMatchObject({ anchors: [locked, first, last] });
});

it('MAN-124 断档满七天后从当前图谱选出一条高杠杆回温项', async () => {
  const motif = stableId('motif');
  const ids = ['one', 'two', 'three'].map(value => stableId('prereq', value));
  const meta = { rev: 2, author: 'learner', createdTick: '5', purpose: ['storage', 'teaching'] };
  const concepts = [...ids, motif].map(id => ({
    ...meta, id, type: 'content.asset', data: { kind: 'concept', title: id === motif ? '二次函数综合' : id },
  }));
  const edges = ids.map(id => ({
    ...meta, id: stableId('edge', id), type: 'content.knowledgeEdge',
    data: { kind: 'prereq_of', verified: true, from: { sourceUse: { id } }, to: { sourceUse: { id: motif } } },
  }));
  const question = { ...meta, id: stableId('item'), type: 'content.asset', data: { kind: 'question', title: '综合题' } };
  const link = {
    ...meta, id: stableId('link'), type: 'content.knowledgeEdge',
    data: { kind: 'targets_concept', from: { sourceUse: { id: question.id } }, to: { sourceUse: { id: motif } } },
  };
  const snap = indexRecordFlowSnapshot([...concepts, ...edges, question, link], []);
  const masteryByConcept = new Map(concepts.map(({ id }) => [id, {
    level: 'developing' as const, retrievability: 0.5, score: null, evidenceCount: 2,
  }]));
  flow.mockResolvedValueOnce({ ...snap, masteryByConcept });
  const result = await (await organizer()).today(new URLSearchParams({ lastOpenedAt: '2026-12-04T09:00:00Z', timeZone: 'UTC' }));
  expect(result.items).toHaveLength(1);
  expect(result.items[0]?.candidate).toMatchObject({
    linkedQuestionCount: 1, compression: { motifConceptId: motif, coveredPrereqCount: 3 },
  });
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

it.each([13, 14, 18])('MAN-280 考前三天离开 %i 天后只保留轻衔接，短时模式仍看得到未订正的第二题', async days => {
  exam('2026-12-14');
  const paperId = paper('积分');
  const first = workbookPaper(facts.at(-1)!.value);
  const value = workbookPaper({ ...first, questions: [...first.questions, { ...first.questions[0], id: 'q2' }] });
  facts.at(-1)!.value = value;
  const { answers, feedback } = gradeWorkbook(value, { q: '2', q2: '3' });
  add(workbookAttemptType, {
    paperId, requestId: 'attempt-' + paperId, gradingVersion: workbookGradingVersion,
    submittedAt: '2026-12-10T16:00:00.000Z', answers, feedback, paper: value,
  });
  const api = await organizer();
  const lastOpenedAt = new Date(Date.parse(now) - days * 86_400_000).toISOString();
  const today = await api.today(new URLSearchParams({ timeZone: 'UTC', lastOpenedAt, mode: 'one-hand', duration: '3min', probe: '1' }));
  expect(today.examTaper).toMatchObject({ stage: 'steady', pocketTopics: ['积分'], reviews: [] });
  expect(Boolean(today.examTaper?.longBreakReentry)).toBe(days >= 14);
  expect(today.steadyStateNote?.lines[1]).toContain('留神盘：积分；');
  expect(today).toMatchObject({ reentryPlan: null, reentryConstraint: null, items: [], manualItems: [], totalMinutes: 0 });
  expect(JSON.stringify(today.examTaper)).not.toMatch(/1\+1|answer|feedback/);
});
