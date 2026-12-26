import { expect, vi } from 'vitest';
import { createRecoveryGuard, runAgent } from '@mangekyo/executor-agent-platform';
import { factId, type Revision, type Tick } from '@mangekyo/kernel';
import { commandId, learnerId } from '../../../../kernel/src/declarations/ids.ts';
import { createCommandHandler } from '../../../../kernel/src/commands/handle.ts';
import { recordLocalRead } from '../../../../kernel/src/work/effects.ts';
import { createLearningTurnAdapter } from '@mangekyo/teaching/learning-tools';
import { openQuestionForRelease, questionMetaDraftId } from '@mangekyo/module-content/views/question-state';
import { misconceptionType } from '@mangekyo/module-learner/views/misconception';
import { backfillCatalog, derivationId, readProposalById, storeSettledValue } from '@mangekyo/kernel/host-api';
import { intakeIdFor, studioLearner, stableId, storageRead } from '../../core/identity.ts';
import { loadFlowDirectorySnapshot } from '../../core/record-flow.ts';
import {
  conceptId, fixture, id, linkSource, paperId, seedPaperAttempt, sourcedQuestion,
} from '../../classroom-workbook/test/workbook-evidence.ts';
import { readWorkbookDiagnosis } from '../../classroom-workbook/workbook-diagnosis.ts';
import { externalSelectionFactId, externalSelectionWitness } from '@mangekyo/module-capture/views/external-selection';
import { prepareExternalIngest } from '@mangekyo/module-capture/views/external-source';
import { captureSourceCommand } from '@mangekyo/module-capture/views/source';
import { externalSourceRecipient, openStudioExternalSourceHost } from '../../core/external-source-host.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { resolveSource } from '../../knowledge/source-read.ts';
import { saveBusAnnotation } from '../../knowledge/bus-surface.ts';
import { encodePassageRef } from '../../knowledge/bus-passage-ref.ts';
import { createLearnerContextAssembler } from '../../knowledge/learner-context.ts';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { openWorkspaceTools, reopenWorkspaceBasis, type WorkspaceWitness } from '../workspace-agent.ts';
import { authorizeAll, execLearningTool, maySendAll, openLearningTestTools } from './companion-test-helpers.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import {
  lockedWrite, mutateFactAccess, seedMemoryHold, seedStudioFacts, simpleQuestionAsset, studioPgTest,
} from './fixtures/studio-pg.ts';

type Db = Parameters<Parameters<typeof studioPgTest>[1]>[0];
const wsTools = (db: Db, turn: string, opts: Partial<Parameters<typeof openWorkspaceTools>[0]> = {}) =>
  openWorkspaceTools({ db, turn, prior: [], authorize: authorizeAll, maySend: maySendAll, track() {}, ...opts });
const readFact = (db: Db, fid: string) =>
  db.snapshot({ learner: studioLearner }, tx => storageRead(tx).fact(factId(fid), { mode: 'following' }));

function intakeSource(materialId: string, title: string, text: string, excerpt = text) {
  const grant = ['storage', 'teaching'];
  const doc = intakeIdFor(factId(materialId));
  return [
    [materialId, 'activity.textMaterial', { title, text: excerpt }, grant],
    [doc, 'activity.intakeDocument', {
      materialId, title,
      original: { name: 'long.txt', mediaType: 'text/plain', size: text.length, sha256: 'a'.repeat(64) },
      extraction: { status: 'ok', method: 'utf8', text, error: null, warnings: [], pages: null,
        truncated: false, characterCount: text.length },
    }, grant],
  ] as const;
}

studioPgTest('MAN-516 交卷、批改和重答分开，少了试卷权限只读本人提交', async db => {
  const base = await fixture(db);
  const { host, workbook, firstAnswer, submit, now } = base;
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
  const question = { id: 'q1', answerRole: 'learner_submission', referenceAnswer: 'unavailable' };
  const original = {
    id: first, lens: 'diagnose', submittedAt: now,
    questions: [{ ...question, answer: '1', independence: 'independent',
      assessment: { verdict: 'incorrect', source: 'submission_feedback' } }],
  };
  expect((await open(first)).data).toMatchObject(original);
  await submit('retry', paperId, '2', new Date(Date.parse(now) + 1000).toISOString());
  await workbook.setTeaching(paperId, retry, { paperRev: 2, attemptRev: 1, enabled: true });
  const corrected = {
    id: retry, questions: [{ ...question, answer: '2', independence: 'unknown', assessment: { verdict: 'correct' } }],
  };
  expect((await open(retry)).data).toMatchObject(corrected);
  expect((await open(first)).data).toMatchObject(original);
  // MAN-654 旧档案中，非目标作答的冻结题版可能仍引用仅能保存的题源。
  const source = id('other-source'), old = id('other-attempt'), other = id('other-paper');
  const intakeBasis = [{ id: source, type: 'content.asset', rev: 1, epoch: '0' }];
  const oldPaper = { ...base.paper, questions: [{ ...base.question, conceptIds: [], intakeBasis }] };
  const answer = (await readFact(db, first)).value as Record<string, unknown>;
  await seedStudioFacts(db, [
    [source, 'content.asset', simpleQuestionAsset('旧题源'), ['storage']],
    [other, 'activity.workbookPaper', oldPaper, ['storage', 'teaching']],
    [old, 'activity.workbookAttempt', { ...answer, paper: oldPaper, paperId: other, requestId: old }, ['storage', 'teaching']],
  ]);
  const seen: WorkspaceWitness[] = [];
  const diagnosis = wsTools(db, id('paired-review'), { track: w => seen.push(w) });
  const pair = JSON.parse(await diagnosis.execute('open_learning', { refs: [first, retry], lens: 'diagnose' }, 1));
  expect(pair).toMatchObject({ ok: true, items: [original, corrected] });
  expect(seen.length).toBeLessThanOrEqual(40);
  expect(seen.filter(w => [old, other, source].some(key => w.id === key))).toEqual([]);
  expect(seen.map(w => w.id)).toEqual(expect.arrayContaining([conceptId, first, retry, paperId]));
  await host.snapshot(tx => reopenWorkspaceBasis(host, tx, [...seen, ...seen], maySendAll));
  await expect(host.snapshot(tx =>
    reopenWorkspaceBasis(host, tx, seen, f => f.ref.id !== conceptId))).rejects.toThrow();
  const [capture] = await loadStudioTestModules('capture');
  const access = openWorkspaceAccess(db, base.activity, base.content, capture, base.plan);
  expect(await access.record(first, new URLSearchParams())).toMatchObject({
    id: first, reviewPaperId: paperId, occurredAt: now,
  });
  const { data, witnesses } = await open(first, paperId);
  expect([witnesses, data]).toMatchObject([new Set([first]), {
    scope: 'submission_only', answerRole: 'learner_submission',
    assessment: 'unavailable', referenceAnswer: 'unavailable', independence: 'unknown',
  }]);
  expect(data).not.toHaveProperty('questions');
  expect(data && 'content' in data && JSON.parse(data.content)).toEqual({ q1: '1' });
  expect((await open(first, first)).data).toBeUndefined();
  const denied = (key: string, deny: string, tracked = new Set<string>()) => {
    const tools = wsTools(db, id(key), { maySend: f => f.ref.id !== deny, track: w => tracked.add(w.id) });
    return async (name: string, args: Record<string, unknown>, step: number) =>
      JSON.parse(await tools.execute(name, args, step));
  };
  const tracked = new Set<string>();
  const withoutPaper = denied('denied-paper', paperId, tracked);
  expect([await withoutPaper('read_workspace', { id: first }, 1), tracked]).toEqual([data, new Set([first])]);
  const search = { kind: 'attempt' };
  const hidden = (id: string) => expect.objectContaining({ id, excerpt: '' });
  expect((await withoutPaper('search_workspace', search, 2)).results).toContainEqual(hidden(first));
  expect((await withoutPaper('search_workspace', { ...search, query: '解方程' }, 3)).results).toEqual([]);
  const basisAnswer = async (suffix = '') => {
    const material = id('basis-material' + suffix);
    const sources = intakeSource(material, base.paper.title, base.question.prompt);
    await seedStudioFacts(db, sources);
    const { item } = await sourcedQuestion(base, 'intake-question' + suffix);
    const intakeBasis = sources.map(([id, type]) => ({ id, type, rev: 1, epoch: '0' }));
    const { paper, attempt } = await seedPaperAttempt(base, {
      materialId: material, expectedIntakeRev: 1,
      paperKey: 'basis-paper' + suffix, attemptKey: 'basis-attempt' + suffix, display: ['q1'], grant: true,
      questions: [{ ...item, intakeBasis }],
    });
    return { paper, material, attempt };
  };
  const { material, attempt } = await basisAnswer();
  const limited = { scope: 'submission_only', id: attempt };
  for (const [key, source] of [['denied-material', material], ['denied-document', intakeIdFor(material)]] as const) {
    const read = denied(key, source);
    expect(await read('read_workspace', { id: attempt }, 1))
      .toMatchObject({ ...limited, content: JSON.stringify({ q1: '1' }) });
    expect(await read('open_learning', { refs: [attempt] }, 2)).toMatchObject({ ok: true, items: [limited] });
    expect((await read('search_workspace', search, 3)).results).toContainEqual(hidden(attempt));
  }
  const { material: deniedMat, attempt: flowAtt, paper } = await basisAnswer('-flow');
  await mutateFactAccess(db, paper, { purpose: ['storage'], bumpEpoch: true });
  const flow = denied('denied-flow', deniedMat);
  expect(await flow('open_learning', { refs: [flowAtt, conceptId] }, 1))
    .toMatchObject({ ok: false, code: 'basis_stale' });
  await mutateFactAccess(db, [first, paperId], { purpose: ['teaching'], bumpEpoch: true });
  await expect(access.record(first, new URLSearchParams())).rejects.toMatchObject({ status: 403 });
  expect(await access.record(retry, new URLSearchParams())).not.toHaveProperty('reviewPaperId');
});

