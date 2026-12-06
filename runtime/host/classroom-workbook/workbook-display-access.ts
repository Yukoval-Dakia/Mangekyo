import { canonicalJsonString, factId, isFactUnavailable, listActiveFactsByTypes, readFactCommandBirth, type Db, type FactId } from '../../../kernel/src/host-api.ts';
import { recordWorkbookPresentationCommand, workbookPresentation, workbookPresentationType } from '../../../modules/activity/workbook-presentation.ts';
import { mapDisplayedQuestionNumbers, ulidCursorPattern } from '../../../modules/learner/diagnosis-slice.ts';
import { RequestError, studioHost } from '../core/index.ts';
import { grantsPurpose, loadWorkbookAttempt } from './shared.ts';

const unavailableMsg = '找不到这次作答的展示记录。';

export function readWorkbookDisplayAccess(db: Db, paper: string, attempt: string, after: string | null) {
  if (after !== null && !ulidCursorPattern.test(after)) throw new RequestError(400, '展示记录翻页位置无效。');
  const host = studioHost(db);
  return host.snapshot(async tx => {
    const read = host.read(tx, 'storage');
    try {
      const { attempt: work } = await loadWorkbookAttempt(read, factId(paper), factId(attempt), unavailableMsg);
      const items: { id: FactId; rev: number; teaching: boolean; paperRev: number; numbers: number[] }[] = [];
      let hasMore = false;
      let cursor = after ? factId(after) : undefined;
      while (!hasMore) {
        const { rows } = await listActiveFactsByTypes(tx, { types: [workbookPresentationType], purpose: 'storage', ...(cursor ? { afterId: cursor } : {}), limit: 100 });
        if (!rows.length) break;
        for (const { id } of rows) {
          const fact = await read.fact(id, { mode: 'following' });
          let display: ReturnType<typeof workbookPresentation>;
          try { display = workbookPresentation(fact.value); } catch { continue; }
          if (display.kind !== 'solution' || display.phase !== 'displayed' || display.paper.id !== paper || display.submission?.id !== attempt) continue;
          const birth = await readFactCommandBirth(tx, id, { rev: 1, factType: workbookPresentationType, commandTypes: [recordWorkbookPresentationCommand], author: 'learner' });
          if (!birth || canonicalJsonString(birth.data) !== canonicalJsonString(fact.value)) continue;
          if (items.length === 20) {
            hasMore = true;
            break;
          }
          items.push({ id, rev: fact.ref.rev, teaching: grantsPurpose(fact.purpose, 'teaching'), paperRev: display.paper.rev, numbers: mapDisplayedQuestionNumbers(work.paper.questions, display.items) });
        }
        if (rows.length < 100) break;
        cursor = rows.at(-1)!.id;
      }
      return { items, next: hasMore ? items.at(-1)!.id : null };
    } catch (error) {
      if (isFactUnavailable(error)) throw new RequestError(404, unavailableMsg);
      throw error;
    }
  });
}
