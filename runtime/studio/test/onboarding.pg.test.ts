import { expect } from 'vitest';
import { openOnboarding } from '../onboarding.ts';
import { openTransparency } from '../transparency.ts';
import { openWorkbook } from '../workbook.ts';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { resolveSource } from '../source-read.ts';
import { studioLearner } from '../identity.ts';
import { loadStudioTestModules, studioFactEpoch, studioTestCommands } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { mockProviderSettings } from './fixtures/studio-config.ts';
import { mutateFactAccess, studioPgTest } from './fixtures/studio-pg.ts';

const proposal = {
  learnerSummary: { headline: '高二冲刺', stage: '高二', regionOrSchool: '杭州', selectedSubjects: ['物理', '化学'],
    inferredPeriod: '高二下学期', dailyMinutes: 60, teachingStyle: '先例题后总结' },
  examStatus: { completedExams: [], upcomingExams: [{ id: 'midterm', title: '期中统考', date: '2027-04-20',
    dateCertainty: 'estimated' as const, scope: ['力学', '电磁学'], weights: [{ topic: '力学', weight: 70 }, { topic: '电磁学', weight: 30 }], note: '常规校历估算' }] },
  studyPlan: { goalText: '期中进入年级前 15%', campaign: 'sprint' as const, dailyWindow: { weekday: null, start: 1170, end: 1230, label: '19:30-20:30' },
    progressTopics: [{ topic: '牛顿定律', stage: 'current' as const }, { topic: '电场', stage: 'preview' as const }], companionMemo: '', preferenceNotes: [] },
  disciplines: [{ key: 'physics', title: '物理', learningScope: '高中物理', mastery: '能独立做对中档题',
    assessment: ['限时测验', '错题复盘'], boundaries: ['不提前扩展到竞赛'] }],
  knowledgeGraph: {
    concepts: [
      { key: 'c1', subject: '物理', title: '牛顿第二定律', summary: 'F=ma', semesterTag: '高二下', selected: true },
      { key: 'c2', subject: '物理', title: '动能定理', summary: 'W=ΔEk', semesterTag: '高二下', selected: true },
      { key: 'skip', subject: '物理', title: '相对论', summary: '暂不纳入', semesterTag: '拓展', selected: false },
    ],
    edges: [{ fromKey: 'c1', toKey: 'c2', kind: 'prereq_of' as const, rationale: '先受力分析再能量转化' }],
  },
  starterQuestions: [{ key: 'q1', subject: '物理', title: '斜面受力', prompt: '求光滑斜面加速度',
    answer: '$a=g\\sin\\theta$', rubric: '分解重力并列牛顿第二定律', conceptKeys: ['c1'], difficulty: 'core' as const, selected: true }],
  meta: { generatedAt: '2026-11-24T00:00:00.000Z', currentDate: '2026-11-24', timeZone: 'Asia/Shanghai',
    source: 'llm' as const, model: 'mock-onboarding', honestyNote: '考期为估算，请核对。' },
};