studioPgTest('MAN-567 旧版作答读取回执失效，不重放题干摘录', async db => {
  const turn = stableId('legacy-workbook-read'), args = { kind: 'attempt' };
  const w = { id: factId(stableId('legacy-attempt')), rev: 1, type: 'activity.workbookAttempt', epoch: '0' };
  const cached = { text: JSON.stringify({ results: [{ id: w.id, excerpt: '题干' }] }), witnesses: [w], sourceProjection: 1 };
  await recordLocalRead(db, {
    learner: studioLearner, ownerKind: 'session', ownerId: turn, stepKey: '1',
    label: 'local:search_workspace', input: args,
  }, async () => JSON.stringify(cached), async () => {});
  await expect(wsTools(db, turn).execute('search_workspace', args, 1))
    .rejects.toMatchObject({ code: 'evidence_scope' });
});

studioPgTest('replays only a stored standalone interaction on the first record page', async db => {
  const [activity, capture, content, plan] = await loadStudioTestModules('activity', 'capture', 'content', 'plan');
  const access = openWorkspaceAccess(db, activity, content, capture, plan);
  const title = '个人观察';
  const range = { kind: 'range', id: 'scale', label: '比例', unit: '倍', values: [1, 2], initial: 0 };
  const submit = { kind: 'action', id: 'send', label: '提交', intent: 'submit', inputs: [] };
  const text = { kind: 'text', id: 'body', text: '观察读数' };
  for (const [version, node, purpose, visible] of [
    [1, range, 'storage', true], [2, text, 'storage', true],
    [1, submit, 'storage', false], [1, range, 'teaching', false],
  ] as const) {
    const fid = stableId('stored-interaction', node.id, purpose);
    const view = {
      version, id: 'demo', revision: 'r1', title, fallback: '读数',
      sections: [{ id: 'main', layout: 'stack', title, nodes: [node] }],
    };
    await seedStudioFacts(db, [[fid, 'content.asset', {
      kind: 'concept', title, blocks: [{ id: 'a', parentId: null, body: { kind: 'interaction', view } }],
    }, [purpose]]]);
    const first = await access.record(fid, new URLSearchParams());
    if (visible) expect(first).toMatchObject({ interaction: view });
    else expect(first).not.toHaveProperty('interaction');
    expect(await access.record(fid, new URLSearchParams('offset=1'))).not.toHaveProperty('interaction');
  }
});

function block(id: string, parentId: string | null = null, text = id) {
  return { id, parentId, body: { kind: 'text', text } };
}

