import { factId, snapshotFactReaders, type ReadTransaction, type Revision } from '@mangekyo/kernel/host-api';
import { memoWorkbookRead } from '@mangekyo/module-activity/views/workbook-context-read';
import type { ReviewEntry } from '@mangekyo/module-activity/views/workbook-views';
import { workspaceEntryType } from '@mangekyo/module-activity/views/workspace-entry-values';
import { assetType } from '@mangekyo/module-content/views/asset-contract';
import { purpose } from '../core/identity.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { resolveSource, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { openFact } from './shared.ts';

export async function workbookReviewLabels(
  tx: ReadTransaction, authorized: ReturnType<ReturnType<typeof snapshotFactReaders>>, maySend: WorkspaceSourceRecipient,
  entries: readonly ReviewEntry[],
) {
  const concepts = [...new Set(entries.flatMap(item => item.conceptIds ?? []))].map(id => factId(id));
  const held = await listMemoryHolds(tx);
  const teaching = snapshotFactReaders(tx)(purpose, maySend);
  await authorized.preloadFollowing(concepts);
  await authorized.preloadPinned(entries.flatMap(({ sourceRef }) =>
    sourceRef ? [{ id: factId(sourceRef.id), rev: sourceRef.rev }] : []));
  await teaching.preloadFollowing(concepts.filter(id => !held.has(id)));
  // A suggested lesson can become a teaching prompt. Reopen its basis for teaching as well as checking review access.
  const conceptTitle = memoWorkbookRead(async (id: string) => {
    const fact = await openFact(authorized, factId(id));
    if (!fact || (fact.type !== assetType && fact.type !== workspaceEntryType)) return;
    const source = await resolveSource(tx, id, { recipient: 'workspace', purpose, maySend, held }, 'following', teaching);
    return source?.kind === 'concept' ? source.title.trim() : undefined;
  });
  const questionTitle = memoWorkbookRead(async (ref: NonNullable<ReviewEntry['sourceRef']>) => {
    const source = await openFact(authorized, factId(ref.id), { mode: 'pinned', rev: ref.rev as Revision });
    const question = source && (source.type === assetType || source.type === workspaceEntryType)
      ? await resolveSource(tx, {
          v: 1, fact: { ...ref, type: source.type }, anchor: { kind: 'question', itemId: 'question' },
        }, { recipient: 'learner' })
      : undefined;
    return question?.kind === 'question' ? question.title : undefined;
  });
  return async (item: ReviewEntry) => {
    const title = item.sourceRef && await questionTitle(item.sourceRef);
    const entry = title !== undefined ? { ...item, question: { title } } : item;
    for (const id of item.conceptIds ?? []) {
      const concept = await conceptTitle(id);
      if (concept) return { ...entry, concept };
    }
    return entry;
  };
}
