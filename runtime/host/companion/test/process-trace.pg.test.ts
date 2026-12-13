import { expect } from 'vitest';
import { acknowledgeStartedWork, factId, readWork, relayPending, type WorkRef } from '@mangekyo/kernel/host-api';
import { runCodeSandbox } from '@mangekyo/executor-code-sandbox';
import { workbookAssessmentPurpose, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import {
  paperIssuance, paperIssuanceType, paperRunType, projectNewPaper,
} from '@mangekyo/module-capture/views/paper';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeNameId, knowledgeNameType, normalizeKnowledgeName } from '@mangekyo/module-content/views/knowledge-entity';
import { stableId, storageRead, studioHost, studioLearner } from '../../core/identity.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { openWorkbookAssessment, workbookAssessmentSlot } from '../../classroom-workbook/workbook-assessment.ts';
import { openMemoryNetwork } from '../../research/memory-network.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { displayPaperItems, mutateFactAccess, seedStudioFact, simpleQuestionAsset, studioPgTest } from './fixtures/studio-pg.ts';

const id = (key: string) => factId(stableId('man159', key));
const question = id('question'), concept = id('concept'), origin = id('origin'), target = id('target');
const slots = [{ slotId: 'code', schemaVersion: '1', fields: [{ path: '', kind: 'structured' }] }];
const criterion = {
  criterionId: 'result', inputs: [{ slotId: 'code', path: '' }], maximum: 1, missingEvidence: 'insufficient-evidence',
  evaluator: { id: 'code-test-suite', version: '1' },
  parameters: {
    language: 'python', templateCode: 'n = int(input())\ntotal = ①\nprint(total)',
    limits: { timeoutMs: 3000, memoryMb: 128, maxOutputBytes: 4096 },
    cases: [
      { caseId: 'public', input: '3', expectedOutput: '6', weight: 1 },
      { caseId: 'secret', input: '9', expectedOutput: '18', weight: 1, hidden: true },
    ],
  },
};
const prompt = '读入 n，输出两倍';
const source = { id: question, rev: 1 };
const paper = (paperId: string, conceptId: string) => ({
  title: '断点练习', materialId: null, savedAt: new Date().toISOString(),
  questions: [{
    id: 'q1', kind: 'bank', prompt, sourceQuestionRef: source, sourceAccessEpoch: '0',
    sourceBasis: [], verification: {}, sharedMaterials: [], conceptIds: [conceptId],
  }],
  assessmentRelease: { releaseRef: { id: paperId, rev: 1 }, items: [{
    itemId: 'q1', slots, criteria: [{ ...criterion, source: { kind: 'product-rubric', ref: source } }],
  }] },
});

