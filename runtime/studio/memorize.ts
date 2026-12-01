import { commandId, type CommandHooks, type Db, type DbTransaction, type Json, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { readFrozenQuestionText, readSubmittedFeedback } from '@mangekyo/module-activity/facts/workbook-study-source';
import { memorizeCard, memorizeDay, memorizeLimit, memorizeMarkReceipt, memorizeUlid, memorizeWriteError, prepareCompletePlan, prepareMarkPlan, prepareWithdrawPlan } from '../../modules/learner/memorize-host-prepare.ts';
import { readMemorizeOverview, readMemorizeQueue } from '../../modules/learner/memorize-read.ts';
import { markStudyText, withdrawStudyMark, type StudyReaders } from '../../modules/learner/study-mark.ts';
import { todaySettings } from '../../modules/activity/today-values.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import type { StudioRouteKit } from './endpoint-kit.ts';
import { purpose, stableId, studioHost, studioModule } from './identity.ts';
import { RequestError } from './sessions.ts';
const fail = (status: number, message: string) => new RequestError(status, message);
export function openMemorize(db: Db, hooks: CommandHooks = createStudioCommandHooks()) {
  const host = studioHost(db), learnerModule = async () => [await studioModule('learner')];
  const questionText = (tx: ReadTransaction) => (paperId: string, paperRev: number, questionId: string, attemptId: string | undefined) => readFrozenQuestionText(tx, host.read(tx, 'storage'), paperId, paperRev, questionId, attemptId);
  const answerOf = (tx: ReadTransaction) => (attemptId: string, questionId: string) => readSubmittedFeedback(host.read(tx, 'storage'), attemptId, questionId);
  const readers = (tx: ReadTransaction): StudyReaders => ({ material: host.read(tx, purpose), question: host.read(tx, 'storage') });
  const run = async (tx: DbTransaction, plan: { type: string; id: string; input: unknown }, requestId: string, watermark?: string) => host.boundHandler(await learnerModule(), hooks, tx)({ purpose: plan.type === markStudyText || plan.type === withdrawStudyMark ? 'storage' : purpose, type: plan.type, id: commandId(stableId(plan.type, plan.id, requestId)), input: plan.input as Json, ...(watermark === undefined ? {} : { deletionWatermark: watermark }) })
    .catch(error => memorizeWriteError(error, fail));
  const mark = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = prepareMarkPlan(input, fail);
    const receipt = await run(tx, plan, plan.requestId, watermark);
    return memorizeMarkReceipt(receipt, host.read(tx, 'storage'), plan.id);
  });
  const unmark = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(tx => { const plan = prepareWithdrawPlan(input, fail); return run(tx, plan, plan.requestId, watermark); });
  const complete = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = await prepareCompletePlan(tx, readers(tx), host.read(tx, purpose), questionText(tx), answerOf(tx), input, fail);
    if (plan) await run(tx, plan, plan.requestId, watermark);
    return { completed: true };
  });
  const card = (id: string) => host.snapshot(tx => memorizeCard(tx, readers(tx), questionText(tx), answerOf(tx), id, fail));
  const dayOf = (params: URLSearchParams) => memorizeDay(todaySettings, params, fail);
  const overview = (params: URLSearchParams) => host.snapshot(tx => readMemorizeOverview(tx, readers(tx), host.read(tx, purpose), questionText(tx), answerOf(tx), dayOf(params), memorizeLimit(params.get('limit'), 8, fail)));
  const queue = (params: URLSearchParams) => host.snapshot(tx => readMemorizeQueue(tx, readers(tx), host.read(tx, purpose), questionText(tx), answerOf(tx), dayOf(params), params.get('deck'), memorizeLimit(params.get('size'), 20, fail)));
  return { mark, unmark, complete, overview, queue, card, routes(kit: StudioRouteKit) {
    kit.get('/api/memorize/overview', (_p, url) => overview(new URLSearchParams(url.search)));
    kit.get('/api/memorize/queue', (_p, url) => queue(new URLSearchParams(url.search)));
    kit.get('/api/memorize/card', (_p, url) => card(memorizeUlid(new URLSearchParams(url.search).get('id') ?? '', fail, '标词记录无效。')));
    kit.offline('/api/memorize/marks', (input, wm) => mark(input, wm), 201);
    kit.offline('/api/memorize/marks/withdraw', (input, wm) => unmark(input, wm));
    kit.offline('/api/memorize/complete', (input, wm) => complete(input, wm));
  } };
}
