import {
  factId, isFactMemoryHeld, listLiveFactRows, readAvailable, stableId,
  type CommandHooks, type Db, type DbTransaction, type FactId, type FactSnapshot, type Revision,
} from '@mangekyo/kernel/host-api';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { ownWordsClaimTypes } from '@mangekyo/module-activity/views/takeaway-values';
import { workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { questionOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  setWorkspaceTeachingCommand, workspaceEntryType,
} from '@mangekyo/module-activity/views/workspace-entry-values';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import {
  assetType, isPurposeWidenedContinuation, questionAsset,
} from '@mangekyo/module-content/views/asset-contract';
import {
  materialType, refreshIntakeQuestionSourcesCommand,
} from '@mangekyo/module-content/views/intake-question-bank';
import {
  intakeGraphSteps, listIntakeQuestionEdgeIds, syncIntakeQuestionGraphCommand,
} from '@mangekyo/module-content/views/intake-question-graph';
import { knowledgeEndpointKind } from '@mangekyo/module-content/views/knowledge-edge';
import { storageRead, studioHost, studioModule, teachingRead } from '../core/identity.ts';
import { claimAnchorOf, takeawayAttemptReader } from './personal-takeaways.ts';

async function linkedQuestions(tx: DbTransaction, id: FactId) {
  const read = teachingRead(tx);
  const root = await readAvailable(() => read.fact(id, { mode: 'following' }));
  if (!root || await isFactMemoryHeld(read, id)) return [];
  if (knowledgeEndpointKind(root) === 'question') return [root.ref];
  if (root.type === classroomType) {
    return (classroomFact(root.value).handout?.blocks ?? []).flatMap(block =>
      block.kind === 'question' && block.questionRef.source === 'iqdb' ? [block.questionRef] : []);
  }
  if (!ownWordsClaimTypes.includes(root.type)) return [];
  const anchor = claimAnchorOf(root.value);
  if (!anchor || await isFactMemoryHeld(read, anchor.attemptId)) return [];
  const storage = storageRead(tx);
  const hit = await takeawayAttemptReader(storage)(anchor.attemptId, anchor.attemptRev);
  if (!hit || hit.attempt.paperId !== anchor.paperId) return [];
  const paper = factId(hit.attempt.paperId);
  if (await isFactMemoryHeld(read, paper) ||
      (await readAvailable(() => storage.fact(paper, { mode: 'following' })))?.type !== workbookPaperType) return [];
  const attempt = await storage.fact(anchor.attemptId, { mode: 'following' });
  if (attempt.ref.rev !== anchor.attemptRev) return [];
  const source = questionOf(hit.attempt.paper, anchor.itemId)?.sourceQuestionRef;
  return source ? [{ id: factId(source.id), rev: source.rev }] : [];
}

// Older grants can still pin the storage-only version of the original material.
async function widenedMaterial(tx: DbTransaction, question: FactSnapshot) {
  if (question.type !== assetType) return;
  const basis = questionAsset(question.value).basis ?? [];
  const [source] = basis;
  if (basis.length !== 1 || source?.type !== materialType) return;
  const read = storageRead(tx);
  if (await isFactMemoryHeld(read, source.id)) return;
  const pinned = await readAvailable(() => read.fact(source.id, { mode: 'pinned', rev: source.rev }));
  if (pinned?.type !== materialType || pinned.accessEpoch === source.epoch) return;
  const widened = await isPurposeWidenedContinuation(read, pinned, source.epoch);
  return widened?.purpose.includes('teaching') ? widened : undefined;
}

// Called after the root write on its locked transaction. Never reuse a pre-grant reader.
export async function syncTeachingGraph(
  db: Db, tx: DbTransaction, hooks: CommandHooks, root: FactId, key: string, parent?: FactId,
) {
  let refreshedRev: Revision | undefined;
  const questions = await linkedQuestions(tx, root);
  const host = studioHost(db, { learner: tx.learner });
  for (const { id, rev: expectedRev } of questions) {
    const question = await readAvailable(() => teachingRead(tx).fact(id, { mode: 'following' }));
    if (question?.ref.rev !== expectedRev || knowledgeEndpointKind(question) !== 'question' ||
        !question.purpose.includes('storage') || await isFactMemoryHeld(storageRead(tx), id)) continue;
    const edgeIds = await listIntakeQuestionEdgeIds(tx, parent ? [id, parent] : [id]);
    if (!edgeIds.length) continue;
    const modules = await Promise.all([studioModule('content'), studioModule('activity')]);
    const dispatch = host.boundHandler(modules, hooks, tx, {
      crossModuleWrites: { [syncIntakeQuestionGraphCommand]: { set_purpose: [workspaceEntryType] } },
    });
    const widened = id === root && await widenedMaterial(tx, question);
    if (widened) {
      const refreshed = await dispatch({
        type: refreshIntakeQuestionSourcesCommand, purpose: 'storage',
        requestId: stableId('refresh-granted-question', id, String(expectedRev), widened.accessEpoch),
        input: { id, expectedRev },
      });
      refreshedRev = refreshed.wrote.find(ref => ref.id === id)?.rev;
    }
    const rev = refreshedRev ?? question.ref.rev;
    for (const step of intakeGraphSteps) {
      await dispatch({
        type: syncIntakeQuestionGraphCommand, purpose: 'storage',
        requestId: stableId('teaching-graph', key, id, String(rev), step, ...edgeIds),
        input: { id, expectedRev: rev, edgeIds, step },
      });
    }
  }
  return refreshedRev;
}

// Re-read every root under its own lock. Classrooms reference only independently authorized questions.
export async function backfillTeachingGraph(db: Db, hooks: CommandHooks) {
  const host = studioHost(db);
  const questions = await host.snapshot(tx => listLiveFactRows(tx, {
    types: [assetType, workspaceEntryType], purpose: 'teaching', jsonField: ['kind', 'question'],
  }, true));
  for (const { id } of questions) {
    await host.lockedTx(tx => syncTeachingGraph(db, tx, hooks, id, 'backfill'));
  }
  const claims = await host.snapshot(tx => currentTakeaways(tx, 'teaching'));
  if (!claims.length) return;
  const modules = await Promise.all(['content', 'activity', 'companion'].map(name => studioModule(name)));
  for (const { id, currentRev, purpose } of claims) {
    if (!purpose.includes('storage') || purpose.includes('all')) continue;
    await host.lockedTx(async tx => {
      if (!(await currentTakeaways(tx, 'teaching')).some(row => row.id === id && row.currentRev === currentRev)) return;
      const dispatch = host.boundHandler(modules, hooks, tx, {
        crossModuleWrites: { [setWorkspaceTeachingCommand]: { set_purpose: [assetType] } },
      });
      await dispatch({
        type: setWorkspaceTeachingCommand, purpose: 'storage',
        requestId: stableId('backfill-takeaway', id, String(currentRev)),
        input: { id, expectedRev: currentRev, enabled: true },
      });
    });
  }
}
