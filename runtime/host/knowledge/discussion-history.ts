import { factId, listLiveFactRows, readFactOrigin, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import type { RecallItem } from '@mangekyo/module-companion/views/recall-packet';
import type { GatewayWitness } from '@mangekyo/module-companion/views/study-context';
import { purpose, purposeReader, toWitness } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { openFactWith } from './claim-evidence.ts';
import { createRecallTimeHorizon, recallDate, studyRecollection } from './companion-recall.ts';
import { completedCompanionTurn } from './companion-turn-reads.ts';
import { teachingRecipient } from './context-focus.ts';
import { readCurrentLearningObject } from './current-learning-object.ts';
import type { WorkspaceSourceRecipient } from './source-read.ts';

type DiscussionObject = NonNullable<ReturnType<typeof studyTurn>['currentObject']>;

export async function reopenDiscussionObject(
  tx: ReadTransaction, object: DiscussionObject, held: ReadonlySet<string>, maySend: WorkspaceSourceRecipient,
) {
  if (held.has(object.id)) return;
  const opened = await readCurrentLearningObject(tx, object, teachingRecipient(maySend));
  if (!opened || opened.basisDigest !== object.basisDigest || opened.basis.some(w => held.has(w.id))) return;
  return opened;
}

// History can only follow the object the learner has already brought into this
// turn. Never expand a search term to all messages in the learner's account.
export async function priorDiscussion(
  tx: ReadTransaction, turnId: string, contextId: string, held: ReadonlySet<string>, maySend: WorkspaceSourceRecipient,
  matches?: (text: string) => boolean,
): Promise<RecallItem<GatewayWitness>[]> {
  if (held.has(turnId) || held.has(contextId)) return [];
  const read = purposeReader(tx, teachingRecipient(maySend));
  const current = await openFactWith(read, factId(turnId));
  if (current?.type !== studyTurnType) return [];
  const followup = trySync(() => studyTurn(current.value));
  const selection = followup?.currentObject;
  if (!followup || !selection || selection.id !== contextId || followup.turnOnly || followup.caseId !== 'companion') return [];
  const origin = await readFactOrigin(tx, current.ref.id, current.ref.rev);
  if (!origin) return [];
  const source = await reopenDiscussionObject(tx, selection, held, maySend);
  if (!source) return [];
  const rows = await listLiveFactRows(tx, {
    types: [studyTurnType], purpose, order: 'created_desc_id_desc', limit: 24,
    jsonField: [['currentObject', 'id'], contextId],
  });
  const result: RecallItem<GatewayWitness>[] = [];
  const horizon = createRecallTimeHorizon(Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai');
  for (const row of rows) {
    if (held.has(row.id) || BigInt(row.changedTick) >= BigInt(origin.tick)) continue;
    const quote = studyRecollection(row.data);
    const prior = quote?.object;
    if (!quote || !prior || quote.sessionId === followup.sessionId) continue;
    if (prior.kind !== selection.kind || prior.rev !== selection.rev || prior.basisDigest !== source.basisDigest) continue;
    const fact = await openFactWith(read, row.id);
    if (!fact || fact.ref.rev !== row.currentRev || fact.accessEpoch !== row.accessEpoch) continue;
    const from = await readFactOrigin(tx, row.id, fact.ref.rev);
    if (from?.author !== 'learner') continue;
    const done = await completedCompanionTurn(tx, row.id);
    if (!done || BigInt(done.effectiveTick) >= BigInt(origin.tick)) continue;
    const text = horizon(quote.text);
    if (!text || (matches && !matches(text) && !matches(source.view.title))) continue;
    const at = recallDate(row.data);
    const chars = Array.from(text);
    result.push({
      value: {
        kind: 'prior_question', id: row.id, rev: row.currentRev, sameObject: true,
        ...(at !== undefined && { recorded: horizon.occurred(at) }),
        visibleText: chars.slice(0, 320).join(''), truncated: chars.length > 320,
      },
      sent: [toWitness(fact, 'following')],
      basis: [...source.basis],
    });
    if (result.length === 3) break;
  }
  return result;
}
