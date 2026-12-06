import { openLearningTools } from '../learning-tools.ts';
import { openWorkspaceTools } from '../workspace-agent.ts';
import { createLearningTurnAdapter as createLearningTurn } from '../../../../executors/teaching/learning-tools.ts';
import { expect, vi } from 'vitest';
import { defaultReadArtifactAssessmentWitness, sentenceBreakGoldKey } from '../../classroom-workbook/artifact-assessment.ts';
import { validateArtifact } from '../../../../surfaces/shared/presentation/index.ts';
import { createCommandReadContext } from '../../../../kernel/src/index.ts';
import { requestWork } from '../../../../kernel/src/work/index.ts';
import { factId, type Tick } from '../../../../kernel/src/declarations/ids.ts';
import { presentationTool } from '../../../../executors/teaching/workspace-tools.ts';
import { builtInStudyMethodTemplateById, instantiateStudyMethodPlan, parseStudyMethodPlanInstance, parseStudyMethodTemplate } from '../../../../modules/content/views/study-method-template.ts';
import { summarizeRetentionReplay } from '../../../../modules/learner/retention-replay.ts';
import { listSatisfiedShadowComparisonKeys, readShadowCalibrationPkFromKeys } from '../../research/shadow-pk.ts';
import { workbookAttemptType, workbookGradingVersion, workbookPaperType } from '../../../../modules/activity/views/workbook-values.ts';
import { calcOutputDigest, freezeCalcBindingsForMount } from '../../classroom-workbook/presentation-store.ts';
import { enrichMountArgsWithCalcBindings, persistTurnCalcArtifacts } from '../../classroom-workbook/calc-artifacts.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openClassrooms } from '../../classroom-workbook/classroom.ts';
import { mountArtifact, turnArtifacts } from '../../classroom-workbook/presentation-store.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { retentionComparisonWork } from '../../research/retention-comparison.ts';
import { w5RoutePack } from '../../classroom-workbook/routes.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { loadStudioTestModules } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact as seedFact, seedStudioTurn, studioPgTest } from './fixtures/studio-pg.ts';

const step = (n: number, kind: string, blocksSpoiler = false) => ({ stepId: `s${n}`, kind, title: `第${n}步`, promptHint: `提示${n}`, observationRequired: true, blocksSpoiler });
const templatePayload = (overrides: Record<string, unknown> = {}) => ({ templateId: 'w5_custom_method', version: 1, name: '预测独立检验', goal: '先独立预测再核验', disciplineTags: ['数学'], steps: [step(1, 'predict'), step(2, 'independent_check', true)], observationRequirements: ['作答结果'], author: 'learner', ...overrides });

async function startW5Server(db: Parameters<typeof w5RoutePack>[0], deps?: Parameters<typeof w5RoutePack>[1]) {
  const [companion, activity] = await loadStudioTestModules('companion', 'activity');
  const carePause = openCarePause(db, companion), classrooms = openClassrooms(db, activity, createStudioCommandHooks());
  const { origin, close } = await startStudioHttp(db, { carePause, routePacks: [w5RoutePack(db, deps)] }, { sessions: { classrooms } });
  return { api: studioJsonApi<any>(origin), close };
}