studioPgTest('reopens authorized workspace versions and searches directed knowledge links in PostgreSQL', async db => {
  const body = '画出已知两段🧭：计时，再计时';
  const turn = (name: string) => {
    const host = wsTools(db, stableId(name));
    return async (tool: string, args: Record<string, unknown>, step: number) => JSON.parse(await host.execute(tool, args, step));
  };
  async function author() {
    const run = turn('author');
    const source = await run('save_workspace', { kind: 'concept', title: '时间线', body: '标出两段边界' }, 2);
    return {
      source,
      page: await run('save_workspace', { kind: 'page', title: '分段计时', body, tags: ['方法'], links: [source.id] }, 3),
    };
  }
  const first = await author();
  expect(await author()).toEqual(first);
  const edit = turn('editor');
  const original = await edit('read_workspace', { id: first.page.id }, 1);
  expect(original.sourceRef).toEqual({
    v: 1, fact: { id: first.page.id, rev: 1, type: 'activity.workspaceEntry' }, anchor: { kind: 'whole' },
  });
  const start = body.lastIndexOf('计时');
  const ref = { ...original.sourceRef, anchor: { kind: 'text', field: 'body', start, end: body.length } };
  const chosen = { id: JSON.stringify(ref) };
  expect(await edit('read_workspace', chosen, 2)).toMatchObject({ sourceRef: ref, content: '计时' });
  const updated = await edit('save_workspace', { id: first.page.id, title: '两段计时', body: body.slice(0, start) + '读表' }, 3);
  expect(updated).toMatchObject({ id: first.page.id, rev: 2, state: 'done' });
  expect(await edit('read_workspace', { id: first.page.id }, 4))
    .toMatchObject({ links: [first.source.id], tags: ['方法'], title: '两段计时' });
  expect(await edit('read_workspace', chosen, 2)).toMatchObject({ rev: 1, content: '计时' });
  await db.snapshot({ learner: studioLearner }, async tx => {
    const followed = await resolveSource(tx, ref, { recipient: 'learner' }, 'following');
    expect(followed).toMatchObject({ sourceRef: { fact: { rev: 2 } }, content: '读表' });
    expect(await resolveSource(tx, followed?.sourceRef, { recipient: 'learner' })).toEqual(followed);
  });
  await db.snapshot({ learner: learnerId(stableId('other learner')) }, async tx =>
    expect(await resolveSource(tx, ref, { recipient: 'learner' })).toBeUndefined());
  const hidden = JSON.parse(await wsTools(db, stableId('another provider'), {
    maySend: f => f.ref.id !== first.source.id,
  }).execute('read_workspace', { id: first.page.id }, 1));
  expect([hidden, hidden.content]).toMatchObject([{ ok: false, code: 'not_found' }, undefined]);

  const [activity, capture, content, plan] = await loadStudioTestModules('activity', 'capture', 'content', 'plan');
  const access = openWorkspaceAccess(db, activity, content, capture, plan);
  const revoked = await access.setTeaching(first.page.id, { enabled: false, expectedRev: updated.rev });
  await access.setTeaching(first.page.id, { enabled: true, expectedRev: revoked.rev });
  expect(await edit('read_workspace', chosen, 2)).toMatchObject({ ok: false, message: expect.any(String) });
  expect(await edit('read_workspace', chosen, 5)).toMatchObject({ rev: 1, content: '计时' });

  await db.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  const graph = turn('graph');
  const concept = await graph('save_workspace', { kind: 'concept', title: '平均速度 Kinematics', body: '用总路程和总时间。' }, 1);
  const originalQuestion = await graph('save_workspace', {
    kind: 'question', title: '骑行题', tags: ['运动'], body: '骑行全程的平均速度是多少？', answer: '答案检索隔离词',
  }, 2);
  const variant = await graph('save_workspace', {
    kind: 'question', title: '往返变式', tags: ['运动'],
    body: '请计算这两段路程的往返平均速度并说明分母。', answer: '12 千米每小时',
  }, 3);
  const compound = await graph('save_workspace', { kind: 'concept', title: '分段运动', body: '先掌握平均速度。' }, 15);
  const use = (fid: string) => ({ id: fid, rev: 1, accessEpoch: '0' });
  const claim = (kind: string, from: { id: string }, to: { id: string }, targetKind = 'question') => ({
    kind, scope: '运动学', sourceUses: [use(from.id), use(to.id)],
    from: { kind: kind === 'prereq_of' ? 'concept' : 'question', sourceUse: use(from.id) },
    to: { kind: targetKind, sourceUse: use(to.id) },
  });
  const handle = createCommandHandler(db, { modules: [content], hooks: { async onFactsChanged() {} } });
  const write = (
    type: string, key: string, actor: 'learner' | 'companion', edge: ReturnType<typeof claim>, proof = {},
  ) =>
    handle({
      learner: studioLearner, id: commandId(stableId(key)), actor, purpose: 'teaching', type: 'content.' + type,
      input: { id: stableId('edge', key), edge, purpose: 'teaching', ...proof },
    });
  await write('createKnowledgeEdge', 'target', 'learner', claim('targets_concept', originalQuestion, concept, 'concept'));
  await write('createKnowledgeEdge', 'prerequisite', 'learner', claim('prereq_of', concept, compound, 'concept'));
  const variantEdge = {
    ...claim('variant_of', variant, originalQuestion),
    variant: { familyId: 'ride', preserved: ['总路程/总时间'], changed: ['返程速度'], spoilsNext: 'former' },
  };
  expect((await write('createKnowledgeEdge', 'candidate', 'companion', variantEdge)).state).toBe('proposed');
  const proof = await write('recordKnowledgeEdgeEvidence', 'checked', 'learner', variantEdge,
    { method: 'trusted_source' });
  const verified = { verification: use(proof.wrote[0]!.id) };
  await expect(write('createVerifiedKnowledgeEdge', 'wrong', 'companion', { ...variantEdge, scope: '另一范围' }, verified))
    .rejects.toThrow('不符');
  expect((await write('createVerifiedKnowledgeEdge', 'verified', 'companion', variantEdge, verified)).state).toBe('done');

  const filters = { conceptId: concept.id, kinds: ['question'], tags: ['运动'], edgeKinds: ['targets_concept', 'variant_of'] };
  const chain = await graph('search_workspace', { ...filters, hops: 2 }, 6);
  for (const [args, step, expected] of [
    [{ ...filters, conceptId: compound.id, edgeKinds: ['prereq_of', 'targets_concept'] }, 16,
      { results: [{ id: originalQuestion.id, hop: 2 }], edges: [{ kind: 'prereq_of' }, { kind: 'targets_concept' }] }],
    [{ ...filters, hops: 0 }, 4, { conceptRef: { fact: { id: concept.id, rev: 1 } }, edges: [] }],
    [{ ...filters, hops: 1 }, 5, { results: [{ id: originalQuestion.id, hop: 1 }] }],
    [{ ...filters, edgeKinds: ['prereq_of'] }, 14, { results: [], edges: [] }],
    [{ query: '答案检索隔离词' }, 10, { results: [] }],
    [{ query: 'kinematiks', kind: 'concept' }, 9, { results: [{ id: concept.id, matched: ['trgm'] }] }],
    [{ query: '往返平均速度', kind: 'question', tags: ['运动'] }, 8, {
      results: [{ id: variant.id, excerpt: '请计算这两段路程的往返平均速度并说明分母。', matched: expect.arrayContaining(['fts']) }],
    }],
    [{ kind: 'question', exposureFilter: 'unexposed' }, 12,
      { results: [], unappliedFilters: [{ reason: 'coverage_unknown' }] }],
  ] as const) expect(await graph('search_workspace', args, step)).toMatchObject(expected);
  expect(chain).toMatchObject({
    results: [{ id: originalQuestion.id, hop: 1 },
      { id: variant.id, hop: 2, occurredAt: null, tags: ['运动'], exposure: 'unknown' }],
    edges: [{ kind: 'targets_concept', traversal: 'reverse' },
      { kind: 'variant_of', traversal: 'reverse', author: 'companion', variant: { spoilsNext: 'former' } }],
  });
  for (const anchor of [{ kind: 'whole' }, { kind: 'question', itemId: 'question' }]) {
    const sourceRef = { ...chain.results[1].sourceRef, anchor };
    expect(await access.record(variant.id, new URLSearchParams({ ref: JSON.stringify(sourceRef), view: 'preview' })))
      .toEqual({ id: variant.id, rev: 1, title: '往返变式', sourceRef, content: '请计算这两段路程的往返平均速度并说明分母。' });
  }
  expect(await graph('read_workspace', { id: JSON.stringify(chain.edges[1].sourceRef) }, 7))
    .toMatchObject({ from: { fact: { id: variant.id, rev: 1 } }, to: { fact: { id: originalQuestion.id, rev: 1 } } });
  expect(await access.list(new URLSearchParams({ conceptId: concept.id, hops: '2', kinds: 'question' })))
    .toMatchObject({ items: [{ id: originalQuestion.id }, { id: variant.id }] });

  const witness: WorkspaceWitness[] = [];
  const batchHost = wsTools(db, stableId('batch opens'), { track: item => witness.push(item) });
  const refs = [
    JSON.stringify(ref), originalQuestion.id, JSON.stringify(chain.edges[1].sourceRef), stableId('missing object'),
  ];
  const batch = JSON.parse(await batchHost.execute('open_learning', { refs }, 20));
  expect(batch).toMatchObject({
    ok: false, code: 'partial_success', items: [
      { id: first.page.id, rev: 1, content: '计时' }, { id: originalQuestion.id, content: '骑行全程的平均速度是多少？' },
      { kind: 'variant_of' }, { ok: false, code: 'not_found', next: { tool: 'search_learning' } },
    ],
  });
  expect(JSON.stringify(batch)).not.toContain('答案检索隔离词');
  const pin = witness.find(w => w.id === originalQuestion.id)!;
  const revokedHost = wsTools(db, stableId('batch revoked'), {
    prior: witness, maySend: f => f.ref.id !== originalQuestion.id,
    draftBasis: () => [{ id: factId(pin.id), rev: pin.rev, epoch: pin.epoch as Tick }],
  });
  expect(JSON.parse(await revokedHost.execute('open_learning', { refs: [originalQuestion.id, variant.id] }, 24)).items)
    .toMatchObject([{ ok: false, code: 'access_revoked' }, { id: variant.id }]);
  const guard = createRecoveryGuard();
  let writes = 0;
  const save = (title: string) => guard.run('save_question', { title, prompt: '求平均速度。' }, async () => ({
    content: JSON.stringify(await revokedHost.saveQuestion!({ title, prompt: '求平均速度。' }, ++writes)),
  }));
  const denied = JSON.parse((await save('速度')).content);
  expect(denied).toMatchObject({ code: 'access_revoked', field: 'shared_materials', retryable: false });
  expect(denied).not.toHaveProperty('next');
  await save('更名');
  expect(writes).toBe(1);

  const { send: mSend } = studioTestCommands(db, [activity, capture, content, plan], 'm628', 'storage');
  const mTracked = new Set<string>();
  const mkTools = (turnId: string, opts: Parameters<typeof openLearningTestTools>[2] = {}) => {
    const maySend = opts.maySend ?? maySendAll;
    return openLearningTestTools(db, turnId, {
      workspace: wsTools(db, turnId, { maySend, track: w => mTracked.add(w.id) }),
      maySend, track: w => mTracked.add(w.id), ...opts,
    });
  };
  const mTools = mkTools(stableId('m628-tools'));
  let mStep = 0;
  const mRun = (tools: typeof mTools, name: Parameters<typeof mTools.execute>[0], args: Record<string, unknown>) =>
    execLearningTool(tools, name, args, ++mStep);
  const mCall = async (name: Parameters<typeof mTools.execute>[0], args: Record<string, unknown>) => {
    const r = await mRun(mTools, name, args);
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.data as Record<string, any>;
  };
  const school = await mCall('manage_activity', {
    action: 'reconcile_schoolwork', topic: '数学卷', minutes: 30, date: '2026-12-18',
    timeZone: 'UTC', learnerAuthorized: true,
  });
  const stormBase = { appliesToLearner: true, date: '2026-12-18', until: '2026-12-18', learnerAuthorized: true };
  for (const [bad, field] of [
    [{ ...stormBase, sentence: '本周没有缺课' }, 'severity'],
    [{ ...stormBase, severity: 'missed_class', appliesToLearner: false, sentence: '同桌请假' }, 'appliesToLearner'],
    [{ appliesToLearner: true, learnerAuthorized: true, severity: 'overload',
      date: '2026-12-18', sentence: '作业多' }, 'until'],
    [{ appliesToLearner: true, learnerAuthorized: true, severity: 'missed_class',
      date: '2026-12-20', until: '2026-12-18', sentence: '补' }, 'until'],
  ] as const) expect(await mRun(mTools, 'manage_activity', { action: 'report_overload', ...bad }))
    .toMatchObject({ ok: false, code: 'invalid_args', field });
  const storm = await mCall('manage_activity', {
    action: 'report_overload', ...stormBase, severity: 'overload', sentence: '今天作业太多', timeZone: 'UTC',
  });
  const makeup = await mCall('manage_activity', {
    action: 'report_overload', appliesToLearner: true, learnerAuthorized: true, severity: 'missed_class',
    sentence: '跨日补课', date: '2026-12-18', until: '2026-12-20', timeZone: 'UTC',
  });
  expect([storm, makeup]).toMatchObject([
    { severity: 'overload', date: '2026-12-18', until: '2026-12-18' },
    { severity: 'missed_class', date: '2026-12-18', until: '2026-12-20' },
  ]);
  expect((await db.query("SELECT id FROM facts WHERE type='plan.rule'")).rows).toHaveLength(3);
  const exam = stableId('m628-exam'), budget = stableId('m628-budget'), rest = stableId('m628-rest');
  for (const [key, fid, data] of [
    ['exam', exam, { kind: 'exam', date: '2027-02-01', title: '远期期末', scope: ['物理'], weights: [] }],
    ['budget', budget, { kind: 'daily_budget', minutes: 90 }],
    ['rest', rest, { kind: 'rest_weekday', weekday: 0 }],
  ] as const) await mSend('plan.saveRule', key, { id: fid, expectedRev: null, data });
  const ruleIds = [school.ruleId, storm.ruleId, exam, budget, rest];
  expect((await mCall('search_learning', { query: '数学卷', kind: 'rule' })).results).toEqual([]);
  const ruleItems = (await access.list(new URLSearchParams({ category: 'rule' }))).items as {
    id: string; title: string; teaching: boolean; category: string;
  }[];
  expect(ruleItems.find(item => item.id === school.ruleId)).toMatchObject({ title: '校内作业：数学卷', category: 'rule' });
  expect(ruleIds.map(fid => ruleItems.find(item => item.id === fid)?.teaching)).toEqual(Array(5).fill(false));
  for (const fid of ruleIds) {
    expect(await access.setTeaching(fid as string, { expectedRev: 1, enabled: true }))
      .toMatchObject({ rev: 2, teaching: true, changed: true });
  }
  expect((await mCall('search_learning', { query: '数学卷', kind: 'rule' })).results)
    .toMatchObject([{ id: school.ruleId, kind: 'rule' }]);
  const ruleOpened = await mCall('open_learning', { refs: school.ruleId });
  expect(ruleOpened.items[0]).toMatchObject({
    id: school.ruleId, rev: 2, sourceRef: { fact: { id: school.ruleId, rev: 2, type: 'plan.rule' } },
  });
  expect([ruleOpened.items[0].content.includes('30 分钟'), ruleOpened.items[0].content.includes('2026-12-18'),
    mTracked.has(school.ruleId as string)]).toEqual([true, true, true]);
  for (const [fid, text] of [
    [storm.ruleId, '今天作业太多'], [storm.ruleId, '生效区间'], [exam, '2027-02-01'], [budget, '90 分钟'], [rest, '周日'],
  ] as const) expect((await mCall('open_learning', { refs: fid })).items[0].content).toContain(text);
  const rendered = async (timeZone: string) => (await db.snapshot({ learner: studioLearner }, tx =>
    createLearnerContextAssembler(tx).assemble({
      surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], recipientCheck: async () => true,
      now: '2026-12-18T23:30:00.000Z', timeZone,
    }))).blocks.map(b => b.renderedText).join('\n');
  expect(await rendered('America/Los_Angeles')).toContain('校内作业：数学卷');
  expect(await rendered('Asia/Shanghai')).not.toContain('校内作业：数学卷');
  expect(await rendered('UTC')).not.toContain('远期期末');
  expect(await rendered('UTC')).toContain('今天作业太多');
  const examRule = (date: string) => ({ kind: 'exam', date, title: '改期考试', scope: ['物理'], weights: [] });
  await mSend('plan.saveRule', 'exam-past', { id: exam, expectedRev: 2, data: examRule('2026-12-17') });
  expect((await mCall('open_learning', { refs: exam })).items[0].rev).toBe(3);
  expect(await rendered('UTC')).not.toContain('改期考试');
  await mSend('plan.saveRule', 'exam-near', { id: exam, expectedRev: 3, data: examRule('2026-12-20') });
  expect(await rendered('UTC')).toContain('改期考试');
  expect(await access.setTeaching(school.ruleId as string, { expectedRev: 2, enabled: false }))
    .toMatchObject({ rev: 3, teaching: false, changed: true });
  expect((await mCall('search_learning', { query: '数学卷', kind: 'rule' })).results).toEqual([]);
  expect((await mRun(mTools, 'open_learning', { refs: school.ruleId })).ok).toBe(false);

  const source = stableId('m628-page-1');
  await seedStudioFacts(db, [[source, 'content.textbookPage', {
    title: '原文', basis: [], blocks: [block('p1', null, '关键句。'), block('p2', null, '第二段。')],
  }, ['storage', 'teaching']]]);
  const refFor = (sourceId: string, rev = 1, block = 'p1') =>
    encodePassageRef({ v: 1, id: factId(sourceId), rev: rev as Revision, g: 'block', b: block });
  const annotate = async (requestId: string, sourceId: string, refStr: string, note: string) =>
    ((await saveBusAnnotation(db, { requestId, sourceId, ref: refStr, kind: 'note', note })) as {
      annotation: { id: string };
    })
      .annotation.id;
  const hits = async (query: string) =>
    ((await mCall('search_learning', { query, kind: 'note' })).results as { id: string }[]).map(i => i.id);
  const canOpen = async (fid: string) => (await mRun(mTools, 'open_learning', { refs: fid })).ok;
  const ann = await annotate('m628-ann-1', source, refFor(source), '关键批注');
  expect([await hits('关键批注'), await canOpen(ann)]).toEqual([[], false]);
  expect(await access.setTeaching(ann, { expectedRev: 1, enabled: true })).toMatchObject({ rev: 2, teaching: true });
  expect(await hits('关键批注')).toContain(ann);
  const noteOpened = await mCall('open_learning', { refs: ann });
  expect([noteOpened, noteOpened.items[0].content.includes('关键句'), noteOpened.items[0].content.includes('关键批注'),
    noteOpened.items[0].content.includes('第二段')])
    .toMatchObject([{ items: [{ id: ann, links: [source] }] }, true, true, false]);
  expect(await access.setTeaching(ann, { expectedRev: 2, enabled: false })).toMatchObject({ rev: 3, teaching: false });
  expect([await hits('关键批注'), await canOpen(ann)]).toEqual([[], false]);
  expect(await access.setTeaching(ann, { expectedRev: 3, enabled: true })).toMatchObject({ rev: 4, teaching: true });
  await mutateFactAccess(db, source, { purpose: ['storage'], bumpEpoch: true });
  expect([await hits('关键批注'), await canOpen(ann)]).toEqual([[], false]);

  const extHost = openStudioExternalSourceHost(db, capture);
  const extConnector = extHost.registry.list().find(c => c.descriptor.kind === 'source')!;
  const extRecipient = 'studio:model:m628-ext';
  const pageId = '11111111-1111-1111-1111-111111111111', blockId = '22222222-2222-2222-2222-222222222222';
  const sel = {
    learner: studioLearner, id: 'm628-ext-sel', connectorId: extConnector.descriptor.id, selectionEpoch: '1',
    active: true, root: { kind: 'page' as const, id: pageId }, preset: 'learning' as const,
    recipients: [{ id: extRecipient, purpose: 'teaching' }],
    continuity: [{ id: studioLearner, purpose: 'storage', sinceEpoch: '1' },
      { id: extRecipient, purpose: 'teaching', sinceEpoch: '1' }],
  };
  const ingest = await prepareExternalIngest(sel, {
    root: sel.root, dispatch: externalSelectionWitness(sel), resourceId: pageId, title: '外部笔记',
    lastEditedTime: '2026-12-01T08:00:00.000Z',
    blocks: [
      { id: blockId, parentId: null, text: '关键外段', body: { type: 'paragraph', data: {} } },
      { id: '33333333-3333-3333-3333-333333333333', parentId: null, text: '外部第二段',
        body: { type: 'paragraph', data: {} } },
    ],
  }, '2026-12-01T08:00:00.000Z', extConnector.descriptor.id);
  const selId = await externalSelectionFactId(studioLearner, sel.id);
  await seedStudioFacts(db, [
    [selId, 'capture.externalSelection', { ...sel, id: sel.id, selectionEpoch: '1' }, ['storage']],
  ]);
  await mSend(captureSourceCommand, 'm628-ext-ingest', ingest as never, 'storage');
  const extAnn = await annotate('m628-ext-ann', ingest.id, refFor(ingest.id, 1, blockId), '外部批注');
  await access.setTeaching(extAnn, { expectedRev: 1, enabled: true });
  const extTool = (recipient: string) =>
    mkTools(stableId('m628-ext', recipient), { maySend: externalSourceRecipient(recipient) });
  const check = vi.spyOn(extConnector, 'confirmResourceAccess').mockResolvedValue('authorized');
  const extOpen = await mRun(extTool(extRecipient), 'open_learning', { refs: extAnn });
  const extText = JSON.stringify(extOpen);
  expect([extOpen.ok, extText.includes('关键外段'), extText.includes('外部批注'),
    extText.includes('外部第二段'), extText.includes(ingest.id)]).toEqual([true, true, true, false, true]);
  expect((await mRun(extTool('studio:model:other'), 'open_learning', { refs: extAnn })).ok).toBe(false);
  check.mockResolvedValue('unconfirmed');
  const extUnconfirmed = await mRun(extTool(extRecipient), 'open_learning', { refs: extAnn });
  expect([extUnconfirmed.ok, JSON.stringify(extUnconfirmed).includes('关键外段')]).toEqual([false, false]);

  const spoilerId = stableId('m628-spoiler'), badId = factId(stableId('m628-bad-ann'));
  const nowIso = new Date().toISOString();
  const matId = stableId('m628-material');
  const longText = `${'前'.repeat(5000)}关键尾部${'后'.repeat(100)}`;
  await seedStudioFacts(db, [
    [spoilerId, 'content.textbookPage', {
      title: '剧透原文', basis: [], blocks: [block('answer', null, '禁止剧透摘录')],
    }, ['storage', 'teaching']],
    [badId, 'activity.passageAnnotation', {
      annotationId: badId, sourceId: spoilerId, requestId: 'm628-bad-1', kind: 'note',
      ref: refFor(spoilerId, 1, 'answer'), rev: 1, anchor: { quote: '禁止剧透摘录' }, createdAt: nowIso, updatedAt: nowIso,
      note: '剧透批注', basis: [{ id: spoilerId, rev: 1, epoch: '0' }],
    }, ['storage', 'teaching']],
    ...intakeSource(matId, '长材料', longText, '短材料'),
  ]);
  const badOpen = await mRun(mTools, 'open_learning', { refs: badId });
  expect([badOpen.ok, JSON.stringify(badOpen).includes('禁止剧透摘录'), JSON.stringify(badOpen).includes('剧透批注')])
    .toEqual([false, false, false]);
  const matAnn = await annotate('m628-mat-ann', matId,
    `intake:${encodePassageRef({ v: 1, id: factId(matId), rev: 1 as Revision, g: 'block', b: 'text' })}`, '长文批注');
  await access.setTeaching(matAnn, { expectedRev: 1, enabled: true });
  const matOpen = await mCall('open_learning', { refs: matId });
  expect([matOpen.items[0].content.length, matOpen.items[0].nextOffset]).toEqual([4000, 4000]);
  const matAnnOpen = await mCall('open_learning', { refs: matAnn });
  expect([matAnnOpen.items[0].content.startsWith('摘录：前前'), matAnnOpen.items[0].nextOffset]).toEqual([true, 4000]);

  let admitted = 0, reads = 0;
  const careSecret = 'MAN628照护暂停秘密';
  const pausedTools = mkTools(stableId('m628-care'), {
    admitPersonalRecall: () => {
      admitted++;
      return false;
    },
    readContext: async () => {
      reads++;
      return { intent: 'planning', data: { todo: [{ title: careSecret }] }, omitted: [] } as never;
    },
  });
  const pausedResults = await Promise.all(['planning', 'execution'].map(intent =>
    mRun(pausedTools, 'read_context', { intent })));
  expect([admitted, reads, pausedResults.map(r => r.ok), JSON.stringify(pausedResults).includes(careSecret)])
    .toEqual([2, 0, [false, false], false]);
});