studioPgTest('MAN-159 真实沙箱失败帧只在授权后入包，同概念自检、撤回和来源撤权共用同一见证', async db => {
  const modules = await loadStudioTestModules('activity', 'learner');
  const { send } = studioTestCommands(db, modules, 'man159-grant', 'storage');
  const network = openMemoryNetwork(db);
  const permissions = ['storage', 'teaching'];
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, question, assetType, {
      ...simpleQuestionAsset('倍数', prompt), response_schema: slots, assessment_contract: [criterion],
    }, permissions);
    for (const key of [concept, id('different')])
      await seedStudioFact(tx, tick, key, 'activity.workspaceEntry', {
        kind: 'concept', title: '倍数', body: '乘法', tags: [], links: [], basis: [],
      }, permissions);
    for (const key of [origin, target, id('unrelated')]) {
      const data = paper(key, key === id('unrelated') ? id('different') : concept);
      const grants = key === origin ? ['storage'] : permissions;
      await seedStudioFact(tx, tick, key, workbookPaperType, data, [...grants, workbookAssessmentPurpose]);
    }
  }));
  const assessment = openWorkbookAssessment(db, {
    runCodeSandbox: request => runCodeSandbox({ ...request, allowUnsafeProcessMode: true }),
  });
  const workbook = openWorkbook(db, modules[0], { assessment });
  await displayPaperItems(workbook, origin, 1, ['q1']);
  const answer = { kind: 'structured', value: { slotAnswers: { '①': 'n + 1' } } };
  const submission = await workbook.submit(origin, {
    requestId: 'man159-code', answers: { q1: JSON.stringify([{ slotId: 'code', path: '', value: answer }]) },
  });
  const attempt = submission.attempts[0]!;
  const work: WorkRef[] = [];
  await relayPending(db, async (_, intent) => {
    const started = await acknowledgeStartedWork(db, intent);
    if (started && (await readWork(db, started))?.slotType === workbookAssessmentSlot) work.push(started);
  });
  expect(work).toHaveLength(1);
  await assessment.execute(work[0]!);
  const graded = (await workbook.get(origin)).attempts[0]!;
  const result = graded.formalAssessment;
  if (!result || !('result' in result)) throw new Error('未取到判分');
  const outcome = result.result.outcomes[0]!;
  const sandbox = ('sandboxResult' in outcome ? outcome.sandboxResult : null) as {
    breakpointLine: number; minimalFailingCaseId: string; traceFrames: { caseId: string; line: number }[];
  };
  expect(sandbox.minimalFailingCaseId).toBe('public');
  const index = sandbox.traceFrames.filter(f => f.caseId === 'public').findIndex(f => f.line === sandbox.breakpointLine);
  expect(index).toBeGreaterThanOrEqual(0);
  const ref = {
    kind: 'code_trace_frame', id: attempt.id, rev: 2, itemId: 'q1', caseId: 'public', index, line: sandbox.breakpointLine,
  };
  const save = (requestId: string, processTrace: unknown = ref) => network.mutatePreference('declare', { requestId, processTrace });
  const change = (enabled: boolean, expectedRev: number) => send('activity.setWorkspaceTeaching', 'scope-' + expectedRev, {
    id: attempt.id, expectedRev, enabled,
  });
  await expect(save('man159-private', { ...ref, rev: 1 })).rejects.toMatchObject({ status: 409 });
  await change(true, 1);
  await expect(save('man159-private-paper')).rejects.toMatchObject({ status: 409 });
  await send('activity.setWorkspaceTeaching', 'grant-paper', { id: origin, expectedRev: 1, enabled: true });
  for (const patch of [{ rev: 1 }, { id: id('missing') }, { index: index + 1 }, { caseId: 'secret' }, { itemId: 'q2' }])
    await expect(save('man159-denied', { ...ref, ...patch })).rejects.toMatchObject({ status: 409 });
  await expect(network.mutatePreference('declare', {
    requestId: 'man159-forged', processTrace: ref, text: '伪造', research: true,
  })).rejects.toMatchObject({ status: 400 });
  const bundle = () => network.conceptTraces(concept);
  const checks = () => workbook.preSubmitPitfalls(target);
  expect(await bundle()).toEqual([]);
  const saved = await save('man159-first');
  expect(await save('man159-first')).toEqual(saved);
  const marker = await studioHost(db).snapshot(tx => studioHost(db).read(tx, 'storage').fact(saved.ref.id, { mode: 'following' }));
  expect(marker.purpose).toEqual(permissions);
  expect(JSON.stringify(marker.value)).not.toContain('public');
  expect(await bundle()).toEqual([expect.stringContaining('反例 public · 输入 3')]);
  expect(await checks()).toEqual([{
    text: expect.stringContaining('代码自检'), showBeforeAnswer: true, anchors: [{ itemId: 'q1', number: 1 }],
  }]);
  expect(await workbook.preSubmitPitfalls(origin)).toEqual([]);
  expect(await workbook.preSubmitPitfalls(id('unrelated'))).toEqual([]);
  expect(await workbook.preSubmitPitfalls(target, { maySend: fact => fact.ref.id !== attempt.id })).toEqual([]);
  const undo = { id: saved.ref.id, expectedRev: saved.ref.rev, requestId: 'man159-retract' };
  await expect(network.mutatePreference('retract', { ...undo, undo_token: id('fake') })).rejects.toMatchObject({ status: 409 });
  const removed = await network.mutatePreference('retract', { ...undo, undo_token: saved.undo_token });
  expect(removed.ref.rev).toBe(2);
  expect(await checks()).toEqual([]);
  expect(await bundle()).toEqual([]);
  await save('man159-second');
  expect(await checks()).toHaveLength(1);
  await change(false, 2);
  expect(await checks()).toEqual([]);
  expect(await bundle()).toEqual([]);
  await expect(save('man159-revoked', { ...ref, rev: 3 })).rejects.toMatchObject({ status: 409 });
});

