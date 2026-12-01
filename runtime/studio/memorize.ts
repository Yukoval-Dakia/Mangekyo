import { commandId, type CommandHooks, type Db, type DbTransaction, type Json, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { readFrozenQuestionText, readSubmittedFeedback } from '@mangekyo/module-activity/facts/workbook-study-source';
import { todaySettings } from '../../modules/activity/today-values.ts';
import { readMemorizeOccurrence, readMemorizeOverview, readMemorizeQueue, prepareMemorizeCompletion, prepareStudyMark, prepareStudyWithdraw } from '../../modules/learner/memorize-read.ts';
import { markStudyText, withdrawStudyMark, type StudyReaders } from '../../modules/learner/study-mark.ts';
import type { AnswerReader } from '../../modules/learner/study-mark-read.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import type { StudioRouteKit } from './endpoint-kit.ts';
import { parseRequest, purpose, stableId, studioHost, studioModule } from './identity.ts';
import { RequestError } from './sessions.ts';
const validate = <Input, Value>(parse: (input: Input) => Value, input: Input): Value => parseRequest(() => parse(input), '内容格式无效。');
const ulid = (value: string | null, message: string) => { if (value && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) return value; throw new RequestError(400, message); };
/** 薄宿主：HTTP 路由转发与 ports 注入；聚合、校验与命令组装都在模块里（PRD §5）。 */
export function openMemorize(db: Db, hooks: CommandHooks = createStudioCommandHooks()) {
  const host = studioHost(db), learnerModule = async () => [await studioModule('learner')];
  const questionText = (tx: ReadTransaction) => (paperId: string, paperRev: number, questionId: string, attemptId: string | undefined) => readFrozenQuestionText({ learner: tx.learner, query: tx.query }, host.read(tx, purpose), paperId, paperRev, questionId, attemptId);
  const answerOf = (tx: ReadTransaction): AnswerReader => (attemptId, questionId) => readSubmittedFeedback(host.read(tx, 'storage'), attemptId, questionId);
  const readers = (tx: ReadTransaction): StudyReaders => ({ material: host.read(tx, purpose), question: host.read(tx, 'storage') });
  const run = async (tx: DbTransaction, plan: { type: string; id: string; input: unknown }, watermark?: string) => host.boundHandler(await learnerModule(), hooks, tx)({ purpose: plan.type === markStudyText || plan.type === withdrawStudyMark ? 'storage' : purpose, type: plan.type, id: commandId(stableId(plan.type, plan.id)), input: plan.input as Json, ...(watermark === undefined ? {} : { deletionWatermark: watermark }) });
  const dayOf = (params: URLSearchParams) => validate(p => todaySettings(p, new Date().toISOString()), params).dayOf(new Date().toISOString());
  const mark = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(tx => run(tx, prepareStudyMark(input), watermark));
  const unmark = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(tx => run(tx, prepareStudyWithdraw(ulid(String(input.id ?? ''), '标词记录无效。')), watermark));
  const complete = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = await prepareMemorizeCompletion(tx, readers(tx), host.read(tx, purpose), questionText(tx), answerOf(tx), input as never);
    if (plan) await run(tx, plan, watermark);
    return { completed: true };
  });
  const card = (id: string) => host.snapshot(async tx => { const found = await readMemorizeOccurrence(tx, readers(tx), questionText(tx), answerOf(tx), id);
    if (!found) throw new RequestError(404, '这处原句当前无法回看。'); return found; });
  const overview = (params: URLSearchParams) => host.snapshot(tx => readMemorizeOverview(tx, readers(tx), host.read(tx, purpose), questionText(tx), answerOf(tx), validate(p => todaySettings(p, new Date().toISOString()), params).dayOf(new Date().toISOString()), Number(params.get('limit') ?? 8)));
  const queue = (params: URLSearchParams) => host.snapshot(tx => readMemorizeQueue(tx, readers(tx), host.read(tx, purpose), questionText(tx), answerOf(tx), validate(p => todaySettings(p, new Date().toISOString()), params).dayOf(new Date().toISOString()), params.get('deck'), Number(params.get('size') ?? 20)));
  return { mark, unmark, complete, overview, queue, card, routes(kit: StudioRouteKit) {
    kit.get('/api/memorize/overview', (_p, url) => overview(new URLSearchParams(url.search)));
    kit.get('/api/memorize/queue', (_p, url) => queue(new URLSearchParams(url.search)));
    kit.get('/api/memorize/card', (_p, url) => card(ulid(new URLSearchParams(url.search).get('id'), '标词记录无效。')));
    kit.offline('/api/memorize/marks', (input, wm) => host.lockedTx(tx => run(tx, prepareStudyMark(input), wm)), 201);
    kit.offline('/api/memorize/marks/withdraw', (input, wm) => unmark(input, wm));
    kit.offline('/api/memorize/complete', (input, wm) => complete(input, wm));
  } };
}
export type MemorizeHost = ReturnType<typeof openMemorize>;