studioPgTest('MAN-568 点名笔记直达通道按本轮原话返回 namedPages', async db => {
  const pageId = stableId('named-568-page'), turnId = stableId('named-568-turn'), title = '潮汐记录';
  await seedStudioFacts(db, [
    [pageId, 'content.textbookPage', {
      title, archived: true, basis: [], tags: [],
      blocks: [block('b', null, '月相与潮汐')],
    }, ['storage', 'teaching']],
    [turnId, 'activity.studyTurn', {
      sessionId: turnId, caseId: 'companion', parentId: null, answer: `请打开「${title}」`, memoryVersion: 1,
      workspaceRevision: 'w1', model: 'm', baseUrl: 'http://127.0.0.1:4000/v1',
    }, ['storage', 'teaching']],
  ]);
  const tools = wsTools(db, turnId);
  const found = JSON.parse(await tools.execute('search_workspace', { query: title, kind: 'page' }, 1));
  expect([found.results, found.namedPages]).toEqual([[], [expect.objectContaining({ id: pageId, title, rev: 1 })]]);
  expect(JSON.parse(await tools.execute('open_learning', found.namedPages[0].open, 2)))
    .toMatchObject({ ok: true, items: [expect.objectContaining({ id: pageId, title })] });
});

async function pageBasis(db: Db, key: string, title: string, blockId: string, text: string) {
  const source = stableId(key);
  await seedStudioFacts(db, [[source, 'content.asset', {
    kind: 'concept', title, blocks: [block(blockId, null, text)],
  }, ['storage', 'teaching']]]);
  return [{ id: source, rev: 1, epoch: '0', type: 'content.asset' }];
}

