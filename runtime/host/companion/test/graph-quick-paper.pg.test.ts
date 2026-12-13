import { expect } from 'vitest';
import { factId, type FactId } from '../../../../kernel/src/declarations/ids.ts';
import type { Json } from '../../../../kernel/src/declarations/types.ts';
import { intakeConceptId, intakeQuestionId } from '@mangekyo/module-content/views/intake-question-bank';
import { createPythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { stableId } from '../../core/identity.ts';
import { intakeWriteTargets } from '../../core/intake.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { mutateFactAccess, seedRubricAssessment, simpleQuestionAsset, studioPgTest } from './fixtures/studio-pg.ts';

const use = (id: FactId, rev = 1) => ({ id, rev, accessEpoch: '0' });

studioPgTest('issues authorized node quick papers and filters revoked questions', async db => {
  const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
  const { send } = studioTestCommands(db, [activity, capture, content], 'qp-cmd', 'teaching', { crossModuleWrites: intakeWriteTargets });
  const id = (key: string) => factId(stableId('qp', key));
  const noteId = id('note'), noteUse = use(noteId);
  await send('activity.saveWorkspaceEntry', 'note', {
    id: noteId, entry: { kind: 'page', title: '证据', body: '先修与变式', tags: [], links: [] }, basis: []
  });
  const concept = (key: string, name: string) => send('content.createKnowledgeEntity', key, {
    id: id(key), purpose: 'teaching', entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
    resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [noteUse] },
  });
  for (const [key, name] of [
    ['empty', '空节点'], ['pre', '先修'], ['target', '目标'], ['variant-target', '变式目标'], ['asset-node', '资产节点']
  ] as const) await concept(key, name);
  const question = (key: string, body: string) => send('activity.saveWorkspaceEntry', key, {
    id: id(key), entry: { kind: 'question', title: key, body, answer: key, tags: [], links: [] },
    basis: [{ id: noteId, rev: 1, epoch: '0' }],
  });
  const edge = (key: string, value: Json, purpose = 'teaching') =>
    send('content.createKnowledgeEdge', key, { id: id(key), purpose, edge: value }, purpose);
  const targetEdge = (key: string, qId: FactId, cKey: string, purpose = 'teaching') => edge(key, {
    kind: 'targets_concept', scope: 'qp', from: { kind: 'question', sourceUse: use(qId) },
    to: { kind: 'concept', sourceUse: use(id(cKey)) }, sourceUses: [use(qId), use(id(cKey))],
  }, purpose);
  await edge('pre-target', {
    kind: 'prereq_of', scope: 'qp', from: { kind: 'concept', sourceUse: use(id('pre')) },
    to: { kind: 'concept', sourceUse: use(id('target')) },
    sourceUses: [use(id('pre')), use(id('target'))]
  });
  await question('pre-q', '先修题'); await targetEdge('pre-q-link', id('pre-q'), 'pre');
  await question('base-q', '母题'); await targetEdge('base-link', id('base-q'), 'variant-target');
  await question('variant-q', '变式题');
  await edge('variant', { kind: 'variant_of', scope: 'qp', from: { kind: 'question', sourceUse: use(id('variant-q')) },
    to: { kind: 'question', sourceUse: use(id('base-q')) },
    sourceUses: [use(id('variant-q')), use(id('base-q'))],
    variant: { familyId: 'qp', preserved: ['题型'], changed: ['数字'], spoilsNext: 'former' } });
  const materialId = id('asset-material');
  await send('activity.captureIntake', 'asset-material', { materialId, intakeId: id('asset-intake'), title: '资产材料',
    original: { name: 'asset.txt', mediaType: 'text/plain', size: 4, sha256: 'a'.repeat(64) },
    extraction: { status: 'ok', method: 'utf8', text: '资产题干', error: null, warnings: [], pages: null, truncated: false, characterCount: 4 }
  }, 'storage');
  await send('content.confirmIntakeQuestions', 'asset-q', {
    confirmedByLearner: true, materialId, expectedMaterialRev: 1, purpose: 'storage',
    items: [{ draftId: 'draft-1', title: '资产题', stem: '资产题干' }]
  }, 'storage');
  await targetEdge('asset-link', await intakeQuestionId(materialId, 'draft-1'), 'asset-node', 'storage');
  const redMaterialId = id('red-material');
  await send('activity.captureIntake', 'red-material', { materialId: redMaterialId,
    intakeId: factId(stableId('intake-document', redMaterialId)), title: '红笔材料', requestedExtraction: 'vision_llm',
    original: { name: 'red.png', mediaType: 'image/png', size: 4, sha256: 'b'.repeat(64) },
    extraction: { status: 'ok', method: 'vision_llm', text: '红笔题干', error: null, warnings: [],
      pages: null, truncated: false, characterCount: 4,
      drafts: { version: 'vision-paper-drafts-v1', confirmationRequired: true, paperTitle: '红笔卷',
        subject: '数学', pendingConfirmationCount: 1,
        questions: [{ draftId: 'red-1', index: 1, questionNumber: '1', questionType: 'short_answer', stem: '红笔题干', options: [],
          studentAnswer: { status: 'present', text: '错' }, redInk: { verdict: 'wrong', marks: [], correction: '订正', score: '0' },
          unclearSegments: [], confirmationStatus: 'pending_confirmation', needsClarification: false }] } } }, 'storage');
  await send('content.confirmIntakeQuestions', 'red-q', {
    confirmedByLearner: true, materialId: redMaterialId, expectedMaterialRev: 1, purpose: 'storage',
    items: [{ draftId: 'red-1', title: '红笔题', stem: '红笔题干' }]
  }, 'storage');
  const redQ = await intakeQuestionId(redMaterialId, 'red-1');
  await targetEdge('red-link', redQ, 'asset-node', 'storage');
  const suite = { confirmedByLearner: true, materialId, expectedMaterialRev: 1, purpose: 'storage', linkConcepts: true,
    items: [{ draftId: 'suite', title: '组合题', stem: '已知质量不变', sharedMaterial: { text: '阅读列车运行记录' }, conceptTags: ['组合概念'],
      parts: [{ partId: 'b', label: '(1)', prompt: '求速度' }, { partId: 'a', label: '(2)', prompt: '求位移' }] }] };
  await send('content.confirmIntakeQuestions', 'suite', suite, 'storage');
  expect((await send('content.confirmIntakeQuestions', 'suite-retry', suite, 'storage')).wrote).toEqual([]);
  const partIds = await Promise.all(['b', 'a'].map(part => intakeQuestionId(materialId, 'suite', part)));
  const suiteNode = await intakeConceptId('组合概念');

  const { origin, close } = await startStudioHttp(db, { workbook: openWorkbook(db, activity) });
  const api = studioJsonApi<Record<string, unknown>>(origin, { strict: true });
  const call = (node: string, requestId: string, count?: number) =>
    api('POST', `/api/knowledge/graph/${node}/quick-paper`, { requestId, ...(count === undefined ? {} : { count }) });
  try {
    expect(await call('01KFS4AAA00000000000000099', 'unknown-node')).toMatchObject({ status: 404, body: { error: '找不到这个知识点。' } });
    expect(await call(id('empty'), 'empty-node')).toMatchObject({
      status: 200, body: { kind: 'empty', suggestedAction: 'start_classroom',
      reason: '该知识点尚未收录可自测题，建议先开 10 分钟微课或拍入相关练习。' }
    });
    const emptyBody = (await call(id('empty'), 'empty-whitelist')).body;
    for (const key of ['selectionInput', 'questions', 'solutions']) expect(emptyBody[key]).toBeUndefined();
    expect((await api('POST', `/api/knowledge/graph/${id('empty')}/quick-paper`, {
      requestId: 'bad-duration', durationMinutes: 500
    })).status).toBe(400);
    const combination = await call(suiteNode, 'suite-paper', 2);
    expect(combination).toMatchObject({ status: 201, body: { questionCount: 2, basis: partIds.map(questionRef => ({ questionRef })) } });
    const printPath = `/api/papers/${combination.body.paperId}/print`;
    expect(await api('GET', printPath)).toMatchObject({ status: 200, body: { questions: ['(1) 求速度', '(2) 求位移'].map(prompt => ({ prompt,
      sharedMaterials: [{ pieces: [{ text: '阅读列车运行记录\n\n已知质量不变' }] }] })) } });
    await mutateFactAccess(db, await intakeQuestionId(materialId, 'suite'), { retract: true });
    expect((await fetch(origin + printPath)).status).toBeGreaterThanOrEqual(400);
    expect(await call(suiteNode, 'suite-revoked', 2)).toMatchObject({ status: 200, body: { kind: 'empty' } });
    const first = await call(id('target'), 'prereq-request');
    expect(first).toMatchObject({ status: 201, body: {
      kind: 'paper', title: '目标 · 节点自测', questionCount: 1,
      href: `/papers/${first.body.paperId}`, basis: [{ scope: 'prerequisite', questionRef: id('pre-q') }]
    } });
    expect((await fetch(`${origin}/api/papers/${first.body.paperId}`)).status).toBe(200);
    expect(await call(id('target'), 'prereq-request')).toMatchObject({ status: 201, body: { paperId: first.body.paperId } });
    await send('content.withdrawKnowledgeEdge', 'withdraw-pre-target', { id: id('pre-target'), expectedRev: 1 });
    expect(await call(id('target'), 'prereq-request')).toMatchObject({ status: 409, body: { error: '原组题依据已撤回。' } });
    expect((await call(id('variant-target'), 'variant-request', 2)).body).toMatchObject({ kind: 'paper', questionCount: 2 });
    await mutateFactAccess(db, id('variant-q'), { retract: true });
    expect(await call(id('variant-target'), 'after-revoke')).toMatchObject({ status: 201, body: { kind: 'paper', questionCount: 1 } });
    const asset = await call(id('asset-node'), 'asset-request', 1);
    expect(asset).toMatchObject({ status: 201, body: { kind: 'paper', questionCount: 1, href: `/papers/${asset.body.paperId}` } });
    expect((await fetch(`${origin}/api/papers/${asset.body.paperId}`)).status).toBe(200);
    expect((await call(id('asset-node'), 'red-request', 1)).body).toMatchObject({
      kind: 'paper', questionCount: 1, reason: expect.stringContaining('红笔错题'), basis: [{ questionRef: redQ }]
    });
    expect(await call(id('variant-target'), 'empty-request', 0)).toMatchObject({ status: 400, body: { error: '抽题数量须为 1 到 5。' } });
    expect(await call(id('variant-target'), 'bad', 1)).toMatchObject({ status: 400, body: { error: '这次没能抽题，请重新试一次。' } });
  } finally {
    await close();
  }
});

