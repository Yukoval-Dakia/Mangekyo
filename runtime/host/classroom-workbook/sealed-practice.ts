import { commandId, factId, mapKernelError, readAvailable, type CommandHooks, type CommandRequest, type Db, type FactId, type ReadTransaction } from '../../../kernel/src/host-api.ts';
import { assertUnburned } from '../../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { arithmeticPracticePaperId, openSealedPractice, practiceCustodyId, readPracticeCustody, releasePracticeFeedbackCommand, sealedPracticePurpose } from '../../../modules/activity/sealed-practice.ts';
import { saveWorkbookPaperCommand, workbookRequestId } from '../../../modules/activity/views/workbook-values.ts';
import { arithmeticQuestionId, openArithmeticPractice } from '../../../modules/content/views/arithmetic-practice.ts';
import { assetType } from '../../../modules/content/views/asset-contract.ts';
import { parsePracticeAdmission, PracticeAdmissionError, resolvePracticeAdmission } from '../../../modules/content/generated-practice.ts';
import { saveQuestionCommand } from '../../../modules/content/views/question-writes.ts';
import { parseRequest, purpose, RequestError, stableId, storageRead, studioHost } from '../core/index.ts';
import { grantsPurpose, isPositiveInt } from './shared.ts';

const unavailable = () => new RequestError(404, '找不到当前可用的封闭练习。');

async function readPracticeTeaching(tx: ReadTransaction, paper: FactId) {
  const found = await readAvailable(async () => {
    const read = storageRead(tx);
    const custody = await readPracticeCustody(read, await practiceCustodyId(paper));
    if (!custody || custody.value.paper.id !== paper) throw unavailable();
    const source = await read.fact(custody.value.question.id, { mode: 'following' });
    if (source.type !== assetType) throw unavailable();
    return { id: source.ref.id, rev: source.ref.rev, teaching: grantsPurpose(source.purpose, 'teaching') };
  });
  if (!found) throw unavailable();
  return found;
}

export const isPracticeWorkbook = async (tx: ReadTransaction, paper: FactId) =>
  (await readPracticeCustody(storageRead(tx), await practiceCustodyId(paper)))?.value.paper.id === paper;
export const sealedPracticePaper = (tx: ReadTransaction, id: FactId) => readAvailable(() => openSealedPractice(storageRead(tx), id));

export function openPracticeAdmission(db: Db, content: LoadedModule, activity: LoadedModule, hooks: CommandHooks) {
  const host = studioHost(db);
  return {
    admit: (input: Record<string, unknown>, deletionWatermark: string) => {
      const { requestId: raw, allowTeaching, deletionWatermark: _, ...definition } = input;
      const { requestId, requested } = parseRequest(() => ({ requestId: workbookRequestId(raw), requested: parsePracticeAdmission(definition) }), '练习参数无效。');
      if (allowTeaching !== undefined && typeof allowTeaching !== 'boolean') throw new RequestError(400, '题面伴学用途无效。');
      return host.lockedTx(async tx => {
        const command = commandId(stableId(sealedPracticePurpose, 'source-command', requestId));
        await assertUnburned(tx, 'command', [command]);
        const practice = await resolvePracticeAdmission(tx, command, requested).catch(error => {
          if (error instanceof PracticeAdmissionError) throw new RequestError(error.status, error.message);
          throw error;
        });
        const questionId = await arithmeticQuestionId(practice);
        const id = await arithmeticPracticePaperId(questionId);
        const custodyId = await practiceCustodyId(id);
        await assertUnburned(tx, 'fact', [id, questionId, custodyId]);
        const read = storageRead(tx);
        const prior = await readPracticeCustody(read, custodyId);
        const boundHandle = host.boundHandler([activity, content], hooks, tx, {
          bindCommandRead: (_tx, request, base) => (request.type === saveQuestionCommand ? read : base),
        });
        await boundHandle({
          purpose: allowTeaching ? purpose : 'storage', type: saveQuestionCommand, id: command, deletionWatermark,
          input: { id: questionId, arithmeticPractice: practice, ...(allowTeaching ? {} : { purpose: 'storage' }) },
        }).catch(error => { throw mapKernelError(error, { duplicate_command: () => new RequestError(409, '同一个请求标识已经用于不同练习。') }); });
        if (!prior) {
          await boundHandle({
            purpose: 'storage', type: saveWorkbookPaperCommand, id: commandId(stableId(sealedPracticePurpose, 'reserve-paper', id)), deletionWatermark,
            input: { id, questionId, savedAt: new Date().toISOString(), condition: sealedPracticePurpose },
          });
        }
        if (!(await openArithmeticPractice(read, questionId, undefined, 'storage'))) throw unavailable();
        return { id, questionRef: { id: questionId, rev: prior?.value.question.rev ?? 1 }, path: '/papers/' + id };
      });
    },
    getTeaching: (id: string) => host.snapshot(tx => readPracticeTeaching(tx, factId(id))),
    teaching: (id: string, input: Record<string, unknown>) => {
      if (typeof input.allowed !== 'boolean' || !isPositiveInt(input.expectedRev)) throw new RequestError(400, '教学用途设置无效。');
      const { allowed, expectedRev } = input;
      return host.lockedTx(async tx => {
        const current = await readPracticeTeaching(tx, factId(id));
        if (current.rev !== expectedRev) throw new RequestError(409, '题面权限已在别处更新。请刷新后再试。');
        if (current.teaching === allowed) return current;
        const result = await host.boundHandler([content], hooks, tx)({
          purpose: 'storage', type: 'content.setQuestionTeaching',
          id: commandId(stableId(sealedPracticePurpose, 'teaching', current.id, String(expectedRev), String(allowed))),
          input: { id: current.id, expectedRev, allowed },
        });
        return { id: current.id, rev: result.wrote[0]?.rev ?? expectedRev, teaching: allowed };
      });
    },
  };
}

export function submitWithPracticeCustody(db: Db, activity: LoadedModule, hooks: CommandHooks, paperId: FactId, request: CommandRequest) {
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    const custody = await readPracticeCustody(storageRead(tx), await practiceCustodyId(paperId));
    const boundHandle = host.boundHandler([activity], hooks, tx);
    if (custody?.value.kind === 'sealed') {
      if (!(await sealedPracticePaper(tx, paperId))) throw unavailable();
      await boundHandle({
        purpose: 'storage', type: releasePracticeFeedbackCommand, id: commandId(stableId(sealedPracticePurpose, 'release-feedback', paperId)),
        ...(request.deletionWatermark !== undefined && { deletionWatermark: request.deletionWatermark }),
        input: { custody: { id: custody.fact.ref.id, rev: custody.fact.ref.rev }, paper: { id: paperId, rev: 1 } },
      });
    }
    return boundHandle(request);
  });
}
