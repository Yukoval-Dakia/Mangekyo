import { assessWithAgent } from '../../executors/teaching/assessment-agent.ts';
import { openWorkbookAppealHost } from '../../modules/companion/workbook-appeal-host.ts';
import { readFactCollection } from '../../kernel/src/commands/fact-collection.ts';
import { commandId, factId, mapKernelError, type CommandHooks, type Db, type ReadTransaction } from '../../kernel/src/index.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { assertDeletionWatermark } from '../../kernel/src/lifecycle.ts';
import { gatherExamPacingSlice, verifyExamPacingSlice, type ExamPacingSliceDeps } from '../../modules/activity/exam-pacing-slice.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { studyRecord, studyRecordType } from '../../modules/activity/values.ts';
import {
  classifyStudyMethodHostError, loadStudyMethodLibrary, saveStudyMethodTemplate, studyMethodTemplateOwnerId,
  undoStudyMethodTemplate,
} from '../../modules/companion/study-method-host.ts';
import { evaluateSensoryAnchor } from '../../modules/learner/sensory-anchor-evaluators.ts';
import { collectPersonalMistakeDrillSources } from '../../modules/learner/record-flow.ts';
import { listSatisfiedShadowComparisonKeys, readShadowCalibrationPkFromKeys } from '../../modules/learner/shadow-pk-host.ts';
import { runExamPacingHostReview, type ExamPacingDeriver } from '../../modules/plan/exam-pacing-host.ts';
import {
  buildMicroDrillStudyRecord, evaluateMicroDrillSubmission, listMicroDrillCatalog, microDrillDayFor,
  MicroDrillInputError, parseMicroDrillStudyRecord, summarizeMicroDrillProgress, type MicroDrillProgressRecord,
} from '../../modules/plan/micro-drill-host.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { confirmedEndpointCall, resolveAuthorizedProvider, type RoutePack } from './endpoint-kit.ts';
import { sameActiveProvider } from './harness.ts';
import { purpose, stableId, studioHost, studioLearner, studioModule, ulidExact } from './identity.ts';
import { createNotionReader, notionReadScope, NotionReadUnconfirmed, type CheckNotionRead } from './notion.ts';
import { loadRecordFlowSnapshot } from './record-flow.ts';
import { retentionComparisonWork } from './retention-comparison.ts';
import { isPracticeWorkbook } from './sealed-practice.ts';
import { clientRequest, RequestError } from './sessions.ts';
import { readWorkbookAssessment } from './workbook-assessment.ts';
import { runEffect } from '../../kernel/src/work/index.ts';
export function w5RoutePack(
  db: Db,
  deps: {
    readonly pythonHost?: { derive: ExamPacingDeriver };
    readonly retentionComparison: { get: (key: string) => Promise<{ state: string; value?: unknown }> };
    readonly assessmentSlotType: string;
    readonly activity?: LoadedModule;
    readonly hooks?: CommandHooks;
  },
): RoutePack {
  const host = studioHost(db), owner = studyMethodTemplateOwnerId;
  const recordHandler = deps.activity ? host.boundHandler([deps.activity], deps.hooks ?? createStudioCommandHooks()) : null;
  const translateError = (error: unknown): never => {
    if (error instanceof NotionReadUnconfirmed) throw new RequestError(503, '暂时无法核对 Notion 来源，请稍后重试。');
    const mapped = classifyStudyMethodHostError(error);
    if (mapped) throw new RequestError(mapped.status, mapped.message, mapped.code);
    throw error;
  };
  const readOnly = <T>(run: (tx: ReadTransaction, check: CheckNotionRead) => Promise<T>) =>
    notionReadScope(db, studioLearner, { readOnly: true }).read(run).catch(translateError);
  const lockedWrite = <T>(raw: Record<string, unknown>, req: { headers?: Record<string, unknown> },
    run: (tx: never, body: Record<string, unknown>) => Promise<T>) => {
    const { deletionWatermark, ...body } = raw;
    if (deletionWatermark !== undefined && typeof deletionWatermark !== 'string')
      throw new RequestError(400, '删除水位格式无效。');
    const wm = typeof req.headers?.['x-deletion-watermark'] === 'string' ? req.headers['x-deletion-watermark']
      : deletionWatermark;
    return host.lockedTx(async tx => {
      if (wm !== undefined) await assertDeletionWatermark(tx, wm);
      return run(tx as never, body);
    }).catch(translateError);
  };
  const pacingDeps = (tx: ReadTransaction, check: CheckNotionRead): ExamPacingSliceDeps => ({
    read: createNotionReader(tx, { purpose: storagePurpose, check, remoteOnly: true }),
    isPracticeWorkbook,
    readFormal: (inner, release, ref, epochs) =>
      readWorkbookAssessment(inner, release, ref, { ...epochs, purpose: storagePurpose }),
  });
  const reviews = openWorkbookAppealHost({
    host, checkWatermark: assertDeletionWatermark,
    command: async (tx, bindCommandRead, input) => host.boundHandler([await studioModule('learner')], deps.hooks ?? createStudioCommandHooks(), tx, { bindCommandRead })(input),
    readFormal: readWorkbookAssessment, fail: (status, message) => { throw new RequestError(status, message); },
    async evaluate({ id, rev, input, openTeaching, local }) {
      const route = await resolveAuthorizedProvider({ task: 'assessment', background: true });
      if (!route) return { pending: '尚无可用且获准的评阅模型，申诉待复核。' };
      if (local) return local;
      const basis = await host.snapshot(tx => openTeaching(tx, route.maySend));
      if ('pending' in basis) return basis;
      const authorize = async (tx: ReadTransaction) => {
        await basis.verify(tx);
        const live = await resolveAuthorizedProvider({ task: 'assessment', background: true });
        if (!live || live.workspaceRevision !== route.workspaceRevision || !sameActiveProvider(live.provider, route.provider) || live.provider.apiKey !== route.provider.apiKey) throw new RequestError(409, '评阅模型或授权已变化，申诉待复核。');
      };
      const result = await assessWithAgent(input, { provider: route.provider, async runEffect(step, invoke) {
        const effect = await runEffect(db, { learner: studioLearner, ownerKind: 'session', ownerId: id,
          stepKey: `${rev}:${route.workspaceRevision}:${step.index}`, label: 'workbook-grade-appeal', input: { ...step } },
        (effectId, check) => invoke(effectId, async send => {
          const value = await confirmedEndpointCall(db, check, basis.facts, route.maySend, send, {}, studioLearner, 'teaching', authorize);
          if (value === undefined) throw new RequestError(502, '评阅模型未返回结果。');
          return value;
        }), authorize, { manifest: basis.manifest });
        if (effect.kind !== 'done' || typeof effect.result !== 'string') throw new RequestError(503, '复核回执待核对。');
        return effect.result;
      } }).catch(error => ({ pending: error instanceof RequestError ? error.message : '本次未取得可核对的模型评阅，申诉待复核。' }));
      return 'pending' in result ? result : { ...result, model: result.reportedModel ?? route.provider.model, verify: basis.verify, basis: basis.manifest };
    },
  });
  return kit => {
    const path = '/api/papers/:ulid/attempts/:ulid';
    kit.get(path + '/review-actions', ([p, a]) => reviews.get(p!, a!));
    kit.offline(path + '/self-evaluations', (raw, wm, [p, a]) => reviews.write(p!, a!, raw, clientRequest(raw.requestId), wm, 'self'));
    kit.offline(path + '/appeals', (raw, wm, [p, a]) => reviews.write(p!, a!, raw, clientRequest(raw.requestId), wm, 'appeal'));
    kit.offline(path + '/appeals/:item/reevaluate', (_, wm, [p, a, item]) => reviews.reevaluate(p!, a!, item!, wm));
    kit.get('/api/study-method-templates', () => readOnly(async tx =>
      ({ templates: (await loadStudyMethodLibrary(tx, owner)).templates })));

    kit.post('/api/study-method-templates', (raw, _p, req) =>
      lockedWrite(raw, req, (tx, body) => saveStudyMethodTemplate(tx, owner, body)));

    kit.post('/api/study-method-templates/undo', (raw, _p, req) =>
      lockedWrite(raw, req, (tx, body) => undoStudyMethodTemplate(tx, owner, body)));

    kit.get('/api/retention/shadow-pk', async () => {
      const keys = await host.snapshot(tx => listSatisfiedShadowComparisonKeys(tx, retentionComparisonWork));
      return readShadowCalibrationPkFromKeys(keys, key => deps.retentionComparison.get(key));
    });

    kit.get('/api/papers/exam-pacing', (_params, url) => {
      const rawPaper = url.searchParams.get('paperId');
      if (rawPaper !== null && rawPaper !== '' && !ulidExact.test(rawPaper))
        throw new RequestError(400, '试卷标识无效。');
      const paperId = rawPaper === null || rawPaper === '' ? undefined : rawPaper;
      return runExamPacingHostReview({
        gather: () => readOnly((tx, check) => gatherExamPacingSlice(tx, pacingDeps(tx, check), paperId)),
        verify: gathered => readOnly((tx, check) => verifyExamPacingSlice(tx, pacingDeps(tx, check), gathered)),
        ...(deps.pythonHost === undefined ? {} : { derive: deps.pythonHost.derive }),
      });
    });

    kit.get('/api/activities/micro-drill/catalog', async (_params, url) => {
      const today = microDrillDayFor(new Date().toISOString(), url.searchParams.get('timeZone'));
      const records: MicroDrillProgressRecord[] = [];
      let personalSources: ReturnType<typeof collectPersonalMistakeDrillSources> = [];
      await host.snapshot(async tx => {
        for await (const fact of readFactCollection(tx, host.read(tx, purpose), [studyRecordType])) {
          try {
            const parsed = parseMicroDrillStudyRecord(studyRecord(fact.value).text);
            if (parsed) records.push(parsed);
          } catch { /* ignore non-micro-drill study records */ }
        }
        try { personalSources = collectPersonalMistakeDrillSources(await loadRecordFlowSnapshot(tx)); }
        catch { /* ignore snapshot load error */ }
      });
      const catalog = listMicroDrillCatalog(personalSources);
      const extraTaskIds = [...catalog.firstStep, ...catalog.partialRelay].map(t => t.taskId);
      const todayProgress = summarizeMicroDrillProgress(records, today, extraTaskIds);
      return { ...catalog, completedTaskIds: todayProgress.completedTaskIds, todayProgress };
    });

    kit.post('/api/activities/micro-drill/evaluate', async raw => {
      const reqId = raw.requestId === undefined ? null : clientRequest(raw.requestId);
      const personalSources = typeof raw.taskId === 'string' && raw.taskId.startsWith('personal:')
        ? await host.snapshot(async tx => collectPersonalMistakeDrillSources(await loadRecordFlowSnapshot(tx), 50)).catch(() => [])
        : [];
      let outcome: unknown;
      try {
        outcome = evaluateMicroDrillSubmission(raw, (spec, sub, mode) => evaluateSensoryAnchor(spec, sub as never, mode), personalSources);
      } catch (error) {
        if (error instanceof MicroDrillInputError) throw new RequestError(error.status, error.message);
        throw error;
      }
      let recordedAt: string | undefined = new Date().toISOString();
      let day = microDrillDayFor(recordedAt, typeof raw.timeZone === 'string' ? raw.timeZone : null);
      const recordId = reqId ? factId(stableId('micro-drill-evidence', reqId)) : null;
      if (recordId && recordHandler) {
        const existing = await host.snapshot(async tx => {
          try {
            const snap = await host.read(tx, purpose).fact(recordId, { mode: 'following' });
            return parseMicroDrillStudyRecord(studyRecord(snap.value).text);
          } catch {
            return null;
          }
        });
        if (existing) {
          day = existing.day;
          recordedAt = existing.recordedAt;
        }
      }
      const record = reqId && recordHandler ? buildMicroDrillStudyRecord(raw, outcome, day, recordedAt) : null;
      if (!record || !reqId || !recordId || !recordHandler) {
        return outcome && typeof outcome === 'object' ? { ...(outcome as Record<string, unknown>), persisted: false } : outcome;
      }
      try {
        await recordHandler({
          purpose, type: 'activity.recordEvidence', id: commandId(stableId('micro-drill-record', reqId)),
          input: { id: recordId, data: { title: record.title, text: record.text } },
        });
      } catch (error) {
        throw mapKernelError<Error>(error, {
          duplicate_command: () => new RequestError(409, '同一个请求标识已经用于不同微练作答。'),
          otherwise: () => (error instanceof Error ? error : new Error('微练记录保存失败。')),
        });
      }
      return { ...(outcome as Record<string, unknown>), persisted: true, recordId };
    });
  };
}