studioPgTest('MAN-159 手写热区只从真实发卷、回收、原件和题位重建，D06 禁用后立即消失', async db => {
  const net = openMemoryNetwork(db), runId = id('run'), sourceId = id('return'), hash = 'a'.repeat(64);
  const permissions = ['storage', 'teaching'];
  const issue = paperIssuance({ source: { id: origin, rev: 1 }, epoch: '0', layout: { lines: 40, columns: 40, pdf: 'anchored-pdf-v1' } });
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, origin, workbookPaperType, {
      title: '草稿', savedAt: new Date().toISOString(), materialId: null,
      questions: [{ id: 'q1', kind: 'exact', prompt: '1+2', answers: ['3'] }],
    }, permissions);
  }));
  const { issuanceId, pageLayoutManifest } = await studioHost(db).snapshot(tx => projectNewPaper(storageRead(tx), issue));
  const [x, y] = pageLayoutManifest!.pages[0]!.slots[0]!.bbox;
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, issuanceId, paperIssuanceType, {
      ...issue, edition: 'anchored-print-content-v1', pdfSnapshot: pageLayoutManifest,
    }, ['storage']);
    await seedStudioFact(tx, tick, runId, paperRunType, {
      issuanceId, pages: [{ number: 1, original: 0, source: { id: sourceId, rev: 1 }, hash }],
    }, ['storage']);
    await seedStudioFact(tx, tick, sourceId, 'capture.source', {
      kind: 'paper-return', retentionPolicy: 'retained', occurredAt: null, recordedAt: null,
      originals: [{ blobRef: sourceId, mediaType: 'image/png', name: '卷.png', size: 5, sha256: hash }],
      unit: { kind: 'capture', title: '回收', blocks: [] },
      paperReturn: { issuanceId, page: 1, original: 0 },
      paperProcess: [{ page: 1, sha256: hash, width: 800, height: 1000, state: 'ready', questions: [] }],
      pdfReturn: { warped: false, strokeTrace: { version: 1, pages: [{
        page: 1, intervals: [{ kind: 'pause', start: 100, end: 3600 }], strokes: [{ ink: 'black', points: [{ x, y, t: 100 }] }],
      }] } },
    }, permissions);
  }));
  const ref = { kind: 'stroke_hotspot', id: sourceId, rev: 1, issuanceId, runId, index: 0 };
  const save = (processTrace: unknown) => net.mutatePreference('declare', { requestId: 'man159-ink', processTrace });
  for (const patch of [{ issuanceId: id('fake') }, { runId: id('fake') }, { index: 1 }, { rev: 2 }])
    await expect(save({ ...ref, ...patch })).rejects.toMatchObject({ status: 409 });
  await save(ref);
  expect(await net.conceptTraces()).toEqual([expect.stringContaining('停顿 3.5 秒')]);
  for (const purpose of [['storage'], ['learning'], ...['save_only', 'turn_only', 'ephemeral_24h'].map(p => [...permissions, p])]) {
    await mutateFactAccess(db, sourceId, { purpose });
    await expect(save(ref)).rejects.toMatchObject({ status: 409 });
    expect(await net.conceptTraces()).toEqual([]);
  }
  await mutateFactAccess(db, sourceId, { purpose: permissions, bumpEpoch: true });
  expect(await net.conceptTraces()).toEqual([]);
});

studioPgTest('MAN-159 改稿只收真实批注与相邻稿次，HTTP 声明和撤回同步概念包', async db => {
  const server = await startStudioHttp(db, {});
  try {
    const api = studioJsonApi<{
      project: { revisionPairs: { ref: Record<string, unknown>; summary: string }[] };
      ref: { id: string; rev: number }; undo_token: string;
    }>(server.origin);
    const project = (op: string, args: Record<string, unknown>) =>
      api('POST', '/api/studio-critique/projects', { op, id: id('essay'), ...args });
    await project('create', { title: '实验误差', goal: '说明原因' });
    await project('lock_spine', { thesis: '测量偏差', structureNodes: ['现象', '原因'] });
    await project('draft', { body: '有误差。' });
    await project('critique', { layer: 'macro', annotations: [{
      id: 'note', layer: 'macro', quote: '有误差。', observation: '原因', promptQuestion: '为何？',
    }] });
    const updated = await project('draft', { body: '摩擦导致了系统误差。' });
    const pair = updated.body.project.revisionPairs[0]!;
    expect(pair.summary).toBe('原句「有误差。」→ 改后「摩擦导致了系统误差。」');
    const save = (processTrace: unknown) => api('POST', '/api/memory/preferences', { requestId: 'man159-essay', processTrace });
    expect((await save({ ...pair.ref, noteId: 'fake' })).status).toBe(409);
    expect((await save({ ...pair.ref, rev: 3 })).status).toBe(409);
    const { ref, undo_token } = (await save(pair.ref)).body;
    const bundle = async () => (await api('GET', '/api/memory/process-traces')).body;
    expect(await bundle()).toEqual([pair.summary]);
    await project('draft', { body: '第三稿。' });
    expect(await bundle()).toEqual([pair.summary]);
    const essayConcept = id('essay-concept');
    const nameId = await knowledgeNameId('concept', '实验误差');
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, essayConcept, assetType, {
        kind: 'concept', title: '实验误差', blocks: [], aliases: [], merged_into: null,
      }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, nameId, knowledgeNameType, {
        kind: 'concept', normalized: normalizeKnowledgeName('实验误差'), entityId: essayConcept,
      }, ['storage', 'teaching']);
    }));
    const linkedBundle = async () => (await api('GET', `/api/memory/process-traces/${essayConcept}`)).body;
    expect(await bundle()).toEqual([]);
    expect(await linkedBundle()).toEqual([pair.summary]);
    await api('POST', '/api/memory/preferences/' + ref.id, {
      requestId: 'undo-man159-essay', action: 'retract', expectedRev: ref.rev, undo_token,
    });
    expect(await bundle()).toEqual([]);
    expect(await linkedBundle()).toEqual([]);
  } finally {
    await server.close();
  }
});
