import {
  commandId, factId, isFactMemoryHeld, listLiveFactRows, readAuthChangedTick, readAvailable, stableId,
  type CommandHooks, type CommandId, type Db, type DbTransaction, type FactId, type FactSnapshot, type Revision,
} from '@mangekyo/kernel/host-api';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { ownWordsClaimTypes } from '@mangekyo/module-activity/views/takeaway-values';
import { isInt32Revision } from '@mangekyo/module-activity/views/validation';
import { workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { questionOf } from '@mangekyo/module-activity/views/workbook-read-helpers';
import {
  setWorkspaceTeachingCommand, workspaceEntryType,
} from '@mangekyo/module-activity/views/workspace-entry-values';
import { claimType } from '@mangekyo/module-companion/views/claim';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import { assetType, questionAsset } from '@mangekyo/module-content/views/asset-contract';
import { refreshIntakeQuestionSourcesCommand } from '@mangekyo/module-content/views/intake-question-bank';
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

// The content command validates all revision hops and rebinds block references along with the basis.
async function needsSourceRefresh(tx: DbTransaction, question: FactSnapshot) {
  if (question.type !== assetType) return false;
  const read = storageRead(tx);
  let changed = false;
  for (const source of questionAsset(question.value).basis ?? []) {
    if (await isFactMemoryHeld(read, source.id)) return false;
    const current = await readAvailable(() => read.fact(source.id, { mode: 'following' }));
    if (!current || !current.purpose.some(use => use === 'teaching' || use === 'all')) return false;
    if (current.accessEpoch !== source.epoch) changed = true;
  }
  return changed;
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
    const modules = await Promise.all([studioModule('content'), studioModule('activity')]);
    const dispatch = host.boundHandler(modules, hooks, tx, {
      crossModuleWrites: { [syncIntakeQuestionGraphCommand]: { set_purpose: [workspaceEntryType] } },
    });
    // A classroom or takeaway may only use its pinned question. Refresh the independent grant itself.
    if (id === root && await needsSourceRefresh(tx, question)) {
      const refreshed = await dispatch({
        type: refreshIntakeQuestionSourcesCommand, purpose: 'storage',
        requestId: stableId('refresh-granted-question', id, String(expectedRev), await readAuthChangedTick(tx)),
        input: { id, expectedRev },
      });
      refreshedRev = refreshed.wrote.find(ref => ref.id === id)?.rev;
    }
    const edgeIds = await listIntakeQuestionEdgeIds(tx, parent ? [id, parent] : [id]);
    if (!edgeIds.length) continue;
    const rev = refreshedRev ?? question.ref.rev;
    const auth = await readAuthChangedTick(tx);
    for (const step of intakeGraphSteps) {
      await dispatch({
        type: syncIntakeQuestionGraphCommand, purpose: 'storage',
        requestId: stableId('teaching-graph', key, id, String(rev), auth, step, ...edgeIds),
        input: { id, expectedRev: rev, edgeIds, step },
      });
    }
  }
  return refreshedRev;
}

export async function setTakeawayTeaching(
  db: Db, tx: DbTransaction, hooks: CommandHooks, key: CommandId,
  input: { id: FactId; expectedRev: Revision; enabled: boolean },
) {
  const modules = await Promise.all(['content', 'activity', 'companion'].map(name => studioModule(name)));
  const dispatch = studioHost(db, { learner: tx.learner }).boundHandler(modules, hooks, tx, {
    crossModuleWrites: { [setWorkspaceTeachingCommand]: { correct: [assetType], set_purpose: [claimType, assetType] } },
  });
  const type = setWorkspaceTeachingCommand;
  // The kernel permits one write per fact per command. Recheck the rebound concept before widening.
  if (input.enabled) {
    await dispatch({
      type, purpose: 'storage', requestId: stableId('rebind-takeaway', key), input: { ...input, rebindConcept: true },
    });
  }
  return dispatch({ type, purpose: 'storage', id: key, input });
}

// Every candidate has its own learner lock and transaction. A failed root is retried on the next run.
export async function backfillTeachingGraph(db: Db, hooks: CommandHooks) {
  const host = studioHost(db);
  let failed = 0;
  const repair = async (work: (tx: DbTransaction) => Promise<void>) => {
    try {
      await host.lockedTx(work);
    } catch {
      failed++;
    }
  };
  const rooms = await host.snapshot(tx => listLiveFactRows(tx, {
    types: [classroomType], purpose: 'teaching', limit: 4096,
  }, true));
  const questions = await host.snapshot(tx => listLiveFactRows(tx, {
    types: [assetType, workspaceEntryType], purpose: 'teaching', jsonField: ['kind', 'question'], limit: 4096,
  }, true));
  for (const { id } of [...rooms, ...questions]) {
    await repair(async tx => {
      await syncTeachingGraph(db, tx, hooks, id, 'backfill');
    });
  }
  const claims = await host.snapshot(tx => currentTakeaways(tx, 'teaching'));
  for (const { id, currentRev, purpose } of claims) {
    if (!purpose.includes('storage') || purpose.includes('all') || !isInt32Revision(currentRev)) continue;
    await repair(async tx => {
      if (!(await currentTakeaways(tx, 'teaching')).some(row => row.id === id && row.currentRev === currentRev)) return;
      const key = commandId(stableId('backfill-takeaway', id, String(currentRev), await readAuthChangedTick(tx)));
      await setTakeawayTeaching(db, tx, hooks, key, { id, expectedRev: currentRev, enabled: true });
    });
  }
  return { failed };
}

export async function startTeachingBackfill(db: Db, hooks: CommandHooks) {
  try {
    const { failed } = await backfillTeachingGraph(db, hooks);
    if (failed) console.warn('[teaching] 教学授权回填未完成的条目数', failed);
  } catch {
    console.warn('[teaching] 教学授权回填扫描失败，将在下次启动时重试。');
  }
}
