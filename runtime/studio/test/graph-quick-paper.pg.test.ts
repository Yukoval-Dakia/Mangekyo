import { createServer } from 'node:net';
import { expect, it } from 'vitest';
import { createCommandHandler } from '../../../kernel/src/commands/handle.ts';
import { commandId, factId, type FactId } from '../../../kernel/src/declarations/ids.ts';
import type { Json } from '../../../kernel/src/declarations/types.ts';
import { intakeConceptId, intakeQuestionId } from '../../../modules/content/intake-question-bank.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { createPythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import { stableId, studioLearner } from '../identity.ts';
import { intakeWriteTargets } from '../intake.ts';
import { serve } from '../http.ts';
import { openTransparency } from '../transparency.ts';
import { openWorkbook } from '../workbook.ts';
import { loadStudioTestModule } from './modules.ts';

it.skipIf(!testDatabaseUrl)('issues authorized node quick papers and filters revoked questions', () =>
  withLearnerDatabase(studioLearner, async db => {
    const [activity, capture, content] = await Promise.all(['activity', 'capture', 'content'].map(loadStudioTestModule));
    const handle = createCommandHandler(db, { modules: [activity!, capture!, content!], hooks: { async onFactsChanged() {} }, crossModuleWrites: intakeWriteTargets });
    const send = (type: string, key: string, input: Json, purpose = 'teaching') => handle({
      learner: studioLearner, actor: 'learner', purpose, id: commandId(stableId('qp-cmd', key)), type, input,
    });
    const id = (key: string) => factId(stableId('qp', key));
    const use = (factId: FactId, rev = 1) => ({ id: factId, rev, accessEpoch: '0' });
    const noteId = id('note');
    await send('activity.saveWorkspaceEntry', 'note', { id: noteId, entry: { kind: 'page', title: '证据', body: '先修与变式', tags: [], links: [] }, basis: [] });
    const noteUse = use(noteId);
    const concept = async (key: string, name: string) => send('content.createKnowledgeEntity', key, {
      id: id(key), purpose: 'teaching', entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [noteUse] },
    });
    await concept('empty', '空节点'); await concept('pre', '先修'); await concept('target', '目标'); await concept('variant-target', '变式目标');
    const question = async (key: string, prompt: string) => send('activity.saveWorkspaceEntry', key, {
      id: id(key), entry: { kind: 'question', title: key, body: prompt, answer: key, tags: [], links: [] }, basis: [{ id: noteId, rev: 1, epoch: '0' }],
    });
    const edge = (key: string, value: Json, purpose = 'teaching') => send('content.createKnowledgeEdge', key, { id: id(key), purpose, edge: value }, purpose);
    await edge('pre-target', { kind: 'prereq_of', scope: 'qp', from: { kind: 'concept', sourceUse: use(id('pre')) }, to: { kind: 'concept', sourceUse: use(id('target')) }, sourceUses: [use(id('pre')), use(id('target'))] });
    await question('pre-q', '先修题');
    await edge('pre-q-link', { kind: 'targets_concept', scope: 'qp', from: { kind: 'question', sourceUse: use(id('pre-q')) }, to: { kind: 'concept', sourceUse: use(id('pre')) }, sourceUses: [use(id('pre-q')), use(id('pre'))] });
    await question('base-q', '母题');
    await edge('base-link', { kind: 'targets_concept', scope: 'qp', from: { kind: 'question', sourceUse: use(id('base-q')) }, to: { kind: 'concept', sourceUse: use(id('variant-target')) }, sourceUses: [use(id('base-q')), use(id('variant-target'))] });
    await question('variant-q', '变式题');
    await edge('variant', { kind: 'variant_of', scope: 'qp', from: { kind: 'question', sourceUse: use(id('variant-q')) }, to: { kind: 'question', sourceUse: use(id('base-q')) }, sourceUses: [use(id('variant-q')), use(id('base-q'))], variant: { familyId: 'qp', preserved: ['题型'], changed: ['数字'], spoilsNext: 'former' } });
    await concept('asset-node', '资产节点');
    const materialId = id('asset-material'); const intakeId = id('asset-intake');
    await send('activity.captureIntake', 'asset-material', { materialId, intakeId, title: '资产材料', original: { name: 'asset.txt', mediaType: 'text/plain', size: 4, sha256: 'a'.repeat(64) }, extraction: { status: 'ok', method: 'utf8', text: '资产题干', error: null, warnings: [], pages: null, truncated: false, characterCount: 4 } }, 'storage');
    await send('content.confirmIntakeQuestions', 'asset-q', { confirmedByLearner: true, materialId, expectedMaterialRev: 1, purpose: 'storage', items: [{ draftId: 'draft-1', title: '资产题', stem: '资产题干' }] }, 'storage');
    const assetQ = await intakeQuestionId(materialId, 'draft-1');
    await edge('asset-link', { kind: 'targets_concept', scope: 'qp', from: { kind: 'question', sourceUse: use(assetQ) }, to: { kind: 'concept', sourceUse: use(id('asset-node')) }, sourceUses: [use(assetQ), use(id('asset-node'))] }, 'storage');
    const redMaterialId = id('red-material'); const redIntakeId = factId(stableId('intake-document', redMaterialId)); const redInk = { verdict: 'wrong', marks: [], correction: '订正', score: '0' };
    await send('activity.captureIntake', 'red-material', { materialId: redMaterialId, intakeId: redIntakeId, title: '红笔材料', requestedExtraction: 'vision_llm', original: { name: 'red.png', mediaType: 'image/png', size: 4, sha256: 'b'.repeat(64) }, extraction: { status: 'ok', method: 'vision_llm', text: '红笔题干', error: null, warnings: [], pages: null, truncated: false, characterCount: 4, drafts: { version: 'vision-paper-drafts-v1', confirmationRequired: true, paperTitle: '红笔卷', subject: '数学', pendingConfirmationCount: 1, questions: [{ draftId: 'red-1', index: 1, questionNumber: '1', questionType: 'short_answer', stem: '红笔题干', options: [], studentAnswer: { status: 'present', text: '错' }, redInk, unclearSegments: [], confirmationStatus: 'pending_confirmation', needsClarification: false }] } } }, 'storage');
    await send('content.confirmIntakeQuestions', 'red-q', { confirmedByLearner: true, materialId: redMaterialId, expectedMaterialRev: 1, purpose: 'storage', items: [{ draftId: 'red-1', title: '红笔题', stem: '红笔题干' }] }, 'storage');
    const redQ = await intakeQuestionId(redMaterialId, 'red-1');
    await edge('red-link', { kind: 'targets_concept', scope: 'qp', from: { kind: 'question', sourceUse: use(redQ) }, to: { kind: 'concept', sourceUse: use(id('asset-node')) }, sourceUses: [use(redQ), use(id('asset-node'))] }, 'storage');

    const suite = { confirmedByLearner: true, materialId, expectedMaterialRev: 1, purpose: 'storage', linkConcepts: true,
      items: [{ draftId: 'suite', title: '组合题', stem: '已知质量不变', sharedMaterial: { text: '阅读列车运行记录' }, conceptTags: ['组合概念'],
        parts: [{ partId: 'b', label: '(1)', prompt: '求速度' }, { partId: 'a', label: '(2)', prompt: '求位移' }] }] };
    await send('content.confirmIntakeQuestions', 'suite', suite, 'storage');
    expect((await send('content.confirmIntakeQuestions', 'suite-retry', suite, 'storage')).wrote).toEqual([]);
    const partIds = await Promise.all(['b', 'a'].map(part => intakeQuestionId(materialId, 'suite', part)));
    const suiteNode = await intakeConceptId('组合概念');

    const student = { workbook: openWorkbook(db, activity!) } as never;
    const probe = createServer(); await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as {port: number}).port; await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    const server = serve(db, {} as never, {} as never, {} as never, student, port);
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
    const call = async (node: string, requestId: string, count?: number) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as {port: number}).port}/api/knowledge/graph/${node}/quick-paper`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId, ...(count === undefined ? {} : { count }) }),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    try {
      expect(await call('01KFS4AAA00000000000000099', 'unknown-node')).toMatchObject({ status: 404, body: { error: '找不到这个知识点。' } });
      expect(await call(id('empty'), 'empty-node')).toMatchObject({ status: 200, body: { kind: 'empty', suggestedAction: 'start_classroom', reason: '该知识点尚未收录可自测题，建议先开 10 分钟微课或拍入相关练习。' } });
      // 空结果白名单：绝不泄漏内部 selectionInput/questions/solutions；非法时长为 400。
      const emptyBody = (await call(id('empty'), 'empty-whitelist')).body;
      for (const key of ['selectionInput', 'questions', 'solutions']) expect(emptyBody[key]).toBeUndefined();
      const badDuration = await fetch(`http://127.0.0.1:${(server.address() as {port: number}).port}/api/knowledge/graph/${id('empty')}/quick-paper`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'bad-duration', durationMinutes: 500 }) });
      expect(badDuration.status).toBe(400);
      const combination = await call(suiteNode, 'suite-paper', 2);
      expect(combination).toMatchObject({ status: 201, body: { questionCount: 2, basis: partIds.map(questionRef => ({ questionRef })) } });
      const printUrl = `http://127.0.0.1:${port}/api/papers/${combination.body.paperId}/print`;
      const print = await fetch(printUrl);
      expect(print.status).toBe(200);
      expect(await print.json()).toMatchObject({ questions: ['(1) 求速度', '(2) 求位移'].map(prompt => ({ prompt,
        sharedMaterials: [{ pieces: [{ text: '阅读列车运行记录\n\n已知质量不变' }] }] })) });
      const parentId = await intakeQuestionId(materialId, 'suite');
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        tx.query('UPDATE facts SET retracted_rev=current_rev, changed_tick=$2 WHERE learner_id=$1 AND id=$3', [studioLearner, tick, parentId])));
      expect((await fetch(printUrl)).status).toBeGreaterThanOrEqual(400);
      expect(await call(suiteNode, 'suite-revoked', 2)).toMatchObject({ status: 200, body: { kind: 'empty' } });
      const first = await call(id('target'), 'prereq-request');
      expect(first).toMatchObject({ status: 201, body: { kind: 'paper', title: '目标 · 节点自测', questionCount: 1, href: `/papers/${first.body.paperId}` } });
      expect(first.body.basis).toMatchObject([{ scope: 'prerequisite', questionRef: id('pre-q') }]);
      expect((await fetch(`http://127.0.0.1:${(server.address() as {port: number}).port}/api/papers/${first.body.paperId}`)).status).toBe(200);
      expect(await call(id('target'), 'prereq-request')).toMatchObject({ status: 201, body: { paperId: first.body.paperId } });
      await send('content.withdrawKnowledgeEdge', 'withdraw-pre-target', { id: id('pre-target'), expectedRev: 1 });
      expect(await call(id('target'), 'prereq-request')).toMatchObject({ status: 409, body: { error: '原组题依据已撤回。' } });
      const inherited = await call(id('variant-target'), 'variant-request', 2);
      expect(inherited.body).toMatchObject({ kind: 'paper', questionCount: 2 });
      await db.tx({ learner: studioLearner }, async tx => tx.withLearnerWrite(tick =>
        tx.query('UPDATE facts SET retracted_rev=current_rev, changed_tick=$2 WHERE learner_id=$1 AND id=$3', [studioLearner, tick, id('variant-q')])));
      expect(await call(id('variant-target'), 'after-revoke')).toMatchObject({ status: 201, body: { kind: 'paper', questionCount: 1 } });
      const asset = await call(id('asset-node'), 'asset-request', 1);
      expect(asset).toMatchObject({ status: 201, body: { kind: 'paper', questionCount: 1, href: `/papers/${asset.body.paperId}` } });
      expect((await fetch(`http://127.0.0.1:${(server.address() as {port: number}).port}/api/papers/${asset.body.paperId}`)).status).toBe(200);
      const red = await call(id('asset-node'), 'red-request', 1);
      expect(red.body).toMatchObject({ kind: 'paper', questionCount: 1, reason: expect.stringContaining('红笔错题'), basis: [{ questionRef: redQ }] });
      expect(await call(id('variant-target'), 'empty-request', 0)).toMatchObject({ status: 400, body: { error: '抽题数量须为 1 到 5。' } });
      expect(await call(id('variant-target'), 'bad', 1).then(result => ({...result, body: {error: result.body.error}}))).toMatchObject({ status: 400, body: { error: '抽题请求标识无效。' } });
    } finally { server.close(); }
  }));