studioPgTest('closes quick-paper attempts into live graph mastery and keeps S11 fail-closed', async db => {
  const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
  const python = createPythonDeriverHost();
  const workbook = openWorkbook(db, activity);
  const transparency = openTransparency(db, { python, backtrace: () => async () => null });
  const { send } = studioTestCommands(db, [activity, capture, content], 'qp-mastery', 'teaching',
    { crossModuleWrites: intakeWriteTargets });
  const id = (key: string) => factId(stableId('qp-mastery', key));
  try {
    await send('activity.saveWorkspaceEntry', 'note', {
      id: id('note'), entry: { kind: 'page', title: '证据', body: '概念依据', tags: [], links: [] }, basis: []
    });
    await send('content.createKnowledgeEntity', 'concept', {
      id: id('concept'), purpose: 'teaching',
      entity: { kind: 'concept', canonicalName: '极限', aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [use(id('note'))] }
    });
    await send('content.saveQuestion', 'question', { id: id('question'), purpose: 'teaching',
      asset: { ...simpleQuestionAsset('极限题', '1+1=?'),
        response_schema: [{ slotId: 'answer', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }],
        assessment_contract: [{ criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }],
          maximum: 1, missingEvidence: 'insufficient-evidence',
          evaluator: { id: 'frozen-value-match', version: '1' }, parameters: { equivalentAnswers: [{ kind: 'text', value: '2' }] } }] } });
    await send('content.createKnowledgeEdge', 'edge', { id: id('edge'), purpose: 'teaching', edge: { kind: 'targets_concept', scope: 'qp',
      from: { kind: 'question', sourceUse: use(id('question')) },
      to: { kind: 'concept', sourceUse: use(id('concept')) },
      sourceUses: [use(id('question')), use(id('concept'))]
    } });
    const { origin, close } = await startStudioHttp(db, { workbook, transparency });
    const api = studioJsonApi<Record<string, unknown>>(origin, { strict: true });
    try {
      expect((await api('GET', '/api/knowledge/graph')).body.nodes).toMatchObject([{
        id: id('concept'), mastery: { status: 'unknown', retrievability: null, independentCount: 0 }
      }]);
      const issued = await api('POST', `/api/knowledge/graph/${id('concept')}/quick-paper`, { requestId: 'mastery-paper' });
      expect(issued).toMatchObject({ status: 201, body: { kind: 'paper', questionCount: 1 } });
      const paperId = factId(String(issued.body.paperId));
      const sheet = await api('GET', `/api/papers/${paperId}`);
      const itemId = String((sheet.body.questions as readonly Record<string, unknown>[])[0]!.id);
      const permit = await api('POST', `/api/papers/${paperId}/presentation`, {
        kind: 'question', paper: { id: paperId, rev: 1 }, items: [itemId], phase: 'permit'
      });
      await api('POST', `/api/papers/${paperId}/presentation`, {
        kind: 'question', paper: { id: paperId, rev: 1 }, items: [itemId], phase: 'displayed',
        permit: (permit.body as { permit: string }).permit
      });
      const submit = await api('POST', `/api/papers/${paperId}/attempts`, { requestId: 'mastery-attempt', answers: { [itemId]: '2' } });
      expect(submit.status).toBe(200);
      const attemptId = factId(String(
        (submit.body.attempts as readonly Record<string, unknown>[])
          .find(row => (row.answers as Record<string, unknown>)[itemId] === '2')!.id
      ));
      await seedRubricAssessment(db, {
        id: stableId('qp-mastery-rubric', attemptId), paperId, paperRev: Number(sheet.body.revision ?? sheet.body.rev ?? 1),
        attemptId, questionId: itemId, requestId: 'mastery-rubric', verdict: 'correct', feedback: '正确', evidence: ['2'],
      });
      expect((await api('GET', '/api/knowledge/graph')).body.nodes).toMatchObject([{
        id: id('concept'), mastery: { status: 'fading', retrievability: expect.any(Number), independentCount: 1 }
      }]);
      const hidden = await api('POST', `/api/knowledge/graph/${id('concept')}/quick-paper`, { requestId: 'hidden-paper' });
      const hiddenId = String(hidden.body.paperId);
      const hiddenItem = String(
        ((await api('GET', `/api/papers/${hiddenId}`)).body.questions as readonly Record<string, unknown>[])[0]!.id
      );
      await api('POST', `/api/papers/${hiddenId}/attempts`, { requestId: 'hidden-attempt', answers: { [hiddenItem]: '2' } });
      expect((await api('GET', '/api/knowledge/graph')).body.nodes).toMatchObject([{
        id: id('concept'), mastery: { independentCount: 1 }
      }]);
    } finally {
      await close();
    }
    const tampered = await send('activity.saveWorkbookPaper', 'tampered', { id: id('tampered'),
      data: { title: '篡改', materialId: null, savedAt: '2026-11-22T00:00:00.000Z',
      questions: [{ id: 'q1', kind: 'exact', prompt: '改过的题干', answers: ['2'], sourceQuestionRef: { id: id('question'), rev: 1 } }]
    } }, 'storage').catch(error => error);
    expect(String(tampered?.message ?? tampered)).toContain('引用的来源题目与冻结题项不一致');
  } finally { await python.close(); }
}, { timeout: 30_000 });
