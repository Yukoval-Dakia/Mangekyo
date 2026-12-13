import { factId, type ReadTransaction, type Revision, type createAuthorizedFactReader } from '@mangekyo/kernel/host-api';
import { memoWorkbookRead } from '@mangekyo/module-activity/views/workbook-context-read';
import type { ReviewEntry } from '@mangekyo/module-activity/views/workbook-views';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { purpose } from '../core/identity.ts';
import { resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { openFact } from './shared.ts';

export function workbookReviewLabels(
  tx: ReadTransaction, authorized: ReturnType<typeof createAuthorizedFactReader>, maySend: WorkspaceSourceRecipient,
) {
  // A suggested lesson can become a teaching prompt. Reopen its basis for teaching as well as checking review access.
  const conceptTitle = memoWorkbookRead(async (id: string) => {
    const fact = await openFact(authorized, factId(id));
    if (!fact || (fact.type !== assetType && fact.type !== workspaceEntryType)) return;
    const source = await resolveSource(tx, id, { recipient: 'workspace', purpose, maySend }, 'following');
    return source?.kind === 'concept' ? source.title.trim() : undefined;
  });
  return async (item: ReviewEntry) => {
    const ref = item.sourceRef;
    const source = ref && await openFact(authorized, factId(ref.id), { mode: 'pinned', rev: ref.rev as Revision });
    const question = source && (source.type === assetType || source.type === workspaceEntryType)
      ? await resolveSource(tx, {
          v: 1, fact: { ...ref, type: source.type }, anchor: { kind: 'question', itemId: 'question' },
        }, { recipient: 'learner' })
      : undefined;
    const entry = question?.kind === 'question' ? { ...item, question: { title: question.title } } : item;
    for (const id of item.conceptIds ?? []) {
      const concept = await conceptTitle(id);
      if (concept) return { ...entry, concept };
    }
    return entry;
  };
}