it.skipIf(!testDatabaseUrl)('closes quick-paper attempts into live graph mastery and keeps S11 fail-closed', { timeout: 30_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const [activity, capture, content] = await Promise.all(['activity', 'capture', 'content'].map(loadStudioTestModule));
    const python = createPythonDeriverHost();
    const workbook = openWorkbook(db, activity!);
    const transparency = openTransparency(db, { python, backtrace: () => async () => null });
    const handle = createCommandHandler(db, { modules: [activity!, capture!, content!], hooks: { async onFactsChanged() {} }, crossModuleWrites: intakeWriteTargets });
    const send = (type: string, key: string, input: Json, purpose = 'teaching') => handle({ learner: studioLearner, actor: 'learner', purpose, id: commandId(stableId('qp-mastery', key)), type, input });
    const id = (key: string) => factId(stableId('qp-mastery', key));
    const use = (factId: FactId, rev = 1) => ({ id: factId, rev, accessEpoch: '0' });
    try {
      await send('activity.saveWorkspaceEntry', 'note', { id: id('note'), entry: { kind: 'page', title: '证据', body: '概念依据', tags: [], links: [] }, basis: [] });
      await send('content.createKnowledgeEntity', 'concept', { id: id('concept'), purpose: 'teaching', entity: { kind: 'concept', canonicalName: '极限', aliases: [], merged_into: null }, resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [use(id('note'))] } });
      await send('content.saveQuestion', 'question', { id: id('question'), purpose: 'teaching', asset: { kind: 'question', title: '极限题', promptBlockId: 'p', blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: '1+1=?' } }], response_schema: [{ slotId: 'answer', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }], assessment_contract: [{ criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], maximum: 1, missingEvidence: 'insufficient-evidence', evaluator: { id: 'frozen-value-match', version: '1' }, parameters: { equivalentAnswers: [{ kind: 'text', value: '2' }] } }] } });
      await send('content.createKnowledgeEdge', 'edge', { id: id('edge'), purpose: 'teaching', edge: { kind: 'targets_concept', scope: 'qp', from: { kind: 'question', sourceUse: use(id('question')) }, to: { kind: 'concept', sourceUse: use(id('concept')) }, sourceUses: [use(id('question')), use(id('concept'))] } });
      const probe = createServer(); await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
      const port = (probe.address() as { port: number }).port; await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
      const server = serve(db, {} as never, {} as never, {} as never, { workbook, transparency } as never, port);
      await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
      const call = async (path: string, method = 'GET', input?: unknown) => {
        const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
        return { status: response.status, body: await response.json() as Record<string, unknown> };
      };
      try {
        const before = await call('/api/knowledge/graph');
        expect(before.body.nodes).toMatchObject([{ id: id('concept'), mastery: { status: 'unknown', retrievability: null, independentCount: 0 } }]);
        const issued = await call(`/api/knowledge/graph/${id('concept')}/quick-paper`, 'POST', { requestId: 'mastery-paper' });
        expect(issued).toMatchObject({ status: 201, body: { kind: 'paper', questionCount: 1 } });
        const paperId = String(issued.body.paperId);
        const sheet = await call(`/api/papers/${paperId}`);
        const itemId = String((sheet.body.questions as readonly Record<string, unknown>[])[0]!.id);
        const permit = await call(`/api/papers/${paperId}/presentation`, 'POST', { kind: 'question', paper: { id: paperId, rev: 1 }, items: [itemId], phase: 'permit' });
        await call(`/api/papers/${paperId}/presentation`, 'POST', { kind: 'question', paper: { id: paperId, rev: 1 }, items: [itemId], phase: 'displayed', permit: (permit.body as { permit: string }).permit });
        const submit = await call(`/api/papers/${paperId}/attempts`, 'POST', { requestId: 'mastery-attempt', answers: { [itemId]: '2' } });
        expect(submit.status).toBe(200);
        const attempt = (submit.body.attempts as readonly Record<string, unknown>[]).find(row => (row.answers as Record<string, unknown>)[itemId] === '2')!;
        const attemptId = String(attempt.id);
        const paperRev = Number((sheet.body.revision ?? sheet.body.rev ?? 1));
        const gradeId = stableId('qp-mastery-rubric', attemptId);
        await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
          const scope = JSON.stringify({ paperId, attemptId });
          const manifest = JSON.stringify({ version: 1, learner: studioLearner, purpose: 'storage', gatherTick: tick, inputs: [
            { kind: 'fact', id: attemptId, rev: 1, accessEpoch: '0', mode: 'pinned' },
            { kind: 'fact', id: paperId, rev: paperRev, accessEpoch: '0', mode: 'pinned' },
          ] });
          await tx.insert('derivations', { learner_id: studioLearner, id: gradeId, slot_type: 'activity.workbookRubricAssessment', slot_key: gradeId,
            deriver: 'workbook-rubric-assessment-v1', scope_keys: scope, lifecycle: 'effective', freshness: 'current', gather_tick: tick, effective_tick: tick,
            manifest, value: JSON.stringify({ paperId, attemptId, questionId: itemId, requestId: 'mastery-rubric', assessedAt: new Date().toISOString(),
              assessmentVersion: 'workbook-rubric-assessment-v1', rubricVersion: 'rubric-v1', rubric: '请独立完成并结合题目思路核对。', providerBaseUrl: 'fixture',
              verdict: 'correct', feedback: '正确', evidence: ['2'], trace: [] }) });
          await tx.insert('slot_state', { learner_id: studioLearner, slot_type: 'activity.workbookRubricAssessment', slot_key: gradeId,
            current_id: gradeId, last_id: gradeId, scope_keys: scope, changed_tick: tick });
        }));
        const after = await call('/api/knowledge/graph');
        expect(after.body.nodes).toMatchObject([{ id: id('concept'), mastery: { status: 'fading', retrievability: expect.any(Number), independentCount: 1 } }]);
        const hidden = await call(`/api/knowledge/graph/${id('concept')}/quick-paper`, 'POST', { requestId: 'hidden-paper' });
        const hiddenId = String(hidden.body.paperId);
        const hiddenSheet = await call(`/api/papers/${hiddenId}`);
        const hiddenItem = String((hiddenSheet.body.questions as readonly Record<string, unknown>[])[0]!.id);
        await call(`/api/papers/${hiddenId}/attempts`, 'POST', { requestId: 'hidden-attempt', answers: { [hiddenItem]: '2' } });
        const still = await call('/api/knowledge/graph');
        expect(still.body.nodes).toMatchObject([{ id: id('concept'), mastery: { independentCount: 1 } }]);
      } finally { server.close(); }
      const tampered = await send('activity.saveWorkbookPaper', 'tampered', { id: id('tampered'), data: { title: '篡改', materialId: null, savedAt: '2026-11-22T00:00:00.000Z', questions: [{ id: 'q1', kind: 'exact', prompt: '改过的题干', answers: ['2'], sourceQuestionRef: { id: id('question'), rev: 1 } }] } }, 'storage').catch(error => error);
      expect(String(tampered?.message ?? tampered)).toContain('引用的来源题目与冻结题项不一致');
    } finally { await python.close(); }
  }));