studioPgTest('W5 host: study-method library, cross-template undo isolation, re-save after undo, post-erasure & classroom freeze', async db => {
    const { api, close } = await startW5Server(db);
    try {
      const initial = await api('GET', '/api/study-method-templates');
      expect(initial.status).toBe(200);
      expect(initial.body.templates.map((t: any) => t.templateId).sort()).toEqual(Object.keys(builtInStudyMethodTemplateById).sort());
      const violation = await api('POST', '/api/study-method-templates', templatePayload({ steps: [step(1, 'teach_companion'), step(2, 'reflection_summary')] }));
      expect([violation.status, violation.body?.code]).toEqual([400, 'study_method_invariant']);

      await db.tx({ learner: studioLearner }, (tx: any) => tx.withLearnerWrite((tick: any) =>
        tx.insert('erasure_requests', { learner_id: studioLearner, request_id: 'er-1', root_id: stableId('er', 'r1'), expected_rev: 1, generation: tick })));
      const staleWm = await api('POST', '/api/study-method-templates', { ...templatePayload(), deletionWatermark: '0' });
      expect([staleWm.status, staleWm.body?.code]).toEqual([409, 'deletion_watermark_stale']);

      const barePayload = templatePayload({ undoToken: 'undo:method-template:w5_custom_method:v1' }), saved = await api('POST', '/api/study-method-templates', barePayload);
      expect([saved.status, saved.body.undoToken]).toEqual([200, 'undo:method-template:w5_custom_method:v1']);
      expect((await api('POST', '/api/study-method-templates', templatePayload({ templateId: 'w5_peer_method', name: '同伴独立模板' }))).status).toBe(200);
      expect((await api('POST', '/api/study-method-templates', barePayload)).status).toBe(200);
      expect((await api('POST', '/api/study-method-templates', templatePayload({ name: '另一内容' }))).status).toBe(409);
      expect((await api('POST', '/api/study-method-templates', templatePayload({ version: 3, replacesVersion: 2, name: '链错误' }))).status).toBe(409);

      const turn = stableId('g4', 'save-method'), confirmation = '请保存修订后的预测独立检验第二版';
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedFact(tx, tick, turn, 'activity.studyTurn', { sessionId: turn, parentId: null, caseId: 'companion', answer: confirmation, model: 'm', baseUrl: 'http://x' })));
      const tools = openLearningTools({ db, turn, manageBeliefs: false, methodTemplates: true, workspace: openWorkspaceTools({ db, turn, prior: [], maySend: () => true, authorize: async () => {}, track: () => {} }), maySend: () => true, authorize: async () => {}, authorizeRemote: async () => true, track: () => {}, trackRetention: () => {}, readContext: async () => undefined, onDelivered: () => {}, saveBelief: async () => '' });
      const learning = createLearningTurn(tools, 'm');
      const found = await learning.registry.findTools('save_method_template');
      expect(found.matchedNames).toEqual(['save_method_template']);
      const args = { ...templatePayload({ version: 2, replacesVersion: 1, name: '预测独立检验第二版' }), confirmedExcerpt: confirmation };
      const invoke = async (stepIndex: number, confirmedExcerpt: string) => JSON.parse((await learning.execute('save_method_template', { ...args, confirmedExcerpt }, stepIndex, Promise.resolve()))!.content);
      expect(await invoke(1, '模型杜撰的确认')).toMatchObject({ ok: false, code: 'invalid_args' });
      const toolResult = await invoke(2, confirmation);
      expect(toolResult).toMatchObject({ ok: true, data: { template: { author: 'co_created', version: 2, replacesVersion: 1 } } });
      expect(await invoke(2, confirmation)).toEqual(toolResult);
      const v2 = { body: toolResult.data };
      expect((await api('GET', '/api/study-method-templates')).body.templates).toContainEqual(v2.body.template);
      expect(v2.body.undoToken).toBe('undo:method-template:w5_custom_method:v2:from-v1');

      const sessionId = stableId('w5c', 's1'), classroomId = factId(stableId('classroom', sessionId));
      const frozenPlan = instantiateStudyMethodPlan(parseStudyMethodTemplate(saved.body.template), { instanceId: 'w5-plan-1', instantiatedAtIso: '2026-01-01T00:00:00.000Z' });
      expect(() => parseStudyMethodPlanInstance({ ...frozenPlan, steps: [{ ...step(1, 'teach_companion'), stepIndex: 0, status: 'pending' }] })).toThrow();
      await db.tx({ learner: studioLearner }, (tx: any) => tx.withLearnerWrite(async (tick: any) => {
        await seedStudioTurn(tx, tick, sessionId, stableId('w5c', 'fb1'), { sessionId, parentId: null, answer: 'x', classroom: { mode: 'start', evidence: [] } }, { classroomPlan: ['第一步：先独立预测'] });
        await seedFact(tx, tick, classroomId, 'activity.classroom', { topic: '函数单调性', minutes: 20, sessionId, status: 'active', steps: [], plans: [], lastTurnId: sessionId, studyMethodPlan: frozenPlan, pending: { turnId: sessionId, kind: 'start' } });
      }));
      expect((await api('GET', `/api/classrooms/${classroomId}`)).body.studyMethodPlan).toEqual(frozenPlan);

      const undoV2 = await api('POST', '/api/study-method-templates/undo', { undoToken: v2.body.undoToken });
      expect(undoV2).toMatchObject({ status: 200, body: { status: 'undone', templateId: 'w5_custom_method', restoredVersion: 1 } });
      expect((await api('POST', '/api/study-method-templates/undo', { undoToken: v2.body.undoToken })).status).toBe(409);

      const v2Again = await api('POST', '/api/study-method-templates', templatePayload({ version: 2, replacesVersion: 1, name: '撤销后重写第二版' }));
      expect(v2Again.status).toBe(200);
      expect((await api('POST', '/api/study-method-templates/undo', { undoToken: v2Again.body.undoToken })).status).toBe(200);

      const undoV1 = await api('POST', '/api/study-method-templates/undo', { undoToken: saved.body.undoToken });
      expect(undoV1).toMatchObject({ status: 200, body: { status: 'undone', restoredVersion: null } });
      const afterUndo = await api('GET', '/api/study-method-templates');
      expect(afterUndo.body.templates.some((t: any) => t.templateId === 'w5_custom_method')).toBe(false);
      expect(afterUndo.body.templates.some((t: any) => t.templateId === 'w5_peer_method' && t.version === 1)).toBe(true);

      expect((await api('POST', '/api/study-method-templates', { ...templatePayload({ name: '撤销后重建第一版' }), requestId: 'flat-recreate-001' })).status).toBe(200);
      expect((await api('POST', '/api/study-method-templates', { ...templatePayload({ name: '坏水位' }), deletionWatermark: 0 })).status).toBe(400);
      expect((await api('GET', '/api/study-method-templates')).body.templates.some((t: any) => t.templateId === 'w5_custom_method')).toBe(true);
      expect((await api('POST', '/api/study-method-templates/undo', { undoToken: 'undo:method-template:predict_counterexample_check:v1' })).status).toBe(409);
      expect((await api('POST', '/api/study-method-templates/undo', { undoToken: 'undo:method-template:no_such_template:v9' })).status).toBe(404);
      expect((await api('GET', `/api/classrooms/${classroomId}`)).body.studyMethodPlan).toEqual(frozenPlan);
      expect((await api('POST', '/api/classrooms', { topic: '测试', minutes: 10, requestId: 'w5-classroom-ref-1', studyMethodTemplateId: 'no_such_template', studyMethodTemplateVersion: 1 })).status).toBe(404);
      expect((await api('POST', '/api/classrooms', { topic: '测试', minutes: 10, requestId: 'w5-classroom-ref-2', studyMethodTemplateId: 'w5_custom_method' })).status).toBe(400);
    } finally { await close(); }
}, { timeout: 120_000 });

