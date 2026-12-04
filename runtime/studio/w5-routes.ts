import { assessWithAgent } from '../../executors/teaching/skills/assessment-skill.ts';
import { openWorkbookAppealHost } from '../../modules/companion/workbook-appeal-host.ts';
import type { CommandHooks, Db, DbTransaction, ReadTransaction } from '../../kernel/src/host-api.ts';
import { gatherExamPacingSlice, verifyExamPacingSlice, type ExamPacingSliceDeps } from '../../modules/activity/exam-pacing-slice.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import {
  classifyStudyMethodHostError, loadStudyMethodLibrary, saveStudyMethodTemplate, studyMethodTemplateOwnerId,
  undoStudyMethodTemplate,
} from '../../modules/companion/study-method-host.ts';
import { runExamPacingHostReview, type ExamPacingDeriver } from '../../modules/plan/exam-pacing-host.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { confirmedEndpointCall, endpointFactId, endpointRequestId, openStudioEndpointHost, requestError, resolveAuthorizedProvider, type RoutePack } from './endpoint-kit.ts';
import { sameActiveProvider } from './harness.ts';
import { studioLearner, studioModule } from './identity.ts';
import { createNotionReader, NotionReadUnconfirmed, type CheckNotionRead } from './notion.ts';
import { isPracticeWorkbook } from './sealed-practice.ts';
import { RequestError } from './sessions.ts';
import { readWorkbookAssessment } from './workbook-assessment.ts';
import { runEffect } from '../../kernel/src/work/index.ts';
export function w5RoutePack(
  db: Db,
  deps: { readonly pythonHost?: { derive: ExamPacingDeriver }; readonly hooks?: CommandHooks } = {},
): RoutePack {
  const owner = studyMethodTemplateOwnerId;
  const host = openStudioEndpointHost(db, error => error instanceof NotionReadUnconfirmed
    ? { status: 503, message: '暂时无法核对 Notion 来源，请稍后重试。' }
    : classifyStudyMethodHostError(error));
  const templateWrite = (run: (tx: DbTransaction, owner: string, body: unknown) => Promise<unknown>) =>
    async (raw: Record<string, unknown>, _params: readonly string[], req: { headers: Record<string, unknown> }) => {
      const { deletionWatermark, ...body } = raw;
      if (deletionWatermark !== undefined && typeof deletionWatermark !== 'string')
        throw requestError(400, '删除水位格式无效。');
      const header = req.headers['x-deletion-watermark'];
      return host.writeAtWatermark(typeof header === 'string' ? header : deletionWatermark, tx => run(tx, owner, body));
    };
  const pacingDeps = (tx: ReadTransaction, check: CheckNotionRead): ExamPacingSliceDeps => ({
    read: createNotionReader(tx, { purpose: storagePurpose, check, remoteOnly: true }),
    isPracticeWorkbook,
    readFormal: (inner, release, ref, epochs) =>
      readWorkbookAssessment(inner, release, ref, { ...epochs, purpose: storagePurpose }),
  });
  const reviews = openWorkbookAppealHost({
    host, checkWatermark: host.assertDeletionWatermark,
    command: async (tx, bindCommandRead, input) => host.boundHandler([await studioModule('learner')], deps.hooks ?? createStudioCommandHooks(), tx, { bindCommandRead })(input),
    readFormal: readWorkbookAssessment, fail: (status, message) => { throw requestError(status, message); },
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
    kit.offline(path + '/self-evaluations', (raw, wm, [p, a]) => reviews.write(p!, a!, raw, endpointRequestId(raw), wm, 'self'));
    kit.offline(path + '/appeals', (raw, wm, [p, a]) => reviews.write(p!, a!, raw, endpointRequestId(raw), wm, 'appeal'));
    kit.offline(path + '/appeals/:item/reevaluate', (_, wm, [p, a, item]) => reviews.reevaluate(p!, a!, item!, wm));
    kit.get('/api/study-method-templates', () => host.readNotion(async tx =>
      ({ templates: (await loadStudyMethodLibrary(tx, owner)).templates })));
    kit.post('/api/study-method-templates', templateWrite(saveStudyMethodTemplate));
    kit.post('/api/study-method-templates/undo', templateWrite(undoStudyMethodTemplate));
    kit.get('/api/papers/exam-pacing', (_params, url) => {
      const rawPaper = url.searchParams.get('paperId');
      const paperId = rawPaper ? endpointFactId(rawPaper, '试卷标识') : undefined;
      return runExamPacingHostReview({
        gather: () => host.readNotion((tx, check) => gatherExamPacingSlice(tx, pacingDeps(tx, check), paperId)),
        verify: gathered => host.readNotion((tx, check) => verifyExamPacingSlice(tx, pacingDeps(tx, check), gathered)),
        ...(deps.pythonHost === undefined ? {} : { derive: deps.pythonHost.derive }),
      });
    });
  };
}
