import { expect } from 'vitest';
import { createRecoveryGuard } from '@mangekyo/executor-agent-platform';
import { factId, type Tick } from '@mangekyo/kernel';
import { commandId, learnerId } from '../../../../kernel/src/declarations/ids.ts';
import { createCommandHandler } from '../../../../kernel/src/commands/handle.ts';
import { recordLocalRead } from '../../../../kernel/src/work/effects.ts';
import { studioLearner, stableId } from '../../core/identity.ts';
import { fixture, id, paperId, conceptId } from '../../classroom-workbook/test/workbook-evidence.ts';
import { readWorkbookDiagnosis } from '../../classroom-workbook/workbook-diagnosis.ts';
import { resolveSource } from '../../knowledge/source-read.ts';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { openWorkspaceTools, type WorkspaceWitness } from '../workspace-agent.ts';
import { loadStudioTestModules } from './modules.ts';
import { seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { openMan628WorkspaceHarness } from './fixtures/man628-workspace.ts';

studioPgTest('MAN-516 交卷、批改和重答分开，少了试卷权限只读本人提交', async db => {
  const { host, workbook, firstAnswer, basisAnswer, submit, now } = await fixture(db);
  const first = id('first'), retry = id('retry');
  const open = (target: string, deny?: string) => host.snapshot(async tx => {
    const witnesses = new Set<string>();
    const data = await readWorkbookDiagnosis(tx, target, {
      maySend: fact => fact.ref.id !== deny, track: fact => { witnesses.add(fact.ref.id); },
    });
    return { data, witnesses };
  });
  await firstAnswer();
  expect((await open(first)).data).toBeUndefined();
  await workbook.setTeaching(paperId, first, { paperRev: 1, attemptRev: 1, enabled: true });
  const original = { id: first, lens: 'diagnose', submittedAt: now,
    questions: [{ id: 'q1', answerRole: 'learner_submission', answer: '1', independence: 'independent',
      assessment: { verdict: 'incorrect', source: 'submission_feedback' } }] };
  expect((await open(first)).data).toMatchObject(original);
  await submit('retry', paperId, '2', new Date(Date.parse(now) + 1000).toISOString());
  await workbook.setTeaching(paperId, retry, { paperRev: 2, attemptRev: 1, enabled: true });
  expect((await open(retry)).data).toMatchObject({
    id: retry, questions: [{ answer: '2', answerRole: 'learner_submission', independence: 'unknown', assessment: { verdict: 'correct' } }],
  });
  expect((await open(first)).data).toMatchObject(original);
  const { data, witnesses } = await open(first, paperId);
  expect(witnesses).toEqual(new Set([first]));
  expect(data).toMatchObject({ scope: 'submission_only', answerRole: 'learner_submission',
    assessment: 'unavailable', referenceAnswer: 'unavailable', independence: 'unknown' });
  expect(data).not.toHaveProperty('questions');
  expect(data && 'content' in data && JSON.parse(data.content)).toEqual({ q1: '1' });
  expect((await open(first, first)).data).toBeUndefined();
  const tracked = new Set<string>();
  const tools = openWorkspaceTools({ db, turn: id('denied-paper'), prior: [], authorize: async () => {},
    maySend: fact => fact.ref.id !== paperId, track: witness => tracked.add(witness.id) });
  const raw = await tools.execute('read_workspace', { id: first }, 1);
  expect(tracked).toEqual(new Set([first]));
  expect(JSON.parse(raw)).toEqual(data);
  const search = await tools.execute('search_workspace', { kind: 'attempt' }, 2);
  expect(JSON.parse(search).results).toContainEqual(expect.objectContaining({ id: first, excerpt: '' }));
  const queried = await tools.execute('search_workspace', { kind: 'attempt', query: '解方程' }, 3);
  expect(JSON.parse(queried).results).toEqual([]);
  const { material, attempt } = await basisAnswer();
  const basisTools = openWorkspaceTools({ db, turn: id('denied-material'), prior: [], authorize: async () => {},
    maySend: fact => fact.ref.id !== material, track() {} });
  const downgraded = JSON.parse(await basisTools.execute('read_workspace', { id: attempt }, 1));
  expect(downgraded).toMatchObject({ scope: 'submission_only', id: attempt, content: JSON.stringify({ q1: '1' }) });
  const opened = JSON.parse(await basisTools.execute('open_learning', { refs: [attempt] }, 2));
  expect(opened).toMatchObject({ ok: true, items: [{ id: attempt, scope: 'submission_only' }] });
  const listed = JSON.parse(await basisTools.execute('search_workspace', { kind: 'attempt' }, 3));
  expect(listed.results).toContainEqual(expect.objectContaining({ id: attempt, excerpt: '' }));
  const { material: deniedMaterial, attempt: flowAttempt } = await basisAnswer(true, '-flow');
  const flowTools = openWorkspaceTools({ db, turn: id('denied-flow'), prior: [], authorize: async () => {},
    maySend: fact => fact.ref.id !== deniedMaterial, track() {} });
  const mixed = JSON.parse(await flowTools.execute('open_learning', { refs: [flowAttempt, conceptId] }, 1));
  expect(mixed).toMatchObject({ ok: false, code: 'basis_stale' });
});

studioPgTest('MAN-567 旧版作答读取回执失效，不重放题干摘录', async db => {
  const turn = stableId('legacy-workbook-read'), args = { kind: 'attempt' };
  const w = { id: factId(stableId('legacy-attempt')), rev: 1, type: 'activity.workbookAttempt', epoch: '0' };
  const cached = { text: JSON.stringify({ results: [{ id: w.id, excerpt: '题干' }] }), witnesses: [w], sourceProjection: 1 };
  await recordLocalRead(db, { learner: studioLearner, ownerKind: 'session', ownerId: turn, stepKey: '1',
    label: 'local:search_workspace', input: args }, async () => JSON.stringify(cached), async () => {});
  const tools = openWorkspaceTools({ db, turn, prior: [], authorize: async () => {}, maySend: () => true, track() {} });
  await expect(tools.execute('search_workspace', args, 1)).rejects.toMatchObject({ code: 'evidence_scope' });
});

studioPgTest('replays only a stored standalone interaction on the first record page', async db => {
  const [activity, capture, content, plan] = await loadStudioTestModules('activity', 'capture', 'content', 'plan');
  const access = openWorkspaceAccess(db, activity, content, capture, plan);
  const title = '个人观察';
  const range = { kind: 'range', id: 'scale', label: '比例', unit: '倍', values: [1, 2], initial: 0 };
  const submit = { kind: 'action', id: 'send', label: '提交', intent: 'submit', inputs: [] };
  const text = { kind: 'text', id: 'body', text: '观察读数' };
  const cases = [[1, range, 'storage', true], [2, text, 'storage', true],
    [1, submit, 'storage', false], [1, range, 'teaching', false]] as const;
  for (const [version, node, purpose, visible] of cases) {
    const id = stableId('stored-interaction', node.id, purpose);
    const view = { version, id: 'demo', revision: 'r1', title, fallback: '读数',
      sections: [{ id: 'main', layout: 'stack', title, nodes: [node] }] };
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id, 'content.asset', {
      kind: 'concept', title, blocks: [{ id: 'a', parentId: null, body: { kind: 'interaction', view } }],
    }, [purpose])));
    const first = await access.record(id, new URLSearchParams());
    if (visible) expect(first).toMatchObject({ interaction: view });
    else expect(first).not.toHaveProperty('interaction');
    expect(await access.record(id, new URLSearchParams('offset=1'))).not.toHaveProperty('interaction');
  }
});