studioPgTest('W5 host: calc bindings enforce teaching purpose, deduplicate shared sources, replay after revoke, and never leak narrowed hashes', async db => {
    expect((presentationTool({}, '').function.parameters.properties as Record<string, unknown>).calcBindings).toBeTruthy();
    expect(await calcOutputDigest({ media: 'series_json', points: [1, 2], note: undefined })).toBe(await calcOutputDigest({ media: 'series_json', points: [1, 2] }));
    const sourceId = factId(stableId('w5calc', 'source')), calcData = { media: 'series_json', points: [1, 2, 3] }, digest = await calcOutputDigest(calcData);
    await db.tx({ learner: studioLearner }, (tx: any) => tx.withLearnerWrite((tick: any) => seedFact(tx, tick, sourceId, 'content.calcOutput', calcData, ['teaching', 'storage'])));
    const view: Parameters<typeof freezeCalcBindingsForMount>[1] = { version: 1, id: 'v1', revision: 'r1', title: '图', fallback: '图 @calc_speed 和 @calc_copy。', sections: [{ id: 's1', title: '段', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: '曲线 @calc_speed 与 @calc_copy。' }] }] };
    const binding = (overrides: Record<string, unknown> = {}) => ({ handle: '@calc_speed', artifactId: sourceId, artifactRev: 1, outputSha256: digest, producer: 'python_calculation_sandbox', mediaKind: 'series_json', frozenAtIso: '2026-01-01T00:00:00.000Z', ...overrides });
    const dualBindings = [binding(), binding({ handle: '@calc_copy' })];
    await expect(db.snapshot({ learner: studioLearner }, tx => freezeCalcBindingsForMount(createCommandReadContext(tx, 'teaching'), view, [binding({ seriesSummary: { pointCount: 3, answer: '42' } }), binding({ handle: '@calc_copy' })]))).rejects.toMatchObject({ name: 'CalcArtifactSpoilerError' });

    const t1 = stableId('w5calc', 't1');
    await db.tx({ learner: studioLearner }, (tx: any) => tx.withLearnerWrite((tick: any) => seedStudioTurn(tx, tick, t1, stableId('w5calc', 'fb'), { sessionId: t1, parentId: null, answer: 'x' }, {})));
    const check = (async () => {}) as any, authorize = async () => ({ version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: '1', inputs: [] }) as any, args = { view, calcBindings: dualBindings };
    expect(await mountArtifact(db, t1, 1, { ...args, calcBindings: [] }, authorize)).toMatchObject({ code: 'invalid_args' });
    const fit = { ...view, title: '实验数据拟合', fallback: '测量结果', sections: [
      { id: 's1', title: '结果', layout: 'stack', nodes: [{ kind: 'text', id: 'n1', text: '描点图' }] },
    ] };
    expect(await mountArtifact(db, t1, 2, { view: fit }, authorize)).toMatchObject({ code: 'invalid_args' });
    expect(await mountArtifact(db, t1, 2, { ...args, predictionPrompt: 'NE555 输出什么电平？' }, authorize))
      .toMatchObject({ code: 'invalid_args' });
    const [series] = await persistTurnCalcArtifacts(db, t1, 1, [{ name: 'fit.json', value: '[1, 2, 3]' }]);
    const calculated = enrichMountArgsWithCalcBindings({ view: { ...fit, fallback: series!.handle } }, new Map([[series!.handle, series!]]));
    expect(await mountArtifact(db, t1, 2, calculated, authorize)).toMatchObject({ state: 'done' });
    const mounted = await mountArtifact(db, t1, 3, args, authorize);
    expect(mounted).toMatchObject({ state: 'done' });
    const mountId = (mounted as any).mountId as string, read = () => db.snapshot({ learner: studioLearner }, (tx: any) => turnArtifacts(tx, t1, t1, check));
    expect((await read()).snapshots.find((row: any) => row.mountId === mountId)?.calcVerification).toMatchObject({ status: 'exact', preservedFrozen: true });

    const prompt = '哪里停顿？';
    const checked = validateArtifact({
      version: 1, id: 'work-passage', revision: 'passage-r1', title: '断句', fallback: prompt,
      sections: [{ id: 'passage', layout: 'stack', title: '原文', nodes: [
        { kind: 'selection', id: 'breaks', label: '断点', layout: 'passage', selected: [], tail: '而笑',
          items: ['有客', '至门', '主人', '问之'].map((label, i) => ({ id: `gap-${i}`, label })) },
        { kind: 'action', id: 'submit', label: '交卷', intent: 'submit', inputs: ['breaks'] },
      ] }],
    });
    if (!checked.ok) throw new Error(checked.error);
    const rules = { alternatives: [['gap-0','gap-1'], ['gap-1','gap-2']], maxBreaks: 3 };
    const publish = () => mountArtifact(db, t1, 4, { view: checked.view, predictionPrompt: prompt, sentenceBreaks: rules }, authorize, defaultReadArtifactAssessmentWitness);
    const key = sentenceBreakGoldKey(checked.view, prompt);
    try {
      vi.stubEnv('MANGEKYO_SENTENCE_BREAK_GOLD', '{}');
      expect(await publish()).toMatchObject({ code: 'invalid_args' });
      vi.stubEnv('MANGEKYO_SENTENCE_BREAK_GOLD', JSON.stringify({ [key]: { rules, partial: { ids: ['gap-1'], earned: 50 } } }));
      expect(await publish()).toMatchObject({ state: 'done' });
    } finally { vi.unstubAllEnvs(); }

    const v2Data = { media: 'series_json', points: [9, 9] }, v2Digest = await calcOutputDigest(v2Data);
    await db.tx({ learner: studioLearner }, (tx: any) => tx.withLearnerWrite(async (tick: any) => {
      await tx.query(`UPDATE facts SET current_rev=2, purpose=ARRAY['storage'], changed_tick=$2 WHERE learner_id=$1 AND id=$3`, [studioLearner, tick, sourceId]);
      await tx.insert('fact_revs', { learner_id: studioLearner, purpose: ['storage'], sticky: false, fact_id: sourceId, rev: 2, kind: 'value', author: 'learner', command_id: 'narrow', tick, data: JSON.stringify(v2Data) });
    }));
    const narrowedSnap = (await read()).snapshots.find((row: any) => row.mountId === mountId)!;
    expect(narrowedSnap.calcVerification).toMatchObject({ status: 'missing_keep_frozen', preservedFrozen: true });
    expect(JSON.stringify(narrowedSnap)).not.toContain(v2Digest);
    expect(await mountArtifact(db, t1, 3, args, authorize)).toMatchObject({ state: 'done', mountId });
    expect(await mountArtifact(db, t1, 3, { ...args, calcBindings: [binding({ outputSha256: v2Digest }), binding({ handle: '@calc_copy', outputSha256: v2Digest })] }, authorize)).toMatchObject({ code: 'invalid_args' });
}, { timeout: 120_000 });

