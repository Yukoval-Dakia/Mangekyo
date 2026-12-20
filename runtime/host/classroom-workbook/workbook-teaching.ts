import {
  commandId, listFactIds, readObjectCatalog, type DbTransaction, type FactId, type FactSnapshot, type Revision,
} from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { isPracticeWorkbookTx } from '@mangekyo/module-activity/views/workbook-operations';
import { sameWorkbookJson, workbookAttemptType, workbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { setWorkspaceTeachingCommand } from '@mangekyo/module-activity/views/workspace-entry-values';
import {
  recordWorkbookExposureCommand, workbookPresentation, workbookPresentationType,
} from '@mangekyo/module-activity/views/workbook-presentation-values';
import { isInt32Revision } from '@mangekyo/module-activity/views/validation';
import { RequestError, stableId, storageRead, type studioHost } from '../core/index.ts';
import { asRecord, assertDone, loadWorkbookAttempt, parseUlid } from './shared.ts';

export const parseCorrectionPurpose = (value: unknown): 'teaching' | undefined => {
  if (value === undefined || value === storagePurpose) return undefined;
  if (value === 'teaching') return 'teaching';
  throw new RequestError(400, '订正用途只支持仅存储或用于教学。');
};

export function openWorkbookTeaching<T>(
  host: ReturnType<typeof studioHost>,
  boundActivity: (tx: DbTransaction) => ReturnType<typeof host.boundHandler>,
  get: (paperId: string) => Promise<T>,
) {
  return async (id: string, submission: string, input: unknown) => {
    const paperId = parseUlid(id, '试卷标识无效。', 'paperId');
    const attemptId = parseUlid(submission, '作答标识无效。', 'attemptId');
    const { paperRev, attemptRev, enabled } = asRecord(input);
    if (!isInt32Revision(paperRev) || !isInt32Revision(attemptRev) || typeof enabled !== 'boolean') {
      throw new RequestError(400, '请核对试卷和作答版本后再设置读取权限。');
    }
    await host.lockedTx(async tx => {
      const { paper, submitted, attempt } = await loadWorkbookAttempt(storageRead(tx), paperId, attemptId, '找不到这份练习的作答。');
      if (await isPracticeWorkbookTx(tx, paperId)) throw new RequestError(409, '请在封闭练习中设置读取权限。');
      if (paper.ref.rev !== paperRev || submitted.ref.rev !== attemptRev ||
          (enabled && !sameWorkbookJson(workbookPaper(paper.value), attempt.paper))) {
        throw new RequestError(409, '试卷或作答已更新，请刷新后再设置读取权限。');
      }
      const run = boundActivity(tx);
      const change = async (target: FactSnapshot) => {
        const { id, rev: expectedRev } = target.ref;
        const key = stableId('workbook-teaching', id, String(expectedRev), String(enabled));
        assertDone(await run({
          actor: 'learner', purpose: storagePurpose, type: setWorkspaceTeachingCommand, id: commandId(key),
          input: { id, expectedRev, enabled },
        }), '读取权限未更新，请刷新后重试。');
      };
      // 先更新卷面再更新作答，使未完成的正式批改按最新卷面代次与新作答修订重新登记。
      // 保留其他已明确授权的作答所依赖的卷面。
      const otherTeaching = !enabled && (await listFactIds(tx, {
        types: [workbookAttemptType], jsonField: ['paperId', paperId], purpose: 'teaching',
      })).some(otherId => otherId !== attemptId);
      if (enabled || !otherTeaching) await change(paper);
      await change(submitted);
      if (enabled) {
        const groups = new Map<string, { owner: { readonly id: FactId; readonly rev: Revision }; items: Set<string> }>();
        const rows = await readObjectCatalog(tx, {
          types: [workbookPresentationType], purpose: storagePurpose, jsonField: [['paper', 'id'], paperId],
        });
        for (const row of rows) {
          let data: ReturnType<typeof workbookPresentation>;
          try { data = workbookPresentation(row.data); } catch { continue; }
          if (data.kind !== 'question' || data.phase !== 'displayed' || data.paper.id !== paperId) continue;
          const key = `${data.paper.id}:${data.paper.rev}`;
          const group = groups.get(key) ?? { owner: data.paper, items: new Set<string>() };
          for (const itemId of data.items) group.items.add(itemId);
          groups.set(key, group);
        }
        for (const { owner, items } of groups.values()) {
          const sorted = [...items].sort();
          const id = commandId(stableId(recordWorkbookExposureCommand, owner.id, String(owner.rev), ...sorted));
          assertDone(await run({
            actor: 'learner', purpose: storagePurpose, type: recordWorkbookExposureCommand,
            id, input: { owner, items: sorted },
          }), '读取权限未更新，请刷新后重试。');
        }
      }
    });
    return get(paperId);
  };
}