studioPgTest('reopens authorized workspace versions and searches directed knowledge links in PostgreSQL', async db => {
  const body = '画出已知两段🧭：计时，再计时';
  const makeHost = (turn: string, options: Partial<Parameters<typeof openWorkspaceTools>[0]> = {}) =>
    openWorkspaceTools({ db, turn, prior: [], authorize: async () => {}, track() {}, maySend: () => true, ...options });
  function turn(name: string) {
    const host = makeHost(stableId(name));
    return async (tool: string, args: Record<string, unknown>, step: number) => JSON.parse(await host.execute(tool, args, step));
  }
  async function author() {
    const run = turn('author');
    const source = await run('save_workspace', { kind: 'concept', title: '时间线', body: '标出两段边界' }, 2);
    return { source, page: await run('save_workspace', { kind: 'page', title: '分段计时', body, tags: ['方法'], links: [source.id] }, 3) };
  }
  const first = await author();
  expect(await author()).toEqual(first);
  const edit = turn('editor'),
    original = await edit('read_workspace', { id: first.page.id }, 1);
  expect(original.sourceRef).toEqual({
    v: 1,
    fact: { id: first.page.id, rev: 1, type: 'activity.workspaceEntry' },
    anchor: { kind: 'whole' },
  });
  const start = body.lastIndexOf('计时'),
    ref = { ...original.sourceRef, anchor: { kind: 'text', field: 'body', start, end: body.length } },
    chosen = { id: JSON.stringify(ref) };
  expect(await edit('read_workspace', chosen, 2)).toMatchObject({ sourceRef: ref, content: '计时' });
  const updated = await edit('save_workspace', { id: first.page.id, title: '两段计时', body: body.slice(0, start) + '读表' }, 3);
  expect(updated).toMatchObject({ id: first.page.id, rev: 2, state: 'done' });
  expect(await edit('read_workspace', { id: first.page.id }, 4)).toMatchObject({
    links: [first.source.id],
    tags: ['方法'],
    title: '两段计时',
  });
  expect(await edit('read_workspace', chosen, 2)).toMatchObject({ rev: 1, content: '计时' });
  await db.snapshot({ learner: studioLearner }, async tx => {
    const followed = await resolveSource(tx, ref, { recipient: 'learner' }, 'following');
    expect(followed).toMatchObject({ sourceRef: { fact: { rev: 2 } }, content: '读表' });
    expect(await resolveSource(tx, followed?.sourceRef, { recipient: 'learner' })).toEqual(followed);
  });
  await db.snapshot({ learner: learnerId(stableId('other learner')) }, async tx =>
    expect(
      await resolveSource(tx, ref, {
        recipient: 'learner',
      }),
    ).toBeUndefined(),
  );
  const privateHost = makeHost(stableId('another provider'), { maySend: fact => fact.ref.id !== first.source.id });
  const hidden = JSON.parse(await privateHost.execute('read_workspace', { id: first.page.id }, 1));
  expect(hidden).toMatchObject({ ok: false, code: 'not_found' });
  expect(hidden.content).toBeUndefined();

  const [activity, capture, content, plan] = await loadStudioTestModules('activity', 'capture', 'content', 'plan');
  const access = openWorkspaceAccess(db, activity, content, capture, plan);
  const revoked = await access.setTeaching(first.page.id, { enabled: false, expectedRev: updated.rev });
  await access.setTeaching(first.page.id, { enabled: true, expectedRev: revoked.rev });
  expect(await edit('read_workspace', chosen, 2)).toMatchObject({ ok: false, message: expect.any(String) });
  expect(await edit('read_workspace', chosen, 5)).toMatchObject({ rev: 1, content: '计时' });

  await db.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  const graph = turn('graph');
  const concept = await graph('save_workspace', { kind: 'concept', title: '平均速度 Kinematics', body: '用总路程和总时间。' }, 1);
  const originalQuestion = await graph(
    'save_workspace',
    { kind: 'question', title: '骑行题', tags: ['运动'], body: '骑行全程的平均速度是多少？', answer: '答案检索隔离词' },
    2,
  );
  const variant = await graph(
    'save_workspace',
    { kind: 'question', title: '往返变式', tags: ['运动'], body: '请计算这两段路程的往返平均速度并说明分母。', answer: '12 千米每小时' },
    3,
  );
  const compound = await graph('save_workspace', { kind: 'concept', title: '分段运动', body: '先掌握平均速度。' }, 15);
  const use = (id: string) => ({ id, rev: 1, accessEpoch: '0' });
  const claim = (kind: string, from: { id: string }, to: { id: string }, targetKind = 'question') => ({
    kind,
    scope: '运动学',
    from: {
      kind: kind === 'prereq_of' ? 'concept' : 'question',
      sourceUse: use(from.id),
    },
    to: { kind: targetKind, sourceUse: use(to.id) },
    sourceUses: [use(from.id), use(to.id)],
  });
  const handle = createCommandHandler(db, { modules: [content], hooks: { async onFactsChanged() {} } });
  const write = (type: string, key: string, actor: 'learner' | 'companion', edge: ReturnType<typeof claim>, proof = {}) =>
    handle({
      learner: studioLearner,
      id: commandId(stableId(key)),
      actor,
      purpose: 'teaching',
      type: 'content.' + type,
      input: { id: stableId('edge', key), edge, purpose: 'teaching', ...proof },
    });
  await write('createKnowledgeEdge', 'target', 'learner', claim('targets_concept', originalQuestion, concept, 'concept'));
  await write('createKnowledgeEdge', 'prerequisite', 'learner', claim('prereq_of', concept, compound, 'concept'));
  const variantEdge = {
    ...claim('variant_of', variant, originalQuestion),
    variant: { familyId: 'ride', preserved: ['总路程/总时间'], changed: ['返程速度'], spoilsNext: 'former' },
  };
  expect((await write('createKnowledgeEdge', 'candidate', 'companion', variantEdge)).state).toBe('proposed');
  const proof = await write('recordKnowledgeEdgeEvidence', 'checked', 'learner', variantEdge, { method: 'trusted_source' }),
    verified = {
      verification: use(proof.wrote[0]!.id),
    };
  await expect(write('createVerifiedKnowledgeEdge', 'wrong', 'companion', { ...variantEdge, scope: '另一范围' }, verified)).rejects.toThrow(
    '不符',
  );
  expect((await write('createVerifiedKnowledgeEdge', 'verified', 'companion', variantEdge, verified)).state).toBe('done');

  const filters = { conceptId: concept.id, kinds: ['question'], tags: ['运动'], edgeKinds: ['targets_concept', 'variant_of'] };
  expect(
    await graph('search_workspace', { ...filters, conceptId: compound.id, edgeKinds: ['prereq_of', 'targets_concept'] }, 16),
  ).toMatchObject({
    results: [{ id: originalQuestion.id, hop: 2 }],
    edges: [{ kind: 'prereq_of' }, { kind: 'targets_concept' }],
  });
  expect(await graph('search_workspace', { ...filters, hops: 0 }, 4)).toMatchObject({
    conceptRef: { fact: { id: concept.id, rev: 1 } },
    edges: [],
  });
  expect(await graph('search_workspace', { ...filters, hops: 1 }, 5)).toMatchObject({ results: [{ id: originalQuestion.id, hop: 1 }] });
  const chain = await graph('search_workspace', { ...filters, hops: 2 }, 6);
  expect(chain).toMatchObject({
    results: [
      { id: originalQuestion.id, hop: 1 },
      { id: variant.id, hop: 2, occurredAt: null, tags: ['运动'], exposure: 'unknown' },
    ],
    edges: [
      { kind: 'targets_concept', traversal: 'reverse' },
      { kind: 'variant_of', traversal: 'reverse', author: 'companion', variant: { spoilsNext: 'former' } },
    ],
  });
  for (const anchor of [{ kind: 'whole' }, { kind: 'question', itemId: 'question' }]) {
    const sourceRef = { ...chain.results[1].sourceRef, anchor };
    expect(await access.record(variant.id, new URLSearchParams({ ref: JSON.stringify(sourceRef), view: 'preview' }))).toEqual({
      id: variant.id,
      rev: 1,
      title: '往返变式',
      sourceRef,
      content: '请计算这两段路程的往返平均速度并说明分母。',
    });
  }
  expect(await graph('read_workspace', { id: JSON.stringify(chain.edges[1].sourceRef) }, 7)).toMatchObject({
    from: { fact: { id: variant.id, rev: 1 } },
    to: { fact: { id: originalQuestion.id, rev: 1 } },
  });
  expect(await access.list(new URLSearchParams({ conceptId: concept.id, hops: '2', kinds: 'question' }))).toMatchObject({
    items: [
      {
        id: originalQuestion.id,
      },
      { id: variant.id },
    ],
  });
  expect(await graph('search_workspace', { query: '往返平均速度', kind: 'question', tags: ['运动'] }, 8)).toMatchObject({
    results: [{ id: variant.id, excerpt: '请计算这两段路程的往返平均速度并说明分母。', matched: expect.arrayContaining(['fts']) }],
  });
  expect(await graph('search_workspace', { query: 'kinematiks', kind: 'concept' }, 9)).toMatchObject({
    results: [{ id: concept.id, matched: ['trgm'] }],
  });
  expect(await graph('search_workspace', { query: '答案检索隔离词' }, 10)).toMatchObject({ results: [] });
  expect(await graph('search_workspace', { kind: 'question', exposureFilter: 'unexposed' }, 12)).toMatchObject({
    results: [],
    unappliedFilters: [
      {
        reason: 'coverage_unknown',
      },
    ],
  });
  expect(await graph('search_workspace', { ...filters, edgeKinds: ['prereq_of'] }, 14)).toMatchObject({ results: [], edges: [] });

  const witness: WorkspaceWitness[] = [],
    batchHost = makeHost(stableId('batch opens'), { track: item => witness.push(item) });
  const batch = JSON.parse(
    await batchHost.execute(
      'open_learning',
      { refs: [JSON.stringify(ref), originalQuestion.id, JSON.stringify(chain.edges[1].sourceRef), stableId('missing object')] },
      20,
    ),
  );
  expect(batch).toMatchObject({
    ok: false,
    code: 'partial_success',
    items: [
      { id: first.page.id, rev: 1, content: '计时' },
      { id: originalQuestion.id, content: '骑行全程的平均速度是多少？' },
      { kind: 'variant_of' },
      { ok: false, code: 'not_found', next: { tool: 'search_learning' } },
    ],
  });
  expect(JSON.stringify(batch)).not.toContain('答案检索隔离词');
  const pin = witness.find(w => w.id === originalQuestion.id)!;
  const revokedHost = makeHost(stableId('batch revoked'), {
    prior: witness, maySend: fact => fact.ref.id !== originalQuestion.id,
    draftBasis: () => [{ id: factId(pin.id), rev: pin.rev, epoch: pin.epoch as Tick }],
  });
  expect(JSON.parse(await revokedHost.execute('open_learning', { refs: [originalQuestion.id, variant.id] }, 24)).items).toMatchObject([
    {
      ok: false,
      code: 'access_revoked',
    },
    { id: variant.id },
  ]);
  const guard = createRecoveryGuard();
  let writes = 0;
  const save = (title: string) => {
    const args = { title, prompt: '求平均速度。' };
    return guard.run('save_question', args, async () => ({
      content: JSON.stringify(await revokedHost.saveQuestion!(args, ++writes)),
    }));
  };
  const denied = JSON.parse((await save('速度')).content);
  expect(denied).toMatchObject({ code: 'access_revoked', field: 'shared_materials', retryable: false });
  expect(denied).not.toHaveProperty('next');
  await save('更名');
  expect(writes).toBe(1);
});