studioPgTest('serves onboarding status/apply idempotently and records transparency evidence on PostgreSQL', async db => {
  const [activity, capture, plan, content, companion] = await loadStudioTestModules('activity', 'capture', 'plan', 'content', 'companion');
  let modelEnabled = true, authorizedCalls = 0;
  const onboarding = openOnboarding(db, { plan, content, companion }, {
    loadProvider: async () => ({ ...mockProviderSettings({ id: 'mock', baseUrl: modelEnabled ? 'http://127.0.0.1:3425/v1' : '', model: 'mock-model', reasoningEffort: 'low', apiKey: '' }), allowSearch: false }),
    agent: async (_input, opts) => {
      for (const ev of [
        { event: 'meta', data: { model: 'served-model', currentDate: '2026-11-24', timeZone: 'Asia/Shanghai' } },
        { event: 'stage', data: { stage: 'connect', status: 'active' } },
        { event: 'thinking', data: { stage: 'connect', delta: '分析高二物化选科' } },
        { event: 'finding', data: { stage: 'knowledge_graph', kind: 'concept', label: '牛顿第二定律' } },
        { event: 'stage', data: { stage: 'verify', status: 'active' } },
      ] as const) await opts?.onEvent?.(ev as never);
      return { proposal, usage: { model: 'requested-model', reportedModel: 'served-model', inputTokens: 1200, outputTokens: 420, durationMs: 321 } };
    },
    now: () => new Date('2026-11-24T08:00:00+08:00'),
    authorizeModel: async () => { authorizedCalls += 1; },
  });
  const workbook = openWorkbook(db, activity), transparency = openTransparency(db);
  const workspace = openWorkspaceAccess(db, activity, content, capture, plan);
  const { origin, close } = await startStudioHttp(db, { onboarding, workbook, transparency, workspace });
  const api = studioJsonApi<Record<string, any>>(origin, { strict: true });
  const call = (path: string, body?: unknown) => api(body === undefined ? 'GET' : 'POST', path, body);
  try {
    expect((await call('/api/onboarding/status')).body).toMatchObject({ completed: false, hasModel: true, disciplineCount: 0, conceptCount: 0, questionCount: 0, hasMemory: false });
    modelEnabled = false;
    expect(await call('/api/onboarding/propose', { profileText: '高二物理化学', timeZone: 'Asia/Shanghai', mode: 'llm' })).toMatchObject({ status: 503, body: { code: 'model_unavailable', next: 'settings' } });
    modelEnabled = true;
    const proposed = await call('/api/onboarding/propose', { profileText: '高二物理化学', timeZone: 'Asia/Shanghai', mode: 'llm' });
    expect(proposed).toMatchObject({ status: 200, body: { proposal: { meta: { model: 'mock-onboarding' } } } });
    const applied = await call('/api/onboarding/apply', { requestId: 'onboard-apply-1', proposal: proposed.body.proposal });
    expect(applied).toMatchObject({ status: 200, body: { applied: { ruleCount: 5, disciplineCount: 1, conceptCount: 2, skippedExistingConcepts: 0, edgeCount: 1, questionCount: 1, memoryUpdated: true }, links: { graph: '/materials?tab=graph' } } });
    expect(authorizedCalls).toBe(1);
    expect(await call('/api/onboarding/apply', { requestId: 'onboard-apply-1', proposal: proposed.body.proposal })).toMatchObject({ status: 200, body: { applied: applied.body.applied } });
    expect((await call('/api/onboarding/status')).body).toMatchObject({ completed: true, hasGoal: true, hasDisciplines: true, hasConcepts: true, hasQuestions: true,
      hasMemory: true, goalText: '期中进入年级前 15%', disciplineCount: 1, conceptCount: 2, questionCount: 1, upcomingExamCount: 1 });
    const effects = await db.snapshot({ learner: studioLearner }, tx => tx.query(
      `SELECT label,state,result FROM effects WHERE learner_id=$1 AND owner_kind='session' ORDER BY label`, [studioLearner]));
    expect(effects.rows).toEqual([expect.objectContaining({ label: 'onboarding-setup', state: 'done', result: expect.objectContaining({ reportedModel: 'served-model', route: 'onboarding-setup' }) })]);
    const readType = (type: string) => db.snapshot({ learner: studioLearner }, tx => tx.query<{ value: any }>(
      `SELECT r.data AS value FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
       WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.kind='value'`, [studioLearner, type])).then(r => r.rows);
    expect((await readType('companion.memory'))[0]?.value.text).toContain('当前目标：期中进入年级前 15%');
    expect((await readType('companion.researchSettings'))[0]?.value.enabled).toBe(true);
    await expect(openTransparency(db).aiActivity()).resolves.toMatchObject({ usage: { recentCalls: [expect.objectContaining({ label: 'onboarding-setup', model: 'served-model' })] } });

    const graph = await call('/api/knowledge/graph');
    expect(graph.status).toBe(200);
    const nodes = graph.body.nodes as { id: string; title: string; summary: string | null }[];
    const newton = nodes.find(n => n.title === '牛顿第二定律')!;
    expect(newton?.summary).toBe('F=ma');
    expect(nodes.find(n => n.title === '动能定理')?.summary).toBe('W=ΔEk');
    expect(await db.snapshot({ learner: studioLearner }, tx => resolveSource(tx, newton.id, { recipient: 'learner' }))).toMatchObject({ title: '牛顿第二定律', content: 'F=ma' });
    const qp = await call(`/api/knowledge/graph/${newton.id}/quick-paper`, { requestId: 'onboard-qp-1' });
    expect(qp.status).toBe(201);
    const savedPaper = await db.snapshot({ learner: studioLearner }, tx => tx.query<{ value: { questions: any[] } }>(
      `SELECT r.data AS value FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) WHERE f.learner_id=$1 AND f.id=$2`, [studioLearner, qp.body.paperId]));
    expect(savedPaper.rows[0]?.value.questions[0]).toMatchObject({ prompt: '求光滑斜面加速度', explanation: '$a=g\\sin\\theta$', rubric: '参考答案：$a=g\\sin\\theta$\n评分要点：分解重力并列牛顿第二定律' });
    expect(await call(`/api/workspace/access/records/${newton.id}?offset=0`)).toMatchObject({ status: 200, body: { id: newton.id, title: '牛顿第二定律', kind: 'concept', text: 'F=ma', eligible: false } });
    expect(await call('/api/workspace/access?category=entry&kind=concept')).toMatchObject({ status: 200, body: { items: expect.arrayContaining([expect.objectContaining({ id: newton.id, title: '牛顿第二定律', kind: 'concept' })]) } });
    const questionList = await call('/api/workspace/access?category=entry&kind=question');
    expect(questionList.status).toBe(200);
    const qId = String((questionList.body.items as { id: string }[])[0]!.id);
    expect(await call(`/api/workspace/access/records/${qId}?offset=0`)).toMatchObject({ status: 200, body: { id: qId, title: '斜面受力', kind: 'question',
      question: { prompt: '求光滑斜面加速度', answer: '$a=g\\sin\\theta$', rubric: '分解重力并列牛顿第二定律' } } });

    const { send } = studioTestCommands(db, [activity, capture, companion, content, plan], 'wave-c-visual', 'storage');
    const sourceNoteId = '0000001W4FJW4000000000000A', conceptId = '000000123R2FG000000000000D';
    await send('activity.organizerCreateNote', 'concept-source', { id: sourceNoteId, title: '磁场笔记', markdown: '磁场学习记录', materialId: null }, 'storage');
    await send('content.createKnowledgeEntity', 'concept', {
      id: conceptId, purpose: 'storage', summary: '安培力是宏观表现；带电粒子垂直进入匀强磁场时洛伦兹力提供向心力，轨迹半径 r=mv/(qB)，周期 T=2πm/(qB)。',
      entity: { kind: 'concept', canonicalName: '安培力、洛伦兹力与圆周运动', aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason: 'Wave C 结构化概念投影验证', candidates: [], sourceUses: [{ id: sourceNoteId, rev: 1, accessEpoch: await studioFactEpoch(db)(sourceNoteId) }] },
    }, 'storage');
    const visualRecord = await call(`/api/workspace/access/records/${conceptId}?offset=0`);
    expect(visualRecord).toMatchObject({ status: 200, body: { conceptVisual: { template: 'magnetic-circular-motion', objectRef: { id: conceptId, rev: 1 }, source: 'builtin-reference' } } });
    expect(visualRecord.body.conceptVisual?.response.frames).toHaveLength(80);
    await mutateFactAccess(db, sourceNoteId, { retract: true });
    expect((await call(`/api/workspace/access/records/${conceptId}?offset=0`)).body.conceptVisual).toBeUndefined();
    await mutateFactAccess(db, conceptId, { retract: true });
    expect((await call(`/api/workspace/access/records/${conceptId}?offset=0`)).status).toBe(404);

    const multiProposal = structuredClone(proposed.body.proposal);
    multiProposal.starterQuestions = [{
      key: 'q-multi-ke', subject: '物理', title: '磁场圆周综合题', prompt: '一个电子垂直射入磁感应强度为 $B$ 的匀强磁场，不计重力。', answer: '', rubric: '',
      conceptKeys: ['c2'], difficulty: 'core', selected: true,
      parts: [
        { key: 'p1', label: '(1)', prompt: '求轨道半径 $r$', answer: '$r=mv/(eB)$', rubric: '由 $evB=mv^2/r$ 得', conceptKeys: ['c2'] },
        { key: 'p2', label: '(2)', prompt: '速度大小是否改变？', answer: '不变', rubric: '洛伦兹力不做功', conceptKeys: ['c2'] },
      ],
    }];
    expect(await call('/api/onboarding/apply', { requestId: 'onboard-apply-multi', proposal: multiProposal })).toMatchObject({ status: 200, body: { applied: { questionCount: 2, edgeCount: 3 } } });
    expect((await readType('content.knowledgeEdge')).filter(r => r.value.kind === 'part_of')).toHaveLength(2);
    const ke = nodes.find(n => n.title === '动能定理')!;
    const multiQp = await call(`/api/knowledge/graph/${ke.id}/quick-paper`, { requestId: 'onboard-qp-multi', count: 2 });
    expect(multiQp).toMatchObject({ status: 201, body: { questionCount: 2 } });
    const multiPaperView = await call(`/api/papers/${multiQp.body.paperId}`);
    expect(multiPaperView.status).toBe(200);
    const viewedQuestions = (multiPaperView.body.paper?.questions ?? multiPaperView.body.questions) as { prompt: string; sharedMaterials?: { source?: { id: string }; pieces?: { text: string }[] }[] }[];
    expect(viewedQuestions).toHaveLength(2);
    expect(viewedQuestions.every(item => item.sharedMaterials?.[0]?.pieces?.[0]?.text === '一个电子垂直射入磁感应强度为 $B$ 的匀强磁场，不计重力。')).toBe(true);
    expect(viewedQuestions.map(item => item.prompt).sort()).toEqual(['(1) 求轨道半径 $r$', '(2) 速度大小是否改变？']);
    await mutateFactAccess(db, viewedQuestions[0]!.sharedMaterials![0]!.source!.id, { retract: true });
    expect((await call(`/api/papers/${multiQp.body.paperId}`)).status).toBe(403);

    const sseRes = await fetch(`${origin}/api/onboarding/propose/stream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileText: '高二物理化学', timeZone: 'Asia/Shanghai', mode: 'llm' }),
    });
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await sseRes.text();
    for (const marker of ['event: meta\n', 'event: thinking\n', 'event: finding\n', '"stage":"verify","status":"done"', 'event: done\n']) expect(sseText).toContain(marker);
  } finally {
    await close();
  }
});
