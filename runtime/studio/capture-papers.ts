import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { readRecordedCommand } from '../../kernel/src/commands/handle.ts';
import { readEffectiveSlotVersion } from '../../kernel/src/derivations/revalidate.ts';
import { commandId, createCommandReadContext, type CommandHooks, type Db } from '../../kernel/src/host-api.ts';
import { assertDeletionWatermark, assertUnburned } from '../../kernel/src/lifecycle.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { issuedPosttestPaper, posttestIssuanceType, retentionPaperType, retentionTeachingPurpose } from '../../modules/activity/retention-posttest.ts';
import { printedWorkbookPresentation, recordWorkbookPresentationCommand, WorkbookPresentationError } from '../../modules/activity/workbook-presentation.ts';
import { workbookPaperType } from '../../modules/activity/workbook-values.ts';
import { createCapturePapersHost } from '../../modules/capture/paper-studio-host.ts';
import { AssetBasisError, assetType, textbookPageType } from '../../modules/content/asset.ts';
import { matchesQuestionVerificationSlot, questionVerificationType } from '../../modules/content/question-state.ts';
import { parseRequest, stableId, studioHost } from './identity.ts';
import { readPosttestIssuance } from './retention-posttest.ts';
import { RequestError } from './sessions.ts';

export function openCapturePapers(db: Db, capture: LoadedModule, activity: LoadedModule, hooks: CommandHooks) {
  const host = studioHost(db);
  const stale = () => new RequestError(409, '卷面、题目发放状态或回收依据已变化。');
  return createCapturePapersHost({
    workbookPaperType, posttestIssuanceType, retentionPaperType, assetType, textbookPageType,
    questionVerificationType, recordPresentationCommand: recordWorkbookPresentationCommand,
    canonicalJson: canonicalJsonString,
    makeError: (s, m) => new RequestError(s, m),
    isRequestErrorStatus: (e, statuses) => e instanceof RequestError && statuses.includes(e.status),
    isBasisOrPresentationError: e => e instanceof AssetBasisError || e instanceof WorkbookPresentationError,
    parseInput: parse => parseRequest(parse, '纸面请求格式无效。'),
    readEffectiveSlot: (tx, slot, deriver, use, pinnedId) =>
      readEffectiveSlotVersion(tx, slot, deriver, use, pinnedId as never) as never,
    matchesQuestionVerification: (key, basis, inputs) =>
      matchesQuestionVerificationSlot(key, basis as never, inputs as never),
    validatePosttestSource: async (tx, read, source) => {
      const { issuance, fact: released } = await readPosttestIssuance(tx, read, source.id);
      if (released.ref.rev !== source.rev) throw stale();
      await issuedPosttestPaper(createCommandReadContext(tx, retentionTeachingPurpose), issuance);
    },
    buildPrintedPresentation: (source, printed, permit) => printedWorkbookPresentation(source, printed, permit),
    assertUnburned: (tx, kind, ids) => assertUnburned(tx, kind, ids),
    assertWatermark: (tx, wm) => assertDeletionWatermark(tx, wm),
    readRecordedCommand: (tx, id) => readRecordedCommand(tx, id),
    snapshot: host.snapshot,
    lockedWrite: (bindRead, run) =>
      host.lockedCommand([capture, activity], hooks, (tx, handle) =>
        run(createCommandReadContext(tx, 'storage'), async (type, data, id = commandId(stableId(type, canonicalJsonString(data))), deletionWatermark) => {
          const receipt = await host.runCommand(handle, {
            purpose: 'storage', type, id, input: data,
            ...(deletionWatermark === undefined ? {} : { deletionWatermark }),
          });
          if (receipt.state !== 'done') throw stale();
        }, tx), { bindCommandRead: (inner, req, base) => bindRead(inner, req.purpose, base) }),
  });
}