studioPgTest('MAN-568 点名笔记直达通道按本轮原话返回 namedPages', async db => {
  const pageId = stableId('named-568-page'), turnId = stableId('named-568-turn'), title = '潮汐记录';
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, pageId, 'content.textbookPage', {
      title, archived: true, basis: [], tags: [],
      blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '月相与潮汐' } }],
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, turnId, 'activity.studyTurn', {
      sessionId: turnId, caseId: 'companion', parentId: null, answer: `请打开「${title}」`, memoryVersion: 1,
      workspaceRevision: 'w1', model: 'm', baseUrl: 'http://127.0.0.1:4000/v1',
    }, ['storage', 'teaching']);
  }));
  const tools = openWorkspaceTools({
    db, turn: turnId, prior: [], authorize: async () => {}, maySend: () => true, track() {},
  });
  const found = JSON.parse(await tools.execute('search_workspace', { query: title, kind: 'page' }, 1));
  expect(found.results).toEqual([]);
  expect(found.namedPages).toEqual([expect.objectContaining({ id: pageId, title, rev: 1 })]);
  const opened = JSON.parse(await tools.execute('open_learning', found.namedPages[0].open, 2));
  expect(opened).toMatchObject({ ok: true, items: [expect.objectContaining({ id: pageId, title })] });
});