studioPgTest('shadow comparison avoids pending starvation and W5 exam-pacing sends authorized CanonicalEvidenceSliceV1', async db => {
    const pEstimate = (probability: number) => ({ kind: 'probabilistic' as const, probability, interval: [probability, probability] as const, uncertainty: 0, effectiveEvidence: 5, bucket: { kcId: 'kc1', representation: 'r', context: 'c', method: 'm' }, basis: null });
    const replayCases = Array.from({ length: 20 }, (_, index) => ({ forecastId: `f${index}`, exposure: 'independent' as const, observed: 'correct' as const, recorded: { method: { id: 'recorded-method', version: '1' }, estimate: pEstimate(0.35), status: 'matched' as const }, shadow: { estimate: pEstimate(0.95), status: 'matched' as const }, baseline: { probability: 0.5 } }));
    const summary = summarizeRetentionReplay(replayCases), key = stableId('w5shadow', 'cmp');
    const readShadowComparison = async () => readShadowCalibrationPkFromKeys(await studioHost(db).snapshot(tx => listSatisfiedShadowComparisonKeys(tx, retentionComparisonWork)), async slotKey => slotKey === key ? { state: 'complete', value: summary } : { state: 'missing' });
    const derivedInputs: unknown[] = [], pythonHost = { derive: async (deriver: string, input: unknown) => (derivedInputs.push({ deriver, input }), { kind: 'ok', outcome: { kind: 'value', value: { method_version: 'plan/exam-pacing@1', attempts: [], strategy: { kind: 'unknown', reason: 'insufficient-comparable-attempts' } } } }) };
    const { api, close } = await startW5Server(db, { pythonHost });
    try {
      expect(await readShadowComparison()).toMatchObject({ verdict: 'insufficient_sample', memoryLayerBoundary: 'read_only_proposal' });
      await db.tx({ learner: studioLearner }, (tx: any) => tx.withLearnerWrite(async (tick: any) => {
        await tx.insert('slot_state', { learner_id: studioLearner, slot_type: retentionComparisonWork, slot_key: key, scope_keys: '{}', changed_tick: 1 });
        await requestWork(tx, '1' as Tick, { slotType: retentionComparisonWork, slotKey: key, deriver: 'learner/retention-comparison@1' });
        await tx.query(`UPDATE work SET state='satisfied' WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`, [studioLearner, retentionComparisonWork, key]);
        for (let i = 0; i < 10; i += 1) {
          const pk = stableId('w5shadow', `pend${i}`);
          await tx.insert('slot_state', { learner_id: studioLearner, slot_type: retentionComparisonWork, slot_key: pk, scope_keys: '{}', changed_tick: tick });
          await requestWork(tx, tick, { slotType: retentionComparisonWork, slotKey: pk, deriver: 'learner/retention-comparison@1' });
        }
      }));
      const withData = await readShadowComparison();
      expect(withData).toMatchObject({ memoryLayerBoundary: 'read_only_proposal', shadow: { eligible: 20 } });
      expect(withData.verdict).not.toBe('insufficient_sample');
      expect((await api('GET', '/api/papers/exam-pacing')).body).toMatchObject({ status: 'unknown', methodVersion: 'plan/exam-pacing@1' });

      const p1 = factId(stableId('w5pace', 'paper1')), pRevokedMat = factId(stableId('w5pace', 'paperMat')), revokedMat = factId(stableId('w5pace', 'revokedMat'));
      const paperDoc = { title: '节奏测试卷', materialId: null, savedAt: '2026-01-01T00:00:00.000Z', questions: [{ id: 'q1', kind: 'numeric', prompt: '1+1=?', answer: 2, tolerance: 0, unit: null, explanation: null }] }, revokedMatPaper = { ...paperDoc, materialId: revokedMat };
      const attempt1 = factId(stableId('w5pace', 'a1')), attempt0 = factId(stableId('w5pace', 'a0')), attempt2 = factId(stableId('w5pace', 'a2')), attemptRevMat = factId(stableId('w5pace', 'aMat'));
      await db.tx({ learner: studioLearner }, (tx: any) => tx.withLearnerWrite(async (tick: any) => {
        await seedFact(tx, tick, p1, workbookPaperType, paperDoc, ['storage', 'teaching']);
        await seedFact(tx, tick, revokedMat, 'capture.source', { kind: 'upload', title: 'm' }, ['storage', 'teaching']);
        await seedFact(tx, tick, pRevokedMat, workbookPaperType, revokedMatPaper, ['storage', 'teaching']);
        const baseAttempt = { requestId: 'request-001', paperId: p1, paperRev: 1, gradingVersion: workbookGradingVersion, answers: { q1: 2 }, feedback: [{ questionId: 'q1', result: 'correct', answer: 2, expected: { kind: 'numeric', value: 2, tolerance: 0, unit: null }, explanation: null }], paper: paperDoc };
        for (const [aid, extra] of [
          [attempt1, { effectiveDurationMs: 12000, submittedAt: '2026-01-01T00:00:00.000Z', pacing: { version: 1, items: [{ questionId: 'q1', effectiveDurationMs: 5000, skipped: false, returned: false }] } }],
          [attempt0, { requestId: 'request-000', effectiveDurationMs: 0, submittedAt: '2026-01-02T00:00:00.000Z' }],
          [attempt2, { requestId: 'request-002', effectiveDurationMs: 9000, submittedAt: '2026-01-03T00:00:00.000Z' }],
          [attemptRevMat, { requestId: 'request-003', paperId: pRevokedMat, paper: revokedMatPaper, effectiveDurationMs: 7000, submittedAt: '2026-01-04T00:00:00.000Z' }],
        ] as const) await seedFact(tx, tick, aid, workbookAttemptType, { ...baseAttempt, ...extra }, ['storage', 'teaching']);
      }));
      await mutateFactAccess(db, [revokedMat, attempt2], { retract: true });

      expect((await api('GET', '/api/papers/exam-pacing')).status).toBe(200);
      const lastInput = derivedInputs.at(-1) as any;
      expect(lastInput?.deriver).toBe('plan/exam-pacing@1');
      expect(lastInput?.input).toMatchObject({ clock_watermark: expect.stringMatching(/^\d+$/), as_of_at: expect.stringMatching(/Z$/), constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [] });
      const pacingEvents = lastInput.input.events.filter((e: any) => e.exam_pacing);
      expect(pacingEvents.map((e: any) => e.ref).sort()).toEqual([attempt0, attempt1].sort());
      expect(pacingEvents.find((e: any) => e.ref === attempt1)).toMatchObject({ effective_duration_ms: 12000, exam_pacing: { paper_key: JSON.stringify([p1, 1]) } });
      expect(pacingEvents.find((e: any) => e.ref === attempt0)?.effective_duration_ms).toBeUndefined();
      expect(lastInput.input.events.some((e: any) => e.exam_pacing_item?.item_id === 'q1')).toBe(true);
      expect((await api('GET', '/api/papers/exam-pacing?paperId=not-a-ulid')).status).toBe(400);
    } finally { await close(); }
}, { timeout: 120_000 });