function draftWitnesses(target?: string) {
  const pins: WorkspaceWitness[] = [];
  return {
    track(w: WorkspaceWitness) { if (target === undefined || w.id === target) pins.push(w); },
    draftBasis: () => pins.map(w => ({ id: factId(w.id), rev: w.rev, epoch: w.epoch as Tick })),
  };
}

studioPgTest('MAN-629 通过模型目录保存题面和教材，固定版本修订并保留本人原稿', async db => {
  const turn = stableId('man629');
  const workspace = wsTools(db, turn, {
    narrowSaves: true, ...draftWitnesses(),
    pageBasis: await pageBasis(db, 'man629-source', '测量', 'measure', '长度与宽度'),
  });
  const { registry, execute } = createLearningTurnAdapter(openLearningTestTools(db, turn, { workspace }), 'local');
  const q = 'save_question';
  const page = 'save_page';
  const base = { title: '量尺', prompt: '求长度。' };
  const blocks = [block('one'), block('child', 'one'), block('two')];
  const calls = [
    ['find_tools', { query: q }], [q, base], ['find_tools', { query: page }], [page, { title: '讲义', blocks }],
  ] as const;
  const results: { ref: string }[] = [];
  let round = 0;
  await runAgent({
    id: 'save-tools', maxRounds: 6, parallelToolCalls: false, tools: () => registry,
    buildInitialMessages: () => [{ role: 'user', content: '保存' }], finalize: state => state.lastText,
  }, null, {
    provider: { baseUrl: 'https://test.invalid/v1', model: 'local', protocol: 'openai' },
    transport: async (_, raw) => {
      const { tools: tlist, messages } = JSON.parse(raw);
      if (round) results.push(JSON.parse(messages.at(-1).content).data);
      const call = calls[round++];
      if (!call) return { model: 'local', content: 'done' };
      const [name, args] = call;
      expect(tlist.some((t: { function: { name: string } }) => t.function.name === name)).toBe(true);
      return { model: 'local', content: '',
        toolCalls: [{ id: 'c' + round, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
    },
  });
  for (const i of [0, 2]) {
    const name = calls[i + 1]![0];
    expect(results[i]).toMatchObject({ tool: name, parameters: registry.get(name)!.parameters });
  }
  expect([results[1], results[3]])
    .toMatchObject([{ status: 'draft', rev: 1, undoable: true }, { status: 'saved', rev: 1 }]);
  const questionId = results[1]!.ref, pageId = results[3]!.ref;
  let step = 50;
  const call = async (name: string, args: Record<string, unknown>, index = ++step) =>
    JSON.parse((await execute(name, args, index, Promise.resolve()))!.content);
  const target = { ref: questionId, expected_rev: 1 };
  const edit = { ...target, patch: { prompt: { block_id: 'prompt', anchor: '长度', replacement: '宽度' } } };
  const revised = await call(q, edit);
  expect([revised, await call(q, edit, step), await call(q, edit)])
    .toMatchObject([{ data: { status: 'draft', rev: 2 } }, revised, { code: 'version_conflict' }]);
  expect(await readFact(db, questionId))
    .toMatchObject({ purpose: ['storage'], value: { title: base.title, blocks: [{ body: { text: '求宽度。' } }] } });
  await expect(db.snapshot({ learner: studioLearner }, tx =>
    openQuestionForRelease(storageRead(tx), factId(questionId), 'teaching'))).rejects.toThrow();
  const append_metadata = {
    solutions: [{ method: '数格', explanation: '逐格累加' }],
    tags: [{ kind: 'target_skill', term: '测量', scope: '边长', source_ref: questionId }],
  };
  const meta = await call(q, { ref: questionId, expected_rev: 2, append_metadata });
  expect(meta).toMatchObject({ data: { status: 'proposed', rev: 2 } });
  expect(await db.snapshot({ learner: studioLearner }, tx => readProposalById(tx, meta.data.proposalId)))
    .toMatchObject({ type: 'content.proposeQuestionMeta', input: { expectedRev: 2, append_metadata } });
  await using http = await startStudioHttp(db, {});
  const api = studioJsonApi(http.origin);
  const accept = (pid: string) => api('POST', '/api/proposals/' + pid + '/accept', {});
  expect(await accept(meta.data.proposalId)).toMatchObject({ status: 200, body: { status: 'confirmed' } });
  const hint_ladder = { l1: 'a', l2: 'b', l3: 'c', source_ref: questionId };
  expect(await call(q, { ref: questionId, expected_rev: 2, append_metadata: { hint_ladder } }))
    .toMatchObject({ code: 'invalid_args' });
  const contract = {
    response_schema: [{ slotId: 'length', schemaVersion: '1', fields: [{ path: '', kind: 'numeric' }] }],
    assessment_contract: [{
      criterionId: 'c', inputs: [{ slotId: 'length', path: '' }], evaluator: { id: 'range', version: '1' },
      parameters: { expected: 4 }, maximum: 1, missingEvidence: 'insufficient-evidence',
    }],
  };
  const mkx = { source: '<Slider bindSlot="length" min={0} max={10}/>', fallback: '滑动' };
  const interaction = {
    version: 1, id: 'view', revision: 'r1', title: '尺', fallback: base.prompt,
    sections: [{ id: 'main', layout: 'stack', title: '选取', nodes: [
      { kind: 'range', id: 'length', label: '长度', unit: '米', values: [1, 4], initial: 0 },
      { kind: 'action', id: 'send', intent: 'submit', inputs: ['length'], label: '确定' },
    ] }],
  };
  for (const extra of [{ mkx }, { interaction }]) {
    const saved = await call(q, { ...base, ...contract, ...extra });
    expect(saved.data).toMatchObject({ rev: 1, status: 'draft' });
    expect((await readFact(db, saved.data.ref)).value)
      .toMatchObject({ ...contract, blocks: [{ id: 'prompt' }, { id: Object.keys(extra)[0] }] });
  }
  for (const invalid of [
    { ...base, ...target }, target, { ...target, patch: {} }, { ...base, interaction: {} },
    { ...base, ...contract, interaction, mkx }, { ...base, ...contract, mkx: { ...mkx, source: '<Bad/>' } },
    { ...base, ...contract, assessment_contract: [{}] }, { ...target, patch: { answer: '4' } },
  ]) expect(await call(q, invalid)).toMatchObject({ code: 'invalid_args' });
  expect(await call(q, { ...base, sources: [pageId] })).toMatchObject({ code: 'evidence_not_opened' });
  const position = { parent_id: null, before_id: null };
  const move = { op: 'move_block', target: 'child', ...position };
  const insert = { op: 'insert_block', target: 'new', ...position, content: 'new' };
  const modify = (...patch: object[]) => ({ ref: pageId, expected_rev: 1, patch });
  for (const bad of [
    { ...move, target: 'one', parent_id: 'child' }, { ...move, before_id: 'one', parent_id: 'two' },
    { ...insert, target: 'one' }, { ...insert, extra: true }, { ...move, content: 'x' }, { ...move, parent_id: 1 },
  ]) expect(await call(page, modify(bad))).toMatchObject({ code: 'invalid_args' });
  expect(await call(page, modify(move, move))).toMatchObject({ code: 'invalid_args' });
  const changes = modify({ ...move, parent_id: 'two' }, { ...insert, before_id: 'one' },
    { ...insert, target: 'tail', content: 'tail' });
  const changed = await call(page, changes);
  expect([changed, await call(page, changes, step), await call(page, changes)])
    .toMatchObject([{ data: { status: 'saved', rev: 2 } }, changed, { code: 'version_conflict' }]);
  expect((await readFact(db, pageId)).value)
    .toMatchObject({ blocks: [block('new'), block('one'), block('two'), block('child', 'two'), block('tail')] });

  const { send } = studioTestCommands(db, await loadStudioTestModules('content'), '629', 'storage');
  const original = stableId('original-question');
  await send('content.saveQuestion', 'original', {
    id: original, asset: simpleQuestionAsset(base.title, base.prompt), purpose: 'teaching',
  });
  const protect = { ref: original, expected_rev: 1, patch: { title: '改写' } };
  expect(await call(q, protect)).toMatchObject({ code: 'evidence_not_opened' });
  expect(await call('open_learning', { refs: original })).toMatchObject({ data: { items: [{ id: original }] } });
  const solution = { solutions: append_metadata.solutions };
  expect(await call(q, { ...protect, append_metadata: solution })).toMatchObject({ code: 'invalid_args' });
  expect(await call(q, protect)).toMatchObject({ data: { status: 'proposed', confirmationRequired: true } });
  expect(await readFact(db, original)).toMatchObject({ ref: { rev: 1 }, value: { title: base.title } });
  const tags = [{ ...append_metadata.tags[0], source_ref: original }];
  const cited = await call(q, { ...base, sources: [original], append_metadata: { ...solution, tags } });
  expect(cited.data).toMatchObject({ status: 'draft', metaProposalId: expect.any(String) });
  const metaId = cited.data.metaProposalId;
  expect((await api('GET', '/api/ai/activity')).body).toMatchObject({
    pendingProposals: expect.arrayContaining([expect.objectContaining({ id: metaId, kind: 'question_meta' })]),
  });
  expect(await accept(metaId)).toMatchObject({ status: 200, body: { status: 'confirmed' } });
  const draftId = await questionMetaDraftId((await readFact(db, cited.data.ref)).ref);
  expect(await readFact(db, draftId))
    .toMatchObject({ purpose: ['storage'], value: { sticky: true, append_metadata: { ...solution, tags } } });
  const denied = await call(q, { ...base, sources: [original], append_metadata: solution });
  await mutateFactAccess(db, original, { purpose: ['storage'] });
  expect((await accept(denied.data.metaProposalId)).status).toBe(409);
  await mutateFactAccess(db, original, { purpose: ['storage', 'teaching'] });
  expect((await readFact(db, cited.data.ref)).value).toMatchObject({
    blocks: [{ id: 'prompt' }, { body: { kind: 'reference', target: { fact: { id: original } } } }],
  });
  await send('content.reviseTextbookPage', 'own', {
    id: pageId, expectedRev: 2, clientEditSeq: 1,
    edits: [{ kind: 'rewrite', blockId: 'one', body: { kind: 'text', text: '本人原稿' } }],
  });
  expect(await call('open_learning', { refs: pageId })).toMatchObject({ data: { items: [{ rev: 3 }] } });
  const reorder = { ref: pageId, expected_rev: 3, patch: [move] };
  expect([await call(page, reorder), await readFact(db, pageId)])
    .toMatchObject([{ data: { status: 'proposed', rev: 3 } }, { ref: { rev: 3 } }]);
  await send('content.correctQuestion', 'concurrent', { id: original, expectedRev: 1, patch: { title: '本人新改' } });
  expect(await call(q, protect)).toMatchObject({ code: 'version_conflict' });
  await seedMemoryHold(db, stableId('hold'), pageId);
  expect([await call(page, reorder), await call(q, { ...base, sources: [pageId] })])
    .toMatchObject([{ code: 'access_revoked' }, { code: 'basis_stale' }]);
});

studioPgTest('MAN-629 暂缓继承的题源或题解来源后，修订及已有提议均不可写', async db => {
  const { send } = studioTestCommands(db, await loadStudioTestModules('content'), 'sources', 'teaching');
  await using http = await startStudioHttp(db, {});
  const api = studioJsonApi(http.origin);
  for (const kind of ['question', 'meta']) {
    const source = stableId(kind, 'source');
    const fid = stableId(kind, 'target');
    const basis = [{ id: source, rev: 1, epoch: '0', type: 'content.asset' }];
    await send('content.saveQuestion', source, { id: source, purpose: 'teaching', asset: simpleQuestionAsset('S') });
    const asset = simpleQuestionAsset('Q');
    await send('content.saveQuestion', fid, {
      id: fid, purpose: 'teaching', asset: kind === 'question' ? { ...asset, basis } : asset,
    });
    if (kind === 'meta') {
      await send('content.proposeQuestionMeta', 'meta', {
        id: fid, expectedRev: 1, basis,
        append_metadata: { solutions: [{ method: 'A', explanation: 'B', source_ref: source }] },
      });
    }
    const holdId = stableId(kind, 'hold');
    let interrupt = false;
    const tools = wsTools(db, stableId(kind, 'revision'), {
      async authorize(tx) {
        if (!interrupt) return;
        interrupt = false;
        // Pin the read snapshot before a second connection commits the hold. Only the write lock sees it.
        await storageRead(tx).fact(factId(fid), { mode: 'following' });
        await seedMemoryHold(db, holdId, source);
      },
      ...draftWitnesses(fid),
    });
    expect(JSON.parse(await tools.execute('open_learning', { refs: fid }, 1)).items)
      .toMatchObject([{ id: fid, rev: 1 }]);
    const edit = { ref: fid, expected_rev: 1, patch: { title: 'Q2' } };
    const proposal = await tools.saveQuestion!(edit, 2);
    expect(proposal).toMatchObject({ data: { status: 'proposed' } });
    if (!proposal.ok) throw new Error(proposal.code);
    const key = commandId(proposal.data.proposalId!);
    const snapshot = <T>(fn: Parameters<typeof db.snapshot<T>>[1]) => db.snapshot({ learner: studioLearner }, fn);
    expect(await snapshot(tx => readProposalById(tx, key)))
      .toMatchObject({ type: 'content.correctQuestion', input: { basis: [] } });
    interrupt = true;
    expect([await tools.saveQuestion!(edit, 3), await tools.saveQuestion!(edit, 4)])
      .toMatchObject([{ code: 'basis_stale' }, { code: 'basis_stale' }]);
    const accept = () => api('POST', '/api/proposals/' + key + '/accept', {});
    expect((await accept()).status).toBe(409);
    expect([await snapshot(tx => readProposalById(tx, key)), await readFact(db, fid)])
      .toMatchObject([{ state: 'pending' }, { ref: { rev: 1 }, value: { title: 'Q' } }]);
    await mutateFactAccess(db, holdId, { retract: true });
    expect(await accept()).toMatchObject({ status: 200, body: { status: 'confirmed' } });
  }
});

studioPgTest('MAN-629 定位编辑保护锚点和整棵子树，按提议顺序移出子块后删除父块', async db => {
  const [content] = await loadStudioTestModules('content');
  const textbook = openTextbook(db, content, { async onFactsChanged() {} });
  await using http = await startStudioHttp(db, { textbook });
  const api = studioJsonApi(http.origin);
  const tools = wsTools(db, stableId('sticky'), {
    pageBasis: await pageBasis(db, 'sticky-source', '定位', 'sticky-basis', '定位编辑'),
  });
  let step = 0;
  const save = async (args: Record<string, unknown>) => JSON.parse(await tools.execute('save_page', args, ++step));
  const blocks = [block('box'), block('child', 'box'), block('note', 'child', '[pin:A]'), block('free')];
  const { ref } = await save({ title: 'P', blocks });
  const patch = (...p: object[]) => save({ ref, expected_rev: 1, patch: p });
  const move = { op: 'move_block', target: 'free', parent_id: null, before_id: null };
  const insert = { ...move, op: 'insert_block', target: 'new', content: 'N' };
  const accept = (pid: string, body: object) => api('POST', '/api/proposals/' + pid + '/accept', body);
  for (const edit of [
    { ...insert, parent_id: 'note' }, { ...insert, parent_id: 'box', before_id: 'child' },
    { ...move, parent_id: 'note' }, { ...move, parent_id: 'box', before_id: 'child' }, { ...move, target: 'box' },
  ]) {
    const result = await patch(edit);
    expect(result).toMatchObject({ status: 'proposed', rev: 1 });
    expect((await textbook.proposal({ id: ref, learner: studioLearner }, result.proposalId)).items)
      .toMatchObject([{ sticky: true, state: 'ready' }]);
    expect((await accept(result.proposalId, {})).status).toBe(400);
  }
  expect(await readFact(db, ref)).toMatchObject({ ref: { rev: 1 }, value: { blocks } });
  const batch = await patch({ ...move, target: 'child' }, { op: 'delete_block', target: 'box' });
  expect([batch, await accept(batch.proposalId, { blockIds: ['child', 'box'] })]).toMatchObject([
    { status: 'proposed', rev: 1 }, { status: 200, body: { status: 'applied', result: { id: ref, rev: 2 } } },
  ]);
  expect((await readFact(db, ref)).value).toMatchObject({
    blocks: [blocks[2], block('free'), block('child')], retiredBlockIds: ['box'],
  });
});

studioPgTest('MAN-643 open_learning 有界目录在覆盖与账本回退下保留推导见证与跨题库轨迹', async db => {
  const ctx = await fixture(db);
  const { send, now } = ctx;
  const t1 = new Date(Date.parse(now) - 60_000).toISOString();
  const studyRec = id('k643-rec'), e2 = id('k643-e2'), a1 = id('k643-a1');
  const first = await sourcedQuestion(ctx, 'k643-q1', '移项源题一');
  const { source: q2, item } = await sourcedQuestion(ctx, 'k643-q2', '移项源题二');
  await linkSource(send, first.source, 'k643-e1');
  await linkSource(send, q2, 'k643-e2');
  for (const [index, q, answer, submittedAt] of [[1, first.item, '1', t1], [2, item, '2', now]] as const)
    await seedPaperAttempt(ctx, {
      paperKey: 'k643-p' + index, attemptKey: 'k643-a' + index, display: ['q1'], answer, submittedAt, grant: true,
      questions: [{ ...q, conceptIds: [] }],
    });
  await seedStudioFacts(db, [
    [studyRec, 'activity.studyRecord', { submittedAt: t1, minutes: 10 }, ['storage', 'teaching']],
  ]);
  const publish = (tx: Parameters<typeof storeSettledValue>[0], tick: Tick, key: string, inputs: readonly string[],
    forecast?: Parameters<typeof storeSettledValue>[2]['value']) => storeSettledValue(tx, tick, {
    kind: 'publish', id: derivationId(id(key)), previous: null, deriver: 'cognition', scope: { conceptId },
    ...(forecast === undefined ? { slotType: 'learner.cognition', key, value: {} }
      : { slotType: 'predict.forecast', key: conceptId, value: forecast }),
    manifest: {
      version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
      inputs: inputs.map(fid => ({
        kind: 'fact', id: factId(fid), rev: 1 as Revision, mode: 'pinned', accessEpoch: '0' as Tick,
      })),
    },
  }, { onSlotChanged: async () => {} });
  await lockedWrite(db, (tx, tick) => publish(tx, tick, 'k643-fc', [conceptId, studyRec], {
    method: { id: 'cognition', version: '6.1' },
    input: {
      target: { condition: 'same-item', dimensions: { kcId: conceptId } },
      observedThrough: tick, window: { requestedAt: now },
      observations: [{
        submission: { id: studyRec, rev: 1 }, submittedAt: t1, admittedAt: tick,
        result: 'correct', exposure: { kind: 'independent' }, dimensions: { kcId: conceptId },
      }],
    },
    estimate: { kind: 'probabilistic', probability: 0.85, masteryProb: 0.85, controlState: { n_indep: 1 } },
  }));
  const runChecks = async (tag: string) => {
    const tracked = new Set<string>();
    const open = (args: Record<string, unknown>, step: number, deny?: string) =>
      wsTools(db, stableId('k643', tag, deny ?? 'all'), {
      maySend: fact => fact.ref.id !== deny, track: w => tracked.add(w.id),
    }).execute('open_learning', args, step).then(raw => JSON.parse(raw));
    const concept = await open({ refs: [conceptId] }, 1);
    expect([concept.items[0].flow.mastery, tracked.has(studyRec)])
      .toMatchObject([{ beliefState: 'observed', level: 'solid' }, true]);
    const catalogItems = (res: { items: { catalog: { items: unknown[] }[] }[] }) =>
      res.items[0]!.catalog.flatMap(g => g.items);
    expect([
      catalogItems(await open({ refs: a1, lens: 'trajectory', part: 'catalog' }, 2)).length,
      catalogItems(await open({ refs: a1, lens: 'trajectory', part: 'catalog' }, 3, e2)).length,
    ]).toEqual([2, 1]);
  };
  await backfillCatalog(db, { learner: studioLearner });
  await runChecks('covered');
  await db.query('DELETE FROM object_head WHERE learner_id=$1', [studioLearner]);
  await runChecks('ledger');
  await mutateFactAccess(db, studyRec, { purpose: ['storage'], bumpEpoch: true });
  const afterRevoke = JSON.parse(await wsTools(db, stableId('k643-revoked'))
    .execute('open_learning', { refs: [conceptId] }, 1));
  expect(afterRevoke.items[0].flow.mastery.beliefState).not.toBe('observed');
  const miscId = id('k643-misc'), isoId = id('k643-iso');
  await seedStudioFacts(db, [
    [isoId, 'activity.textMaterial', { title: '孤立材料', text: 'x' }, ['storage', 'teaching']],
    [miscId, misconceptionType, { conceptId, source: { id: a1, rev: 1 }, itemId: 'q1', summary: '符号错' },
      ['storage', 'teaching']],
  ]);
  await lockedWrite(db, async (tx, tick) => {
    await publish(tx, tick, 'k643-edge-deriv', [e2, q2.id, conceptId]);
    await publish(tx, tick, 'k643-misc-deriv', [miscId]);
  });
  const loadExtra = (holds: readonly string[]) => ctx.host.snapshot(tx => loadFlowDirectorySnapshot(tx, {
    purpose: 'teaching', directory: { records: [isoId] },
    includeDerivations: ['learner.cognition'], questionLinkHolds: new Set(holds),
  }));
  const cleanExtra = await loadExtra([]);
  expect([
    cleanExtra.snapshots.has(e2), cleanExtra.snapshots.has(miscId),
    (await loadExtra([e2])).snapshots.has(e2), (await loadExtra([q2.id])).snapshots.has(e2),
    (await loadExtra([conceptId])).snapshots.has(e2),
  ]).toEqual([true, false, false, false, false]);
});