studioPgTest('MAN-628 计划规则与段落批注默认私有，显式授权后可跨回合读回并封堵单侧无权、删改与时效', async db => {
  const h = await openMan628WorkspaceHarness(db);
  const { schoolId, stormId, exam, budget, rest } = await h.seedPlanRules('2026-12-18');
  const listed = (await h.listRules()).find(item => item.id === schoolId);
  expect((await h.search({ query: '数学卷', kind: 'rule' })).results).toEqual([]);
  expect(listed).toMatchObject({
    title: '校内作业：数学卷',
    teaching: false,
    category: 'rule',
  });
  for (const id of [schoolId, stormId, exam, budget, rest]) {
    expect((await h.listRules()).find(item => item.id === id)?.teaching).toBe(false);
    expect(await h.setTeaching(id, 1, true)).toMatchObject({
      id,
      rev: 2,
      teaching: true,
      changed: true,
    });
  }

  expect((await h.search({ query: '数学卷', kind: 'rule' })).results).toMatchObject([
    { id: schoolId, kind: 'rule' },
  ]);
  const opened = await h.open(schoolId);
  expect(opened.items[0]).toMatchObject({
    id: schoolId,
    rev: 2,
    sourceRef: { fact: { id: schoolId, rev: 2, type: 'plan.rule' } },
  });
  expect(opened.items[0].content).toContain('30 分钟');
  expect(opened.items[0].content).toContain('2026-12-18');
  expect(h.tracked.has(schoolId)).toBe(true);

  const contents = await h.openContents([stormId, exam, budget, rest]);
  expect(contents[stormId].items[0].content).toContain('今天作业太多');
  expect(contents[stormId].items[0].content).toContain('生效区间');
  expect(contents[exam].items[0].content).toContain('2027-02-01');
  expect(contents[budget].items[0].content).toContain('90 分钟');
  expect(contents[rest].items[0].content).toContain('周日');

  expect(await h.rendered('America/Los_Angeles')).toContain('校内作业：数学卷');
  expect(await h.rendered('Asia/Shanghai')).not.toContain('校内作业：数学卷');
  expect(await h.rendered('UTC')).not.toContain('远期期末');
  expect(await h.rendered('UTC')).toContain('今天作业太多');

  await h.rescheduleExam(exam, 'exam-past', 2, '2026-12-17');
  expect((await h.open(exam)).items[0].rev).toBe(3);
  expect(await h.rendered('UTC')).not.toContain('改期考试');
  await h.rescheduleExam(exam, 'exam-near', 3, '2026-12-20');
  expect(await h.rendered('UTC')).toContain('改期考试');

  expect(await h.setTeaching(schoolId, 2, false)).toMatchObject({
    rev: 3,
    teaching: false,
    changed: true,
  });
  expect((await h.search({ query: '数学卷', kind: 'rule' })).results).toEqual([]);
  expect(await h.canOpen(schoolId)).toBe(false);

  const source = await h.seedPage('m628-ann-source', '关键句。');
  const ann = await h.annotate('m628-ann-1', source, h.refFor(source), '关键批注');
  expect(await h.hits('关键批注')).toEqual([]);
  expect(await h.canOpen(ann)).toBe(false);
  expect(await h.setTeaching(ann, 1, true)).toMatchObject({ rev: 2, teaching: true });
  expect(await h.hits('关键批注')).toContain(ann);
  const noteOpened = await h.open(ann);
  expect(noteOpened).toMatchObject({ items: [{ id: ann, links: [source] }] });
  const noteContent = noteOpened.items[0].content as string;
  expect(noteContent).toContain('关键句');
  expect(noteContent).toContain('关键批注');
  expect(noteContent).not.toContain('第二段');
  expect((await h.open(source)).items[0].content).toContain('第二段');
  expect(await h.setTeaching(ann, 2, false)).toMatchObject({ rev: 3, teaching: false });
  expect([await h.hits('关键批注'), await h.canOpen(ann)]).toEqual([[], false]);
  expect(await h.setTeaching(ann, 3, true)).toMatchObject({ rev: 4, teaching: true });
  expect(await h.canOpen(ann)).toBe(true);
  await h.restrictToStorage(source);
  expect([await h.hits('关键批注'), await h.canOpen(ann)]).toEqual([[], false]);

  const source2 = await h.seedPage('m628-ann-source-2', '旧版段落');
  const ann2 = await h.annotate('m628-ann-2', source2, h.refFor(source2), '版本批注');
  await h.setTeaching(ann2, 1, true);
  expect(await h.canOpen(ann2)).toBe(true);
  await h.revisePage(source2, '新版段落');
  expect([await h.hits('版本批注'), await h.canOpen(ann2)]).toEqual([[], false]);
  const ann3 = await h.annotate('m628-ann-3', source2, h.refFor(source2, 2), '新段批注');
  await h.setTeaching(ann3, 1, true);
  expect(await h.canOpen(ann3)).toBe(true);
  await h.deleteAnnotation('m628-ann-del', source2, h.refFor(source2, 2), ann3);
  expect([await h.hits('新段批注'), await h.canOpen(ann3)]).toEqual([[], false]);

  const heldAnn = await h.annotate('m628-ann-held', source2, h.refFor(source2, 2), '暂缓批注');
  await h.setTeaching(heldAnn, 1, true);
  await h.holdFact(heldAnn);
  expect([await h.hits('暂缓批注'), await h.canOpen(heldAnn)]).toEqual([[], false]);
  expect((await h.open(source2)).items[0].content).toContain('新版段落');

  const ext = await h.seedExternalAnnotation();
  const { tools: extTools, wrong: wrongTools } = h.makeExternalTools();
  const extOpen = await h.openOn(extTools, ext.annotationId);
  const extText = JSON.stringify(extOpen);
  expect(extOpen.ok).toBe(true);
  expect(extText).toContain('关键外段');
  expect(extText).toContain('外部批注');
  expect(extText).not.toContain('外部第二段');
  expect(extText).toContain(ext.ingestId);
  expect((await h.openOn(wrongTools, ext.annotationId)).ok).toBe(false);
  ext.setOutcome('unconfirmed');
  const extUnconfirmed = await h.openOn(extTools, ext.annotationId);
  expect(extUnconfirmed.ok).toBe(false);
  expect(JSON.stringify(extUnconfirmed)).not.toContain('关键外段');

  for (const item of await h.seedUnverifiableAnnotations()) {
    expect(await h.hits(item.note)).toEqual([]);
    expect(await h.canOpen(item.id)).toBe(false);
    const result = await h.openOn(h.makeTools('m628-unverified-read'), item.id);
    expect(JSON.stringify(result)).not.toContain(item.secret);
    expect(JSON.stringify(result)).not.toContain(item.note);
  }
});

studioPgTest('MAN-628 carePause 阻断 planning 与 execution 个人读取且零泄漏', async db => {
  const h = await openMan628WorkspaceHarness(db);
  expect(await h.pauseCare()).toBe(true);
  const probe = h.pausedRecallProbe();
  const results = await probe.readMany(['planning', 'execution']);
  expect(probe.stats()).toEqual({ admitted: 2, readCalls: 0 });
  expect(results.map(result => result.ok)).toEqual([false, false]);
  expect(JSON.stringify(results)).not.toContain(probe.secret);
});
